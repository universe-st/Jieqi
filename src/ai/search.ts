/**
 * Negamax alpha-beta with PVS, per-world iterative deepening, a transposition table, killer and
 * history heuristics, check extensions, and a quiescence search that understands checks.
 *
 * The search deliberately knows nothing about hidden information: it runs inside one *determinized
 * world* (see `engine.ts`), where every face-down piece has been given a concrete identity. Legality
 * is world-independent — a face-down piece is moved by the square it stands on, which everyone can
 * see — so every world shares the same move list, and only the values differ.
 *
 * 混斗 adds one thing to that world: the identity a face-down piece draws carries a **colour**, so
 * turning it over may hand it to the opponent (rule M4). Inside a world that is simply the truth, and
 * this file plays it out as such — {@link Searcher.generateLegal} filters with the real consequence,
 * which is why a line that hands the opponent a rook scores like the loss it is. The public move list
 * (`rules.legalMoves`) is deliberately more permissive; see `isKingSafeAfter`.
 *
 * ## What changed in 1.8 (all of it behaviour-preserving under the rules, all of it measurable)
 *
 * - **Fast legality filter.** At a node whose king is not attacked, a move can only expose the king if
 *   it leaves/enters a line through the king (rook, cannon, facing kings) or vacates a horse leg /
 *   elephant eye that was shielding the king. Everything else is legal without the
 *   make / `isKingSafe` / unmake round-trip. Moves of a 暗子 in 混斗 are always verified in full,
 *   because turning it over can change who it belongs to.
 * - **PVS** at interior nodes and at the root, with a null-window scout before any full re-search.
 * - **Iterative deepening per world**, so a world that runs out of budget still hands back its deepest
 *   completed depth, and later iterations inherit a TT and move ordering from the earlier ones. The
 *   engine only averages worlds that completed the *same* depth (see `engine.ts`).
 * - **Quiescence that understands check.** When the side to move is in check at a leaf, standing pat
 *   is not an option: all legal evasions are searched instead, and checkmate is scored as mate. In
 *   ordinary positions a delta bound skips captures that cannot possibly raise alpha.
 * - **Check extensions**, capped per line, but only for moves that pass a cheap geometric test for
 *   "could this move give check at all?" (destination/source on the enemy king's lines, or landing
 *   within a horse's reach of it). Fog mode has no checks (rule F4) and is left alone.
 * - **Root bounds stay bounds.** `searchRoot` still flags every score that is an alpha-beta upper
 *   bound (`bounds[i] = true`) exactly as 1.7.1 introduced; nothing in this file ever averages them.
 */

import type { Board } from '../core/board';
import { generateCaptures, generateMoves, isKingSafe } from '../core/moves';
import { type Color, type Move, PIECE_VALUE, other, ownHalf, sideOfSquare } from '../core/types';
import { evaluateFor } from './evaluate';

/** Score of being checkmated at ply 0. Mate distances are folded in so a faster mate always wins. */
export const MATE = 100000;
const MATE_THRESHOLD = MATE - 1000;
const INF = 1_000_000;
const MAX_PLY = 48;
/** Extensions allowed on one root-to-leaf line. */
const MAX_EXTENSIONS = 4;
/** Delta margin: a capture that cannot reach alpha even with this slack is not searched in quiescence. */
const DELTA_MARGIN = 110;

/**
 * How much worse than the best-so-far a root move may be and still get an exact score. The root raises
 * alpha as it goes (that is where most of the pruning comes from), but a soft alpha keeps the moves
 * near the top — the ones the "small randomness" is allowed to pick from — accurately scored.
 */
const ROOT_SLACK = 120;

const encodeMove = (from: number, to: number): number => from * 90 + to;
const moveFrom = (code: number): number => (code / 90) | 0;
const moveTo = (code: number): number => code % 90;

const FLAG_EXACT = 1;
const FLAG_LOWER = 2;
const FLAG_UPPER = 3;

const DIAGONAL: readonly (readonly [number, number])[] = [
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
];
const HORSE: readonly (readonly [number, number])[] = [
  [-1, -2],
  [1, -2],
  [-2, -1],
  [2, -1],
  [-2, 1],
  [2, 1],
  [-1, 2],
  [1, 2],
];

function toTable(score: number, ply: number): number {
  if (score > MATE_THRESHOLD) return score + ply;
  if (score < -MATE_THRESHOLD) return score - ply;
  return score;
}

