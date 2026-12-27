/**
 * Static evaluation, always from **red's** point of view (positive is good for red).
 *
 * Because the search runs inside a *determinized* world, every face-down piece has a concrete identity
 * by the time this is called — so ordinary material counting is the right thing, and jieqi's fog is
 * handled by averaging over worlds upstream instead of by fudging the numbers here (PLAN §3.3).
 *
 * One jieqi-specific consequence is worth spelling out: the value of a face-down piece is the value of
 * what it *is*, while the threat it poses comes from the square it *stands on*. A 车 hiding on a 兵
 * square is 900 points of material that can only shuffle forward one step. The search discovers that
 * mismatch on its own, because it moves the piece by the square and then reveals it — and this file
 * prices the mismatch directly, so a shallow leaf already knows that "big piece on a small square" is
 * awkward and "small piece on a big square" is a free mover until it is turned over.
 *
 * ## What is scored (all weights are legible named constants below)
 *
 * 1. **Material** — true identity, by true colour (`PIECE_VALUE`).
 * 2. **Piece-square tables, phase blended** — two hand-built tables per kind (middlegame / endgame)
 *    interpolated over a material phase into 8 lookup slices. A face-down piece uses the table of the
 *    kind it *moves as* (`homeKind`), because that is what it can do right now.
 * 3. **Hidden-identity mismatch** — a small charge when the true identity is far stronger than the
 *    movement it is stuck with, and a small credit for the reverse (a 兵 running around on a 车 square).
 * 4. **Mobility & open lines** — rooks and cannons count what they can actually see along their rays
 *    (cannons count only the squares before their screen plus a capture behind it); an open file for
 *    a rook is worth extra. Horses count unblocked destinations (legs matter). Pawns count connected
 *    neighbours. All of it falls out of the same scan that builds the attack map below.
 * 5. **King safety / palace guards** — advisors and elephants alive (non-linear: losing the last
 *    guard hurts more than losing the first), guards actually posted at home (an advisor inside the
 *    palace / an elephant on its own half), own pawns still shielding the king's file, and whether
 *    the three squares straight in front of the king are covered by an own piece.
 * 6. **Coordination, protection and hanging pieces** — while scanning mobility we already visit every
 *    occupied square a piece attacks. That gives, for free, a two-colour "who attacks this square"
 *    map: a piece defended by its own side earns a small bonus, an attacked-and-undefended piece pays
 *    a risk charge (much smaller than its full value — the quiescence search resolves actual
 *    captures; this term is the tiebreaker that keeps pieces from drifting loose).
 * 7. **Tempo** — the side to move gets a small initiative credit.
 *
 * The whole thing stays a fixed number of tight loops over the 90 squares: no move lists, no heap
 * allocations, no recursion. Evaluation is called at every leaf and every stand-pat, so it has to be
 * cheap — the per-square work is bounded by one ray walk per rook/cannon and eight offsets per horse.
 */

import type { Board } from '../core/board';
import {
  PIECE_VALUE,
  SQUARES,
  type Color,
  type Kind,
  fileOf,
  inPalace,
  rankOf,
  squareOf,
} from '../core/types';

/* ------------------------------------------------------------------------------------------------
 * Tunable weights (centipawns). Named so every number in this file can be argued about.
 * ---------------------------------------------------------------------------------------------- */

const TEMPO = 12;

/** Phase units: how much "middlegame" a surviving identity carries. Kings and pawns carry none. */
const PHASE_UNIT: Readonly<Record<Kind, number>> = { K: 0, R: 6, C: 3, H: 3, A: 1, E: 1, P: 0 };
/** Two full armies carry 56 units. At or below `ENDGAME_UNITS` the endgame table takes over. */
const FULL_PHASE_UNITS = 56;
const ENDGAME_UNITS = 8;
const PHASES = 8;

/** Rook mobility: 2 cp per empty square (capped), 3 cp per enemy piece it can take. */
const ROOK_MOBILITY_EMPTY = 2;
const ROOK_MOBILITY_CAP = 12;
const ROOK_CAPTURE = 3;
/** Open-file credit: 8 when no own pawn blocks the file, 12 when it is open for both sides. */
const ROOK_FILE_SEMI_OPEN = 8;
const ROOK_FILE_OPEN = 12;

