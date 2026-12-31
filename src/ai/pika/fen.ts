/**
 * Bridge between JieQi's state and PikaJieQi's UCI dialect.
 *
 * PikaJieQi is Pikafish's `jieqi_old` branch: a UCI chess engine whose FEN carries face-down pieces as
 * `X`/`x` (their movement follows the start square they stand on) and whose third FEN field lists the
 * multiset of identities that are still unaccounted for. That third field is exactly one observer's
 * knowledge pool — see `core/info.ts` — so the FEN is always built from the side that will move, never
 * from hidden truth.
 *
 * Only 标准 (standard) mode is expressible this way: PikaJieQi knows nothing about 混斗's shared pool
 * or 迷雾's vision rules, which stay on the PIMC engine.
 */

import type { Board } from '../../core/board';
import type { JieqiGame } from '../../core/rules';
import type { Color, Kind, Move } from '../../core/types';

const FILES = 'abcdefghi';

/** JieQi letter → PikaJieQi letter (棋子字母与象棋惯例一致: 相/象 = B, 马 = N). */
const PIECE_CHAR: Readonly<Record<Kind, string>> = {
  K: 'K',
  A: 'A',
  E: 'B',
  H: 'N',
  R: 'R',
  C: 'C',
  P: 'P',
};

/** Order the pool the same way Pikafish's own StartFEN does: R A C P N B. */
const POOL_ORDER: readonly Kind[] = ['R', 'A', 'C', 'P', 'H', 'E'];

/** Flat JieQi square (y = 0 is black's back rank) → UCI coordinate (`a0` is red's left corner). */
export function squareToUci(sq: number): string {
  return FILES[sq % 9] + String(9 - Math.floor(sq / 9));
}

/** UCI coordinate → flat JieQi square. */
export function uciToSquare(name: string): number {
  const file = FILES.indexOf(name.charAt(0));
  const rank = Number(name[1]);
  if (file < 0 || !Number.isInteger(rank) || rank < 0 || rank > 9) return -1;
  return (9 - rank) * 9 + file;
}

/** UCI move (`e3e4`, optionally followed by reveal/capture letters) → our Move, or null. */
export function uciMoveToMove(text: string): Move | null {
  const token = text.trim().split(/\s+/)[0];
  if (!token || token.length < 4) return null;
  const from = uciToSquare(token.slice(0, 2));
  const to = uciToSquare(token.slice(2, 4));
  if (from < 0 || to < 0) return null;
  return { from, to };
}

/**
 * Build the FEN PikaJieQi should see for `observer` (normally the side to move).
 *
 * Placement: revealed pieces by their true kind; face-down pieces as `X` (red) / `x` (black), which
 * is legal because in 标准 mode a face-down piece's half is public and never changes.
 * Pool: the observer's remaining unknown identities for each side (revealed pieces removed; identities
 * the observer learned by capturing a face-down piece removed from the opponent's pool). Keeping
 * unknown captured pieces in the pool is deliberate — it mirrors how a human remembers "there is
 * still one black rook unaccounted for somewhere".
 */
export function pikaFen(game: JieqiGame, observer: Color = game.sideToMove): string {
  if (game.mode !== 'standard') {
    throw new Error(`pikaFen: PikaJieQi only supports standard mode, got ${game.mode}`);
  }
  const board: Board = game.board;
  const rows: string[] = [];
  for (let y = 0; y < 10; y++) {
    let row = '';
    let empty = 0;
    for (let x = 0; x < 9; x++) {
      const piece = board.at(y * 9 + x);
      if (!piece) {
        empty++;
        continue;
      }
      if (empty > 0) {
        row += String(empty);
        empty = 0;
      }
      if (piece.hidden) {
        row += piece.color === 'red' ? 'X' : 'x';
      } else {
        const char = PIECE_CHAR[piece.kind];
        row += piece.color === 'red' ? char : char.toLowerCase();
      }
    }
    if (empty > 0) row += String(empty);
    rows.push(row);
  }

  const pools = game.poolsFor(observer);
  let pool = '';
  for (const color of ['red', 'black'] as const) {
    const counts = new Map<Kind, number>();
    for (const kind of pools[color]) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    for (const kind of POOL_ORDER) {
      const count = counts.get(kind) ?? 0;
      if (count === 0) continue;
      const char = PIECE_CHAR[kind];
      pool += (color === 'red' ? char : char.toLowerCase()) + String(count);
    }
  }
  if (pool === '') pool = '-';

  const side = game.sideToMove === 'red' ? 'w' : 'b';
  return `${rows.join('/')} ${side} ${pool} 0 1`;
}