function fromTable(score: number, ply: number): number {
  if (score > MATE_THRESHOLD) return score - ply;
  if (score < -MATE_THRESHOLD) return score + ply;
  return score;
}

/**
 * Fixed-size, depth-preferred transposition table.
 *
 * Cleared between worlds: the same position is worth different things depending on what the face-down
 * pieces turned out to be, so carrying entries across a re-sample would poison the search. Within one
 * world it is kept across the iterative-deepening passes, which is where the move-ordering payoff is.
 */
class TranspositionTable {
  private static readonly SIZE = 1 << 16;
  private static readonly MASK = TranspositionTable.SIZE - 1;
  // `NaN` is the empty marker: it compares unequal to everything, including itself.
  private keys = new Float64Array(TranspositionTable.SIZE).fill(NaN);
  private scores = new Int32Array(TranspositionTable.SIZE);
  private depths = new Int8Array(TranspositionTable.SIZE);
  private flags = new Int8Array(TranspositionTable.SIZE);
  private moves = new Int32Array(TranspositionTable.SIZE);

  clear(): void {
    this.keys.fill(NaN);
  }

  probe(key: number): { score: number | null; depth: number; flag: number; move: number } {
    const index = (key | 0) & TranspositionTable.MASK;
    if (this.keys[index] !== key) return { score: null, depth: -1, flag: 0, move: -1 };
    const flag = this.flags[index] as number;
    return {
      score: this.scores[index] as number,
      depth: this.depths[index] as number,
      flag,
      move: this.moves[index] as number,
    };
  }

  store(key: number, depth: number, score: number, flag: number, move: number): void {
    const index = (key | 0) & TranspositionTable.MASK;
    const occupied = !Number.isNaN(this.keys[index]);
    if (occupied && (this.depths[index] as number) > depth) return;
    this.keys[index] = key;
    this.scores[index] = score;
    this.depths[index] = depth;
    this.flags[index] = flag;
    this.moves[index] = move;
  }
}

export interface SearchLimits {
  /** Target depth of each world; iterative deepening stops earlier when the budget runs out. */
  maxDepth: number;
  /** Hard ceiling on nodes for the whole decision, shared across worlds. */
  nodeBudget: number;
  /** Hard ceiling on wall-clock milliseconds for the whole decision. */
  timeLimitMs: number;
}

export interface SearcherStats {
  nodes: number;
  depthReached: number;
  aborted: boolean;
}

export interface RootScores {
  scores: number[];
  /** `true` when `scores[i]` is an alpha-beta **upper bound**, not the move's exact value. */
  bounds: boolean[];
}

export interface WorldScores extends RootScores {
  /** The deepest iteration that completed inside this world (1 = the shallowest full pass). */
  depth: number;
}

export interface CandidateScores extends RootScores {
  /** The deepest iteration that completed inside this world; equals the requested depth unless aborted. */
  depth: number;
  /** The candidate order the last completed iteration recommends for the next world. */
  order: number[];
}

/**
 * One searcher per AI decision. It owns the transposition table and the heuristics, and it is reset
 * between worlds rather than between moves, so the tables stay warm across the whole PIMC loop.
 */
export class Searcher {
  readonly limits: SearchLimits;
  nodes = 0;
  depthReached = 0;
  aborted = false;

  private readonly tt = new TranspositionTable();
  private readonly killers = new Int32Array(MAX_PLY * 2).fill(-1);
  private readonly history = new Int32Array(90 * 90);
  private readonly path: number[] = [];
  private deadline = 0;
  private depth = 3;
  /**
   * One move list per ply.
   *
   * A single shared list would be silently clobbered by the recursive call that is iterating it — the
   * child's `generateLegal` clears the parent's array mid-loop. Indexing by ply makes that impossible.
   */
  private readonly movePool: Move[][] = Array.from({ length: MAX_PLY }, () => []);
  private readonly capturePool: Move[][] = Array.from({ length: MAX_PLY }, () => []);
  /** Per-ply "vacating this square would expose the king to a horse/elephant" marks. */
  private readonly shieldPool: Uint8Array[] = Array.from({ length: MAX_PLY }, () => new Uint8Array(90));
  /** Reused by generateMoves — consumed before any recursive call. */
  private readonly pseudoScratch: Move[] = [];