/** Cannon mobility: 1 cp per empty square before the screen (capped), 3 cp per target behind it. */
const CANNON_MOBILITY_EMPTY = 1;
const CANNON_MOBILITY_CAP = 12;
const CANNON_CAPTURE = 3;
const CANNON_FILE_SEMI_OPEN = 4;
const CANNON_FILE_OPEN = 5;

/** Horse mobility: 3 cp per unblocked empty destination (capped), 2 cp per attacked enemy piece. */
const HORSE_MOBILITY_EMPTY = 3;
const HORSE_MOBILITY_CAP = 8;
const HORSE_CAPTURE = 2;

/** Connected pawns (neighbouring files, ranks within one step). */
const PAWN_CONNECTED = 6;

/** Hidden identity vs. the movement of the square it is hiding on. */
const MISMATCH_STRONG_HIDDEN = 24; // divisor: a stronger true identity stuck on a weaker mover
const MISMATCH_STRONG_CAP = 36;
const MISMATCH_FAST_HIDDEN = 28; // divisor: a weaker true identity riding a stronger mover
const MISMATCH_FAST_CAP = 28;

/** Guard counts 0..4 → bonus. Non-linear: the last guard matters most. */
const GUARD_SCORE: readonly number[] = [-34, -16, 0, 12, 26];
/** A guard actually posted at home (advisor in palace, elephant on own half). */
const GUARD_POST = 4;
/** Own pawns on the king's file or adjacent files, still on our half. */
const KING_SHIELD_PAWN = 5;
const KING_SHIELD_CAP = 3;
/** No own piece on the three squares in front of the king. */
const KING_OPEN_FRONT = -12;

/** Defended-by-own-piece credit. */
const DEFEND_BONUS: Readonly<Record<Kind, number>> = { K: 0, R: 10, C: 8, H: 8, P: 4, A: 3, E: 3 };
/** Attacked by the enemy, but defended: a small skirmish cost. */
const ATTACKED_PENALTY: Readonly<Record<Kind, number>> = { K: 0, R: 8, C: 6, H: 6, P: 2, A: 2, E: 2 };
/** Attacked and undefended: loose. Still far less than the piece's value — quiescence collects those. */
const HANGING_PENALTY: Readonly<Record<Kind, number>> = { K: 0, R: 80, C: 50, H: 50, P: 18, A: 22, E: 22 };

const VALUE: Readonly<Record<Kind, number>> = PIECE_VALUE;

/* ------------------------------------------------------------------------------------------------
 * Piece-square tables (red's point of view; black mirrors the rank in `MIRROR`).
 *
 * Every table is written as `rank bonus + file bonus`, where `r = 9 - y` is the red-relative rank:
 * 0 on red's own back rank, 9 on black's back rank. Keeping the tables as two small vectors makes
 * the intent ("rooks like advanced central files; horses hate the rim; pawns love the far ranks")
 * readable, and blending the middlegame and endgame tables needs no hand-written 90-entry arrays.
 * ---------------------------------------------------------------------------------------------- */

type V = readonly number[];

const ROOK_MG: readonly [V, V] = [
  [0, 2, 4, 6, 10, 14, 18, 22, 24, 16], // rank
  [-4, -1, 3, 7, 10, 7, 3, -1, -4], // file
];
const ROOK_EG: readonly [V, V] = [
  [0, 4, 8, 10, 14, 18, 22, 26, 30, 24],
  [-2, 0, 2, 4, 6, 4, 2, 0, -2],
];
const CANNON_MG: readonly [V, V] = [
  [0, 2, 4, 6, 8, 8, 6, 4, 6, 4],
  [0, 2, 5, 8, 10, 8, 5, 2, 0],
];
const CANNON_EG: readonly [V, V] = [
  [0, 2, 4, 6, 6, 4, 2, 2, 4, 2],
  [0, 1, 3, 4, 5, 4, 3, 1, 0],
];
const HORSE_MG: readonly [V, V] = [
  [-4, -2, 2, 6, 10, 12, 10, 6, 2, -4],
  [-10, -3, 4, 8, 11, 8, 4, -3, -10],
];
const HORSE_EG: readonly [V, V] = [
  [-2, 0, 4, 8, 12, 12, 10, 8, 4, -2],
  [-8, -2, 2, 5, 7, 5, 2, -2, -8],
];
// Pawns: nothing before the river, then a rising staircase towards the enemy palace; the file bonus
// only applies once crossed (a central pawn at home is not worth more than a flank pawn).
const PAWN_MG: readonly [V, V] = [
  [0, 0, 0, 0, 0, 20, 32, 46, 50, 28],
  [0, 3, 6, 9, 10, 9, 6, 3, 0],
];
const PAWN_EG: readonly [V, V] = [
  [0, 0, 0, 0, 4, 30, 46, 64, 86, 56],
  [0, 3, 6, 9, 10, 9, 6, 3, 0],
];

