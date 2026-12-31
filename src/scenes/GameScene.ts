/**
 * The game scene: it owns the rules, the board view, the HUD and the turn loop.
 *
 * The split it enforces is the one phaser-mvvm recommends — **the HUD is MVVM, the board is Phaser**.
 * State lives in a `JieqiGame` and a `GameViewModel`; the board is a `BoardView` of ordinary game
 * objects; the panels, buttons and move log are composables reading the ViewModel's `ref`s.
 *
 * ## Which side is which
 *
 * The player's colour is **not** fixed: the 定先后 draw (`DrawScene`) hands it in as `init` data, and
 * everything here is written against `vm.player` / `vm.ai` rather than against 红 and 黑. The one thing
 * that *is* fixed is the turn order (红先黑后), so when the player draws 将 the AI opens and this scene
 * plays its first move as soon as the board has been dealt.
 */

import Phaser from 'phaser';
import type { Widget } from '@phaser-mvvm/phaser';
import type { ScrollView } from '@phaser-mvvm/widgets';
import {
  Button,
  Column,
  Image,
  List,
  Panel,
  Rect,
  Row,
  Scroll,
  Spacer,
  Stack,
  Text,
  render,
} from '@phaser-mvvm/widgets/compose';

import { DIFFICULTY, chooseMoveGame, type Difficulty, type ScoredMove } from '../ai';
import { audioDirector, type AudioDirector } from '../audio/AudioDirector';
import { haptics } from '../audio/haptics';
import type { Board } from '../core/board';
import { hangingSquares, landsHangingAs } from '../core/danger';
import { generateMoves, isKingSafeAfter, isSquareAttacked } from '../core/moves';
import { JieqiGame, type DuelInfo, type GameResult, type MoveEvent } from '../core/rules';
import { randomSeed } from '../core/rng';
import {
  COLOR_NAME,
  FIRST_MOVER,
  type Color,
  type GameMode,
  type Move,
  KIND_NAME,
  MODE_NAME,
} from '../core/types';
import { foggedBoardFor, visibleSquares } from '../core/vision';
import { installNativeBridge } from '../platform/native';
import { NetError, type OnlineSession, type SessionListener } from '../net/session';
import { visiblePliesFor } from '../net/shadow';
import { BoardView, type BoardCue, type DangerMark } from '../ui/BoardView';
import { drawGameBackdrop } from '../ui/backdrop';
import { CircleButton } from '../ui/CircleButton';
import {
  openDifficultyDialog,
  openModeHelpDialog,
  openResultDialog,
  openVolumeDialog,
} from '../ui/dialogs';
import { banner, petalFall, screenWash, withTimeout } from '../ui/fx';
import { BOARD_HEIGHT, BOARD_WIDTH, C, DESIGN_WIDTH, HUD_TOP_HEIGHT } from '../ui/palette';
import { applyRenderScale } from '../ui/render-scale';
import { CHIP_DISPLAY, TEX, buildTextures, chipTexture } from '../ui/textures';
import { DIFFICULTY_LABEL, GameViewModel } from '../vm/GameViewModel';
import { loadCaptureHint, loadDifficulty, saveCaptureHint, saveDifficulty } from '../vm/prefs';
import {
  REPLAY_PERSPECTIVES,
  REPLAY_PERSPECTIVE_NAME,
  ReplayTrack,
  type ReplayPerspective,
} from '../vm/replay';
import { announceScreen } from './screen';
import {
  captureLabel,
  mixedTrayChips,
  trayChips,
  visibleTrayEvents,
  type CapturedChip,
} from '../vm/tray';
import {
  makeRecord,
  newGameId,
  outcomeFor,
  recordMatch,
  summarize,
  type StatsSummary,
} from '../vm/stats';

/** What the draw screen hands the board. Absent when a scene is started directly (tests, backdoor). */
export interface GameSceneData {
  /** The colour the player drew. Defaults to 红, which is also who moves first. */
  player?: Color;
  /** 标准 / 混斗 / 迷雾, chosen at the menu. Defaults to 标准. */
  mode?: GameMode;
  /** 联机对局：大厅交接来的会话；缺省为人机对局。 */
  online?: OnlineSession | null;
}

/**
 * Where one match is in its life:
 *  - `playing`  — moves are being made (or the AI is thinking);
 *  - `ending`   — the result is known, the banner + reveal are still playing;
 *  - `result`   — the settlement panel is open (棋盘已静默，`settled` 为 true);
 *  - `review`   — 复盘：结算面板关着，终局棋盘 / 棋谱可看，棋盘不可操作、不触发 AI 与音效;
 *  - `leaving`  — fading out to 定先后 or the menu; further button presses are ignored.
 */
type MatchPhase = 'playing' | 'ending' | 'result' | 'review' | 'leaving';

/**
 * Height of the top HUD block in 1.8. The palette's `HUD_TOP_HEIGHT` (148) was sized for 30 px
 * buttons; the 1.8 touch targets are 44+, so the top block is trimmed to 132 and the board simply
 * follows its reserved slot (it is aligned to the slot's `appliedRect`, not to this constant).
 */
const TOP_BAR_HEIGHT = 132;
/** Horizontal padding shared by the bottom HUD block and its thinking-progress bar. */
const BOTTOM_PAD_X = 10;
const PROGRESS_BAR_WIDTH = DESIGN_WIDTH - BOTTOM_PAD_X * 2;

/** Debug names of the three perspective chips, in the order {@link REPLAY_PERSPECTIVES} lays them out. */
const REPLAY_CHIP_NAME: Readonly<Record<ReplayPerspective, string>> = {
  red: 'replayRed',
  black: 'replayBlack',
  full: 'replayFull',
};

/** Milliseconds between automatic steps while 播放 is running. */
const REPLAY_STEP_MS = 850;

export class GameScene extends Phaser.Scene {
  readonly vm = new GameViewModel();

  /** Music and sound effects. The one shared director, attached in `preload()`. */
  private audio!: AudioDirector;

  /** The match. Named `jieqi` because `Scene` already owns a `game` — the Phaser one. */
  private jieqi!: JieqiGame;
  private board!: BoardView;
  private boardSlot: Widget | null = null;
  private selected: number | null = null;
  private legalForSelected: Move[] = [];
  /** Squares where the selected piece's move would expose its own general (送将) — shown as red X's. */
  private sendsCheck: ReadonlySet<number> = new Set();
  private busyDepth = 0;
  private aiNonce = 0;
  /** `this.time.now` of the last refusal banner (禁止循环追棋 / 禁止立即吃将 / 送将), so a run of taps does not stack them. */
  private lastRefusalAt = -Infinity;
  /**
   * 迷雾: the player's vision on the current position, or an empty set outside fog mode.
   *
   * Refreshed by {@link applyFog} the moment a position changes, so the status line, the move log
   * and the check announcements can all ask "could the player see this?" without recomputing.
   */
  private fogVisible: ReadonlySet<number> = new Set();
  /**
   * 迷雾: whether each ply's move was visible to the player when it was played. The move log shows
   * only what the player actually saw, so an AI move played in fog leaves no trace in the log.
   */
  private visiblePlies: boolean[] = [];

  // ---- 1.8: match lifecycle, local record, hint overlay, native bridge -------------------------
  private phase: MatchPhase = 'playing';
  /**
   * Bumped whenever the current match is abandoned or replaced. Async work (a move animation, an AI
   * search, an undo) captures it up front and bails at its next await when it no longer matches — so
   * leaving the board mid-search, or re-dealing from the backdoor, can never let stale work write to
   * the new match or touch a destroyed board.
   */
  private matchEpoch = 0;
  /** True once this match has been written to the local record — the guarantee of "one game, one row". */
  private recorded = false;
  /** The record as it stood after this match was written (the result panel reads it back). */
  private lastStats: StatsSummary | null = null;
  private lastRecordSaved = false;
  /** Guards 再来一局 / 返回菜单 / 新局 against a second tap while the scene is fading out. */
  private leavingBoard = false;
  /** Active-time clock: accumulated ms of earlier foreground segments + the segment start (0 = stopped). */
  private clockAccumMs = 0;
  private clockStartedAt = 0;
  /** The gold hint arrow drawn above the board, and its pulse tween. */
  private hintArrow: Phaser.GameObjects.Graphics | null = null;
  private hintTween: Phaser.Tweens.Tween | null = null;
  /** Cleanup for the native lifecycle bridge installed in `create()`. */
  private detachBridge: (() => void) | null = null;
  // ---- 1.9: 复盘回放 ---------------------------------------------------------------------------
  /**
   * The board as it stood before this match's first move. The replay timeline is rebuilt from this
   * snapshot plus the move events when 复盘 opens, so every step is the exact position that was played.
   */
  private replayInitial: Board | null = null;
  private replayTrack: ReplayTrack | null = null;
  /** The 播放 ticker; non-null exactly while auto-advance is running. */
  private replayTimer: Phaser.Time.TimerEvent | null = null;
  /** The move log's ScrollView (built in {@link buildBottom}); 复盘 keeps it following the current step. */
  private logScroll: ScrollView | null = null;
  // ---- 1.10: 联机对战 --------------------------------------------------------------------------
  /** The live online session; null in local / AI matches. */
  private online: OnlineSession | null = null;
  /** Serialises authoritative online animations, late resyncs and terminal events. */
  private onlineChain: Promise<void> = Promise.resolve();

  constructor() {
    super('game');
  }

  /** Takes the drawn colour from the draw screen before anything is built. */
  init(data: GameSceneData = {}): void {
    this.online = data.online ?? null;
    this.vm.setOnline(this.online ? this.online.link : null);
    this.vm.setPlayer(data.player ?? this.online?.myColor ?? FIRST_MOVER);
    this.vm.mode.value = data.mode ?? this.online?.mode ?? 'standard';
    this.onlineChain = Promise.resolve();
    this.vm.awaitingHost.value = false;
    this.vm.difficulty.value = loadDifficulty();
    this.vm.captureHint.value = loadCaptureHint();
    // A scene that was left mid-move comes back with the previous match's bookkeeping still in place —
    // Phaser restarts the same object rather than building a new one. `busyDepth` is the dangerous one:
    // left above zero, the board would come back up permanently locked.
    this.busyDepth = 0;
    this.selected = null;
    this.legalForSelected = [];
    this.sendsCheck = new Set();
    this.aiNonce = 0;
    this.lastRefusalAt = -Infinity;
    this.visiblePlies = [];
    this.fogVisible = new Set();
    this.phase = 'playing';
    this.matchEpoch += 1;
    this.recorded = false;
    this.lastStats = null;
    this.lastRecordSaved = false;
    this.leavingBoard = false;
    this.clockAccumMs = 0;
    this.clockStartedAt = 0;
    this.hintArrow = null;
    this.hintTween = null;
    this.replayInitial = null;
    this.replayTrack = null;
    this.replayTimer = null;
    this.logScroll = null;
  }

  /** Queues the soundtrack. The board art needs no loading — it is baked from code in `create()`. */
  preload(): void {
    this.audio = audioDirector(this);
    this.audio.preload(this);
  }