  constructor(limits: SearchLimits) {
    this.limits = limits;
  }

  /** Called once per decision. */
  begin(unlimited = false): void {
    this.nodes = 0;
    this.aborted = false;
    this.depthReached = 0;
    this.deadline = unlimited ? Number.POSITIVE_INFINITY : Date.now() + this.limits.timeLimitMs;
    this.history.fill(0);
  }

  /** Called once per sampled world: the heuristics are per-world, only the node budget is global. */
  beginWorld(): void {
    this.tt.clear();
    this.killers.fill(-1);
    this.history.fill(0);
  }

  private outOfBudget(): boolean {
    if (this.aborted) return true;
    if (this.nodes >= this.limits.nodeBudget) {
      this.aborted = true;
      return true;
    }
    if ((this.nodes & 1023) === 0 && Date.now() > this.deadline) {
      this.aborted = true;
      return true;
    }
    return false;
  }

  stats(): SearcherStats {
    return { nodes: this.nodes, depthReached: this.depthReached, aborted: this.aborted };
  }

  /**
   * Scores every root move in `moves`, in the order given by `order` (indices into `moves`).
   *
   * The order comes from the running average of previous worlds, so the most promising move is
   * searched first and prunes the rest — while {@link ROOT_SLACK} keeps the near-misses accurately
   * scored, which is what the sampling average actually needs.
   *
   * `bounds[i]` is `true` when `scores[i]` is an **upper bound** rather than the move's exact value:
   * the move proved to be at least {@link ROOT_SLACK} worse than the best move found so far in this
   * world, so the search stopped at the cutoff instead of establishing how bad it really is. Callers
   * that average scores across worlds must not treat a bound as an exact value — the whole point of
   * the flag is that a move like "rook takes a dark piece, landing on a dark piece's line" is worth
   * roughly `−700`, yet reports a plausible-looking `+200` because it was cut against a better move.
   */
  searchRoot(
    board: Board,
    color: Color,
    moves: readonly Move[],
    order: readonly number[],
    depth: number = this.depth,
  ): RootScores {
    const total = moves.length;
    const scores = new Array<number>(total).fill(-INF);
    const bounds = new Array<boolean>(total).fill(false);
    const opponent = other(color);
    this.path.length = 0;
    this.path.push(board.key);

    let alpha = -INF;
    let searched = 0;
    for (const index of order) {
      if (this.aborted) break;
      const move = moves[index] as Move;
      const undo = board.makeMove(move.from, move.to);
      // 迷雾 吃王棋: a move that takes the general wins on the spot — the game ends at the first
      // capture, so there is no retaliation to search. A 一骑讨 (rule F6) can also end with the
      // *mover's* own general dead on a hidden blocker — score that as the immediate loss it is.
      if (board.kingSq[color] < 0) {
        board.unmakeMove(undo);
        scores[index] = -MATE;
        searched += 1;
        continue;
      }
      if (board.kingSq[opponent] < 0) {
        board.unmakeMove(undo);
        scores[index] = MATE;
        if (MATE > alpha) alpha = MATE;
        searched += 1;
        continue;
      }

      let value: number;
      const ceiling = -alpha + ROOT_SLACK > INF ? INF : -alpha + ROOT_SLACK;
      if (searched === 0) {
        // First move of the iteration: full window on the low side, only the soft-slack ceiling.
        value = -this.negamax(board, opponent, depth - 1, -INF, ceiling, 1, MAX_EXTENSIONS);
      } else {
        // Null-window scout against the slack ceiling: most root moves are provably worse than
        // alpha − ROOT_SLACK and never need a full search at all.
        const scout = -this.negamax(board, opponent, depth - 1, ceiling - 1, ceiling, 1, MAX_EXTENSIONS);
        if (this.aborted) {
          board.unmakeMove(undo);
          break;
        }
        if (scout > alpha - ROOT_SLACK) {
          // Close enough to matter: re-search with the exact-side window and flag a bound if it
          // still cannot beat the slack ceiling.
          value = -this.negamax(board, opponent, depth - 1, -INF, ceiling, 1, MAX_EXTENSIONS);
        } else {
          value = scout;
        }
      }
      board.unmakeMove(undo);
      if (this.aborted) break;
      searched += 1;
      scores[index] = value;
      // The child searched with beta = −alphaBefore + ROOT_SLACK; a result that reached that beta is
      // a beta-cutoff — a lower bound on the child, hence an upper bound on this root move. Exactly
      // the moves the "small randomness" may pick from are the ones that stay within slack of the
      // best, and those are exactly the ones that come back exact.
      bounds[index] = value <= alpha - ROOT_SLACK;
      if (value > alpha) alpha = value;
    }

    // Moves the budget never reached are ranked just behind everything that was searched, so an early
    // abort degrades the answer instead of producing garbage. They carry no exact value either.
    const fallback = alpha === -INF ? 0 : alpha - 400;
    for (let i = 0; i < total; i++) {
      if (scores[i] === -INF) {
        scores[i] = fallback;
        bounds[i] = true;
      }
    }
    this.path.length = 0;
    return { scores, bounds };
  }

