/**
 * 1.8 AI evolution tests.
 *
 * These pin the parts of the player that changed in 1.8 — the new evaluation terms, the check-aware
 * quiescence, PVS + iterative deepening, the two-phase PIMC root — plus the invariants that must not
 * regress: legal moves, bounded budgets, root bounds never averaged as exact, fixed-seed
 * reproducibility, and mixed/fog self-play staying alive.
 *
 * Every test is deliberately small: hand-built positions for the tactics and evaluation terms, and
 * reduced node budgets for self-play, so the whole file stays a few seconds even on a busy machine.
 */

import { describe, expect, it } from 'vitest';

import {
  DIFFICULTY,
  MATE,
  Searcher,
  analyse,
  chooseMove,
  chooseMoveAsync,
  evaluate,
  evaluateFor,
  type AiDecision,
  type AiOptions,
  type Difficulty,
} from '../src/ai';
import type { Board } from '../src/core/board';
import { createKnowledge } from '../src/core/info';
import { generateMoves, isKingSafe } from '../src/core/moves';
import { JieqiGame } from '../src/core/rules';
import { type Color, type Move, squareOf } from '../src/core/types';
import { resetVisionCache } from '../src/core/vision';
import { emptyBoard, finalize, fromAscii, put, putHidden, resetIds } from './support/position';

const sq = (x: number, y: number): number => squareOf(x, y);
const m = (from: number, to: number): { from: number; to: number } => ({ from, to });

/** A standard game holding a hand-built position, with the knowledge pools reset to empty. */
function gameOn(board: Board, mode: 'standard' | 'mixed' = 'standard'): JieqiGame {
  resetIds();
  finalize(board);
  const game = JieqiGame.create({ seed: 1, mode });
  const internal = game as unknown as {
    board: Board;
    knowledge: ReturnType<typeof createKnowledge>;
    repetitions: Map<number, number>;
  };
  internal.board = board;
  internal.knowledge = createKnowledge();
  internal.repetitions = new Map([[board.key, 1]]);
  return game;
}

/** A fog game holding a hand-built position; both sides have seen the enemy general's real square. */
function fogGameOn(board: Board): JieqiGame {
  resetVisionCache();
  resetIds();
  board.fog = true;
  finalize(board);
  const game = JieqiGame.create({ seed: 1, mode: 'fog' });
  const internal = game as unknown as {
    board: Board;
    knowledge: ReturnType<typeof createKnowledge>;
    repetitions: Map<number, number>;
  };
  internal.board = board;
  internal.knowledge = createKnowledge();
  internal.repetitions = new Map([[board.key, 1]]);
  game.kingSeen.red = board.kingSq.black;
  game.kingSeen.black = board.kingSq.red;
  return game;
}

/** Red king (4,9) vs black king (3,0) plus whatever `build` adds; `side` is the side to move. */
function quietEval(build: (board: Board) => void, side: Color = 'red'): number {
  const board = emptyBoard(side);
  put(board, 'red', 'K', 4, 9);
  put(board, 'black', 'K', 3, 0);
  build(board);
  return evaluate(finalize(board));
}

/* ------------------------------------------------------------------------------------------------
 * Evaluation terms
 * ---------------------------------------------------------------------------------------------- */

