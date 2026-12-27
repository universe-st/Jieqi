/**
 * 复盘回放: the pure timeline behind step-by-step review.
 *
 * These tests drive a real JieqiGame, keep the positions it actually reached, and then ask the
 * ReplayTrack to rebuild the same timeline from the deal snapshot + move events. The point is that
 * stepping the review board can never disagree with the game that was played — in any mode, after an
 * undo, or through a 混斗 hand-over — and that each perspective hides exactly what it is meant to.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { Board } from '../src/core/board';
import { JieqiGame } from '../src/core/rules';
import {
  SQUARES,
  type Color,
  type GameMode,
  type Kind,
  type Piece,
  squareOf,
} from '../src/core/types';
import { resetVisionCache, visibleSquares } from '../src/core/vision';
import { REPLAY_PERSPECTIVE_NAME, ReplayTrack } from '../src/vm/replay';
import { resetIds } from './support/position';

/** Everything that makes two positions "the same" for replay purposes: pieces, hidden flags, side, key. */
function serialize(board: Board): string {
  const pieces = board.squares
    .map((piece) =>
      piece ? `${piece.id}:${piece.color[0]}${piece.kind}${piece.hidden ? '?' : '!'}` : '.',
    )
    .join(' ');
  return `${board.toAscii()}\n${board.side}\n${pieces}\n${board.key}`;
}

function piece(id: number, color: Color, kind: Kind, hidden: boolean, homeKind: Kind = kind): Piece {
  return { id, color, kind, homeKind, hidden };
}

/**
 * Builds a game of the requested mode, then overwrites its board with a hand-built position (the same
 * trick the acceptance backdoor's `setPosition` uses). The mode flags, result and history stay those
 * of a fresh game.
 */
function gameWith(mode: GameMode, pieces: readonly { sq: number; piece: Piece }[]): JieqiGame {
  const game = JieqiGame.create({ seed: 1, mode });
  for (let sq = 0; sq < SQUARES; sq++) game.board.squares[sq] = null;
  game.board.kingSq = { red: -1, black: -1 };
  for (const { sq, piece: p } of pieces) {
    game.board.squares[sq] = p;
    if (p.kind === 'K') game.board.kingSq[p.color] = sq;
  }
  game.board.side = 'red';
  game.board.rehash();
  return game;
}

const KINGS = [
  { sq: squareOf(4, 9), piece: piece(1, 'red', 'K', false) },
  { sq: squareOf(4, 0), piece: piece(2, 'black', 'K', false) },
];

/** A deterministic policy so a playout is reproducible and legal in every mode. */
function playout(seed: number, mode: GameMode, plies: number) {
  const game = JieqiGame.create({ seed, mode });
  const initial = game.board.clone();
  const positions = [serialize(game.board)];
  while (!game.result && game.ply < plies) {
    const moves = game.selectableMoves();
    if (moves.length === 0) break;
    const move = moves[(game.ply * 7 + seed) % moves.length] as (typeof moves)[number];
    game.apply(move);
    positions.push(serialize(game.board));
  }
  return { game, initial, positions };
}

