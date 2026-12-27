/**
 * 联机对战的线上协议：消息类型、NDJSON 编解码与严格校验。
 *
 * This module is pure data — no sockets, no Phaser, no DOM — so every message the two devices can
 * exchange is pinned by Node unit tests. Both ends treat the other device as untrusted input: every
 * field is range-checked, unknown shapes are rejected, and a line over {@link MAX_FRAME_CHARS} is a
 * protocol error rather than something to `JSON.parse` blindly.
 *
 * Wire framing is UTF-8 NDJSON: one JSON object per line, shaped `{ v: 1, t: '<type>', ... }`.
 * The transport (TCP / RFCOMM / test duplex / dev BroadcastChannel) only moves whole lines.
 */

import type { DuelInfo, GameResult, MoveEvent } from '../core/rules';
import type { Color, GameMode, Kind, Move } from '../core/types';

export const PROTOCOL_VERSION = 1;
/** Hard cap for one line of JSON (before the newline). Keeps a hostile peer from exhausting memory. */
export const MAX_FRAME_CHARS = 64 * 1024;
export const DEFAULT_IDLE_PLIES = 80;

const MODES: readonly GameMode[] = ['standard', 'mixed', 'fog'];
const KINDS: readonly Kind[] = ['K', 'A', 'E', 'H', 'R', 'C', 'P'];
const RESULT_KINDS: readonly GameResult['kind'][] = [
  'checkmate',
  'stalemate',
  'resign',
  'perpetual',
  'idle',
  'agreement',
];
export const REFUSE_REASONS = ['protocol', 'declined', 'busy'] as const;
export type RefuseReason = (typeof REFUSE_REASONS)[number];
export const REJECT_REASONS = ['illegal', 'notYourTurn', 'stale', 'gameOver'] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

/** One square of the initial position as the guest is allowed to see it. */
export interface MaskedPiece {
  readonly sq: number;
  readonly id: number;
  readonly hidden: boolean;
  readonly homeKind: Kind;
  /** Present only for a face-up piece (the two kings at deal time). */
  readonly kind?: Kind;
  /** Public colour (standard/fog) or placeholder owner-by-half (mixed) while hidden. */
  readonly color?: Color;
}

/** The deal as sent to the guest: hidden identities are already stripped / masked. */
export interface MaskedDeal {
  readonly side: Color;
  readonly pieces: readonly MaskedPiece[];
}

/** What a finished match discloses so the guest can rebuild and verify the whole game. */
export interface FinalPayload {
  readonly result: GameResult;
  /** The host's 16-byte nonce, hex. Only ever sent once the match is over. */
  readonly hostNonce: string;
  /** Authoritative final Zobrist key — what the guest's own replay must reproduce. */
  readonly finalKey: { readonly h1: number; readonly h2: number };
}

export type NetMessage =
  | { v: 1; t: 'join'; appVersion: string }
  | { v: 1; t: 'refuse'; reason: RefuseReason }
  | {
      v: 1;
      t: 'welcome';
      appVersion: string;
      mode: GameMode;
      hostColor: Color;
      commit: string;
    }
  | { v: 1; t: 'hello'; guestNonce: string }
  | {
      v: 1;
      t: 'start';
      yourColor: Color;
      hostColor: Color;
      mode: GameMode;
      initial: MaskedDeal;
      idlePlies: number;
    }
  | { v: 1; t: 'intent'; id: number; kind: 'move'; ply: number; move: Move }
  | { v: 1; t: 'intent'; id: number; kind: 'resign' }
  | { v: 1; t: 'move'; seq: number; event: MoveEvent; ackId?: number; final?: FinalPayload }
  | { v: 1; t: 'reject'; id: number; reason: RejectReason }
  | { v: 1; t: 'over'; result: GameResult; final: FinalPayload }
  | { v: 1; t: 'rematchOffer'; from: Color }
  | { v: 1; t: 'rematchAccept'; from: Color }
  | { v: 1; t: 'rematchDecline'; from: Color }
  | { v: 1; t: 'syncRequest'; afterSeq: number }
  | { v: 1; t: 'state'; seq: number; events: MoveEvent[]; result: GameResult | null; final?: FinalPayload }
  | { v: 1; t: 'ping'; ts: number }
  | { v: 1; t: 'pong'; ts: number }
  | { v: 1; t: 'bye'; reason: string };

// ---------------------------------------------------------------------------------------------
// Validation primitives
// ---------------------------------------------------------------------------------------------

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && Number.isFinite(v);
}

function isNonNegInt(v: unknown): v is number {
  return isInt(v) && v >= 0;
}

function isColor(v: unknown): v is Color {
  return v === 'red' || v === 'black';
}

