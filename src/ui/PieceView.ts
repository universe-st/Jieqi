/**
 * One playing piece.
 *
 * The view is deliberately *not* told what a face-down piece is — {@link PieceView.showHidden} takes no
 * identity at all, and {@link PieceView.flipTo} is the only way an identity ever reaches it. Keeping
 * hidden information out of the view's type signature is the cheapest way to make sure a careless
 * `console.log` or a stray label can never leak it.
 *
 * 1.8 note on that invariant: a face-up piece is now a *single* baked texture (ivory disc + carved
 * glyph), one per colour and identity. `showFace(kind)` is what selects that texture, and it is only
 * ever called from a move that turned the piece over, from `reconcile` for a piece the engine already
 * reports face-up, or from the endgame reveal. Nothing here — including the deal rotation and the
 * capture spin, which used to lean on `color` — reads the identity of a face-down piece: the lean is
 * derived from the drawn square instead, because `piece.color` on a 暗子 is its secret in 混斗.
 */

import Phaser from 'phaser';
import type { Color, Kind } from '../core/types';
import { C, CELL, PIECE_RADIUS } from './palette';
import { PIECE_DISPLAY, TEX, pieceFaceTexture } from './textures';

/** Quick squash before a reveal swaps the face. */
const FLIP_SQUASH_MS = 90;
/** Spring back out after the swap; `Back.easeOut` gives the small overshoot. */
const FLIP_SPRING_MS = 190;
const SHADOW_ALPHA = 0.34;

/**
 * Opacity of a piece that was still face down when the match ended.
 *
 * The reveal at the end of a game is a *record*, not a move: it says what was there, and it has to do so
 * without pretending those pieces were played face up. Half-transparent is the whole of that idea —
 * legible at a glance, and visibly not the same as a piece that earned its face. The captured chips make
 * the same statement at 0.72 (`ui/textures.ts`); a board piece is four times the size and carries its own
 * ivory disc, so it stays readable a little further down.
 */
export const REVEALED_ALPHA = 0.6;

export class PieceView extends Phaser.GameObjects.Container {
  readonly pieceId: number;
  readonly color: Color;
  /** The disc + baked face, grouped so lifts and flips can move them and leave the shadow on the board. */
  private readonly disc: Phaser.GameObjects.Container;
  private readonly back: Phaser.GameObjects.Image;
  private readonly front: Phaser.GameObjects.Image;
  private readonly shadow: Phaser.GameObjects.Ellipse;
  /** Selection under-glow: a warm pool of light below the lifted piece. Persistent, alpha 0 at rest. */
  private readonly glow: Phaser.GameObjects.Image;
  /** The reveal flash. It lives inside the body so it collapses with the flip rather than hanging in mid-air. */
  private readonly sweep: Phaser.GameObjects.Image;
  private facing: 'back' | 'front';
  /** In-flight flip, so a second `flipTo` mid-animation joins the first instead of fighting it. */
  private flipPromise: Promise<void> | null = null;