  /**
   * Iterative deepening on one world: depth 1, 2, …, `depth`. Returns the deepest iteration that
   * completed, its scores, and the root order that iteration suggests for the next world. If the
   * budget runs out mid-iteration the previous completed iteration is returned (never a partial one).
   */
  scoreWorld(
    board: Board,
    color: Color,
    moves: readonly Move[],
    order: readonly number[],
    depth: number,
  ): WorldScores & { order: number[] } {
    const maxDepth = Math.max(1, Math.min(MAX_PLY - 2, depth));
    this.depth = maxDepth;
    let rootOrder = [...order];
    let best: RootScores | null = null;
    let last: RootScores | null = null;
    let bestDepth = 0;
    for (let d = 1; d <= maxDepth; d++) {
      const result = this.searchRoot(board, color, moves, rootOrder, d);
      last = result;
      if (this.aborted) break;
      best = result;
      bestDepth = d;
      this.depthReached = Math.max(this.depthReached, d);
      if (d < maxDepth) rootOrder = orderByScores(rootOrder, result.scores, result.bounds);
    }
    if (best === null) {
      // Aborted inside the very first iteration: hand back what exists; the caller decides whether a
      // partial world may be used (the engine only does so when it has nothing else). `last` is the
      // aborted iteration's partially filled result (unsearched moves carry bounds).
      return { ...(last as RootScores), depth: 0, order: rootOrder };
    }
    return { ...best, depth: bestDepth, order: orderByScores(rootOrder, best.scores, best.bounds) };
  }

  /**
   * Full-window **exact** evaluation of a small, fixed candidate set in one world.
   *
   * Unlike {@link scoreWorld}, no root move here is ever cut against alpha: every candidate is searched
   * with the complete window at every iteration, so its score is an unbiased estimate of that move's
   * value in this world. That is more expensive per move, which is why the engine only passes the few
   * candidates its cheap screening pass shortlisted. Iterative deepening (depth 1 … `depth`) supplies
   * the move ordering and reuses the transposition table; only the deepest completed iteration is
   * returned, and an aborted world carries `depth` below the request so the caller can discard it.
   */
  scoreCandidates(
    board: Board,
    color: Color,
    moves: readonly Move[],
    order: readonly number[],
    depth: number,
  ): CandidateScores {
    const maxDepth = Math.max(1, Math.min(MAX_PLY - 2, depth));
    this.depth = maxDepth;
    let rootOrder = [...order];
    let best: RootScores | null = null;
    let last: RootScores | null = null;
    let bestDepth = 0;
    for (let d = 1; d <= maxDepth; d++) {
      const result = this.searchRootExact(board, color, moves, rootOrder, d);
      last = result;
      if (this.aborted) break;
      best = result;
      bestDepth = d;
      this.depthReached = Math.max(this.depthReached, d);
      if (d < maxDepth) rootOrder = orderByScores(rootOrder, result.scores, result.bounds);
    }
    if (best === null) {
      return { ...(last as RootScores), depth: 0, order: rootOrder };
    }
    return { ...best, depth: bestDepth, order: orderByScores(rootOrder, best.scores, best.bounds) };
  }