function isMode(v: unknown): v is GameMode {
  return typeof v === 'string' && (MODES as readonly string[]).includes(v);
}

function isKind(v: unknown): v is Kind {
  return typeof v === 'string' && (KINDS as readonly string[]).includes(v);
}

function isSquare(v: unknown): v is number {
  return isInt(v) && v >= 0 && v < 90;
}

function isShortString(v: unknown, max = 200): v is string {
  return typeof v === 'string' && v.length <= max;
}

function isHex(v: unknown, bytes: number): v is string {
  return typeof v === 'string' && v.length === bytes * 2 && /^[0-9a-f]+$/i.test(v);
}

function asResult(v: unknown): GameResult {
  if (!isObj(v)) throw new ProtocolError('result: expected an object');
  const winner = v.winner;
  if (winner !== null && !isColor(winner)) throw new ProtocolError('result.winner: red | black | null');
  if (typeof v.kind !== 'string' || !(RESULT_KINDS as readonly string[]).includes(v.kind)) {
    throw new ProtocolError('result.kind: unknown');
  }
  if (!isShortString(v.text, 200)) throw new ProtocolError('result.text: expected a short string');
  return { winner: winner as Color | null, kind: v.kind as GameResult['kind'], text: v.text };
}

function asMove(v: unknown): Move {
  if (!isObj(v)) throw new ProtocolError('move: expected an object');
  if (!isSquare(v.from) || !isSquare(v.to)) throw new ProtocolError('move: squares out of range');
  if (v.from === v.to) throw new ProtocolError('move: from and to must differ');
  return { from: v.from, to: v.to };
}

function asDuel(v: unknown): DuelInfo | null {
  if (v === null || v === undefined) return null;
  if (!isObj(v)) throw new ProtocolError('duel: expected an object');
  if (typeof v.won !== 'boolean') throw new ProtocolError('duel.won: expected boolean');
  if (!Array.isArray(v.line) || !v.line.every(isSquare)) throw new ProtocolError('duel.line: bad squares');
  if (v.blocker !== null && !isSquare(v.blocker)) throw new ProtocolError('duel.blocker: bad square');
  return { won: v.won, line: [...v.line] as number[], blocker: v.blocker as number | null };
}

function asMoveEvent(v: unknown): MoveEvent {
  if (!isObj(v)) throw new ProtocolError('event: expected an object');
  const move = asMove(v.move);
  if (!isColor(v.color)) throw new ProtocolError('event.color: bad colour');
  if (!isNonNegInt(v.pieceId)) throw new ProtocolError('event.pieceId: bad id');
  if (!isKind(v.moverKind)) throw new ProtocolError('event.moverKind: bad kind');
  if (typeof v.wasHidden !== 'boolean') throw new ProtocolError('event.wasHidden: expected boolean');
  const revealedKind = v.revealedKind ?? null;
  if (revealedKind !== null && !isKind(revealedKind)) throw new ProtocolError('event.revealedKind: bad kind');
  const revealedColor = v.revealedColor ?? null;
  if (revealedColor !== null && !isColor(revealedColor)) throw new ProtocolError('event.revealedColor: bad colour');
  if (typeof v.selfCheck !== 'boolean' || typeof v.gaveCheck !== 'boolean') {
    throw new ProtocolError('event.selfCheck/gaveCheck: expected booleans');
  }
  let captured: MoveEvent['captured'] = null;
  if (v.captured !== null && v.captured !== undefined) {
    const c = v.captured;
    if (!isObj(c)) throw new ProtocolError('event.captured: expected an object');
    if (!isNonNegInt(c.pieceId) || !isSquare(c.square)) throw new ProtocolError('event.captured: bad ids');
    if (!isColor(c.color) || !isKind(c.kind)) throw new ProtocolError('event.captured: bad identity');
    if (typeof c.hidden !== 'boolean') throw new ProtocolError('event.captured.hidden: expected boolean');
    captured = {
      pieceId: c.pieceId,
      square: c.square,
      color: c.color,
      hidden: c.hidden,
      kind: c.kind,
    };
  }
  if (!isShortString(v.notation, 120)) throw new ProtocolError('event.notation: bad string');
  return {
    move,
    color: v.color,
    pieceId: v.pieceId,
    moverKind: v.moverKind,
    wasHidden: v.wasHidden,
    revealedKind: revealedKind as Kind | null,
    revealedColor: revealedColor as Color | null,
    selfCheck: v.selfCheck,
    captured,
    gaveCheck: v.gaveCheck,
    duel: asDuel(v.duel),
    notation: v.notation,
  };
}

