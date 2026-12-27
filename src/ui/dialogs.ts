/**
 * Dialogs shared by the start menu, the board HUD and the end-of-match flow.
 *
 * They live here rather than inside a scene because both screens need exactly the same thing — the menu
 * has 难度设置 / 音量设置 as menu entries, and the board keeps them one tap away in the top bar — and two
 * copies of a mixer is how a slider ends up writing to a different place than the label it sits next to.
 *
 * Every dialog is built with the Compose DSL and handed to the plugin's modal stack, so `Esc`, the
 * scrim, the focus trap and the back-button handling (see each scene's `onBack`) come for free. Each
 * modal layer has its own debug name (`tutorial`, `stats`, `result`, `volume`, …) and every button a
 * stable `name`, so the acceptance run can find and press them like any other control.
 *
 * The 1.8 additions:
 *  - {@link openTutorialDialog} — 三步上手, opened once on first launch and from the start screen.
 *  - {@link openStatsDialog} — local record summary, per-mode splits and the recent-match list, with a
 *    two-step 清空.
 *  - {@link openResultDialog} — the end-of-match panel: result, reason, public match facts, record
 *    change, and 再来一局 / 复盘 / 返回菜单.
 */

import { computed, ref } from '@phaser-mvvm/core';
import type { MVVMPlugin } from '@phaser-mvvm/phaser';
import {
  Button,
  Column,
  Divider,
  List,
  Panel,
  Row,
  Scroll,
  Slider,
  Spacer,
  Text,
} from '@phaser-mvvm/widgets/compose';

import { DIFFICULTY, type Difficulty } from '../ai';
import type { AudioDirector } from '../audio/AudioDirector';
import { haptics } from '../audio/haptics';
import { MODE_NAME, type GameMode } from '../core/types';
import { DIFFICULTY_LABEL } from '../vm/GameViewModel';
import { DIFFICULTIES } from '../vm/prefs';
import {
  formatDuration,
  summarize,
  type GameOutcome,
  type GameRecord,
} from '../vm/stats';
import { TUTORIAL_MODE_LINES, TUTORIAL_STEPS } from '../vm/tutorial';

/** The ways to play, in the order the dialogs list them. */
export const MODES: readonly GameMode[] = ['standard', 'mixed', 'fog'];

/**
 * One line per mode, under its button.
 *
 * Written for someone who has played 揭棋 before and has never seen 混斗 or 迷雾: the first says what
 * does *not* change (you only ever turn over your own pieces), the second is the whole rule in one
 * sentence — whose piece a 暗子 is comes down to which half it stands on, and the coin can land on the
 * opponent's face — and the third is the vision/fog rule: you see what your pieces see, and a file
 * swallowed by fog is not a 将帅碰头.
 */
export const MODE_HINT: Readonly<Record<GameMode, string>> = {
  standard: '双方各执十五枚暗子：翻开的永远是自己人，暗子只知道格位、不知道身份。',
  mixed: '红黑三十枚棋子混洗后背面朝上：己方半场的暗子暂时归你，翻开若是敌方棋子，该子当场易主。',
  fog: '标准玩法 + 视野：只能看到己方棋子能看见的格子，其余被迷雾覆盖；迷雾挡住将帅碰头。',
};

/**
 * The two-line label on each 玩法 card on the start screen. Short enough to sit under a 48 px button
 * in a three-column row, and distinct in what it says: deal, hand-over and winning condition.
 */
export const MODE_CARD_HINT: Readonly<Record<GameMode, string>> = {
  standard: '各执暗子 · 翻开见真章',
  mixed: '红黑混洗 · 翻开或易主',
  fog: '视野受限 · 吃王才获胜',
};

/**
 * 玩法介绍 (the board's ？ button) — each mode's full rules, one line per rule.
 *
 * Written as the mode itself would explain them: what the deal looks like, how a 暗子 behaves, how
 * the game is won, and the one or two rules that are specific to the mode. The 迷雾 text carries the
 * 一骑讨 and the 仅剩将帅判和 rules (both user-定稿, 2026-09-15) because those are the two things a
 * fog player must know that the fog itself will not tell them.
 */