  /** Every root move searched with a full window; never produces a bound for a searched move. */
  private searchRootExact(
    board: Board,
    color: Color,
    moves: readonly Move[],
    order: readonly number[],
    depth: number,
  ): RootScores {
    const total = moves.length;
    const scores = new Array<number>(total).fill(0);
    const bounds = new Array<boolean>(total).fill(true);
    const opponent = other(color);
    this.path.length = 0;
    this.path.push(board.key);
    for (const index of order) {
      if (this.aborted) break;
      const move = moves[index] as Move;
      const undo = board.makeMove(move.from, move.to);
      // 迷雾 吃王棋 / 一骑讨: taking the general wins on the spot; a duel can kill the mover's own.
      if (board.kingSq[color] < 0) {
        board.unmakeMove(undo);
        scores[index] = -MATE;
        bounds[index] = false;
        continue;
      }
      if (board.kingSq[opponent] < 0) {
        board.unmakeMove(undo);
        scores[index] = MATE;
        bounds[index] = false;
        continue;
      }
      const value = -this.negamax(board, opponent, depth - 1, -INF, INF, 1, MAX_EXTENSIONS);
      board.unmakeMove(undo);
      if (this.aborted) break;
      scores[index] = value;
      bounds[index] = false;
    }
    this.path.length = 0;
    return { scores, bounds };
  }

  private negamax(
    board: Board,
    color: Color,
    depth: number,
    alpha: number,
    beta: number,
    ply: number,
    extLeft: number,
  ): number {
    this.nodes += 1;
    if (this.outOfBudget()) return 0;
    // Keep pathological depth/extension combinations inside the per-ply scratch pools.
    if (ply >= MAX_PLY - 1) return evaluateFor(board, color);

    // Repeating a position that already occurred on this line is a draw. Only every other ply can
    // repeat, because the side to move alternates.
    const key = board.key;
    for (let i = this.path.length - 2; i >= 0; i -= 2) {
      if (this.path[i] === key) return 0;
    }

    if (depth <= 0) return this.quiesce(board, color, alpha, beta, ply);

    const entry = this.tt.probe(key);
    const ttMove = entry.move;
    if (entry.score !== null && entry.depth >= depth) {
      const score = fromTable(entry.score, ply);
      if (entry.flag === FLAG_EXACT) return score;
      if (entry.flag === FLAG_LOWER && score >= beta) return score;
      if (entry.flag === FLAG_UPPER && score <= alpha) return score;
    }

    const moves = this.generateLegal(board, color, ply);
    if (moves.length === 0) {
      // No legal move loses the game here: 将死 and 困毙 are both a loss (rule R10).
      return -MATE + ply;
    }

    this.orderMoves(board, moves, ttMove, ply);
    this.path.push(key);

    const originalAlpha = alpha;
    let best = -INF;
    let bestMove = -1;
    const fog = board.fog;
    const enemyKing = board.kingSq[other(color)];
    const ekx = enemyKing >= 0 ? enemyKing % 9 : -1;
    const eky = enemyKing >= 0 ? (enemyKing / 9) | 0 : -1;
    let searched = 0;

    for (const move of moves) {
      const victim = board.at(move.to);
      const undo = board.makeMove(move.from, move.to);
      // 迷雾 吃王棋: taking the general ends the game right there — score it as the win it is,
      // before any retaliation can be searched (the enemy general never gets to capture back).
      // A 一骑讨 (rule F6) can instead kill the mover's own general on a hidden blocker — the loss.
      if (board.kingSq[color] < 0) {
        board.unmakeMove(undo);
        this.path.pop();
        return -MATE + ply;
      }
      if (board.kingSq[other(color)] < 0) {
        board.unmakeMove(undo);
        this.path.pop();
        return MATE - ply;
      }

      let extend = 0;
      if (!fog && extLeft > 0 && enemyKing >= 0) {
        // Only a move that lands on / leaves the enemy king's lines, or lands within a horse's
        // reach of it, can possibly give check. Everything else skips the attack test entirely.
        const fx = move.from % 9;
        const fy = (move.from / 9) | 0;
        const tx = move.to % 9;
        const ty = (move.to / 9) | 0;
        if (
          tx === ekx ||
          ty === eky ||
          fx === ekx ||
          fy === eky ||
          (Math.abs(tx - ekx) <= 2 && Math.abs(ty - eky) <= 2)
        ) {
          if (!isKingSafe(board, other(color))) extend = 1;
        }
      }

      let score: number;
      if (searched === 0) {
        score = -this.negamax(board, other(color), depth - 1 + extend, -beta, -alpha, ply + 1, extLeft - extend);
      } else {
        // PVS: scout with a null window first; re-search in full only if the move improves alpha.
        const scout = -this.negamax(
          board,
          other(color),
          depth - 1 + extend,
          -alpha - 1,
          -alpha,
          ply + 1,
          extLeft - extend,
        );
        if (!this.aborted && scout > alpha && scout < beta) {
          score = -this.negamax(board, other(color), depth - 1 + extend, -beta, -alpha, ply + 1, extLeft - extend);
        } else {
          score = scout;
        }
      }
      board.unmakeMove(undo);
      if (this.aborted) break;
      searched += 1;

      if (score > best) {
        best = score;
        bestMove = encodeMove(move.from, move.to);
      }
      if (score > alpha) alpha = score;
      if (alpha >= beta) {
        if (!victim) {
          const slot = ply * 2;
          if (this.killers[slot] !== bestMove) {
            this.killers[slot + 1] = this.killers[slot] as number;
            this.killers[slot] = bestMove;
          }
          const h = move.from * 90 + move.to;
          this.history[h] = (this.history[h] as number) + depth * depth;
        }
        break;
      }
    }

    this.path.pop();

    if (!this.aborted) {
      // With PVS a non-first move that failed low may only carry an upper bound; `best` is then an
      // upper bound too, so the FLAG_UPPER entry is still a valid (if loose) table entry.
      const flag = best <= originalAlpha ? FLAG_UPPER : best >= beta ? FLAG_LOWER : FLAG_EXACT;
      this.tt.store(key, depth, toTable(best, ply), flag, bestMove);
    }
    return best;
  }

