/**
 * 本地战绩 — the local match history and the numbers the title screen and the result panel read.
 *
 * Pure data plus a tiny, guarded storage adapter: no Phaser, no widgets, and the only DOM touch is a
 * `localStorage` lookup wrapped in `try`/`catch`. That keeps the whole module unit-testable under plain
 * Node (see `test/stats.test.ts`) and means a private-browsing WebView or a full quota degrades to
 * "no stats" instead of interrupting play.
 *
 * What is stored is **public information only**: who won, how long the match took, how many plies were
 * played and how many captures each side made. No piece identities, no hidden pools, no board — the
 * same boundary the HUD and the acceptance backdoor already keep.
 *
 * Format under {@link STATS_KEY}:
 *
 * ```json
 * { "version": 1, "history": [ { "id": "…", "at": 1790000000000, "mode": "standard", … } ] }
 * ```
 *
 * `history` is newest-first and capped at {@link HISTORY_LIMIT} records. Every reader tolerates
 * garbage: unknown fields are dropped, an unreadable entry is skipped rather than failing the file, and
 * anything that is not a usable history reads as an empty one.
 */

import type { Difficulty } from '../ai';
import type { Color, GameMode } from '../core/types';

/** localStorage key. One key for the whole history; prefs and audio keep their own. */
export const STATS_KEY = 'jieqi.stats.v1';

/** How many finished matches are kept. Enough for "recent form" without growing without bound. */
export const HISTORY_LIMIT = 30;

/** The three outcomes a finished match can have, from the player's point of view. */
export type GameOutcome = 'win' | 'loss' | 'draw';

export interface CaptureCounts {
  /** Pieces the player captured (in 混斗, possibly their own colour — it is a count, not a colour). */
  player: number;
  /** Pieces the computer captured. */
  ai: number;
}

/** One finished match. Every field here is public at the end of a game. */
export interface GameRecord {
  /** Unique id for the match — the same match can therefore never be counted twice. */
  id: string;
  /** Wall-clock timestamp (ms since the epoch) of when the match ended. */
  at: number;
  mode: GameMode;
  difficulty: Difficulty;
  outcome: GameOutcome;
  /** Total plies played (both sides counted), i.e. the length of the move record. */
  plies: number;
  captures: CaptureCounts;
  /** Active playing time in ms, from the deal to the result. */
  durationMs: number;
}

export interface ModeStats {
  total: number;
  wins: number;
  losses: number;
  draws: number;
}

export interface StatsSummary {
  total: number;
  wins: number;
  losses: number;
  draws: number;
  /** Wins ÷ total, in 0…1 (0 when no games have been played). Draws count as games, not wins. */
  winRate: number;
  /** Consecutive wins ending at the most recent game (0 when the latest game was not a win). */
  currentStreak: number;
  /** Longest run of consecutive wins anywhere in the retained history. */
  bestStreak: number;
  byMode: Record<GameMode, ModeStats>;
}

/** The small slice of `Storage` this module needs — and all a test has to stub. */
export interface StatsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The order modes are listed in on screen. */
export const MODE_ORDER: readonly GameMode[] = ['standard', 'mixed', 'fog'];