export const MODE_RULES: Readonly<Record<GameMode, readonly string[]>> = {
  standard: [
    '开局：双方十六枚棋子按象棋摆好，将帅明面，其余十五枚各自打乱、背面朝上摆在自己半场。',
    '暗子按所在格的棋走：落子时翻开，翻开的永远是自己人。',
    '暗子被吃时背面朝上离盘——只有吃子方看到它是什么，被吃方永远不知道自己的暗子是什么。',
    '翻开的子按真身走法；翻开的仕相可以出九宫、过河。',
    '送将会让己方将帅暴露在攻击之下，属非法着法，不能走。',
    '将死、困毙均判负；同一局面第三次重现被禁止（禁止循环追棋，被将军时豁免）。',
    '久无吃子判和；认输判负。',
  ],
  mixed: [
    '开局：红黑三十枚非将帅棋子混洗成一副，背面朝上摆满双方半场；将帅仍明面。',
    '暗子归所在半场所有：你半场的暗子暂时归你，可以走、可以吃。',
    '暗子落子时翻开：是自己的棋就继续用；若是敌方棋子，当场易主变成对方的子。',
    '翻开的仕相可以出九宫、过河。',
    '禁止立即吃将：对方刚翻出的子，这一手不能直接吃将。',
    '送将非法、将死困毙判负、禁止循环追棋、久无吃子判和——同标准玩法。',
  ],
  fog: [
    '标准玩法 + 迷雾：你只能看到己方棋子看得见的地方——棋子自身、周围八格、一步能走到之处。',
    '看不见的棋子不会画出来；被迷雾盖住的格子是你的盲区。',
    '迷雾 = 吃王棋：只有吃掉对方将帅才赢。送将合法，将死、困毙不判负。',
    '将军提示只在你看得见将军的棋时出现。',
    '一骑讨：视野里有对方将帅、且双方将帅同在一条竖线、中间没有看得见的棋子阻挡时，选中己方将帅、点击对方将帅发起对决——连线亮出后，线上确实无子则直取敌帅获胜；线上藏着暗子则己方将帅阵亡判负。',
    '双方仅剩将帅时判和；久无吃子判和。',
    '电脑同样受迷雾限制，会按「上次看见」的位置追踪你的将帅。',
  ],
};

/**
 * 玩法介绍 — the ？ button's dialog: the current mode's full rules in a scrollable panel.
 *
 * One dialog for all three modes, showing whichever the match was dealt as: the board already knows
 * what the player is playing, and asking again would be a control nobody needs.
 */
export function openModeHelpDialog(plugin: MVVMPlugin, mode: GameMode): void {
  plugin.modal.open(
    () => {
      Panel({ variant: 'surface', radius: 12, padding: 16, width: 340, gap: 10 }, () => {
        Row({ width: 'fill', alignItems: 'center' }, () => {
          Text(`玩法介绍 · ${MODE_NAME[mode]}`, { size: 'lg', name: 'helpTitle' });
          Spacer({ flex: true });
        });
        Divider({});
        Scroll({ direction: 'vertical', width: 'fill', height: 400, name: 'helpScroll' }, () => {
          Column({ width: 'fill', gap: 6, padding: { right: 4 } }, () => {
            for (const line of MODE_RULES[mode]) {
              Text(line, { size: 'xs', tone: 'muted', wrap: true });
            }
          });
        });
        Divider({});
        Row({ width: 'fill', justifyContent: 'end' }, () => {
          Button('关闭', {
            variant: 'primary',
            size: 'sm',
            width: 96,
            name: 'helpClose',
            onClick: () => plugin.modal.closeTop(),
          });
        });
      });
    },
    { name: 'help', scrim: 0.6 },
  );
}

/**
 * 玩法选择 — the dialog 开始游戏 used to open.
 *
 * Kept exported for compatibility (and for any script that still wants the old question): since 1.8 the
 * start screen's cards select the mode in place and 开始对局 goes straight to 定先后, so the main flow
 * no longer opens this dialog.
 */
