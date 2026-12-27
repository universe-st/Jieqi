/**
 * The board: the wooden panel, the grid, the pieces, and every animation that plays on them.
 *
 * The board is drawn with native Phaser rather than laid out by phaser-mvvm, and that split is the
 * framework's own advice — MVVM owns the HUD, ordinary Phaser owns the game. A 90-intersection board
 * with tweens, hit testing and z-ordering is game, not UI chrome.
 */

import Phaser from 'phaser';
import type { Board } from '../core/board';
import type { CapturedInfo, DuelInfo, MoveEvent } from '../core/rules';
import { type Move, SQUARES } from '../core/types';
import { dust, impact, landingRipple } from './fx';
import {
  BOARD_HEIGHT,
  BOARD_MARGIN,
  BOARD_WIDTH,
  C,
  CELL,
  PIECE_RADIUS,
  SERIF_STACK,
  hex,
  localToSquare,
  squareToLocal,
} from './palette';
import { PieceView, REVEALED_ALPHA } from './PieceView';
import { BAKE_SCALE } from './render-scale';
import { TEX } from './textures';

/**
 * The audible moments of a board animation.
 *
 * The board reports *when* something happened, not what it should sound like — the view stays free of
 * any knowledge of the soundtrack, and the scene decides which cue maps to which recording.
 */
export type BoardCue = 'deal' | 'place' | 'reveal' | 'capture';

export interface BoardViewOptions {
  /** Called with a board square whenever the player taps one. */
  onSquare: (square: number) => void;
  /** Called at the exact frame a cue-worthy thing happens, so the sound lands with the picture. */
  onCue?: (cue: BoardCue) => void;
  /**
   * Draw the board from black's side — 将 at the bottom, 帅 at the top.
   *
   * The engine has exactly one coordinate system (square 0 is black's back rank, square 89 is red's),
   * and it does not move: notation, the AI and the move log all speak it. What changes is only *where
   * that square is drawn*, which is why this flips a mapping rather than rotating the board — rotating
   * the container would put every 帅 upside down, and rotating each view with it would make the whole
   * board unreadable.
   */
  flipped?: boolean;
}

/**
 * One 吃子提示 mark: a square holding a piece that can be taken for free.
 *
 * The tone is relative to the *player*, not to red and black: `own` is a piece of theirs at the bottom of
 * the screen whoever drew which colour, which is why this is not spelled as a `Color`.
 */
export interface DangerMark {
  square: number;
  /** `own` — the player's piece, in red. `foe` — the computer's, in green. */
  tone: 'own' | 'foe';
}

export class BoardView {
  readonly root: Phaser.GameObjects.Container;

  private readonly scene: Phaser.Scene;
  private readonly options: BoardViewOptions;
  private readonly markGfx: Phaser.GameObjects.Graphics;
  private readonly dangerLayer: Phaser.GameObjects.Container;
  private readonly targetLayer: Phaser.GameObjects.Container;
  private readonly pieceLayer: Phaser.GameObjects.Container;
  private readonly fogLayer: Phaser.GameObjects.Container;
  private readonly checkGlow: Phaser.GameObjects.Image;
  private readonly pieces = new Map<number, PieceView>();
  private readonly targets: Phaser.GameObjects.Image[] = [];
  private readonly dangerMarks: Phaser.GameObjects.Image[] = [];
  /** One fog tile per square, `null` while the square is in view. */
  private readonly fogTiles: (Phaser.GameObjects.Image | null)[] = new Array(SQUARES).fill(null);
  /** The drifting mist wisps — the "particle" half of 迷雾. */
  private readonly fogParticles: Phaser.GameObjects.Image[] = [];
  /**
   * The squares currently in view, or `null` while fog is off.
   *
   * Read by {@link reconcile} to hide the piece views standing on fogged squares — a fogged square
   * must not render its piece at all, not merely cover it, so nothing can ever leak through the
   * mist. `null` (标准/混斗, and the end-of-match reveal) shows everything.
   */
  private fogVisible: ReadonlySet<number> | null = null;

  /**
   * Whether the board is drawn from black's side.
   *
   * Every square ↔ position conversion in this class goes through {@link local} or
   * {@link logicalSquare}, so this is the only place the orientation exists. The pieces themselves are
   * never told: a `PieceView` is placed at a position and draws its own glyph upright, whichever side
   * of the board that position happens to be.
   */
  private flipped: boolean;
  /** 楚河 · 汉界 for both orientations; switching flips which trio is visible (see {@link setFlipped}). */
  private readonly riverNormal: Phaser.GameObjects.GameObject[];
  private readonly riverFlipped: Phaser.GameObjects.GameObject[];

  private selection: number | null = null;
  private legalTargets: number[] = [];
  /** The subset of `legalTargets` where the piece would land hanging — drawn red instead of green. */
  private dangerTargets: ReadonlySet<number> = new Set();
  /** Squares where the selected piece's move would expose its own general — drawn as red X's. */
  private sendsCheck: ReadonlySet<number> = new Set();
  private lastMove: Move | null = null;
  private checkSquare: number | null = null;
  private locked = false;
  /**
   * True once the match is over and every remaining 暗子 has been turned up (see {@link revealHidden}).
   *
   * Held rather than inferred, because `reconcile` has to keep agreeing with it: the engine still says
   * those pieces are `hidden`, so the safety net that makes the views match the engine would happily
   * turn them all face down again a frame after the reveal.
   */
  private over = false;
  /**
   * How many board animations are in flight.
   *
   * Tracked here rather than inferred from Phaser's tween list, because plenty of tweens on this board
   * are *decorative and endless* — the pulsing legal-move rings, the check glow — and a few more are
   * fire-and-forget particles that outlive the move that threw them. "Is the board at rest?" has to
   * mean "have the pieces stopped moving", not "are there zero tweens anywhere".
   */
  private pending = 0;

