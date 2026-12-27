/**
 * The furniture the screens share: the curtain behind the start menu and 定先后, plus the quieter desk
 * backdrop for the game screen.
 *
 * 1.8 composition: a lacquered plank wall (painted once into a 450×900 texture), a gilt moon gate at the
 * focus point with a small night scene inside it — pale moon, three ink-wash mountain ranges, mist — a
 * warm pool of light over the gate, a routed gold frame with 回纹 corners, a low wooden console, and a
 * few slow gold motes. Everything here sits behind the widgets and the spinning piece, at a depth
 * nothing else competes for, and every layer is low-contrast enough that copy on top keeps its contrast.
 *
 * New in 1.8, for the game scene (wired by the scene owner, not called from here):
 *
 * ```ts
 * drawGameBackdrop(this);                       // static desk + optional motes, returns a Container
 * ambientMotes(this, { count: 7, depth: -14 }); // motes alone, if a scene wants only those
 * ```
 */

import Phaser from 'phaser';
import {
  bakeCanvasTexture,
  paintCurtainWall,
  paintGameBackdrop,
  paintMoonGate,
  paintMote,
} from './canvas-art';
import { C, DESIGN_HEIGHT, DESIGN_WIDTH, TITLE_STACK, hex } from './palette';
import { BAKE_SCALE } from './render-scale';
import { TEX } from './textures';

const CURTAIN_DEPTH = -20;
/** Displayed size of the moon-gate texture (320 design units painted, shown at 300). */
const GATE_DISPLAY = 300;
const GATE_TEXTURE = 320;

export interface CurtainOptions {
  /** Distance from the canvas edge to the outer frame line, in design pixels. */
  inset?: number;
  /**
   * Where the moon gate and its pool of light sit vertically, as a fraction of the screen height.
   * A gate that would not fit whole on screen is skipped (see {@link CurtainOptions.gate}).
   */
  focusY?: number;
  /** Radius of the light pool over the gate, in design pixels. */
  focusRadius?: number;
  /**
   * Draw the moon gate at `focusY`. Defaults to `true`. The gate (and its pool of light) is skipped
   * automatically when `focusY` leaves no room for the whole ring, so a screen whose layout does not
   * leave a clear circle at the focus point (the 1.8 start menu's card layout) still gets the lacquer
   * wall, gilt frame, console and motes. Pass `false` to omit the gate even when it would fit.
   */
  gate?: boolean;
  /** Drifting gold dust over the wall. Defaults to `true`; pass `false` for a still backdrop. */
  motes?: boolean;
  /** Number of motes when enabled. Defaults to 8 (clamped to 0–14). */
  moteCount?: number;
}

export interface GameBackdropOptions {
  /** Scene depth of the returned container. Defaults to the same depth the curtain uses (-20). */
  depth?: number;
  /** Drifting gold dust behind the HUD. Defaults to `true`. */
  motes?: boolean;
  /** Number of motes when enabled. Defaults to 7 (clamped to 0–14). */
  moteCount?: number;
}

export interface AmbientMotesOptions {
  /** Number of motes (clamped to 0–14). Defaults to 8. */
  count?: number;
  /** Scene depth of the returned container. */
  depth?: number;
}

/** Bakes the large backdrop textures if `buildTextures` has not already done so. Cheap when present. */
function ensureBackdropTextures(scene: Phaser.Scene): void {
  const d = BAKE_SCALE;
  bakeCanvasTexture(scene, TEX.curtainWall, DESIGN_WIDTH, DESIGN_HEIGHT, d, paintCurtainWall);
  bakeCanvasTexture(scene, TEX.moonGate, GATE_TEXTURE, GATE_TEXTURE, d, (ctx) =>
    paintMoonGate(ctx, GATE_TEXTURE),
  );
  bakeCanvasTexture(scene, TEX.gameBackdrop, DESIGN_WIDTH, DESIGN_HEIGHT, d, paintGameBackdrop);
  // Normally baked by `buildTextures`; repeated here so a direct `ambientMotes` call still has dust.
  bakeCanvasTexture(scene, TEX.mote, 12, 12, d, (ctx) => paintMote(ctx, 12));
}