describe('复盘回放 · 局面重建', () => {
  beforeEach(() => {
    resetIds();
    resetVisionCache();
  });

  it('标准玩法: every snapshot equals the position the game actually reached', () => {
    const { game, initial, positions } = playout(21, 'standard', 26);
    const events = game.moveEvents;
    expect(events.length).toBeGreaterThan(8);

    const track = ReplayTrack.build(initial, events, 'standard');
    expect(track.total).toBe(events.length);
    expect(track.snapshot(0).toAscii()).toBe(initial.toAscii());
    for (let ply = 0; ply <= track.total; ply++) {
      expect(serialize(track.snapshot(ply))).toBe(positions[ply]);
    }
    // Out-of-range asks clamp instead of wrapping or throwing.
    expect(track.frame(-3, 'full').ply).toBe(0);
    expect(track.frame(9999, 'full').ply).toBe(track.total);
    expect(serialize(track.snapshot(0))).toBe(positions[0]);
    expect(serialize(track.snapshot(1))).toBe(positions[1]);
    expect(serialize(track.snapshot(track.total))).toBe(serialize(game.board));
  });

  it('混斗 and 迷雾: the same re-application reproduces reveals, hand-overs and captures', () => {
    for (const mode of ['mixed', 'fog'] as const) {
      const { game, initial, positions } = playout(33, mode, 22);
      const track = ReplayTrack.build(initial, game.moveEvents, mode);
      expect(track.total).toBe(game.moveEvents.length);
      for (let ply = 0; ply <= track.total; ply++) {
        expect(serialize(track.snapshot(ply))).toBe(positions[ply]);
      }
      expect(track.mode).toBe(mode);
    }
  });

  it('after an undo: the timeline is rebuilt from the moves that remain', () => {
    const game = JieqiGame.create({ seed: 55, mode: 'standard' });
    const initial = game.board.clone();
    for (let i = 0; i < 10; i++) {
      const moves = game.selectableMoves();
      if (moves.length === 0) break;
      game.apply(moves[(i * 3 + 1) % moves.length] as (typeof moves)[number]);
    }
    for (let i = 0; i < 4; i++) game.undo();
    const track = ReplayTrack.build(initial, game.moveEvents, 'standard');
    expect(track.total).toBe(6);
    expect(serialize(track.snapshot(6))).toBe(serialize(game.board));
    // The discarded moves are gone from the track as well.
    expect(track.events.map((event) => event.notation)).toEqual(
      game.moveEvents.map((event) => event.notation),
    );
  });

  it('frames carry the right orientation, the move that led there and the step count', () => {
    const { game, initial } = playout(9, 'standard', 12);
    const events = game.moveEvents;
    const track = ReplayTrack.build(initial, events, 'standard');
    expect(track.frame(0, 'red')).toMatchObject({
      ply: 0,
      total: track.total,
      perspective: 'red',
      flipped: false,
      revealAll: false,
      fog: null,
      lastMove: null,
      event: null,
      eventVisible: true,
    });
    expect(track.frame(0, 'black').flipped).toBe(true);
    expect(track.frame(0, 'full').flipped).toBe(false);
    expect(track.frame(0, 'full').revealAll).toBe(true);

    const last = track.frame(track.total, 'red');
    expect(last.event).toBe(events[events.length - 1]);
    expect(last.lastMove).toEqual(events[events.length - 1]?.move);
    expect(last.revealAll).toBe(false);
    expect(track.frame(track.total, 'full').revealAll).toBe(true);
  });
});