  constructor(scene: Phaser.Scene, x: number, y: number, options: BoardViewOptions) {
    this.scene = scene;
    this.options = options;
    this.flipped = options.flipped === true;
    this.riverNormal = riverLabels(scene, false);
    this.riverFlipped = riverLabels(scene, true);
    for (const label of this.riverFlipped) {
      (label as Phaser.GameObjects.Text).setVisible(this.flipped);
    }
    for (const label of this.riverNormal) {
      (label as Phaser.GameObjects.Text).setVisible(!this.flipped);
    }
    // Created up front so the hit handler below can safely read `this.root` at click time.
    this.root = scene.add.container(x, y, []);

    // The whole static panel — wood, bevels, gilt frame, river wash, grid and brackets — is one baked
    // texture (`textures.ts` / `canvas-art.ts`), drawn at BAKE_SCALE and displayed at exactly the
    // geometry constants every hit test already uses.
    const boardImg = scene.add
      .image(0, 0, TEX.boardPanel)
      .setOrigin(0, 0)
      .setDisplaySize(BOARD_WIDTH, BOARD_HEIGHT);

    this.markGfx = scene.make.graphics({ x: 0, y: 0 }, false);
    this.checkGlow = scene.add
      .image(0, 0, TEX.glowRed)
      .setOrigin(0.5)
      .setDisplaySize(CELL * 1.7, CELL * 1.7)
      .setAlpha(0);

    // Legal-move dots sit under the pieces, so a piece never hides one. The 吃子提示 halos go under them
    // both: a glow is a property of the square, not something to cover the piece standing on it.
    this.dangerLayer = scene.add.container(0, 0, []);
    this.targetLayer = scene.add.container(0, 0, []);
    this.pieceLayer = scene.add.container(0, 0, []);
    // 迷雾 sits *above* every board element — pieces, marks, rings, glows — because its job is to hide
    // them. Only the hit rectangle stays on top, so a fogged square is still tappable: the player may
    // move blind into the mist, and the engine resolves the tap against the truth.
    this.fogLayer = scene.add.container(0, 0, []);

    const hit = scene.add
      .rectangle(BOARD_WIDTH / 2, BOARD_HEIGHT / 2, BOARD_WIDTH, BOARD_HEIGHT, 0x000000, 0)
      .setOrigin(0.5)
      .setInteractive({ useHandCursor: true });
    hit.on('pointerdown', (pointer: Phaser.Input.Pointer) => {
      if (this.locked) return;
      const at = localToSquare(pointer.worldX - this.root.x, pointer.worldY - this.root.y);
      const square = this.logicalSquare(at);
      if (square !== null) options.onSquare(square);
    });

    this.root.add([
      boardImg,
      ...this.riverNormal,
      ...this.riverFlipped,
      this.checkGlow,
      this.markGfx,
      this.dangerLayer,
      this.targetLayer,
      this.pieceLayer,
      this.fogLayer,
      hit,
    ]);
  }

  /**
   * Where a logical square is drawn, in board-local pixels.
   *
   * The mirror is `89 - square`, which is the same as rotating the board 180°: a 9×10 grid indexed
   * `y * 9 + x` maps `(x, y)` to `(8 - x, 9 - y)`, and `(9 - y) * 9 + (8 - x) = 89 - (9y + x)`. It is its
   * own inverse, which is what lets {@link logicalSquare} share it.
   */
  private local(square: number): { x: number; y: number } {
    return squareToLocal(this.flipped ? SQUARES - 1 - square : square);
  }

  /** The logical square drawn at a board-local square index, or `null`. */
  private logicalSquare(shown: number | null): number | null {
    if (shown === null) return null;
    return this.flipped ? SQUARES - 1 - shown : shown;
  }

  /** Board-local to scene coordinates — what the acceptance backdoor reports for a square. */
  squareToScene(square: number): { x: number; y: number } {
    const local = this.local(square);
    return { x: this.root.x + local.x, y: this.root.y + local.y };
  }

  get pieceCount(): number {
    return this.pieces.size;
  }

  /** How many piece views are currently drawn (pieces on fogged squares are not) — diagnostic. */
  get visiblePieceCount(): number {
    let count = 0;
    for (const view of this.pieces.values()) if (view.visible) count += 1;
    return count;
  }

  /** How many drawn piece views currently show a face — 全视角 makes this equal {@link visiblePieceCount}. */
  get faceUpCount(): number {
    let count = 0;
    for (const view of this.pieces.values()) if (view.visible && !view.isHidden) count += 1;
    return count;
  }

  /** True while the board is drawn from black's side. */
  get orientationFlipped(): boolean {
    return this.flipped;
  }

  /** True while a piece is in flight, being flipped, or being dealt. */
  get animating(): boolean {
    return this.pending > 0;
  }

  private async track<T>(work: Promise<T>): Promise<T> {
    this.pending += 1;
    try {
      return await work;
    } finally {
      this.pending -= 1;
    }
  }

  /** Blocks taps while an animation or the AI is in flight. */
  setLocked(locked: boolean): void {
    this.locked = locked;
  }

  get isLocked(): boolean {
    return this.locked;
  }

  // ---------------------------------------------------------------------------------------------
  // Pieces
  // ---------------------------------------------------------------------------------------------

  /** Creates a view for every piece on the board, at its square, with no animation. */
  rebuild(board: Board): void {
    this.over = false;
    for (const view of this.pieces.values()) view.destroy();
    this.pieces.clear();
    for (let sq = 0; sq < SQUARES; sq++) {
      const piece = board.at(sq);
      if (!piece) continue;
      const view = this.spawn(board, piece.id, sq);
      if (!piece.hidden) view.showFace(piece.kind);
    }
    this.checkGlow.setPosition(0, 0).setAlpha(0);
    this.setDangerMarks([]);
  }