  /**
   * Quiescence: keep taking captures until the position is quiet.
   *
   * Without it the evaluation is fooled by every hanging piece. It also resolves the one thing an
   * alpha-beta over determinized worlds must not get wrong — a king being captured, which is scored as
   * mate rather than as a very good capture.
   *
   * When the side to move is **in check** (standard and mixed; fog has no checks, rule F4), standing
   * pat is unsound: every legal evasion is searched instead, and no evasion at all is checkmate. This
   * is what stops a horizon leaf from calmly evaluating a position in which the side to move is about
   * to lose its general.
   */
  private quiesce(board: Board, color: Color, alpha: number, beta: number, ply: number): number {
    this.nodes += 1;
    if (this.outOfBudget()) return 0;
    if (ply >= MAX_PLY - 1) return evaluateFor(board, color);

    const fog = board.fog;
    const inCheck = !fog && !isKingSafe(board, color);
    let best: number;
    let stand = -INF;
    if (inCheck) {
      best = -INF;
    } else {
      stand = evaluateFor(board, color);
      if (stand >= beta) return beta;
      if (stand > alpha) alpha = stand;
      best = stand;
    }

    const scratch = this.capturePool[ply] as Move[];
    if (inCheck) {
      // Evasions: every legal move, not just captures.
      this.generateLegalInto(board, color, scratch, ply);
      if (scratch.length === 0) return -MATE + ply;
    } else {
      scratch.length = 0;
      // Captures are generated pseudo-legally on purpose — the legality filter below is what makes it
      // correct, and generating legal moves first would cost more than it saves.
      generateCaptures(board, color, scratch);
      if (scratch.length === 0) return best;
      scratch.sort((a, b) => captureScore(board, b) - captureScore(board, a));
    }

    const mixed = board.mixed;
    const kingSq = board.kingSq[color];
    const kx = kingSq >= 0 ? kingSq % 9 : -1;
    const ky = kingSq >= 0 ? (kingSq / 9) | 0 : -1;
    const blockers = inCheck ? null : (this.shieldPool[ply] as Uint8Array);
    if (!inCheck) this.markShieldBlockers(board, color, this.shieldPool[ply] as Uint8Array);

    for (const move of scratch) {
      let victimValue = 0;
      if (!inCheck) {
        const victim = board.at(move.to);
        if (victim) {
          if (victim.kind === 'K') {
            // Capturing the enemy general: never prune, and the terminal branch below scores it.
          } else {
            victimValue = PIECE_VALUE[victim.kind];
            if (stand + victimValue + DELTA_MARGIN < alpha) continue;
          }
        }
      }
      const movingPiece = board.at(move.from);
      const hiddenMixed = mixed && movingPiece !== null && movingPiece.hidden;
      const undo = board.makeMove(move.from, move.to);
      // 迷雾 一骑讨 (rule F6): the capture target is the enemy king, but the duel may kill the
      // capturer instead — check whose general left the board before scoring the terminal.
      if (board.kingSq[color] < 0) {
        board.unmakeMove(undo);
        return -MATE + ply;
      }
      if (board.kingSq[other(color)] < 0) {
        board.unmakeMove(undo);
        return MATE - ply;
      }
      // Legality: only moves that leave / enter a king line, vacate a shield square, or turn over a
      // 暗子 in 混斗 can change our own king's safety. Everything else skips the check.
      if (!fog) {
        let needCheck = inCheck || hiddenMixed || (blockers !== null && blockers[move.from] === 1);
        if (!needCheck) {
          const fx = move.from % 9;
          const fy = (move.from / 9) | 0;
          const tx = move.to % 9;
          const ty = (move.to / 9) | 0;
          needCheck = fx === kx || fy === ky || tx === kx || ty === ky;
        }
        // 迷雾 吃王棋: the capture may leave the capturer's own general exposed — that is legal now,
        // and losing the general next move is the price the search has to see, not a filter to skip.
        if (needCheck && !isKingSafe(board, color)) {
          board.unmakeMove(undo);
          continue;
        }
      }
      const score = -this.quiesce(board, other(color), -beta, -alpha, ply + 1);
      board.unmakeMove(undo);
      if (this.aborted) return 0;

      if (score > best) best = score;
      if (score >= beta) return beta;
      if (score > alpha) alpha = score;
    }
    return best;
  }