export function openModeDialog(
  plugin: MVVMPlugin,
  current: GameMode,
  onPick: (mode: GameMode) => void,
): void {
  const chosen = ref<GameMode>(current);

  plugin.modal.open(
    () => {
      Panel({ variant: 'surface', radius: 12, padding: 16, width: 330, gap: 10 }, () => {
        Row({ width: 'fill', alignItems: 'center' }, () => {
          Text('玩 法', { size: 'lg', name: 'modeTitle' });
          Spacer({ flex: true });
          Text('选定后开局', { size: 'xs', tone: 'muted' });
        });
        Divider({});
        Column({ width: 'fill', gap: 10 }, () => {
          for (const mode of MODES) {
            Column({ width: 'fill', gap: 3 }, () => {
              Button(() => `${MODE_NAME[mode]}${chosen.value === mode ? '　✓' : ''}`, {
                variant: () => (chosen.value === mode ? 'primary' : 'secondary'),
                size: 'md',
                width: 'fill',
                name: `mode_${mode}`,
                label: MODE_NAME[mode],
                onClick: () => {
                  chosen.value = mode;
                  plugin.modal.closeTop();
                  onPick(mode);
                },
              });
              Text(MODE_HINT[mode], { size: 'xs', tone: 'muted', wrap: true });
            });
          }
        });
        Divider({});
        Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
          Text(() => `上次选择：${MODE_NAME[chosen.value]}`, { size: 'xs', tone: 'muted' });
          Spacer({ flex: true });
          Button('取消', {
            variant: 'ghost',
            size: 'sm',
            width: 84,
            name: 'modeCancel',
            onClick: () => plugin.modal.closeTop(),
          });
        });
      });
    },
    { name: 'mode', scrim: 0.6 },
  );
}

// ---------------------------------------------------------------------------------------------
// 新手引导 — 三步上手
// ---------------------------------------------------------------------------------------------

export interface TutorialDialogOptions {
  /** Called exactly once when the dialog leaves the stack, whatever closed it. */
  onClose?: () => void;
  /** Called by 「开始对局」 after the dialog has closed. Omit to make the primary button just close. */
  onStart?: () => void;
}

/**
 * 三步上手 — the first-run tutorial, also re-openable from the start screen's 玩法指引 entry.
 *
 * Three numbered cards (暗子按格走 / 走完翻开 / 目标与胜负) plus one sentence per mode, in a scrollable
 * viewport pinned to 470 design px: the panel is ~650 px tall, so it fits comfortably inside the
 * 450×900 design canvas and therefore inside every supported viewport (360×640 included, where the
 * whole canvas is scaled rather than reflowed).
 *
 * Two ways out, both named:
 *  - `tutorialClose` — just close (a returning player can then change difficulty or mode first);
 *  - `tutorialStart` — close and start a match with the selected mode (`onStart`).
 * Closing by scrim or hardware back also fires `onClose`, which is what marks the tutorial as seen.
 */
export function openTutorialDialog(
  plugin: MVVMPlugin,
  options: TutorialDialogOptions = {},
): void {
  plugin.modal.open(
    () => {
      Panel({ variant: 'surface', radius: 12, padding: 16, width: 344, gap: 10 }, () => {
        Row({ width: 'fill', alignItems: 'center' }, () => {
          Text('三步上手', { size: 'lg', name: 'tutorialTitle' });
          Spacer({ flex: true });
          Text('揭棋 · 新手引导', { size: 'xs', tone: 'muted' });
        });
        Divider({});
        Scroll({ direction: 'vertical', width: 'fill', height: 470, name: 'tutorialScroll' }, () => {
          Column({ width: 'fill', gap: 8, padding: { right: 4, bottom: 4 } }, () => {
            for (const step of TUTORIAL_STEPS) {
              Panel(
                { variant: 'surfaceAlt', radius: 8, padding: 10, width: 'fill', gap: 3 },
                () => {
                  Text(step.title, { size: 'md', tone: 'warning' });
                  Text(step.body, { size: 'sm', tone: 'default', wrap: true });
                },
              );
            }
            Text('三种玩法，一句看懂', { size: 'sm', tone: 'warning' });
            for (const mode of MODES) {
              Text(TUTORIAL_MODE_LINES[mode], { size: 'xs', tone: 'muted', wrap: true });
            }
            Text('暗子被吃时背面离盘：只有吃子方看得到它是什么；对局结束后，所有暗子与棋谱都会摊开供复盘。', {
              size: 'xs',
              tone: 'muted',
              wrap: true,
            });
          });
        });
        Divider({});
        Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
          Button('关闭', {
            variant: 'ghost',
            size: 'sm',
            width: 118,
            name: 'tutorialClose',
            onClick: () => plugin.modal.closeTop(),
          });
          Spacer({ flex: true });
          Button(options.onStart ? '开始对局' : '知道了', {
            variant: 'primary',
            size: 'sm',
            width: 150,
            name: 'tutorialStart',
            onClick: () => {
              const start = options.onStart;
              plugin.modal.closeTop();
              start?.();
            },
          });
        });
      });
    },
    {
      name: 'tutorial',
      scrim: 0.68,
      onClose: () => {
        options.onClose?.();
      },
    },
  );
}

