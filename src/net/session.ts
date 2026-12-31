/**
 * Shared vocabulary for the two ends of an online match: what the scene/UI can call, and what the
 * sessions report back. Kept separate from host.ts / guest.ts so GameScene and the lobby depend on
 * the interface, not on either implementation.
 */

import type { Board } from '../core/board';
import type { GameResult, JieqiGame, MoveEvent } from '../core/rules';
import type { Color, GameMode, Move } from '../core/types';
import type { RefuseReason } from './protocol';
import type { LinkKind } from './transport';

export type SessionRole = 'host' | 'guest';
export type VerificationState = 'pending' | 'host' | 'ok' | 'failed' | 'skipped';

export type NetErrorCode =
  | 'protocol'
  | 'declined'
  | 'busy'
  | 'closed'
  | 'timeout'
  | 'illegal'
  | 'notYourTurn'
  | 'stale'
  | 'gameOver'
  | 'sync'
  | 'rematchDeclined'
  | 'internal';

export class NetError extends Error {
  readonly code: NetErrorCode;
  constructor(code: NetErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'NetError';
    this.code = code;
  }
}

export interface PeerLeftInfo {
  /** True when the peer vanished while the game was still running (the session awarded the win). */
  readonly duringGame: boolean;
  readonly reason: string;
}

/** Callbacks into whichever screen currently owns the session (lobby first, then GameScene). */
export interface SessionListener {
  /** Host session: a guest connected and sent `join`; the lobby shows accept / decline. */
  onJoinRequest?(info: { appVersion: string }): void;
  /** Guest: the host refused the join (protocol mismatch / declined / busy). */
  onRefused?(reason: RefuseReason): void;
  /** Host: `start` sent. Guest: `start` applied and the shadow game is ready. */
  onReady?(): void;
  /** Authoritative move from the other side, or a guest's echoed move on the host. */
  onMove?(event: MoveEvent): void;
  /** The game ended without a move (resign / abandonment); `game.result` is set. */
  onOver?(result: GameResult): void;
  /** Guest only: a full state resync replaced the shadow game and move list. */
  onResync?(game: JieqiGame, events: MoveEvent[]): void;
  onPeerLeft?(info: PeerLeftInfo): void;
  /** The other side asked for a rematch; answer with `respondRematch`. */
  onRematchOffer?(from: Color): void;
  /** Both sides agreed and the new `start` has been applied/sent. */
  onRematchStarted?(): void;
  onVerification?(state: VerificationState): void;
  /** Transient human-readable status for the HUD. */
  onStatus?(text: string): void;
  onError?(error: NetError): void;
}

/** The single seam GameScene talks to for an online match. */
export interface OnlineSession {
  readonly role: SessionRole;
  readonly link: LinkKind;
  readonly mode: GameMode;
  /** This device's colour. Changes when a rematch swaps seats. */
  readonly myColor: Color;
  readonly opponentColor: Color;
  /** The current game: authoritative on the host, shadow-then-full on the guest. */
  readonly game: JieqiGame;
  /** Position before the first move (masked until the guest's final verification). */
  readonly initialBoard: Board;
  readonly result: GameResult | null;
  readonly verification: VerificationState;
  /** True while the other device is still connected. */
  readonly peerPresent: boolean;
  /** This side has sent a rematch offer and is waiting for the answer. */
  readonly rematchPending: boolean;
  setListener(listener: SessionListener | null): void;
  /**
   * Host: applies + broadcasts immediately (the promise resolves with the local event).
   * Guest: sends an intent and resolves when the host's authoritative echo has been applied to the
   * shadow game. Rejects with `NetError('illegal'|'notYourTurn'|'stale'|'gameOver'|'closed'|'sync')`.
   */
  submitLocalMove(move: Move): Promise<MoveEvent>;
  resign(): Promise<GameResult | null>;
  /** Sends a rematch offer; resolves true once the other side accepts (the new match follows). */
  requestRematch(): Promise<boolean>;
  /** Answers an incoming rematch offer. */
  respondRematch(accept: boolean): void;
  /** Guest asks the host for a full state snapshot; the host answers automatically. */
  syncNow(): void;
  /** App foreground/background transitions; background suspends heartbeat timeouts. */
  setForeground(foreground: boolean): void;
  /** Leaves the room: resigns if a game is running, says `bye`, closes the link. Idempotent. */
  leave(reason?: string): Promise<void>;
  dispose(): void;
}

export interface HeartbeatOptions {
  /** Send a ping every this many ms. 0 disables the heartbeat entirely (tests / fake timers). */
  pingMs?: number;
  /** Treat the peer as gone after this many ms of silence while foregrounded. */
  timeoutMs?: number;
}

export const DEFAULT_PING_MS = 4000;
export const DEFAULT_TIMEOUT_MS = 12000;
/** How long a handshake step waits before retransmitting (welcome / hello). */
export const DEFAULT_HANDSHAKE_RETRY_MS = 1500;
/** Extra retransmits before a silent handshake is declared failed and the link is dropped. */
export const DEFAULT_HANDSHAKE_ATTEMPTS = 5;

export interface RefusedDetail {
  readonly reason: RefuseReason;
}

export function colorLabel(color: Color): string {
  return color === 'red' ? '红方' : '黑方';
}
