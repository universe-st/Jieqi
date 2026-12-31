/**
 * Browser-side bridge to the PikaJieQi WASM worker (public/pikajieqi/).
 *
 * The engine runs off the main thread in a dedicated classic Worker; messages follow the tiny
 * protocol implemented by `public/pikajieqi/worker.js`:
 *
 *   main → worker   { type: 'init', jsUrl, wasmUrl }
 *   worker → main   { type: 'ready' } | { type: 'error', error }
 *   main → worker   { type: 'command', command }          (any UCI command)
 *   worker → main   { type: 'line', line } | { type: 'stderr', line }
 *
 * Every search sends a complete `position fen …` first, so the engine never has to replay a move list
 * to learn what was revealed or captured — the FEN (built from the mover's knowledge pool) already
 * carries that.
 */

import type { JieqiGame } from '../../core/rules';
import type { Move } from '../../core/types';
import { MATE } from '../search';
import type { Difficulty } from '../engine';
import { pikaFen, uciMoveToMove } from './fen';

export interface PikaLimits {
  /** Milliseconds to think (`go movetime`). */
  movetimeMs?: number;
  /** Search depth (`go depth`); takes precedence over movetimeMs when both are set. */
  depth?: number;
}

/**
 * Difficulty presets for the PikaJieQi opponent.
 *
 * Measured on the native x86-64 build, even a 100 ms search beats the previous PIMC hard level 2–0
 * (both colours). The tiers scale that up: easy is a shallow fixed depth so a beginner can see its
 * mistakes; normal and hard get progressively more think time, capped for phone responsiveness.
 */
export const PIKA_LIMITS: Readonly<Record<Difficulty, PikaLimits>> = {
  easy: { depth: 2 },
  normal: { movetimeMs: 400 },
  hard: { movetimeMs: 1200 },
};

export interface PikaSearchResult {
  move: Move;
  /** Centipawns from the mover's point of view (or ±MATE when the last info line was a mate score). */
  score: number;
  depth: number;
  /** Raw `bestmove …` line, for diagnostics. */
  bestmove: string;
  lines: string[];
}

interface WorkerMessage {
  type?: string;
  line?: string;
  error?: string;
}

const INIT_TIMEOUT_MS = 20_000;
const SEARCH_TIMEOUT_SLACK_MS = 15_000;

export class PikaClient {
  private worker: Worker | null = null;
  private readyPromise: Promise<void> | null = null;
  private initResolve: (() => void) | null = null;
  private initReject: ((err: Error) => void) | null = null;
  private initTimer: ReturnType<typeof setTimeout> | null = null;
  private lines: string[] = [];
  private searchResolve: ((lines: string[]) => void) | null = null;
  private searchReject: ((err: Error) => void) | null = null;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;

  /** True while a search is in flight (only one search may run at a time). */
  get busy(): boolean {
    return this.searchResolve !== null;
  }

  /** Loads the WASM module once; rejects on init error/timeout. Safe to call repeatedly. */
  ensureReady(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.initResolve = resolve;
      this.initReject = reject;
      try {
        const base = typeof document !== 'undefined' ? document.baseURI : location.href;
        const workerUrl = new URL('pikajieqi/worker.js', base).href;
        const jsUrl = new URL('pikajieqi/pikajieqi.js', base).href;
        const wasmUrl = new URL('pikajieqi/pikajieqi.wasm', base).href;
        const worker = new Worker(workerUrl);
        this.worker = worker;
        worker.onmessage = (event: MessageEvent<WorkerMessage>) => this.onMessage(event.data);
        worker.onerror = (event: ErrorEvent) => {
          this.fail(new Error(event.message || 'PikaJieQi worker failed to load'));
        };
        this.initTimer = setTimeout(() => this.fail(new Error('PikaJieQi init timed out')), INIT_TIMEOUT_MS);
        worker.postMessage({ type: 'init', jsUrl, wasmUrl });
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    // A failed init should be retryable on the next call rather than pinning the rejection forever.
    this.readyPromise.catch(() => {
      this.dispose();
    });
    return this.readyPromise;
  }

  private onMessage(message: WorkerMessage): void {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'ready') {
      if (this.initTimer) clearTimeout(this.initTimer);
      this.initTimer = null;
      const resolve = this.initResolve;
      this.initResolve = null;
      this.initReject = null;
      resolve?.();
      return;
    }
    if (message.type === 'error') {
      const error = new Error(message.error ?? 'PikaJieQi worker error');
      if (this.initResolve) {
        this.fail(error);
      } else if (this.searchReject) {
        const reject = this.searchReject;
        this.clearSearch();
        reject(error);
      }
      return;
    }
    if (message.type === 'line' && typeof message.line === 'string') {
      const line = message.line;
      this.lines.push(line);
      if (line.startsWith('bestmove')) {
        const resolve = this.searchResolve;
        const lines = this.lines;
        this.clearSearch();
        resolve?.(lines);
      }
    }
  }

