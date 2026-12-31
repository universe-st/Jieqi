/**
 * The guest side of an online match: a shadow engine that follows the host's authoritative events.
 *
 * Lifecycle: join → welcome(commit) → hello(guestNonce) → start(masked deal) → playing → over.
 * A rematch simply repeats welcome → hello → start on the same link.
 *
 * The guest never trusts an event blindly: every move is applied to its own shadow `JieqiGame` with
 * the revealed identity the host supplied, the public outcome (check, duel, capture shape) is
 * recomputed locally and compared, and a mismatch asks for a full resync. At the end the committed
 * seed lets it rebuild the whole game and verify the host's final key.
 */

import type { Board } from '../core/board';
import { JieqiGame, type GameResult, type MoveEvent } from '../core/rules';
import { other, type Color, type GameMode, type Move } from '../core/types';
import { randomNonceHex } from './commit';
import {
  decodeMessage,
  encodeMessage,
  type FinalPayload,
  type MaskedDeal,
  type NetMessage,
} from './protocol';
import {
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
import {
  applyAuthoritative,
  createShadowGame,
  verifyFinal,
  type FinalVerification,
} from './shadow';
import type { LinkKind, LinkTransport } from './transport';

export interface GuestSessionOptions {
  transport: LinkTransport;
  appVersion: string;
  heartbeat?: HeartbeatOptions;
  /** Handshake retransmit interval in ms; 0 disables handshake retransmits/timeouts (tests). */
  handshakeRetryMs?: number;
  /** Extra hello retransmits before giving up on the host's `start`. */
  handshakeAttempts?: number;
  nonce?: () => string;
  now?: () => number;
}

type GuestPhase = 'joining' | 'starting' | 'playing' | 'over' | 'closed';

interface PendingMove {
  id: number;
  resolve: (event: MoveEvent) => void;
  reject: (error: NetError) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const REJECT_TEXT: Record<string, string> = {
  illegal: '房主判定这一步不合法，已同步棋局',
  notYourTurn: '还没轮到你落子，已同步棋局',
  stale: '棋局状态已更新，已重新同步',
  gameOver: '对局已经结束',
};

export class GuestSession implements OnlineSession {
  readonly role = 'guest' as const;
  readonly link: LinkKind;

  private readonly transport: LinkTransport;
  private readonly appVersion: string;
  private readonly pingMs: number;
  private readonly timeoutMs: number;
  private readonly handshakeRetryMs: number;
  private readonly handshakeAttempts: number;
  private readonly now: () => number;
  private readonly makeNonce: () => string;

  private _phase: GuestPhase = 'joining';
  private listener: SessionListener | null = null;
  private unsubLine: (() => void) | null = null;
  private unsubClose: (() => void) | null = null;

  private _mode: GameMode = 'standard';
  private _hostColor: Color = 'red';
  private _myColor: Color = 'black';
  private commit = '';
  private guestNonce = '';
  private idlePlies = 80;

  private _game: JieqiGame | null = null;
  private maskedDeal: MaskedDeal | null = null;
  private _maskedInitial: Board | null = null;
  private _initial: Board | null = null;
  private wireEvents: MoveEvent[] = [];
  private derivedEvents: MoveEvent[] = [];
  private _verification: VerificationState = 'pending';
  private _result: GameResult | null = null;
  private hadMatch = false;

  private intentCounter = 0;
  private pendingMove: PendingMove | null = null;
  private pendingResign: {
    resolve: (result: GameResult | null) => void;
    reject: (error: NetError) => void;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  private rematchOut: {
    resolve: (ok: boolean) => void;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  private rematchIncoming = false;
  private rematchAccepted = false;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTries = 0;

  private readonly timer: ReturnType<typeof setInterval> | null = null;
  private lastSeen = 0;
  private lastPing = 0;
  private foreground = true;

  constructor(options: GuestSessionOptions) {
    this.transport = options.transport;
    this.link = options.transport.kind;
    this.appVersion = options.appVersion;
    this.pingMs = options.heartbeat?.pingMs ?? DEFAULT_PING_MS;
    this.timeoutMs = options.heartbeat?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.handshakeRetryMs = options.handshakeRetryMs ?? DEFAULT_HANDSHAKE_RETRY_MS;
    this.handshakeAttempts = options.handshakeAttempts ?? DEFAULT_HANDSHAKE_ATTEMPTS;
    this.now = options.now ?? (() => Date.now());
    this.makeNonce = options.nonce ?? (() => randomNonceHex());
    this.unsubLine = this.transport.onLine((line) => this.handleLine(line));
    this.unsubClose = this.transport.onClose((error) => this.peerGone(error ?? 'closed'));
    this.lastSeen = this.now();
    this.lastPing = this.lastSeen;
    if (this.pingMs > 0) this.timer = setInterval(() => this.tick(), this.pingMs);
    this.send({ v: 1, t: 'join', appVersion: this.appVersion });
  }

  // ---- OnlineSession getters -------------------------------------------------------------------

  get mode(): GameMode {
    return this._mode;
  }

  get myColor(): Color {
    return this._myColor;
  }

  get opponentColor(): Color {
    return other(this._myColor);
  }

  get game(): JieqiGame {
    if (!this._game) throw new Error('GuestSession: the match has not started');
    return this._game;
  }

  get initialBoard(): Board {
    if (!this._initial) throw new Error('GuestSession: the match has not started');
    return this._initial;
  }

  get result(): GameResult | null {
    return this._result ?? this._game?.result ?? null;
  }

  get verification(): VerificationState {
    return this._verification;
  }

  get peerPresent(): boolean {
    return this._phase !== 'closed';
  }

  get rematchPending(): boolean {
    return this.rematchOut !== null;
  }

  setListener(listener: SessionListener | null): void {
    this.listener = listener;
  }

  // ---- Actions ---------------------------------------------------------------------------------

  submitLocalMove(move: Move): Promise<MoveEvent> {
    if (this._phase !== 'playing' || !this._game) {
      return Promise.reject(new NetError('gameOver', '对局已结束'));
    }
    const game = this._game;
    if (game.result) return Promise.reject(new NetError('gameOver', '对局已结束'));
    if (game.sideToMove !== this._myColor) {
      return Promise.reject(new NetError('notYourTurn', '还没轮到你落子'));
    }
    if (this.pendingMove) return Promise.reject(new NetError('internal', '上一手还在等待确认'));
    if (!game.isSelectable(move)) {
      return Promise.reject(new NetError('illegal', '这一步走不了，请另选一步'));
    }
    const id = ++this.intentCounter;
    return new Promise<MoveEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingMove?.id !== id) return;
        this.pendingMove = null;
        reject(new NetError('timeout', '房主长时间没有回应，正在重新同步'));
        this.syncNow();
      }, 15_000);
      this.pendingMove = { id, resolve, reject, timer };
      this.send({ v: 1, t: 'intent', id, kind: 'move', ply: game.ply, move });
      this.listener?.onStatus?.('等待房主确认…');
    });
  }

  resign(): Promise<GameResult | null> {
    if (this._phase !== 'playing' || !this._game || this._game.result) {
      return Promise.resolve(this.result);
    }
    if (this.pendingResign) {
      return new Promise((resolve, reject) => {
        const previous = this.pendingResign;
        if (!previous) return resolve(null);
        const prevResolve = previous.resolve;
        const prevReject = previous.reject;
        previous.resolve = (result) => {
          prevResolve(result);
          resolve(result);
        };
        previous.reject = (error) => {
          prevReject(error);
          reject(error);
        };
      });
    }
    return new Promise<GameResult | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pendingResign) return;
        this.pendingResign = null;
        reject(new NetError('timeout', '房主长时间没有回应'));
      }, 15_000);
      this.pendingResign = { resolve, reject, timer };
      this.send({ v: 1, t: 'intent', id: ++this.intentCounter, kind: 'resign' });
      this.listener?.onStatus?.('认输请求已发送，等待房主确认…');
    });
  }

  requestRematch(): Promise<boolean> {
    if (this._phase !== 'over' || !this.peerPresent) return Promise.resolve(false);
    if (this.rematchOut) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.settleRematch(false), 30_000);
      this.rematchOut = { resolve, timer };
      this.send({ v: 1, t: 'rematchOffer', from: this._myColor });
    });
  }

  respondRematch(accept: boolean): void {
    if (this._phase !== 'over' || !this.peerPresent || !this.rematchIncoming) return;
    this.rematchIncoming = false;
    this.send({ v: 1, t: accept ? 'rematchAccept' : 'rematchDecline', from: this._myColor });
    if (accept) this.rematchAccepted = true;
  }

  syncNow(): void {
    if (this._phase !== 'playing' || !this.peerPresent) return;
    this.send({ v: 1, t: 'syncRequest', afterSeq: this.wireEvents.length });
  }

  setForeground(foreground: boolean): void {
    this.foreground = foreground;
    if (foreground) {
      this.lastSeen = this.now();
      this.lastPing = this.now();
      if (this._phase === 'playing') this.syncNow();
    }
  }

  async leave(reason = 'bye'): Promise<void> {
    if (this._phase === 'closed') return;
    if (this._phase === 'playing' && this._game && !this._game.result) {
      this.send({ v: 1, t: 'intent', id: ++this.intentCounter, kind: 'resign' });
    }
    this.send({ v: 1, t: 'bye', reason });
    this.finishClosed();
  }

  dispose(): void {
    this.finishClosed();
  }

  // ---- Inbound ---------------------------------------------------------------------------------

  private handleLine(line: string): void {
    if (this._phase === 'closed') return;
    this.lastSeen = this.now();
    let msg: NetMessage;
    try {
      msg = decodeMessage(line);
    } catch (error) {
      this.listener?.onError?.(
        new NetError('protocol', error instanceof Error ? error.message : '协议错误'),
      );
      this.finishClosed();
      this.listener?.onPeerLeft?.({ duringGame: this._phase === 'playing', reason: 'protocol' });
      return;
    }
    if (msg.t === 'ping') {
      this.send({ v: 1, t: 'pong', ts: msg.ts });
      return;
    }
    if (msg.t === 'pong') return;
    if (msg.t === 'bye') {
      this.peerGone(msg.reason || 'bye');
      return;
    }
    switch (msg.t) {
      case 'refuse': {
        const wasJoining = this._phase === 'joining';
        this.listener?.onRefused?.(msg.reason);
        this.finishClosed();
        if (!wasJoining) this.listener?.onPeerLeft?.({ duringGame: false, reason: 'refused' });
        return;
      }
      case 'welcome':
        this.handleWelcome(msg);
        return;
      case 'start':
        this.handleStart(msg);
        return;
      case 'move':
        this.handleMove(msg);
        return;
      case 'reject':
        this.handleReject(msg);
        return;
      case 'over':
        this.handleOver(msg.result, msg.final);
        return;
      case 'state':
        this.handleState(msg);
        return;
      case 'rematchOffer':
        if (this._phase !== 'over' || this.rematchIncoming) return;
        this.rematchIncoming = true;
        this.listener?.onRematchOffer?.(msg.from);
        return;
      case 'rematchAccept':
        if (this._phase !== 'over' || !this.rematchOut) return;
        this.rematchAccepted = true;
        this.settleRematch(true);
        return;
      case 'rematchDecline':
        if (this._phase !== 'over') return;
        this.settleRematch(false);
        this.listener?.onStatus?.('对方拒绝了再来一局');
        return;
      default:
        this.listener?.onError?.(new NetError('protocol', `unexpected message: ${msg.t}`));
        return;
    }
  }

  private handleWelcome(msg: Extract<NetMessage, { t: 'welcome' }>): void {
    if (this._phase === 'starting') {
      // The host retransmitted its welcome because our hello did not arrive: answer with the same
      // hello (same guest nonce) instead of treating the duplicate as a protocol error.
      if (msg.commit === this.commit) this.sendHello();
      return;
    }
    if (this._phase === 'playing') {
      // A late duplicate of the welcome for the match already in progress: nothing to do.
      return;
    }
    if (this._phase !== 'joining' && this._phase !== 'over') {
      this.listener?.onError?.(new NetError('protocol', 'welcome in an unexpected phase'));
      return;
    }
    if (this._phase === 'over' && !this.rematchAccepted) {
      // Host started a fresh handshake without an accepted rematch offer.
      this.listener?.onError?.(new NetError('protocol', 'welcome without an accepted rematch'));
      return;
    }
    this._mode = msg.mode;
    this._hostColor = msg.hostColor;
    this._myColor = other(msg.hostColor);
    this.commit = msg.commit;
    this.guestNonce = this.makeNonce();
    this._phase = 'starting';
    this.handshakeTries = 0;
    this.sendHello();
  }

  private sendHello(): void {
    if (!this.send({ v: 1, t: 'hello', guestNonce: this.guestNonce })) {
      this.failHandshake('无法向房主发送握手消息，请重新加入');
      return;
    }
    this.armHandshakeTimer();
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
   * We sent `hello` and have not seen `start`. Retransmit the same hello (the host answers a repeated
   * hello with the same start); after the last attempt give up with a visible error instead of
   * waiting forever while heartbeats keep the link alive.
   */
  private onHandshakeTick(): void {
    this.handshakeTimer = null;
    if (this._phase !== 'starting') return;
    this.handshakeTries += 1;
    if (this.handshakeTries > this.handshakeAttempts) {
      this.failHandshake('房主长时间没有回应，请重新加入。');
      return;
    }
    if (!this.send({ v: 1, t: 'hello', guestNonce: this.guestNonce })) {
      this.failHandshake('连接已断开，请重试。');
      return;
    }
    this.armHandshakeTimer();
  }

  private failHandshake(message: string): void {
    this.peerGone('handshake-timeout');
    this.listener?.onError?.(new NetError('timeout', message));
  }

  private handleStart(msg: Extract<NetMessage, { t: 'start' }>): void {
    if (this._phase === 'playing' || this._phase === 'over') {
      // A duplicate `start` from a host that did not see our last hello ack: the match is already
      // running with this deal, so ignore the copy rather than treating it as a protocol error.
      return;
    }
    if (this._phase !== 'starting') {
      this.listener?.onError?.(new NetError('protocol', 'start in an unexpected phase'));
      return;
    }
    if (msg.mode !== this._mode || msg.hostColor !== this._hostColor || msg.yourColor !== other(this._hostColor)) {
      this.listener?.onError?.(new NetError('protocol', 'start disagrees with welcome'));
      return;
    }
    this.clearHandshakeTimer();
    let game: JieqiGame;
    try {
      game = createShadowGame(msg.initial, msg.mode, msg.idlePlies);
    } catch (error) {
      this.listener?.onError?.(new NetError('protocol', (error as Error).message));
      return;
    }
    const rematch = this.hadMatch;
    this.hadMatch = true;
    this._mode = msg.mode;
    this._myColor = msg.yourColor;
    this._hostColor = msg.hostColor;
    this.idlePlies = msg.idlePlies;
    this.maskedDeal = {
      side: msg.initial.side,
      pieces: msg.initial.pieces.map((p) => ({ ...p })),
    };
    this._game = game;
    this._maskedInitial = game.board.clone();
    this._initial = this._maskedInitial;
    this.wireEvents = [];
    this.derivedEvents = [];
    this._verification = 'pending';
    this._result = null;
    this.pendingMove = null;
    this.pendingResign = null;
    this.rematchIncoming = false;
    this.rematchAccepted = false;
    this._phase = 'playing';
    if (rematch) {
      this.settleRematch(true);
      this.listener?.onRematchStarted?.();
    } else {
      this.listener?.onReady?.();
    }
  }

  private handleMove(msg: Extract<NetMessage, { t: 'move' }>): void {
    const game = this._game;
    if (!game || this._phase !== 'playing') {
      this.requestResync('move in an unexpected phase');
      return;
    }
    if (msg.seq !== game.ply + 1) {
      this.requestResync('move sequence gap');
      return;
    }
    let derived: MoveEvent;
    try {
      derived = applyAuthoritative(game, msg.event, this._myColor);
    } catch (error) {
      this.requestResync((error as Error).message);
      return;
    }
    this.wireEvents.push(msg.event);
    this.derivedEvents.push(derived);

    let finalReplaced = false;
    if (msg.final) {
      finalReplaced = this.finalize(msg.final);
      this._result = msg.final.result;
      if (this.pendingResign) {
        const pending = this.pendingResign;
        this.pendingResign = null;
        if (pending.timer) clearTimeout(pending.timer);
        pending.resolve(msg.final.result);
      }
    }
    void finalReplaced;

    const pending = this.pendingMove;
    if (pending && msg.ackId === pending.id) {
      this.pendingMove = null;
      if (pending.timer) clearTimeout(pending.timer);
      pending.resolve(derived);
    } else if (pending && msg.event.color === this._myColor) {
      // Our own colour moved without acking our pending intent: the host and guest disagree.
      this.requestResync('own move arrived without matching ack');
      return;
    } else {
      this.listener?.onMove?.(derived);
    }
    if (msg.final) {
      this._phase = 'over';
      if (pending && msg.ackId === pending.id) {
        // The scene's finishIfOver runs from the resolved local submission.
      }
    }
  }

  private handleReject(msg: Extract<NetMessage, { t: 'reject' }>): void {
    const pending = this.pendingMove;
    if (pending && pending.id === msg.id) {
      this.pendingMove = null;
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new NetError(msg.reason, REJECT_TEXT[msg.reason] ?? msg.reason));
    }
    this.listener?.onStatus?.(REJECT_TEXT[msg.reason] ?? '房主未接受这一步');
    this.requestResync(`reject:${msg.reason}`);
  }

  private handleOver(result: GameResult, final: FinalPayload): void {
    const game = this._game;
    if (!game) return;
    this.finalize(final);
    this._result = result;
    if (this._game) this._game.result = result;
    this._phase = 'over';
    const pendingResign = this.pendingResign;
    this.pendingResign = null;
    if (pendingResign) {
      if (pendingResign.timer) clearTimeout(pendingResign.timer);
      pendingResign.resolve(result);
    }
    const pendingMove = this.pendingMove;
    if (pendingMove) {
      this.pendingMove = null;
      if (pendingMove.timer) clearTimeout(pendingMove.timer);
      pendingMove.reject(new NetError('gameOver', '对局已经结束'));
    }
    this.listener?.onOver?.(result);
  }

  private handleState(msg: Extract<NetMessage, { t: 'state' }>): void {
    if (!this.maskedDeal) return;
    let game: JieqiGame;
    const derived: MoveEvent[] = [];
    try {
      game = createShadowGame(this.maskedDeal, this._mode, this.idlePlies);
      for (const event of msg.events) {
        derived.push(applyAuthoritative(game, event, this._myColor));
      }
    } catch (error) {
      this.listener?.onError?.(new NetError('sync', (error as Error).message));
      return;
    }
    this._game = game;
    this._initial = this._maskedInitial;
    this.wireEvents = [...msg.events];
    this.derivedEvents = derived;
    const pendingMove = this.pendingMove;
    if (pendingMove) {
      this.pendingMove = null;
      if (pendingMove.timer) clearTimeout(pendingMove.timer);
      pendingMove.reject(new NetError('sync', '已重新同步棋局，请重新落子'));
    }
    if (msg.final) {
      this.finalize(msg.final);
      this._result = msg.result ?? msg.final.result;
      if (this._game) this._game.result = this._result;
      this._phase = 'over';
      const pendingResign = this.pendingResign;
      this.pendingResign = null;
      if (pendingResign) {
        if (pendingResign.timer) clearTimeout(pendingResign.timer);
        pendingResign.resolve(this._result);
      }
      this.listener?.onResync?.(this.game, derived);
      this.listener?.onOver?.(this._result as GameResult);
      return;
    }
    this._phase = 'playing';
    this.listener?.onResync?.(this.game, derived);
  }

  private requestResync(why: string): void {
    this.listener?.onError?.(new NetError('sync', why));
    if (this._phase === 'playing') {
      this.send({ v: 1, t: 'syncRequest', afterSeq: this.wireEvents.length });
    }
  }

  /**
   * Applies the host's final disclosure: rebuild + verify the real game from the committed seed, and
   * swap the shadow for the full-truth game when the verification passes. Returns whether it did.
   */
  private finalize(final: FinalPayload): boolean {
    if (!this.commit || !this.guestNonce || !this._game) {
      this._verification = 'failed';
      this.listener?.onVerification?.('failed');
      return false;
    }
    const check: FinalVerification = verifyFinal({
      mode: this._mode,
      idlePlies: this.idlePlies,
      commit: this.commit,
      hostNonce: final.hostNonce,
      guestNonce: this.guestNonce,
      moveList: this.wireEvents.map((event) => event.move),
      payload: final,
    });
    if (!check.ok || !check.game || !check.initial) {
      this._verification = 'failed';
      this._result = final.result;
      if (this._game) this._game.result = final.result;
      this.listener?.onVerification?.('failed');
      this.listener?.onStatus?.(`终局校验未通过：${check.reason ?? '不一致'}`);
      return false;
    }
    this._game = check.game;
    this._initial = check.initial;
    this._verification = 'ok';
    this._result = final.result;
    this.listener?.onVerification?.('ok');
    return true;
  }

  private peerGone(reason: string): void {
    if (this._phase === 'closed') return;
    const duringGame = this._phase === 'playing';
    const pendingResign = this.pendingResign;
    this.pendingResign = null;
    if (pendingResign) {
      if (pendingResign.timer) clearTimeout(pendingResign.timer);
      pendingResign.reject(new NetError('closed', '连接已断开'));
    }
    const pending = this.pendingMove;
    this.pendingMove = null;
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new NetError('closed', '连接已断开'));
    }
    this.settleRematch(false);
    this.finishClosed();
    this.listener?.onPeerLeft?.({ duringGame, reason });
  }

  private settleRematch(ok: boolean): void {
    const pending = this.rematchOut;
    this.rematchOut = null;
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.resolve(ok);
    }
  }

  private send(msg: NetMessage): boolean {
    if (this._phase === 'closed') return false;
    try {
      this.transport.send(encodeMessage(msg));
      return true;
    } catch {
      return false;
    }
  }

  private finishClosed(): void {
    if (this._phase === 'closed') return;
    this._phase = 'closed';
    this.clearHandshakeTimer();
    this.unsubLine?.();
    this.unsubLine = null;
    this.unsubClose?.();
    this.unsubClose = null;
    if (this.timer) clearInterval(this.timer);
    try {
      this.transport.close();
    } catch {
      // ignore
    }
  }

  private tick(): void {
    if (this._phase === 'closed' || !this.foreground) return;
    const now = this.now();
    if (now - this.lastSeen > this.timeoutMs) {
      this.listener?.onError?.(new NetError('timeout', '与房主的连接长时间无响应'));
      this.peerGone('timeout');
      return;
    }
    if (now - this.lastPing >= this.pingMs) {
      this.lastPing = now;
      this.send({ v: 1, t: 'ping', ts: now });
    }
  }
}