/**
 * Paints the backdrop: lacquer wall, moon gate at `focusY`, a soft gold pool of light, a routed gold
 * frame with 回纹 corners, and (unless disabled) drifting gold motes.
 */
export function drawCurtain(scene: Phaser.Scene, options: CurtainOptions = {}): void {
  const inset = options.inset ?? 16;
  const focusY = options.focusY ?? 0.34;
  const focusRadius = options.focusRadius ?? DESIGN_WIDTH * 1.9;
  ensureBackdropTextures(scene);

  const gateY = DESIGN_HEIGHT * focusY;
  // A gate whose rim would be cut by the screen edge reads as a mistake, not as a motif — so a
  // focusY without room for the whole ring gets the wall, frame, console and motes, and no gate.
  const gateFits =
    gateY - GATE_DISPLAY / 2 >= 0 && gateY + GATE_DISPLAY / 2 <= DESIGN_HEIGHT;
  const showGate = options.gate !== false && gateFits;

  scene.add
    .image(0, 0, TEX.curtainWall)
    .setOrigin(0, 0)
    .setDisplaySize(DESIGN_WIDTH, DESIGN_HEIGHT)
    .setDepth(CURTAIN_DEPTH);
  if (showGate) {
    scene.add
      .image(DESIGN_WIDTH / 2, gateY, TEX.moonGate)
      .setOrigin(0.5)
      .setDisplaySize(GATE_DISPLAY, GATE_DISPLAY)
      .setDepth(CURTAIN_DEPTH + 1);
    // The pool of light the piece or the title sits in. Low alpha: it lifts the gate without whitening
    // the dark wall behind the copy.
    scene.add
      .image(DESIGN_WIDTH / 2, gateY, TEX.glow)
      .setOrigin(0.5)
      .setDisplaySize(focusRadius * 2, focusRadius * 2)
      .setTint(C.gold)
      .setAlpha(0.28)
      .setDepth(CURTAIN_DEPTH + 2);
  }

  drawGiltFrame(scene, inset);

  if (options.motes !== false) {
    ambientMotes(scene, { count: options.moteCount ?? 8, depth: CURTAIN_DEPTH + 4 });
  }
}

/** The routed gold frame with stepped 回纹 corners. Vector: `inset` stays a live option. */
function drawGiltFrame(scene: Phaser.Scene, inset: number): void {
  const g = scene.add.graphics().setDepth(CURTAIN_DEPTH + 3);
  const x = inset;
  const y = inset;
  const w = DESIGN_WIDTH - inset * 2;
  const h = DESIGN_HEIGHT - inset * 2;

  g.lineStyle(2.1, C.goldDim, 0.7);
  g.strokeRect(x, y, w, h);
  g.lineStyle(0.9, C.gold, 0.34);
  g.strokeRect(x + 4.5, y + 4.5, w - 9, h - 9);

  const arm = 28;
  const step = 6.5;
  for (const [cx, cy, sx, sy] of [
    [x, y, 1, 1],
    [x + w, y, -1, 1],
    [x, y + h, 1, -1],
    [x + w, y + h, -1, -1],
  ] as const) {
    // Outer L of the corner bracket.
    g.lineStyle(2.4, C.gold, 0.82);
    g.beginPath();
    g.moveTo(cx + sx * arm, cy);
    g.lineTo(cx, cy);
    g.lineTo(cx, cy + sy * arm);
    g.strokePath();

    // Inner hook and step: a stylised 回纹 that stays legible at 450-wide design scale.
    g.lineStyle(1.15, C.goldBright, 0.5);
    g.beginPath();
    g.moveTo(cx + sx * (arm - 7), cy + sy * step);
    g.lineTo(cx + sx * step, cy + sy * step);
    g.lineTo(cx + sx * step, cy + sy * (arm - 7));
    g.strokePath();
    g.beginPath();
    g.moveTo(cx + sx * (arm - 15), cy + sy * step * 2.8);
    g.lineTo(cx + sx * step * 2.8, cy + sy * step * 2.8);
    g.lineTo(cx + sx * step * 2.8, cy + sy * (arm - 15));
    g.strokePath();

    // Gilt studs at the two arm ends.
    g.fillStyle(C.goldBright, 0.88);
    for (const [dx, dy] of [
      [sx * arm, 0],
      [0, sy * arm],
    ] as const) {
      const px = cx + dx;
      const py = cy + dy;
      g.fillTriangle(px, py - 2.6, px + 2.6, py, px, py + 2.6);
      g.fillTriangle(px, py - 2.6, px - 2.6, py, px, py + 2.6);
    }
  }
}