  /**
   * The opening: every piece drops onto its square from its own edge of the board.
   *
   * "Its own edge" is read off the drawn position rather than off the colour, so a flipped board has
   * the red army falling in from the top without this needing to know that it is flipped.
   */
  async deal(board: Board): Promise<void> {
    // A new match is dealt onto the *same* view object, so the previous match's endgame reveal has to be
    // forgotten here or the fresh board would come up face up and dimmed.
    this.over = false;
    for (const view of this.pieces.values()) view.destroy();
    this.pieces.clear();
    this.options.onCue?.('deal');

    const jobs: Promise<void>[] = [];
    let index = 0;
    for (let sq = 0; sq < SQUARES; sq++) {
      const piece = board.at(sq);
      if (!piece) continue;
      const view = this.spawn(board, piece.id, sq);
      if (!piece.hidden) view.showFace(piece.kind);
      // 迷雾: a piece dealt onto a square outside the player's vision is never shown — not even while
      // it drops in. The fog must own that square from the first frame, or the opening deal and the
      // computer's first move would leak what the mist is supposed to keep.
      if (this.fogVisible !== null && !this.fogVisible.has(sq)) view.setVisible(false);
      const local = this.local(sq);
      const fromY = local.y > BOARD_HEIGHT / 2 ? BOARD_HEIGHT + 90 : -90;
      // 22 ms apart: a brisk, even pour that finishes in about a second (the scene's seatbelt is 3 s).
      jobs.push(view.dropIn(local.x, local.y, index * 22, fromY));
      index += 1;
    }
    await this.track(Promise.all(jobs));
  }

  /**
   * 对局结束：把还扣着的暗子全部翻开，并压到半透明。
   *
   * The board is the one thing in jieqi that withholds, and it withholds on purpose: a hidden piece is
   * hidden from its *owner* too. That is worth nothing once the result is decided, and it is actively
   * unsatisfying — a game that ends with half the board face down never says what was actually on it. So
   * the ending turns every remaining 暗子 over, in a wave from one end of the board to the other, and
   * leaves them dimmed so they are never confused with the pieces that were played face up.
   *
   * Tracked like any other board animation: the returned promise resolves when the last piece has
   * turned over, so the scene can play the reveal as a visible beat *before* the settlement sheet
   * covers the board. `settled` therefore also accounts for the reveal.
   */
  revealHidden(board: Board): Promise<void> {
    this.over = true;
    const jobs: Promise<void>[] = [];
    let index = 0;
    for (let sq = 0; sq < SQUARES; sq++) {
      const piece = board.at(sq);
      if (!piece || !piece.hidden) continue;
      const view = this.pieces.get(piece.id) ?? this.spawn(board, piece.id, sq);
      // 26 ms apart, capped: a wave that reads as one gesture rather than twenty separate events. A
      // worst case board (30 暗子, nothing turned over all game) sweeps in 0.76 s and is done turning
      // in about 1.15 s, which is the right price for the last thing the player sees.
      jobs.push(this.track(view.revealHidden(piece.kind, Math.min(index * 26, 760))));
      index += 1;
    }
    return Promise.all(jobs).then(() => undefined);
  }

  /** True once the endgame reveal has been asked for. */
  get isOver(): boolean {
    return this.over;
  }

  /**
   * 复盘回放: puts the picture on one recorded frame, with no move animation.
   *
   * A review can jump anywhere — a step back, a log-row jump, a perspective switch, or the tick of
   * 播放 — so this is the deterministic "show exactly this state" entry point. `reconcile` makes the
   * piece views agree with the snapshot (moving, spawning and destroying as needed); the highlights
   * and mist are then set from the same frame, instantaneously, so rapid stepping can never pile up
   * tweens or let a previous step's fog linger.
   */
  showFrame(
    board: Board,
    frame: {
      flipped: boolean;
      revealAll: boolean;
      fog: ReadonlySet<number> | null;
      lastMove: Move | null;
      checkSquare: number | null;
    },
  ): void {
    this.setFlipped(frame.flipped);
    this.over = frame.revealAll;
    this.setFog(frame.fog, true);
    this.setSelection(null);
    this.setLegalTargets([]);
    this.setSendsCheck(new Set());
    this.setDangerMarks([]);
    this.lastMove = frame.lastMove;
    this.checkSquare = frame.checkSquare;
    this.scene.tweens.killTweensOf(this.checkGlow);
    if (frame.checkSquare === null) {
      this.checkGlow.setPosition(0, 0).setAlpha(0).setScale(1);
    } else {
      const local = this.local(frame.checkSquare);
      this.checkGlow.setPosition(local.x, local.y).setAlpha(0.82).setScale(1);
    }
    this.redrawMarks();
    this.reconcile(board, true);
  }

  /**
   * Re-orients the board at runtime — how 复盘 switches between 红方 and 黑方 perspective.
   *
   * Only the picture turns: the engine's coordinates never move. Everything that was placed through
   * `local()` is dropped here (fog tiles, legal-move rings, selection, last-move brackets, check glow)
   * and the piece views are repositioned by the `reconcile` that {@link showFrame} runs next.
   */
  setFlipped(flipped: boolean): void {
    if (this.flipped === flipped) return;
    this.flipped = flipped;
    for (const label of this.riverNormal) (label as Phaser.GameObjects.Text).setVisible(!flipped);
    for (const label of this.riverFlipped) (label as Phaser.GameObjects.Text).setVisible(flipped);
    this.clearFogLayer();
    this.fogVisible = null;
    for (const image of this.targets) {
      this.scene.tweens.killTweensOf(image);
      image.destroy();
    }
    this.targets.length = 0;
    this.selection = null;
    this.legalTargets = [];
    this.dangerTargets = new Set();
    this.sendsCheck = new Set();
    this.lastMove = null;
    this.checkSquare = null;
    this.scene.tweens.killTweensOf(this.checkGlow);
    this.checkGlow.setPosition(0, 0).setAlpha(0).setScale(1);
    this.redrawMarks();
  }