describe('evaluation · 1.8 terms', () => {
  it('prices a hidden identity that does not match the movement of its square', () => {
    // A rook hiding on a pawn square is 900 points of material that can only shuffle one step.
    const hiddenRookOnPawnSquare = quietEval((board) => putHidden(board, 'red', 'R', 'P', 4, 6));
    const revealedRook = quietEval((board) => put(board, 'red', 'R', 4, 6));
    expect(hiddenRookOnPawnSquare).toBeLessThan(revealedRook - 30);

    // A pawn hiding on a rook square moves like a rook until it is turned over: worth a small credit.
    const hiddenPawnOnRookSquare = quietEval((board) => putHidden(board, 'red', 'P', 'R', 4, 6));
    const hiddenPawnOnPawnSquare = quietEval((board) => putHidden(board, 'red', 'P', 'P', 4, 6));
    expect(hiddenPawnOnRookSquare).toBeGreaterThan(hiddenPawnOnPawnSquare + 30);
  });

  it('values a complete guard set posted at home over the same guards roaming', () => {
    const posted = quietEval((board) => {
      put(board, 'red', 'A', 3, 9);
      put(board, 'red', 'A', 5, 9);
      put(board, 'red', 'E', 2, 9);
      put(board, 'red', 'E', 6, 9);
    });
    const roaming = quietEval((board) => {
      put(board, 'red', 'A', 3, 6);
      put(board, 'red', 'A', 5, 6);
      put(board, 'red', 'E', 2, 4);
      put(board, 'red', 'E', 6, 4);
    });
    expect(posted).toBeGreaterThan(roaming + 20);
  });

  it('rewards a rook on an open file and a horse in the centre', () => {
    // Rook on file 2 (away from the palace, so the king's pawn shield does not confound the test),
    // with enough pawns on the board that mobility is not maxed out in both positions.
    const openFile = quietEval((board) => {
      put(board, 'red', 'R', 2, 5);
      put(board, 'red', 'P', 8, 6);
      put(board, 'red', 'P', 0, 6);
      put(board, 'red', 'P', 7, 6);
      put(board, 'black', 'P', 0, 3);
      put(board, 'black', 'P', 8, 3);
    });
    const blockedFile = quietEval((board) => {
      put(board, 'red', 'R', 2, 5);
      put(board, 'red', 'P', 2, 6);
      put(board, 'red', 'P', 0, 6);
      put(board, 'red', 'P', 7, 6);
      put(board, 'black', 'P', 0, 3);
      put(board, 'black', 'P', 8, 3);
    });
    expect(openFile).toBeGreaterThan(blockedFile);

    const centreHorse = quietEval((board) => put(board, 'red', 'H', 4, 5));
    const rimHorse = quietEval((board) => put(board, 'red', 'H', 0, 5));
    expect(centreHorse).toBeGreaterThan(rimHorse);
  });

  it('penalises an empty palace front and gives the side to move a tempo credit', () => {
    const shielded = quietEval((board) => put(board, 'red', 'P', 4, 6));
    const exposed = quietEval((board) => put(board, 'red', 'P', 0, 6));
    expect(shielded).toBeGreaterThan(exposed);

    const redToMove = quietEval(() => undefined, 'red');
    const blackToMove = quietEval(() => undefined, 'black');
    expect(redToMove - blackToMove).toBeGreaterThan(12); // 2 × tempo

    const board = finalize(emptyBoard('red'));
    expect(evaluateFor(board, 'red')).toBe(evaluate(board));
    expect(evaluateFor(board, 'black')).toBe(-evaluate(board));
  });
});

/* ------------------------------------------------------------------------------------------------
 * Search and tactics
 * ---------------------------------------------------------------------------------------------- */

