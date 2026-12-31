/**
 * The host side of an online match: the only authoritative engine.
 *
 * It accepts one guest at a time from a {@link HostEndpoint}, runs the join admission + commit-reveal
 * handshake, validates every guest intent against the real `JieqiGame`, broadcasts redacted events,
 * and exposes the same {@link OnlineSession} facade the lobby and GameScene use for the guest.
 *
 * The state machine is deliberately small and explicit:
 *   listening → admitting → handshaking → playing → over → (handshaking → playing | closed)
 * Anything a peer sends out of that order is a protocol violation: the guest is dropped and (if a game
 * was running) the host takes the win by the same abandonment rule as a disconnect.
 */

import type { Board } from '../core/board';
import { JieqiGame, type GameResult, type MoveEvent } from '../core/rules';
import { other, type Color, type GameMode, type Move } from '../core/types';
import { dealCommit, deriveDealSeed, isNonceHex, randomNonceHex } from './commit';
import {
  decodeMessage,
  encodeMessage,
  ProtocolError,
  type FinalPayload,
  type NetMessage,
  type RefuseReason,
} from './protocol';
import { maskedDealFromBoard, redactEventFor } from './redact';
import {
  colorLabel,
  DEFAULT_HANDSHAKE_ATTEMPTS,
  DEFAULT_HANDSHAKE_RETRY_MS,
  DEFAULT_PING_MS,
  DEFAULT_TIMEOUT_MS,
  NetError,
  type HeartbeatOptions,
  type OnlineSession,
  type SessionListener,
  type VerificationState,
} from './session';
import type { HostEndpoint, LinkKind, LinkTransport } from './transport';

export interface HostSessionOptions {
  endpoint: HostEndpoint;
  mode: GameMode;
  /** 'random' is resolved once, here, before any guest connects. */
  hostColor: Color | 'random';
  appVersion: string;
  idlePlies?: number;
  heartbeat?: HeartbeatOptions;
  /** Handshake retransmit interval in ms; 0 disables handshake retransmits/timeouts (tests). */
  handshakeRetryMs?: number;
  /** Extra welcome retransmits before dropping a guest that never answered with `hello`. */
  handshakeAttempts?: number;
  /** Injectable for deterministic tests. */
  random?: () => number;
  nonce?: () => string;
  now?: () => number;
}

type HostPhase = 'listening' | 'admitting' | 'handshaking' | 'playing' | 'over' | 'closed';

export class HostSession implements OnlineSession {
  readonly role = 'host' as const;
  readonly link: LinkKind;
  readonly mode: GameMode;

  private readonly endpoint: HostEndpoint;
  private readonly appVersion: string;
  private readonly idlePlies: number;
  private readonly pingMs: number;
  private readonly timeoutMs: number;
  private readonly handshakeRetryMs: number;
  private readonly handshakeAttempts: number;
  private readonly now: () => number;
  private readonly makeNonce: () => string;

  private _phase: HostPhase = 'listening';
  private _hostColor: Color;
  private peer: LinkTransport | null = null;
  private unsubPeer: (() => void) | null = null;
  private unsubLine: (() => void) | null = null;
  private unsubClose: (() => void) | null = null;
  private listener: SessionListener | null = null;

  private hostNonce = '';
  private commit = '';
  private guestNonce = '';
  private guestAppVersion = '';
  /** The `start` last sent for the current match — resent verbatim if the guest repeats `hello`. */
  private lastStart: NetMessage | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTries = 0;
  private _game: JieqiGame | null = null;
  private _initial: Board | null = null;
  /** Every redacted event sent to the guest, in order — what a resync replays. */
  private sentEvents: MoveEvent[] = [];
  private _verification: VerificationState = 'host';

  private rematchOut: { resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> } | null =
    null;
  private rematchIncoming = false;

  private readonly timer: ReturnType<typeof setInterval> | null = null;
  private lastSeen = 0;
  private lastPing = 0;
  private foreground = true;