  private spawn(board: Board, pieceId: number, square: number): PieceView {
    const piece = board.at(square);
    const local = this.local(square);
    const view = new PieceView(this.scene, local.x, local.y, pieceId, piece?.color ?? 'red', {
      hidden: piece?.hidden ?? true,
    });
    this.pieces.set(pieceId, view);
    this.pieceLayer.add(view);
    return view;
  }

  private viewOf(pieceId: number): PieceView | undefined {
    return this.pieces.get(pieceId);
  }

  // ---------------------------------------------------------------------------------------------
  // Animations
  // ---------------------------------------------------------------------------------------------

  /**
   * Plays a move: the captured piece dies, the mover glides across, and a face-down piece turns over
   * on the way. Resolves once everything has settled, so the caller can hand the turn over afterwards.
   */
  async playMove(board: Board, event: MoveEvent): Promise<void> {
    const target = this.local(event.move.to);
    const jobs: Promise<void>[] = [];

    if (event.captured) jobs.push(this.playCapture(event.captured, target));

    const mover = this.viewOf(event.pieceId);
    const kind = event.revealedKind;
    if (mover) {
      // 迷雾: a piece leaving the mist becomes visible *while it travels*, not suddenly at the
      // landing (user 1.5.4). `mover.visible` records the pre-move fog verdict — hidden means it
      // stood in fog; the destination's visibility is the post-move mist, which the scene already
      // set before calling playMove. It fades in over the glide (glideTo's fadeIn).
      const emerges =
        !mover.visible && this.fogVisible !== null && this.fogVisible.has(event.move.to);
      const glide = mover.glideTo(target.x, target.y, {
        fadeIn: emerges,
        // The stone knock, the faint ripple and the dust all land on the frame the piece touches down —
        // not when the squash that follows has finished settling.
        onTouchdown: () => {
          this.options.onCue?.('place');
          landingRipple(this.scene, target.x, target.y, this.pieceLayer.depth + 4);
          dust(this.scene, target.x, target.y, this.pieceLayer.depth + 5);
        },
      });
      // Turn the piece over during the flight, so the reveal is part of the move rather than a
      // separate event after it: 90 ms in, the flip's spring-back lands about when the piece does.
      const flip =
        event.wasHidden && kind
          ? new Promise<void>((resolve) => {
              this.scene.time.delayedCall(90, () => {
                this.options.onCue?.('reveal');
                void mover.flipTo(kind).then(resolve);
              });
            })
          : Promise.resolve();
      jobs.push(
        (async () => {
          await glide;
          await flip;
        })(),
      );
    }

    await this.track(Promise.all(jobs));
    this.reconcile(board);
    // 迷雾 (user 1.5.6): an enemy piece that captured while standing out of the player's vision — the
    // player saw their piece die but not who did it. Show the capturer for a beat (still face-down:
    // the fog may hide identity, not the fact of the capture), then let the mist swallow it again.
    // King captures are excluded — capturing the general ends the game, and the endgame reveal shows
    // everything anyway.
    const mistCapturer =
      event.captured !== null &&
      event.captured.kind !== 'K' &&
      mover !== undefined &&
      this.fogVisible !== null &&
      !this.fogVisible.has(event.move.to);
    if (mistCapturer) {
      await this.flashCapturer(mover as PieceView);
      this.reconcile(board);
    }
  }

  /**
   * 迷雾: briefly reveal a capturer that sits out of the player's vision, then hide it again.
   *
   * Fades in fast, holds about a second (long enough to see whose piece just died and where the eater
   * stands), then dissolves back into the mist and stops rendering.
   */
  private flashCapturer(view: PieceView): Promise<void> {
    view.setVisible(true).setAlpha(0);
    return new Promise((resolve) => {
      this.scene.tweens.add({ targets: view, alpha: 1, duration: 150, ease: 'Quad.easeOut' });
      this.scene.time.delayedCall(1000, () => {
        this.scene.tweens.add({
          targets: view,
          alpha: 0,
          duration: 320,
          ease: 'Quad.easeIn',
          onComplete: () => {
            view.setVisible(false);
            resolve();
          },
        });
      });
    });
  }

  /**
   * The 一骑讨 (rule F6) finale: the charging king darts down the revealed file — with the golden
   * aura — and the duel resolves: a clear run ends with the enemy king spinning away (win), a
   * collision ends with the charging king dying on the blocker (loss).
   *
   * The scene has already revealed the file (the mist off `duel.line`) before calling this, so the
   * player sees the field the king is about to charge into.
   */
  async playDuelCharge(board: Board, event: MoveEvent): Promise<void> {
    const duel = event.duel as DuelInfo;
    const jobs: Promise<void>[] = [];
    const mover = this.viewOf(event.pieceId);
    if (duel.won) {
      if (event.captured) jobs.push(this.playCapture(event.captured, this.local(event.move.to)));
    }
    if (mover) {
      const target = duel.won
        ? this.local(event.move.to)
        : this.local(duel.blocker ?? event.move.to);
      // A king charging out of the mist starts invisible and burns in on the way.
      const emerges = !mover.visible;
      jobs.push(
        (async () => {
          await mover.chargeTo(target.x, target.y, { fadeIn: emerges });
          this.options.onCue?.('place');
          dust(this.scene, target.x, target.y, this.pieceLayer.depth + 5);
          if (!duel.won) {
            // The charge hit a blocker: the king itself is eaten — it spins away where it fell, the
            // blocker stays, and the enemy general never moved.
            this.options.onCue?.('capture');
            impact(this.scene, target.x, target.y, C.cinnabar, {
              depth: this.pieceLayer.depth + 6,
            });
            this.pieces.delete(event.pieceId);
            await mover.spinAway().then(() => mover.destroy());
          }
        })(),
      );
    }
    await this.track(Promise.all(jobs));
    this.reconcile(board);
  }