// ---------------------------------------------------------------------------------------------
// 本地战绩
// ---------------------------------------------------------------------------------------------

const OUTCOME_LABEL: Readonly<Record<GameOutcome, string>> = {
  win: '胜',
  loss: '负',
  draw: '和',
};

const OUTCOME_TONE = {
  win: 'success',
  loss: 'danger',
  draw: 'warning',
} as const;

/** `12月27日 09:40` in the player's local time. */
function formatWhen(at: number): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export interface StatsDialogOptions {
  /** Wipes the persistent history. The dialog clears its own copy on top of calling this. */
  onClear?: () => void;
}

/**
 * 本地战绩 — summary numbers, per-mode splits, recent matches and a two-step 清空.
 *
 * `history` is passed in by the caller (and snapshotted into a local `ref` so the clear can re-render
 * without rebuilding the modal). The 清空 button opens a nested confirmation layer
 * (`statsClearConfirm` / `statsClearCancel`) rather than clearing on one tap: it is the only
 * irreversible action in the game.
 */
export function openStatsDialog(
  plugin: MVVMPlugin,
  history: readonly GameRecord[],
  options: StatsDialogOptions = {},
): void {
  const items = ref<GameRecord[]>([...history]);
  const summary = computed(() => summarize(items.value));

  const askClear = (): void => {
    if (items.value.length === 0) return;
    plugin.modal.open(
      () => {
        Panel({ variant: 'surface', radius: 12, padding: 16, width: 320, gap: 12 }, () => {
          Text('清空本地战绩？', { size: 'lg', name: 'statsClearTitle' });
          Text('全部对局记录、各玩法统计与连胜都会删除，无法恢复。', {
            size: 'sm',
            tone: 'muted',
            wrap: true,
          });
          Row({ width: 'fill', gap: 8, justifyContent: 'end' }, () => {
            Button('取消', {
              variant: 'ghost',
              size: 'sm',
              width: 108,
              name: 'statsClearCancel',
              onClick: () => plugin.modal.closeTop(),
            });
            Button('确认清空', {
              variant: 'danger',
              size: 'sm',
              width: 120,
              name: 'statsClearConfirm',
              onClick: () => {
                plugin.modal.closeTop();
                options.onClear?.();
                items.value = [];
              },
            });
          });
        });
      },
      { name: 'statsClearLayer', scrim: 0.5 },
    );
  };

  plugin.modal.open(
    () => {
      Panel({ variant: 'surface', radius: 12, padding: 16, width: 344, gap: 10 }, () => {
        Row({ width: 'fill', alignItems: 'center' }, () => {
          Text('本地战绩', { size: 'lg', name: 'statsTitle' });
          Spacer({ flex: true });
          Text('只保存在本机', { size: 'xs', tone: 'muted' });
        });
        Divider({});
        Scroll({ direction: 'vertical', width: 'fill', height: 480, name: 'statsScroll' }, () => {
          Column({ width: 'fill', gap: 8, padding: { right: 4, bottom: 4 } }, () => {
            Panel(
              { variant: 'surfaceAlt', radius: 8, padding: 10, width: 'fill', gap: 6 },
              () => {
                Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
                  Column({ gap: 0, grow: 1 }, () => {
                    Text('总场次', { size: 'xs', tone: 'muted' });
                    Text(() => `${summary.value.total}`, { size: 'lg', name: 'statsTotal' });
                  });
                  Column({ gap: 0, grow: 1 }, () => {
                    Text('胜率', { size: 'xs', tone: 'muted' });
                    Text(
                      () =>
                        summary.value.total > 0
                          ? `${Math.round(summary.value.winRate * 100)}%`
                          : '—',
                      { size: 'lg', name: 'statsWinRate' },
                    );
                  });
                  Column({ gap: 0, grow: 1 }, () => {
                    Text('当前连胜', { size: 'xs', tone: 'muted' });
                    Text(() => `${summary.value.currentStreak}`, {
                      size: 'lg',
                      tone: 'warning',
                      name: 'statsCurrentStreak',
                    });
                  });
                });
                Text(
                  () =>
                    `胜 ${summary.value.wins} · 负 ${summary.value.losses} · 和 ${summary.value.draws} · 最长连胜 ${summary.value.bestStreak}`,
                  { size: 'xs', tone: 'muted', wrap: true, name: 'statsBreakdown' },
                );
              },
            );

            Text('各玩法', { size: 'sm', tone: 'warning' });
            Row({ width: 'fill', gap: 6, alignItems: 'stretch' }, () => {
              for (const mode of MODES) {
                Panel(
                  { variant: 'surfaceAlt', radius: 8, padding: 8, grow: 1, gap: 2 },
                  () => {
                    Text(MODE_NAME[mode], { size: 'xs', tone: 'muted' });
                    Text(() => `${summary.value.byMode[mode].total} 场`, { size: 'md' });
                    Text(
                      () =>
                        `${summary.value.byMode[mode].wins}胜 ${summary.value.byMode[mode].losses}负 ${summary.value.byMode[mode].draws}和`,
                      { size: 'xs', tone: 'muted' },
                    );
                  },
                );
              }
            });

            Text('最近对局', { size: 'sm', tone: 'warning' });
            List(
              {
                items: () => items.value,
                key: (row) => row.id,
                width: 'fill',
                gap: 4,
                name: 'statsList',
                empty: () => {
                  Text('还没有完成的本地对局。下一局下完，这里就会出现记录。', {
                    size: 'xs',
                    tone: 'muted',
                    wrap: true,
                  });
                },
              },
              (row) => {
                Row({ width: 'fill', height: 40, gap: 8, alignItems: 'center' }, () => {
                  Text(OUTCOME_LABEL[row.outcome], {
                    size: 'md',
                    tone: OUTCOME_TONE[row.outcome],
                    width: 22,
                  });
                  Column({ gap: 0, grow: 1 }, () => {
                    Text(`${MODE_NAME[row.mode]} · ${DIFFICULTY_LABEL[row.difficulty]}`, {
                      size: 'sm',
                    });
                    Text(formatWhen(row.at), { size: 'xs', tone: 'muted' });
                  });
                  Column({ gap: 0, grow: 1 }, () => {
                    Text(`${row.plies} 手`, { size: 'sm', align: 'right' });
                    Text(formatDuration(row.durationMs), {
                      size: 'xs',
                      tone: 'muted',
                      align: 'right',
                    });
                  });
                });
              },
            );
          });
        });
        Divider({});
        Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
          Button('清空战绩', {
            variant: 'danger',
            size: 'sm',
            width: 128,
            name: 'statsClear',
            disabled: () => items.value.length === 0,
            onClick: askClear,
          });
          Spacer({ flex: true });
          Button('关闭', {
            variant: 'primary',
            size: 'sm',
            width: 104,
            name: 'statsClose',
            onClick: () => plugin.modal.closeTop(),
          });
        });
      });
    },
    { name: 'stats', scrim: 0.66 },
  );
}