  constructor(options: HostSessionOptions) {
    this.endpoint = options.endpoint;
    this.link = options.endpoint.kind;
    this.mode = options.mode;
    this.appVersion = options.appVersion;
    this.idlePlies = options.idlePlies ?? 80;
    this.pingMs = options.heartbeat?.pingMs ?? DEFAULT_PING_MS;
    this.timeoutMs = options.heartbeat?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.handshakeRetryMs = options.handshakeRetryMs ?? DEFAULT_HANDSHAKE_RETRY_MS;
    this.handshakeAttempts = options.handshakeAttempts ?? DEFAULT_HANDSHAKE_ATTEMPTS;
    this.now = options.now ?? (() => Date.now());
    this.makeNonce = options.nonce ?? (() => randomNonceHex());
    const random = options.random ?? Math.random;
    this._hostColor =
      options.hostColor === 'random' ? (random() < 0.5 ? 'red' : 'black') : options.hostColor;
    this.unsubPeer = this.endpoint.onPeer((peer) => this.handlePeer(peer));
    if (this.pingMs > 0) {
      this.timer = setInterval(() => this.tick(), this.pingMs);
    }
  }

  // ---- OnlineSession getters -------------------------------------------------------------------

  get myColor(): Color {
    return this._hostColor;
  }

  get opponentColor(): Color {
    return other(this._hostColor);
  }

  get game(): JieqiGame {
    if (!this._game) throw new Error('HostSession: the match has not started');
    return this._game;
  }

  get initialBoard(): Board {
    if (!this._initial) throw new Error('HostSession: the match has not started');
    return this._initial;
  }

  get result(): GameResult | null {
    return this._game?.result ?? null;
  }

  get verification(): VerificationState {
    return this._verification;
  }

  get peerPresent(): boolean {
    return this.peer !== null;
  }

  get rematchPending(): boolean {
    return this.rematchOut !== null;
  }

  /** For the lobby: what to show while waiting for a guest (`ip:port` list from the endpoint). */
  get endpoints(): readonly string[] {
    return this.endpoint.endpoints;
  }

  /** The pending join request's app version while the host is deciding whether to admit it. */
  get pendingGuestVersion(): string | null {
    return this._phase === 'admitting' && this.guestAppVersion ? this.guestAppVersion : null;
  }

  setListener(listener: SessionListener | null): void {
    this.listener = listener;
  }

  // ---- Lobby admission -------------------------------------------------------------------------

  /**
   * Admit the guest that just sent `join`: commit to a fresh nonce and send `welcome`.
   * Returns false when there is nothing to admit (the request already vanished) or the welcome
   * could not be written — the caller must not pretend the handshake is underway in that case.
   */
  acceptJoin(): boolean {
    if (this._phase !== 'admitting' || !this.peer) return false;
    this.hostNonce = this.makeNonce();
    this.commit = dealCommit(this.hostNonce);
    this._phase = 'handshaking';
    this.handshakeTries = 0;
    if (!this.sendWelcome()) {
      // The link refused the write: the peer is gone. Drop it and wait for a fresh join instead of
      // sitting on "正在握手" forever waiting for a hello that can never arrive.
      this.killPeer('send-failed');
      this.listener?.onError?.(new NetError('closed', '无法向对方发送握手消息，请让对方重新加入'));
      return false;
    }
    this.armHandshakeTimer();
    return true;
  }

  /** True between sending `welcome` and receiving the guest's `hello`. */
  get awaitingHello(): boolean {
    return this._phase === 'handshaking';
  }

  private sendWelcome(): boolean {
    return this.send({
      v: 1,
      t: 'welcome',
      appVersion: this.appVersion,
      mode: this.mode,
      hostColor: this._hostColor,
      commit: this.commit,
    });
  }

  private armHandshakeTimer(): void {
    this.clearHandshakeTimer();
    if (this.handshakeRetryMs <= 0) return;
    this.handshakeTimer = setTimeout(() => this.onHandshakeTick(), this.handshakeRetryMs);
  }

  private clearHandshakeTimer(): void {
    if (!this.handshakeTimer) return;
    clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
  }