  /** Rewinds a move, for 悔棋. */
  async playUndo(board: Board, event: MoveEvent): Promise<void> {
    return this.track(this.runUndo(board, event));
  }

  private async runUndo(board: Board, event: MoveEvent): Promise<void> {
    const from = this.local(event.move.from);
    const to = this.local(event.move.to);
    const mover = this.viewOf(event.pieceId);

    if (event.captured) {
      // A captured piece comes back as a fresh view. A piece taken face down comes back face down,
      // because that is the only thing anybody ever knew about it.
      const captured = event.captured;
      const view = new PieceView(this.scene, to.x, to.y, captured.pieceId, captured.color, {
        hidden: captured.hidden,
      });
      if (captured.kind) view.showFace(captured.kind);
      view.setScale(0.2).setAlpha(0);
      this.pieces.set(captured.pieceId, view);
      this.pieceLayer.add(view);
      this.scene.tweens.add({
        targets: view,
        scale: 1,
        alpha: 1,
        duration: 260,
        ease: 'Back.easeOut',
      });
    }

    if (mover) {
      await mover.glideTo(from.x, from.y);
      if (event.wasHidden) mover.showHidden();
    }

    this.reconcile(board);
  }

  private playCapture(captured: CapturedInfo, at: { x: number; y: number }): Promise<void> {
    const view = this.viewOf(captured.pieceId);
    this.pieces.delete(captured.pieceId);
    if (!view) return Promise.resolve();
    this.options.onCue?.('capture');
    impact(this.scene, at.x, at.y, captured.hidden ? C.goldDim : C.cinnabar, {
      depth: this.pieceLayer.depth + 6,
      sparks: 7,
      spread: 44,
    });
    return view.spinAway().then(() => view.destroy());
  }

