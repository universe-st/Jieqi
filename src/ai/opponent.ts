/**
 * Picks the opponent's move, preferring the strong PikaJieQi WASM engine in 标准 mode and falling
 * back to the in-house PIMC engine whenever the WASM cannot run (older WebView, missing files, init
 * timeout). 混斗 and 迷雾 stay on PIMC because PikaJieQi does not model those rules.
 *
 * Everything the fallback needs is self-contained in `engine.ts`; this module only adds the routing
 * and adapts PikaJieQi's `bestmove` into the {@link AiDecision} shape the scene already consumes.
 */

import { toChineseNotation } from '../core/notation';
import type { JieqiGame } from '../core/rules';
import { sameMove } from '../core/types';
import { chooseMoveAsync, type AiDecision, type AiOptions } from './engine';
import { PikaClient, PIKA_LIMITS } from './pika/client';

let sharedClient: PikaClient | null = null;
let pikaBroken = false;

function client(): PikaClient {
  if (!sharedClient) sharedClient = new PikaClient();
  return sharedClient;
}

/** True when the browser has Workers and the PikaJieQi path has not failed in this session. */
export function pikaEnabled(): boolean {
  return !pikaBroken && typeof Worker !== 'undefined';
}

/** Pre-loads the engine (optional; a no-op when Workers are unavailable). */
export function warmPika(): void {
  if (!pikaEnabled()) return;
  void client()
    .ensureReady()
    .catch((error) => {
      pikaBroken = true;
      sharedClient?.dispose();
      console.warn('[ai] PikaJieQi failed to initialise, using PIMC:', error);
    });
}

export function disposePika(): void {
  sharedClient?.dispose();
  sharedClient = null;
  pikaBroken = false;
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * The one entry point the game scene should call for an AI move. Standard mode goes to PikaJieQi;
 * anything that fails (init, search, or an engine move rejected by our repetition guard) silently
 * falls back to the PIMC search on the same position.
 */
export async function chooseMoveGame(
  game: JieqiGame,
  options: AiOptions = {},
  onProgress?: (worldsDone: number, totalWorlds: number) => void,
): Promise<AiDecision | null> {
  if (game.mode === 'standard' && pikaEnabled()) {
    const color = game.sideToMove;
    const difficulty = options.difficulty ?? 'normal';
    const started = now();
    try {
      const result = await client().chooseMove(game, PIKA_LIMITS[difficulty]);
      const selectable = game.selectableMoves(color);
      if (selectable.some((move) => sameMove(move, result.move))) {
        const notation = toChineseNotation(game.board, result.move);
        onProgress?.(1, 1);
        return {
          move: result.move,
          notation,
          score: result.score,
          nodes: 0,
          worlds: 0,
          depth: result.depth,
          elapsedMs: Math.round(now() - started),
          candidates: [{ move: result.move, notation, score: result.score, noisy: result.score }],
          reason: 'best',
        };
      }
    } catch (error) {
      pikaBroken = true;
      sharedClient?.dispose();
      sharedClient = null;
      console.warn('[ai] PikaJieQi unavailable, falling back to PIMC:', error);
    }
  }
  return chooseMoveAsync(game, options, onProgress);
}

/** Test hook: forget a previous failure and the shared worker. */
export function resetPikaState(): void {
  disposePika();
}