  /**
   * The guest has not answered `welcome` yet. Retransmit the exact same welcome (same commit, same
   * host nonce) so a lost welcome — or a lost hello — cannot wedge the handshake; after the last
   * attempt drop the peer so the room goes back to listening with a visible error.
   */
  private onHandshakeTick(): void {
    this.handshakeTimer = null;
    if (this._phase !== 'handshaking' || !this.peer) return;
    this.handshakeTries += 1;
    if (this.handshakeTries > this.handshakeAttempts) {
      this.killPeer('handshake-timeout');
      this.listener?.onError?.(
        new NetError('timeout', '对方长时间没有回应，请让对方重新加入。'),
      );
      return;
    }
    if (!this.sendWelcome()) {
      this.killPeer('send-failed');
      this.listener?.onError?.(new NetError('closed', '连接已断开，请让对方重新加入'));
      return;
    }
    this.armHandshakeTimer();
  }

  /** Reject the pending join request and keep listening for someone else. */
  declineJoin(): void {
    if (this._phase !== 'admitting' || !this.peer) return;
    this.refuseCurrent('declined');
  }

  // ---- Moves -----------------------------------------------------------------------------------

  submitLocalMove(move: Move): Promise<MoveEvent> {
    if (this._phase !== 'playing' || !this._game) {
      return Promise.reject(new NetError('gameOver', '对局已结束'));
    }
    const game = this._game;
    if (game.sideToMove !== this._hostColor) {
      return Promise.reject(new NetError('notYourTurn', '还没轮到你落子'));
    }
    if (!game.isSelectable(move)) {
      return Promise.reject(new NetError('illegal', '这一步走不了，请另选一步'));
    }
    let event: MoveEvent;
    try {
      event = game.apply(move);
    } catch (error) {
      return Promise.reject(new NetError('illegal', (error as Error).message));
    }
    const wire = redactEventFor(event, other(this._hostColor), this.mode);
    this.sentEvents.push(wire);
    const final = game.result ? this.finalPayload() : undefined;
    const done = game.result !== null;
    this.send({
      v: 1,
      t: 'move',
      seq: game.ply,
      event: wire,
      ...(final ? { final } : {}),
    });
    if (done) this._phase = 'over';
    return Promise.resolve(event);
  }

  async resign(): Promise<GameResult | null> {
    if (this._phase !== 'playing' || !this._game || this._game.result) return this._game?.result ?? null;
    const result = this._game.resign(this._hostColor, `${colorLabel(this._hostColor)}认输`);
    this.sendOver(result);
    this._phase = 'over';
    return result;
  }