// ---------------------------------------------------------------------------------------------
// 终局结算
// ---------------------------------------------------------------------------------------------

export interface ResultDialogData {
  outcome: GameOutcome;
  /** 胜 / 负 / 和棋 — the large line at the top. */
  headline: string;
  /** The engine's Chinese reason (`result.text`). */
  reason: string;
  modeLabel: string;
  difficultyLabel: string;
  plies: number;
  durationMs: number;
  /** Public capture counts: pieces taken by the player and by the computer. */
  captures: { player: number; ai: number };
  /** e.g. `已记入本地战绩：共 12 场 · 7胜 3负 2和` (or the silent-degradation line). */
  recordLine: string;
  /** e.g. `当前连胜 2 · 最长连胜 4`。 */
  streakLine: string;
  /** 联机对局：对手称呼（默认“电脑”）。 */
  opponentLabel?: string;
  /** 再战按钮文案（默认“再来一局（重新定先后）”）。 */
  againLabel?: string;
  /** 额外一行说明（联机：终局校验 / 连接方式）。 */
  extraLine?: string;
}

export interface ResultDialogOptions {
  onAgain: () => void;
  onReplay: () => void;
  onMenu: () => void;
  /**
   * Dismissed without pressing one of its buttons (scrim click, Escape/back). The scene uses this to
   * move into review mode, which is the same place `resultReplay` leads.
   */
  onDismiss?: () => void;
}