  constructor(
    scene: Phaser.Scene,
    x: number,
    y: number,
    pieceId: number,
    color: Color,
    options: { hidden: boolean },
  ) {
    super(scene, x, y);
    this.pieceId = pieceId;
    this.color = color;
    this.facing = options.hidden ? 'back' : 'front';

    this.shadow = scene.add
      .ellipse(1.5, PIECE_RADIUS * 0.68, PIECE_RADIUS * 1.92, PIECE_RADIUS * 0.74, 0x000000, SHADOW_ALPHA)
      .setOrigin(0.5);

    // The discs are baked at BAKE_SCALE samples per design pixel (`textures.ts`), so they have to be told
    // how big the picture is — otherwise the extra density would just make the piece bigger.
    this.back = scene.add
      .image(0, 0, TEX.discBack)
      .setOrigin(0.5)
      .setDisplaySize(PIECE_DISPLAY, PIECE_DISPLAY);
    // Starts as the glyph-less disc of the side it was dealt to; `showFace(kind)` swaps in the carved
    // face texture. No identity is ever painted on a piece that has not been turned over.
    this.front = scene.add
      .image(0, 0, color === 'red' ? TEX.discRed : TEX.discBlack)
      .setOrigin(0.5)
      .setDisplaySize(PIECE_DISPLAY, PIECE_DISPLAY);

    this.glow = scene.add
      .image(0, -3, TEX.glow)
      .setOrigin(0.5)
      .setDisplaySize(PIECE_RADIUS * 3.6, PIECE_RADIUS * 3.6)
      .setTint(C.select)
      .setAlpha(0)
      .setScale(0.72);

    // The reveal flash. It used to bloom to PIECE_RADIUS×2.8 at alpha 0.9 and read as a harsh flash on
    // a crisp display — it is a small glint that hugs the piece, scaled with the flip.
    this.sweep = scene.add
      .image(0, 0, TEX.glow)
      .setOrigin(0.5)
      .setDisplaySize(PIECE_RADIUS * 2.1, PIECE_RADIUS * 2.1)
      .setTint(C.goldBright)
      .setAlpha(0);

    this.disc = scene.add.container(0, 0, [this.back, this.front, this.sweep]);
    this.add([this.shadow, this.glow, this.disc]);
    scene.add.existing(this);

    this.back.setVisible(this.facing === 'back');
    this.front.setVisible(this.facing === 'front');
  }

  /** True while the piece is face down. */
  get isHidden(): boolean {
    return this.facing === 'back';
  }

  /** Shows the uniform back. Needs no identity — by design. */
  showHidden(): void {
    this.facing = 'back';
    this.back.setVisible(true);
    this.front.setVisible(false);
  }

  /** Shows a face-up identity. The only place a face texture is chosen. */
  showFace(kind: Kind): void {
    this.facing = 'front';
    this.front.setTexture(pieceFaceTexture(this.color, kind));
    this.front.setDisplaySize(PIECE_DISPLAY, PIECE_DISPLAY);
    this.back.setVisible(false);
    this.front.setVisible(true);
  }

  /**
   * Turns the piece face up.
   *
   * A quick squash to a sliver, the face swap, then a springy overshoot back to full width. The swap
   * happens at the thinnest frame, with a small glint and a thin ring blooming from under the piece —
   * the one moment in jieqi that has earned a little theatre.
   */
  flipTo(kind: Kind): Promise<void> {
    if (this.facing === 'front') {
      this.showFace(kind);
      return Promise.resolve();
    }
    if (this.flipPromise) return this.flipPromise;
    const running = new Promise<void>((resolve) => {
      this.scene.tweens.add({
        targets: this.disc,
        scaleX: 0.05,
        duration: FLIP_SQUASH_MS,
        ease: 'Quad.easeIn',
        onComplete: () => {
          this.showFace(kind);
          this.sweep.setAlpha(0.6).setScale(0.32);
          this.scene.tweens.add({
            targets: this.sweep,
            alpha: 0,
            scale: 1.35,
            duration: FLIP_SPRING_MS + 120,
            ease: 'Cubic.easeOut',
          });
          this.ringFlash(C.goldBright, PIECE_RADIUS * 2.5, 300);
          this.scene.tweens.add({
            targets: this.disc,
            scaleX: 1,
            duration: FLIP_SPRING_MS,
            ease: 'Back.easeOut',
            onComplete: () => {
              // Only width: a landing squash on height may still be settling from `glideTo`.
              this.disc.scaleX = 1;
              resolve();
            },
          });
        },
      });
    });
    this.flipPromise = running.finally(() => {
      this.flipPromise = null;
    });
    return this.flipPromise;
  }

