import { describe, expect, it } from 'vitest';
import {
  HISTORY_LIMIT,
  STATS_KEY,
  appendRecord,
  clearHistory,
  formatDuration,
  formatSummaryLine,
  loadHistory,
  makeRecord,
  newGameId,
  outcomeFor,
  parseHistory,
  recordMatch,
  saveHistory,
  summarize,
  type GameOutcome,
  type GameRecord,
  type RecordInput,
  type StatsStorage,
} from '../src/vm/stats';
import type { GameMode } from '../src/core/types';

/** A minimal in-memory Storage; `failWrites` simulates a full quota / private browsing. */
function memoryStorage(seed: Record<string, string> = {}): StatsStorage & {
  data: Map<string, string>;
  failWrites: boolean;
} {
  const data = new Map<string, string>(Object.entries(seed));
  const storage = {
    data,
    failWrites: false,
    getItem(key: string): string | null {
      return data.has(key) ? (data.get(key) as string) : null;
    },
    setItem(key: string, value: string): void {
      if (storage.failWrites) throw new Error('QuotaExceededError');
      data.set(key, value);
    },
    removeItem(key: string): void {
      data.delete(key);
    },
  };
  return storage;
}

const NOW = 1_790_000_000_000;

function make(
  overrides: Partial<RecordInput> & { outcome: GameOutcome; at: number; id: string },
): GameRecord {
  return makeRecord({
    mode: 'standard',
    difficulty: 'normal',
    plies: 20,
    captures: { player: 1, ai: 0 },
    durationMs: 30_000,
    ...overrides,
  });
}

describe('summarize', () => {
  it('reads as all zeros before any match has been played', () => {
    const summary = summarize([]);
    expect(summary).toMatchObject({
      total: 0,
      wins: 0,
      losses: 0,
      draws: 0,
      winRate: 0,
      currentStreak: 0,
      bestStreak: 0,
    });
    expect(summary.byMode.standard).toEqual({ total: 0, wins: 0, losses: 0, draws: 0 });
    expect(summary.byMode.mixed).toEqual({ total: 0, wins: 0, losses: 0, draws: 0 });
    expect(summary.byMode.fog).toEqual({ total: 0, wins: 0, losses: 0, draws: 0 });
  });

  it('computes totals, win rate, streaks and per-mode stats', () => {
    // Oldest → newest: W W L W W W D W. Input is deliberately shuffled (newest first) to prove
    // the summary orders by `at` rather than trusting the array order.
    const rows: GameRecord[] = [
      make({ id: 'g8', at: NOW + 70, mode: 'mixed', outcome: 'win' }),
      make({ id: 'g7', at: NOW + 60, mode: 'mixed', outcome: 'draw' }),
      make({ id: 'g6', at: NOW + 50, mode: 'standard', outcome: 'win' }),
      make({ id: 'g5', at: NOW + 40, mode: 'fog', outcome: 'win' }),
      make({ id: 'g4', at: NOW + 30, mode: 'fog', outcome: 'win' }),
      make({ id: 'g3', at: NOW + 20, mode: 'mixed', outcome: 'loss' }),
      make({ id: 'g2', at: NOW + 10, mode: 'standard', outcome: 'win' }),
      make({ id: 'g1', at: NOW + 0, mode: 'standard', outcome: 'win' }),
    ];
    const summary = summarize(rows);
    expect(summary.total).toBe(8);
    expect(summary.wins).toBe(6);
    expect(summary.losses).toBe(1);
    expect(summary.draws).toBe(1);
    expect(summary.winRate).toBeCloseTo(6 / 8, 10);
    expect(summary.bestStreak).toBe(3);
    expect(summary.currentStreak).toBe(1);
    expect(summary.byMode.standard).toEqual({ total: 3, wins: 3, losses: 0, draws: 0 });
    expect(summary.byMode.mixed).toEqual({ total: 3, wins: 1, losses: 1, draws: 1 });
    expect(summary.byMode.fog).toEqual({ total: 2, wins: 2, losses: 0, draws: 0 });
  });

  it('counts the current streak from the latest game backwards and resets it on a draw', () => {
    const rows = [
      make({ id: 'a', at: NOW + 40, outcome: 'win' }),
      make({ id: 'b', at: NOW + 30, outcome: 'win' }),
      make({ id: 'c', at: NOW + 20, outcome: 'win' }),
      make({ id: 'd', at: NOW + 10, outcome: 'loss' }),
      make({ id: 'e', at: NOW + 0, outcome: 'win' }),
    ];
    expect(summarize(rows).currentStreak).toBe(3);
    expect(summarize(rows).bestStreak).toBe(3);
    // A draw on top ends the current streak but does not erase the best one.
    const withDraw = [make({ id: 'f', at: NOW + 50, outcome: 'draw' }), ...rows];
    expect(summarize(withDraw).currentStreak).toBe(0);
    expect(summarize(withDraw).bestStreak).toBe(3);
    // A loss on top does the same.
    const withLoss = [make({ id: 'g', at: NOW + 50, outcome: 'loss' }), ...rows];
    expect(summarize(withLoss).currentStreak).toBe(0);
    expect(summarize(withLoss).bestStreak).toBe(3);
  });

  it('keeps only the retained window in the streak history', () => {
    // 30 wins followed by a loss would give a best streak of 30 once the loss falls off the window;
    // this just pins that streaks are computed over the rows handed in (the retained history).
    const rows: GameRecord[] = Array.from({ length: HISTORY_LIMIT }, (_, i) =>
      make({ id: `w${i}`, at: NOW + i, outcome: 'win' }),
    );
    expect(summarize(rows).bestStreak).toBe(HISTORY_LIMIT);
    expect(summarize(rows).currentStreak).toBe(HISTORY_LIMIT);
  });
});