describe('复盘回放 · 视角', () => {
  beforeEach(() => {
    resetIds();
    resetVisionCache();
  });

  it('红方 / 黑方 / 全视角 are named for the perspective chips', () => {
    expect(REPLAY_PERSPECTIVE_NAME).toEqual({ red: '红方', black: '黑方', full: '全视角' });
  });

  it('迷雾: a move outside a side’s vision is invisible to that side, visible to the other and to 全视角', () => {
    // Black pawn (really a rook) at (0,3) marches to (0,4)/(0,5): far from the red king's eyes, so red
    // never sees it. Red's king steps up and back inside its own palace: black's lone king at (4,0)
    // cannot see the red king either.
    const game = gameWith('fog', [
      ...KINGS,
      { sq: squareOf(0, 3), piece: piece(3, 'black', 'R', true, 'P') },
    ]);
    const initial = game.board.clone();
    const redUp = game.apply({ from: squareOf(4, 9), to: squareOf(4, 8) });
    const blackStep = game.apply({ from: squareOf(0, 3), to: squareOf(0, 4) });
    const redBack = game.apply({ from: squareOf(4, 8), to: squareOf(4, 9) });
    const blackStep2 = game.apply({ from: squareOf(0, 4), to: squareOf(0, 5) });
    const events = [redUp, blackStep, redBack, blackStep2];
    const track = ReplayTrack.build(initial, events, 'fog');

    // Red sees its own king's moves, never the black rook's; black sees the mirror image.
    expect([1, 2, 3, 4].map((ply) => track.isVisible(ply, 'red'))).toEqual([true, false, true, false]);
    expect([1, 2, 3, 4].map((ply) => track.isVisible(ply, 'black'))).toEqual([
      false,
      true,
      false,
      true,
    ]);
    expect([1, 2, 3, 4].map((ply) => track.isVisible(ply, 'full'))).toEqual([true, true, true, true]);

    // Each side's log holds only its own moves here; 全视角 holds all four with their true ply numbers.
    expect(track.logRows('red').map((row) => row.index)).toEqual([1, 3]);
    expect(track.logRows('black').map((row) => row.index)).toEqual([2, 4]);
    expect(track.logRows('full').map((row) => row.index)).toEqual([1, 2, 3, 4]);
    expect(track.logRows('full').every((row, i) => row.notation === events[i]?.notation)).toBe(true);

    // A frame drawn through red's eyes at the black rook's step: no last-move marker, mist on (0,4),
    // and the board is still the true snapshot (the mist hides the pawn view, not the data).
    const redAfterBlack = track.frame(2, 'red');
    expect(redAfterBlack.event).toBe(blackStep);
    expect(redAfterBlack.eventVisible).toBe(false);
    expect(redAfterBlack.lastMove).toBeNull();
    expect(redAfterBlack.fog).not.toBeNull();
    expect(redAfterBlack.fog?.has(squareOf(0, 4))).toBe(false);
    expect(redAfterBlack.fog?.has(squareOf(4, 9))).toBe(true);
    expect(redAfterBlack.board.at(squareOf(0, 4))?.hidden).toBe(false);

    // Black's eyes at the same ply: its own rook is in view and the move bracket is drawn.
    const blackAfterBlack = track.frame(2, 'black');
    expect(blackAfterBlack.flipped).toBe(true);
    expect(blackAfterBlack.eventVisible).toBe(true);
    expect(blackAfterBlack.lastMove).toEqual(blackStep.move);
    expect(blackAfterBlack.fog?.has(squareOf(0, 4))).toBe(true);

    // 全视角: no mist and every ply has its move.
    const fullAfterBlack = track.frame(2, 'full');
    expect(fullAfterBlack.fog).toBeNull();
    expect(fullAfterBlack.revealAll).toBe(true);
    expect(fullAfterBlack.lastMove).toEqual(blackStep.move);

    // The opening position has no move to mark, for anybody; red's mist at the opening covers (0,3).
    for (const perspective of ['red', 'black', 'full'] as const) {
      const frame = track.frame(0, perspective);
      expect(frame.lastMove).toBeNull();
      expect(frame.event).toBeNull();
      expect(frame.eventVisible).toBe(true);
    }
    // `fog` is the set of squares the perspective can SEE: (0,3)/(0,4) are clear to red at the opening
    // only in the sense that neither is in red's vision — i.e. both are fogged over.
    expect(track.frame(0, 'red').fog?.has(squareOf(0, 3))).toBe(false);
    expect(track.frame(0, 'red').fog?.has(squareOf(0, 4))).toBe(false);
    expect(track.frame(0, 'red').fog?.has(squareOf(4, 9))).toBe(true);

    // Captions: a visible move is described; the move in the mist is called out as unseen.
    expect(track.caption(0, 'red')).toBe('开局布阵 · 红方先行');
    expect(track.caption(2, 'red')).toBe('迷雾中落子 · 此视角不可见');
    expect(track.caption(2, 'black')).toBe(`黑 ${blackStep.notation} · 翻出車`);
    expect(track.caption(2, 'full')).toBe(`黑 ${blackStep.notation} · 翻出車`);
    expect(track.caption(4, 'red')).toBe('迷雾中落子 · 此视角不可见');
  });

  it('迷雾: a check only glows when the perspective can see a checker', () => {
    // Red king at (4,9); a black rook at (4,5) checks down the open file — but the red king only sees
    // its neighbours, so red's own view must not announce it. Black and 全视角 see the check.
    const hiddenChecker = gameWith('fog', [
      ...KINGS,
      { sq: squareOf(4, 5), piece: piece(3, 'black', 'R', false) },
    ]);
    const track = ReplayTrack.build(hiddenChecker.board.clone(), [], 'fog');
    expect(track.frame(0, 'red').checkSquare).toBeNull();
    expect(track.frame(0, 'full').checkSquare).toBe(squareOf(4, 9));
    expect(track.frame(0, 'black').checkSquare).toBe(squareOf(4, 9));

    // A red rook on rank 7 sees the black horse at (3,7): the checker is now in red's sight.
    resetVisionCache();
    const seenChecker = gameWith('fog', [
      ...KINGS,
      { sq: squareOf(3, 7), piece: piece(3, 'black', 'H', false) },
      { sq: squareOf(0, 7), piece: piece(4, 'red', 'R', false) },
    ]);
    const seen = ReplayTrack.build(seenChecker.board.clone(), [], 'fog');
    expect(seen.frame(0, 'full').checkSquare).toBe(squareOf(4, 9));
    expect(seen.frame(0, 'red').checkSquare).toBe(squareOf(4, 9));
  });

  it('全视角 reveals hidden captures while a side perspective sees 吃暗子 unless it did the taking', () => {
    // Red rook at (0,5) takes a face-down black piece on (0,3): the identity is the capturer's to see,
    // still hidden from black, and fully named only in 全视角.
    // A red pawn on (4,5) keeps the two kings from facing each other down the open file.
    const game = gameWith('standard', [
      ...KINGS,
      { sq: squareOf(4, 5), piece: piece(9, 'red', 'P', false) },
      { sq: squareOf(0, 5), piece: piece(3, 'red', 'R', false) },
      { sq: squareOf(0, 3), piece: piece(4, 'black', 'R', true, 'P') },
    ]);
    const initial = game.board.clone();
    const event = game.apply({ from: squareOf(0, 5), to: squareOf(0, 3) });
    expect(event.captured?.hidden).toBe(true);
    const blackKing = game.apply({ from: squareOf(4, 0), to: squareOf(3, 0) });
    const track = ReplayTrack.build(initial, [event, blackKing], 'standard');

    expect(track.caption(1, 'full')).toBe(`红 ${event.notation} · 吃暗車`);
    expect(track.caption(1, 'red')).toBe(`红 ${event.notation} · 吃車`);
    expect(track.caption(1, 'black')).toBe(`红 ${event.notation} · 吃暗子`);
    // Not the last ply: no 终局 suffix; the last ply carries it.
    expect(track.caption(1, 'full').endsWith('终局')).toBe(false);
    expect(track.caption(2, 'full').endsWith(' · 终局')).toBe(true);
  });

  it('混斗: a flipped piece that changes sides is captioned 易主 from every perspective', () => {
    // Black-half dark piece at (0,3) is truly red's rook. Black plays it forward, it flips and changes
    // hands — the same wording the live status line used.
    const game = gameWith('mixed', [
      ...KINGS,
      { sq: squareOf(4, 5), piece: piece(9, 'red', 'P', false) },
      { sq: squareOf(0, 3), piece: piece(3, 'red', 'R', true, 'P') },
    ]);
    const initial = game.board.clone();
    const redStep = game.apply({ from: squareOf(4, 9), to: squareOf(4, 8) });
    const flip = game.apply({ from: squareOf(0, 3), to: squareOf(0, 4) });
    expect(flip.revealedColor).toBe('red');
    expect(flip.color).toBe('black');
    const track = ReplayTrack.build(initial, [redStep, flip], 'mixed');
    for (const perspective of ['red', 'black', 'full'] as const) {
      expect(track.caption(2, perspective)).toBe(`黑 ${flip.notation} · 翻出敌方車 · 易主 · 终局`);
    }
    expect(track.logRows('red')).toHaveLength(2);
  });

  it('非迷雾模式不与视野耦合: every move is visible to both sides and no fog is returned', () => {
    const { game, initial } = playout(4, 'standard', 10);
    const track = ReplayTrack.build(initial, game.moveEvents, 'standard');
    for (let ply = 0; ply <= track.total; ply++) {
      expect(track.isVisible(ply, 'red')).toBe(true);
      expect(track.isVisible(ply, 'black')).toBe(true);
      expect(track.frame(ply, 'red').fog).toBeNull();
      expect(track.frame(ply, 'black').fog).toBeNull();
      expect(track.frame(ply, 'full').fog).toBeNull();
    }
    expect(track.logRows('red')).toHaveLength(track.total);
    expect(track.logRows('black')).toHaveLength(track.total);
  });

  it('迷雾: visibleSquares at a ply agrees with the track’s visibility record', () => {
    const { game, initial } = playout(12, 'fog', 18);
    const events = game.moveEvents;
    const track = ReplayTrack.build(initial, events, 'fog');
    for (let i = 0; i < events.length; i++) {
      for (const color of ['red', 'black'] as const) {
        const seen = visibleSquares(track.snapshot(i + 1), color).has(events[i]?.move.to as number);
        expect(track.isVisible(i + 1, color)).toBe(seen);
      }
      expect(track.isVisible(i + 1, 'full')).toBe(true);
    }
  });
});