  /**
   * Turns a still-hidden piece face up and leaves it dimmed — the end-of-match reveal.
   *
   * {@link flipTo} is normally the only way an identity reaches this view, and it is called from exactly
   * one place: a move that turned the piece over. This is the second caller, and it is safe for one
   * reason only — the match is over, so the board is no longer a secret to be kept, it is a record of
   * what was there. The dimming is what keeps that honest: a piece nobody ever turned over still reads
   * as a piece nobody ever turned over, not as one that was played face up.
   *
   * `delayMs` staggers the wave across the board. Resolves when this piece has finished turning.
   */
  revealHidden(kind: Kind, delayMs = 0): Promise<void> {
    // Already face up: nothing to reveal, and nothing to dim either — this is only ever about 暗子.
    if (this.facing === 'front') return Promise.resolve();
    return new Promise((resolve) => {
      this.scene.time.delayedCall(delayMs, () => {
        if (!this.active) {
          resolve();
          return;
        }
        void this.flipTo(kind).then(() => {
          if (!this.active) {
            resolve();
            return;
          }
          this.scene.tweens.add({
            targets: this,
            alpha: REVEALED_ALPHA,
            duration: 230,
            ease: 'Quad.easeOut',
            onComplete: () => resolve(),
          });
        });
      });
    });
  }

  /** The same reveal with no animation — how `BoardView.reconcile` puts the state back. */
  showRevealed(kind: Kind): void {
    this.showFace(kind);
    this.setAlpha(REVEALED_ALPHA);
  }

  /**
   * Puts the piece back into its resting pose and drops every decorative tween on its sub-parts.
   *
   * Called by `BoardView.reconcile` after an animation or an interrupted move. An in-flight flip is left
   * alone: its promise is what the move loop is awaiting, so cutting its tween would strand the match.
   */
  resetPose(): void {
    this.scene.tweens.killTweensOf(this.shadow);
    this.scene.tweens.killTweensOf(this.glow);
    this.scene.tweens.killTweensOf(this.sweep);
    this.shadow.setAlpha(SHADOW_ALPHA).setScale(1, 1);
    this.glow.setAlpha(0).setScale(0.72);
    this.sweep.setAlpha(0).setScale(1, 1);
    if (!this.flipPromise) {
      const wasFlipping = Math.abs(this.disc.scaleX - 1) > 0.001;
      this.scene.tweens.killTweensOf(this.disc);
      this.disc.setPosition(0, 0).setScale(1, 1);
      // A flip aborted by something other than its own tween must not leave `flipPromise` stuck.
      if (wasFlipping) this.flipPromise = null;
    }
    this.setScale(1).setAngle(0);
  }

  /**
   * Slides the piece to a square with a small arc and a shadow that follows underneath.
   *
   * `fadeIn` is for a piece stepping out of the mist: it starts invisible and ramps to full opacity
   * over the *journey* — so it emerges while travelling, not at the landing (user 1.5.4).
   * `onTouchdown` fires at the instant the piece meets the board, before the short landing squash
   * settles — the caller uses it to land the stone knock and the dust with the picture. The returned
   * promise resolves once the squash has finished.
   */
  glideTo(
    x: number,
    y: number,
    options: { fadeIn?: boolean; onTouchdown?: () => void } = {},
  ): Promise<void> {
    const fadeIn = options.fadeIn ?? false;
    if (fadeIn) this.setAlpha(0).setVisible(true);
    const distance = Phaser.Math.Distance.Between(this.x, this.y, x, y);
    const duration = Phaser.Math.Clamp(distance * 2.45, 200, 370);
    const lift = Math.min(15, 5 + distance * 0.085);
    const scene = this.scene;
    return new Promise((resolve) => {
      scene.tweens.add({
        targets: this,
        x,
        y,
        duration,
        ease: 'Sine.easeInOut',
        onComplete: () => {
          this.shadow.setAlpha(SHADOW_ALPHA).setScale(1, 1);
          options.onTouchdown?.();
          // Landing bounce: the disc presses into the board and springs back. Height only — the
          // width may belong to a flip that is finishing at the same moment.
          scene.tweens.add({
            targets: this.disc,
            scaleY: { from: 0.92, to: 1 },
            duration: 140,
            ease: 'Back.easeOut',
            onComplete: () => resolve(),
          });
          scene.tweens.add({
            targets: this.shadow,
            scaleX: { from: 1.12, to: 1 },
            scaleY: { from: 1.12, to: 1 },
            alpha: { from: 0.46, to: SHADOW_ALPHA },
            duration: 160,
            ease: 'Quad.easeOut',
          });
        },
      });
      if (fadeIn) {
        this.scene.tweens.add({ targets: this, alpha: 1, duration, ease: 'Sine.easeInOut' });
      }
      // The arc and the shadow separation are what make the piece look picked up rather than slid.
      this.scene.tweens.add({
        targets: this.disc,
        y: -lift,
        duration: duration * 0.46,
        yoyo: true,
        ease: 'Quad.easeOut',
      });
      this.scene.tweens.add({
        targets: this.shadow,
        alpha: 0.2,
        scaleX: 0.82,
        scaleY: 0.82,
        duration: duration * 0.5,
        yoyo: true,
        ease: 'Quad.easeInOut',
      });
    });
  }

