/**
 * 开始界面 — the title screen: 玩法 → 难度 → 开始对局, plus 玩法指引 and 本地战绩.
 *
 * 1.8 reshaped this screen around the one decision that used to be a dialog: **which way to play**.
 * The three modes are cards on the screen itself (标准 / 混斗 / 迷雾), each with a one-line hint and a
 * visible selected state; the primary 开始对局 button goes straight into 定先后 with the selected mode —
 * no intermediate dialog to dismiss. 难度 and 音量 stay one tap away, the difficulty label always
 * showing the current level.
 *
 * Below those sit the two things a returning player needs: 玩法指引 (the three-step tutorial, re-openable
 * at any time) and the local 战绩 strip, whose whole line is a button that opens the detail dialog.
 * On a first visit (no `jieqi.tutorial.v1` flag yet) the tutorial opens by itself after the screen has
 * faded in, once; closing it in any way marks it seen. The acceptance backdoor's `startGame()` closes it
 * programmatically so automation is never blocked by it.
 *
 * The emblem is the same piece the draw spins, turning slowly for ever: the one rule of this game that
 * is not xiangqi is also the one thing that can be shown at a glance from the title screen, before a
 * word of explanation. It is an ordinary Phaser object, so it is positioned *after* the first layout by
 * reading the `Spacer` that reserved its place — the same trick `GameScene` uses to align the board.
 *
 * Phaser reuses the same Scene object on every visit, so `create()` re-reads every stored value (a
 * difficulty changed on the board, a record written by the last match) and resets the transient flags,
 * the emblem slot and the native bridge before building the page again.
 */

import Phaser from 'phaser';
import { computed, ref } from '@phaser-mvvm/core';
import type { Widget } from '@phaser-mvvm/phaser';
import { Button, Column, Panel, Row, Spacer, Stack, Text, render } from '@phaser-mvvm/widgets/compose';

import type { Difficulty } from '../ai';
import { audioDirector, type AudioDirector } from '../audio/AudioDirector';
import { haptics } from '../audio/haptics';
import { MODE_NAME, type GameMode } from '../core/types';
import { installNativeBridge } from '../platform/native';
import { drawCurtain } from '../ui/backdrop';
import {
  MODE_CARD_HINT,
  MODE_HINT,
  openDifficultyDialog,
  openStatsDialog,
  openTutorialDialog,
  openVolumeDialog,
} from '../ui/dialogs';
import { C, DESIGN_HEIGHT, DESIGN_WIDTH, TITLE_STACK } from '../ui/palette';
import { applyRenderScale } from '../ui/render-scale';
import { SpinningPiece } from '../ui/SpinningPiece';
import { buildTextures } from '../ui/textures';
import { announceScreen } from './screen';
import { DIFFICULTY_LABEL } from '../vm/GameViewModel';
import {
  loadCaptureHint,
  loadDifficulty,
  loadMode,
  saveCaptureHint,
  saveDifficulty,
  saveMode,
} from '../vm/prefs';
import {
  MODE_ORDER,
  clearHistory,
  formatSummaryLine,
  loadHistory,
  summarize,
  type GameRecord,
} from '../vm/stats';
import { loadTutorialSeen, saveTutorialSeen } from '../vm/tutorial';

/** Diameter of the emblem, sitting beside the title rather than above the buttons. */
const EMBLEM_DIAMETER = 120;

/** Delay before the first-run tutorial pops up, so it arrives after the screen has faded in. */
const WELCOME_DELAY_MS = 420;

export class StartScene extends Phaser.Scene {
  private audio!: AudioDirector;
  private emblem!: SpinningPiece;
  private emblemSlot: Widget | null = null;