function rankFileTable(rank: V, file: V, pawn = false): Int16Array {
  const t = new Int16Array(SQUARES);
  for (let y = 0; y < 10; y++) {
    const r = 9 - y;
    for (let x = 0; x < 9; x++) {
      const bonus = pawn && r < 5 ? 0 : (file[x] as number);
      t[y * 9 + x] = (rank[r] as number) + bonus;
    }
  }
  return t;
}

/** Advisor: wants to be inside its own palace; a roaming advisor in the enemy palace is a small asset. */
function advisorTable(): Int16Array {
  const t = new Int16Array(SQUARES);
  for (let sq = 0; sq < SQUARES; sq++) {
    const x = fileOf(sq);
    const y = rankOf(sq);
    const ownPalace = x >= 3 && x <= 5 && y >= 7;
    const enemyPalace = x >= 3 && x <= 5 && y <= 2;
    t[sq] = ownPalace ? 8 : enemyPalace ? 4 : -4;
  }
  return t;
}

/** Elephant: defensive value at home, a roaming elephant far from the palace is slightly off-post. */
function elephantTable(): Int16Array {
  const t = new Int16Array(SQUARES);
  for (let sq = 0; sq < SQUARES; sq++) t[sq] = rankOf(sq) >= 5 ? 6 : -4;
  return t;
}

/** King: a small preference for staying on the back rank rather than climbing up the palace. */
function kingTable(): Int16Array {
  const t = new Int16Array(SQUARES);
  for (let sq = 0; sq < SQUARES; sq++) {
    const r = 9 - rankOf(sq);
    t[sq] = r === 0 ? 4 : r === 1 ? 0 : -8;
  }
  return t;
}

function blend(mg: Int16Array, eg: Int16Array): Int16Array {
  const out = new Int16Array(PHASES * SQUARES);
  for (let p = 0; p < PHASES; p++) {
    const w = p / (PHASES - 1);
    for (let sq = 0; sq < SQUARES; sq++) {
      out[p * SQUARES + sq] = Math.round((eg[sq] as number) * (1 - w) + (mg[sq] as number) * w);
    }
  }
  return out;
}

const PST: Readonly<Record<Kind, Int16Array>> = {
  R: blend(rankFileTable(ROOK_MG[0], ROOK_MG[1]), rankFileTable(ROOK_EG[0], ROOK_EG[1])),
  C: blend(rankFileTable(CANNON_MG[0], CANNON_MG[1]), rankFileTable(CANNON_EG[0], CANNON_EG[1])),
  H: blend(rankFileTable(HORSE_MG[0], HORSE_MG[1]), rankFileTable(HORSE_EG[0], HORSE_EG[1])),
  P: blend(rankFileTable(PAWN_MG[0], PAWN_MG[1], true), rankFileTable(PAWN_EG[0], PAWN_EG[1], true)),
  A: blend(advisorTable(), advisorTable()),
  E: blend(elephantTable(), elephantTable()),
  K: blend(kingTable(), kingTable()),
};