/**
 * 终局结算 — the end-of-match panel.
 *
 * It shows only public facts: result and reason, mode and difficulty, plies, elapsed time, capture
 * counts for both sides and the local-record change. The buttons are the stable E2E names:
 * `resultAgain` (再来一局 → redraw/定先后), `resultReplay` (复盘 → close the panel and look at the
 * final board with its reveal and move log) and `resultMenu` (返回菜单).
 */
export function openResultDialog(
  plugin: MVVMPlugin,
  data: ResultDialogData,
  options: ResultDialogOptions,
): void {
  const tone = OUTCOME_TONE[data.outcome];
  const close = (run: () => void): void => {
    plugin.modal.closeTop();
    run();
  };

  plugin.modal.open(
    () => {
      Panel({ variant: 'surface', radius: 14, padding: 18, width: 348, gap: 10 }, () => {
        Column({ width: 'fill', gap: 2, alignItems: 'center' }, () => {
          Text('对局结算', { size: 'xs', tone: 'muted' });
          Text(data.headline, { size: 38, tone, name: 'resultHeadline', align: 'center' });
          Text(data.reason, {
            size: 'sm',
            tone: 'muted',
            wrap: true,
            align: 'center',
            name: 'resultReason',
          });
        });
        Divider({});
        Column({ width: 'fill', gap: 5 }, () => {
          Row({ width: 'fill', alignItems: 'center', gap: 8 }, () => {
            Text('玩法', { size: 'xs', tone: 'muted', width: 44 });
            Text(`${data.modeLabel} · ${data.difficultyLabel}`, { size: 'sm', name: 'resultMode' });
          });
          Row({ width: 'fill', alignItems: 'center', gap: 8 }, () => {
            Text('手数', { size: 'xs', tone: 'muted', width: 44 });
            Text(`${data.plies} 手`, { size: 'sm', name: 'resultPlies' });
          });
          Row({ width: 'fill', alignItems: 'center', gap: 8 }, () => {
            Text('用时', { size: 'xs', tone: 'muted', width: 44 });
            Text(formatDuration(data.durationMs), { size: 'sm', name: 'resultDuration' });
          });
          Row({ width: 'fill', alignItems: 'center', gap: 8 }, () => {
            Text('吃子', { size: 'xs', tone: 'muted', width: 44 });
            Text(`你 ${data.captures.player} 枚 · ${data.opponentLabel ?? '电脑'} ${data.captures.ai} 枚`, {
              size: 'sm',
              name: 'resultCaptures',
            });
          });
        });
        Divider({});
        Panel(
          { variant: 'surfaceAlt', radius: 8, padding: 10, width: 'fill', gap: 2 },
          () => {
            Text(data.recordLine, { size: 'xs', tone: 'default', wrap: true, name: 'resultRecord' });
            Text(data.streakLine, { size: 'xs', tone: 'muted', wrap: true, name: 'resultStreak' });
            if (data.extraLine) {
              Text(data.extraLine, { size: 'xs', tone: 'muted', wrap: true, name: 'resultExtra' });
            }
          },
        );
        Divider({});
        Column({ width: 'fill', gap: 8 }, () => {
          Button('再来一局', {
            variant: 'primary',
            size: 'lg',
            width: 'fill',
            name: 'resultAgain',
            label: data.againLabel ?? '再来一局（重新定先后）',
            onClick: () => close(options.onAgain),
          });
          Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
            Button('复盘回放', {
              variant: 'secondary',
              size: 'md',
              width: 148,
              name: 'resultReplay',
              label: '复盘回放：逐步播放整局',
              onClick: () => close(options.onReplay),
            });
            Button('返回菜单', {
              variant: 'secondary',
              size: 'md',
              width: 148,
              name: 'resultMenu',
              onClick: () => close(options.onMenu),
            });
          });
        });
      });
    },
    {
      name: 'result',
      scrim: 0.64,
      onClose: (reason) => {
        // Only an unprompted dismissal lands in review mode. Button presses close the layer with
        // reason `api` and run their own callback (again / replay / menu); a scene teardown is `scene`.
        if (reason === 'back' || reason === 'backdrop') options.onDismiss?.();
      },
    },
  );
}