describe('search · 1.8 tactics', () => {
  const mateInOne = (): Board =>
    fromAscii(`
      . . . . k . . . .
      . . . . . . . . .
      . . H . . . H . .
      . . . . . . . . .
      . . . . p . . . .
      . . . . R . . . .
      . . . . . . . . .
      . . . . . . . . .
      . . . . . . . . .
      . . . . K . . . .
    `);

  it('plays the shortest mate even with noise switched on (mate in one)', () => {
    for (const seed of [7, 1, 2, 3]) {
      const game = gameOn(mateInOne());
      const decision = chooseMove(game, { difficulty: 'normal', seed });
      expect(decision?.move).toEqual(m(49, 40)); // 車五進一, takes the pawn and mates
      expect(decision?.score).toBeGreaterThan(MATE - 50);
      game.apply(decision?.move as Move);
      expect(game.result?.kind).toBe('checkmate');
      expect(game.result?.winner).toBe('red');
    }
  });

  it('takes the general on the spot in fog (吃王棋)', () => {
    const board = emptyBoard('red');
    put(board, 'red', 'K', 4, 9);
    put(board, 'black', 'K', 4, 0);
    put(board, 'red', 'R', 4, 1);
    const game = fogGameOn(board);
    const decision = chooseMove(game, { difficulty: 'easy', seed: 5 });
    expect(decision?.move).toEqual(m(sq(4, 1), sq(4, 0)));
    expect(decision?.score).toBeGreaterThan(MATE - 10);
    game.apply(decision?.move as Move);
    expect(game.result?.winner).toBe('red');
    resetVisionCache();
  });

  it('does not throw a rook at a defended cannon (a bound never becomes the chosen move)', () => {
    // Red R(0,5) could take the cannon on (0,2) — defended by the rook on (0,0). The black palace
    // is guarded (two advisors), so there is no mate-in-two shortcut to distract the engine.
    const build = (): Board => {
      const board = emptyBoard('red');
      put(board, 'red', 'K', 4, 9);
      put(board, 'black', 'K', 4, 0);
      put(board, 'black', 'A', 4, 1);
      put(board, 'black', 'A', 3, 0);
      put(board, 'red', 'R', 0, 5);
      put(board, 'black', 'R', 0, 0);
      put(board, 'black', 'C', 0, 2);
      put(board, 'red', 'H', 6, 6);
      put(board, 'red', 'P', 2, 6);
      put(board, 'black', 'P', 8, 5);
      return finalize(board);
    };
    const poisoned = m(sq(0, 5), sq(0, 2));
    expect(gameOn(build()).isSelectable(poisoned)).toBe(true);

    for (const options of [{ candidates: 0 }, {}]) {
      for (const seed of [11, 12]) {
        const decision = chooseMove(gameOn(build()), {
          difficulty: 'normal',
          seed,
          epsilon: 0,
          noiseCp: 0,
          ...options,
        } as AiOptions);
        expect(decision).not.toBeNull();
        expect(decision?.move).not.toEqual(poisoned);
        const entry = decision?.candidates.find((c) => c.move.from === poisoned.from && c.move.to === poisoned.to);
        // Either the capture never came back exact (stays at the "excluded" sentinel) or its exact
        // value is clearly below the move the engine actually picked.
        expect(entry?.score ?? -1_000_000).toBeLessThan((decision?.score ?? 0) - 100);
      }
    }
  });

  it('parries a mate threat instead of grabbing a free pawn', () => {
    // Black threatens the double-rook mate ...R3平4 (or R5平4): the checking rook lands on (4,8)
    // defended by its twin, the horse on (2,7) covers (3,9) and the rook on (5,8) covers (5,9).
    // Red R(3,7) can capture the attacking rook, take the horse or drop back to guard (4,8) — or
    // waste the move grabbing the pawn on (8,7), after which the mate is immediate.
    const build = (): Board => {
      const board = emptyBoard('red');
      put(board, 'red', 'K', 4, 9);
      put(board, 'black', 'K', 4, 0);
      put(board, 'red', 'R', 3, 7);
      put(board, 'red', 'R', 0, 4);
      put(board, 'red', 'P', 4, 5);
      put(board, 'black', 'R', 3, 8);
      put(board, 'black', 'R', 5, 8);
      put(board, 'black', 'H', 2, 7);
      put(board, 'black', 'P', 8, 7);
      return finalize(board);
    };
    const greedy = m(sq(3, 7), sq(8, 7));

    // Sanity: the greedy capture really is refuted by mate in one, and it is a selectable move.
    const reference = gameOn(build());
    expect(reference.isSelectable(greedy)).toBe(true);
    reference.apply(greedy);
    let refuted = false;
    for (const reply of reference.selectableMoves('black')) {
      reference.apply(reply);
      if (reference.result?.winner === 'black' && reference.result.kind === 'checkmate') refuted = true;
      reference.undo();
    }
    expect(refuted).toBe(true);

    for (const seed of [3, 4]) {
      const game = gameOn(build());
      const decision = chooseMove(game, { difficulty: 'normal', seed, epsilon: 0, noiseCp: 0 });
      expect(decision?.move).not.toEqual(greedy);
      // Whatever it chose, black must not have mate in one afterwards.
      game.apply(decision?.move as Move);
      let blackHasMateInOne = false;
      for (const reply of game.selectableMoves('black')) {
        game.apply(reply);
        if (game.result?.winner === 'black' && game.result.kind === 'checkmate') blackHasMateInOne = true;
        game.undo();
      }
      expect(blackHasMateInOne).toBe(false);
    }
  });

  it('recaptures with the pawn, not with the rook', () => {
    // Both the crossed pawn on (3,4) and the rook on (4,7) can take the black cannon on (4,4);
    // the cannon is defended by the rook on (4,0), so only the pawn capture is a good trade.
    const board = emptyBoard('red');
    put(board, 'red', 'K', 4, 9);
    put(board, 'black', 'K', 3, 0);
    put(board, 'red', 'P', 3, 4);
    put(board, 'red', 'R', 4, 7);
    put(board, 'black', 'C', 4, 4);
    put(board, 'black', 'R', 4, 0);
    put(board, 'black', 'P', 8, 6);
    finalize(board);

    for (const [difficulty, seed] of [
      ['easy', 3],
      ['normal', 3],
      ['normal', 4],
    ] as const) {
      const decision = chooseMove(gameOn(board), { difficulty, seed, epsilon: 0, noiseCp: 0 });
      expect(decision?.move).toEqual(m(sq(3, 4), sq(4, 4)));
    }
  });

  it('the fast legality filter agrees with brute-force verification', () => {
    // generateLegal skips the make / isKingSafe / unmake round-trip for moves that cannot possibly
    // expose the king. This walks real standard and mixed deals and compares the shortcut against the
    // brute-force answer on every ply.
    type GenerateLegal = (board: Board, color: Color, ply: number) => Move[];
    const searcher = new Searcher({ maxDepth: 2, nodeBudget: 1_000_000, timeLimitMs: 60_000 });
    for (const mode of ['standard', 'mixed'] as const) {
      for (const seed of [3, 8]) {
        resetIds();
        const game = JieqiGame.create({ mode, seed });
        let plies = 0;
        for (; plies < 24 && !game.result; plies++) {
          const color = game.sideToMove;
          const fast = (searcher as unknown as { generateLegal: GenerateLegal }).generateLegal(game.board, color, 1);
          const brute: string[] = [];
          for (const move of generateMoves(game.board, color, [])) {
            const undo = game.board.makeMove(move.from, move.to);
            const safe = isKingSafe(game.board, color);
            game.board.unmakeMove(undo);
            if (safe) brute.push(`${move.from}-${move.to}`);
          }
          expect(fast.map((move) => `${move.from}-${move.to}`).sort()).toEqual(brute.sort());
          const selectable = game.selectableMoves(color);
          if (selectable.length === 0) break;
          game.apply(selectable[(seed * 7 + plies * 13) % selectable.length] as Move);
        }
        expect(plies).toBeGreaterThanOrEqual(8);
      }
    }
  });

  it('quiescence does not stand pat while in check: a checkmated leaf is scored as mate', () => {
    // Black is checkmated: red rook on (4,4) gives check, the horses cover (3,0) and (5,0), and
    // black has nothing to capture. A quiescence that stood pat would evaluate this as a quiet
    // position; the 1.8 quiescence must return mate.
    const board = fromAscii(
      `
      . . . . k . . . .
      . . . . . . . . .
      . . H . . . H . .
      . . . . . . . . .
      . . . . R . . . .
      . . . . . . . . .
      . . . . . . . . .
      . . . . . . . . .
      . . . . . . . . .
      . . . . K . . . .
    `,
      'black',
    );
    expect(isKingSafe(board, 'black')).toBe(false);
    finalize(board);
    const searcher = new Searcher({ maxDepth: 2, nodeBudget: 1_000_000, timeLimitMs: 60_000 });
    searcher.begin();
    searcher.beginWorld();
    type Quiesce = (b: Board, color: Color, alpha: number, beta: number, ply: number) => number;
    const value = (searcher as unknown as { quiesce: Quiesce }).quiesce(board, 'black', -1_000_000, 1_000_000, 0);
    expect(value).toBeLessThanOrEqual(-MATE + 10);
  });
});