  create(): void {
    announceScreen('game');
    applyRenderScale(this);
    buildTextures(this);
    // The board runs the original game track; the menu track was playing up to here.
    this.audio.setBgm('game');
    this.audio.start(this);
    this.cameras.main.setBackgroundColor(C.backdrop);
    // 1.8 backdrop: lacquered desk, warm pool behind the board, corner 回纹 and slow gold motes.
    // Added before the board / HUD so it sits behind them at depth -20.
    drawGameBackdrop(this);

    // Placed properly once the HUD says where its slot ended up (see `alignBoard`), so it lines up on
    // a notched phone as well as on a desktop browser that reports no insets at all.
    this.board = new BoardView(this, (DESIGN_WIDTH - BOARD_WIDTH) / 2, HUD_TOP_HEIGHT, {
      onSquare: (square) => this.onSquare(square),
      // The board says *when*; the scene decides what that sounds like.
      onCue: (cue: BoardCue) => this.audio.play(cue),
      // Your own army is always the one at the bottom of the screen: draw the board from black's side
      // when the draw handed the player 将. The engine's coordinates do not move — only the picture.
      flipped: this.player === 'black',
    });

    this.buildHud();
    this.events.on(Phaser.Scenes.Events.POST_UPDATE, this.alignBoard, this);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.events.off(Phaser.Scenes.Events.POST_UPDATE, this.alignBoard, this);
      this.clearHintArrow();
      this.pauseReplay();
      this.detachBridge?.();
      this.detachBridge = null;
      if (this.online) {
        this.online.setListener(null);
        // leaveBoard() clears `online` itself before handing off; anything still set here was cut
        // short (backdoor scene switch, OS teardown) and must not leave the peer hanging.
        if (this.phase !== 'leaving') void this.online.leave('scene-closed');
      }
    });

    // Android back / foreground lifecycle. Back is routed to the modal stack first (see handleBack):
    // dialog → selection → review → exit confirmation, in that order.
    this.detachBridge?.();
    this.detachBridge = installNativeBridge({
      onBack: () => this.handleBack(),
      onPause: () => this.onAppPause(),
      onResume: () => this.onAppResume(),
    });

    if (this.online) this.online.setListener(this.onlineListener());
    void this.startNewGame(randomSeed());
  }

  /**
   * Wraps a button's handler so every activation clicks, whatever produced it.
   *
   * Phaser-mvvm routes a pointer tap, `Enter`/`Space` and a gamepad button through the same
   * `onActivate`, so wrapping `onClick` covers all four input paths with one line at each call site.
   */
  private tap(run: () => void): () => void {
    return () => {
      this.audio.play('click');
      haptics.pulse('light');
      run();
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Layout
  // ---------------------------------------------------------------------------------------------

  /** Pins the board to the rect the HUD reserved for it. Retries until the first layout has run. */
  private alignBoard(attempt = 0): void {
    const rect = this.boardSlot?.appliedRect;
    if (!rect || rect.height <= 0) {
      if (attempt < 60) this.time.delayedCall(16, () => this.alignBoard(attempt + 1));
      return;
    }
    this.events.off(Phaser.Scenes.Events.POST_UPDATE, this.alignBoard, this);
    this.board.root.setPosition(rect.x + (rect.width - BOARD_WIDTH) / 2, rect.y);
  }

  private buildHud(): void {
    const vm = this.vm;
    render(this.mvvm, () => {
      Column({ width: 'fill', height: 'fill', gap: 0 }, () => {
        this.buildTopBar(vm);
        this.boardSlot = Spacer({ width: 'fill', height: BOARD_HEIGHT, name: 'boardSlot' });
        this.buildBottom(vm);
      });
    });
  }

  /**
   * A captured-piece tray: a row of chips, never a line of text.
   *
   * Each chip is a small disc, so a tray reads as "these pieces are off the board" at a glance rather
   * than as a string of characters to decode. What the chip shows is decided upstream in
   * {@link trayOf}, because only the rules layer knows who is allowed to see what.
   */
  private trayStrip(items: () => CapturedChip[], name: string, emptyLabel: string): void {
    List(
      {
        items,
        key: (chip) => chip.key,
        width: 'fill',
        height: CHIP_DISPLAY,
        gap: 2,
        container: { direction: 'horizontal', alignItems: 'center' },
        name,
        empty: () => {
          Row({ width: 'fill', height: CHIP_DISPLAY, alignItems: 'center' }, () => {
            Text(emptyLabel, { size: 'xs', tone: 'muted' });
          });
        },
      },
      (chip) => {
        Stack({ width: CHIP_DISPLAY, height: CHIP_DISPLAY }, () => {
          Image({
            texture: chip.kind
              ? chipTexture(chip.color, chip.kind, chip.dimmed)
              : TEX.chipBack,
            width: CHIP_DISPLAY,
            height: CHIP_DISPLAY,
          });
        });
      },
    );
  }

  /** Title, difficulty, volume, and the opponent's panel. */
  private buildTopBar(vm: GameViewModel): void {
    Column(
      {
        width: 'fill',
        height: TOP_BAR_HEIGHT,
        gap: 5,
        padding: { left: 12, right: 12, top: 6, bottom: 5 },
      },
      () => {
        // 对局进行时：标题行 + 对手面板。复盘时让位给回放控制条，两者同高，棋盘不会跳动。
        Column(
          {
            width: 'fill',
            height: 'fill',
            gap: 5,
            visible: () => !vm.reviewing.value,
            name: 'playHeader',
          },
          () => {
            Row({ width: 'fill', alignItems: 'center', gap: 6 }, () => {
              Text('揭 棋', { size: 'lg', name: 'title' });
              // 混斗 / 迷雾 change what a 暗子 *is* or what you can see, so the board says which game this
              // is rather than leaving the player to work it out from the pieces.
              Text(() => vm.modeBadge.value, { size: 'xs', tone: 'muted', name: 'modeBadge' });
              Spacer({ flex: true });
              // 难度 / 音量 stay one tap away; the difficulty button always shows the current level.
              Button(() => DIFFICULTY_LABEL[vm.difficulty.value], {
                size: 'sm',
                variant: 'secondary',
                width: 86,
                name: 'difficultyButton',
                label: '难度设置',
                visible: () => !vm.online.value,
                onClick: this.tap(() => this.openDifficultyDialog()),
              });
              Text(() => vm.onlineLabel.value, {
                size: 'xs',
                tone: 'muted',
                width: 86,
                align: 'center',
                name: 'onlineBadge',
                visible: () => vm.online.value,
              });
              Button(() => (this.audio.muted ? '静音' : '音量'), {
                size: 'sm',
                variant: 'secondary',
                width: 86,
                name: 'volumeButton',
                label: '音量设置',
                onClick: this.tap(() => this.openVolumeDialog()),
              });
            });

            Panel(
              {
                variant: 'surface',
                radius: 10,
                padding: { left: 10, right: 10, top: 3, bottom: 3 },
                width: 'fill',
                height: 'fill',
                gap: 2,
              },
              () => {
                Row({ width: 'fill', alignItems: 'center', gap: 6 }, () => {
                  // The avatar follows the drawn colour: the computer is 红 whenever the player is 黑.
                  Image({
                    texture: () => (vm.ai.value === 'red' ? TEX.discRed : TEX.discBlack),
                    width: 24,
                    height: 24,
                    name: 'aiAvatar',
                  });
                  Text(() => vm.aiName.value, { size: 'md', name: 'aiName' });
                  Spacer({ flex: true });
                  Text(() => vm.aiTrayLabel.value, { size: 'xs', tone: 'muted' });
                });
                this.trayStrip(() => vm.aiTray.value, 'aiTray', '暂无吃子');
              },
            );
          },
        );
        // 复盘回放控制条：视角切换 + 上一步/播放/下一步 + 当前着法说明。
        Column(
          {
            width: 'fill',
            height: 'fill',
            gap: 5,
            visible: () => vm.reviewing.value,
            name: 'replayHeader',
          },
          () => this.buildReplayHeader(vm),
        );
      },
    );
  }

  /**
   * 复盘回放的顶部控制条 (1.9): the three perspective chips, the transport buttons and a caption
   * describing the move on screen. Lives in the slot the 对手面板 occupies during play, so folding
   * the settlement panel into 复盘 swaps the header in place and the board never moves.
   */
  private buildReplayHeader(vm: GameViewModel): void {
    Row({ width: 'fill', height: 44, gap: 6, alignItems: 'center' }, () => {
      for (const perspective of REPLAY_PERSPECTIVES) {
        Button(REPLAY_PERSPECTIVE_NAME[perspective], {
          variant: () => (vm.replayPerspective.value === perspective ? 'primary' : 'secondary'),
          size: 'sm',
          height: 44,
          grow: 1,
          name: REPLAY_CHIP_NAME[perspective],
          label: `${REPLAY_PERSPECTIVE_NAME[perspective]}视角`,
          onClick: this.tap(() => this.setReplayPerspective(perspective)),
        });
      }
      Text(() => vm.replayCounter.value, {
        size: 'xs',
        tone: 'muted',
        width: 96,
        align: 'center',
        name: 'replayCounter',
      });
    });
    Row({ width: 'fill', height: 46, gap: 4, alignItems: 'center' }, () => {
      Button('开局', {
        variant: 'secondary',
        size: 'sm',
        height: 46,
        grow: 1,
        name: 'replayStart',
        label: '回到开局',
        disabled: () => vm.replayAtStart.value,
        onClick: this.tap(() => this.replayJumpTo(0)),
      });
      Button('上一步', {
        variant: 'secondary',
        size: 'sm',
        height: 46,
        grow: 1,
        name: 'replayPrev',
        label: '上一步',
        disabled: () => vm.replayAtStart.value,
        onClick: this.tap(() => this.replayStepBy(-1)),
      });
      Button(() => vm.replayPlayLabel.value, {
        variant: 'primary',
        size: 'sm',
        height: 46,
        width: 96,
        name: 'replayPlay',
        label: '播放或暂停复盘',
        // A match resigned before its first move has no timeline to play; the transport starts disabled.
        disabled: () => vm.replayTotal.value <= 0,
        onClick: this.tap(() => this.toggleReplayPlay()),
      });
      Button('下一步', {
        variant: 'secondary',
        size: 'sm',
        height: 46,
        grow: 1,
        name: 'replayNext',
        label: '下一步',
        disabled: () => vm.replayAtEnd.value,
        onClick: this.tap(() => this.replayStepBy(1)),
      });
      Button('终局', {
        variant: 'secondary',
        size: 'sm',
        height: 46,
        grow: 1,
        name: 'replayEnd',
        label: '跳到终局',
        disabled: () => vm.replayAtEnd.value,
        onClick: this.tap(() => this.replayJumpTo(this.vm.replayTotal.value)),
      });
    });
    Text(() => vm.replayCaption.value, {
      size: 'xs',
      tone: 'muted',
      name: 'replayCaption',
      width: 'fill',
      height: 20,
      maxLines: 1,
      ellipsis: true,
    });
  }

  private buildBottom(vm: GameViewModel): void {
    Column(
      {
        width: 'fill',
        height: 'fill',
        gap: 4,
        padding: { left: BOTTOM_PAD_X, right: BOTTOM_PAD_X, top: 3, bottom: 5 },
      },
      () => {
        // ---- turn / thinking banner with visible progress --------------------------------------
        Column(
          {
            width: 'fill',
            gap: 2,
            name: 'turnBanner',
            visible: () => !vm.reviewing.value,
          },
          () => {
          Row({ width: 'fill', alignItems: 'center', gap: 6 }, () => {
            Text(() => (vm.thinking.value ? '◐' : vm.finished.value ? '◆' : '●'), {
              size: 'xs',
              tone: () => (vm.thinking.value ? 'warning' : vm.finished.value ? 'muted' : 'success'),
              name: 'turnDot',
            });
            Text(() => vm.turnHeadline.value, {
              size: 'sm',
              tone: () => (vm.thinking.value ? 'warning' : vm.finished.value ? 'muted' : 'success'),
              name: 'turnHeadline',
            });
            Spacer({ flex: true });
            // 思考中 42% / 红方行棋 / 对局结束 — the percentage lives here, beside the bar it describes.
            Text(() => vm.thinkingText.value, {
              size: 'xs',
              tone: () => (vm.thinking.value ? 'warning' : 'muted'),
              name: 'thinkingLabel',
            });
          });
          Row({ width: 'fill', height: 6, gap: 0, alignItems: 'center' }, () => {
            // The fill follows `thinkingProgress` while the computer searches. When it is the player's
            // turn the bar is full and jade (something is expected of *you*); when the match is over
            // it is a dim gold. Widths are reactive layout slots — no per-frame redraw code.
            Rect({
              width: () => {
                const fraction = vm.thinking.value
                  ? Math.min(1, Math.max(0, vm.thinkingProgress.value))
                  : 1;
                return Math.max(vm.thinking.value ? 6 : 0, Math.round(PROGRESS_BAR_WIDTH * fraction));
              },
              height: 6,
              color: C.gold,
              alpha: 0.95,
              name: 'thinkingProgressFill',
            });
            Rect({ height: 6, grow: 1, color: C.woodDeep, alpha: 0.85, name: 'thinkingProgressTrack' });
          });
          },
        );

        // ---- the player's panel: identity, tray, status line -----------------------------------
        Panel(
          {
            variant: 'surfaceAlt',
            radius: 10,
            padding: { left: 10, right: 10, top: 3, bottom: 4 },
            width: 'fill',
            gap: 1,
            visible: () => !vm.reviewing.value,
          },
          () => {
            Row({ width: 'fill', alignItems: 'center', gap: 6 }, () => {
              Image({
                texture: () => (vm.player.value === 'red' ? TEX.discRed : TEX.discBlack),
                width: 24,
                height: 24,
                name: 'playerAvatar',
              });
              Text(() => vm.playerName.value, { size: 'md', name: 'playerName' });
              Text(() => vm.seatLabel.value, { size: 'xs', tone: 'muted', name: 'seatLabel' });
              Spacer({ flex: true });
              Text(() => vm.playerTrayLabel.value, { size: 'xs', tone: 'muted' });
            });
            this.trayStrip(() => vm.playerTray.value, 'playerTray', '暂无吃子');
            // Two lines are reserved so a long refusal / hint line never shifts the log panel below.
            Text(() => vm.status.value, {
              size: 'sm',
              tone: 'muted',
              name: 'statusLabel',
              maxLines: 2,
              ellipsis: true,
              height: 38,
            });
          },
        );

        // ---- action row: ≥44 px targets; in review the left group becomes 「查看结算」 ------------
        Row({ width: 'fill', gap: 5, alignItems: 'center' }, () => {
          Button('悔棋', {
            variant: 'secondary',
            size: 'sm',
            height: 46,
            grow: 1,
            name: 'undoButton',
            // 复盘态 / 联机：这三枚不可用，让位给整行的「查看结算」，不再留三块灰按钮占位。
            visible: () => !vm.reviewing.value && !vm.online.value,
            disabled: () => !vm.canUndo.value,
            onClick: this.tap(() => void this.undo()),
          });
          Button('提示', {
            variant: 'secondary',
            size: 'sm',
            height: 46,
            grow: 1,
            name: 'hintButton',
            visible: () => !vm.reviewing.value && !vm.online.value,
            disabled: () => !vm.canAct.value,
            onClick: this.tap(() => void this.showHint()),
          });
          Button('认输', {
            variant: 'danger',
            size: 'sm',
            height: 46,
            grow: 1,
            name: 'resignButton',
            visible: () => !vm.reviewing.value,
            disabled: () => vm.finished.value || vm.awaitingHost.value,
            onClick: this.tap(() => this.confirm('认输', '确定要认输吗？', () => this.resign())),
          });
          // 复盘态入口：关上结算面板之后回来看终局棋盘；一键重新打开结算。
          Button('查看结算', {
            variant: 'primary',
            size: 'sm',
            height: 46,
            grow: 1,
            name: 'resultButton',
            label: '查看结算',
            visible: () => vm.reviewing.value,
            onClick: this.tap(() => this.openResult()),
          });
          Spacer({ width: 4 });
          // 玩法介绍 — one tap from the board in every mode: the ？ explains the current mode's rules.
          // A circle base (not a ghost glyph) so it reads as one of the action buttons in this row.
          CircleButton('？', {
            size: 'sm',
            width: 46,
            height: 46,
            name: 'helpButton',
            label: '玩法介绍',
            onClick: this.tap(() => this.openModeHelp()),
          });
          Button('菜单', {
            variant: 'secondary',
            size: 'sm',
            height: 46,
            width: 62,
            name: 'menuButton',
            onClick: this.tap(() =>
              this.confirm(
                '回到菜单',
                this.vm.online.value
                  ? '当前联机对局将结束并断开连接（按认输处理），回到开始界面。'
                  : '当前对局将结束，回到开始界面。',
                () => this.backToMenu(),
              ),
            ),
          });
          Button('新局', {
            variant: 'primary',
            size: 'sm',
            height: 46,
            width: 62,
            name: 'newGameButton',
            visible: () => !vm.online.value,
            onClick: this.tap(() =>
              // Says which game is being re-dealt: 新局 keeps the mode, so a player who wants to go
              // back to 标准 has to leave through 菜单.
              this.confirm(
                '重新定先后',
                `当前对局将结束，重新抽子决定执子方（玩法保持：${this.vm.modeLabel.value}）。`,
                () => this.redraw(),
              ),
            ),
          });
        });

        // ---- move log: round numbers, colour tags, latest move highlighted ----------------------
        Panel(
          {
            variant: 'surface',
            radius: 10,
            padding: { left: 8, right: 8, top: 3, bottom: 3 },
            width: 'fill',
            height: 'fill',
          },
          () => {
            this.logScroll = Scroll(
              { direction: 'vertical', width: 'fill', height: 'fill', name: 'logScroll' },
              () => {
              List(
                {
                  items: () => vm.moves.value,
                  key: (row) => row.key,
                  width: 'fill',
                  name: 'moveList',
                  container: { gap: 2 },
                  // A long game runs to a few hundred rows; virtualising keeps the layout cost flat and
                  // only builds the handful that are actually on screen.
                  virtualize: true,
                  itemExtent: 26,
                  overscan: 4,
                  empty: () => {
                    Row({ width: 'fill', height: 26, alignItems: 'center' }, () => {
                      Text('棋谱 · 落子后会按回合记录在这里', { size: 'xs', tone: 'muted' });
                    });
                  },
                },
                (row) => {
                  const round = Math.ceil(row.index / 2);
                  Row({ width: 'fill', height: 24, alignItems: 'center', gap: 4 }, () => {
                    Text(row.color === 'red' ? `${round}.` : '', {
                      size: 'xs',
                      tone: 'muted',
                      width: 26,
                      align: 'right',
                    });
                    Text(row.color === 'red' ? '红' : '黑', {
                      size: 'xs',
                      tone: row.color === 'red' ? 'danger' : 'muted',
                      width: 18,
                    });
                    Text(row.notation, {
                      size: 'sm',
                      tone: () =>
                        row.index === vm.activePly.value
                          ? 'warning'
                          : row.color === 'red'
                            ? 'default'
                            : 'muted',
                    });
                  });
                },
              );
              },
            );
          },
        );
      },
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Game flow
  // ---------------------------------------------------------------------------------------------

  /**
   * Deals a fresh board and, when the player drew 黑, lets the computer open.
   *
   * 红先黑后 is why the AI's move is part of *starting* a game rather than something the turn loop
   * discovers later: with the player on 将 there is nobody else to make the first move.
   */
  async startNewGame(seed: number): Promise<void> {
    // Phaser reuses the scene and the backdoor can call this while a result / confirm layer is open:
    // drop every layer, reset the match phase and start a fresh clock at the deal.
    this.closeModals();
    this.pauseReplay();
    this.replayTrack = null;
    this.matchEpoch += 1;
    this.phase = 'playing';
    this.recorded = false;
    this.lastStats = null;
    this.lastRecordSaved = false;
    this.leavingBoard = false;
    this.vm.reviewing.value = false;
    this.clearHintArrow();
    this.startClock();
    // A previous async flow (AI search / animation) may have been abandoned by this re-deal: its
    // finally block sees a stale epoch and skips, so the lock is cleared here instead.
    this.busyDepth = 0;
    this.vm.busy.value = false;
    this.vm.thinking.value = false;
    this.vm.thinkingProgress.value = 0;
    this.vm.awaitingHost.value = false;
    this.onlineChain = Promise.resolve();
    this.board.setLocked(false);
    // 复盘 may have left the board turned to 黑方视角; a new match always draws from the player's end.
    this.board.setFlipped(this.player === 'black');
    this.enter();
    try {
      if (this.online) {
        // 联机：session 已经握着权威 / 影子棋局（再来一局时也已换成新局），这里绝不能再发一次牌。
        this.jieqi = this.online.game;
        this.vm.mode.value = this.online.mode;
      } else {
        this.jieqi = JieqiGame.create({ seed, mode: this.vm.mode.value });
      }
      // The replay timeline needs the dealt position, not the finished one: keep a copy before the
      // first move (including the AI's opening move) can touch the board.
      this.replayInitial = this.online
        ? this.online.initialBoard.clone()
        : this.jieqi.board.clone();
      this.selected = null;
      this.legalForSelected = [];
      this.sendsCheck = new Set();
      this.visiblePlies = [];
      this.fogVisible = new Set();
      this.board.clearHighlights();
      this.vm.reset();
      this.syncVm();
      // The opening mist is the first thing the player sees: it is drawn *before* the deal, so a
      // piece landing on a fogged square is hidden from the very first frame (deal() hides fogged
      // views as it spawns them), and `reconcile` after the deal applies the same hiding to the
      // settled views — before the computer ever opens, so an AI move into the mist is never shown.
      this.applyFog();
      await withTimeout(this.board.deal(this.jieqi.board), 3000);
      this.board.reconcile(this.jieqi.board);
    } finally {
      this.leave();
    }
    if (this.online) {
      // 对手可能在大厅交接的瞬间认输 / 断线：先走完终局流程，而不是干等一个不会来的事件。
      if (this.jieqi.result) await this.finishIfOver();
      else if (!this.online.peerPresent) this.handleHostGone('closed');
      this.refreshDanger();
      return;
    }
    if (!this.jieqi.result && this.jieqi.sideToMove === this.ai) await this.runAi();
    this.refreshDanger();
  }

  // ---------------------------------------------------------------------------------------------
  // 迷雾 (fog of war)
  // ---------------------------------------------------------------------------------------------

  /** True while this match is 迷雾. The board flag and the mode agree by construction. */
  private get fogMode(): boolean {
    return this.jieqi.mode === 'fog';
  }

  /**
   * Rolls the mist to the current position's truth: recompute the player's vision and hand it to the
   * board. Called the moment a position changes — *before* the move animation, so a piece arriving
   * on a newly visible square lands in the clear — and once at the end of a match with `null`, which
   * lifts the fog for the full reveal.
   */
  private applyFog(): void {
    if (!this.fogMode) {
      this.board.setFog(null);
      return;
    }
    this.fogVisible = visibleSquares(this.jieqi.board, this.player);
    this.board.setFog(this.fogVisible);
  }

  /**
   * 吃子提示/送将/落点危险 are all judged on the player's *view* in 迷雾 mode: an enemy piece the
   * player cannot see is not a threat they should be warned about, and marking a piece as capturable
   * because of a hidden attacker would be exactly the "提示玩家看不到的信息" the mode forbids. The
   * fogged board — the real board minus every enemy piece outside the player's vision — is that view.
   */
  private dangerBoard(): Board {
    return this.fogMode ? foggedBoardFor(this.jieqi.board, this.player) : this.jieqi.board;
  }

  /** The squares the player can see right now — the acceptance run reads this. */
  visibleSquaresNow(): number[] {
    return [...visibleSquares(this.jieqi.board, this.player)];
  }

  /**
   * 迷雾: is the check on `side`'s general one the player can actually *see*?
   *
   * The gate is the checking piece, not the checked king: a general attacked by a piece hidden in the
   * mist is a check the player cannot attribute, so it is not announced at all (rule F5, user
   * 2026-09-15). At least one visible checker is enough to announce. Non-fog matches are always
   * visible.
   */
  private isCheckVisible(side: Color): boolean {
    if (!this.fogMode) return true;
    const king = this.jieqi.board.kingSq[side];
    if (king < 0) return false;
    const enemy = side === 'red' ? 'black' : 'red';
    for (const move of generateMoves(this.jieqi.board, enemy, [])) {
      if (move.to === king && this.fogVisible.has(move.from)) return true;
    }
    return false;
  }

  /**
   * 吃子提示: reads the position and hands the board the marks to draw.
   *
   * Called after every change of position and whenever the checkbox moves. The two clauses of the hint
   * live in `src/core/danger.ts` where they are unit-tested; this only decides *whose* pieces are whose
   * on screen, which is a question about the player and the computer, not about 红 and 黑. In 迷雾 the
   * reading is over the player's fogged view (see {@link dangerBoard}).
   *
   * Marks are cleared the moment the position is disturbed (see {@link clearDanger}), so a glow can
   * never survive the piece that earned it.
   */
  private refreshDanger(): void {
    if (!this.vm.captureHint.value || this.jieqi.result) {
      this.board.setDangerMarks([]);
      return;
    }
    const board = this.dangerBoard();
    const marks: DangerMark[] = [
      ...hangingSquares(board, this.player).map((square) => ({ square, tone: 'own' as const })),
      ...hangingSquares(board, this.ai).map((square) => ({ square, tone: 'foe' as const })),
    ];
    this.board.setDangerMarks(marks);
  }

  /** Drops the 吃子提示 marks: the board is about to change under them. */
  private clearDanger(): void {
    this.board.setDangerMarks([]);
  }

  private syncVm(): void {
    const vm = this.vm;
    vm.turn.value = this.jieqi.sideToMove;
    // The move log is the record of what the player actually *saw*, so in 迷雾 an AI move played in
    // fog (invisible to the player) leaves no row. The row index stays the true ply number, so a log
    // that skips a ply reads as "one move happened out of sight", which is exactly what happened.
    vm.moves.value = this.jieqi.moveEvents
      .map((event, index) => {
        const visible = !this.fogMode || (this.visiblePlies[index] ?? true);
        return {
          visible,
          row: {
            key: `${index}-${event.move.from}-${event.move.to}`,
            index: index + 1,
            color: event.color,
            notation: event.notation,
          },
        };
      })
      .filter((entry) => entry.visible)
      .map((entry) => entry.row);
    // 标准 fills a tray by the *colour of the pieces in it* (only the enemy's can be taken); 混斗 fills
    // it by *who did the taking*, because a red piece can end up in red's own tray there. Either way
    // the two trays are the two sides of the board.
    const mixed = this.jieqi.mode === 'mixed';
    vm.playerTray.value = this.trayOf(mixed ? this.player : this.ai, mixed);
    vm.aiTray.value = this.trayOf(mixed ? this.ai : this.player, mixed);
    vm.result.value = this.jieqi.result;
  }

  /**
   * The player's view of one tray. The rule itself lives in `src/vm/tray.ts`, where it is tested.
   *
   * `key` is the captured colour in 标准 and the capturer in 混斗 — the two modes ask the same question
   * ("which pieces belong in this strip, and what may the player see?") with a different name for the
   * side, and `mixed` is what picks which reading is meant.
   */
  private trayOf(key: Color, mixed: boolean): CapturedChip[] {
    const over = this.jieqi.result !== null;
    const options = {
      // 对局结束，暗子的身份不再需要保密：摊开的棋盘上已经写着它们是什么了（见 BoardView.revealHidden）。
      revealHidden: over,
    };
    // 迷雾里没被看见的 AI 着法，连“它吃了子”这件事也不能进托盘——否则吃子数会跟着雾里的动作跳，
    // 等于借托盘把雾下的落点和吃子事实说出去。终局揭晓后整套记录才公开。
    const events = visibleTrayEvents(this.jieqi.moveEvents, this.visiblePlies, this.fogMode, over);
    return mixed
      ? mixedTrayChips(events, this.player, key, options)
      : trayChips(events, this.player, key, options);
  }

  /** The colour the draw handed the player. */
  private get player(): Color {
    return this.vm.player.value;
  }

  /** The other side. */
  private get ai(): Color {
    return this.vm.ai.value;
  }

  private get locked(): boolean {
    return this.busyDepth > 0;
  }

  private enter(): void {
    this.busyDepth += 1;
    this.vm.busy.value = true;
    this.board.setLocked(true);
  }

  private leave(): void {
    this.busyDepth = Math.max(0, this.busyDepth - 1);
    this.vm.busy.value = this.locked;
    this.board.setLocked(this.locked);
  }

  /** A tap on the board: select, reselect, or play. */
  private onSquare(square: number): void {
    if (this.locked || this.jieqi.result) return;
    if (this.jieqi.sideToMove !== this.player) return;

    const piece = this.jieqi.board.at(square);
    const target = this.legalForSelected.find((move) => move.to === square);

    if (this.selected !== null && target) {
      void this.play(target, true);
      return;
    }
    // 送将提示: the square is on the piece's movement pattern but the move would expose the general.
    // Refuse by name, exactly like 禁止循环追棋, and leave the selection standing so another square is
    // one tap away.
    if (this.selected !== null && this.sendsCheck.has(square)) {
      this.refuseCheckGiveaway();
      return;
    }
    // 迷雾: a tap into the mist must not drop the piece. The player cannot see whether a fogged
    // square is a target — that is the whole point of the fog — so probing one that is not should
    // leave the selection standing instead of silently undoing it, or every wrong guess would cost a
    // re-select. (A fogged square can never hold the player's own piece: a side always sees what it
    // controls, so the guard below cannot skip a legitimate pick-up.)
    if (this.fogMode && this.selected !== null && !this.fogVisible.has(square)) return;
    // Ownership, not `piece.color`: in 混斗 a 暗子 on the player's half is theirs to pick up whoever it
    // turns out to be (rule M2) — and the engine would refuse the move anyway, which would read as a
    // dead piece rather than as the mode working.
    if (piece && this.jieqi.board.ownerAt(square) === this.player) {
      this.clearHintArrow();
      haptics.pulse('selection');
      this.selected = square;
      this.legalForSelected = this.jieqi
        .legalMoves(this.player)
        .filter((move) => move.from === square);
      // 迷雾 = 吃王棋: 送将不是非法着法 (rule F4), so there is no red-X warning — the general may
      // be exposed, and losing it is the price the player chooses.
      this.sendsCheck = this.fogMode ? new Set() : this.sendsCheckOf(square);
      this.board.setSelection(square);
      this.board.setLegalTargets(
        this.legalForSelected.map((move) => ({
          square: move.to,
          // 迷雾 judges the landing on the player's view: a red ring must not whisper "an enemy you
          // cannot see attacks this square".
          danger: landsHangingAs(this.dangerBoard(), move, this.player),
        })),
      );
      this.board.setSendsCheck(this.sendsCheck);
      // The label follows the same reading: a 暗子 is named after its square, in the mover's colour
      // naming, so a 暗卒 on red's half is offered as a 暗兵.
      const label = piece.hidden
        ? KIND_NAME[this.player][piece.homeKind]
        : KIND_NAME[piece.color][piece.kind];
      // Targets that 禁止循环追棋 or 禁止立即吃将 forbid are offered like any other — tapping one is how
      // the player finds out, and refusing by name beats hiding a square and leaving them to wonder why
      // it is not there — but the count says up front that some of them are not available. In 迷雾 the
      // count is over the targets the player can actually see: "可走 N 处" must never leak where the
      // hidden pieces stand by reporting a rook's true range through the mist.
      const offered = this.fogMode
        ? this.legalForSelected.filter((move) => this.fogVisible.has(move.to))
        : this.legalForSelected;
      const forbidden = offered.filter((move) => this.jieqi.wouldRepeat(move)).length;
      const eatGen = offered.filter((move) => this.jieqi.wouldEatGeneral(move)).length;
      const repeatNote = forbidden > 0 ? `，其中 ${forbidden} 处禁止循环追棋` : '';
      const eatNote = eatGen > 0 ? `，其中 ${eatGen} 处禁止立即吃将` : '';
      this.vm.status.value = `${piece.hidden ? '暗' : ''}${label} · 可走 ${offered.length} 处${repeatNote}${eatNote}`;
      this.audio.play('pick');
      return;
    }
    this.clearSelection();
  }

  /**
   * Same entry point the board's hit area uses.
   *
   * Public so the acceptance backdoor can simulate a tap without reaching for a private member; it is
   * deliberately the *same* method the pointer handler calls, so a scripted tap exercises the real
   * select-then-move logic rather than a parallel implementation of it.
   */
  tapSquare(square: number): void {
    this.onSquare(square);
  }

  private clearSelection(): void {
    this.clearHintArrow();
    this.selected = null;
    this.legalForSelected = [];
    this.sendsCheck = new Set();
    this.board.setSelection(null);
    this.board.setLegalTargets([]);
    this.board.setSendsCheck(this.sendsCheck);
    if (this.jieqi.result) return;
    if (this.jieqi.inCheck(this.jieqi.sideToMove)) {
      // Same visibility gate as `announceCheck`: never report a check the player cannot see.
      if (this.isCheckVisible(this.jieqi.sideToMove)) {
        this.vm.status.value = '被将军！';
        return;
      }
    }
    this.vm.status.value =
      this.jieqi.sideToMove === this.player
        ? `${this.jieqi.sideToMove === 'red' ? '红方' : '黑方'}先行，请落子`
        : `${this.vm.opponentName.value}执${this.jieqi.sideToMove === 'red' ? '红' : '黑'}行棋…`;
  }

  /** The squares a move of the piece on `square` could reach but must not: it would expose the general. */
  private sendsCheckOf(square: number): ReadonlySet<number> {
    // 迷雾 judges on the player's view (see {@link dangerBoard}): a red X must not leak that an
    // unseen enemy piece stands between the move and the general's safety.
    const board = this.dangerBoard();
    const out = new Set<number>();
    for (const move of generateMoves(board, this.player, [])) {
      if (move.from !== square) continue;
      // The same reading the legal move list uses, which in 混斗 deliberately ignores what a 暗子 turns
      // out to be: 送将 is about the general the player can see exposed, not about the coin landing.
      if (!isKingSafeAfter(board, this.player, move)) out.add(move.to);
    }
    return out;
  }


  /** Plays a move and then, if the game has not ended, lets the AI answer. */
  async play(move: Move, byPlayer: boolean): Promise<void> {
    if (this.jieqi.result) return;
    const epoch = this.matchEpoch;
    // 禁止立即吃将 (混斗). Refused here, by name, ahead of the repetition guard — a tap that would take
    // the general with the piece the last move just handed over.
    if (this.jieqi.wouldEatGeneral(move)) {
      this.refuseEatGeneral(byPlayer);
      return;
    }
    // 禁止循环追棋. The move is legal in the ordinary sense — it is in the list the board just offered —
    // so it is refused *here*, by name, rather than being quietly dropped out of the targets: a player
    // who taps and gets nothing back has no way to tell a rule from a bug.
    if (!this.jieqi.isSelectable(move)) {
      this.refuseRepeat(byPlayer);
      return;
    }
    if (this.online) {
      await this.playOnline(move, epoch);
      return;
    }
    this.enter();
    try {
      this.clearDanger();
      this.clearSelection();
      const event = this.jieqi.apply(move);
      // Roll the mist to the new position *before* the animation: a piece arriving on a square the
      // new vision reveals lands in the clear, and one moving into fog is swallowed as it travels.
      this.applyFog();
      // 迷雾 一骑讨 (rule F6): a duel is its own show — banner, reveal of the file, golden charge —
      // and it always ends the game, so the ordinary move animation is skipped for it.
      if (event.duel) {
        await withTimeout(this.playDuel(event), 7500);
      } else {
        await withTimeout(this.board.playMove(this.jieqi.board, event));
      }
      // 对局可能已在动画期间被放弃或替换（返回菜单、摆局）：陈旧动画不得继续写 HUD / 开结算。
      if (this.isStale(epoch)) return;
      this.afterMove(event);
      if (await this.finishIfOver()) return;
      if (this.jieqi.sideToMove === this.ai) await this.runAi();
    } catch (error) {
      if (this.isStale(epoch)) return;
      // A dropped move must never wedge the game: reconcile and let the player try again.
      this.applyFog();
      this.board.reconcile(this.jieqi.board);
      this.vm.status.value = byPlayer ? '这一步走不了，请另选一步' : '对手走子异常';
      throw error;
    } finally {
      // A stale flow belongs to a match that has been left or replaced: its busy counter is reset by
      // that path (startNewGame / resetAfterProbe / init), so it must not decrement the new match's.
      if (!this.isStale(epoch)) {
        this.refreshDanger();
        this.leave();
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // 1.10: 联机对战 — the host is authoritative; the guest's session already advanced its shadow
  // ---------------------------------------------------------------------------------------------

  /** Copies the session's current game / initial snapshot into the scene (it can be replaced at终局校验). */
  private pullOnlineGame(): void {
    if (!this.online) return;
    this.jieqi = this.online.game;
    this.replayInitial = this.online.initialBoard.clone();
    this.vm.mode.value = this.online.mode;
  }

  /** A local tap in an online match: submit the intent, wait for the authoritative echo, then animate. */
  private async playOnline(move: Move, epoch: number): Promise<void> {
    const online = this.online;
    if (!online) return;
    const isGuest = online.role === 'guest';
    this.enter();
    try {
      this.clearDanger();
      this.clearSelection();
      this.vm.awaitingHost.value = isGuest;
      let event: MoveEvent;
      try {
        event = await online.submitLocalMove(move);
      } catch (error) {
        if (this.isStale(epoch)) return;
        this.handleOnlineMoveFailure(error);
        return;
      } finally {
        this.vm.awaitingHost.value = false;
      }
      if (this.isStale(epoch)) return;
      await this.enqueueOnline(event, epoch);
    } finally {
      if (!this.isStale(epoch)) {
        this.refreshDanger();
        this.leave();
      }
    }
  }

  /** Serialises authoritative animations: own echo, opponent moves, resyncs and over events never overlap. */
  private enqueueOnline(event: MoveEvent, epoch = this.matchEpoch): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.isStale(epoch)) return;
      this.pullOnlineGame();
      this.enter();
      this.clearDanger();
      this.clearSelection();
      try {
        await this.animateAuthoritative(event, epoch);
      } catch {
        if (this.isStale(epoch)) return;
        this.applyFog();
        this.board.reconcile(this.jieqi.board);
        this.syncVm();
        this.vm.status.value = '落子动画异常，棋局已同步';
      } finally {
        if (!this.isStale(epoch)) {
          this.refreshDanger();
          this.leave();
        }
      }
    };
    const next = this.onlineChain.then(run, run);
    this.onlineChain = next.catch(() => {});
    return next;
  }

  /** The shared pipeline for authoritative events: fog → animation → afterMove → ending. */
  private async animateAuthoritative(event: MoveEvent, epoch: number): Promise<void> {
    this.applyFog();
    if (event.duel) {
      await withTimeout(this.playDuel(event), 7500);
    } else {
      await withTimeout(this.board.playMove(this.jieqi.board, event));
    }
    if (this.isStale(epoch)) return;
    this.afterMove(event);
    await this.finishIfOver();
  }

  private handleOnlineMoveFailure(error: unknown): void {
    this.syncVm();
    if (!(error instanceof NetError)) {
      this.vm.status.value = '这一步未能发出，请重试';
      return;
    }
    switch (error.code) {
      case 'closed':
        this.handleHostGone('closed');
        return;
      case 'timeout':
        this.vm.status.value = '对方长时间没有回应，正在重新同步…';
        return;
      case 'gameOver':
        return;
      default:
        this.vm.status.value = error.message || '这一步未被房主接受，请重新落子';
    }
  }

  private onlineListener(): SessionListener {
    return {
      onMove: (event) => {
        if (!this.online || !this.sys.isActive()) return;
        void this.enqueueOnline(event);
      },
      onOver: (result) => {
        if (!this.online) return;
        const epoch = this.matchEpoch;
        const task = async (): Promise<void> => {
          if (!this.online || this.isStale(epoch)) return;
          this.pullOnlineGame();
          this.syncVm();
          this.vm.status.value = result.text;
          await this.finishIfOver();
        };
        const next = this.onlineChain.then(task, task);
        this.onlineChain = next.catch(() => {});
      },
      onResync: (game, events) => {
        if (!this.online) return;
        const epoch = this.matchEpoch;
        const task = async (): Promise<void> => {
          if (!this.online || this.isStale(epoch)) return;
          this.applyOnlineResync(game, events);
        };
        const next = this.onlineChain.then(task, task);
        this.onlineChain = next.catch(() => {});
      },
      onPeerLeft: (info) => {
        if (!this.online || this.phase === 'leaving') return;
        if (info.duringGame && this.online.role === 'guest') {
          this.handleHostGone(info.reason);
        } else if (!info.duringGame && this.jieqi?.result) {
          this.vm.status.value = '对方已离开房间';
        }
      },
      onRematchOffer: () => this.showRematchOffer(),
      onRematchStarted: () => this.handleRematchStarted(),
      onStatus: (text) => {
        if (!this.online || this.phase !== 'playing') return;
        this.vm.status.value = text;
      },
    };
  }

  /** Guest: after a rejected intent or a detected divergence, redraw the shadow from a host snapshot. */
  private applyOnlineResync(game: JieqiGame, events: MoveEvent[]): void {
    if (!this.online || this.phase === 'leaving' || !this.sys.isActive()) return;
    this.jieqi = game;
    const initial = this.online.initialBoard;
    this.replayInitial = initial.clone();
    this.visiblePlies = visiblePliesFor(initial, events, this.player, this.jieqi.mode);
    this.selected = null;
    this.legalForSelected = [];
    this.sendsCheck = new Set();
    this.board.clearHighlights();
    this.board.setSelection(null);
    this.board.setLegalTargets([]);
    this.board.setSendsCheck(this.sendsCheck);
    this.board.setLastMove(null);
    this.applyFog();
    this.board.reconcile(this.jieqi.board);
    const last = events[events.length - 1];
    if (last) this.board.setLastMove(last.move);
    const checked = this.jieqi.inCheck(this.jieqi.sideToMove)
      ? this.jieqi.board.kingSq[this.jieqi.sideToMove]
      : -1;
    this.board.setCheckSquare(
      checked >= 0 && this.isCheckVisible(this.jieqi.sideToMove) ? checked : null,
    );
    this.vm.awaitingHost.value = false;
    this.syncVm();
    this.vm.status.value = '棋局已重新同步';
  }

  /** Guest only: the host vanished — say so honestly instead of inventing a win or a loss. */
  private handleHostGone(reason: string): void {
    if (this.phase === 'leaving' || !this.online || this.online.role !== 'guest') return;
    if (this.jieqi?.result) return;
    this.matchEpoch += 1;
    this.clearSelection();
    this.board.setLocked(true);
    this.vm.awaitingHost.value = false;
    this.vm.status.value = '与房主的连接已断开';
    this.audio.play('omen');
    this.notice(
      '连接已断开',
      reason === 'timeout'
        ? '与房主的连接长时间无响应，对局已结束。'
        : '与房主的连接已断开，对局已结束。',
      () => this.backToMenu(),
    );
  }

  private showRematchOffer(): void {
    if (!this.online || (this.phase !== 'result' && this.phase !== 'review')) return;
    this.confirm(
      '再来一局',
      '对方邀请你再来一局，接受后将交换执色并开始新对局。',
      () => {
        this.online?.respondRematch(true);
        this.vm.status.value = '已接受，正在准备新对局…';
      },
      true,
      () => {
        this.online?.respondRematch(false);
      },
    );
  }

  private handleRematchStarted(): void {
    if (!this.online) return;
    this.closeModals();
    this.vm.setPlayer(this.online.myColor);
    void this.startNewGame(0);
  }

  /** Online 再来一局: offer, wait for the answer, reopen the sheet when declined. */
  private requestOnlineRematch(): void {
    const online = this.online;
    if (!online || this.phase === 'leaving') return;
    if (!online.peerPresent) {
      this.vm.status.value = '对方已离开，无法再来一局';
      this.openResult();
      return;
    }
    this.vm.status.value = '已邀请对方再来一局，等待回应…';
    void online
      .requestRematch()
      .then((ok) => {
        if (!this.online || this.phase === 'leaving') return;
        if (ok) {
          this.vm.status.value = '对方已接受，正在准备新对局…';
        } else {
          this.vm.status.value = '对方拒绝了再来一局';
          if (this.jieqi.result) this.openResult();
        }
      })
      .catch(() => {
        if (this.online && this.phase !== 'leaving' && this.jieqi.result) this.openResult();
      });
  }

  /** A one-button notice dialog (connection lost, etc.). */
  private notice(title: string, body: string, onOk: () => void): void {
    this.mvvm.modal.open(
      () => {
        Panel({ variant: 'surface', radius: 12, padding: 16, width: 316, gap: 12 }, () => {
          Text(title, { size: 'lg', name: 'noticeTitle' });
          Text(body, { size: 'sm', tone: 'muted', wrap: true, name: 'noticeBody' });
          Button('返回菜单', {
            variant: 'primary',
            size: 'md',
            width: 'fill',
            name: 'noticeOk',
            onClick: this.tap(() => {
              this.mvvm.modal.closeTop();
              onOk();
            }),
          });
        });
      },
      { name: 'notice', scrim: 0.7, dismissible: false },
    );
  }

  /**
   * Tells the player that moving to the tapped square would 送将 — expose their own general.
   *
   * The move is *not* in the legal list the board offered (a legal move never leaves the general
   * attacked), so it is refused here by name, the way 禁止循环追棋 is — a player who taps and gets
   * nothing back has no way to tell a rule from a bug. The selection is left standing.
   */
  private refuseCheckGiveaway(): void {
    this.vm.status.value = '移动会送将：这一步会让己方将帅暴露在攻击之下，不能走';
    const now = this.time.now;
    if (now - this.lastRefusalAt < 900) return;
    this.lastRefusalAt = now;
    haptics.pulse('warning');
    this.audio.play('omen');
    void banner(this, '移动会送将', '请另选一步', C.check, { holdMs: 760 });
  }

  /**
   * Tells the player that 禁止循环追棋 is what stopped their move.
   *
   * Says *why* as well as *what*: "禁止循环追棋" on its own is a rule name, and the thing the player
   * needs to know is which mistake they are making — walking the position back to one it has already
   * been in twice, which is exactly what a perpetual chase would do. The selection is deliberately left
   * standing: the piece is still picked up, so the player can simply choose another square.
   */
  private refuseRepeat(byPlayer: boolean): void {
    if (!byPlayer) {
      // The engine's own moves are filtered before they are ever chosen, so reaching here means a bug —
      // say so instead of pretending the computer obeyed the rule.
      this.vm.status.value = '对手的着法被禁止循环追棋拦下（内部错误）';
      return;
    }
    this.vm.status.value = '禁止循环追棋：这一步会让局面重复循环，请另选一步';
    // The selection stays up, so the same forbidden square is one tap away from being tried again. One
    // banner per refusal, not one per tap: the reason is already on screen.
    const now = this.time.now;
    if (now - this.lastRefusalAt < 900) return;
    this.lastRefusalAt = now;
    haptics.pulse('warning');
    this.audio.play('omen');
    void banner(this, '禁止循环追棋', '局面重复 · 请另选一步', C.danger, { holdMs: 760 });
  }

  /**
   * Tells the player that 禁止立即吃将 is what stopped their move.
   *
   * 混斗 only: the piece they just picked up was handed to them by the *opponent's* flip and is checking
   * the opponent's general — taking that general on the spot would end the game before the flipped side
   * got a single turn to answer. The rule gives them that turn, so this tap is refused by name. The
   * selection stays up, like 禁止循环追棋.
   */
  private refuseEatGeneral(byPlayer: boolean): void {
    if (!byPlayer) {
      this.vm.status.value = '对手的着法被禁止立即吃将拦下（内部错误）';
      return;
    }
    this.vm.status.value = '禁止立即吃将：翻出的敌方棋子这一手不能直接吃将，请先解将';
    const now = this.time.now;
    if (now - this.lastRefusalAt < 900) return;
    this.lastRefusalAt = now;
    haptics.pulse('warning');
    this.audio.play('omen');
    void banner(this, '禁止立即吃将', '请先解将 · 另选一步', C.check, { holdMs: 760 });
  }

  /**
   * 迷雾 一骑讨 (rule F6): the whole spectacle of a king flying at the enemy king.
   *
   * Sequence (user 2026-09-15): banner 一骑讨！ → the file between the generals is revealed (the mist
   * lifts, the hidden pieces on it surface) → the king charges with a golden aura. A clear run takes
   * the enemy general and wins; a blocker is hit and the charging king dies. Either way the game is
   * over, and `finishIfOver` lands the 胜/负 verdict afterwards.
   */
  private async playDuel(event: MoveEvent): Promise<void> {
    const duel = event.duel as DuelInfo;
    this.audio.play('check');
    const duelBanner = banner(this, '一骑讨！', '将帅对决 · 一决生死', C.gold, { holdMs: 800 });
    // The reveal is the second beat: let the banner slam in, then lift the mist off the file so the
    // player sees the field the king is about to charge into.
    await new Promise<void>((resolve) => this.time.delayedCall(400, resolve));
    const revealSet = new Set<number>(this.fogVisible);
    for (const sq of duel.line) revealSet.add(sq);
    this.board.setFog(revealSet);
    this.board.reconcile(this.jieqi.board);
    await duelBanner;
    await this.board.playDuelCharge(this.jieqi.board, event);
  }

  private afterMove(event: MoveEvent): void {
    // 触觉反馈：落子轻、吃子中；将军在 announceCheck 里另给更重的一下。一骑讨的胜负由结算统一反馈。
    if (!event.duel) haptics.pulse(event.captured ? 'medium' : 'light');
    // 迷雾 一骑讨 (rule F6): the duel's animation already told the whole story — the reveal showed
    // the file, the charge showed who fell. The status line closes it; nothing else needs announcing
    // (a duel always ends the game, so the victory/defeat banner follows immediately).
    if (event.duel) {
      this.visiblePlies.push(true);
      this.syncVm();
      this.board.setLastMove(event.move);
      this.vm.status.value = event.duel.won
        ? '一骑讨成功，直取敌帅！'
        : '一骑讨失败，将帅阵亡';
      return;
    }
    // 迷雾: a move played where the player cannot see it — the to-square is outside their vision —
    // is announced with one neutral line and nothing else. No notation (it would name the square the
    // piece went to), no 翻出X (the flip happened in the mist), no capture name; the log row is
    // suppressed by the same flag in `syncVm`.
    const visible = !this.fogMode || this.fogVisible.has(event.move.to);
    this.visiblePlies.push(visible);
    this.syncVm();
    if (!visible) {
      // The player saw nothing of the move — and in the worst case the whole visible board is
      // unchanged, in which case this announcement is the *only* thing telling them the opponent
      // played at all. Saying so out loud is therefore mandatory, not optional — and it is said as
      // loudly as 将军 (user 1.5.2): banner + wash + cue sound, so a glance catches it even when the
      // board shows no change at all.
      this.vm.status.value = '对方已落子（迷雾中，看不清具体走法）';
      // No last-move marker either: drawing the from/to squares of a move the player cannot see
      // would hand them the very square the fog is hiding (user 1.5.6).
      this.board.setLastMove(null);
      if (!this.jieqi.result) {
        this.audio.play('place');
        screenWash(this, C.fog, 0.14);
        void banner(this, '对方已落子', '迷雾中 · 看不清具体走法', C.fog, { holdMs: 880 });
      }
      this.announceCheck();
      return;
    }
    const parts: string[] = [`${event.color === 'red' ? '红' : '黑'} ${event.notation}`];
    if (event.wasHidden && event.revealedKind) {
      // The face is named by what the piece *is*, not by who moved it: 混斗 can turn a mover's 暗兵
      // into the opponent's 卒, and calling that a 兵 would be the board lying about its own picture.
      const revealed = event.revealedColor ?? event.color;
      const name = KIND_NAME[revealed][event.revealedKind];
      if (this.jieqi.mode !== 'mixed') parts.push(`翻出${name}`);
      else if (revealed === event.color) parts.push(`翻出己方${name}`);
      else parts.push(`翻出敌方${name} · 易主`);
    }
    if (event.captured) {
      // Rule R7 per observer: name the kind only when the player is entitled to it — the piece was
      // face up in front of everybody, or the player is the capturer who turned it over. The loser of
      // a face-down piece must not learn what their own 暗子 was, so that capture reads 吃暗子.
      parts.push(captureLabel(event.captured, this.player, event.color));
    }
    this.vm.status.value = parts.join(' · ');
    this.board.setLastMove(event.move);
    // 混斗 only: the piece the player just played was not theirs. Said out loud, because the picture —
    // a 卒 appearing in red's half — is easy to miss, and what it means is not: the piece is the
    // opponent's from here on. The computer's own hand-overs are left to the status line, so the
    // banner stays something the player only ever sees about their own moves.
    const handedOver =
      event.wasHidden && event.revealedColor !== null && event.revealedColor !== event.color;
    if (handedOver && !event.selfCheck && event.color === this.player && event.revealedKind) {
      const gone = KIND_NAME[event.revealedColor as Color][event.revealedKind];
      void banner(this, '易 主', `${gone}已归${COLOR_NAME[event.revealedColor as Color]}`, C.gold, {
        holdMs: 700,
      });
    }
    // 混斗 only: the piece just handed itself to the opponent and is checking the side that moved it.
    // Announced ahead of the ordinary 将军, because it is the more surprising of the two — and the
    // general it points at is the *mover's*, not the side to move.
    if (event.selfCheck) {
      this.announceSelfCheck(event);
      return;
    }
    this.announceCheck();
  }

  /**
   * 反将自身 — a reveal that handed the opponent a check on the side that played it.
   *
   * Only 混斗 can produce this (rule M4): the piece stood on the mover's half, so it was the mover's to
   * move, but it turned out to belong to the opponent and it now attacks the general of the side that
   * has just played it. The move stands — that bet is what the mode is made of — and the board says so,
   * because a 将军 glow with no explanation on the wrong side of the board reads as a bug.
   */
  private announceSelfCheck(event: MoveEvent): void {
    const kingSquare = this.jieqi.board.kingSq[event.color];
    this.board.setCheckSquare(kingSquare >= 0 ? kingSquare : null);
    const loser = COLOR_NAME[event.color];
    this.vm.status.value = `${loser}翻出的棋子归对方所有，反被将军！`;
    if (this.jieqi.result) return;
    haptics.pulse('heavy');
    this.audio.play('check');
    screenWash(this, C.check, 0.18);
    const mine = event.color === this.player;
    void banner(this, '反 将', mine ? '翻出敌方棋子 · 请解将' : `${this.vm.opponentName.value}翻出敌子 · 反将自身`, C.check, {
      holdMs: 760,
    });
  }

  /** Flashes the banner and highlights the general when somebody is in check. */
  private announceCheck(): void {
    if (this.jieqi.result) return;
    const side = this.jieqi.sideToMove;
    if (!this.jieqi.inCheck(side)) {
      this.board.setCheckSquare(null);
      return;
    }
    const kingSquare = this.jieqi.board.kingSq[side];
    // 迷雾 (rule F5): a check only announces when the player can see a checking piece. A general
    // attacked by a piece hidden in the mist is a check the player cannot attribute, so neither the
    // glow, the status nor the banner says anything — the fog keeps its own secrets.
    const visible = this.isCheckVisible(side);
    this.board.setCheckSquare(visible && kingSquare >= 0 ? kingSquare : null);
    if (!visible) return;
    this.vm.status.value = `${side === 'red' ? '红方' : '黑方'}被将军！`;
    haptics.pulse('heavy');
    this.audio.play('check');
    screenWash(this, C.check, 0.18);
    // Who is being told to answer: the player, or the computer that just put them in check.
    const mine = side === this.player;
    void banner(this, '将 军', mine ? '请解将' : `${this.vm.opponentName.value}将军`, C.check, { holdMs: 620 });
  }

  /**
   * Shows the endgame banner, reveals the hidden pieces, writes the local record once and opens the
   * settlement panel. Returns true when the game is over.
   *
   * Idempotent: play / runAi / resign can all reach here, and a second entry while the banner, the
   * settlement panel or review is up must not replay the music, reveal again or double-record the match.
   */
  private async finishIfOver(): Promise<boolean> {
    const result = this.jieqi.result;
    if (!result) return false;
    if (!this.sys.isActive()) return true;
    if (
      this.phase === 'ending' ||
      this.phase === 'result' ||
      this.phase === 'review' ||
      this.phase === 'leaving'
    ) {
      return true;
    }
    this.phase = 'ending';
    this.clearSelection();
    this.clearDanger();
    this.board.setCheckSquare(null);
    this.syncVm();
    this.vm.status.value = result.text;

    const playerWon = result.winner === this.player;
    const colour = result.winner === null ? C.gold : playerWon ? C.jade : C.check;
    // A drawn game has no dedicated track — the game music keeps playing and only the draw sting
    // announces it. A win or a loss switches the whole loop to the state's own track, which is the
    // ending's music, so the one-shot victory sting is skipped rather than played over it.
    if (result.winner === null) {
      this.audio.play('draw');
    } else {
      this.audio.setBgm(playerWon ? 'win' : 'lose');
    }
    petalFall(this, playerWon ? 54 : 26);
    await banner(
      this,
      result.winner === null ? '和 棋' : playerWon ? '胜' : '负',
      result.text,
      colour,
      { holdMs: 1500 },
    );
    if (this.isLeaving() || !this.sys.isActive()) return true;
    // 对局结束，棋盘不再是秘密。Deliberately *after* the banner rather than under it: the reveal is the
    // second beat of the ending — the result first, then what was actually on the board all along. The
    // status line says so, because dimmed pieces with no explanation read as a rendering fault. In 迷雾
    // the fog lifts in the same breath: the whole board — every piece, every flip — becomes the record.
    // Let the flip wave finish in view first — the reveal is the payoff of the ending, not something
    // that should happen unseen behind the settlement scrim. Once it lands, the board is at rest and
    // the result sheet opens on a fully readable final position.
    await this.board.revealHidden(this.jieqi.board);
    if (this.phase !== 'ending' || !this.sys.isActive()) return true;
    this.board.setFog(null);
    this.vm.status.value = `${result.text} · 所有暗子已翻开`;

    // 本地战绩：终局揭示完成后写一次（认输 / 和棋 / 所有终局都经过这里）。复盘与再次打开结算只读。
    this.recordResult(result);
    haptics.pulse(result.winner === null ? 'light' : playerWon ? 'success' : 'error');
    // 结算面板。翻开动画已收尾，调用方的 finally 会立刻释放 busy，因此面板打开时 `settled` 为 true。
    if (this.sys.isActive()) this.openResult();
    return true;
  }

  // ---------------------------------------------------------------------------------------------
  // 1.8: native lifecycle, settlement, review, local record, hint arrow
  // ---------------------------------------------------------------------------------------------

  /** True once the board is fading out to 定先后 or the menu. */
  private isLeaving(): boolean {
    return this.phase === 'leaving';
  }

  /**
   * Android hardware back, also reachable from the native bridge's `onBack`.
   *
   * Order of refusal, highest first:
   *  1. any dialog open → close the top one (closing the settlement panel lands in review);
   *  2. banner/reveal still playing, or already leaving → swallow;
   *  3. review → reopen the settlement panel;
   *  4. a piece selected → cancel the selection (the same as tapping empty board);
   *  5. mid-match → ask 「退出对局」 before leaving.
   * Always consumed on the board: Back never dumps the player straight out of a running game.
   */
  private handleBack(): boolean {
    if (this.mvvm.modal.depth > 0) {
      const wasResult = this.phase === 'result';
      this.mvvm.modal.closeTop();
      if (wasResult) this.enterReview();
      return true;
    }
    if (this.phase === 'ending' || this.phase === 'leaving') return true;
    if (this.phase === 'review' || this.phase === 'result') {
      this.openResult();
      return true;
    }
    if (this.selected !== null || this.legalForSelected.length > 0) {
      this.clearSelection();
      this.vm.status.value = '已取消选择 · 请重新选子';
      haptics.pulse('light');
      return true;
    }
    // `force` lets Back open this dialog while the computer is thinking (an ordinary HUD tap stays
    // blocked while the board is locked). Leaving bumps the match epoch, so the in-flight search is
    // discarded instead of landing on a match that no longer exists.
    this.confirm(
      '退出对局',
      this.online
        ? '当前联机对局将结束并断开连接（按认输处理），回到开始界面。'
        : '当前对局将结束，回到开始界面。',
      () => this.backToMenu(),
      true,
    );
    return true;
  }

  private onAppPause(): void {
    this.pauseClock();
    // 复盘播放跟着应用退到后台而暂停；回来时停在原处，由玩家决定要不要继续播放。
    this.pauseReplay();
    this.audio.pause();
    this.online?.setForeground(false);
  }

  private onAppResume(): void {
    this.resumeClock();
    this.audio.resume();
    this.online?.setForeground(true);
  }

  /** Active-time clock — starts at the deal, pauses while the app is in the background. */
  private startClock(): void {
    this.clockAccumMs = 0;
    this.clockStartedAt = Date.now();
  }

  private pauseClock(): void {
    if (this.clockStartedAt <= 0) return;
    this.clockAccumMs += Math.max(0, Date.now() - this.clockStartedAt);
    this.clockStartedAt = 0;
  }

  private resumeClock(): void {
    if (this.recorded || this.clockStartedAt > 0) return;
    if (this.phase === 'result' || this.phase === 'review' || this.phase === 'leaving') return;
    this.clockStartedAt = Date.now();
  }

  private stopClock(): void {
    this.pauseClock();
  }

  /** Active foreground time since the deal, in ms. */
  private elapsedMs(): number {
    const live = this.clockStartedAt > 0 ? Math.max(0, Date.now() - this.clockStartedAt) : 0;
    return Math.max(0, this.clockAccumMs + live);
  }

  /** True when work started under an older match epoch must stop (left, re-dealt, or probed away). */
  private isStale(epoch: number): boolean {
    return epoch !== this.matchEpoch || this.phase === 'leaving' || !this.sys.isActive();
  }

  /** Closes every modal layer on this scene (before re-deals and before leaving the board). */
  private closeModals(): void {
    if (this.mvvm && this.mvvm.modal.depth > 0) this.mvvm.modal.closeAll();
  }

  /** Public capture counts by capturer — public information at the end of any match. */
  private captureCounts(): { player: number; ai: number } {
    let player = 0;
    let ai = 0;
    for (const event of this.jieqi.moveEvents) {
      if (!event.captured) continue;
      // 混斗里吃到的可能是己方颜色的子，所以按“谁吃的”计数，而不是按被吃子的颜色。
      if (event.color === this.player) player += 1;
      else ai += 1;
    }
    return { player, ai };
  }

  /** Writes this match to the local record exactly once (idempotent via {@link recorded}). */
  private recordResult(result: GameResult): void {
    if (this.recorded) return;
    this.recorded = true;
    const at = Date.now();
    const durationMs = this.elapsedMs();
    this.stopClock();
    if (this.online) {
      // 联机对局不计入本地人机战绩：难度 / 连胜这些 PvE 数字不被人情局污染。
      this.lastRecordSaved = false;
      this.lastStats = null;
      return;
    }
    const record = makeRecord({
      id: newGameId(at),
      at,
      mode: this.vm.mode.value,
      difficulty: this.vm.difficulty.value,
      outcome: outcomeFor(result.winner, this.player),
      plies: this.jieqi.ply,
      captures: this.captureCounts(),
      durationMs,
    });
    const { history, saved } = recordMatch(record);
    this.lastRecordSaved = saved;
    this.lastStats = summarize(history);
  }

  /**
   * 结算面板 — opens the settlement dialog over the finished match.
   *
   * Opening it puts the scene in `result` (reviewing off); 复盘 / `dismissResult()` / Back return to
   * `review`, where the board and move log stay visible and `resultButton` is the way back here.
   * Neither this method nor review mode runs the AI, plays a move cue or writes another record.
   */
  openResult(): boolean {
    const result = this.jieqi?.result;
    if (!result || this.phase === 'leaving') return false;
    if (this.mvvm.modal.depth > 0) return false;
    // Coming from 复盘回放 (possibly stopped at some earlier ply / another perspective): fold the
    // replay back into the finished, fully revealed board before the settlement sheet opens.
    const wasReview = this.phase === 'review';
    if (wasReview) this.pauseReplay();
    const online = this.online;
    const outcome = outcomeFor(result.winner, this.player);
    const stats = this.lastStats ?? summarize([]);
    const recordLine = online
      ? '联机对局 · 不计入本地人机战绩'
      : this.lastRecordSaved
        ? `已记入本地战绩：共 ${stats.total} 场 · ${stats.wins}胜 ${stats.losses}负 ${stats.draws}和`
        : '本局未写入本地战绩（本地存储不可用），不影响继续对局';
    const verifyLine = online
      ? online.verification === 'ok'
        ? '终局校验：通过 · 已按封存种子重建全量棋局'
        : online.verification === 'failed'
          ? '终局校验：未通过 · 结果可能不可信，请谨慎参考'
          : online.role === 'host'
            ? '终局校验：房主权威对局'
            : '终局校验：进行中'
      : '';
    const win = outcome === 'win';
    const draw = outcome === 'draw';
    this.vm.reviewing.value = false;
    this.phase = 'result';
    if (wasReview) {
      this.restoreFinalBoard();
      this.syncVm();
    }
    openResultDialog(
      this.mvvm,
      {
        outcome,
        headline: draw ? '和 棋' : win ? '胜' : '负',
        reason: result.text,
        modeLabel: MODE_NAME[this.vm.mode.value],
        difficultyLabel: online
          ? online.link === 'bluetooth'
            ? '蓝牙联机'
            : '局域网联机'
          : DIFFICULTY_LABEL[this.vm.difficulty.value],
        plies: this.jieqi.ply,
        durationMs: this.elapsedMs(),
        captures: this.captureCounts(),
        recordLine,
        streakLine: online
          ? verifyLine
          : `当前连胜 ${stats.currentStreak} · 最长连胜 ${stats.bestStreak}`,
        ...(online ? { opponentLabel: '对手', againLabel: '再来一局（交换执色）' } : {}),
      },
      {
        onAgain: () => {
          if (this.phase === 'leaving') return;
          if (this.online) {
            this.requestOnlineRematch();
            return;
          }
          this.phase = 'leaving';
          this.redraw();
        },
        onReplay: () => this.enterReview(),
        onMenu: () => {
          if (this.phase === 'leaving') return;
          this.phase = 'leaving';
          this.backToMenu();
        },
        onDismiss: () => {
          // Scrim click / Escape / modal back: same destination as 复盘查看.
          if (this.phase === 'result') this.enterReview();
        },
      },
    );
    return true;
  }

  /**
   * Closes the settlement panel into 复盘 — the programmatic twin of pressing `resultReplay`.
   * Returns whether a settlement layer was closed. Used by the acceptance backdoor's `dismissResult()`.
   */
  dismissResult(): boolean {
    if (this.phase !== 'result') return false;
    this.closeModals();
    this.enterReview();
    return true;
  }

  /**
   * 复盘回放 (1.9): closes the settlement panel into the replay workspace.
   *
   * The timeline is rebuilt from the deal snapshot + the moves this match really played; the replay
   * opens at the finished position in 全视角 (the same picture the endgame reveal just showed) and the
   * board stays locked — stepping and 播放 only change which recorded frame is drawn, never the match.
   */
  private enterReview(): void {
    if (this.phase === 'leaving' || !this.jieqi?.result) return;
    this.phase = 'review';
    this.vm.reviewing.value = true;
    this.clearHintArrow();
    this.pauseReplay();
    const track = this.buildReplayTrack();
    if (!track) return;
    this.vm.replayTotal.value = track.total;
    this.vm.replayPerspective.value = 'full';
    this.vm.replayPly.value = track.total;
    this.refreshReplayLog();
    this.showReplayFrame();
  }

  // ---------------------------------------------------------------------------------------------
  // 1.9: 复盘回放 — step / autoplay / perspective
  // ---------------------------------------------------------------------------------------------

  /** Rebuilds the review timeline from the deal snapshot and the moves this match actually played. */
  private buildReplayTrack(): ReplayTrack | null {
    if (!this.jieqi?.result) return null;
    const events = this.jieqi.moveEvents;
    const initial = this.replayInitial ?? (events.length === 0 ? this.jieqi.board.clone() : null);
    if (!initial) return null;
    this.replayTrack = ReplayTrack.build(initial, events, this.jieqi.mode);
    return this.replayTrack;
  }

  /** Draws the frame currently selected in the ViewModel, through its perspective. */
  private showReplayFrame(): void {
    const track = this.replayTrack;
    if (!track) return;
    const frame = track.frame(this.vm.replayPly.value, this.vm.replayPerspective.value);
    this.vm.replayPly.value = frame.ply;
    this.board.showFrame(frame.board, {
      flipped: frame.flipped,
      revealAll: frame.revealAll,
      fog: frame.fog,
      lastMove: frame.lastMove,
      checkSquare: frame.checkSquare,
    });
    this.vm.replayCaption.value = track.caption(frame.ply, frame.perspective);
    this.vm.status.value = this.vm.replayCaption.value;
  }

  /** Replaces the move log with the rows this perspective would have written down and follows the step. */
  private refreshReplayLog(): void {
    const track = this.replayTrack;
    if (!track) return;
    this.vm.moves.value = track.logRows(this.vm.replayPerspective.value);
    this.scrollLogToCurrent();
  }

  /** Keeps the highlighted row inside the log viewport while stepping or autoplaying. */
  private scrollLogToCurrent(): void {
    this.applyLogScroll();
    // Folding the settlement panel into 复盘 swaps the header and grows the log viewport on the next
    // layout pass; the scroll limits are only final after that, so re-apply once the frame settles.
    // (The callback reads the *current* step, so a rapid burst of taps cannot scroll back to an old one.)
    this.time.delayedCall(60, () => {
      if (this.phase === 'review') this.applyLogScroll();
    });
  }

  /** The log's ScrollView, captured when {@link buildBottom} built it. */
  private logScrollView(): ScrollView | null {
    return this.logScroll;
  }

  /** One scroll adjustment to the step currently selected. */
  private applyLogScroll(): void {
    const scroll = this.logScrollView();
    if (!scroll) return;
    const current = this.vm.replayPly.value;
    if (current <= 0) {
      scroll.setScrollOffset(0);
      return;
    }
    const rows = this.vm.moves.value;
    // Where the highlighted row sits in the (possibly gap-toothed) 迷雾 log; an unseen move falls back
    // to the newest row before it so the view still follows the step.
    let position = -1;
    for (let i = 0; i < rows.length; i++) {
      if ((rows[i] as { index: number }).index <= current) position = i;
      else break;
    }
    if (position < 0) return;
    const rowExtent = 26; // itemExtent (24) + container gap (2), matching the replay move List
    const target = Math.max(0, position * rowExtent - rowExtent * 2);
    const max = typeof scroll.maxOffset === 'number' ? scroll.maxOffset : target;
    scroll.setScrollOffset(Math.min(target, max));
  }

  /** 红方 / 黑方 / 全视角 — switches whose eyes the replay is drawn through, keeping the step. */
  private setReplayPerspective(perspective: ReplayPerspective): void {
    if (this.phase !== 'review' || !this.replayTrack) return;
    if (this.vm.replayPerspective.value === perspective) return;
    this.vm.replayPerspective.value = perspective;
    // Playback deliberately keeps running across a perspective switch: watching the same game through
    // the other side's eyes is the point of the chips.
    this.refreshReplayLog();
    this.showReplayFrame();
  }

  /** Jumps to an exact ply (开局 / 终局), stopping automatic playback first. */
  private replayJumpTo(ply: number): void {
    if (this.phase !== 'review' || !this.replayTrack) return;
    this.pauseReplay();
    this.vm.replayPly.value = this.replayTrack.clamp(ply);
    this.showReplayFrame();
    this.scrollLogToCurrent();
  }

  /** 上一步 / 下一步: one ply, stopping automatic playback. */
  private replayStepBy(delta: number): void {
    if (this.phase !== 'review' || !this.replayTrack) return;
    this.replayJumpTo(this.vm.replayPly.value + delta);
  }

  /** 播放 / 暂停 / 重播: at the final ply, 播放 rewinds to the opening first. */
  private toggleReplayPlay(): void {
    if (this.phase !== 'review' || !this.replayTrack) return;
    if (this.vm.replayPlaying.value) {
      this.pauseReplay();
      return;
    }
    if (this.vm.replayTotal.value <= 0) return;
    if (this.vm.replayAtEnd.value) {
      this.vm.replayPly.value = 0;
      this.showReplayFrame();
      this.scrollLogToCurrent();
    }
    this.vm.replayPlaying.value = true;
    this.stopReplayTimer();
    this.replayTimer = this.time.addEvent({
      delay: REPLAY_STEP_MS,
      loop: true,
      callback: () => this.replayTick(),
    });
  }

  /** One tick of 播放: advance a single ply and stop when the final position is reached. */
  private replayTick(): void {
    if (this.phase !== 'review' || !this.vm.replayPlaying.value || !this.replayTrack) {
      this.pauseReplay();
      return;
    }
    if (this.vm.replayAtEnd.value) {
      this.pauseReplay();
      return;
    }
    this.vm.replayPly.value = Math.min(this.vm.replayTotal.value, this.vm.replayPly.value + 1);
    this.showReplayFrame();
    this.scrollLogToCurrent();
    if (this.vm.replayAtEnd.value) this.pauseReplay();
  }

  /** Stops automatic playback (keeps the current step where it is). */
  private pauseReplay(): void {
    this.stopReplayTimer();
    if (this.vm.replayPlaying.value) this.vm.replayPlaying.value = false;
  }

  private stopReplayTimer(): void {
    if (this.replayTimer) {
      this.replayTimer.remove(false);
      this.replayTimer = null;
    }
  }

  /**
   * Puts the finished, fully revealed board back in the player's own orientation — what the board
   * showed when the settlement panel first opened. Used when 复盘 folds back into 结算.
   */
  private restoreFinalBoard(): void {
    const events = this.jieqi.moveEvents;
    const last = events.at(-1)?.move ?? null;
    this.board.showFrame(this.jieqi.board, {
      flipped: this.player === 'black',
      revealAll: true,
      fog: null,
      lastMove: last,
      checkSquare: null,
    });
  }

  /**
   * Backdoor probe hook: after `setPosition` replaced the board, return the scene to a clean playing
   * state so the next move / resign / back press behaves like one from a freshly started match.
   */
  resetAfterProbe(): void {
    this.closeModals();
    this.pauseReplay();
    this.replayTrack = null;
    this.vm.resetReplay();
    this.matchEpoch += 1;
    this.phase = 'playing';
    this.recorded = false;
    this.lastStats = null;
    this.lastRecordSaved = false;
    this.leavingBoard = false;
    this.vm.reviewing.value = false;
    this.clearHintArrow();
    this.startClock();
    // Any flow that was awaiting an animation when the probe replaced the position is now stale.
    this.busyDepth = 0;
    this.vm.busy.value = false;
    this.vm.thinking.value = false;
    this.vm.thinkingProgress.value = 0;
    this.board.setLocked(false);
    // Same for a probe position: it is the opening of a new match played from the player's side.
    this.board.setFlipped(this.player === 'black');
    // A probe position is the opening position of whatever match gets played from here.
    this.replayInitial = this.jieqi?.board.clone() ?? null;
  }

  /**
   * Draws the hint arrow above the board: a gold shaft from the suggested piece to its destination,
   * with a dark under-stroke so it stays legible over wood and pieces alike. In 迷雾 the arrow is only
   * drawn when both ends are in the player's current vision — a hint must never point into the fog.
   */
  private drawHintArrow(from: number, to: number): void {
    this.clearHintArrow();
    if (this.fogMode && (!this.fogVisible.has(from) || !this.fogVisible.has(to))) return;
    const a = this.board.squareToScene(from);
    const b = this.board.squareToScene(to);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (!Number.isFinite(len) || len < 8) return;
    const ux = dx / len;
    const uy = dy / len;
    const startX = a.x + ux * 20;
    const startY = a.y + uy * 20;
    const tipX = b.x - ux * 6;
    const tipY = b.y - uy * 6;
    const head = Math.min(18, Math.max(10, len * 0.34));
    const baseX = tipX - ux * head;
    const baseY = tipY - uy * head;
    const wingX = uy * (head * 0.62);
    const wingY = -ux * (head * 0.62);
    const g = this.add.graphics();
    g.setDepth(80);
    // Dark under-stroke first, then the gold arrow on top.
    g.lineStyle(9, C.backdrop, 0.5);
    g.lineBetween(startX, startY, baseX, baseY);
    g.fillStyle(C.backdrop, 0.5);
    g.fillTriangle(
      tipX + ux * 3,
      tipY + uy * 3,
      baseX + wingX,
      baseY + wingY,
      baseX - wingX,
      baseY - wingY,
    );
    g.lineStyle(4.5, C.select, 0.95);
    g.lineBetween(startX, startY, baseX, baseY);
    g.fillStyle(C.select, 0.98);
    g.fillTriangle(tipX, tipY, baseX + wingX, baseY + wingY, baseX - wingX, baseY - wingY);
    g.lineStyle(3, C.select, 0.8);
    g.strokeCircle(a.x, a.y, 23);
    this.hintArrow = g;
    this.hintTween = this.tweens.add({
      targets: g,
      alpha: { from: 0.68, to: 1 },
      duration: 520,
      yoyo: true,
      repeat: -1,
      ease: 'Sine.easeInOut',
    });
  }

  private clearHintArrow(): void {
    this.hintTween?.remove();
    this.hintTween = null;
    if (this.hintArrow) {
      this.hintArrow.destroy();
      this.hintArrow = null;
    }
  }

  /** One AI turn: sample worlds (yielding between them), pick a move, play it. */
  private async runAi(): Promise<void> {
    if (this.jieqi.result || this.jieqi.sideToMove !== this.ai) return;
    const epoch = this.matchEpoch;
    this.enter();
    this.clearDanger();
    this.vm.thinking.value = true;
    this.vm.thinkingProgress.value = 0;
    try {
      const decision = await chooseMoveGame(
        this.jieqi,
        { difficulty: this.vm.difficulty.value, seed: randomSeed() ^ (this.aiNonce += 0x9e37) },
        (done, total) => {
          this.vm.thinkingProgress.value = total === 0 ? 1 : done / total;
        },
      );
      // 搜索期间对局已被放弃、替换或认输：丢弃这次结果，不再碰棋盘 / HUD。
      if (this.isStale(epoch) || this.jieqi.result) return;
      // `null` means the AI's fogged view offers nothing at all — a dead position rather than a move
      // to force through.
      if (!decision) {
        this.jieqi.computeResult();
        await this.finishIfOver();
        return;
      }
      // 迷雾: the decision is legal on the AI's *fogged* view, but the real board may refuse it — an
      // unseen piece blocks the path, or the real position checks the AI in a way it cannot see. Walk
      // the scored candidates until the real board accepts one; only if none do, fall back to the real
      // move list, and only then treat the position as dead. A blocked probe is a wasted turn, never a
      // loss the AI did not know it was taking.
      let chosen: Move | null = decision.move;
      if (!this.jieqi.isSelectable(chosen)) {
        chosen =
          decision.candidates.find((candidate) => this.jieqi.isSelectable(candidate.move))?.move ??
          this.jieqi.selectableMoves()[0] ??
          null;
      }
      if (!chosen || !this.jieqi.isSelectable(chosen)) {
        this.jieqi.computeResult();
        await this.finishIfOver();
        return;
      }
      const event = this.jieqi.apply(chosen);
      this.applyFog();
      if (event.duel) {
        await withTimeout(this.playDuel(event), 7500);
      } else {
        await withTimeout(this.board.playMove(this.jieqi.board, event));
      }
      if (this.isStale(epoch)) return;
      this.afterMove(event);
      await this.finishIfOver();
    } finally {
      if (!this.isStale(epoch)) {
        this.vm.thinking.value = false;
        this.vm.thinkingProgress.value = 0;
        this.refreshDanger();
        this.leave();
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // HUD actions
  // ---------------------------------------------------------------------------------------------

  /**
   * The strength of the opponent — and 吃子提示, which is the same dialog.
   *
   * The same dialog the start menu opens, so "困难" means one thing in both places; the choice is
   * persisted by the dialog's callback and applied to the *next* search, which is what makes it safe to
   * change while the computer is thinking. The checkbox is different in one way: it describes the
   * picture, not the engine, so it takes effect on the spot.
   */
  private openDifficultyDialog(): void {
    if (this.locked) return;
    openDifficultyDialog(
      this.mvvm,
      this.vm.difficulty.value,
      (value) => {
        this.vm.difficulty.value = value;
        saveDifficulty(value);
        this.vm.status.value = `难度：${DIFFICULTY_LABEL[value]}（${DIFFICULTY[value].worlds} 个世界 · 深度 ${DIFFICULTY[value].depth}）`;
      },
      {
        value: this.vm.captureHint.value,
        onToggle: (on) => {
          this.vm.captureHint.value = on;
          saveCaptureHint(on);
          this.refreshDanger();
          this.vm.status.value = on ? '吃子提示：开（我方红光，敌方绿光）' : '吃子提示：关';
        },
      },
    );
  }

  /**
   * ？ — the current mode's rules, in a scrollable dialog.
   *
   * The same content the start menu's 玩法 dialog hints at, in full: the board asks "what am I
   * playing?" and the dialog answers with that mode's actual rules, not a one-liner.
   */
  private openModeHelp(): void {
    if (this.locked) return;
    openModeHelpDialog(this.mvvm, this.vm.mode.value);
  }

  /**
   * 菜单 — end this match and go back to the title screen.
   *
   * Leaves through the same door as {@link redraw}; what differs is only where the fade lands.
   */
  backToMenu(): void {
    this.leaveBoard('start');
  }

  /**
   * 新局 — end this match and **draw again**.
   *
   * Not "reshuffle and keep your colour": the side you play is the one thing in this game that is not
   * decided by the board, so a new match has to decide it again. The board hands back to the 定先后
   * screen — the same scene the menu's 开始游戏 reaches, running the same animation — and comes back
   * with whatever that draw says, which may well be the other colour.
   */
  redraw(): void {
    this.leaveBoard('draw');
  }

  /** Fades out and hands the screen to `key`, stopping this scene. */
  private leaveBoard(key: 'start' | 'draw'): void {
    // 重复点击防抖：淡出期间第二次「再来一局 / 返回菜单 / 新局」不得再排一次场景切换。
    if (this.leavingBoard) return;
    this.leavingBoard = true;
    if (this.online) {
      // 联机：中途退出按认输处理并通知对方；终局后退出只是告别（bye）。
      const session = this.online;
      this.online = null;
      session.setListener(null);
      void session.leave('leave');
    }
    this.matchEpoch += 1;
    this.phase = 'leaving';
    this.stopClock();
    this.clearHintArrow();
    this.pauseReplay();
    // Drop any open layer first: the settlement panel may still be up when the backdoor calls this.
    // `phase` is already `leaving`, so the result panel's onClose cannot bounce us into review.
    this.closeModals();
    this.audio.play('click');
    haptics.pulse('light');
    this.cameras.main.fadeOut(280, 0, 0, 0);
    this.cameras.main.once(Phaser.Cameras.Scene2D.Events.FADE_OUT_COMPLETE, () => {
      // 新局 redraws the colour but not the rules: the mode is a decision about the game, and coming
      // back through 定先后 should not quietly change it back to 标准. 菜单 → 开始对局 picks the mode
      // on the start screen again.
      this.scene.start(key, key === 'draw' ? { mode: this.vm.mode.value } : undefined);
    });
  }

  /** Takes back the player's last move together with the AI's reply. */
  async undo(): Promise<void> {
    if (this.online || this.locked || this.jieqi.result || this.jieqi.ply === 0) return;
    const epoch = this.matchEpoch;
    this.enter();
    this.clearDanger();
    let toAi = false;
    try {
      this.clearSelection();
      // Taking a move back means rewinding to *your* turn: if it is yours already, the computer's reply
      // and your own move both have to go. The same two steps are right whichever colour you drew.
      const steps = this.jieqi.sideToMove === this.player ? 2 : 1;
      for (let i = 0; i < steps; i++) {
        const event = this.jieqi.undo();
        if (!event) break;
        // Each undone ply forfeits its visibility record, so the log agrees with the replayed board.
        this.visiblePlies.pop();
        await withTimeout(this.board.playUndo(this.jieqi.board, event));
        if (this.isStale(epoch)) return;
      }
      // 迷雾: fog first, then reconcile — the piece views' visibility is applied against the fog of
      // the position we are rewinding *to*, not the one we just left.
      this.applyFog();
      this.board.reconcile(this.jieqi.board);
      this.board.setLastMove(null);
      // Same visibility gate as `announceCheck`: no glow around a check the player cannot see.
      const checked = this.jieqi.inCheck(this.jieqi.sideToMove)
        ? this.jieqi.board.kingSq[this.jieqi.sideToMove]
        : -1;
      this.board.setCheckSquare(
        checked >= 0 && this.isCheckVisible(this.jieqi.sideToMove) ? checked : null,
      );
      this.syncVm();
      this.vm.status.value = '已悔棋';
      this.audio.play('undo');
      // Undoing the computer's opening move leaves the computer to move again — a player who drew 黑
      // would otherwise sit in front of a board that is waiting for nobody.
      toAi = !this.jieqi.result && this.jieqi.sideToMove === this.ai;
    } finally {
      if (!this.isStale(epoch)) {
        this.refreshDanger();
        this.leave();
      }
    }
    if (toAi && !this.isStale(epoch)) await this.runAi();
  }

  /** Asks the engine for a suggestion and flashes it on the board. */
  async showHint(): Promise<ScoredMove[]> {
    if (this.online || this.locked || this.jieqi.result || this.jieqi.sideToMove !== this.player) return [];
    this.enter();
    try {
      this.vm.status.value = '正在计算提示…';
      const decision = await chooseMoveGame(this.jieqi, {
        difficulty: 'normal',
        seed: randomSeed(),
      });
      const candidates: ScoredMove[] = decision?.candidates ?? [];
      // 迷雾: never suggest a move whose destination the player cannot see — the arrow, the selection
      // and the notation would all name the very square the mist is hiding.
      const best = this.fogMode
        ? candidates.find((candidate) => this.fogVisible.has(candidate.move.to))
        : candidates[0];
      if (!best) {
        this.vm.status.value = '当前没有可以提示的着法';
        return [];
      }
      this.clearHintArrow();
      this.board.setSelection(best.move.from);
      this.board.setLegalTargets([{ square: best.move.to }]);
      // 场景层提示箭头：从建议棋子指向落点（迷雾下只在两端都在视野内时才画）。
      this.drawHintArrow(best.move.from, best.move.to);
      this.selected = best.move.from;
      this.legalForSelected = this.jieqi
        .legalMoves(this.player)
        .filter((move) => move.from === best.move.from);
      // 玩家友好措辞：引擎分只是“形势评估”，不是确定的胜率。
      this.vm.status.value = `提示：${best.notation} · 形势评估 ${this.hintEvaluation(best.score)}（仅供参考，非胜率）`;
      haptics.pulse('selection');
      return candidates;
    } finally {
      this.leave();
    }
  }

  /** Turns an engine centipawn score into words that do not pretend to be a win percentage. */
  private hintEvaluation(score: number): string {
    if (!Number.isFinite(score)) return '—';
    if (score >= 50_000) return '胜势';
    if (score <= -50_000) return '劣势';
    const rounded = Math.round(score);
    return `${rounded > 0 ? '+' : ''}${rounded}`;
  }

  resign(): void {
    if (this.jieqi.result || this.phase === 'leaving') return;
    const online = this.online;
    if (online) {
      // 房主：本地立即生效并广播；客机：等房主回 over（成功或失败都要解锁）。
      this.enter();
      void online
        .resign()
        .then(() => {
          if (!this.online || this.phase === 'leaving') return;
          this.pullOnlineGame();
          this.clearSelection();
          this.syncVm();
          return this.finishIfOver();
        })
        .catch((error: unknown) => {
          if (this.phase !== 'leaving' && !this.jieqi.result) {
            this.vm.status.value = error instanceof Error ? error.message : '认输请求未送达';
          }
        })
        .finally(() => {
          if (this.phase !== 'leaving') this.leave();
        });
      return;
    }
    this.enter();
    this.jieqi.resign(this.player);
    this.clearSelection();
    this.syncVm();
    void this.finishIfOver().finally(() => this.leave());
  }

  /**
   * The mixer — the shared dialog, so the board and the menu offer the same one.
   *
   * A drag is heard while it happens: the music channel immediately, the effects channel on the next
   * cue (and on the short preview the slider fires, so "is this too quiet?" has an answer without
   * leaving the dialog).
   */
  openVolumeDialog(): void {
    if (this.locked) return;
    openVolumeDialog(this.mvvm, this.audio);
  }

  /**
   * A yes/no dialog, built with the DSL and hosted by the plugin's modal stack.
   *
   * `onNo` (optional) makes the dialog non-dismissible and routes 取消 / hardware Back / any forced
   * close that was not an explicit answer to it — used by the rematch invitation so the offer is
   * always answered one way or the other.
   */
  private confirm(
    title: string,
    body: string,
    onYes: () => void,
    force = false,
    onNo?: () => void,
  ): void {
    if ((!force && this.locked) || this.phase === 'leaving') return;
    let answered = false;
    this.mvvm.modal.open(
      () => {
        Panel({ variant: 'surface', radius: 12, padding: 16, width: 316, gap: 12 }, () => {
          Text(title, { size: 'lg', name: 'confirmTitle' });
          Text(body, { size: 'sm', tone: 'muted', wrap: true, name: 'confirmBody' });
          Row({ gap: 8, justifyContent: 'end', width: 'fill', alignItems: 'center' }, () => {
            Button('取消', {
              variant: 'ghost',
              size: 'sm',
              width: 104,
              // Named so an acceptance run can press them with a real mouse click, like every other
              // control in the game.
              name: 'confirmCancel',
              onClick: this.tap(() => {
                answered = true;
                this.mvvm.modal.closeTop();
                onNo?.();
              }),
            });
            Button('确定', {
              variant: 'primary',
              size: 'sm',
              width: 104,
              name: 'confirmOk',
              onClick: this.tap(() => {
                answered = true;
                this.mvvm.modal.closeTop();
                onYes();
              }),
            });
          });
        });
      },
      {
        name: 'confirm',
        scrim: 0.6,
        dismissible: onNo === undefined,
        onClose: () => {
          if (!answered) {
            answered = true;
            onNo?.();
          }
        },
      },
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Probes for the acceptance backdoor
  // ---------------------------------------------------------------------------------------------

  get engine(): JieqiGame {
    return this.jieqi;
  }

  /** The colour the draw handed the player. */
  get playerColor(): Color {
    return this.player;
  }

  /** The colour the computer plays. */
  get aiColor(): Color {
    return this.ai;
  }

  /** 联机对局会话；人机对局为 null（验收探针与测试读取）。 */
  get onlineMatch(): OnlineSession | null {
    return this.online;
  }

  /** 标准 or 混斗 — what this match was dealt as. */
  get gameMode(): GameMode {
    return this.vm.mode.value;
  }

  get isBusy(): boolean {
    return this.locked || this.vm.thinking.value;
  }

  /** Where the match is in its life — what the acceptance backdoor's `resultState()` reports. */
  get matchPhase(): MatchPhase {
    return this.phase;
  }

  /** True while the finished board is being inspected with the settlement panel closed (复盘). */
  get isReviewing(): boolean {
    return this.phase === 'review';
  }

  /** True while the board is drawn from black's side — play: the drawn colour; 复盘: the perspective. */
  get boardFlipped(): boolean {
    return this.board.orientationFlipped;
  }

  /**
   * Backdoor probe for 复盘回放: the step, perspective, playback and what the board is actually
   * drawing right now, or `null` when the scene is not in review.
   */
  replayProbe(): {
    active: boolean;
    ply: number;
    total: number;
    perspective: ReplayPerspective;
    playing: boolean;
    flipped: boolean;
    fogTiles: number;
    visiblePieces: number;
    faceUpCount: number;
    caption: string;
    logRows: number;
    logOffset: number;
    logMaxOffset: number;
  } | null {
    if (this.phase !== 'review' || !this.replayTrack) return null;
    const scroll = this.logScrollView();
    return {
      active: true,
      ply: this.vm.replayPly.value,
      total: this.vm.replayTotal.value,
      perspective: this.vm.replayPerspective.value,
      playing: this.vm.replayPlaying.value,
      flipped: this.board.orientationFlipped,
      fogTiles: this.board.fogTileCount,
      visiblePieces: this.board.visiblePieceCount,
      faceUpCount: this.board.faceUpCount,
      caption: this.vm.replayCaption.value,
      logRows: this.vm.moves.value.length,
      logOffset: scroll?.offset ?? -1,
      logMaxOffset: scroll?.maxOffset ?? -1,
    };
  }

  /** True while the gold hint arrow is drawn above the board. */
  get hintArrowVisible(): boolean {
    return this.hintArrow !== null;
  }

  /** True once this match has been written to the local record (diagnostic). */
  get hasRecordedResult(): boolean {
    return this.recorded;
  }

  get selection(): number | null {
    return this.selected;
  }

  squarePoint(square: number): { x: number; y: number } {
    return this.board.squareToScene(square);
  }

  squaresUnderAttack(color: Color): number[] {
    const out: number[] = [];
    for (let sq = 0; sq < 90; sq++) if (isSquareAttacked(this.jieqi.board, sq, color)) out.push(sq);
    return out;
  }

  /**
   * The squares 吃子提示 is currently ringing, as `{ own, foe }` square lists.
   *
   * Answers from the same predicate the overlay draws from, so an acceptance run reads the rule rather
   * than a screenshot of it — and reads it whether or not the checkbox is on, which is what lets the two
   * be compared.
   */
  dangerSquares(): { own: number[]; foe: number[] } {
    const board = this.dangerBoard();
    return {
      own: hangingSquares(board, this.player),
      foe: hangingSquares(board, this.ai),
    };
  }

  /** 迷雾 state the acceptance backdoor reads: how many squares the board is actually fogging. */
  get fogTileCount(): number {
    return this.board.fogTileCount;
  }

  /** True while this match is 迷雾. */
  get isFogMode(): boolean {
    return this.jieqi.mode === 'fog';
  }

  /** How many rings the board is actually drawing right now. */
  get dangerMarkCount(): number {
    return this.board.dangerMarkCount;
  }

  /** 吃子提示 on/off, through the same setter the dialog's checkbox uses. */
  get captureHint(): boolean {
    return this.vm.captureHint.value;
  }

  setCaptureHint(on: boolean): void {
    this.vm.captureHint.value = on;
    saveCaptureHint(on);
    this.refreshDanger();
  }

  /** Every legal move of the side to move, split by whether 禁止循环追棋 allows it. */
  repetitionProbe(): { allowed: string[]; forbidden: string[] } {
    const label = (move: Move): string => `${move.from}-${move.to}`;
    const allowed: string[] = [];
    const forbidden: string[] = [];
    for (const move of this.jieqi.legalMoves()) {
      (this.jieqi.wouldRepeat(move) ? forbidden : allowed).push(label(move));
    }
    return { allowed, forbidden };
  }

  /**
   * True once the turn loop is idle and the pieces have stopped moving — what an acceptance run waits
   * on. Deliberately *not* "zero tweens": the pulsing move hints and the check glow never end, and the
   * sparks from a capture legitimately outlive the move that threw them.
   */
  get settled(): boolean {
    return !this.isBusy && !this.board.animating;
  }

  /** Diagnostic only: how many tweens the scene is carrying right now, decorations included. */
  get tweenCount(): number {
    return this.tweens.getTweens().length;
  }

  /** Waits for `settled`, or gives up after `ms` so a stuck tween cannot hang the harness. */
  async settle(ms = 10000): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (this.settled) return true;
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
    }
    return this.settled;
  }

  /** Plays one ply with the AI *for whichever side is to move* — the self-play the harness drives. */
  async playAiPly(difficulty: Difficulty = 'easy'): Promise<boolean> {
    if (this.locked || this.jieqi.result) return false;
    if (this.jieqi.sideToMove === this.ai) {
      await this.runAi();
      return true;
    }
    const decision = await chooseMoveGame(
      this.jieqi,
      { difficulty, seed: randomSeed() ^ (this.aiNonce += 0x85eb) },
      () => undefined,
    );
    if (!decision) return false;
    await this.play(decision.move, false);
    return true;
  }
}
