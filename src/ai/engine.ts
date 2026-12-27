/**
 * The AI: Perfect-Information Monte Carlo over determinized worlds, plus a deliberately small amount of
 * randomness on top (requirement 4 — a smart opponent that does not play the same game every time).
 *
 * ## Why PIMC rather than a plain minimax
 *
 * Jieqi is a game of **imperfect information**: neither player can see any face-down piece, not even
 * their own (rule R7 — a piece captured face down is removed without being turned over, so its owner
 * never learns what it was). A minimax over "the position" is therefore meaningless: a player does not
 * know which position they are in, only which *set* of positions they might be in.
 *
 * So the engine samples concrete worlds consistent with what is knowable — each face-down piece draws
 * an identity from its owner's remaining pool (see `core/info.ts`) — searches each world exactly, and
 * averages. The pleasant consequence is that jieqi's fog is handled by the *shape* of the algorithm
 * rather than by a fudge factor in the evaluation.
 *
 * Two things make this sound rather than merely plausible:
 *
 * 1. **Legality is world-independent.** A face-down piece is moved by the square it stands on, not by
 *    what it is, so every world shares one move list. No sampled world can produce an illegal move.
 * 2. **The pool already encodes what has been learned.** Revealing a piece removes its identity from
 *    the pool; losing one face down removes nothing, leaving an entry that can never be pinned down.
 *
 * 混斗 keeps both properties and changes only *what a world decides*: there the two armies are dealt as
 * one pool, so a sample hands each face-down piece a colour as well as a kind (`sampleWorldMixed`).
 * Legality is still world-independent — a 暗子 moves by its square, and ownership-by-half is public —
 * so every world shares one root move list, and what differs is the price of turning a piece over:
 * in some worlds the piece walks over to the opponent as soon as it is revealed (rule M4).
 *
 * ## Two-phase sampling (the 1.8 PIMC change)
 *
 * A single alpha-beta pass over *every* root move is cheap because most moves are cut quickly — but
 * that is exactly the problem for an expectation: a move whose value swings wildly between worlds is
 * cut in the worlds where it is bad and gets an exact score only in the worlds where it is good, so
 * averaging the exact scores alone overstates it. The fix here is to separate the two jobs:
 *
 * 1. **Screening** — all root moves are searched shallowly over a handful of worlds just to decide
 *    which moves are worth taking seriously (a ranking, nothing is ever chosen from it).
 * 2. **Refinement** — the top `candidates` moves are then evaluated with **full-window exact** searches
 *    over the remaining worlds, at the preset depth. Every refined candidate gets an exact score in
 *    every refinement world, so its average is an unbiased estimate of the PIMC expectation; the
 *    final choice is made from the refined set only.
 *
 * If the budget is too small to complete even one refinement world, the decision falls back to the
 * screening averages — the 1.7.1 behaviour (exact root scores only; alpha-beta root bounds are never
 * averaged as if exact). `candidates: 0` selects that old single-phase path outright.
 *
 * ## Where the randomness comes from
 *
 * Three independent, all-small sources (PLAN §3.4): the sampling spread itself, uniform noise added to
 * each move's averaged score, and a rare epsilon-greedy pick from the near-best moves. Every one of
 * them is seeded, so an acceptance run can reproduce a game exactly. A forced mate is exempt from the
 * noise and epsilon machinery: when the search has proved a mate, the shortest mate is played.
 */

import type { Board } from '../core/board';
import { sampleWorld, sampleWorldMixed } from '../core/info';
import { generateMoves } from '../core/moves';
import { toChineseNotation } from '../core/notation';
import type { JieqiGame } from '../core/rules';
import { createRng, randomSeed, type Rng } from '../core/rng';
import { SQUARES, type Color, type Identity, type Kind, type Move, other, sameMove } from '../core/types';
import { foggedBoardFor, isSquareSeen, visibleSquares } from '../core/vision';
import { MATE, Searcher } from './search';

export type Difficulty = 'easy' | 'normal' | 'hard';