/* ------------------------------------------------------------------------------------------------
 * PIMC root, bounds, two-phase refinement
 * ---------------------------------------------------------------------------------------------- */

describe('PIMC · root bounds and two-phase refinement', () => {
  it('flags root alpha-beta upper bounds and keeps them below the best exact score', () => {
    // The poisoned-capture position from above: capturing the defended cannon is far worse than the
    // best quiet move, so the root cuts it against the soft alpha and flags it as a bound.
    const board = emptyBoard('red');
    put(board, 'red', 'K', 4, 9);
    put(board, 'black', 'K', 4, 0);
    put(board, 'black', 'A', 4, 1);
    put(board, 'black', 'A', 3, 0);
    put(board, 'red', 'R', 0, 5);
    put(board, 'black', 'R', 0, 0);
    put(board, 'black', 'C', 0, 2);
    put(board, 'red', 'H', 6, 6);
    put(board, 'red', 'P', 2, 6);
    put(board, 'black', 'P', 8, 5);
    finalize(board);
    const game = gameOn(board);
    const moves = game.selectableMoves('red');
    const searcher = new Searcher({ maxDepth: 2, nodeBudget: 2_000_000, timeLimitMs: 60_000 });
    searcher.begin();
    searcher.beginWorld();
    const result = searcher.scoreWorld(board, 'red', moves, moves.map((_, index) => index), 2);
    const capIndex = moves.findIndex((move) => move.from === sq(0, 5) && move.to === sq(0, 2));
    expect(capIndex).toBeGreaterThanOrEqual(0);
    expect(result.bounds[capIndex]).toBe(true);
    const exactScores = result.scores.filter((_, index) => !result.bounds[index]);
    expect(exactScores.length).toBeGreaterThan(0);
    const bestExact = Math.max(...exactScores);
    expect(result.scores[capIndex]).toBeLessThanOrEqual(bestExact - 120); // ROOT_SLACK = 120
  });

  it('the engine never chooses the dark-recapture suicide in either root mode', () => {
    const build = (): Board => {
      const board = emptyBoard('black');
      put(board, 'red', 'K', 4, 9);
      put(board, 'black', 'K', 3, 0);
      put(board, 'black', 'R', 1, 4);
      putHidden(board, 'red', 'C', 'H', 1, 9);
      putHidden(board, 'red', 'H', 'R', 0, 9);
      put(board, 'black', 'H', 6, 3);
      put(board, 'black', 'C', 5, 2);
      put(board, 'red', 'H', 2, 7);
      put(board, 'red', 'C', 3, 7);
      return finalize(board);
    };
    const capture = m(sq(1, 4), sq(1, 9));
    for (const candidates of [0, 6]) {
      for (const seed of [11, 222, 3333]) {
        const decision = chooseMove(gameOn(build()), {
          difficulty: 'hard',
          seed,
          epsilon: 0,
          noiseCp: 0,
          candidates,
        });
        expect(decision?.move).not.toEqual(capture);
        const entry = decision?.candidates.find((c) => c.move.from === capture.from && c.move.to === capture.to);
        if (entry) expect(entry.score).toBeLessThan(50);
      }
    }
  });

  it('two-phase mode only lets refined candidates be picked, even under noise and epsilon', () => {
    const game = JieqiGame.create({ seed: 4242 });
    const options = {
      difficulty: 'normal',
      candidates: 3,
      screenWorlds: 3,
      screenDepth: 1,
      worlds: 4,
      depth: 2,
      nodeBudget: 400_000,
      timeLimitMs: 60_000,
      noiseCp: 60,
      epsilon: 0.6,
    } as const;
    for (let seed = 0; seed < 6; seed++) {
      const decision = chooseMove(game, { ...options, seed });
      expect(decision).not.toBeNull();
      if (!decision) continue;
      const chosen = decision.candidates.findIndex(
        (c) => c.move.from === decision.move.from && c.move.to === decision.move.to,
      );
      expect(chosen).toBeGreaterThanOrEqual(0);
      expect(chosen).toBeLessThan(3);
      expect(decision.worlds).toBe(4);
      expect(decision.depth).toBe(2);
    }
  });

  it('falls back to the screening averages when the budget cannot finish one refinement world', () => {
    const game = JieqiGame.create({ seed: 77 });
    const decision = chooseMove(game, {
      difficulty: 'easy',
      candidates: 6,
      screenWorlds: 4,
      screenDepth: 2,
      worlds: 4,
      depth: 2,
      nodeBudget: 900,
      timeLimitMs: 60_000,
      seed: 3,
    });
    expect(decision).not.toBeNull();
    if (decision) {
      expect(decision.nodes).toBeLessThanOrEqual(900);
      expect(decision.move).toEqual(expect.objectContaining({ from: expect.any(Number), to: expect.any(Number) }));
      const legal = game.selectableMoves();
      expect(legal).toContainEqual(decision.move);
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * Public API, budgets, reproducibility
 * ---------------------------------------------------------------------------------------------- */

describe('difficulty presets and public API', () => {
  it('orders the three tiers in effort and in wobble', () => {
    expect(DIFFICULTY.easy.depth).toBeLessThan(DIFFICULTY.normal.depth);
    expect(DIFFICULTY.normal.depth).toBeLessThan(DIFFICULTY.hard.depth);
    expect(DIFFICULTY.easy.nodeBudget).toBeLessThan(DIFFICULTY.normal.nodeBudget);
    expect(DIFFICULTY.normal.nodeBudget).toBeLessThan(DIFFICULTY.hard.nodeBudget);
    expect(DIFFICULTY.easy.worlds).toBeLessThan(DIFFICULTY.hard.worlds);
    expect(DIFFICULTY.easy.noiseCp).toBeGreaterThan(DIFFICULTY.normal.noiseCp);
    expect(DIFFICULTY.normal.noiseCp).toBeGreaterThan(DIFFICULTY.hard.noiseCp);
    expect(DIFFICULTY.easy.epsilon).toBeGreaterThan(DIFFICULTY.normal.epsilon);
    expect(DIFFICULTY.normal.epsilon).toBeGreaterThan(DIFFICULTY.hard.epsilon);
    expect(DIFFICULTY.easy.slack).toBeGreaterThanOrEqual(DIFFICULTY.normal.slack);
    expect(DIFFICULTY.normal.slack).toBeGreaterThanOrEqual(DIFFICULTY.hard.slack);
  });

  it('returns a legal move within each tier budget', () => {
    const tiers: Difficulty[] = ['easy', 'normal', 'hard'];
    for (const difficulty of tiers) {
      resetIds();
      const game = JieqiGame.create({ seed: 777 });
      const selectable = game.selectableMoves();
      const decision = chooseMove(game, { difficulty, seed: 2026, epsilon: 0, noiseCp: 0 });
      expect(decision).not.toBeNull();
      if (!decision) continue;
      expect(selectable).toContainEqual(decision.move);
      expect(decision.candidates.length).toBe(selectable.length);
      expect(new Set(decision.candidates.map((c) => `${c.move.from}-${c.move.to}`)).size).toBe(selectable.length);
      expect(decision.nodes).toBeLessThanOrEqual(DIFFICULTY[difficulty].nodeBudget);
      expect(decision.elapsedMs).toBeLessThan(DIFFICULTY[difficulty].timeLimitMs + 2_000);
      expect(decision.score).toBeCloseTo(decision.candidates[0]?.score ?? NaN, 5);
      for (const candidate of decision.candidates) expect(selectable).toContainEqual(candidate.move);
    }
  });

  it('is reproducible for a fixed seed at every tier and matches chooseMoveAsync', async () => {
    for (const difficulty of ['easy', 'normal', 'hard'] as const) {
      resetIds();
      const game = JieqiGame.create({ seed: 424242 });
      const options: AiOptions = { difficulty, seed: 12345, timeLimitMs: 60_000 };
      const first = chooseMove(game, options) as AiDecision;
      const second = chooseMove(game, options) as AiDecision;
      expect(second.move).toEqual(first.move);
      expect(second.score).toBe(first.score);
      expect(second.nodes).toBe(first.nodes);
      expect(second.worlds).toBe(first.worlds);
      expect(second.depth).toBe(first.depth);
      expect(second.candidates.map((c) => [c.move.from, c.move.to, c.score, c.noisy])).toEqual(
        first.candidates.map((c) => [c.move.from, c.move.to, c.score, c.noisy]),
      );
    }

    const game = JieqiGame.create({ seed: 31337 });
    const options: AiOptions = { difficulty: 'easy', seed: 9, timeLimitMs: 60_000 };
    const sync = chooseMove(game, options) as AiDecision;
    const progress: Array<[number, number]> = [];
    const asyncDecision = (await chooseMoveAsync(game, options, (done, total) => progress.push([done, total]))) as AiDecision;
    expect(asyncDecision.move).toEqual(sync.move);
    expect(asyncDecision.score).toBe(sync.score);
    expect(asyncDecision.nodes).toBe(sync.nodes);
    expect(progress.length).toBeGreaterThan(0);
    for (let i = 1; i < progress.length; i++) {
      expect(progress[i]?.[0]).toBeGreaterThan(progress[i - 1]?.[0] ?? Infinity);
      expect(progress[i]?.[1]).toBe(progress[0]?.[1]);
    }
  });

  it('analyse returns every legal move best-first with no noise', () => {
    const game = JieqiGame.create({ seed: 555 });
    const selectable = game.selectableMoves();
    const scored = analyse(game, { difficulty: 'easy', seed: 4 });
    expect(scored.length).toBe(selectable.length);
    expect(scored[0]?.score).toBe(Math.max(...scored.map((entry) => entry.score)));
    for (const entry of scored) expect(selectable).toContainEqual(entry.move);
    const best = chooseMove(game, { difficulty: 'easy', seed: 4, epsilon: 0, noiseCp: 0 });
    expect(scored[0]?.move).toEqual(best?.move);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Mixed and fog self-play
 * ---------------------------------------------------------------------------------------------- */

describe('mixed and fog self-play with the 1.8 search', () => {
  const cheap: AiOptions = {
    difficulty: 'easy',
    nodeBudget: 14_000,
    timeLimitMs: 300,
    candidates: 4,
    screenWorlds: 3,
    screenDepth: 1,
    worlds: 3,
  };

  it('mixed games stay legal and keep advancing', () => {
    for (const seed of [5, 19]) {
      resetIds();
      const game = JieqiGame.create({ mode: 'mixed', seed });
      let plies = 0;
      while (!game.result && plies < 28) {
        const selectable = game.selectableMoves();
        const decision = chooseMove(game, { ...cheap, seed: seed * 100 + plies });
        expect(decision).not.toBeNull();
        if (!decision) break;
        expect(selectable).toContainEqual(decision.move);
        game.apply(decision.move);
        plies += 1;
      }
      expect(plies).toBeGreaterThanOrEqual(10);
    }
  });

  it('fog games never wedge: every decision finds a real-legal move', () => {
    for (const seed of [7, 23]) {
      resetVisionCache();
      resetIds();
      const game = JieqiGame.create({ mode: 'fog', seed });
      let plies = 0;
      while (!game.result && plies < 28) {
        const decision = chooseMove(game, { ...cheap, seed: seed * 100 + plies });
        expect(decision).not.toBeNull();
        if (!decision) break;
        let move: Move | null = game.isSelectable(decision.move) ? decision.move : null;
        if (!move) {
          for (const candidate of decision.candidates) {
            if (game.isSelectable(candidate.move)) {
              move = candidate.move;
              break;
            }
          }
        }
        if (!move) move = game.selectableMoves()[0] ?? null;
        expect(move).not.toBeNull();
        if (!move) break;
        game.apply(move);
        plies += 1;
      }
      expect(plies).toBeGreaterThanOrEqual(10);
      resetVisionCache();
    }
  });
});