  /**
   * The 一骑讨 charge: the king darts at the enemy king with a golden aura around it.
   *
   * Flat and accelerating (`Cubic.easeIn`, no arc) so it reads as a lunge rather than a polite glide,
   * with a soft gold glow that fades out when the charge lands. `fadeIn` is for a king charging out
   * of the mist — it starts invisible and burns in over the journey.
   */
  chargeTo(x: number, y: number, options: { fadeIn?: boolean } = {}): Promise<void> {
    const fadeIn = options.fadeIn ?? false;
    if (fadeIn) this.setAlpha(0).setVisible(true);
    const distance = Phaser.Math.Distance.Between(this.x, this.y, x, y);
    const duration = Phaser.Math.Clamp(distance * 1.7, 170, 380);
    // The aura rides inside the container, so it travels with the piece and dies with it.
    const aura = this.scene.add
      .image(0, 0, TEX.glow)
      .setOrigin(0.5)
      .setDisplaySize(PIECE_RADIUS * 3.2, PIECE_RADIUS * 3.2)
      .setTint(C.goldBright)
      .setAlpha(0);
    this.addAt(aura, 1);
    this.scene.tweens.add({
      targets: aura,
      alpha: 0.9,
      scale: 1.3,
      duration: 200,
      ease: 'Quad.easeOut',
    });
    return new Promise((resolve) => {
      this.scene.tweens.add({
        targets: this,
        x,
        y,
        duration,
        ease: 'Cubic.easeIn',
        onComplete: () => {
          if (aura.active) {
            this.scene.tweens.add({
              targets: aura,
              alpha: 0,
              scale: 1.6,
              duration: 200,
              ease: 'Quad.easeIn',
              onComplete: () => aura.destroy(),
            });
          }
          this.disc.setY(0);
          this.shadow.setAlpha(SHADOW_ALPHA).setScale(1, 1);
          resolve();
        },
      });
      if (fadeIn) {
        this.scene.tweens.add({ targets: this, alpha: 1, duration, ease: 'Quad.easeIn' });
      }
      // The shadow shrinks under the speeding piece; the disc stays flat — a lunge, not a hop.
      this.scene.tweens.add({
        targets: this.shadow,
        alpha: 0.16,
        scaleX: 0.78,
        scaleY: 0.78,
        duration: duration / 2,
        yoyo: true,
      });
    });
  }

  /**
   * Flies in from off-board during the deal, then settles with the same small squash a played move uses.
   *
   * The lean is taken from the drawn column, never from `color`: a face-down piece's colour is its
   * secret, and two pieces landing with mirrored tilts would be a visible tell during the deal.
   */
  dropIn(x: number, y: number, delay: number, fromY: number): Promise<void> {
    this.setPosition(x, fromY);
    this.setScale(0.7);
    this.setAlpha(0);
    const dir = Math.floor(x / CELL) % 2 === 0 ? -1 : 1;
    this.setAngle(dir * 20);
    const scene = this.scene;
    return new Promise((resolve) => {
      scene.tweens.add({ targets: this, alpha: 1, duration: 150, delay, ease: 'Quad.easeOut' });
      scene.tweens.add({
        targets: this,
        angle: 0,
        duration: 350,
        delay,
        ease: 'Cubic.easeOut',
      });
      scene.tweens.add({
        targets: this,
        y,
        scale: 1,
        duration: 350,
        delay,
        ease: 'Back.easeOut',
        onComplete: () => {
          scene.tweens.add({
            targets: this.disc,
            scaleY: { from: 0.93, to: 1 },
            duration: 120,
            ease: 'Back.easeOut',
          });
          scene.tweens.add({
            targets: this.shadow,
            scaleX: { from: 1.1, to: 1 },
            scaleY: { from: 1.1, to: 1 },
            duration: 130,
            ease: 'Quad.easeOut',
            onComplete: () => resolve(),
          });
        },
      });
    });
  }

