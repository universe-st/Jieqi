import { describe, expect, it } from 'vitest';
import { createRng } from '../src/core/rng';
import { JieqiGame, type GameResult } from '../src/core/rules';
import { other, sideOfSquare, type Color, type GameMode, type Move } from '../src/core/types';
import { dealCommit, deriveDealSeed, randomNonceHex } from '../src/net/commit';
import type { FinalPayload } from '../src/net/protocol';
import { maskedDealFromBoard, redactEventFor } from '../src/net/redact';
import {
  applyAuthoritative,
  createShadowGame,
  verifyFinal,
  visiblePliesFor,
} from '../src/net/shadow';

const MODES: readonly GameMode[] = ['standard', 'mixed', 'fog'];

function randomMove(game: JieqiGame, rng: ReturnType<typeof createRng>): Move | null {
  const moves = game.selectableMoves();
  if (moves.length === 0) return null;
  return moves[rng.int(moves.length)] ?? null;
}

describe('masked deal and shadow engine', () => {
  it('never sends a hidden identity in the masked deal', () => {
    for (const mode of MODES) {
      const full = JieqiGame.create({ seed: 4242, mode });
      const deal = maskedDealFromBoard(full.board, mode);
      for (const piece of deal.pieces) {
        const real = full.board.at(piece.sq)!;
        expect(piece.id).toBe(real.id);
        expect(piece.hidden).toBe(real.hidden);
        if (piece.hidden) {
          expect(piece.kind).toBeUndefined();
          if (mode === 'mixed') expect(piece.color).toBe(sideOfSquare(piece.sq));
        } else {
          expect(piece.kind).toBe(real.kind);
          expect(piece.color).toBe(real.color);
        }
      }
    }
  });

  for (const mode of MODES) {
    for (const guestColor of ['red', 'black'] as readonly Color[]) {
      it(`shadow follows the authority in ${mode}, guest=${guestColor}`, () => {
        const hostNonce = randomNonceHex();
        const guestNonce = randomNonceHex();
        const commit = dealCommit(hostNonce);
        const seed = deriveDealSeed(hostNonce, guestNonce);
        const full = JieqiGame.create({ seed, mode });
        const guest = other(guestColor);
        const masked = maskedDealFromBoard(full.board, mode);
        const shadow = createShadowGame(masked, mode, 80);
        const rng = createRng(seed ^ 0x5eed);
        const movesPlayed: Move[] = [];

        let guard = 0;
        while (!full.result && guard++ < 2000) {
          const side = full.sideToMove;
          const move = randomMove(full, rng);
          expect(move, 'authority has a move while the game is live').not.toBeNull();
          const raw = full.apply(move as Move);
          movesPlayed.push({ from: raw.move.from, to: raw.move.to });

          const wire = redactEventFor(raw, guest, mode);
          // R7: a face-down capture's identity reaches the capturer only.
          if (raw.captured?.hidden) {
            if (raw.color === guest) {
              expect(wire.captured?.kind).toBe(raw.captured.kind);
              expect(wire.captured?.color).toBe(raw.captured.color);
            } else {
              expect(wire.captured?.kind).toBe('P');
              if (mode === 'mixed') expect(wire.captured?.color).toBe(raw.color);
            }
          }
          if (raw.wasHidden) {
            expect(wire.revealedKind).toBe(raw.revealedKind);
            expect(wire.revealedColor).toBe(raw.revealedColor);
          }

          const derived = applyAuthoritative(shadow, wire, guest);
          expect(derived.color).toBe(raw.color);
          expect(derived.move).toEqual(raw.move);
          expect(shadow.ply).toBe(full.ply);
          expect(shadow.sideToMove).toBe(full.sideToMove);
          // Legality and repetition do not depend on hidden identities, so the shadow must agree.
          expect(shadow.legalMoves().length).toBe(full.legalMoves().length);
          expect(shadow.selectableMoves().length).toBe(full.selectableMoves().length);
          expect(shadow.result?.winner ?? null).toBe((full.result as GameResult | null)?.winner ?? null);
          expect(shadow.result?.kind ?? null).toBe((full.result as GameResult | null)?.kind ?? null);
          expect(derived.selfCheck).toBe(raw.selfCheck);
          expect(derived.gaveCheck).toBe(raw.gaveCheck);
          expect(derived.duel?.won ?? null).toBe(raw.duel?.won ?? null);
          expect(derived.captured?.pieceId ?? null).toBe(raw.captured?.pieceId ?? null);
          expect(derived.captured?.hidden ?? null).toBe(raw.captured?.hidden ?? null);
          if (raw.captured && (!raw.captured.hidden || raw.color === guest)) {
            expect(derived.captured?.kind).toBe(raw.captured.kind);
            expect(derived.captured?.color).toBe(raw.captured.color);
          }
          void side;
        }
        expect(full.result, 'random playout should end').not.toBeNull();
        expect(shadow.result).not.toBeNull();

        const payload: FinalPayload = {
          result: full.result!,
          hostNonce,
          finalKey: full.board.keyPair,
        };
        const verified = verifyFinal({
          mode,
          idlePlies: 80,
          commit,
          hostNonce,
          guestNonce,
          moveList: movesPlayed,
          payload,
        });
        expect(verified.ok, verified.reason).toBe(true);
        expect(verified.game?.board.keyPair).toEqual(full.board.keyPair);
        expect(verified.game?.result?.winner ?? null).toBe(full.result?.winner ?? null);
        expect(verified.initial).toBeDefined();
        // The rebuilt full game's moves match the authority's move list.
        expect(verified.game?.moveEvents.map((e) => e.move)).toEqual(movesPlayed);
        expect(verified.initial).toBeDefined();
      });
    }
  }

  it('verifyFinal rejects a changed nonce, changed moves or changed final key', () => {
    const hostNonce = randomNonceHex();
    const guestNonce = randomNonceHex();
    const commit = dealCommit(hostNonce);
    const full = JieqiGame.create({ seed: deriveDealSeed(hostNonce, guestNonce), mode: 'standard' });
    const rng = createRng(1);
    const moves: Move[] = [];
    let guard = 0;
    while (!full.result && guard++ < 2000) {
      const move = randomMove(full, rng);
      if (!move) break;
      full.apply(move);
      moves.push(move);
    }
    expect(full.result).not.toBeNull();
    const payload: FinalPayload = { result: full.result!, hostNonce, finalKey: full.board.keyPair };
    const base = { mode: 'standard' as const, idlePlies: 80, commit, hostNonce, guestNonce, moveList: moves, payload };
    expect(verifyFinal(base).ok).toBe(true);
    expect(verifyFinal({ ...base, hostNonce: randomNonceHex() }).ok).toBe(false);
    expect(verifyFinal({ ...base, guestNonce: randomNonceHex() }).ok).toBe(false);
    expect(verifyFinal({ ...base, moveList: moves.slice(0, -1) }).ok).toBe(false);
    expect(
      verifyFinal({
        ...base,
        payload: { ...payload, finalKey: { h1: payload.finalKey.h1 ^ 1, h2: payload.finalKey.h2 } },
      }).ok,
    ).toBe(false);
    expect(
      verifyFinal({
        ...base,
        payload: {
          ...payload,
          result: { winner: other(payload.result.winner ?? 'red'), kind: payload.result.kind, text: 'x' },
        },
      }).ok,
    ).toBe(false);
  });

  it('rejects a tampered event that the shadow cannot reconcile', () => {
    const full = JieqiGame.create({ seed: 5, mode: 'standard' });
    const masked = maskedDealFromBoard(full.board, 'fog');
    const shadow = createShadowGame(masked, 'fog', 80);
    const move = full.selectableMoves()[0]!;
    const raw = full.apply(move);
    const wire = redactEventFor(raw, 'black', 'fog');
    const broken = { ...wire, gaveCheck: !wire.gaveCheck };
    expect(() => applyAuthoritative(shadow, broken, 'black')).toThrow();
  });

  it('visiblePliesFor passes all plies in non-fog and mirrors post-move vision in fog', () => {
    const full = JieqiGame.create({ seed: 33, mode: 'fog' });
    const initial = full.board.clone();
    const events = [];
    const rng = createRng(33);
    for (let i = 0; i < 8 && !full.result; i++) {
      const move = randomMove(full, rng);
      if (!move) break;
      events.push(full.apply(move));
    }
    const flags = visiblePliesFor(initial, events, 'red', 'fog');
    expect(flags).toHaveLength(events.length);
    expect(visiblePliesFor(initial, events, 'red', 'standard').every(Boolean)).toBe(true);
  });
});