  /** Held as a `ref` so the difficulty button follows the dialog without a rebuild. */
  private readonly difficulty = ref<Difficulty>(loadDifficulty());
  /**
   * 吃子提示, set from the same dialog.
   *
   * Kept here as well as on the board because the two screens share one dialog function: the menu has to
   * be able to open it with the checkbox showing what the board would show, or turning the setting on
   * before the first move would silently do nothing.
   */
  private readonly captureHint = ref<boolean>(loadCaptureHint());
  /**
   * 标准 / 混斗 / 迷雾 — selected in place on this screen and carried into 定先后 → 棋盘.
   *
   * Held here as well as passed down so a returning player sees the mode they last chose, and so the
   * backdoor's `startGame(mode?)` and `selectedMode` read the same state the cards write.
   */
  private readonly mode = ref<GameMode>(loadMode());
  /** The local record, refreshed from storage on every entry to this screen. */
  private readonly history = ref<GameRecord[]>([]);
  private readonly summary = computed(() => summarize(this.history.value));
  /** Set the moment a game is asked for, so a second tap cannot start a second one. */
  private leaving = false;
  /** Mirrors `jieqi.tutorial.v1`; `true` once the tutorial has been closed at least once. */
  private tutorialSeen = false;
  /** True while the tutorial layer opened by this scene is on screen. */
  private tutorialOpen = false;
  /** The pending first-run popup, so leaving early or `dismissTutorial()` can cancel it. */
  private welcomeTimer: Phaser.Time.TimerEvent | null = null;
  /** Cleanup for the native lifecycle bridge installed in `create()`. */
  private detachBridge: (() => void) | null = null;

  constructor() {
    super('start');
  }

  preload(): void {
    this.audio = audioDirector(this);
    this.audio.preload(this);
  }