/** `MIRROR[sq]` is the square seen from the other end of the board (rank y → 9 − y). */
const MIRROR = new Uint8Array(SQUARES);
/** `SIDE_OF_SQ[sq]` — 1 on red's half (y ≥ 5), 0 on black's (same definition as `sideOfSquare`). */
const SIDE_OF_SQ = new Uint8Array(SQUARES);
const FILE = new Uint8Array(SQUARES);
const RANK = new Uint8Array(SQUARES);
for (let sq = 0; sq < SQUARES; sq++) {
  const x = fileOf(sq);
  const y = rankOf(sq);
  MIRROR[sq] = squareOf(x, 9 - y);
  SIDE_OF_SQ[sq] = y >= 5 ? 1 : 0;
  FILE[sq] = x;
  RANK[sq] = y;
}

/** `PHASE_INDEX[units]` → slice into a blended PST. */
const PHASE_INDEX = new Uint8Array(FULL_PHASE_UNITS + 1);
for (let u = 0; u <= FULL_PHASE_UNITS; u++) {
  if (u <= ENDGAME_UNITS) PHASE_INDEX[u] = 0;
  else if (u >= FULL_PHASE_UNITS) PHASE_INDEX[u] = PHASES - 1;
  else PHASE_INDEX[u] = Math.round(((u - ENDGAME_UNITS) * (PHASES - 1)) / (FULL_PHASE_UNITS - ENDGAME_UNITS));
}

/** `MISMATCH[true][home]` — signed credit for a hidden piece's identity vs. its square's movement. */
const MISMATCH: Readonly<Record<Kind, Int16Array>> = (() => {
  const kinds: Kind[] = ['K', 'A', 'E', 'H', 'R', 'C', 'P'];
  const out = {} as Record<Kind, Int16Array>;
  for (const truth of kinds) {
    const row = new Int16Array(7);
    for (let h = 0; h < 7; h++) {
      const home = kinds[h] as Kind;
      const gap = VALUE[truth] - VALUE[home];
      if (gap > 0) row[h] = -Math.min(MISMATCH_STRONG_CAP, Math.round(gap / MISMATCH_STRONG_HIDDEN));
      else if (gap < 0) row[h] = Math.min(MISMATCH_FAST_CAP, Math.round(-gap / MISMATCH_FAST_HIDDEN));
    }
    out[truth] = row;
  }
  return out;
})();
const KIND_INDEX: Readonly<Record<Kind, number>> = { K: 0, A: 1, E: 2, H: 3, R: 4, C: 5, P: 6 };

/*
 * Scratch buffers, refilled on every call. `evaluate` is synchronous and never re-entrant, so module
 * scope is safe and keeps the hot path allocation-free.
 */
/** Pawn bitmasks by file: bit y set when the side currently controls a pawn on (file, y). */
const pawnR = new Uint16Array(9);
const pawnB = new Uint16Array(9);
/** "Attacked or defended by side s" maps, built while scanning mobility. */
const markR = new Uint8Array(SQUARES);
const markB = new Uint8Array(SQUARES);
/** The occupied squares, in scan order (at most 32), so passes 2 and 3 skip the 58+ empties. */
const occupied = new Uint8Array(SQUARES);
/** Per-colour guard bookkeeping: alive guards and guards posted at home. */
let guardR = 0;
let guardB = 0;
let postsR = 0;
let postsB = 0;

const ORTHO: readonly (readonly [number, number])[] = [
  [0, -1],
  [0, 1],
  [-1, 0],
  [1, 0],
];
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

/**
 * Scores the whole board in a handful of sweeps over the occupied squares (at most 32, not 90): a
 * structure pass, a material + piece-square + mobility pass that also paints the attack map, a risk
 * pass reading that map, and the two king-safety evaluations.
 */