describe('appendRecord / history limit', () => {
  it('prepends a record and keeps the newest first', () => {
    const old = make({ id: 'old', at: NOW, outcome: 'loss' });
    const fresh = make({ id: 'new', at: NOW + 1000, outcome: 'win' });
    expect(appendRecord([old], fresh).map((r) => r.id)).toEqual(['new', 'old']);
  });

  it('records the same match id only once', () => {
    const first = make({ id: 'same', at: NOW, outcome: 'loss' });
    const corrected = make({ id: 'same', at: NOW, outcome: 'win' });
    const once = appendRecord([first], first);
    expect(once).toHaveLength(1);
    const twice = appendRecord(once, corrected);
    expect(twice).toHaveLength(1);
    expect(twice[0]?.outcome).toBe('win');
  });

  it('caps the history at HISTORY_LIMIT and drops the oldest entries', () => {
    let history: GameRecord[] = [];
    for (let i = 0; i < HISTORY_LIMIT + 7; i += 1) {
      history = appendRecord(history, make({ id: `g${i}`, at: NOW + i, outcome: 'win' }));
    }
    expect(history).toHaveLength(HISTORY_LIMIT);
    expect(history[0]?.id).toBe(`g${HISTORY_LIMIT + 6}`);
    expect(history.at(-1)?.id).toBe('g7');
    expect(history.some((r) => r.id === 'g0')).toBe(false);
  });
});

describe('parseHistory', () => {
  it('returns an empty history for missing, empty or corrupt input', () => {
    expect(parseHistory(null)).toEqual([]);
    expect(parseHistory(undefined)).toEqual([]);
    expect(parseHistory('')).toEqual([]);
    expect(parseHistory('{not json')).toEqual([]);
    expect(parseHistory('42')).toEqual([]);
    expect(parseHistory('{"history":"nope"}')).toEqual([]);
    expect(parseHistory('{"history":[null, 3, "x"]}')).toEqual([]);
  });

  it('reads the stored envelope and accepts a bare array', () => {
    const row = make({ id: 'x', at: NOW, outcome: 'win' });
    const envelope = JSON.stringify({ version: 1, history: [row] });
    expect(parseHistory(envelope)).toEqual([row]);
    expect(parseHistory(JSON.stringify([row]))).toEqual([row]);
  });

  it('skips malformed rows, clamps numbers, de-duplicates ids and sorts newest first', () => {
    const good = make({ id: 'good', at: NOW + 10, outcome: 'loss' });
    const raw = JSON.stringify({
      version: 1,
      history: [
        good,
        { ...make({ id: 'dup', at: NOW + 20, outcome: 'win' }), outcome: 'nonsense' },
        { ...make({ id: 'old-dup', at: NOW + 30, outcome: 'win' }) },
        { ...make({ id: 'old-dup', at: NOW + 40, outcome: 'draw' }), extra: 'ignored' },
        { id: 'bad-mode', at: NOW, mode: 'chess', difficulty: 'normal', outcome: 'win' },
        { id: 'bad-at', at: -5, mode: 'standard', difficulty: 'normal', outcome: 'win' },
        { at: NOW, mode: 'standard', difficulty: 'normal', outcome: 'win' },
        {
          id: 'clamped',
          at: NOW + 5,
          mode: 'mixed',
          difficulty: 'hard',
          outcome: 'draw',
          plies: -3,
          captures: { player: 'x', ai: 2.9 },
          durationMs: Number.NaN,
        },
      ],
    });
    const parsed = parseHistory(raw);
    expect(parsed.map((r) => r.id)).toEqual(['old-dup', 'good', 'clamped']);
    // Newest copy of the duplicated id wins (the one at +40, a draw).
    expect(parsed[0]?.outcome).toBe('draw');
    const clamped = parsed[2] as GameRecord;
    expect(clamped.plies).toBe(0);
    expect(clamped.captures).toEqual({ player: 0, ai: 2 });
    expect(clamped.durationMs).toBe(0);
    expect('extra' in (parsed[0] as object)).toBe(false);
  });

  it('caps an oversized stored history at HISTORY_LIMIT, keeping the newest', () => {
    const rows = Array.from({ length: HISTORY_LIMIT + 12 }, (_, i) =>
      make({ id: `h${i}`, at: NOW + i, outcome: 'win' }),
    );
    const parsed = parseHistory(JSON.stringify({ version: 1, history: rows }));
    expect(parsed).toHaveLength(HISTORY_LIMIT);
    expect(parsed[0]?.id).toBe(`h${HISTORY_LIMIT + 11}`);
  });
});