  private generateLegal(board: Board, color: Color, ply: number): Move[] {
    const out = this.movePool[ply] as Move[];
    this.generateLegalInto(board, color, out, ply);
    return out;
  }

  /**
   * Fills `out` with every move that leaves `color`'s king safe, using the fast path described at the
   * top of the file. `ply` selects the per-ply shield-blocker scratch.
   */
  private generateLegalInto(board: Board, color: Color, out: Move[], ply: number): void {
    out.length = 0;
    this.pseudoScratch.length = 0;
    const pseudo = generateMoves(board, color, this.pseudoScratch);
    // 迷雾 吃王棋 (rule F4): 送将合法 — the search inside a fogged world plays by the same rule as
    // the real board, so no king-safety filter. A general left hanging is captured and scores as
    // the mate it is (the king-capture terminals in this file).
    if (board.fog) {
      for (const move of pseudo) out.push(move);
      return;
    }
    // If the king is already attacked, every move needs the full make-and-verify treatment.
    if (!isKingSafe(board, color)) {
      for (const move of pseudo) {
        const undo = board.makeMove(move.from, move.to);
        const safe = isKingSafe(board, color);
        board.unmakeMove(undo);
        if (safe) out.push(move);
      }
      return;
    }

    const mixed = board.mixed;
    const kingSq = board.kingSq[color];
    const kx = kingSq % 9;
    const ky = (kingSq / 9) | 0;
    const blockers = this.shieldPool[ply] as Uint8Array;
    this.markShieldBlockers(board, color, blockers);

    for (const move of pseudo) {
      const piece = board.squares[move.from];
      if (mixed && piece !== null && piece !== undefined && piece.hidden) {
        const undo = board.makeMove(move.from, move.to);
        const safe = isKingSafe(board, color);
        board.unmakeMove(undo);
        if (safe) out.push(move);
        continue;
      }
      if (blockers[move.from] === 1) {
        const undo = board.makeMove(move.from, move.to);
        const safe = isKingSafe(board, color);
        board.unmakeMove(undo);
        if (safe) out.push(move);
        continue;
      }
      const fx = move.from % 9;
      const fy = (move.from / 9) | 0;
      const tx = move.to % 9;
      const ty = (move.to / 9) | 0;
      if (fx === kx || fy === ky || tx === kx || ty === ky) {
        const undo = board.makeMove(move.from, move.to);
        const safe = isKingSafe(board, color);
        board.unmakeMove(undo);
        if (safe) out.push(move);
        continue;
      }
      out.push(move);
    }
  }

