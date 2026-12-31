/**
 * PikaJieQi bridge tests: the FEN must be exactly what the engine expects, and it must be built from
 * the mover's knowledge (never hidden truth).
 */
import { describe, expect, it } from 'vitest';

import { pikaFen, squareToUci, uciMoveToMove, uciToSquare } from '../src/ai/pika/fen';
import { JieqiGame } from '../src/core/rules';

const START_FEN =
  'xxxxkxxxx/9/1x5x1/x1x1x1x1x/9/9/X1X1X1X1X/1X5X1/9/XXXXKXXXX w R2A2C2P5N2B2r2a2c2p5n2b2 0 1';

describe('pikaFen', () => {
  it('matches PikaJieQi StartFEN for a fresh standard game (red to move)', () => {
    const game = JieqiGame.create({ seed: 1 });
    expect(pikaFen(game)).toBe(START_FEN);
    expect(pikaFen(game, 'black')).toBe(START_FEN);
  });

  it('reveals the moved piece and drops its identity from the public pool', () => {
    const game = JieqiGame.create({ seed: 1 });
    const move = game.selectableMoves('red')[0]!;
    const piece = game.board.at(move.from)!;
    expect(piece.hidden).toBe(true);
    const poolBefore = pikaFen(game, 'black').split(' ')[2]!;
    const event = game.apply(move);
    const [placement, , poolAfter] = pikaFen(game, 'black').split(' ');
    const row = placement!.split('/')[Math.floor(move.to / 9)]!;
    // Expand digits to find the character standing on the destination square.
    let x = 0;
    let atDestination = '';
    for (const ch of row) {
      if (/\d/.test(ch)) { x += Number(ch); continue; }
      if (x === move.to % 9) { atDestination = ch; break; }
      x++;
    }
    const pikaChar = ({ K: 'K', A: 'A', E: 'B', H: 'N', R: 'R', C: 'C', P: 'P' } as const)[event.revealedKind!];
    expect(atDestination).toBe(pikaChar);
    expect(poolAfter).not.toBe(poolBefore);
    const count = (pool: string, ch: string) => {
      const match = new RegExp(`${ch}(\\d+)`).exec(pool);
      return match ? Number(match[1]) : 0;
    };
    expect(count(poolAfter!, pikaChar)).toBe(count(poolBefore, pikaChar) - 1);
  });

  it('uses the observer pool for a dark capture: the capturer learns, the owner does not', () => {
    // Play a few plies until a hidden piece is captured; then compare both observers' FEN pools.
    let found = false;
    for (let seed = 1; seed <= 40 && !found; seed++) {
      const game = JieqiGame.create({ seed });
      for (let ply = 0; ply < 40 && !game.result; ply++) {
        const moves = game.selectableMoves();
        if (!moves.length) break;
        const capture = moves.find((m) => {
          const target = game.board.at(m.to);
          return target?.hidden;
        });
        if (capture) {
          const mover = game.sideToMove;
          const owner = mover === 'red' ? 'black' : 'red';
          game.apply(capture);
          const capturerPool = pikaFen(game, mover).split(' ')[2]!;
          const ownerPool = pikaFen(game, owner).split(' ')[2]!;
          expect(capturerPool).not.toBe(ownerPool);
          found = true;
          break;
        }
        // Prefer captures to reach one quickly, otherwise random.
        game.apply(moves[(ply * 7 + seed) % moves.length]!);
      }
    }
    expect(found).toBe(true);
  });

  it('rejects non-standard modes', () => {
    const game = JieqiGame.create({ seed: 2, mode: 'mixed' });
    expect(() => pikaFen(game)).toThrow(/standard/);
  });
});

describe('UCI coordinate conversion', () => {
  it('round-trips every square and flips ranks relative to JieQi', () => {
    for (let sq = 0; sq < 90; sq++) {
      expect(uciToSquare(squareToUci(sq))).toBe(sq);
    }
    expect(squareToUci(81)).toBe('a0'); // red's bottom-left corner
    expect(squareToUci(0)).toBe('a9'); // black's top-left corner
    expect(squareToUci(4)).toBe('e9'); // black king
    expect(squareToUci(85)).toBe('e0'); // red king
  });

  it('parses bestmove with optional reveal/capture suffixes', () => {
    expect(uciMoveToMove('h0g2')).toEqual({ from: 88, to: 69 });
    expect(uciMoveToMove('h0g2N')).toEqual(uciMoveToMove('h0g2'));
    expect(uciMoveToMove('(none)')).toBeNull();
    expect(uciMoveToMove('zz00')).toBeNull();
  });
});
