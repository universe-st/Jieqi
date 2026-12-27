/**
 * 新手引导 — the three-step "how to play" content and the remembered "already seen" flag.
 *
 * The content lives in the view-model layer (plain strings, no widgets) so the same steps are used by
 * the first-run dialog and by the start screen's 玩法指引 entry, and so a test can assert the copy
 * without building a scene.
 *
 * Storage is its own key (`jieqi.tutorial.v1`), separate from prefs and stats for the usual reason:
 * clearing the tutorial flag must not be able to take a difficulty or a win streak with it. A missing,
 * corrupt or unreadable store reads as "not seen yet" — a returning player who cleared site data gets
 * the short reminder once, which is friendlier than the alternative and never blocks the start button
 * (the dialog is dismissible and can be closed in one tap).
 */

import type { GameMode } from '../core/types';

export const TUTORIAL_KEY = 'jieqi.tutorial.v1';

/** The minimum `Storage` surface this module needs. */
export interface TutorialStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface TutorialStep {
  key: string;
  /** Short heading — the rule in three or four characters. */
  title: string;
  body: string;
}

/**
 * The three beats of 揭棋, in the order a new player meets them: how a 暗子 moves, what happens when it
 * moves, and what winning means. One rule per card — the full rulebook is the board's ？ dialog.
 */
export const TUTORIAL_STEPS: readonly TutorialStep[] = [
  {
    key: 'move',
    title: '① 暗子按格走',
    body: '开局除了将帅，其余棋子都背面朝上。别猜它是什么——它站在哪个格，就按那个格原本棋子的走法走。',
  },
  {
    key: 'flip',
    title: '② 走完就翻开',
    body: '暗子一落子立刻翻开，之后按真实身份走。标准玩法翻开的一定是自己人；混斗里翻出敌方棋子，它会当场易主。',
  },
  {
    key: 'win',
    title: '③ 目标与胜负',
    body: '将死、困毙对方获胜；被将死、困毙或认输判负；久无吃子判和。迷雾玩法只有吃掉对方将帅才赢。',
  },
];

/** One sentence per mode, under the three steps — the differences a new player has to know. */
export const TUTORIAL_MODE_LINES: Readonly<Record<GameMode, string>> = {
  standard: '标准：双方各执十五枚暗子，翻开永远是自己人。',
  mixed: '混斗：红黑混洗，己方半场的暗子暂时归你，翻开可能易主。',
  fog: '迷雾：只能看见己方棋子的视野，吃王才赢，一骑讨成败自负。',
};

function defaultStorage(): TutorialStorage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** Has the tutorial been seen (and closed) on this device? Missing/corrupt/unreadable → `false`. */
export function loadTutorialSeen(storage: TutorialStorage | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(TUTORIAL_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { seen?: unknown };
    return parsed?.seen === true;
  } catch {
    return false;
  }
}

/** Persists the "seen" flag. Returns whether the write stuck; never throws. */
export function saveTutorialSeen(
  seen = true,
  storage: TutorialStorage | null = defaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(TUTORIAL_KEY, JSON.stringify({ seen: seen === true }));
    return true;
  } catch {
    return false;
  }
}