function asFinal(v: unknown): FinalPayload {
  if (!isObj(v)) throw new ProtocolError('final: expected an object');
  if (!isHex(v.hostNonce, 16)) throw new ProtocolError('final.hostNonce: expected 32 hex chars');
  const key = v.finalKey;
  if (!isObj(key) || !isInt(key.h1) || !isInt(key.h2)) throw new ProtocolError('final.finalKey: bad key');
  return { result: asResult(v.result), hostNonce: v.hostNonce, finalKey: { h1: key.h1, h2: key.h2 } };
}

function asDeal(v: unknown): MaskedDeal {
  if (!isObj(v)) throw new ProtocolError('initial: expected an object');
  if (!isColor(v.side)) throw new ProtocolError('initial.side: bad colour');
  if (!Array.isArray(v.pieces) || v.pieces.length > 32) throw new ProtocolError('initial.pieces: bad list');
  const pieces: MaskedPiece[] = [];
  for (const raw of v.pieces) {
    if (!isObj(raw)) throw new ProtocolError('initial.pieces[]: expected objects');
    if (!isSquare(raw.sq) || !isNonNegInt(raw.id) || !isKind(raw.homeKind)) {
      throw new ProtocolError('initial.pieces[]: bad square / id / homeKind');
    }
    if (typeof raw.hidden !== 'boolean') throw new ProtocolError('initial.pieces[].hidden: expected boolean');
    const kind = raw.kind ?? undefined;
    const color = raw.color ?? undefined;
    if (!raw.hidden && (!isKind(kind) || !isColor(color))) {
      throw new ProtocolError('initial.pieces[]: a face-up piece needs kind and colour');
    }
    if (kind !== undefined && !isKind(kind)) throw new ProtocolError('initial.pieces[].kind: bad kind');
    if (color !== undefined && !isColor(color)) throw new ProtocolError('initial.pieces[].color: bad colour');
    pieces.push({
      sq: raw.sq,
      id: raw.id,
      hidden: raw.hidden,
      homeKind: raw.homeKind,
      ...(kind === undefined ? {} : { kind }),
      ...(color === undefined ? {} : { color }),
    });
  }
  return { side: v.side, pieces };
}

function requireTag(v: Record<string, unknown>, tag: string): void {
  if (v.v !== PROTOCOL_VERSION) throw new ProtocolError(`unsupported protocol version: ${String(v.v)}`);
  if (v.t !== tag) throw new ProtocolError(`expected message "${tag}"`);
}

function int32(v: unknown, field: string): number {
  if (!isInt(v) || v < -2147483648 || v > 2147483647) throw new ProtocolError(`${field}: expected int32`);
  return v;
}

function asReason<T extends string>(v: unknown, allowed: readonly T[], field: string): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    throw new ProtocolError(`${field}: unexpected value`);
  }
  return v as T;
}

// ---------------------------------------------------------------------------------------------
// Public codec
// ---------------------------------------------------------------------------------------------

/** Serialises one message. `JSON.stringify` escapes any newline inside strings, so one line = one frame. */
export function encodeMessage(message: NetMessage): string {
  const line = JSON.stringify(message);
  if (line.length > MAX_FRAME_CHARS) throw new ProtocolError('message exceeds the frame limit');
  return line;
}

/** Parses and strictly validates one line received from the peer. Throws {@link ProtocolError}. */
export function decodeMessage(line: string): NetMessage {
  const trimmed = line.trim();
  if (trimmed.length === 0) throw new ProtocolError('empty frame');
  if (trimmed.length > MAX_FRAME_CHARS) throw new ProtocolError('frame exceeds 64 KiB');
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    throw new ProtocolError('frame is not valid JSON');
  }
  return parseMessage(raw);
}