describe('storage adapter', () => {
  it('round-trips through the jieqi.stats.v1 key', () => {
    const storage = memoryStorage();
    const row = make({ id: 'm1', at: NOW, mode: 'fog', outcome: 'draw', plies: 64, durationMs: 91_000 });
    const result = recordMatch(row, storage);
    expect(result.saved).toBe(true);
    expect(result.history).toEqual([row]);
    expect(loadHistory(storage)).toEqual([row]);
    const raw = storage.data.get(STATS_KEY);
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw as string)).toEqual({ version: 1, history: [row] });
  });

  it('records a match once even if it is written twice', () => {
    const storage = memoryStorage();
    const row = make({ id: 'once', at: NOW, outcome: 'win' });
    recordMatch(row, storage);
    const second = recordMatch(row, storage);
    expect(second.history).toHaveLength(1);
    const summary = summarize(second.history);
    expect(summary.total).toBe(1);
    expect(summary.wins).toBe(1);
    expect(summary.currentStreak).toBe(1);
  });

  it('clears the stored key and reports success', () => {
    const storage = memoryStorage();
    recordMatch(make({ id: 'c1', at: NOW, outcome: 'win' }), storage);
    expect(clearHistory(storage)).toBe(true);
    expect(storage.data.has(STATS_KEY)).toBe(false);
    expect(loadHistory(storage)).toEqual([]);
  });

  it('degrades silently when storage is missing or throws', () => {
    const broken: StatsStorage = {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
      removeItem() {
        throw new Error('SecurityError');
      },
    };
    expect(loadHistory(null)).toEqual([]);
    expect(loadHistory(broken)).toEqual([]);
    expect(clearHistory(null)).toBe(false);
    expect(clearHistory(broken)).toBe(false);
    expect(saveHistory([], broken)).toBe(false);
    const row = make({ id: 'lost', at: NOW, outcome: 'loss' });
    const result = recordMatch(row, broken);
    // The write failed silently, but the caller still gets the history it asked to record.
    expect(result.saved).toBe(false);
    expect(result.history).toEqual([row]);
  });

  it('reports a write failure without throwing when reads still work', () => {
    const storage = memoryStorage();
    storage.failWrites = true;
    const row = make({ id: 'w1', at: NOW, outcome: 'win' });
    const result = recordMatch(row, storage);
    expect(result.saved).toBe(false);
    expect(result.history).toHaveLength(1);
    expect(loadHistory(storage)).toEqual([]);
  });
});

describe('record building and formatting', () => {
  it('builds ids that differ even in the same millisecond', () => {
    const a = newGameId(NOW, () => 0.1);
    const b = newGameId(NOW, () => 0.9);
    expect(a).not.toBe(b);
    expect(newGameId(NOW, () => 0.5)).toBe(newGameId(NOW, () => 0.5));
  });

  it('makeRecord fills id/at and clamps numeric fields', () => {
    const built = makeRecord({
      mode: 'standard',
      difficulty: 'easy',
      outcome: 'win',
      plies: 12.9,
      captures: { player: -1, ai: 3.8 },
      durationMs: -50,
      at: NOW,
    });
    expect(built.id.length).toBeGreaterThan(0);
    expect(built.at).toBe(NOW);
    expect(built.plies).toBe(12);
    expect(built.captures).toEqual({ player: 0, ai: 3 });
    expect(built.durationMs).toBe(0);
  });

  it('maps an engine winner to a player-relative outcome', () => {
    expect(outcomeFor('red', 'red')).toBe('win');
    expect(outcomeFor('red', 'black')).toBe('loss');
    expect(outcomeFor(null, 'red')).toBe('draw');
    expect(outcomeFor(null, 'black')).toBe('draw');
  });

  it('formats durations as mm:ss and h:mm:ss', () => {
    expect(formatDuration(0)).toBe('00:00');
    expect(formatDuration(999)).toBe('00:00');
    expect(formatDuration(65_000)).toBe('01:05');
    expect(formatDuration(3_661_000)).toBe('1:01:01');
    expect(formatDuration(Number.NaN)).toBe('00:00');
    expect(formatDuration(-100)).toBe('00:00');
  });

  it('formats the title-screen summary line for empty and populated histories', () => {
    expect(formatSummaryLine(summarize([]))).toBe('暂无战绩 · 下一局开始记录');
    const rows: GameRecord[] = (['win', 'win', 'loss', 'draw'] as GameOutcome[]).map((outcome, i) =>
      make({ id: `s${i}`, at: NOW + i * 1000, outcome, mode: 'standard' as GameMode }),
    );
    expect(formatSummaryLine(summarize(rows))).toBe('4 场 · 2胜 1负 1和 · 当前连胜 0');
    const streak = [
      ...rows,
      make({ id: 's4', at: NOW + 5000, outcome: 'win' }),
      make({ id: 's5', at: NOW + 6000, outcome: 'win' }),
    ];
    expect(formatSummaryLine(summarize(streak))).toBe('6 场 · 4胜 1负 1和 · 当前连胜 2');
  });
});