export function evaluate(board: Board): number {
  const squares = board.squares;
  const mixed = board.mixed;
  pawnR.fill(0);
  pawnB.fill(0);
  markR.fill(0);
  markB.fill(0);
  guardR = 0;
  guardB = 0;
  postsR = 0;
  postsB = 0;

  // --- Pass 1: phase, occupied squares, pawn files and guard structure. -------------------------
  let phaseUnits = 0;
  let count = 0;
  for (let sq = 0; sq < SQUARES; sq++) {
    const piece = squares[sq];
    if (!piece) continue;
    occupied[count++] = sq;
    const truth = piece.kind;
    if (truth === 'K') continue;
    // Phase and guards are properties of the **true** identity. Guards count by identity: a hidden
    // 相 standing on a 馬 square is still an elephant once turned over, and the world knows that.
    phaseUnits += PHASE_UNIT[truth];
    const moveKind = piece.hidden ? piece.homeKind : truth;
    const red = mixed && piece.hidden ? SIDE_OF_SQ[sq] === 1 : piece.color === 'red';
    if (moveKind === 'P') {
      const mask = red ? pawnR : pawnB;
      mask[FILE[sq] as number]! |= 1 << (RANK[sq] as number);
    }
    if (truth === 'A' || truth === 'E') {
      if (red) {
        guardR += 1;
        if (truth === 'A' ? inPalace('red', sq) : sq >= 45) postsR += 1;
      } else {
        guardB += 1;
        if (truth === 'A' ? inPalace('black', sq) : sq < 45) postsB += 1;
      }
    }
  }
  const phaseOffset = (PHASE_INDEX[phaseUnits] as number) * SQUARES;

  // --- Pass 2: material, piece-square, mismatch, mobility and the attack map. ------------------
  let score = 0;
  for (let k = 0; k < count; k++) {
    const sq = occupied[k] as number;
    const piece = squares[sq] as NonNullable<(typeof squares)[number]>;
    const red = mixed && piece.hidden ? SIDE_OF_SQ[sq] === 1 : piece.color === 'red';
    const sign = red ? 1 : -1;
    const trueSign = piece.color === 'red' ? 1 : -1;
    const moveKind = piece.hidden ? piece.homeKind : piece.kind;
    const x = FILE[sq] as number;
    const y = RANK[sq] as number;

    let s = trueSign * VALUE[piece.kind];
    s += sign * (PST[moveKind]![phaseOffset + (red ? sq : MIRROR[sq]!)] as number);
    if (piece.hidden) {
      s += sign * (MISMATCH[piece.kind]![KIND_INDEX[moveKind]] as number);
    }

    const marks = red ? markR : markB;
    const enemyMarks = red ? markB : markR;
    const pMask = red ? pawnR : pawnB;
    const eMask = red ? pawnB : pawnR;

    switch (moveKind) {
      case 'R': {
        let empties = 0;
        let captures = 0;
        for (let d = 0; d < 4; d++) {
          const dir = ORTHO[d] as readonly [number, number];
          let tx = x + dir[0];
          let ty = y + dir[1];
          while (tx >= 0 && tx <= 8 && ty >= 0 && ty <= 9) {
            const to = ty * 9 + tx;
            const target = squares[to];
            if (!target) {
              empties += 1;
              tx += dir[0];
              ty += dir[1];
              continue;
            }
            marks[to] = 1;
            const targetRed = mixed && target.hidden ? SIDE_OF_SQ[to] === 1 : target.color === 'red';
            if (targetRed !== red) captures += 1;
            break;
          }
        }
        s += sign * (Math.min(empties, ROOK_MOBILITY_CAP) * ROOK_MOBILITY_EMPTY + captures * ROOK_CAPTURE);
        if (pMask[x] === 0) {
          s += sign * (eMask[x] === 0 ? ROOK_FILE_OPEN : ROOK_FILE_SEMI_OPEN);
        }
        break;
      }
      case 'C': {
        let empties = 0;
        let captures = 0;
        for (let d = 0; d < 4; d++) {
          const dir = ORTHO[d] as readonly [number, number];
          let tx = x + dir[0];
          let ty = y + dir[1];
          // Squares before the screen are moves; the screen itself is neither attacked nor defended
          // by this cannon (a cannon cannot capture its own screen), so it is simply stepped over.
          while (tx >= 0 && tx <= 8 && ty >= 0 && ty <= 9) {
            if (squares[ty * 9 + tx]) break;
            empties += 1;
            tx += dir[0];
            ty += dir[1];
          }
          if (tx < 0 || tx > 8 || ty < 0 || ty > 9) continue;
          tx += dir[0];
          ty += dir[1];
          while (tx >= 0 && tx <= 8 && ty >= 0 && ty <= 9) {
            const to = ty * 9 + tx;
            const target = squares[to];
            if (target) {
              marks[to] = 1;
              const targetRed = mixed && target.hidden ? SIDE_OF_SQ[to] === 1 : target.color === 'red';
              if (targetRed !== red) captures += 1;
              break;
            }
            tx += dir[0];
            ty += dir[1];
          }
        }
        s += sign * (Math.min(empties, CANNON_MOBILITY_CAP) * CANNON_MOBILITY_EMPTY + captures * CANNON_CAPTURE);
        if (pMask[x] === 0) {
          s += sign * (eMask[x] === 0 ? CANNON_FILE_OPEN : CANNON_FILE_SEMI_OPEN);
        }
        break;
      }
      case 'H': {
        let empties = 0;
        let captures = 0;
        for (let h = 0; h < 8; h++) {
          const off = HORSE[h] as readonly [number, number];
          const tx = x + off[0];
          const ty = y + off[1];
          if (tx < 0 || tx > 8 || ty < 0 || ty > 9) continue;
          const legX = Math.abs(off[0]) === 2 ? x + off[0] / 2 : x;
          const legY = Math.abs(off[1]) === 2 ? y + off[1] / 2 : y;
          if (squares[legY * 9 + legX]) continue;
          const to = ty * 9 + tx;
          const target = squares[to];
          if (!target) {
            empties += 1;
            continue;
          }
          marks[to] = 1;
          const targetRed = mixed && target.hidden ? SIDE_OF_SQ[to] === 1 : target.color === 'red';
          if (targetRed !== red) captures += 1;
        }
        s += sign * (Math.min(empties, HORSE_MOBILITY_CAP) * HORSE_MOBILITY_EMPTY + captures * HORSE_CAPTURE);
        break;
      }
      case 'P': {
        const forward = red ? -1 : 1;
        const fy = y + forward;
        if (fy >= 0 && fy <= 9) {
          if (squares[fy * 9 + x]) marks[fy * 9 + x] = 1;
        }
        if (red ? y <= 4 : y >= 5) {
          for (let dx = -1; dx <= 1; dx += 2) {
            const tx = x + dx;
            if (tx < 0 || tx > 8) continue;
            const to = y * 9 + tx;
            if (squares[to]) marks[to] = 1;
          }
        }
        // Connected pawn: a friendly pawn on an adjacent file within one rank.
        for (let dx = -1; dx <= 1; dx += 2) {
          const tx = x + dx;
          if (tx < 0 || tx > 8) continue;
          if ((pMask[tx] as number) & (7 << Math.max(0, y - 1))) {
            s += sign * PAWN_CONNECTED;
            break;
          }
        }
        break;
      }
      case 'A': {
        // Revealed advisors roam (rule R8); a hidden one is bound to its own palace (rule R9).
        const roaming = !piece.hidden;
        for (let d = 0; d < 4; d++) {
          const dir = DIAGONAL[d] as readonly [number, number];
          const tx = x + dir[0];
          const ty = y + dir[1];
          if (tx < 0 || tx > 8 || ty < 0 || ty > 9) continue;
          const to = ty * 9 + tx;
          if (!roaming && !inPalace(red ? 'red' : 'black', to)) continue;
          if (squares[to]) marks[to] = 1;
        }
        break;
      }
      case 'E': {
        const roaming = !piece.hidden;
        for (let d = 0; d < 4; d++) {
          const dir = DIAGONAL[d] as readonly [number, number];
          const tx = x + dir[0] * 2;
          const ty = y + dir[1] * 2;
          if (tx < 0 || tx > 8 || ty < 0 || ty > 9) continue;
          const to = ty * 9 + tx;
          if (!roaming && (red ? to < 45 : to >= 45)) continue;
          if (squares[(y + dir[1]) * 9 + (x + dir[0])]) continue;
          if (squares[to]) marks[to] = 1;
        }
        break;
      }
      case 'K': {
        for (let d = 0; d < 4; d++) {
          const dir = ORTHO[d] as readonly [number, number];
          const tx = x + dir[0];
          const ty = y + dir[1];
          if (tx < 0 || tx > 8 || ty < 0 || ty > 9) continue;
          const to = ty * 9 + tx;
          if (!inPalace(red ? 'red' : 'black', to)) continue;
          if (squares[to]) marks[to] = 1;
        }
        // 白脸将: the enemy king is attacked through a clear file, so mark that square too (a piece
        // on the open file between the kings is pinned and should not be treated as a free defender).
        const fy = red ? -1 : 1;
        for (let ty = y + fy; ty >= 0 && ty <= 9; ty += fy) {
          const at = ty * 9 + x;
          const target = squares[at];
          if (!target) continue;
          if (target.kind === 'K' && target.color !== piece.color) enemyMarks[at] = 1;
          break;
        }
        break;
      }
    }

    score += s;
  }

  // --- Pass 3: protection / skirmish / loose-piece risk from the attack map. --------------------
  for (let k = 0; k < count; k++) {
    const sq = occupied[k] as number;
    const piece = squares[sq] as NonNullable<(typeof squares)[number]>;
    const moveKind = piece.hidden ? piece.homeKind : piece.kind;
    if (moveKind === 'K') continue;
    const red = mixed && piece.hidden ? SIDE_OF_SQ[sq] === 1 : piece.color === 'red';
    const defended = (red ? markR[sq] : markB[sq]) === 1;
    const attacked = (red ? markB[sq] : markR[sq]) === 1;
    const sign = red ? 1 : -1;
    if (defended) score += sign * DEFEND_BONUS[moveKind];
    if (attacked) {
      score -= sign * (defended ? ATTACKED_PENALTY[moveKind] : HANGING_PENALTY[moveKind]);
    }
  }

  // --- Pass 4: king safety, both sides. --------------------------------------------------------
  score += kingSafety(board, 'red', 0, mixed);
  score -= kingSafety(board, 'black', 1, mixed);

  // --- Tempo. ----------------------------------------------------------------------------------
  score += board.side === 'red' ? TEMPO : -TEMPO;

  return score;
}