export interface DifficultyPreset {
  /** How many worlds to average over in the **refinement** phase (the exact evaluation). */
  worlds: number;
  /** Search depth inside each world. */
  depth: number;
  nodeBudget: number;
  timeLimitMs: number;
  /** Uniform noise, in centipawns, added to each move's averaged score. */
  noiseCp: number;
  /** Probability of taking a near-best move instead of the best one. */
  epsilon: number;
  /** How far behind the best a move may be, in centipawns, and still be "near-best". */
  slack: number;
  /**
   * How many root moves are refined with exact full-window searches (optional). 0 or omitted keeps
   * the single-phase search of 1.7.1: every root move is searched in every world, bounds excluded.
   */
  candidates?: number;
  /** Worlds used for the screening pass (optional; defaults to `worlds`). */
  screenWorlds?: number;
  /** Depth used for the screening pass (optional; defaults to `depth - 1`, at least 1). */
  screenDepth?: number;
}

/**
 * The three levels differ in search effort *and* in how much wobble they are allowed. `normal` is the
 * intended opponent: a full search every move, with noise well under a tenth of a pawn so it
 * occasionally prefers a different-but-fine plan without ever playing a howler.
 *
 * Budgets are sized so the **node** budget binds first on a desktop (measured roughly 0.03 s for easy,
 * 0.1 s for normal and 0.3–0.6 s for hard on an idle Mac; the time limits are the safety net for slow
 * phones and busy CPUs), which keeps a fixed seed reproducible.
 */
export const DIFFICULTY: Record<Difficulty, DifficultyPreset> = {
  easy: {
    // Shallow on purpose: it can be beaten by looking one move further, but it no longer throws a
    // piece away because of dice-roll noise (small slack, few refinement worlds).
    worlds: 6,
    depth: 2,
    nodeBudget: 55_000,
    timeLimitMs: 350,
    noiseCp: 24,
    epsilon: 0.1,
    slack: 60,
    candidates: 5,
    screenWorlds: 5,
    screenDepth: 2,
  },
  normal: {
    // Depth 3 with an exact refinement of the top eight candidates over ten worlds.
    worlds: 10,
    depth: 3,
    nodeBudget: 150_000,
    timeLimitMs: 700,
    noiseCp: 6,
    epsilon: 0.03,
    slack: 35,
    candidates: 8,
    screenWorlds: 8,
    screenDepth: 2,
  },
  hard: {
    // Depth 4, screened at the same depth so a deep tactic is never filtered out by a shallow
    // screening pass, then the top eight candidates are refined exactly over up to twelve worlds.
    worlds: 12,
    depth: 4,
    nodeBudget: 330_000,
    timeLimitMs: 1200,
    noiseCp: 2,
    epsilon: 0.01,
    slack: 20,
    candidates: 8,
    screenWorlds: 8,
    screenDepth: 4,
  },
};

export interface AiOptions extends Partial<DifficultyPreset> {
  difficulty?: Difficulty;
  /** Seed for world sampling and the noise. Omit for a fresh one. */
  seed?: number;
}

export interface ScoredMove {
  move: Move;
  /** Chinese notation of the move in the position it was played in. */
  notation: string;
  /** Mean score across the sampled worlds, from the mover's point of view, before noise. */
  score: number;
  /** The same, after the noise was added — this is what the choice was made on. */
  noisy: number;
}

export interface AiDecision {
  move: Move;
  notation: string;
  score: number;
  nodes: number;
  worlds: number;
  depth: number;
  elapsedMs: number;
  /** Every root move with its score, best first. Exposed for the acceptance backdoor and for debugging. */
  candidates: ScoredMove[];
  /** Which of the three randomness sources, if any, changed the answer. */
  reason: 'best' | 'noise' | 'epsilon';
}

/** A score this high (or low) is a proved mate, not an evaluation. */
const MATE_SCORE_FLOOR = MATE - 1000;

const PRESET_KEYS: (keyof DifficultyPreset)[] = [
  'worlds',
  'depth',
  'nodeBudget',
  'timeLimitMs',
  'noiseCp',
  'epsilon',
  'slack',
  'candidates',
  'screenWorlds',
  'screenDepth',
];

/**
 * Picks a move for the side to move.
 *
 * Returns `null` when the game is already over or the side has no move — the caller decides what that
 * means, because in jieqi "no move" is a *loss*, not a draw (rule R10).
 */