  requestRematch(): Promise<boolean> {
    if (this._phase !== 'over' || !this.peer) return Promise.resolve(false);
    if (this.rematchOut) return new Promise((resolve) => {
      // Piggy-back on the existing offer: resolve alongside its own waiter.
      const previous = this.rematchOut;
      if (!previous) return resolve(false);
      const wrap = previous.resolve;
      previous.resolve = (ok: boolean) => {
        wrap(ok);
        resolve(ok);
      };
    });
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.settleRematch(false), 30_000);
      this.rematchOut = { resolve, timer };
      this.send({ v: 1, t: 'rematchOffer', from: this._hostColor });
    });
  }

  respondRematch(accept: boolean): void {
    if (this._phase !== 'over' || !this.peer || !this.rematchIncoming) return;
    this.rematchIncoming = false;
    if (!accept) {
      this.send({ v: 1, t: 'rematchDecline', from: this._hostColor });
      return;
    }
    this.send({ v: 1, t: 'rematchAccept', from: this._hostColor });
    this.beginRematchHandshake();
  }

  syncNow(): void {
    // The host is authoritative; nothing to request.
  }

  setForeground(foreground: boolean): void {
    this.foreground = foreground;
    if (foreground) {
      this.lastSeen = this.now();
      this.lastPing = this.now();
    }
  }

  async leave(reason = 'bye'): Promise<void> {
    if (this._phase === 'closed') return;
    const peer = this.peer;
    if (this._phase === 'playing' && this._game && !this._game.result && peer) {
      const result = this._game.resign(this._hostColor, `${colorLabel(this._hostColor)}退出对局`);
      try {
        peer.send(encodeMessage({ v: 1, t: 'over', result, final: this.finalPayload() }));
      } catch {
        // The link is already gone; the local result still stands.
      }
    }
    if (peer) {
      try {
        peer.send(encodeMessage({ v: 1, t: 'bye', reason }));
      } catch {
        // ignore
      }
    }
    this.finishClosed(peer);
  }

  dispose(): void {
    const peer = this.peer;
    this.finishClosed(peer);
  }

  // ---- Inbound ---------------------------------------------------------------------------------

  private handlePeer(peer: LinkTransport): void {
    if (this._phase !== 'listening' || this.peer) {
      try {
        peer.send(encodeMessage({ v: 1, t: 'refuse', reason: 'busy' }));
      } catch {
        // ignore
      }
      peer.close();
      return;
    }
    this.peer = peer;
    this._phase = 'admitting';
    this.guestAppVersion = '';
    this.lastSeen = this.now();
    this.unsubLine = peer.onLine((line) => this.handleLine(line));
    this.unsubClose = peer.onClose((error) => this.handlePeerClose(error));
  }

  private handleLine(line: string): void {
    if (this._phase === 'closed') return;
    this.lastSeen = this.now();
    let msg: NetMessage;
    try {
      msg = decodeMessage(line);
    } catch (error) {
      this.protocolViolation(error);
      return;
    }
    if (msg.t === 'ping') {
      this.send({ v: 1, t: 'pong', ts: msg.ts });
      return;
    }
    if (msg.t === 'pong') return;
    if (msg.t === 'bye') {
      this.handleBye(msg.reason);
      return;
    }
    switch (this._phase) {
      case 'admitting':
        if (msg.t !== 'join') return this.protocolViolation(new ProtocolError('expected join'));
        this.guestAppVersion = msg.appVersion;
        this.listener?.onJoinRequest?.({ appVersion: msg.appVersion });
        return;
      case 'handshaking':
        if (msg.t !== 'hello') return this.protocolViolation(new ProtocolError('expected hello'));
        if (!isNonceHex(msg.guestNonce)) return this.protocolViolation(new ProtocolError('bad guest nonce'));
        this.clearHandshakeTimer();
        this.guestNonce = msg.guestNonce;
        this.beginMatch();
        return;
      case 'playing':
        switch (msg.t) {
          case 'hello':
            // The guest repeats hello while it has not seen `start` (our start was lost): resend the
            // exact same start. Duplicate handshake frames must never end a live match.
            if (msg.guestNonce === this.guestNonce && this.lastStart) this.send(this.lastStart);
            return;
          case 'intent':
            this.handleIntent(msg);
            return;
          case 'syncRequest':
            this.sendState();
            return;
          case 'rematchOffer':
            this.protocolViolation(new ProtocolError('rematch offer during play'));
            return;
          default:
            return this.protocolViolation(new ProtocolError(`unexpected ${msg.t} while playing`));
        }
      case 'over':
        switch (msg.t) {
          case 'hello':
            if (msg.guestNonce === this.guestNonce && this.lastStart) this.send(this.lastStart);
            return;
          case 'syncRequest':
            this.sendState();
            return;
          case 'rematchOffer':
            if (this.rematchIncoming) return;
            this.rematchIncoming = true;
            this.listener?.onRematchOffer?.(other(this._hostColor));
            return;
          case 'rematchAccept':
            if (!this.rematchOut) return;
            this.settleRematch(true);
            this.beginRematchHandshake();
            return;
          case 'rematchDecline':
            this.settleRematch(false);
            return;
          default:
            return this.protocolViolation(new ProtocolError(`unexpected ${msg.t} after the game`));
        }
      default:
        return this.protocolViolation(new ProtocolError(`unexpected ${msg.t} in phase ${this._phase}`));
    }
  }

  private handleIntent(msg: Extract<NetMessage, { t: 'intent' }>): void {
    const game = this._game;
    if (!game) return;
    const reject = (reason: 'illegal' | 'notYourTurn' | 'stale' | 'gameOver'): void => {
      this.send({ v: 1, t: 'reject', id: msg.id, reason });
    };
    if (this._phase !== 'playing' || game.result) {
      reject('gameOver');
      return;
    }
    if (msg.kind === 'resign') {
      const result = game.resign(other(this._hostColor), `${colorLabel(other(this._hostColor))}认输`);
      this.sendOver(result);
      this._phase = 'over';
      this.listener?.onOver?.(result);
      return;
    }
    if (game.sideToMove !== other(this._hostColor)) {
      reject('notYourTurn');
      return;
    }
    if (msg.ply !== game.ply) {
      reject('stale');
      return;
    }
    if (!game.isSelectable(msg.move)) {
      reject('illegal');
      return;
    }
    let event: MoveEvent;
    try {
      event = game.apply(msg.move);
    } catch {
      reject('illegal');
      return;
    }
    const wire = redactEventFor(event, other(this._hostColor), this.mode);
    this.sentEvents.push(wire);
    const final = game.result ? this.finalPayload() : undefined;
    const done = game.result !== null;
    this.send({
      v: 1,
      t: 'move',
      seq: game.ply,
      event: wire,
      ackId: msg.id,
      ...(final ? { final } : {}),
    });
    if (done) this._phase = 'over';
    this.listener?.onMove?.(event);
  }

  private handleBye(reason: string): void {
    const peer = this.peer;
    this.detachPeer();
    if (peer) {
      try {
        peer.close();
      } catch {
        // ignore
      }
    }
    this.peerGone(reason || 'bye');
  }

  private handlePeerClose(error?: string): void {
    this.detachPeer();
    this.peerGone(error ?? 'closed');
  }

  private peerGone(reason: string): void {
    if (this._phase === 'closed') return;
    this.clearHandshakeTimer();
    this.settleRematch(false);
    this.rematchIncoming = false;
    if (this._phase === 'playing' && this._game && !this._game.result) {
      const result = this._game.resign(other(this._hostColor), '对方已断开连接');
      this._phase = 'over';
      this.listener?.onPeerLeft?.({ duringGame: true, reason });
      this.listener?.onOver?.(result);
      return;
    }
    if (this._phase === 'admitting' || this._phase === 'handshaking') {
      this._phase = 'listening';
      this.listener?.onPeerLeft?.({ duringGame: false, reason });
      return;
    }
    if (this._phase === 'over') {
      this.listener?.onPeerLeft?.({ duringGame: false, reason });
    }
  }

  // ---- Handshake / match lifecycle -------------------------------------------------------------

  private beginRematchHandshake(): void {
    if (!this.peer) return;
    this.clearHandshakeTimer();
    this.rematchIncoming = false;
    this._hostColor = other(this._hostColor);
    this.hostNonce = this.makeNonce();
    this.commit = dealCommit(this.hostNonce);
    this._phase = 'handshaking';
    this.handshakeTries = 0;
    if (!this.sendWelcome()) {
      this.killPeer('send-failed');
      this.listener?.onError?.(new NetError('closed', '连接已断开，请重新加入'));
      return;
    }
    this.armHandshakeTimer();
  }

  private makeStartMessage(yourColor: Color, initial: ReturnType<typeof maskedDealFromBoard>): NetMessage {
    return {
      v: 1,
      t: 'start',
      yourColor,
      hostColor: this._hostColor,
      mode: this.mode,
      initial,
      idlePlies: this.idlePlies,
    };
  }

  private beginMatch(): void {
    let game: JieqiGame;
    try {
      const seed = deriveDealSeed(this.hostNonce, this.guestNonce);
      game = JieqiGame.create({ seed, mode: this.mode, idlePlies: this.idlePlies });
    } catch (error) {
      this.killPeer('protocol');
      this.listener?.onError?.(new NetError('internal', (error as Error).message));
      return;
    }
    const first = this._game === null;
    this._game = game;
    this._initial = game.board.clone();
    this.sentEvents = [];
    this._verification = 'host';
    this._phase = 'playing';
    this.lastStart = this.makeStartMessage(
      other(this._hostColor),
      maskedDealFromBoard(game.board, this.mode),
    );
    this.send(this.lastStart);
    if (first) this.listener?.onReady?.();
    else this.listener?.onRematchStarted?.();
  }

  private finalPayload(): FinalPayload {
    const game = this.game;
    const result = game.result;
    if (!result) throw new Error('finalPayload: the game is not over');
    const key = game.board.keyPair;
    return { result, hostNonce: this.hostNonce, finalKey: { h1: key.h1, h2: key.h2 } };
  }

  private sendOver(result: GameResult): void {
    const final = this.finalPayload();
    this.send({ v: 1, t: 'over', result, final });
  }

  private sendState(): void {
    const game = this._game;
    if (!game) return;
    const final = game.result ? this.finalPayload() : undefined;
    this.send({
      v: 1,
      t: 'state',
      seq: game.ply,
      events: this.sentEvents.map((event) => redactEventFor(event, other(this._hostColor), this.mode)),
      result: game.result,
      ...(final ? { final } : {}),
    });
  }

  // ---- Transport helpers -----------------------------------------------------------------------

  private send(msg: NetMessage): boolean {
    if (!this.peer) return false;
    try {
      this.peer.send(encodeMessage(msg));
      return true;
    } catch {
      return false;
    }
  }

  private detachPeer(): void {
    this.unsubLine?.();
    this.unsubLine = null;
    this.unsubClose?.();
    this.unsubClose = null;
    this.peer = null;
  }

  private refuseCurrent(reason: RefuseReason): void {
    const peer = this.peer;
    this.detachPeer();
    if (peer) {
      try {
        peer.send(encodeMessage({ v: 1, t: 'refuse', reason }));
      } catch {
        // ignore
      }
      try {
        peer.close();
      } catch {
        // ignore
      }
    }
    if (this._phase === 'admitting') this._phase = 'listening';
  }

  private protocolViolation(error: unknown): void {
    this.listener?.onError?.(
      new NetError('protocol', error instanceof Error ? error.message : '协议错误'),
    );
    const peer = this.peer;
    this.detachPeer();
    if (peer) {
      try {
        peer.send(encodeMessage({ v: 1, t: 'refuse', reason: 'protocol' }));
      } catch {
        // ignore
      }
      try {
        peer.close();
      } catch {
        // ignore
      }
    }
    this.peerGone('protocol');
  }

  /** Drops a peer mid-handshake or mid-game after an internal impossibility. */
  private killPeer(reason: string): void {
    const peer = this.peer;
    this.detachPeer();
    if (peer) {
      try {
        peer.close();
      } catch {
        // ignore
      }
    }
    this.peerGone(reason);
  }

  private settleRematch(ok: boolean): void {
    const pending = this.rematchOut;
    this.rematchOut = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.resolve(ok);
    }
  }

  private finishClosed(peer: LinkTransport | null): void {
    if (this._phase === 'closed') return;
    this._phase = 'closed';
    this.clearHandshakeTimer();
    this.settleRematch(false);
    this.rematchIncoming = false;
    this.detachPeer();
    this.unsubPeer?.();
    this.unsubPeer = null;
    if (this.timer) clearInterval(this.timer);
    try {
      this.endpoint.close();
    } catch {
      // ignore
    }
    try {
      peer?.close();
    } catch {
      // ignore
    }
  }

  // ---- Heartbeat -------------------------------------------------------------------------------

  private tick(): void {
    if (this._phase === 'closed' || !this.peer || !this.foreground) return;
    const now = this.now();
    if (now - this.lastSeen > this.timeoutMs) {
      const peer = this.peer;
      this.detachPeer();
      try {
        peer?.close();
      } catch {
        // ignore
      }
      this.listener?.onError?.(new NetError('timeout', '对方长时间无响应'));
      this.peerGone('timeout');
      return;
    }
    if (now - this.lastPing >= this.pingMs) {
      this.lastPing = now;
      this.send({ v: 1, t: 'ping', ts: now });
    }
  }
}