/**
 * King safety for one side: guard count (non-linear), guards posted at home, own pawns still
 * shielding the king's file, and whether an own piece covers the three squares in front of the king.
 */
function kingSafety(board: Board, color: Color, side: number, mixed: boolean): number {
  const squares = board.squares;
  const kingSq = board.kingSq[color];
  if (kingSq < 0) return 0;
  const guards = Math.min(side === 0 ? guardR : guardB, 4);
  let safety = (GUARD_SCORE[guards] as number) + (side === 0 ? postsR : postsB) * GUARD_POST;

  const x = FILE[kingSq] as number;
  const y = RANK[kingSq] as number;
  const ownPawn = side === 0 ? pawnR : pawnB;
  const ownHalfMask = side === 0 ? 0b1111100000 : 0b0000011111; // red own half y ≥ 5, black y ≤ 4

  // Pawn shield: own pawns that have not crossed, on the king's file or an adjacent one.
  let shield = 0;
  for (let dx = -1; dx <= 1; dx++) {
    const px = x + dx;
    if (px < 0 || px > 8) continue;
    if ((ownPawn[px] as number) & ownHalfMask) shield += 1;
  }
  safety += Math.min(shield, KING_SHIELD_CAP) * KING_SHIELD_PAWN;

  // Is there an own piece on the three squares straight in front of the king?
  const fy = color === 'red' ? -1 : 1;
  let covered = false;
  for (let i = 1; i <= 3; i++) {
    const ty = y + fy * i;
    if (ty < 0 || ty > 9) break;
    const at = ty * 9 + x;
    const piece = squares[at];
    if (!piece) continue;
    const ownerRed = mixed && piece.hidden ? SIDE_OF_SQ[at] === 1 : piece.color === 'red';
    if (ownerRed === (color === 'red')) {
      covered = true;
      break;
    }
  }
  if (!covered) safety += KING_OPEN_FRONT;
  return safety;
}

/** Convenience for callers that think in "score for the side to move" terms (negamax does). */
export function evaluateFor(board: Board, color: Color): number {
  const red = evaluate(board);
  return color === 'red' ? red : -red;
}