  /** Lifts the piece off the board while it is selected, and settles it back afterwards. */
  setLifted(on: boolean): void {
    if (on) this.parentContainer?.bringToTop(this);
    const duration = 150;
    this.scene.tweens.add({
      targets: this.disc,
      y: on ? -7 : 0,
      duration,
      ease: on ? 'Back.easeOut' : 'Quad.easeOut',
    });
    this.scene.tweens.add({
      targets: this.shadow,
      alpha: on ? 0.42 : SHADOW_ALPHA,
      scaleX: on ? 1.17 : 1,
      scaleY: on ? 1.17 : 1,
      duration,
      ease: 'Quad.easeOut',
    });
    this.scene.tweens.add({
      targets: this.glow,
      alpha: on ? 0.52 : 0,
      scale: on ? 1 : 0.72,
      duration: duration + 30,
      ease: on ? 'Quad.easeOut' : 'Quad.easeIn',
    });
  }

  /** A short red glow and a small shake, used when the general is put in check. */
  alarmPulse(): void {
    const glow = this.scene.add
      .image(0, 0, TEX.glowRed)
      .setOrigin(0.5)
      .setDisplaySize(PIECE_RADIUS * 4.6, PIECE_RADIUS * 4.6)
      .setAlpha(0.9);
    // Child of the piece, so it is aligned with it by construction and disappears with it.
    this.addAt(glow, 0);
    this.scene.tweens.add({
      targets: glow,
      alpha: 0,
      scale: 1.75,
      duration: 660,
      ease: 'Cubic.easeOut',
      onComplete: () => glow.destroy(),
    });
    this.scene.tweens.add({
      targets: this.disc,
      scaleX: 1.12,
      scaleY: 1.12,
      duration: 130,
      yoyo: true,
      repeat: 1,
      ease: 'Quad.easeOut',
    });
    this.scene.tweens.add({
      targets: this.disc,
      x: { from: 0, to: -2.4 },
      duration: 55,
      yoyo: true,
      repeat: 3,
      ease: 'Sine.easeInOut',
      onComplete: () => this.disc.setX(0),
    });
  }

  /** Pops, then spins away as it is captured. */
  spinAway(): Promise<void> {
    // Same reasoning as `dropIn`: direction comes from the square, not from the piece's colour.
    const dir = Math.floor(this.x / CELL) % 2 === 0 ? -1 : 1;
    return new Promise((resolve) => {
      this.scene.tweens.add({
        targets: this.disc,
        scaleX: 1.08,
        scaleY: 1.08,
        duration: 70,
        yoyo: true,
        ease: 'Quad.easeOut',
      });
      this.scene.tweens.add({ targets: this.shadow, alpha: 0, duration: 260, ease: 'Quad.easeIn' });
      this.scene.tweens.add({
        targets: this,
        angle: dir * 230,
        scale: 0.12,
        alpha: 0,
        delay: 40,
        duration: 390,
        ease: 'Back.easeIn',
        onComplete: () => {
          this.setVisible(false);
          resolve();
        },
      });
    });
  }

  /** A thin ring blooming from beneath the piece and fading out; removes itself. */
  private ringFlash(color: number, size: number, duration: number): void {
    const ring = this.scene.add
      .image(0, 0, TEX.ring)
      .setOrigin(0.5)
      .setDisplaySize(size, size)
      .setTint(color)
      .setAlpha(0.6);
    this.addAt(ring, 0);
    const full = ring.scale;
    ring.setScale(full * 0.45);
    this.scene.tweens.add({
      targets: ring,
      scale: full * 1.28,
      alpha: 0,
      duration,
      ease: 'Cubic.easeOut',
      onComplete: () => ring.destroy(),
    });
  }
}