export function chooseMove(game: JieqiGame, options: AiOptions = {}): AiDecision | null {
  const plan = prepare(game, options);
  if (!plan) return null;
  const iterator = searchWorlds(plan);
  let step = iterator.next();
  while (!step.done) step = iterator.next();
  return step.value;
}

/**
 * The same decision, but it hands the browser a frame between sampled worlds.
 *
 * PIMC is already a loop over independent samples, which makes it trivially yieldable — and yielding
 * matters, because the search itself is synchronous and a hard-level move is most of a second. One
 * world is tens of milliseconds on a phone, so the "thinking" animation keeps moving and the app never
 * looks hung. `options.worlds` therefore doubles as the granularity of the hitch.
 */
export async function chooseMoveAsync(
  game: JieqiGame,
  options: AiOptions = {},
  onProgress?: (worldsDone: number, totalWorlds: number) => void,
): Promise<AiDecision | null> {
  const plan = prepare(game, options);
  if (!plan) return null;
  const iterator = searchWorlds(plan);
  let step = iterator.next();
  while (!step.done) {
    onProgress?.(step.value, plan.totalWorlds);
    await nextFrame();
    step = iterator.next();
  }
  return step.value;
}

/** Hands control back to the browser so a tween or a spinner keeps animating. */
function nextFrame(): Promise<void> {
  if (typeof requestAnimationFrame === 'function') {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function stripUndefined(options: AiOptions): Partial<DifficultyPreset> {
  const out: Partial<DifficultyPreset> = {};
  for (const key of PRESET_KEYS) {
    const value = options[key];
    if (typeof value === 'number') out[key] = value;
  }
  return out;
}

interface SearchPlan {
  game: JieqiGame;
  color: Color;
  moves: Move[];
  settings: DifficultyPreset;
  rng: Rng;
  /** Total number of world samples the generator will walk through (for progress reporting). */
  totalWorlds: number;
}

function prepare(game: JieqiGame, options: AiOptions): SearchPlan | null {
  const preset = DIFFICULTY[options.difficulty ?? 'normal'];
  const settings: DifficultyPreset = { ...preset, ...stripUndefined(options) };
  const color = game.sideToMove;
  // 迷雾 mode: the root list is what the AI can *attempt* on its fogged view — every move its own
  // pieces could make if the unseen enemy pieces were not there. Playing one that reality blocks is
  // handled by the scene's retry loop, which walks the candidates until the real board accepts one.
  const moves = game.mode === 'fog' ? fogCandidates(game, color) : game.selectableMoves(color);
  if (moves.length === 0) return null;
  const twoPhase = (settings.candidates ?? 0) > 0;
  const screenWorlds = twoPhase
    ? Math.max(1, Math.min(Math.max(1, settings.worlds), Math.floor(settings.screenWorlds ?? settings.worlds)))
    : 0;
  const refineWorlds = twoPhase ? Math.max(0, Math.floor(settings.worlds)) : Math.max(0, Math.floor(settings.worlds));
  return {
    game,
    color,
    moves,
    settings,
    rng: createRng(options.seed ?? randomSeed()),
    totalWorlds: screenWorlds + refineWorlds,
  };
}

/**
 * The whole decision as a generator that yields the number of completed worlds.
 *
 * Both drivers above consume it: the synchronous one drains it in a tight loop, the asynchronous one
 * breathes between yields. Keeping one implementation means the two cannot disagree about the answer.
 */
function* searchWorlds(plan: SearchPlan): Generator<number, AiDecision, void> {
  const { game, color, moves, settings, rng } = plan;
  const startedAt = Date.now();
  const fog = game.mode === 'fog' ? buildFogPlan(game, color) : null;
  const working: Board = fog ? fog.base.clone() : game.board.clone();
  const scratch: Kind[] = [];
  const scratchSquares: number[] = [];
  const mixedScratch: Identity[] = [];
  const searcher = new Searcher({
    maxDepth: settings.depth,
    nodeBudget: settings.nodeBudget,
    timeLimitMs: settings.timeLimitMs,
  });
  searcher.begin();

  /**
   * One fresh, equally plausible world for every sample, from *this* player's point of view: the pool
   * includes what the opponent has lost face down (still unknown) but excludes the face-down pieces
   * this player has captured and turned over in their hand.
   *
   * 混斗 samples the same way over **one** pool of thirty identities: a 暗子's identity and its
   * colour are both unknown, so a world decides whose piece it is as well as what it is. That is
   * what puts the real cost of moving a 暗子 into the search's average — in some worlds it walks
   * over to the enemy the moment it is turned over (rule M4).
   *
   * 迷雾 samples *positions* too: the enemy pieces the AI cannot see are placed on sampled fogged
   * squares with sampled identities, so every world is a complete position with the full material
   * accounted for, and the price of a move is averaged over where the hidden army might be.
   */
  const nextWorld = (): Board => {
    if (fog) {
      return sampleFogWorld(fog, rng, scratch, scratchSquares);
    }
    if (game.mode === 'mixed') {
      sampleWorldMixed(working, game.mixedPoolFor(color), rng, mixedScratch);
    } else {
      sampleWorld(working, game.poolsFor(color), rng, scratch);
    }
    working.side = color;
    working.rehash();
    return working;
  };

  const n = moves.length;
  const legacy = (settings.candidates ?? 0) <= 0;
  const screenWorlds = legacy
    ? 0
    : Math.max(1, Math.min(Math.max(1, settings.worlds), Math.floor(settings.screenWorlds ?? settings.worlds)));
  const screenDepth = Math.max(1, Math.min(settings.depth, Math.floor(settings.screenDepth ?? Math.max(1, settings.depth - 1))));
  const targetDepth = Math.max(1, settings.depth);

  // Running screen averages: the screening pass always fills these in (legacy mode uses them as the
  // final estimate; two-phase mode uses them only to pick the candidate set).
  const totals = new Array<number>(n).fill(0);
  const counts = new Array<number>(n).fill(0);
  let screenOrder: number[] = moves.map((_, index) => index);
  let screened = 0;
  let screenDepthUsed = 0;

  // --- Phase 1: screening (or the whole legacy search when `candidates` is 0). -------------------
  const screenPasses = legacy ? Math.max(0, settings.worlds) : screenWorlds;
  const passDepth = legacy ? targetDepth : screenDepth;
  for (let w = 0; w < screenPasses; w++) {
    const world = nextWorld();
    searcher.beginWorld();
    const { scores, bounds, depth, order } = searcher.scoreWorld(world, color, moves, screenOrder, passDepth);
    // A world cut short by the budget reports placeholder scores for its unsearched moves; folding
    // those into the average would drag good moves down. Keep a partial first world, drop later ones.
    const usable = !searcher.aborted || screened === 0;
    if (usable) {
      for (let i = 0; i < n; i++) {
        // `bounds[i]` marks an alpha-beta upper bound, not an exact value: the move proved to be at
        // least ROOT_SLACK worse than the best found in this world, and the search stopped at the
        // cutoff. Averaging it like a real score would let a move that is worth roughly −700 (e.g. a
        // rook taking a dark piece and landing on a dark piece's line) report a plausible +200 — and
        // under time pressure it could even be chosen. Count exact scores only; a move never searched
        // exactly in any world is provably worse than the best in every world, so it ranks last.
        if (bounds[i]) continue;
        totals[i] = (totals[i] as number) + (scores[i] as number);
        counts[i] = (counts[i] as number) + 1;
      }
      screened += 1;
      screenDepthUsed = Math.max(screenDepthUsed, depth);
    }
    if (searcher.aborted) break;
    // Legacy mode ranked by running average across worlds (what makes root pruning pay off);
    // screening mode uses the within-world best-first order to start the next world.
    screenOrder = legacy ? rankByAverage(screenOrder, totals, counts) : order;
    yield screened;
  }

  const screenAverages = moves.map((_, index) => {
    const count = counts[index] as number;
    return count === 0 ? -1_000_000 : (totals[index] as number) / count;
  });

  // --- Phase 2: refinement of the top candidates with exact full-window searches. ---------------
  const wanted = twoPhaseCount(settings, n);
  const refined = new Array<number>(wanted).fill(0);
  const refinedCounts = new Array<number>(wanted).fill(0);
  let refinedWorlds = 0;
  let refineDepthUsed = 0;
  let refinedIdx: number[] = [];
  let refinedAverages: number[] = [];

  if (!legacy && wanted > 0 && !searcher.aborted) {
    // Candidate set from the screening averages: only moves that actually came back exact in at
    // least one screening world can qualify (a bound-only move was worse than the cut in every
    // world). If screening produced nothing usable, no refinement is attempted.
    const pool = screenOrder.filter((index) => (counts[index] as number) > 0);
    pool.sort((a, b) => (screenAverages[b] as number) - (screenAverages[a] as number));
    refinedIdx = pool.slice(0, wanted);
    const candidateMoves = refinedIdx.map((index) => moves[index] as Move);
    let candidateOrder = candidateMoves.map((_, index) => index);
    const refineWorlds = Math.max(0, settings.worlds);
    for (let w = 0; w < refineWorlds; w++) {
      if (searcher.aborted) break;
      const world = nextWorld();
      searcher.beginWorld();
      const result = searcher.scoreCandidates(world, color, candidateMoves, candidateOrder, targetDepth);
      // Only complete refinement worlds count: every candidate must have an exact score in every
      // averaged world, or the average would mix depths and candidates.
      if (searcher.aborted || result.depth < targetDepth) break;
      for (let k = 0; k < candidateMoves.length; k++) {
        if (result.bounds[k]) continue;
        refined[k] = (refined[k] as number) + (result.scores[k] as number);
        refinedCounts[k] = (refinedCounts[k] as number) + 1;
      }
      refinedWorlds += 1;
      refineDepthUsed = result.depth;
      candidateOrder = rankByAverage(candidateOrder, refined, refinedCounts);
      yield screened + refinedWorlds;
    }
    refinedAverages = candidateMoves.map((_, k) => {
      const count = refinedCounts[k] as number;
      return count === 0 ? -1_000_000 : (refined[k] as number) / count;
    });
  }

  // --- Final ranking -----------------------------------------------------------------------------
  // Two-phase with at least one complete refinement world: the refined candidates are the only
  // moves eligible for selection, ranked by their unbiased full-depth averages. Every other root
  // move follows — its displayed average is capped at the worst refined candidate's average, so the
  // list stays "best first" and a shallow screening score can never outrank a candidate that was
  // actually refined (or look like the best move to the UI's hint).
  const useRefined = refinedWorlds > 0 && refinedIdx.length > 0;
  let ranked: { index: number; average: number }[];
  let eligible: number[];
  if (useRefined) {
    const refined = refinedIdx
      .map((moveIndex, k) => ({ index: moveIndex, average: refinedAverages[k] as number }))
      .sort((a, b) => b.average - a.average);
    let floor = refined[0]?.average ?? 0;
    for (const entry of refined) if (entry.average < floor) floor = entry.average;
    const taken = new Set(refinedIdx);
    const rest = moves
      .map((_, index) => ({ index, average: screenAverages[index] as number }))
      .filter((entry) => !taken.has(entry.index))
      .map((entry) => ({ index: entry.index, average: entry.average > floor ? floor : entry.average }))
      .sort((a, b) => b.average - a.average);
    ranked = refined.concat(rest);
    eligible = refined.map((_, position) => position);
  } else {
    ranked = moves
      .map((_, index) => ({ index, average: screenAverages[index] as number }))
      .sort((a, b) => b.average - a.average);
    eligible = ranked.map((_, position) => position);
  }

  // Source 2: uniform noise on every eligible move's average. Small enough that it reorders moves
  // that were already close, and cannot promote a move that is genuinely worse.
  const noisy = ranked.map((entry) => entry.average + (rng.next() * 2 - 1) * settings.noiseCp);
  let chosen = eligible[0] ?? 0;
  for (const position of eligible) {
    if ((noisy[position] as number) > (noisy[chosen] as number)) chosen = position;
  }
  let reason: AiDecision['reason'] = chosen === (eligible[0] ?? 0) ? 'best' : 'noise';

  const best = ranked[eligible[0] ?? 0] as { index: number; average: number };
  // A forced mate is not a matter of taste: play the shortest mate, immune to noise and epsilon.
  if (best.average > MATE_SCORE_FLOOR) {
    chosen = eligible[0] ?? 0;
    reason = 'best';
  } else if (rng.next() < settings.epsilon) {
    // Source 3: rarely, and only among moves that are within `slack` of the best, play something else.
    const near: number[] = [];
    for (const position of eligible) {
      const entry = ranked[position] as { index: number; average: number };
      if (best.average - entry.average <= settings.slack) near.push(position);
    }
    if (near.length > 1) {
      const pick = near[rng.int(near.length)] as number;
      if (pick !== chosen) {
        chosen = pick;
        reason = 'epsilon';
      }
    }
  }

  const selected = ranked[chosen] as { index: number; average: number };
  const move = moves[selected.index] as Move;
  const finalWorlds = useRefined ? refinedWorlds : screened;
  const finalDepth = useRefined ? Math.max(refineDepthUsed, screenDepthUsed) : screenDepthUsed;

  return {
    move,
    notation: toChineseNotation(game.board, move),
    score: selected.average,
    nodes: searcher.nodes,
    worlds: finalWorlds,
    depth: finalDepth,
    elapsedMs: Date.now() - startedAt,
    candidates: ranked.map((entry, position) => ({
      move: moves[entry.index] as Move,
      notation: toChineseNotation(game.board, moves[entry.index] as Move),
      score: entry.average,
      noisy: noisy[position] as number,
    })),
    reason,
  };
}

/** Number of root candidates to refine, clamped to the move count. */
function twoPhaseCount(settings: DifficultyPreset, moveCount: number): number {
  const raw = settings.candidates ?? 0;
  if (!(raw > 0)) return 0;
  return Math.max(0, Math.min(moveCount, Math.floor(raw)));
}

/** One enemy piece the AI cannot see: it exists (or is suspected to) but its square is unknown. */
interface UnseenPiece {
  readonly id: number;
  readonly color: Color;
  /** `null` while the piece is still face down — its identity is sampled like any other 暗子's. */
  readonly kind: Kind | null;
  readonly homeKind: Kind;
  readonly hidden: boolean;
}

/**
 * Everything the fogged search needs, computed once per decision: the fogged geometry (enemy pieces
 * the AI cannot see removed), the list of those pieces, and the pools their identities draw from.
 */
interface FogPlan {
  /** The real board — the source of the AI's vision. */
  readonly real: Board;
  readonly color: Color;
  /** Fogged geometry: the real board minus every unseen enemy piece. */
  readonly base: Board;
  /** The enemy pieces to re-place, each with its true colour and (if revealed) identity. */
  readonly unseen: UnseenPiece[];
  readonly ownPool: Kind[];
  readonly enemyPool: Kind[];
}

/**
 * The moves the AI can *attempt* in 迷雾 mode: generated on its fogged view, so a square it cannot
 * see is never known to be a capture — it is just a place it could try to go. Legality is judged on
 * the fogged view the same way the player's moves are judged on the real one, and the 禁止循环追棋
 * guard is read off the real game.
 */
export function fogCandidates(game: JieqiGame, color: Color): Move[] {
  // The enemy king sits where the AI last saw it, not where it really is (rule F3): a candidate list
  // built around the true square would let the AI aim at a king it cannot see.
  const view = foggedBoardFor(game.board, color, game.kingSeen[color]);
  const pseudo = generateMoves(view, color, []);
  const out: Move[] = [];
  for (const move of pseudo) {
    // 迷雾 = 吃王棋 (rule F4): no king-safety filter — any move the piece can geometrically make is
    // legal, so the only guard left is the repetition rule.
    if (game.wouldRepeat(move)) continue;
    out.push(move);
  }
  return out;
}

function buildFogPlan(game: JieqiGame, color: Color): FogPlan {
  const real = game.board;
  const seen = visibleSquares(real, color);
  const unseen: UnseenPiece[] = [];
  for (let sq = 0; sq < SQUARES; sq++) {
    const piece = real.at(sq);
    if (!piece || piece.kind === 'K') continue;
    if (real.ownerAt(sq) !== other(color)) continue;
    if (seen.has(sq)) continue;
    unseen.push({
      id: piece.id,
      color: piece.color,
      kind: piece.hidden ? null : piece.kind,
      homeKind: piece.homeKind,
      hidden: piece.hidden,
    });
  }
  const pools = game.poolsFor(color);
  return {
    real,
    color,
    base: foggedBoardFor(real, color, game.kingSeen[color]),
    unseen,
    ownPool: pools[color],
    enemyPool: pools[other(color)],
  };
}

/** Samples the identities of `color`'s face-down pieces from `pool`, without replacement. */
function assignHiddenKinds(board: Board, color: Color, pool: Kind[], rng: Rng, scratch: Kind[]): void {
  const squares = board.hiddenSquares(color);
  if (squares.length === 0) return;
  scratch.length = 0;
  for (const kind of pool) scratch.push(kind);
  rng.shuffle(scratch);
  for (let i = 0; i < squares.length; i++) {
    const square = squares[i];
    const kind = scratch[i];
    if (square === undefined || kind === undefined) continue;
    const piece = board.at(square);
    if (piece) board.squares[square] = { ...piece, kind };
  }
}

/**
 * One concrete world for the fogged search: the fogged geometry, every visible 暗子's identity
 * sampled from its pool, and the unseen enemy pieces placed on *sampled* fogged squares with sampled
 * identities. Each world is a complete position the ordinary search can play out; what differs
 * between worlds is where the hidden enemy army actually is, so the price of a move is averaged over
 * the enemy's possible deployments instead of being read off one lucky guess.
 */
function sampleFogWorld(plan: FogPlan, rng: Rng, scratch: Kind[], scratchSquares: number[]): Board {
  const world = plan.base.clone();
  const enemy = other(plan.color);

  // The AI's own 暗子: all visible, identities from its own pool.
  assignHiddenKinds(world, plan.color, plan.ownPool, rng, scratch);

  // The enemy's 暗子: the visible ones keep their real squares; the unseen ones are placed below.
  // One shuffle serves both, so a kind is never dealt twice.
  scratch.length = 0;
  for (const kind of plan.enemyPool) scratch.push(kind);
  rng.shuffle(scratch);
  const visibleHidden = world.hiddenSquares(enemy);
  let index = 0;
  for (const sq of visibleHidden) {
    const piece = world.at(sq);
    const kind = scratch[index++];
    if (piece && kind !== undefined) world.squares[sq] = { ...piece, kind };
  }

  // The squares the hidden army might occupy: fogged, and empty in the AI's picture of the board.
  scratchSquares.length = 0;
  for (let sq = 0; sq < SQUARES; sq++) {
    if (isSquareSeen(plan.real, plan.color, sq)) continue;
    if (plan.base.at(sq)) continue;
    scratchSquares.push(sq);
  }
  rng.shuffle(scratchSquares);

  let hiddenIndex = 0;
  for (let i = 0; i < plan.unseen.length; i++) {
    const entry = plan.unseen[i];
    const slot = scratchSquares[i];
    if (entry === undefined || slot === undefined) continue;
    const kind = entry.kind ?? scratch[index + hiddenIndex++];
    if (kind === undefined) continue;
    world.squares[slot] = {
      id: entry.id,
      color: entry.color,
      kind,
      homeKind: entry.homeKind,
      hidden: entry.hidden,
    };
  }

  world.side = plan.color;
  world.rehash();
  return world;
}

/** Orders root indices by their running average, best first — this is what makes the pruning pay off. */
function rankByAverage(order: readonly number[], totals: number[], counts: number[]): number[] {
  return [...order].sort((a, b) => {
    const countA = counts[a] as number;
    const countB = counts[b] as number;
    const avgA = countA === 0 ? -Infinity : (totals[a] as number) / countA;
    const avgB = countB === 0 ? -Infinity : (totals[b] as number) / countB;
    return avgB - avgA;
  });
}

/** Scores every legal move and returns them best-first, without playing anything. Used by the UI hint. */
export function analyse(game: JieqiGame, options: AiOptions = {}): ScoredMove[] {
  const decision = chooseMove(game, { ...options, epsilon: 0, noiseCp: 0 });
  return decision?.candidates ?? [];
}

export { sameMove };