/** The shape of the record handed in before the id / timestamp are filled in. */
export interface RecordInput {
  mode: GameMode;
  difficulty: Difficulty;
  outcome: GameOutcome;
  plies: number;
  captures: CaptureCounts;
  durationMs: number;
  /** Override for tests; defaults to `Date.now()`. */
  at?: number;
  /** Override for tests; defaults to a fresh {@link newGameId}. */
  id?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isGameMode(value: unknown): value is GameMode {
  return value === 'standard' || value === 'mixed' || value === 'fog';
}

function isDifficulty(value: unknown): value is Difficulty {
  return value === 'easy' || value === 'normal' || value === 'hard';
}

function isOutcome(value: unknown): value is GameOutcome {
  return value === 'win' || value === 'loss' || value === 'draw';
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/** The empty per-mode block, so callers never have to special-case a mode with no games. */
function emptyModeStats(): ModeStats {
  return { total: 0, wins: 0, losses: 0, draws: 0 };
}

export function emptyByMode(): Record<GameMode, ModeStats> {
  return { standard: emptyModeStats(), mixed: emptyModeStats(), fog: emptyModeStats() };
}

/** Maps an engine result to an outcome from `player`'s point of view. */
export function outcomeFor(winner: Color | null, player: Color): GameOutcome {
  if (winner === null) return 'draw';
  return winner === player ? 'win' : 'loss';
}

/**
 * A fresh id for one match. Timestamp + random suffix, so two matches ending in the same millisecond
 * still get different ids and de-duplication stays exact.
 */
export function newGameId(now: number = Date.now(), random: () => number = Math.random): string {
  const suffix = Math.floor(Math.abs(random()) * 0xffffffff)
    .toString(36)
    .padStart(6, '0');
  return `${Math.floor(now).toString(36)}-${suffix}`;
}

/** Builds a record from the public match facts, clamping every number into a sane range. */
export function makeRecord(input: RecordInput): GameRecord {
  const at = typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : Date.now();
  return {
    id: typeof input.id === 'string' && input.id.length > 0 ? input.id : newGameId(at),
    at,
    mode: input.mode,
    difficulty: input.difficulty,
    outcome: input.outcome,
    plies: count(input.plies),
    captures: { player: count(input.captures?.player), ai: count(input.captures?.ai) },
    durationMs: count(input.durationMs),
  };
}

/**
 * Validates one stored entry. Returns `null` for anything malformed — a corrupt row should cost one
 * match, not the whole history. Numeric fields are clamped rather than rejected so an older/looser
 * writer cannot poison the file either.
 */
export function sanitizeRecord(value: unknown): GameRecord | null {
  if (!isRecord(value)) return null;
  const { id, at, mode, difficulty, outcome, plies, captures, durationMs } = value;
  if (typeof id !== 'string' || id.length === 0) return null;
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null;
  if (!isGameMode(mode) || !isDifficulty(difficulty) || !isOutcome(outcome)) return null;
  const cap = isRecord(captures) ? captures : {};
  return {
    id,
    at,
    mode,
    difficulty,
    outcome,
    plies: count(plies),
    captures: { player: count(cap.player), ai: count(cap.ai) },
    durationMs: count(durationMs),
  };
}

/**
 * Parses the raw stored string. Tolerates a bare array (a hand-written or future-format store), drops
 * malformed rows, de-duplicates by id (newest wins) and returns newest-first, capped at the limit.
 */
export function parseHistory(raw: string | null | undefined): GameRecord[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.history)
      ? parsed.history
      : [];
  const indexById = new Map<string, number>();
  const out: GameRecord[] = [];
  for (const row of rows) {
    const record = sanitizeRecord(row);
    if (!record) continue;
    const existing = indexById.get(record.id);
    if (existing === undefined) {
      indexById.set(record.id, out.length);
      out.push(record);
    } else if (record.at >= (out[existing] as GameRecord).at) {
      // Two copies of one id: the newer copy is the one that survives.
      out[existing] = record;
    }
  }
  out.sort((a, b) => b.at - a.at);
  return out.slice(0, HISTORY_LIMIT);
}

/**
 * Adds one record to a newest-first history. A record whose id is already present replaces the old
 * copy instead of adding a second one, and the oldest entries fall off past the limit.
 */
export function appendRecord(history: readonly GameRecord[], record: GameRecord): GameRecord[] {
  const next = [record, ...history.filter((row) => row.id !== record.id)];
  next.sort((a, b) => b.at - a.at);
  return next.slice(0, HISTORY_LIMIT);
}

/** The summary numbers, computed in one pass over a copy ordered oldest → newest. */
export function summarize(history: readonly GameRecord[]): StatsSummary {
  const byMode = emptyByMode();
  let wins = 0;
  let losses = 0;
  let draws = 0;
  for (const row of history) {
    const bucket = byMode[row.mode] ?? (byMode[row.mode] = emptyModeStats());
    bucket.total += 1;
    if (row.outcome === 'win') {
      wins += 1;
      bucket.wins += 1;
    } else if (row.outcome === 'loss') {
      losses += 1;
      bucket.losses += 1;
    } else {
      draws += 1;
      bucket.draws += 1;
    }
  }
  const total = history.length;
  const ordered = [...history].sort((a, b) => a.at - b.at);
  let bestStreak = 0;
  let run = 0;
  for (const row of ordered) {
    run = row.outcome === 'win' ? run + 1 : 0;
    if (run > bestStreak) bestStreak = run;
  }
  let currentStreak = 0;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    if (ordered[i]?.outcome !== 'win') break;
    currentStreak += 1;
  }
  return {
    total,
    wins,
    losses,
    draws,
    winRate: total === 0 ? 0 : wins / total,
    currentStreak,
    bestStreak,
    byMode,
  };
}

/** `mm:ss`, or `h:mm:ss` once a match has run past the hour. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * `12 场 · 7胜 3负 2和 · 当前连胜 2` — the one-line summary the title screen's strip shows.
 * The streak is always written out (including `当前连胜 0`), because "no streak" is information too.
 */
export function formatSummaryLine(summary: StatsSummary): string {
  if (summary.total === 0) return '暂无战绩 · 下一局开始记录';
  return `${summary.total} 场 · ${summary.wins}胜 ${summary.losses}负 ${summary.draws}和 · 当前连胜 ${summary.currentStreak}`;
}

/** The platform storage, or `null` when there is none or reaching it throws (private browsing). */
export function defaultStorage(): StatsStorage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

/**
 * Reads the stored history. Never throws: a missing store, a throwing getter or corrupt JSON all read
 * as an empty history, which is exactly what a brand-new install looks like.
 */
export function loadHistory(storage: StatsStorage | null = defaultStorage()): GameRecord[] {
  if (!storage) return [];
  try {
    return parseHistory(storage.getItem(STATS_KEY));
  } catch {
    return [];
  }
}

/** Writes the history. Returns whether the write stuck; never throws. */
export function saveHistory(
  history: readonly GameRecord[],
  storage: StatsStorage | null = defaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(
      STATS_KEY,
      JSON.stringify({ version: 1, history: history.slice(0, HISTORY_LIMIT) }),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Records one finished match: load → append (idempotent by id) → save. Returns the history the caller
 * should render **even when the save failed**, so the session's own summary stays truthful while the
 * failure itself stays silent.
 */
export function recordMatch(
  record: GameRecord,
  storage: StatsStorage | null = defaultStorage(),
): { history: GameRecord[]; saved: boolean } {
  const history = appendRecord(loadHistory(storage), record);
  const saved = saveHistory(history, storage);
  return { history, saved };
}

/** Clears the stored history (the stats dialog's confirmed 清空). Never throws. */
export function clearHistory(storage: StatsStorage | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(STATS_KEY);
    return true;
  } catch {
    return false;
  }
}
