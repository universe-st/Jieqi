/**
 * The guest's shadow engine: rebuild, follow, and finally verify the host's authoritative game.
 *
 * During play the guest holds a `JieqiGame` built from the masked deal. Every authoritative move is
 * applied to it with `JieqiGame.apply(move, observed)` — the revealed face and any captured identity
 * the guest is entitled to travel in `observed`; everything else (checks, hand-overs, repetition,
 * result) is recomputed locally, which is what makes a diverging host detectable and keeps the UI's
 * legal-move hints and fog vision honest.
 *
 * When the host sends the final payload the guest rebuilds the *whole* game from the committed seed
 * and the move list, compares the final key, and only then replaces the shadow with the full truth
 * for the endgame reveal and replay.
 */

import type { Board } from '../core/board';
import { JieqiGame, type MoveEvent, type ObservedMove } from '../core/rules';
import type { Color, GameMode, Move } from '../core/types';
import { visibleSquares } from '../core/vision';
import { deriveDealSeed, isNonceHex, verifyCommit } from './commit';
import type { FinalPayload, MaskedDeal } from './protocol';
import { boardFromMaskedDeal, observedFromWire } from './redact';

export class ShadowMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShadowMismatchError';
  }
}

/** Builds the guest's shadow game from the masked start position. */
export function createShadowGame(
  deal: MaskedDeal,
  mode: GameMode,
  idlePlies: number,
): JieqiGame {
  const board = boardFromMaskedDeal(deal, mode);
  return JieqiGame.fromBoard(board, { mode, idlePlies });
}

/**
 * Applies one authoritative event to `game` and cross-checks every public fact the host asserted.
 * Returns the event derived from the shadow board (carrying the observed truth), or throws
 * {@link ShadowMismatchError} when the host's event cannot be reconciled with the synced position.
 */
export function applyAuthoritative(
  game: JieqiGame,
  wire: MoveEvent,
  observer: Color,
): MoveEvent {
  if (game.result) throw new ShadowMismatchError('move after the game ended');
  if (wire.color !== game.sideToMove) throw new ShadowMismatchError('event colour is not the side to move');
  const observed: ObservedMove = observedFromWire(wire, observer);
  let derived: MoveEvent;
  try {
    derived = game.apply(wire.move, observed);
  } catch (error) {
    throw new ShadowMismatchError(`shadow rejected the move: ${(error as Error).message}`);
  }
  if (derived.color !== wire.color || derived.wasHidden !== wire.wasHidden) {
    throw new ShadowMismatchError('move metadata disagrees');
  }
  if (
    wire.wasHidden &&
    (derived.revealedKind !== wire.revealedKind || derived.revealedColor !== wire.revealedColor)
  ) {
    throw new ShadowMismatchError('revealed identity disagrees');
  }
  if (derived.selfCheck !== wire.selfCheck || derived.gaveCheck !== wire.gaveCheck) {
    throw new ShadowMismatchError('check state disagrees');
  }
  if ((derived.duel === null) !== (wire.duel === null)) {
    throw new ShadowMismatchError('duel marker disagrees');
  }
  if (derived.duel && wire.duel && derived.duel.won !== wire.duel.won) {
    throw new ShadowMismatchError('duel outcome disagrees');
  }
  const dc = derived.captured;
  const wc = wire.captured;
  if ((dc === null) !== (wc === null)) throw new ShadowMismatchError('capture presence disagrees');
  if (dc && wc) {
    if (dc.pieceId !== wc.pieceId || dc.square !== wc.square || dc.hidden !== wc.hidden) {
      throw new ShadowMismatchError('capture metadata disagrees');
    }
    const maySeeIdentity = !wc.hidden || wire.color === observer;
    if (maySeeIdentity && (dc.kind !== wc.kind || dc.color !== wc.color)) {
      throw new ShadowMismatchError('captured identity disagrees');
    }
  }
  return derived;
}

export interface FinalVerification {
  readonly ok: boolean;
  readonly reason?: string;
  /** The full-truth game rebuilt from the seed (only when `ok`). */
  readonly game?: JieqiGame;
  /** The full deal before the first move — the replay timeline's origin (only when `ok`). */
  readonly initial?: Board;
}

/**
 * Rebuilds the entire game from the committed seed + move list and checks it against the host's
 * reported final key / result. `moveList` is the sequence of moves the guest received, in order.
 */
export function verifyFinal(args: {
  mode: GameMode;
  idlePlies: number;
  commit: string;
  hostNonce: string;
  guestNonce: string;
  moveList: readonly Move[];
  payload: FinalPayload;
}): FinalVerification {
  const { mode, idlePlies, commit, hostNonce, guestNonce, moveList, payload } = args;
  if (!isNonceHex(hostNonce) || !isNonceHex(guestNonce)) {
    return { ok: false, reason: 'nonce 格式不正确' };
  }
  if (!verifyCommit(hostNonce, commit)) {
    return { ok: false, reason: '发牌承诺与揭示的随机数不符' };
  }
  let game: JieqiGame;
  try {
    const seed = deriveDealSeed(hostNonce, guestNonce);
    game = JieqiGame.create({ seed, mode, idlePlies });
  } catch {
    return { ok: false, reason: '无法按揭示的种子重建对局' };
  }
  const initial = game.board.clone();
  try {
    for (const move of moveList) game.apply(move);
  } catch (error) {
    return { ok: false, reason: `重放着法失败：${(error as Error).message}` };
  }
  if (game.ply !== moveList.length) {
    return { ok: false, reason: '重放后的手数不符' };
  }
  const key = game.board.keyPair;
  if (key.h1 !== payload.finalKey.h1 || key.h2 !== payload.finalKey.h2) {
    return { ok: false, reason: '终局局面与房主报告不一致' };
  }
  if (game.result) {
    if (
      game.result.winner !== payload.result.winner ||
      game.result.kind !== payload.result.kind
    ) {
      return { ok: false, reason: '终局结果与重放结果不一致' };
    }
  } else {
    // Resignation / abandonment: there is no move sequence to derive it from; the key still matched
    // the whole transcript, so adopt the host's stated result for the reveal / replay UI.
    game.result = { ...payload.result };
  }
  return { ok: true, game, initial };
}

/**
 * Which plies were visible to `player`, recomputed from the initial position and the move list.
 * Mirrors the live rule (visibility is judged on the position *after* the move) and is used when a
 * resync replaces the board without replaying the animations one by one.
 */
export function visiblePliesFor(
  initial: Board,
  events: readonly MoveEvent[],
  player: Color,
  mode: GameMode,
): boolean[] {
  if (mode !== 'fog') return events.map(() => true);
  const board = initial.clone();
  const out: boolean[] = [];
  for (const event of events) {
    const reveal =
      event.wasHidden && event.revealedKind && event.revealedColor
        ? { kind: event.revealedKind, color: event.revealedColor }
        : undefined;
    try {
      board.makeMove(event.move.from, event.move.to, reveal);
    } catch {
      return events.map(() => false);
    }
    out.push(visibleSquares(board, player).has(event.move.to));
  }
  return out;
}