/**
 * The mixer.
 *
 * Both sliders write straight through to the {@link AudioDirector}, so a drag is heard while it
 * happens — the music channel immediately, the effects channel on the next cue (and on the short
 * preview the slider fires, so "is this too quiet?" has an answer without leaving the dialog).
 *
 * The values live in `ref`s only so the percentage labels can follow them; the director remains the
 * single source of truth, which is what gets persisted.
 *
 * Those two percentages are the *only* place the levels are written down. The menu entry that opens this
 * dialog is labelled 音量设置 and nothing else: a button that reads "音量设置 · 音效 60% · 音乐 40%" is a
 * value the player cannot edit sitting on a control they can, and it goes stale the moment the dialog
 * changes it.
 */
export function openVolumeDialog(plugin: MVVMPlugin, audio: AudioDirector): void {
  const music = ref(audio.musicVolume);
  const sfx = ref(audio.sfxVolume);
  const muted = ref(audio.muted);
  // 触感反馈 lives in the same dialog as the two audio channels: it is the third "how loud is the
  // feedback" setting. `haptics` owns persistence (`jieqi.haptics.v1`); this ref only drives the label.
  const hapticsOn = ref(haptics.enabled);
  let lastPreview = audio.sfxVolume;
  const close = (): void => {
    plugin.modal.closeTop();
  };

  plugin.modal.open(
    () => {
      Panel({ variant: 'surface', radius: 12, padding: 16, width: 330, gap: 12 }, () => {
        Row({ width: 'fill', alignItems: 'center' }, () => {
          Text('音 量', { size: 'lg', name: 'volumeTitle' });
          Spacer({ flex: true });
          Text(() => (muted.value ? '已静音' : '正在播放'), {
            size: 'xs',
            tone: () => (muted.value ? 'danger' : 'muted'),
          });
        });
        Divider({});

        Row({ width: 'fill', alignItems: 'center', gap: 10 }, () => {
          Text('音乐', { size: 'sm', width: 40 });
          Slider({
            value: music,
            min: 0,
            max: 1,
            step: 0.05,
            height: 40,
            grow: 1,
            name: 'musicVolumeSlider',
            label: '音乐音量',
            onValueChange: (value) => {
              audio.musicVolume = value;
            },
          });
          Text(() => `${Math.round(music.value * 100)}%`, { size: 'sm', width: 44, tone: 'muted' });
        });

        Row({ width: 'fill', alignItems: 'center', gap: 10 }, () => {
          Text('音效', { size: 'sm', width: 40 });
          Slider({
            value: sfx,
            min: 0,
            max: 1,
            step: 0.05,
            height: 40,
            grow: 1,
            name: 'sfxVolumeSlider',
            label: '音效音量',
            onValueChange: (value) => {
              audio.sfxVolume = value;
              // Preview on a coarse step only, so dragging is not a machine-gun of clicks.
              if (Math.abs(value - lastPreview) >= 0.15) {
                lastPreview = value;
                audio.play('pick');
              }
            },
          });
          Text(() => `${Math.round(sfx.value * 100)}%`, { size: 'sm', width: 44, tone: 'muted' });
        });

        Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
          Button(() => `${hapticsOn.value ? '☑' : '☐'}　触感反馈`, {
            toggle: true,
            value: hapticsOn,
            variant: () => (hapticsOn.value ? 'primary' : 'secondary'),
            size: 'sm',
            grow: 1,
            name: 'hapticsToggle',
            label: '触感反馈',
            onValueChange: (on) => {
              haptics.setEnabled(on);
              // 打开的瞬间给一次轻触预览，玩家立刻知道这台设备是否真的有触感。
              if (on) haptics.pulse('selection');
            },
          });
          Text(() => (hapticsOn.value ? '落子 / 选子 / 结算时轻振' : '已关闭'), {
            size: 'xs',
            tone: 'muted',
            width: 156,
          });
        });

        Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
          Button(() => (muted.value ? '取消静音' : '静音'), {
            toggle: true,
            value: muted,
            variant: () => (muted.value ? 'danger' : 'secondary'),
            size: 'sm',
            width: 112,
            name: 'muteToggle',
            onValueChange: (on) => {
              audio.muted = on;
            },
          });
          Spacer({ flex: true });
          Button('关闭', {
            variant: 'primary',
            size: 'sm',
            width: 96,
            name: 'volumeClose',
            onClick: close,
          });
        });
      });
    },
    { name: 'volume', scrim: 0.6 },
  );
}