  create(): void {
    announceScreen('start');
    applyRenderScale(this);
    buildTextures(this);
    this.audio.setBgm('menu');
    this.audio.start(this);
    this.cameras.main.setBackgroundColor(C.backdrop);
    // No moon gate on the title screen: the gate's ring would run behind the title, the emblem and the
    // mode cards. The lacquer wall, gilt frame, wooden console and drifting motes are kept — the
    // content (title + emblem, three cards, controls, record strip) is the only focal point here.
    drawCurtain(this, { gate: false });

    // Phaser reuses the *same* Scene object every time it is started, so nothing set on a previous visit
    // is cleared for free. Re-read every stored value (the board may have changed difficulty; the last
    // match wrote a record) and reset the transient flags.
    this.leaving = false;
    this.emblemSlot = null;
    this.tutorialOpen = false;
    this.welcomeTimer = null;
    this.difficulty.value = loadDifficulty();
    this.captureHint.value = loadCaptureHint();
    this.mode.value = loadMode();
    this.history.value = loadHistory();
    this.tutorialSeen = loadTutorialSeen();

    this.emblem = new SpinningPiece(this, DESIGN_WIDTH / 2, DESIGN_HEIGHT * 0.3, {
      diameter: EMBLEM_DIAMETER,
      facing: 'red',
    }).startIdle();

    this.buildMenu();

    this.events.on(Phaser.Scenes.Events.POST_UPDATE, this.alignEmblem, this);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.events.off(Phaser.Scenes.Events.POST_UPDATE, this.alignEmblem, this);
      this.cancelWelcome();
      this.detachBridge?.();
      this.detachBridge = null;
      this.tutorialOpen = false;
    });

    // Native lifecycle: back closes a dialog if one is up and otherwise lets the app exit; pause/resume
    // hand the mixer to the AudioDirector's own pause()/resume().
    this.detachBridge?.();
    this.detachBridge = installNativeBridge({
      onBack: () => this.handleBack(),
      onPause: () => this.audio.pause(),
      onResume: () => this.audio.resume(),
    });

    if (!this.tutorialSeen) {
      this.welcomeTimer = this.time.delayedCall(WELCOME_DELAY_MS, () => {
        this.welcomeTimer = null;
        if (this.sys.isActive() && !this.leaving) this.openTutorial(true);
      });
    }

    this.cameras.main.fadeIn(300, 0, 0, 0);
  }

  // ---------------------------------------------------------------------------------------------
  // Layout
  // ---------------------------------------------------------------------------------------------

  /** Pins the emblem to the slot the layout reserved. Retries until the first layout has run. */
  private alignEmblem(attempt = 0): void {
    const rect = this.emblemSlot?.appliedRect;
    if (!rect || rect.height <= 0) {
      if (attempt < 60) this.time.delayedCall(16, () => this.alignEmblem(attempt + 1));
      return;
    }
    this.events.off(Phaser.Scenes.Events.POST_UPDATE, this.alignEmblem, this);
    this.emblem.placeAt(rect.x + rect.width / 2, rect.y + rect.height / 2);
  }

  private buildMenu(): void {
    render(this.mvvm, () => {
      // No `gap` on the outer column: flex spacers distribute the leftover height evenly between the
      // five groups, so the screen breathes on a tall phone instead of leaving one hole above the
      // footer, and the footer stays clear of the gilt frame at the bottom.
      Column(
        {
          width: 'fill',
          height: 'fill',
          gap: 0,
          alignItems: 'center',
          padding: { left: 22, right: 22, top: 46, bottom: 40 },
        },
        () => {
          // ---- header: title + emblem ----------------------------------------------------------
          Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
            Column({ gap: 2, grow: 1 }, () => {
              Text('揭 棋', {
                size: 58,
                name: 'menuTitle',
                style: { fontFamily: TITLE_STACK },
              });
              Text('暗子开局 · 翻开方见真章', { size: 'sm', tone: 'muted' });
            });
            // The emblem is a Phaser object, not a widget: this reserves its place in the flow.
            this.emblemSlot = Spacer({
              width: EMBLEM_DIAMETER,
              height: EMBLEM_DIAMETER,
              name: 'emblemSlot',
            });
          });

          Spacer({ flex: true });

          // ---- 玩法: three cards, selected in place -------------------------------------------
          Column({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
            Row({ width: 'fill', alignItems: 'center' }, () => {
              Text('选择玩法', { size: 'sm', tone: 'warning' });
              Spacer({ flex: true });
              Text(() => `当前：${MODE_NAME[this.mode.value]}`, {
                size: 'xs',
                tone: 'muted',
                name: 'modeLabel',
              });
            });
            Row({ width: 'fill', gap: 8, alignItems: 'start' }, () => {
              for (const mode of MODE_ORDER) {
                // Three equal cards: 130 × 3 + 8 × 2 = 406 = the row's inner width. (A `width: 'fill'`
                // button inside a Row would each claim the whole 406 px.)
                Column({ width: 130, gap: 4, alignItems: 'center' }, () => {
                  Button(() => `${MODE_NAME[mode]}${this.mode.value === mode ? ' ✓' : ''}`, {
                    variant: () => (this.mode.value === mode ? 'primary' : 'secondary'),
                    size: 'md',
                    width: 130,
                    name: `modeCard_${mode}`,
                    label: `${MODE_NAME[mode]}玩法`,
                    onClick: () => this.chooseMode(mode),
                  });
                  Text(MODE_CARD_HINT[mode], {
                    size: 'xs',
                    tone: () => (this.mode.value === mode ? 'default' : 'muted'),
                    align: 'center',
                    wrap: true,
                  });
                });
              }
            });
            // A fixed-height slot, so switching modes cannot push the buttons below it around.
            Stack({ width: 'fill', height: 46 }, () => {
              Text(() => MODE_HINT[this.mode.value], {
                size: 'xs',
                tone: 'muted',
                wrap: true,
                align: 'center',
                name: 'modeDetail',
              });
            });
          });

          Spacer({ flex: true });

          // ---- primary action + settings + guide ------------------------------------------------
          Column({ width: 'fill', gap: 9, alignItems: 'center' }, () => {
            Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
              Button('开始对局', {
                variant: 'primary',
                size: 'lg',
                grow: 1,
                name: 'startButton',
                label: '开始对局',
                onClick: () => this.beginGame(),
              });
              Button('联机对战', {
                variant: 'secondary',
                size: 'lg',
                width: 118,
                name: 'onlineButton',
                label: '联机对战（局域网或蓝牙）',
                onClick: () => this.openOnlineLobby(),
              });
            });

            Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
              Button(() => `难度设置 · ${DIFFICULTY_LABEL[this.difficulty.value]}`, {
                variant: 'secondary',
                size: 'md',
                grow: 1,
                name: 'menuDifficultyButton',
                onClick: () => this.openDifficulty(),
              });
              Button('音量设置', {
                variant: 'secondary',
                size: 'md',
                width: 116,
                name: 'menuVolumeButton',
                onClick: () => this.openVolume(),
              });
            });

            Button('玩法指引 · 三步上手', {
              variant: 'secondary',
              size: 'md',
              width: 'fill',
              name: 'tutorialButton',
              onClick: () => this.openTutorial(false),
            });
          });

          Spacer({ flex: true });

          // ---- local record strip ----------------------------------------------------------------
          Panel(
            {
              name: 'statsSummary',
              variant: 'surfaceAlt',
              radius: 10,
              padding: { left: 10, right: 10, top: 7, bottom: 7 },
              width: 'fill',
              gap: 4,
            },
            () => {
              Row({ width: 'fill', alignItems: 'center' }, () => {
                Text('本地战绩', { size: 'xs', tone: 'muted' });
                Spacer({ flex: true });
                Text(() => `最长连胜 ${this.summary.value.bestStreak}`, {
                  size: 'xs',
                  tone: 'muted',
                });
              });
              Button(() => `${formatSummaryLine(this.summary.value)} ›`, {
                variant: 'ghost',
                size: 'sm',
                width: 'fill',
                name: 'statsButton',
                label: '查看本地战绩',
                onClick: () => this.openStats(),
              });
            },
          );

          Spacer({ flex: true });

          // ---- footer: two short lines, clear of the bottom frame ---------------------------------
          Column({ width: 'fill', gap: 3, alignItems: 'center' }, () => {
            Text('抽子定先后 · 停于帅面执红先行，停于将面执黑后行', {
              size: 'xs',
              tone: 'muted',
              align: 'center',
              wrap: true,
            });
            Text('红先黑后 · 人机对弈', { size: 'xs', tone: 'muted', align: 'center' });
          });
        },
      );
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Native lifecycle / back
  // ---------------------------------------------------------------------------------------------

  /**
   * Back on the title screen: a dialog gets first refusal (the top layer is closed and the press is
   * consumed); with nothing open the scene declines so the Android bridge can exit the app.
   */
  private handleBack(): boolean {
    if (this.mvvm.modal.depth > 0) {
      this.mvvm.modal.closeTop();
      return true;
    }
    if (this.leaving) return true;
    return false;
  }

  private cancelWelcome(): void {
    this.welcomeTimer?.remove(false);
    this.welcomeTimer = null;
  }

  // ---------------------------------------------------------------------------------------------
  // Menu actions
  // ---------------------------------------------------------------------------------------------

  /** Selecting a card only changes the selection — 开始对局 is still the one way in. */
  private chooseMode(mode: GameMode): void {
    if (this.leaving) return;
    if (this.mode.value === mode) return;
    this.mode.value = mode;
    saveMode(mode);
    this.audio.play('pick');
    haptics.pulse('selection');
  }

  /**
   * 开始对局 — hands over to 定先后 with the mode selected on this screen.
   *
   * `mode` short-circuits the selection and is what the acceptance backdoor drives: a run that wants a
   * 混斗 board should not have to click a card first. Unlike 1.7 this never opens the 玩法 dialog; the
   * cards *are* the choice.
   */
  beginGame(mode?: GameMode): void {
    if (this.leaving) return;
    this.audio.play('click');
    haptics.pulse('light');
    if (mode && mode !== this.mode.value) {
      this.mode.value = mode;
      saveMode(mode);
    }
    this.startWith(this.mode.value);
  }

  /** 联机对战 — hand over to the LAN / Bluetooth lobby. */
  openOnlineLobby(): void {
    if (this.leaving) return;
    this.leaving = true;
    this.cancelWelcome();
    this.audio.play('click');
    haptics.pulse('light');
    this.cameras.main.fadeOut(240, 0, 0, 0);
    this.cameras.main.once(Phaser.Cameras.Scene2D.Events.FADE_OUT_COMPLETE, () => {
      this.scene.start('lobby');
    });
  }

  /** The hand-over itself: fade, then 定先后 with the selected mode riding along. */
  private startWith(mode: GameMode): void {
    if (this.leaving) return;
    this.leaving = true;
    this.cancelWelcome();
    this.cameras.main.fadeOut(240, 0, 0, 0);
    this.cameras.main.once(Phaser.Cameras.Scene2D.Events.FADE_OUT_COMPLETE, () => {
      this.scene.start('draw', { mode });
    });
  }

  openDifficulty(): void {
    this.audio.play('click');
    openDifficultyDialog(
      this.mvvm,
      this.difficulty.value,
      (value) => {
        this.difficulty.value = value;
        saveDifficulty(value);
        this.audio.play('pick');
      },
      {
        value: this.captureHint.value,
        onToggle: (on) => {
          this.captureHint.value = on;
          saveCaptureHint(on);
          this.audio.play('pick');
        },
      },
    );
  }

  /** 音量设置 — the shared mixer, which is where the two channels' values are shown and set. */
  openVolume(): void {
    this.audio.play('click');
    openVolumeDialog(this.mvvm, this.audio);
  }

  /** 玩法指引 — the same three-step dialog the first visit opens by itself. */
  openTutorial(auto = false): void {
    if (this.leaving) return;
    this.cancelWelcome();
    if (!auto) this.audio.play('click');
    this.tutorialOpen = true;
    openTutorialDialog(this.mvvm, {
      onStart: () => {
        // The dialog has already closed itself (marking the tutorial seen through onClose).
        this.beginGame();
      },
      onClose: () => {
        this.tutorialOpen = false;
        this.tutorialSeen = true;
        saveTutorialSeen(true);
      },
    });
  }

  /** 本地战绩 — detail dialog over the snapshot this screen is showing. */
  openStats(): void {
    if (this.leaving) return;
    this.audio.play('click');
    openStatsDialog(this.mvvm, this.history.value, {
      onClear: () => {
        clearHistory();
        this.history.value = [];
      },
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Probes for the acceptance backdoor
  // ---------------------------------------------------------------------------------------------

  /**
   * Closes the tutorial if it is showing (or cancels its pending first-run popup) and marks it seen,
   * without starting a match. This is what `__JIEQI__.startGame()` calls before pressing 开始对局, so a
   * fresh localStorage profile never blocks automation. Returns whether a tutorial layer was closing.
   */
  dismissTutorial(): boolean {
    const wasOpen = this.tutorialOpen;
    this.cancelWelcome();
    this.mvvm.modal.closeAll();
    this.tutorialOpen = false;
    if (!this.tutorialSeen) {
      this.tutorialSeen = true;
      saveTutorialSeen(true);
    }
    return wasOpen;
  }

  /** Closes every open dialog layer (used by the backdoor before a scripted start). */
  closeModals(): void {
    this.mvvm.modal.closeAll();
  }

  /** True while a tutorial layer opened by this scene is up. */
  get isTutorialOpen(): boolean {
    return this.tutorialOpen;
  }

  /** The tutorial-seen flag as this screen last read/wrote it. */
  get tutorialSeenFlag(): boolean {
    return this.tutorialSeen;
  }

  /** The local record this screen is showing — what the backdoor's `stats()` reads off the menu. */
  get statsSnapshot(): { summary: ReturnType<typeof summarize>; history: GameRecord[] } {
    return { summary: this.summary.value, history: [...this.history.value] };
  }

  /** The level the menu is currently set to — what the difficulty entry reads back. */
  get selectedDifficulty(): Difficulty {
    return this.difficulty.value;
  }

  setDifficulty(value: Difficulty): void {
    this.difficulty.value = value;
    saveDifficulty(value);
  }

  /** 吃子提示 as the menu sees it — the same value the board will come up with. */
  get captureHintSetting(): boolean {
    return this.captureHint.value;
  }

  setCaptureHintSetting(on: boolean): void {
    this.captureHint.value = on;
    saveCaptureHint(on);
  }

  /** 标准 / 混斗 / 迷雾 as the menu is set to — what the next 开始对局 will deal. */
  get selectedMode(): GameMode {
    return this.mode.value;
  }

  setMode(value: GameMode): void {
    this.mode.value = value;
    saveMode(value);
  }

  /** True once 开始游戏 has been pressed and the scene is on its way out. */
  get isLeaving(): boolean {
    return this.leaving;
  }
}