/** Validates an already-parsed object (exported for tests and for typed builders). */
export function parseMessage(raw: unknown): NetMessage {
  if (!isObj(raw)) throw new ProtocolError('message: expected an object');
  const tag = raw.t;
  if (typeof tag !== 'string') throw new ProtocolError('message.t: expected a string');
  requireTag(raw, tag);
  const v = 1 as const;
  switch (tag) {
    case 'join':
      if (!isShortString(raw.appVersion, 32)) throw new ProtocolError('join.appVersion: bad string');
      return { v, t: 'join', appVersion: raw.appVersion };
    case 'refuse':
      return { v, t: 'refuse', reason: asReason(raw.reason, REFUSE_REASONS, 'refuse.reason') };
    case 'welcome':
      if (!isShortString(raw.appVersion, 32)) throw new ProtocolError('welcome.appVersion: bad string');
      if (!isMode(raw.mode)) throw new ProtocolError('welcome.mode: bad mode');
      if (!isColor(raw.hostColor)) throw new ProtocolError('welcome.hostColor: bad colour');
      if (!isHex(raw.commit, 32)) throw new ProtocolError('welcome.commit: expected 64 hex chars');
      return {
        v,
        t: 'welcome',
        appVersion: raw.appVersion,
        mode: raw.mode,
        hostColor: raw.hostColor,
        commit: raw.commit.toLowerCase(),
      };
    case 'hello':
      if (!isHex(raw.guestNonce, 16)) throw new ProtocolError('hello.guestNonce: expected 32 hex chars');
      return { v, t: 'hello', guestNonce: raw.guestNonce.toLowerCase() };
    case 'start': {
      if (!isColor(raw.yourColor) || !isColor(raw.hostColor)) throw new ProtocolError('start: bad colours');
      if (raw.yourColor === raw.hostColor) throw new ProtocolError('start: colours must differ');
      if (!isMode(raw.mode)) throw new ProtocolError('start.mode: bad mode');
      const idle = raw.idlePlies;
      if (!isInt(idle) || idle < 1 || idle > 10000) throw new ProtocolError('start.idlePlies: out of range');
      return {
        v,
        t: 'start',
        yourColor: raw.yourColor,
        hostColor: raw.hostColor,
        mode: raw.mode,
        initial: asDeal(raw.initial),
        idlePlies: idle,
      };
    }
    case 'intent': {
      if (!isNonNegInt(raw.id)) throw new ProtocolError('intent.id: bad id');
      if (raw.kind === 'resign') return { v, t: 'intent', id: raw.id, kind: 'resign' };
      if (raw.kind !== 'move') throw new ProtocolError('intent.kind: bad kind');
      if (!isNonNegInt(raw.ply)) throw new ProtocolError('intent.ply: bad ply');
      return { v, t: 'intent', id: raw.id, kind: 'move', ply: raw.ply, move: asMove(raw.move) };
    }
    case 'move': {
      if (!isNonNegInt(raw.seq)) throw new ProtocolError('move.seq: bad seq');
      const event = asMoveEvent(raw.event);
      const out: Extract<NetMessage, { t: 'move' }> = { v, t: 'move', seq: raw.seq, event };
      if (raw.ackId !== undefined) {
        if (!isNonNegInt(raw.ackId)) throw new ProtocolError('move.ackId: bad id');
        (out as { ackId?: number }).ackId = raw.ackId;
      }
      if (raw.final !== undefined) (out as { final?: FinalPayload }).final = asFinal(raw.final);
      return out;
    }
    case 'reject': {
      if (!isNonNegInt(raw.id)) throw new ProtocolError('reject.id: bad id');
      return { v, t: 'reject', id: raw.id, reason: asReason(raw.reason, REJECT_REASONS, 'reject.reason') };
    }
    case 'over':
      return { v, t: 'over', result: asResult(raw.result), final: asFinal(raw.final) };
    case 'rematchOffer':
    case 'rematchAccept':
    case 'rematchDecline': {
      if (!isColor(raw.from)) throw new ProtocolError(`${tag}.from: bad colour`);
      return { v, t: tag, from: raw.from };
    }
    case 'syncRequest':
      if (!isNonNegInt(raw.afterSeq)) throw new ProtocolError('syncRequest.afterSeq: bad seq');
      return { v, t: 'syncRequest', afterSeq: raw.afterSeq };
    case 'state': {
      if (!isNonNegInt(raw.seq)) throw new ProtocolError('state.seq: bad seq');
      if (!Array.isArray(raw.events) || raw.events.length > 2000) throw new ProtocolError('state.events: bad list');
      const events = raw.events.map(asMoveEvent);
      const result = raw.result === null || raw.result === undefined ? null : asResult(raw.result);
      const out: Extract<NetMessage, { t: 'state' }> = { v, t: 'state', seq: raw.seq, events, result };
      if (raw.final !== undefined) (out as { final?: FinalPayload }).final = asFinal(raw.final);
      return out;
    }
    case 'ping':
    case 'pong':
      if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts)) throw new ProtocolError(`${tag}.ts: bad timestamp`);
      return { v, t: tag, ts: raw.ts };
    case 'bye':
      if (!isShortString(raw.reason ?? '', 200)) throw new ProtocolError('bye.reason: bad string');
      return { v, t: 'bye', reason: (raw.reason as string) ?? '' };
    default:
      throw new ProtocolError(`unknown message type: ${tag}`);
  }
}

export function isColorValue(v: unknown): v is Color {
  return isColor(v);
}

export function isModeValue(v: unknown): v is GameMode {
  return isMode(v);
}

export function int32Pair(v: unknown): { h1: number; h2: number } {
  return { h1: int32((v as { h1?: unknown })?.h1, 'h1'), h2: int32((v as { h2?: unknown })?.h2, 'h2') };
}