/**
 * The opponent's strength — and 吃子提示, the one board overlay the game offers.
 *
 * Three rows rather than a cycling button: the levels differ in *cost* as well as in strength (a hard
 * reply takes over a second to think), and that is a decision a player should be able to read before
 * making it instead of discovering by tapping four times.
 *
 * The checkbox rides along with the difficulty rather than getting a menu entry of its own, because it
 * is the same kind of decision: how much help do you want. It is a `toggle` button, which is a real
 * checkbox to a screen reader (`aria-checked`) and to `Enter`/`Space`, and the box glyph is drawn by
 * the label the way the difficulty rows already draw their ✓.
 */
export function openDifficultyDialog(
  plugin: MVVMPlugin,
  current: Difficulty,
  onPick: (value: Difficulty) => void,
  hint: { value: boolean; onToggle: (on: boolean) => void },
): void {
  const chosen = ref<Difficulty>(current);
  const captureHint = ref<boolean>(hint.value);
  const close = (): void => {
    plugin.modal.closeTop();
  };

  plugin.modal.open(
    () => {
      Panel({ variant: 'surface', radius: 12, padding: 16, width: 334, gap: 10 }, () => {
        Row({ width: 'fill', alignItems: 'center' }, () => {
          Text('难 度', { size: 'lg', name: 'difficultyTitle' });
          Spacer({ flex: true });
          Text('随时可改，下一手生效', { size: 'xs', tone: 'muted' });
        });
        Divider({});
        Column({ width: 'fill', gap: 6 }, () => {
          for (const level of DIFFICULTIES) {
            const preset = DIFFICULTY[level];
            Button(
              () =>
                `${DIFFICULTY_LABEL[level]}　${preset.worlds} 个世界 · 深度 ${preset.depth}${
                  chosen.value === level ? '　✓' : ''
                }`,
              {
                variant: () => (chosen.value === level ? 'primary' : 'secondary'),
                size: 'sm',
                width: 'fill',
                name: `difficulty_${level}`,
                label: `难度 ${DIFFICULTY_LABEL[level]}`,
                onClick: () => {
                  chosen.value = level;
                  onPick(level);
                },
              },
            );
          }
        });
        Divider({});
        Column({ width: 'fill', gap: 4 }, () => {
          Button(() => `${captureHint.value ? '☑' : '☐'}　吃子提示`, {
            toggle: true,
            value: captureHint,
            variant: () => (captureHint.value ? 'primary' : 'secondary'),
            size: 'sm',
            width: 'fill',
            name: 'captureHintToggle',
            label: '吃子提示',
            // The toggle's own label is the state, so the callback is the only place the setting is
            // written — one writer, and the dialog cannot end up disagreeing with the board.
            onValueChange: (on) => hint.onToggle(on),
          });
          Text('我方受威胁的棋子泛红光，敌方泛绿光（被吃后能立刻吃回来的子不算）', {
            size: 'xs',
            tone: 'muted',
            wrap: true,
          });
        });
        Divider({});
        Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
          Text(() => `当前：${DIFFICULTY_LABEL[chosen.value]}`, { size: 'sm', tone: 'muted' });
          Spacer({ flex: true });
          Button('关闭', {
            variant: 'primary',
            size: 'sm',
            width: 96,
            name: 'difficultyClose',
            onClick: close,
          });
        });
      });
    },
    { name: 'difficulty', scrim: 0.6 },
  );
}