  private fail(error: Error): void {
    if (this.initTimer) clearTimeout(this.initTimer);
    this.initTimer = null;
    const rejectInit = this.initReject;
    this.initResolve = null;
    this.initReject = null;
    rejectInit?.(error);
    const rejectSearch = this.searchReject;
    this.clearSearch();
    rejectSearch?.(error);
  }

  private clearSearch(): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = null;
    this.searchResolve = null;
    this.searchReject = null;
    this.lines = [];
  }

  /** Runs one `position fen` + `go` search and resolves with the parsed best move. */
  async search(fen: string, limits: PikaLimits): Promise<PikaSearchResult> {
    await this.ensureReady();
    if (!this.worker) throw new Error('PikaJieQi worker is not available');
    if (this.searchResolve) throw new Error('PikaJieQi is already searching');
    const go = limits.depth !== undefined ? `go depth ${Math.max(1, Math.round(limits.depth))}` : `go movetime ${Math.max(10, Math.round(limits.movetimeMs ?? 400))}`;
    const lines = await new Promise<string[]>((resolve, reject) => {
      this.lines = [];
      this.searchResolve = resolve;
      this.searchReject = reject;
      const budget = (limits.movetimeMs ?? 400) + SEARCH_TIMEOUT_SLACK_MS;
      this.searchTimer = setTimeout(() => {
        const rejectSearch = this.searchReject;
        this.clearSearch();
        rejectSearch?.(new Error('PikaJieQi search timed out'));
      }, budget);
      this.worker?.postMessage({ type: 'command', command: `position fen ${fen}` });
      this.worker?.postMessage({ type: 'command', command: go });
    });

    const bestmove = [...lines].reverse().find((line) => line.startsWith('bestmove')) ?? '';
    const token = bestmove.split(/\s+/)[1] ?? '';
    const move = token && token !== '(none)' && token !== '0000' ? uciMoveToMove(token) : null;
    if (!move) throw new Error(`PikaJieQi returned no move (${bestmove || 'empty bestmove'})`);

    let score = 0;
    let depth = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      if (!line.startsWith('info ')) continue;
      if (depth === 0) {
        const d = /\bdepth (\d+)\b/.exec(line);
        if (d) depth = Number(d[1]);
      }
      const cp = /\bscore cp (-?\d+)\b/.exec(line);
      const mate = /\bscore mate (-?\d+)\b/.exec(line);
      if (cp) {
        score = Number(cp[1]);
        break;
      }
      if (mate) {
        const ply = Number(mate[1]);
        score = ply > 0 ? MATE - ply * 2 : -MATE - ply * 2;
        break;
      }
    }
    return { move, score, depth, bestmove, lines };
  }

  /** Convenience: build the FEN from `game` for the side to move and search. */
  async chooseMove(game: JieqiGame, limits: PikaLimits): Promise<PikaSearchResult> {
    return this.search(pikaFen(game, game.sideToMove), limits);
  }

  /** Tears the worker down (a later ensureReady() creates a fresh one). */
  dispose(): void {
    if (this.initTimer) clearTimeout(this.initTimer);
    this.initTimer = null;
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = null;
    this.initResolve = null;
    this.initReject = null;
    this.searchResolve = null;
    this.searchReject = null;
    this.readyPromise = null;
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // already gone
      }
      this.worker = null;
    }
  }
}