  /**
   * Makes the views agree with the engine exactly.
   *
   * Called after every animation. It is the safety net that keeps a dropped tween, an interrupted flip
   * or an undo from leaving a piece drawn on the wrong square — and it is cheap, because it only ever
   * touches what is already on the board.
   */
  reconcile(board: Board, instant = false): void {
    const seen = new Set<number>();
    for (let sq = 0; sq < SQUARES; sq++) {
      const piece = board.at(sq);
      if (!piece) continue;
      seen.add(piece.id);
      const local = this.local(sq);
      let view = this.pieces.get(piece.id);
      if (!view) {
        view = this.spawn(board, piece.id, sq);
      }
      this.scene.tweens.killTweensOf(view);
      view.resetPose();
      view.setPosition(local.x, local.y);
      // The engine still calls an unplayed piece `hidden` after the match is over; the board does not.
      const dimmed = this.over && piece.hidden;
      // 迷雾: a piece standing on a fogged square is not rendered at all — hiding it by covering is
      // not enough, the view itself must not draw it (the mist tiles are translucent; the hiding is
      // what actually keeps the secret).
      const fogged = this.fogVisible !== null && !this.fogVisible.has(sq);
      // A piece stepping out of the mist fades in instead of popping into existence (user 1.5.4).
      // `view.visible` reflects the previous reconcile's fog verdict, so a hidden view that now stands
      // on a visible square is exactly "came out of the fog". The endgame reveal (fogVisible === null)
      // is excluded — it has its own full-board reveal animation.
      const emerging = !instant && this.fogVisible !== null && !fogged && !view.visible;
      if (instant) {
        // 复盘 stepping is a jump, not a transition: no fade-in tweens to stack up under 播放.
        view.setAlpha(dimmed ? REVEALED_ALPHA : 1).setVisible(!fogged);
      } else if (emerging) {
        view.setVisible(true).setAlpha(0);
        this.scene.tweens.add({
          targets: view,
          alpha: dimmed ? REVEALED_ALPHA : 1,
          duration: 380,
          ease: 'Quad.easeOut',
        });
      } else {
        view.setAlpha(dimmed ? REVEALED_ALPHA : 1).setVisible(!fogged);
      }
      if (piece.hidden) {
        if (dimmed) view.showRevealed(piece.kind);
        else view.showHidden();
      } else {
        view.showFace(piece.kind);
      }
    }
    for (const [id, view] of [...this.pieces]) {
      if (seen.has(id)) continue;
      view.destroy();
      this.pieces.delete(id);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Highlights
  // ---------------------------------------------------------------------------------------------

  /** Marks the piece the player has picked up. */
  setSelection(square: number | null): void {
    if (this.selection !== null) this.viewOfSquare(this.selection)?.setLifted(false);
    this.selection = square;
    if (square !== null) this.viewOfSquare(square)?.setLifted(true);
    this.redrawMarks();
  }

  /**
   * The squares the selected piece can move to, each drawn as a breathing ring — green for a safe
   * landing, red for one where the piece would stand hanging (capturable for free, no friendly
   * protection). The danger split is computed by the scene from the same `isHanging` rule the 吃子提示
   * overlay draws from; here it is only a tint.
   */
  setLegalTargets(targets: readonly { square: number; danger?: boolean }[]): void {
    this.legalTargets = targets.map((target) => target.square);
    this.dangerTargets = new Set(
      targets.filter((target) => target.danger === true).map((target) => target.square),
    );
    for (const image of this.targets) {
      this.scene.tweens.killTweensOf(image);
      image.destroy();
    }
    this.targets.length = 0;
    for (const target of targets) {
      const square = target.square;
      const local = this.local(square);
      const occupied = this.viewOfSquare(square) !== undefined;
      const danger = target.danger === true;
      // Empty squares get a pearl dot; a square holding a piece gets a ring around it instead.
      const dot = this.scene.add
        .image(local.x, local.y, occupied ? TEX.ring : TEX.legalDot)
        .setOrigin(0.5)
        .setDisplaySize(
          occupied ? PIECE_RADIUS * 2.16 : PIECE_RADIUS * 1.7,
          occupied ? PIECE_RADIUS * 2.16 : PIECE_RADIUS * 1.7,
        )
        .setTint(danger ? C.hintOwn : C.legal)
        .setAlpha(0.95);
      this.targetLayer.add(dot);
      this.targets.push(dot);
      const full = dot.scale;
      this.scene.tweens.add({
        targets: dot,
        scale: { from: full, to: full * 1.16 },
        alpha: { from: 0.96, to: 0.58 },
        duration: 820,
        yoyo: true,
        repeat: -1,
        ease: 'Sine.easeInOut',
      });
    }
    this.redrawMarks();
  }

  /**
   * 送将提示: squares where the selected piece's move would leave its own general attacked, drawn as
   * red X's.
   *
   * Deliberately independent of the 吃子提示 checkbox: this is a legality warning — "this square is a
   * trap" — not a capture hint, so it shows on selection whether or not the hint is on.
   */
  setSendsCheck(squares: ReadonlySet<number>): void {
    this.sendsCheck = new Set(squares);
    this.redrawMarks();
  }

  setLastMove(move: Move | null): void {
    this.lastMove = move;
    this.redrawMarks();
  }

  /**
   * 吃子提示: rings the pieces that can be taken for free — red for ours, green for theirs.
   *
   * A halo *and* a ring, both breathing slowly rather than blinking like a legal-move dot: this is a
   * standing property of the position, not a prompt to do something on this frame, and the two overlays
   * sit on the same board often enough that they must not read as the same thing. Both are drawn under
   * the piece, so the character on the piece stays crisp and the halo reads as light coming off the
   * square.
   *
   * Called with an empty list to clear it — which is what happens on every move before the next
   * position has been read, so a mark can never outlive the piece that earned it.
   */
  setDangerMarks(marks: readonly DangerMark[]): void {
    for (const image of this.dangerMarks) {
      this.scene.tweens.killTweensOf(image);
      image.destroy();
    }
    this.dangerMarks.length = 0;

    for (const mark of marks) {
      const local = this.local(mark.square);
      const own = mark.tone === 'own';
      const glow = this.scene.add
        .image(local.x, local.y, own ? TEX.glowOwn : TEX.glowFoe)
        .setOrigin(0.5)
        .setDisplaySize(CELL * 1.85, CELL * 1.85)
        .setAlpha(0.85);
      const ring = this.scene.add
        .image(local.x, local.y, TEX.ring)
        .setOrigin(0.5)
        .setDisplaySize(PIECE_RADIUS * 2.5, PIECE_RADIUS * 2.5)
        .setTint(own ? C.hintOwn : C.hintFoe)
        .setAlpha(0.95);
      this.dangerLayer.add(glow);
      this.dangerLayer.add(ring);
      this.dangerMarks.push(glow, ring);

      const full = glow.scale;
      this.scene.tweens.add({
        targets: glow,
        alpha: { from: 0.9, to: 0.4 },
        scale: { from: full, to: full * 1.12 },
        duration: 1080,
        yoyo: true,
        repeat: -1,
        ease: 'Sine.easeInOut',
      });
      this.scene.tweens.add({
        targets: ring,
        alpha: { from: 0.95, to: 0.4 },
        duration: 1080,
        yoyo: true,
        repeat: -1,
        ease: 'Sine.easeInOut',
      });
    }
  }

  /** How many danger marks are on the board right now — the acceptance run's reading. */
  get dangerMarkCount(): number {
    return this.dangerMarks.length / 2;
  }

  // ---------------------------------------------------------------------------------------------
  // 迷雾 (fog of war)
  // ---------------------------------------------------------------------------------------------

  /**
   * 迷雾: show a fog tile on every square outside `visible`, and clear them everywhere else.
   *
   * `null` switches the fog off entirely — the mode the board uses in 标准/混斗 and at the end of a
   * match, when the reveal turns the whole board up. Called by the scene after every position change;
   * tiles fade rather than pop so a move's new vision reads as the mist rolling back.
   *
   * Piece visibility is *not* touched here (the move animation is usually mid-flight when this runs —
   * a piece gliding out of a now-fogged square must stay visible until it lands); {@link reconcile}
   * applies it at rest. `null` is the one exception: disabling fog happens at rest, so every piece
   * view is shown at once.
   */
  setFog(visible: ReadonlySet<number> | null, instant = false): void {
    this.fogVisible = visible;
    if (visible === null) {
      this.clearFogLayer();
      for (const view of this.pieces.values()) view.setVisible(true);
      return;
    }
    for (let sq = 0; sq < SQUARES; sq++) {
      this.setFogTile(sq, !visible.has(sq), instant);
    }
    this.sweepFogParticles(visible);
  }

  /** How many squares are fogged right now — the acceptance run's reading of the picture. */
  get fogTileCount(): number {
    let count = 0;
    for (const tile of this.fogTiles) if (tile) count += 1;
    return count;
  }

  private setFogTile(square: number, show: boolean, instant = false): void {
    let tile = this.fogTiles[square];
    if (!show) {
      if (tile) {
        this.scene.tweens.killTweensOf(tile);
        if (instant) {
          tile.destroy();
          this.fogTiles[square] = null;
          return;
        }
        const fading = tile;
        this.scene.tweens.add({
          targets: fading,
          alpha: 0,
          duration: 280,
          onComplete: () => {
            fading.destroy();
            if (this.fogTiles[square] === fading) this.fogTiles[square] = null;
          },
        });
        this.fogTiles[square] = null;
      }
      return;
    }
    if (tile) {
      if (instant) {
        this.scene.tweens.killTweensOf(tile);
        tile.setAlpha(1);
      }
      return;
    }
    const local = this.local(square);
    tile = this.scene.add
      .image(local.x, local.y, TEX.fog)
      .setOrigin(0.5)
      .setDisplaySize(CELL * 1.08, CELL * 1.08)
      .setAlpha(instant ? 1 : 0);
    this.fogLayer.add(tile);
    this.fogTiles[square] = tile;
    if (instant) return;
    // Settle to fully opaque: a tile that never quite covers its square is a tile that leaks its
    // piece through the mist, which is exactly what the mode must not do. The mist's motion lives on
    // the wisps; the tile itself is a solid wall.
    this.scene.tweens.add({
      targets: tile,
      alpha: 1,
      duration: 260,
      ease: 'Quad.easeOut',
    });
  }

  /**
   * The mist wisps: a handful of soft blobs that wander from fogged square to fogged square. Called
   * after every position change; any wisp the new vision has caught out in the open dissolves and
   * re-mists somewhere still hidden.
   */
  private sweepFogParticles(visible: ReadonlySet<number>): void {
    while (this.fogParticles.length < 10) {
      const wisp = this.scene.add
        .image(0, 0, TEX.mist)
        .setOrigin(0.5)
        .setDisplaySize(CELL * 0.95, CELL * 0.95)
        .setAlpha(0);
      this.fogLayer.add(wisp);
      this.fogParticles.push(wisp);
      this.driftWisp(wisp, visible, 0);
    }
    for (const wisp of this.fogParticles) {
      const at = localToSquare(wisp.x, wisp.y);
      if (at === null || visible.has(at)) this.driftWisp(wisp, visible, 0);
    }
  }

  /** Starts (or restarts) one wisp: fade in over a random fogged square, then wander. */
  private driftWisp(wisp: Phaser.GameObjects.Image, visible: ReadonlySet<number>, delay: number): void {
    const fogged: number[] = [];
    for (let sq = 0; sq < SQUARES; sq++) if (!visible.has(sq)) fogged.push(sq);
    if (fogged.length === 0) {
      wisp.setAlpha(0);
      return;
    }
    this.scene.tweens.killTweensOf(wisp);
    const pick = fogged[Math.floor(Math.random() * fogged.length)] as number;
    const local = this.local(pick);
    wisp.setPosition(local.x, local.y);
    this.scene.tweens.add({
      targets: wisp,
      alpha: 0.3 + Math.random() * 0.35,
      duration: 380,
      delay,
    });
    const wander = (): void => {
      // A wisp that was destroyed (fog cleared, scene left) must not start a new drift on nothing.
      if (!wisp.active) return;
      const target = fogged[Math.floor(Math.random() * fogged.length)] as number;
      const at = this.local(target);
      this.scene.tweens.add({
        targets: wisp,
        x: at.x,
        y: at.y,
        alpha: 0.12 + Math.random() * 0.4,
        duration: 2400 + Math.random() * 2400,
        ease: 'Sine.easeInOut',
        onComplete: wander,
      });
    };
    this.scene.time.delayedCall(delay + 380, wander);
  }

  /** Removes every fog tile and wisp — the end of a match, or a board in a non-fog mode. */
  private clearFogLayer(): void {
    for (let sq = 0; sq < SQUARES; sq++) {
      const tile = this.fogTiles[sq];
      if (tile) {
        this.scene.tweens.killTweensOf(tile);
        tile.destroy();
      }
      this.fogTiles[sq] = null;
    }
    for (const wisp of this.fogParticles) {
      this.scene.tweens.killTweensOf(wisp);
      wisp.destroy();
    }
    this.fogParticles.length = 0;
  }

  /** Highlights the general that is currently in check, or clears it. */
  setCheckSquare(square: number | null): void {
    // Only a *new* check earns the alarm shake; the scene re-applies the same square on every sync.
    const newlyChecked = square !== null && square !== this.checkSquare;
    this.checkSquare = square;
    this.scene.tweens.killTweensOf(this.checkGlow);
    if (square === null) {
      this.checkGlow.setAlpha(0);
      this.redrawMarks();
      return;
    }
    const local = this.local(square);
    this.checkGlow.setPosition(local.x, local.y).setAlpha(0.9);
    if (newlyChecked) this.viewOfSquare(square)?.alarmPulse();
    this.scene.tweens.add({
      targets: this.checkGlow,
      alpha: { from: 0.95, to: 0.32 },
      scale: { from: 1, to: 1.22 },
      duration: 620,
      yoyo: true,
      repeat: -1,
      ease: 'Sine.easeInOut',
    });
    this.redrawMarks();
  }

  clearHighlights(): void {
    this.setSelection(null);
    this.setLegalTargets([]);
    this.setSendsCheck(new Set());
    this.setLastMove(null);
    this.setCheckSquare(null);
    this.setDangerMarks([]);
  }

  private viewOfSquare(square: number): PieceView | undefined {
    const local = this.local(square);
    for (const view of this.pieces.values()) {
      if (Math.abs(view.x - local.x) < 1 && Math.abs(view.y - local.y) < 1) return view;
    }
    return undefined;
  }

  private redrawMarks(): void {
    const g = this.markGfx;
    g.clear();

    // Last move: four quiet gilt corner brackets rather than a full box, so "from → to" reads at a
    // glance without a second grid fighting the board's own lines.
    if (this.lastMove) {
      for (const square of [this.lastMove.from, this.lastMove.to]) {
        const local = this.local(square);
        const r = CELL * 0.45;
        const arm = 8;
        g.lineStyle(2.2, C.gold, 0.72);
        for (const sx of [-1, 1]) {
          for (const sy of [-1, 1]) {
            g.beginPath();
            g.moveTo(local.x + sx * r, local.y + sy * (r - arm));
            g.lineTo(local.x + sx * r, local.y + sy * r);
            g.lineTo(local.x + sx * (r - arm), local.y + sy * r);
            g.strokePath();
          }
        }
      }
    }

    if (this.selection !== null) {
      const local = this.local(this.selection);
      // Dark seat under the gold ring, so it holds on pale wood as well as on dark.
      g.lineStyle(4.6, C.inkDeep, 0.42);
      g.strokeCircle(local.x, local.y, PIECE_RADIUS + 3.5);
      g.lineStyle(2.4, C.select, 1);
      g.strokeCircle(local.x, local.y, PIECE_RADIUS + 3.5);
      g.lineStyle(1, C.select, 0.4);
      g.strokeCircle(local.x, local.y, PIECE_RADIUS + 6.4);
      // Four small cardinal diamonds, like the fittings of a seal.
      g.fillStyle(C.goldBright, 0.92);
      for (let i = 0; i < 4; i++) {
        const a = (i * Math.PI) / 2;
        const dx = Math.cos(a) * (PIECE_RADIUS + 6.4);
        const dy = Math.sin(a) * (PIECE_RADIUS + 6.4);
        g.fillTriangle(local.x + dx, local.y + dy - 2.1, local.x + dx + 2.1, local.y + dy, local.x + dx, local.y + dy + 2.1);
        g.fillTriangle(local.x + dx, local.y + dy - 2.1, local.x + dx - 2.1, local.y + dy, local.x + dx, local.y + dy + 2.1);
      }
    }

    for (const square of this.legalTargets) {
      if (!this.viewOfSquare(square)) continue;
      const local = this.local(square);
      const tint = this.dangerTargets.has(square) ? C.hintOwn : C.legal;
      g.lineStyle(4.2, C.inkDeep, 0.4);
      g.strokeCircle(local.x, local.y, PIECE_RADIUS + 2.6);
      g.lineStyle(2.1, tint, 0.92);
      g.strokeCircle(local.x, local.y, PIECE_RADIUS + 2.6);
      g.lineStyle(0.9, tint, 0.36);
      g.strokeCircle(local.x, local.y, PIECE_RADIUS + 5.4);
    }

    // 送将提示: a red X on every square where the selected piece would expose its own general. Drawn
    // on the marks layer so it sits under the piece layer — a square holding an enemy piece still shows
    // the X around it, and an empty one shows it across the square.
    for (const square of this.sendsCheck) {
      const local = this.local(square);
      const arm = PIECE_RADIUS * 0.8;
      g.lineStyle(5, C.backdrop, 0.55);
      g.beginPath();
      g.moveTo(local.x - arm, local.y - arm);
      g.lineTo(local.x + arm, local.y + arm);
      g.moveTo(local.x + arm, local.y - arm);
      g.lineTo(local.x - arm, local.y + arm);
      g.strokePath();
      g.lineStyle(2.4, C.check, 0.96);
      g.beginPath();
      g.moveTo(local.x - arm, local.y - arm);
      g.lineTo(local.x + arm, local.y + arm);
      g.moveTo(local.x + arm, local.y - arm);
      g.lineTo(local.x - arm, local.y + arm);
      g.strokePath();
    }

    if (this.checkSquare !== null) {
      const local = this.local(this.checkSquare);
      g.lineStyle(4.6, C.backdrop, 0.5);
      g.strokeCircle(local.x, local.y, PIECE_RADIUS + 4);
      g.lineStyle(2.1, C.check, 0.95);
      g.strokeCircle(local.x, local.y, PIECE_RADIUS + 4);
      g.lineStyle(0.9, C.check, 0.4);
      g.strokeCircle(local.x, local.y, PIECE_RADIUS + 7);
    }
  }
}

// -------------------------------------------------------------------------------------------------
// River labels
// -------------------------------------------------------------------------------------------------

/**
 * 楚河 · 汉界, sitting in the river band.
 *
 * The only part of the board that is not symmetric under a 180° turn: the baked panel (grain, gilt
 * frame, river wash, grid, palace diagonals, brackets) maps onto itself, while these two words are
 * printed 楚河-left / 汉界-right on a real board and so have to swap sides when the board is read from
 * the other end. They stay the right way up, because nobody wants to read 楚河 upside down.
 *
 * Each word is three stacked texts — a dark drop, a pale ink-wash underlight, then the ink — so it sits
 * in the wash like brushwork instead of being typed flat on top of the wood.
 */
function riverLabels(scene: Phaser.Scene, flipped = false): Phaser.GameObjects.GameObject[] {
  const y = BOARD_MARGIN + 4.5 * CELL;
  const base = {
    fontFamily: SERIF_STACK,
    fontSize: '20px',
    // The board is drawn by a camera zoomed to device resolution, so a glyph baked at 1× would be
    // magnified again on the way to the screen.
    resolution: BAKE_SCALE,
  };
  const left = flipped ? '汉 界' : '楚 河';
  const right = flipped ? '楚 河' : '汉 界';
  const words: Phaser.GameObjects.Text[] = [];
  for (const [x, text] of [
    [BOARD_MARGIN + 2 * CELL, left],
    [BOARD_MARGIN + 6 * CELL, right],
  ] as const) {
    words.push(
      scene.add
        .text(x, y - 1.1, text, { ...base, color: hex(C.lacquerDeep) })
        .setOrigin(0.5)
        .setAlpha(0.34),
      scene.add
        .text(x, y + 1.2, text, { ...base, color: hex(C.goldPale) })
        .setOrigin(0.5)
        .setAlpha(0.3),
      scene.add
        .text(x, y, text, { ...base, color: hex(C.boardLine) })
        .setOrigin(0.5)
        .setAlpha(0.88),
    );
  }
  return words;
}
