/**
 * What one observer is allowed to know — the deal and event projections that cross the wire.
 *
 * The authority's `JieqiGame` knows every hidden identity. Sending its raw board or raw move events to
 * the guest would hand the guest the answers in the 标准 and 混斗 modes. These pure functions are the
 * boundary:
 *
 *  - {@link maskedDealFromBoard}: the initial position with every face-down identity stripped
 *    (a placeholder `kind`, and in 混斗 a placeholder colour too);
 *  - {@link redactEventFor}: one authoritative event as `observer` may see it — a revealed face is
 *    public, a face-down capture is the capturer's to see and nobody else's (rule R7);
 *  - {@link observedFromWire}: the inverse seam the guest's shadow engine passes to
 *    `JieqiGame.apply(move, observed)`;
 *  - {@link boardFromMaskedDeal}: reconstructs the shadow board from the masked deal.
 *
 * 迷雾 keeps the engine copy in sync with true positions (the UI applies the same fog filter the
 * single-player board uses); the redaction rules above still apply to captured identities.
 */

import { Board } from '../core/board';
import type { MoveEvent, ObservedMove } from '../core/rules';
import {
  sideOfSquare,
  type Color,
  type GameMode,
  type Identity,
  type Kind,
  type Piece,
} from '../core/types';
import type { MaskedDeal, MaskedPiece } from './protocol';

/** A face-down identity placeholder. Never rendered (a hidden piece draws its back), never trusted. */
export const MASKED_KIND: Kind = 'P';

/** The initial position as `observer = other(hostColor)` may see it. */
export function maskedDealFromBoard(board: Board, mode: GameMode): MaskedDeal {
  const pieces: MaskedPiece[] = [];
  for (let sq = 0; sq < 90; sq++) {
    const piece = board.at(sq);
    if (!piece) continue;
    if (piece.hidden) {
      pieces.push({
        sq,
        id: piece.id,
        hidden: true,
        homeKind: piece.homeKind,
        // 标准 / 迷雾: a face-down piece never moved, so its colour follows its half (public).
        // 混斗: the true colour is hidden information — the half is only a placeholder owner.
        color: mode === 'mixed' ? sideOfSquare(sq) : piece.color,
      });
    } else {
      pieces.push({
        sq,
        id: piece.id,
        hidden: false,
        homeKind: piece.homeKind,
        kind: piece.kind,
        color: piece.color,
      });
    }
  }
  return { side: board.side, pieces };
}

/** Rebuilds a shadow board from the masked deal. Hidden pieces get placeholder identities. */
export function boardFromMaskedDeal(deal: MaskedDeal, mode: GameMode): Board {
  const board = Board.empty();
  board.mixed = mode === 'mixed';
  board.fog = mode === 'fog';
  for (const p of deal.pieces) {
    const color = p.color ?? (p.hidden ? sideOfSquare(p.sq) : 'red');
    const kind = p.hidden ? (p.kind ?? MASKED_KIND) : (p.kind ?? MASKED_KIND);
    const piece: Piece = {
      id: p.id,
      color,
      kind,
      homeKind: p.homeKind,
      hidden: p.hidden,
    };
    board.squares[p.sq] = piece;
    if (!p.hidden && kind === 'K') board.kingSq[color] = p.sq;
  }
  board.side = deal.side;
  board.rehash();
  return board;
}

/**
 * One authoritative event as `observer` may see it.
 *
 * Standard / mixed:
 *  - the mover's revealed face is public (both players watched the flip);
 *  - a face-up capture is public;
 *  - a face-down capture shows its true identity **only** to the capturer (`event.color`). The
 *    non-capturer gets `kind: 'P'` and, in 混斗, a placeholder colour — neither is ever rendered:
 *    the tray draws a face-down chip when the kind is unknown.
 *
 * 迷雾: the engine event keeps the reveal and the true positions so the shadow can follow the game;
 * the fog filter in the scene decides what is shown. Captured identities follow the same R7 rule.
 */
export function redactEventFor(event: MoveEvent, observer: Color, mode: GameMode): MoveEvent {
  const captured = event.captured ? { ...event.captured } : null;
  if (captured && captured.hidden && event.color !== observer) {
    captured.kind = MASKED_KIND;
    if (mode === 'mixed') captured.color = event.color;
  }
  return {
    move: { from: event.move.from, to: event.move.to },
    color: event.color,
    pieceId: event.pieceId,
    // For a face-down mover the reveal is public; otherwise the face-up kind already is too.
    moverKind: event.revealedKind ?? event.moverKind,
    wasHidden: event.wasHidden,
    revealedKind: event.revealedKind,
    revealedColor: event.revealedColor,
    selfCheck: event.selfCheck,
    captured,
    gaveCheck: event.gaveCheck,
    duel: event.duel
      ? { won: event.duel.won, line: [...event.duel.line], blocker: event.duel.blocker }
      : null,
    notation: event.notation,
  };
}

/** The `observed` a guest's shadow engine feeds to `JieqiGame.apply` for one authoritative event. */
export function observedFromWire(event: MoveEvent, observer: Color): ObservedMove {
  const out: { mover?: Identity; captured?: Identity | null } = {};
  if (event.wasHidden && event.revealedKind && event.revealedColor) {
    out.mover = { kind: event.revealedKind, color: event.revealedColor };
  }
  if (event.captured?.hidden) {
    out.captured =
      event.color === observer
        ? { kind: event.captured.kind, color: event.captured.color }
        : null;
  }
  return out;
}

/** True when a face-down capture's identity is withheld from `observer` (no render path may use it). */
export function isMaskedCaptured(event: MoveEvent, observer: Color): boolean {
  return event.captured?.hidden === true && event.color !== observer;
}