  /**
   * Marks the squares whose occupant is currently blocking a horse leg or elephant eye between an
   * enemy horse/elephant and our king. Moving such a piece away would expose the king even though
   * the square is not on the king's rank or file; the fast legality path must verify those moves.
   */
  private markShieldBlockers(board: Board, color: Color, marks: Uint8Array): void {
    marks.fill(0);
    const king = board.kingSq[color];
    if (king < 0) return;
    const kx = king % 9;
    const ky = (king / 9) | 0;
    const enemy = other(color);
    const mixed = board.mixed;
    const squares = board.squares;

    for (let h = 0; h < 8; h++) {
      const off = HORSE[h] as readonly [number, number];
      const ax = kx + off[0];
      const ay = ky + off[1];
      if (ax < 0 || ax > 8 || ay < 0 || ay > 9) continue;
      const attackerSq = ay * 9 + ax;
      const attacker = squares[attackerSq];
      if (!attacker) continue;
      const owner = mixed && attacker.hidden ? sideOfSquare(attackerSq) : attacker.color;
      if (owner !== enemy) continue;
      const kind = attacker.hidden ? attacker.homeKind : attacker.kind;
      if (kind !== 'H') continue;
      const dx = kx - ax;
      const dy = ky - ay;
      const legX = Math.abs(dx) === 2 ? ax + dx / 2 : ax;
      const legY = Math.abs(dy) === 2 ? ay + dy / 2 : ay;
      const legSq = legY * 9 + legX;
      if (squares[legSq]) marks[legSq] = 1;
    }

    for (let d = 0; d < 4; d++) {
      const off = DIAGONAL[d] as readonly [number, number];
      const ax = kx + off[0] * 2;
      const ay = ky + off[1] * 2;
      if (ax < 0 || ax > 8 || ay < 0 || ay > 9) continue;
      const attackerSq = ay * 9 + ax;
      const attacker = squares[attackerSq];
      if (!attacker) continue;
      const owner = mixed && attacker.hidden ? sideOfSquare(attackerSq) : attacker.color;
      if (owner !== enemy) continue;
      const kind = attacker.hidden ? attacker.homeKind : attacker.kind;
      if (kind !== 'E') continue;
      // A hidden (classic) elephant cannot cross the river; a revealed roaming one can.
      if (attacker.hidden && (!ownHalf(enemy, attackerSq) || !ownHalf(enemy, king))) continue;
      const eyeSq = (ky + off[1]) * 9 + (kx + off[0]);
      if (squares[eyeSq]) marks[eyeSq] = 1;
    }
  }

  private orderMoves(board: Board, moves: Move[], ttMove: number, ply: number): void {
    const scores = new Array<number>(moves.length);
    const slot = Math.min(ply, MAX_PLY - 1) * 2;
    for (let i = 0; i < moves.length; i++) {
      const move = moves[i] as Move;
      const code = encodeMove(move.from, move.to);
      if (code === ttMove) {
        scores[i] = 1_000_000;
        continue;
      }
      const victim = board.at(move.to);
      if (victim) {
        const attacker = board.at(move.from);
        // Most valuable victim, least valuable attacker.
        scores[i] =
          100_000 + PIECE_VALUE[victim.kind] * 8 - (attacker ? PIECE_VALUE[attacker.kind] : 0);
        continue;
      }
      if (this.killers[slot] === code || this.killers[slot + 1] === code) {
        scores[i] = 90_000;
        continue;
      }
      scores[i] = this.history[move.from * 90 + move.to] as number;
    }
    // Insertion sort: the lists are short and this keeps the move array itself untouched.
    for (let i = 1; i < moves.length; i++) {
      const move = moves[i] as Move;
      const score = scores[i] as number;
      let j = i - 1;
      while (j >= 0 && (scores[j] as number) < score) {
        moves[j + 1] = moves[j] as Move;
        scores[j + 1] = scores[j] as number;
        j -= 1;
      }
      moves[j + 1] = move;
      scores[j + 1] = score;
    }
  }
}

/** Orders root indices best-first from one iteration's scores; bounds are pushed behind exact scores. */
function orderByScores(order: readonly number[], scores: readonly number[], bounds: readonly boolean[]): number[] {
  return [...order].sort((a, b) => {
    const aBound = bounds[a] ? 1 : 0;
    const bBound = bounds[b] ? 1 : 0;
    if (aBound !== bBound) return aBound - bBound;
    return (scores[b] as number) - (scores[a] as number);
  });
}

function captureScore(board: Board, move: Move): number {
  const victim = board.at(move.to);
  const attacker = board.at(move.from);
  if (!victim) return 0;
  return PIECE_VALUE[victim.kind] * 8 - (attacker ? PIECE_VALUE[attacker.kind] : 0);
}

export { INF, moveFrom, moveTo };