/**
 * A slow drift of gold dust: a handful of tiny soft sprites on long, yoyoed tweens.
 *
 * Deliberately cheap — two infinite tweens per mote, no per-frame update callback — and clamped to 14
 * motes. The returned container is destroyed with the scene; callers that change screens mid-scene can
 * destroy it themselves.
 */
export function ambientMotes(
  scene: Phaser.Scene,
  options: AmbientMotesOptions = {},
): Phaser.GameObjects.Container {
  ensureBackdropTextures(scene);
  const count = Phaser.Math.Clamp(Math.round(options.count ?? 8), 0, 14);
  const root = scene.add.container(0, 0).setDepth(options.depth ?? CURTAIN_DEPTH + 4);

  if (!scene.textures.exists(TEX.mote)) return root;

  for (let i = 0; i < count; i++) {
    const size = 5 + Math.random() * 6;
    const baseX = 24 + Math.random() * (DESIGN_WIDTH - 48);
    const baseY = 128 + Math.random() * (DESIGN_HEIGHT - 250);
    const alpha = 0.1 + Math.random() * 0.16;
    const mote = scene.add
      .image(baseX, baseY, TEX.mote)
      .setOrigin(0.5)
      .setDisplaySize(size, size)
      .setTint(Math.random() < 0.35 ? C.goldBright : C.gold)
      .setAlpha(alpha);
    root.add(mote);

    const rise = 26 + Math.random() * 46;
    const drift = (Math.random() - 0.5) * 28;
    scene.tweens.add({
      targets: mote,
      x: baseX + drift,
      y: baseY - rise,
      duration: 9000 + Math.random() * 7000,
      delay: Math.random() * 2500,
      yoyo: true,
      repeat: -1,
      ease: 'Sine.easeInOut',
    });
    scene.tweens.add({
      targets: mote,
      alpha: { from: alpha, to: Math.min(0.5, alpha * 2.3) },
      duration: 2400 + Math.random() * 2200,
      delay: Math.random() * 1800,
      yoyo: true,
      repeat: -1,
      ease: 'Sine.easeInOut',
    });
  }
  return root;
}

/**
 * The game scene's backdrop: a dark lacquer desk with a warm pool behind the board, a seat shadow under
 * the board slot, corner 回纹 in the screen margin, and optional slow gold motes.
 *
 * Add it once in `GameScene.create()` right after `setBackgroundColor(C.backdrop)` and before the board
 * and HUD are built (`drawGameBackdrop(this)`). It sits at depth -20, draws nothing interactive, and
 * returns its container for callers that want to toggle or destroy it.
 */
export function drawGameBackdrop(
  scene: Phaser.Scene,
  options: GameBackdropOptions = {},
): Phaser.GameObjects.Container {
  ensureBackdropTextures(scene);
  const root = scene.add.container(0, 0).setDepth(options.depth ?? CURTAIN_DEPTH);
  const bg = scene.add
    .image(0, 0, TEX.gameBackdrop)
    .setOrigin(0, 0)
    .setDisplaySize(DESIGN_WIDTH, DESIGN_HEIGHT);
  root.add(bg);
  if (options.motes !== false) {
    root.add(ambientMotes(scene, { count: options.moteCount ?? 7, depth: 0 }));
  }
  return root;
}

/** A line of the biggest type in the game — the 定先后 heading — in gold, centred. */
export function curtainTitle(
  scene: Phaser.Scene,
  y: number,
  text: string,
  options: { size?: number; color?: number; depth?: number } = {},
): Phaser.GameObjects.Text {
  return scene.add
    .text(DESIGN_WIDTH / 2, y, text, {
      fontFamily: TITLE_STACK,
      fontSize: `${options.size ?? 56}px`,
      color: hex(options.color ?? C.gold),
      // Baked glyphs, so they carry the camera's density (`ui/render-scale`).
      resolution: BAKE_SCALE,
    })
    .setOrigin(0.5)
    .setDepth(options.depth ?? 5);
}
