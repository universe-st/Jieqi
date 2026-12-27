/**
 * The paint box behind the baked art — pure Canvas 2D helpers, no scene graph, no runtime assets.
 *
 * Everything the game shows is still drawn by code, but the *material* quality of 1.8 (lacquer, ivory,
 * wood grain, gilt inlay, soft falloffs) needs gradients and curved paths that `Phaser.GameObjects.
 * Graphics` cannot bake into a texture: `generateTexture` rasterises through the Canvas API and drops
 * gradient fills. So the large static surfaces — pieces, board panel, curtain wall, moon gate — are
 * painted straight onto canvas textures at `BAKE_SCALE` samples per design pixel and then displayed as
 * ordinary images. The result is one texture upload per surface, no per-frame cost, and no image asset.
 *
 * The module is deliberately Phaser-free apart from the type-only import in {@link bakeCanvasTexture}:
 * every painter below is an ordinary 2D-context function and can be reasoned about (and unit-tested)
 * without a game.
 */

import type Phaser from 'phaser';
import type { Color, Kind } from '../core/types';
import { KIND_NAME } from '../core/types';
import {
  BOARD_HEIGHT,
  BOARD_MARGIN,
  BOARD_WIDTH,
  C,
  CELL,
  DESIGN_HEIGHT,
  DESIGN_WIDTH,
  FILES,
  HUD_TOP_HEIGHT,
  RANKS,
  SERIF_STACK,
} from './palette';

export type Ctx = CanvasRenderingContext2D;

const TAU = Math.PI * 2;

/** The marked 炮/兵 points, in engine square numbers (square 0 = black's back-left corner). */
export const MARKED_SQUARES: readonly number[] = [
  1 + 2 * 9, 7 + 2 * 9, // cannons, black side
  1 + 7 * 9, 7 + 7 * 9, // cannons, red side
  0 + 3 * 9, 2 + 3 * 9, 4 + 3 * 9, 6 + 3 * 9, 8 + 3 * 9, // black soldiers
  0 + 6 * 9, 2 + 6 * 9, 4 + 6 * 9, 6 + 6 * 9, 8 + 6 * 9, // red soldiers
];

/** `#rrggbb` equivalent for a 24-bit colour, as a CSS `rgba()` string. */
export function rgba(color: number, alpha = 1): string {
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${(color >> 16) & 0xff}, ${(color >> 8) & 0xff}, ${color & 0xff}, ${a})`;
}

/** Linear blend of two 24-bit colours. */
export function mix(a: number, b: number, t: number): number {
  const k = Math.max(0, Math.min(1, t));
  const ar = (a >> 16) & 0xff;
  const ag = (a >> 8) & 0xff;
  const ab = a & 0xff;
  const br = (b >> 16) & 0xff;
  const bg = (b >> 8) & 0xff;
  const bb = b & 0xff;
  return (
    (Math.round(ar + (br - ar) * k) << 16) |
    (Math.round(ag + (bg - ag) * k) << 8) |
    Math.round(ab + (bb - ab) * k)
  );
}

/** Small deterministic PRNG (mulberry32) so baked grain is identical on every launch. */
export function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Stop = readonly [number, string];

export function linear(
  ctx: Ctx,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  stops: readonly Stop[],
): CanvasGradient {
  const g = ctx.createLinearGradient(x0, y0, x1, y1);
  for (const [at, color] of stops) g.addColorStop(at, color);
  return g;
}

export function radial(
  ctx: Ctx,
  cx: number,
  cy: number,
  r0: number,
  r1: number,
  stops: readonly Stop[],
): CanvasGradient {
  const g = ctx.createRadialGradient(cx, cy, r0, cx, cy, r1);
  for (const [at, color] of stops) g.addColorStop(at, color);
  return g;
}

/** Rounded-rectangle sub-path; radius is one number or `[tl, tr, br, bl]`. */
export function roundRectPath(
  ctx: Ctx,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number | readonly [number, number, number, number],
): void {
  const [tl, tr, br, bl] = typeof radius === 'number' ? [radius, radius, radius, radius] : radius;
  const max = Math.min(w, h) / 2;
  const r0 = Math.min(tl, max);
  const r1 = Math.min(tr, max);
  const r2 = Math.min(br, max);
  const r3 = Math.min(bl, max);
  ctx.beginPath();
  ctx.moveTo(x + r0, y);
  ctx.lineTo(x + w - r1, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r1);
  ctx.lineTo(x + w, y + h - r2);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r2, y + h);
  ctx.lineTo(x + r3, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r3);
  ctx.lineTo(x, y + r0);
  ctx.quadraticCurveTo(x, y, x + r0, y);
  ctx.closePath();
}

/**
 * Paints one canvas texture at `density` samples per design unit.
 *
 * `paint` receives a context whose coordinate system is in design units, so every painter below is
 * written in the same 450×900 numbers as the rest of the UI. Returns `false` when the key already
 * exists (another scene baked it first) or the texture manager refuses a canvas.
 */
export function bakeCanvasTexture(
  scene: Phaser.Scene,
  key: string,
  width: number,
  height: number,
  density: number,
  paint: (ctx: Ctx) => void,
): boolean {
  if (scene.textures.exists(key)) return false;
  const pw = Math.max(1, Math.round(width * density));
  const ph = Math.max(1, Math.round(height * density));
  const texture = scene.textures.createCanvas(key, pw, ph);
  if (!texture) return false;
  const ctx = texture.context;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pw, ph);
  ctx.setTransform(pw / width, 0, 0, ph / height, 0, 0);
  paint(ctx);
  ctx.restore();
  texture.refresh();
  return true;
}

// -------------------------------------------------------------------------------------------------
// Pieces
// -------------------------------------------------------------------------------------------------

export interface DiscPaintOptions {
  /**
   * Glyph em size as a multiple of the disc's outer radius. The board piece uses 1.27 (a 25.4px
   * character on a 40px rim); the 26px HUD chips use 1.08 because their rim is proportionally thinner.
   */
  glyphRatio?: number;
  /** Soft shadow under the disc. Off for sprites that sit inside their own shadow. */
  shadow?: boolean;
}

/** Soft contact shadow painted under every disc; the box is sized so it never clips the rim. */
function paintDiscShadow(ctx: Ctx, cx: number, cy: number, r: number): void {
  ctx.fillStyle = radial(ctx, cx, cy + r * 0.08, r * 0.78, r * 1.08, [
    [0, 'rgba(8, 4, 2, 0.40)'],
    [0.62, 'rgba(8, 4, 2, 0.30)'],
    [1, 'rgba(8, 4, 2, 0)'],
  ]);
  ctx.beginPath();
  ctx.arc(cx, cy + r * 0.08, r * 1.08, 0, TAU);
  ctx.fill();
}

/**
 * One playing piece face: lacquered rim, warm ivory face, embossed inner ring, hairline gilt inlay,
 * and — when `kind` is given — the carved character with a light lip and an engraved shadow.
 *
 * Shared by the board pieces, the large spinning piece and the captured-piece chips so the three can
 * never drift into three different materials. Callers decide *when* an identity may be painted:
 * face-down textures are painted with `kind = null`.
 */
export function paintDiscFace(
  ctx: Ctx,
  cx: number,
  cy: number,
  r: number,
  color: Color,
  kind: Kind | null,
  options: DiscPaintOptions = {},
): void {
  const red = color === 'red';
  const thin = r < 15;

  if (options.shadow !== false) paintDiscShadow(ctx, cx, cy, r);

  // Rim: lacquer red for 红, near-black ink-lacquer with a warm sheen for 黑.
  ctx.fillStyle = linear(ctx, cx - r * 0.72, cy - r * 0.82, cx + r * 0.68, cy + r * 0.82, [
    [0, red ? '#f0846a' : '#7d7466'],
    [0.28, red ? '#c8452e' : '#403933'],
    [0.66, red ? '#8c2517' : '#221d19'],
    [1, red ? '#4d120b' : '#0d0b09'],
  ]);
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, TAU);
  ctx.fill();

  // Rim sheen on the upper-left bevel and a faint bounce light bottom-right.
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = red ? 'rgba(255, 226, 198, 0.42)' : 'rgba(230, 216, 192, 0.34)';
  ctx.lineWidth = r * 0.055;
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.925, Math.PI * 1.02, Math.PI * 1.46);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.30)';
  ctx.lineWidth = r * 0.05;
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.93, 0.12, 0.78);
  ctx.stroke();

  // Gilt hairline between rim and face — the "嵌金" that lifts the disc off the board.
  ctx.strokeStyle = rgba(C.goldBright, red ? 0.68 : 0.56);
  ctx.lineWidth = thin ? r * 0.055 : r * 0.045;
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.895, 0, TAU);
  ctx.stroke();
  ctx.restore();

  // Face: warm ivory for red, cooler bone-ivory for black, lit from the upper left.
  const fcx = cx - r * 0.02;
  const fcy = cy - r * 0.03;
  const fr = r * 0.852;
  ctx.fillStyle = radial(ctx, fcx - fr * 0.34, fcy - fr * 0.4, fr * 0.06, fr * 1.42, [
    [0, red ? '#fffaf0' : '#fcf9f0'],
    [0.3, red ? '#f9edd3' : '#f1ece0'],
    [0.66, red ? '#eedcb8' : '#e2dccb'],
    [0.88, red ? '#dfc696' : '#cfc7b2'],
    [1, red ? '#c9a973' : '#b3a98f'],
  ]);
  ctx.beginPath();
  ctx.arc(fcx, fcy, fr, 0, TAU);
  ctx.fill();

  // Soft blade shade along the lower-right inside the face, then clipped material grain + gloss.
  ctx.save();
  ctx.beginPath();
  ctx.arc(fcx, fcy, fr, 0, TAU);
  ctx.clip();

  ctx.strokeStyle = 'rgba(96, 56, 28, 0.16)';
  ctx.lineWidth = fr * 0.09;
  ctx.beginPath();
  ctx.arc(fcx, fcy, fr * 0.94, 0.15, 1.22);
  ctx.stroke();

  const grain = seeded(red ? 0x51a7 : 0x62b8);
  for (let i = 0; i < 7; i++) {
    const gy = fcy - fr * 0.72 + (i / 6) * fr * 1.44 + (grain() - 0.5) * 1.5;
    ctx.strokeStyle = rgba(0x7a5630, 0.035 + grain() * 0.035);
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    ctx.moveTo(fcx - fr * 0.9, gy);
    ctx.quadraticCurveTo(fcx, gy + (grain() - 0.5) * 2.4, fcx + fr * 0.9, gy);
    ctx.stroke();
  }

  // Specular arc, upper-left: two short strokes read as a polished ivory dome.
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.58)';
  ctx.lineWidth = Math.max(0.7, fr * 0.075);
  ctx.beginPath();
  ctx.arc(fcx, fcy, fr * 0.9, Math.PI * 1.08, Math.PI * 1.33);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.26)';
  ctx.lineWidth = Math.max(0.5, fr * 0.05);
  ctx.beginPath();
  ctx.arc(fcx, fcy, fr * 0.9, Math.PI * 1.4, Math.PI * 1.5);
  ctx.stroke();
  ctx.restore();

  // Pressed inner ring: a dark groove with a pale lip so it reads as carved rather than printed.
  const ringR = r * 0.7;
  ctx.strokeStyle = rgba(red ? 0x5c3418 : 0x4a3d2c, 0.34);
  ctx.lineWidth = Math.max(0.6, r * 0.045);
  ctx.beginPath();
  ctx.arc(cx, cy, ringR, 0, TAU);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255, 250, 236, 0.46)';
  ctx.lineWidth = Math.max(0.4, r * 0.03);
  ctx.beginPath();
  ctx.arc(cx - r * 0.012, cy - r * 0.018, ringR, 0, TAU);
  ctx.stroke();

  if (kind) paintGlyph(ctx, cx, cy, r, color, KIND_NAME[color][kind], options.glyphRatio ?? 1.27);
}

/** Carved character: depth stroke, light lip, then a slightly weighted ink fill. */
function paintGlyph(
  ctx: Ctx,
  cx: number,
  cy: number,
  r: number,
  color: Color,
  ch: string,
  glyphRatio: number,
): void {
  const red = color === 'red';
  const fontPx = r * glyphRatio;
  ctx.save();
  ctx.font = `500 ${fontPx}px ${SERIF_STACK}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.lineJoin = 'round';

  const m = ctx.measureText(ch);
  const asc = Number.isFinite(m.actualBoundingBoxAscent) ? m.actualBoundingBoxAscent : fontPx * 0.86;
  const desc = Number.isFinite(m.actualBoundingBoxDescent)
    ? m.actualBoundingBoxDescent
    : fontPx * 0.14;
  const left = Number.isFinite(m.actualBoundingBoxLeft) ? m.actualBoundingBoxLeft : m.width / 2;
  const right = Number.isFinite(m.actualBoundingBoxRight) ? m.actualBoundingBoxRight : m.width / 2;

  const gx = cx + (left - right) / 2;
  const gy = cy + (asc - desc) / 2 + fontPx * 0.012;
  const k = fontPx / 25.4;

  // Engraved depth, then the lit lip above it.
  ctx.fillStyle = rgba(red ? 0x4a130a : 0x2a2118, 0.32);
  ctx.fillText(ch, gx + 0.8 * k, gy + 1.0 * k);
  ctx.fillStyle = 'rgba(255, 248, 232, 0.52)';
  ctx.fillText(ch, gx - 0.55 * k, gy - 0.62 * k);

  // Cinnabar / pine-soot ink with a slight top-to-bottom ink-pool gradient.
  ctx.fillStyle = linear(ctx, 0, gy - fontPx * 0.52, 0, gy + fontPx * 0.5, [
    [0, red ? '#cc3e28' : '#3d372f'],
    [0.52, red ? '#b0301f' : '#241f1b'],
    [1, red ? '#8c1f13' : '#14110e'],
  ]);
  ctx.strokeStyle = red ? '#9c2718' : '#1b1714';
  ctx.lineWidth = Math.max(0.18, 0.32 * k);
  ctx.fillText(ch, gx, gy);
  ctx.strokeText(ch, gx, gy);
  ctx.restore();
}

/** One 宝相花 petal pointing up from `(cx, cy)`, rotated by `angle`. */
function rosettePetal(
  ctx: Ctx,
  cx: number,
  cy: number,
  angle: number,
  tip: number,
  waist: number,
  base: number,
): void {
  const span = tip - base;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angle);
  ctx.beginPath();
  ctx.moveTo(0, -base);
  ctx.bezierCurveTo(-waist, -base - span * 0.4, -waist, -tip + span * 0.24, 0, -tip);
  ctx.bezierCurveTo(waist, -tip + span * 0.24, waist, -base - span * 0.4, 0, -base);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/**
 * The face-down back: a lacquered medallion with a gilt double ring and an eight-petal 宝相花.
 *
 * Every 暗子 shows exactly this texture — no identity enters this function at all. The motif is kept
 * graphic (bold petals + rings, no fine hairlines) because at 30–38px on a phone the only thing that
 * survives is silhouette.
 */
export function paintDiscBack(ctx: Ctx, cx: number, cy: number, r: number): void {
  const thin = r < 15;
  paintDiscShadow(ctx, cx, cy, r);

  // Outer lacquer rim.
  ctx.fillStyle = linear(ctx, cx - r * 0.7, cy - r * 0.8, cx + r * 0.68, cy + r * 0.82, [
    [0, '#9a6a3c'],
    [0.26, '#6a4424'],
    [0.62, '#3f2613'],
    [1, '#1a0f08'],
  ]);
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, TAU);
  ctx.fill();

  // Gilt bevel lights.
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(255, 224, 168, 0.42)';
  ctx.lineWidth = r * 0.055;
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.93, Math.PI * 1.02, Math.PI * 1.46);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.32)';
  ctx.lineWidth = r * 0.05;
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.93, 0.14, 0.78);
  ctx.stroke();
  ctx.restore();

  // Gilt double ring: the "seal" frame. Warmer at the top-left, cooler/brighter at the bottom-right.
  ctx.strokeStyle = linear(ctx, cx - r, cy - r, cx + r, cy + r, [
    [0, rgba(C.goldPale, 0.96)],
    [0.42, rgba(C.gold, 0.9)],
    [0.76, rgba(C.goldDim, 0.82)],
    [1, rgba(C.goldBright, 0.9)],
  ]);
  ctx.lineWidth = thin ? r * 0.08 : r * 0.062;
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.86, 0, TAU);
  ctx.stroke();
  ctx.strokeStyle = rgba(C.gold, 0.42);
  ctx.lineWidth = Math.max(0.35, r * 0.03);
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.72, 0, TAU);
  ctx.stroke();

  // Inset medallion so the rosette sits in a slightly darker, lacquered well.
  ctx.fillStyle = radial(ctx, cx - r * 0.22, cy - r * 0.28, r * 0.08, r * 1.05, [
    [0, '#7d5529'],
    [0.42, '#5c3a1c'],
    [0.82, '#3c2310'],
    [1, '#2a170b'],
  ]);
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.675, 0, TAU);
  ctx.fill();

  // Hairline dark edge on the medallion for depth under the petals.
  ctx.strokeStyle = 'rgba(12, 6, 3, 0.5)';
  ctx.lineWidth = Math.max(0.5, r * 0.035);
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.675, 0, TAU);
  ctx.stroke();

  // Eight-petal 宝相花: four large cardinal petals over four smaller diagonal ones.
  ctx.fillStyle = rgba(C.gold, 0.82);
  ctx.strokeStyle = 'rgba(40, 20, 8, 0.35)';
  ctx.lineWidth = Math.max(0.3, r * 0.025);
  for (let i = 0; i < 4; i++) {
    rosettePetal(ctx, cx, cy, Math.PI / 4 + (i * Math.PI) / 2, r * 0.4, r * 0.1, r * 0.1);
  }
  ctx.fillStyle = rgba(C.goldPale, 0.96);
  for (let i = 0; i < 4; i++) {
    rosettePetal(ctx, cx, cy, (i * Math.PI) / 2, r * 0.555, r * 0.145, r * 0.11);
  }

  // Heart: dark seat, gilt boss, tiny specular.
  ctx.fillStyle = 'rgba(26, 13, 6, 0.86)';
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.155, 0, TAU);
  ctx.fill();
  ctx.fillStyle = rgba(C.goldBright, 0.98);
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.1, 0, TAU);
  ctx.fill();
  ctx.fillStyle = 'rgba(255, 250, 232, 0.7)';
  ctx.beginPath();
  ctx.arc(cx - r * 0.03, cy - r * 0.035, r * 0.035, 0, TAU);
  ctx.fill();

  // Four seal studs sitting between the two gilt rings at the cardinal points.
  ctx.fillStyle = rgba(C.goldBright, 0.92);
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    const sx = cx + Math.cos(a) * r * 0.79;
    const sy = cy + Math.sin(a) * r * 0.79;
    const d = r * 0.055;
    ctx.beginPath();
    ctx.moveTo(sx, sy - d);
    ctx.lineTo(sx + d, sy);
    ctx.lineTo(sx, sy + d);
    ctx.lineTo(sx - d, sy);
    ctx.closePath();
    ctx.fill();
  }

  // Lacquer gloss across the upper-left of the medallion.
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(255, 240, 210, 0.20)';
  ctx.lineWidth = Math.max(0.6, r * 0.07);
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.58, Math.PI * 1.08, Math.PI * 1.42);
  ctx.stroke();
  ctx.restore();
}

/** The side of a piece, seen close to edge-on during a spin (30×220 design px). */
export function paintEdgeStrip(ctx: Ctx, w: number, h: number): void {
  const r = w / 2;
  roundRectPath(ctx, 0, 0, w, h, r);
  ctx.fillStyle = linear(ctx, 0, 0, w, 0, [
    [0, '#150c07'],
    [0.1, '#3d2514'],
    [0.28, '#7a4d29'],
    [0.46, '#a06c3c'],
    [0.6, '#6d4424'],
    [0.84, '#2a180d'],
    [1, '#100905'],
  ]);
  ctx.fill();

  // Two turned-wood highlight bands, as before, with a softer falloff.
  ctx.fillStyle = 'rgba(236, 190, 128, 0.22)';
  roundRectPath(ctx, w * 0.2, h * 0.03, w * 0.2, h * 0.94, w * 0.1);
  ctx.fill();
  roundRectPath(ctx, w * 0.55, h * 0.03, w * 0.2, h * 0.94, w * 0.1);
  ctx.fill();

  // A thin gilt seam runs down the middle of the edge, fading at the caps.
  ctx.fillStyle = linear(ctx, 0, 0, 0, h, [
    [0, 'rgba(232, 207, 149, 0)'],
    [0.12, 'rgba(232, 207, 149, 0.42)'],
    [0.88, 'rgba(232, 207, 149, 0.42)'],
    [1, 'rgba(232, 207, 149, 0)'],
  ]);
  ctx.fillRect(w * 0.475, 0, w * 0.05, h);

  // Turned rings near both caps so the bar reads as a lathed piece, not a plank.
  ctx.strokeStyle = 'rgba(20, 10, 5, 0.4)';
  ctx.lineWidth = w * 0.05;
  for (const y of [h * 0.05, h * 0.95]) {
    ctx.beginPath();
    ctx.moveTo(w * 0.16, y);
    ctx.quadraticCurveTo(w * 0.5, y + (y < h / 2 ? 4 : -4), w * 0.84, y);
    ctx.stroke();
  }
}

// -------------------------------------------------------------------------------------------------
// Particles and light
// -------------------------------------------------------------------------------------------------

/** Soft radial glow; baked near-white so `setTint()` can colour it cleanly. */
export function paintGlow(ctx: Ctx, size: number, color = 0xfff3dc, strength = 1): void {
  const c = size / 2;
  ctx.fillStyle = radial(ctx, c, c, 0, c, [
    [0, rgba(color, 0.62 * strength)],
    [0.16, rgba(color, 0.46 * strength)],
    [0.34, rgba(color, 0.27 * strength)],
    [0.54, rgba(color, 0.13 * strength)],
    [0.74, rgba(color, 0.045 * strength)],
    [1, rgba(color, 0)],
  ]);
  ctx.fillRect(0, 0, size, size);
}

/** Four-point star with a soft core, thrown on captures, reveals and landings. */
export function paintSpark(ctx: Ctx, size: number): void {
  const c = size / 2;
  ctx.fillStyle = radial(ctx, c, c, 0, c, [
    [0, 'rgba(255, 255, 255, 0.42)'],
    [0.4, 'rgba(255, 255, 255, 0.16)'],
    [1, 'rgba(255, 255, 255, 0)'],
  ]);
  ctx.fillRect(0, 0, size, size);

  const v = c * 0.94;
  const h = c * 0.72;
  const pinch = c * 0.14;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
  ctx.beginPath();
  ctx.moveTo(c, c - v);
  ctx.quadraticCurveTo(c + pinch, c - pinch, c + h, c);
  ctx.quadraticCurveTo(c + pinch, c + pinch, c, c + v);
  ctx.quadraticCurveTo(c - pinch, c + pinch, c - h, c);
  ctx.quadraticCurveTo(c - pinch, c - pinch, c, c - v);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
  ctx.beginPath();
  ctx.arc(c, c, c * 0.16, 0, TAU);
  ctx.fill();
}

/** Thin ring with a faint outer bloom, scaled by tweens for shockwaves and legal-move markers. */
export function paintRing(ctx: Ctx, size: number): void {
  const c = size / 2;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.lineWidth = size * 0.085;
  ctx.beginPath();
  ctx.arc(c, c, c - size * 0.09, 0, TAU);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.97)';
  ctx.lineWidth = size * 0.042;
  ctx.beginPath();
  ctx.arc(c, c, c - size * 0.085, 0, TAU);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.32)';
  ctx.lineWidth = size * 0.018;
  ctx.beginPath();
  ctx.arc(c, c, c - size * 0.15, 0, TAU);
  ctx.stroke();
}

/** A pearl-like glow dot for empty legal-move squares (tinted green or red by the caller). */
export function paintLegalDot(ctx: Ctx, size: number): void {
  const c = size / 2;
  // Soft halo first, then a crisp pearl and a hairline ring — a soft blob alone washed out on the
  // light wood at 360-wide viewports.
  ctx.fillStyle = radial(ctx, c, c, 0, c, [
    [0, 'rgba(255, 255, 255, 0.66)'],
    [0.3, 'rgba(255, 255, 255, 0.5)'],
    [0.52, 'rgba(255, 255, 255, 0.24)'],
    [0.76, 'rgba(255, 255, 255, 0.07)'],
    [1, 'rgba(255, 255, 255, 0)'],
  ]);
  ctx.fillRect(0, 0, size, size);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.86)';
  ctx.lineWidth = size * 0.055;
  ctx.beginPath();
  ctx.arc(c, c, size * 0.34, 0, TAU);
  ctx.stroke();

  ctx.fillStyle = 'rgba(255, 255, 255, 0.98)';
  ctx.beginPath();
  ctx.arc(c, c, size * 0.215, 0, TAU);
  ctx.fill();
}

/** Single drifting mote for the ambient dust layer. */
export function paintMote(ctx: Ctx, size: number): void {
  const c = size / 2;
  ctx.fillStyle = radial(ctx, c, c, 0, c, [
    [0, 'rgba(255, 246, 224, 0.95)'],
    [0.28, 'rgba(255, 240, 210, 0.55)'],
    [0.6, 'rgba(255, 232, 190, 0.14)'],
    [1, 'rgba(255, 232, 190, 0)'],
  ]);
  ctx.fillRect(0, 0, size, size);
}

/** A lacquer petal for the endgame fall (18×12 design px). */
export function paintPetal(ctx: Ctx, w: number, h: number, color: number): void {
  const cx = w / 2;
  const cy = h / 2;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-0.32);
  ctx.beginPath();
  ctx.moveTo(-w * 0.46, 0);
  ctx.bezierCurveTo(-w * 0.22, -h * 0.62, w * 0.24, -h * 0.52, w * 0.46, 0);
  ctx.bezierCurveTo(w * 0.24, h * 0.52, -w * 0.22, h * 0.62, -w * 0.46, 0);
  ctx.closePath();
  ctx.fillStyle = linear(ctx, -w * 0.4, -h * 0.4, w * 0.4, h * 0.45, [
    [0, rgba(mix(color, 0xffffff, 0.32), 0.96)],
    [0.5, rgba(color, 0.94)],
    [1, rgba(mix(color, 0x1a0d08, 0.42), 0.92)],
  ]);
  ctx.fill();
  ctx.strokeStyle = rgba(mix(color, 0x1a0d08, 0.5), 0.4);
  ctx.lineWidth = 0.6;
  ctx.beginPath();
  ctx.moveTo(-w * 0.36, 0.2);
  ctx.quadraticCurveTo(0, -h * 0.1, w * 0.36, 0.15);
  ctx.stroke();
  ctx.fillStyle = 'rgba(255, 255, 255, 0.26)';
  ctx.beginPath();
  ctx.ellipse(-w * 0.08, -h * 0.19, w * 0.17, h * 0.1, -0.15, 0, TAU);
  ctx.fill();
  ctx.restore();
}

/** 迷雾 tile: layered translucent square, kept in the exact weather-soft style of 1.5.2. */
export function paintFogTile(ctx: Ctx, size: number): void {
  const half = size / 2;
  const steps = 30;
  for (let i = steps; i > 0; i--) {
    const t = i / steps;
    const s = half * t * 1.04;
    const alpha = (1 - t) * (1 - t) * 2.4;
    ctx.fillStyle = rgba(C.fog, alpha);
    ctx.fillRect(half - s, half - s, s * 2, s * 2);
  }
}

/** 迷雾 drifting wisp: a soft blue-grey blob. */
export function paintMist(ctx: Ctx, size: number): void {
  const c = size / 2;
  ctx.fillStyle = radial(ctx, c, c, 0, c, [
    [0, 'rgba(174, 189, 208, 0.92)'],
    [0.3, 'rgba(166, 182, 204, 0.62)'],
    [0.6, 'rgba(156, 174, 198, 0.26)'],
    [0.85, 'rgba(150, 168, 192, 0.05)'],
    [1, 'rgba(150, 168, 192, 0)'],
  ]);
  ctx.fillRect(0, 0, size, size);
}

// -------------------------------------------------------------------------------------------------
// Board panel
// -------------------------------------------------------------------------------------------------

/** Draws one embossed ink line: a warm highlight a hair below-right, then the ink itself. */
function embossLine(
  ctx: Ctx,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  width: number,
  alpha: number,
): void {
  ctx.lineCap = 'butt';
  ctx.strokeStyle = 'rgba(255, 224, 174, 0.15)';
  ctx.lineWidth = width * 0.8;
  ctx.beginPath();
  ctx.moveTo(ax + 0.55, ay + 0.8);
  ctx.lineTo(bx + 0.55, by + 0.8);
  ctx.stroke();

  ctx.strokeStyle = rgba(0x24140b, alpha);
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, by);
  ctx.stroke();
}

function embossRect(
  ctx: Ctx,
  x: number,
  y: number,
  w: number,
  h: number,
  width: number,
  alpha: number,
): void {
  ctx.strokeStyle = 'rgba(255, 224, 174, 0.14)';
  ctx.lineWidth = width * 0.8;
  ctx.strokeRect(x + 0.55, y + 0.8, w, h);

  ctx.strokeStyle = rgba(0x24140b, alpha);
  ctx.lineWidth = width;
  ctx.strokeRect(x, y, w, h);
}

/**
 * The whole board panel — sandalwood grain, bevels, inner shadow, gilt frame, a recessed river band
 * with ink-wash brushwork, the 9×10 grid, palace diagonals and the 炮/兵 corner brackets — painted
 * once at BAKE_SCALE into a 408×452 texture.
 *
 * Every coordinate is derived from the same `BOARD_MARGIN` / `CELL` constants the hit-testing and
 * `squareToLocal()` use, so the art can get richer without moving a single intersection.
 */
export function paintBoardPanel(ctx: Ctx): void {
  const W = BOARD_WIDTH;
  const H = BOARD_HEIGHT;
  const M = BOARD_MARGIN;
  const cell = CELL;
  const x0 = M;
  const y0 = M;
  const x1 = M + (FILES - 1) * cell;
  const y1 = M + (RANKS - 1) * cell;

  // 1. Dark outer rim, then the clipped wooden body.
  roundRectPath(ctx, 0, 0, W, H, 13);
  ctx.fillStyle = '#120a07';
  ctx.fill();

  ctx.save();
  roundRectPath(ctx, 1.5, 1.5, W - 3, H - 3, 11.5);
  ctx.clip();

  ctx.fillStyle = linear(ctx, 0, 1.5, 0, H - 1.5, [
    [0, '#93623a'],
    [0.14, '#83552e'],
    [0.46, '#6f4826'],
    [0.8, '#5f3b20'],
    [1, '#50301a'],
  ]);
  ctx.fillRect(0, 0, W, H);

  // Warm sheen high on the panel; it is what makes the wood look lit from above-left.
  ctx.fillStyle = radial(ctx, W * 0.36, H * 0.17, 8, 350, [
    [0, 'rgba(255, 208, 136, 0.24)'],
    [0.45, 'rgba(255, 200, 130, 0.08)'],
    [1, 'rgba(255, 200, 130, 0)'],
  ]);
  ctx.fillRect(0, 0, W, H);

  // 2. Grain: long wavy strands, alternating dark and pale, plus two quiet cathedral arcs.
  const rnd = seeded(0x1a7b);
  for (let i = 0; i < 36; i++) {
    const t = (i + rnd() * 0.85) / 36;
    const baseY = 6 + t * (H - 12);
    const amp = 1.1 + rnd() * 2.6;
    const freq = 0.016 + rnd() * 0.03;
    const phase = rnd() * TAU;
    const light = i % 4 === 0;
    ctx.strokeStyle = light
      ? rgba(0xf2c88f, 0.035 + rnd() * 0.055)
      : rgba(0x2a160b, 0.055 + rnd() * 0.12);
    ctx.lineWidth = 0.55 + rnd() * 0.95;
    ctx.beginPath();
    for (let x = 2; x <= W - 2; x += 10) {
      const y =
        baseY +
        Math.sin(x * freq + phase) * amp +
        Math.sin(x * freq * 2.7 + phase * 1.3) * amp * 0.34;
      if (x === 2) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  for (const [kx, ky, krx, kry] of [
    [W * 0.055, H * 0.3, 13, 64],
    [W * 0.945, H * 0.7, 13, 72],
  ] as const) {
    for (let j = 0; j < 4; j++) {
      ctx.strokeStyle = rgba(0x2a160b, 0.06 - j * 0.01);
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.ellipse(kx, ky, krx * (1 - j * 0.17), kry * (1 - j * 0.15), 0, 0, TAU);
      ctx.stroke();
    }
  }

  // 3. Inner shadow around the panel edge + bevel highlight.
  let edge = linear(ctx, 0, 1.5, 0, 22, [
    [0, 'rgba(10, 5, 3, 0.46)'],
    [1, 'rgba(10, 5, 3, 0)'],
  ]);
  ctx.fillStyle = edge;
  ctx.fillRect(0, 1.5, W, 22);
  edge = linear(ctx, 0, H - 1.5, 0, H - 26, [
    [0, 'rgba(10, 5, 3, 0.48)'],
    [1, 'rgba(10, 5, 3, 0)'],
  ]);
  ctx.fillStyle = edge;
  ctx.fillRect(0, H - 26, W, 26);
  edge = linear(ctx, 1.5, 0, 15, 0, [
    [0, 'rgba(10, 5, 3, 0.4)'],
    [1, 'rgba(10, 5, 3, 0)'],
  ]);
  ctx.fillStyle = edge;
  ctx.fillRect(1.5, 0, 15, H);
  edge = linear(ctx, W - 1.5, 0, W - 17, 0, [
    [0, 'rgba(10, 5, 3, 0.44)'],
    [1, 'rgba(10, 5, 3, 0)'],
  ]);
  ctx.fillStyle = edge;
  ctx.fillRect(W - 17, 0, 17, H);

  ctx.strokeStyle = linear(ctx, 2, 2, W - 2, H - 2, [
    [0, 'rgba(255, 224, 176, 0.46)'],
    [0.45, 'rgba(255, 224, 176, 0.08)'],
    [1, 'rgba(0, 0, 0, 0.32)'],
  ]);
  ctx.lineWidth = 1.3;
  roundRectPath(ctx, 2.6, 2.6, W - 5.2, H - 5.2, 10.5);
  ctx.stroke();

  // 4. The river: a recessed band of pale wash, dark ink clouds and quiet ripple lines.
  const riverTop = y0 + 4 * cell;
  const riverW = x1 - x0;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x0, riverTop, riverW, cell);
  ctx.clip();

  ctx.fillStyle = linear(ctx, 0, riverTop, 0, riverTop + cell, [
    [0, 'rgba(24, 13, 8, 0.44)'],
    [0.16, 'rgba(238, 205, 150, 0.05)'],
    [0.5, 'rgba(248, 219, 168, 0.17)'],
    [0.84, 'rgba(238, 205, 150, 0.04)'],
    [1, 'rgba(24, 13, 8, 0.42)'],
  ]);
  ctx.fillRect(x0, riverTop, riverW, cell);

  const wash = seeded(0xbeef);
  for (let i = 0; i < 12; i++) {
    const wx = x0 + wash() * riverW;
    const wy = riverTop + 8 + wash() * 28;
    const wrx = 28 + wash() * 68;
    const wry = 4 + wash() * 8;
    const dark = i % 3 !== 0;
    ctx.save();
    ctx.translate(wx, wy);
    ctx.scale(1, wry / wrx);
    ctx.fillStyle = radial(ctx, 0, 0, 0, wrx, dark
      ? [
          [0, rgba(0x24140b, 0.17)],
          [1, rgba(0x24140b, 0)],
        ]
      : [
          [0, rgba(0xf5deb2, 0.15)],
          [1, rgba(0xf5deb2, 0)],
        ]);
    ctx.beginPath();
    ctx.arc(0, 0, wrx, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  for (let i = 0; i < 10; i++) {
    const ry = riverTop + 7 + wash() * 30;
    const amp = 0.7 + wash() * 1.5;
    const freq = 0.024 + wash() * 0.03;
    const ph = wash() * TAU;
    const startX = x0 + wash() * 120;
    const len = 90 + wash() * 150;
    ctx.strokeStyle =
      i % 4 === 0 ? 'rgba(246, 226, 186, 0.13)' : rgba(0x24140b, 0.09 + wash() * 0.1);
    ctx.lineWidth = 0.6 + wash() * 0.85;
    ctx.beginPath();
    for (let x = 0; x <= len; x += 6) {
      const y = ry + Math.sin(x * freq + ph) * amp;
      if (x === 0) ctx.moveTo(startX + x, y);
      else ctx.lineTo(startX + x, y);
    }
    ctx.stroke();
  }

  // Little water-ring ripples at both ends of the river, where the labels do not reach.
  for (const [rx, dir] of [
    [x0 + 22, 1],
    [x1 - 22, -1],
  ] as const) {
    for (let k = 0; k < 3; k++) {
      ctx.strokeStyle = rgba(0x24140b, 0.24 - k * 0.06);
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.ellipse(rx + dir * k * 1.5, riverTop + cell * 0.5, 6 + k * 5.2, 2 + k * 2, 0, 0.08, Math.PI - 0.08);
      ctx.stroke();
    }
  }
  ctx.restore();

  // 5. Gilt inlay frame and its corner studs.
  ctx.strokeStyle = linear(ctx, 10, 10, W - 10, H - 10, [
    [0, rgba(C.goldPale, 0.92)],
    [0.32, rgba(C.gold, 0.76)],
    [0.68, rgba(C.goldDim, 0.56)],
    [1, rgba(0xc4a264, 0.7)],
  ]);
  ctx.lineWidth = 1.5;
  roundRectPath(ctx, 10, 10, W - 20, H - 20, 5.5);
  ctx.stroke();
  ctx.strokeStyle = rgba(C.gold, 0.36);
  ctx.lineWidth = 0.65;
  roundRectPath(ctx, 13.4, 13.4, W - 26.8, H - 26.8, 3.8);
  ctx.stroke();

  ctx.fillStyle = rgba(C.goldBright, 0.86);
  for (const [sx, sy] of [
    [5.8, 5.8],
    [W - 5.8, 5.8],
    [5.8, H - 5.8],
    [W - 5.8, H - 5.8],
  ] as const) {
    ctx.beginPath();
    ctx.moveTo(sx, sy - 2.2);
    ctx.lineTo(sx + 2.2, sy);
    ctx.lineTo(sx, sy + 2.2);
    ctx.lineTo(sx - 2.2, sy);
    ctx.closePath();
    ctx.fill();
  }

  // 6. Grid, palaces and 炮/兵 brackets — embossed ink, same geometry as always.
  for (let rank = 0; rank < RANKS; rank++) {
    embossLine(ctx, x0, y0 + rank * cell, x1, y0 + rank * cell, 1.25, 0.88);
  }
  for (let file = 0; file < FILES; file++) {
    const x = x0 + file * cell;
    if (file === 0 || file === FILES - 1) {
      embossLine(ctx, x, y0, x, y1, 1.25, 0.88);
    } else {
      embossLine(ctx, x, y0, x, y0 + 4 * cell, 1.25, 0.88);
      embossLine(ctx, x, y0 + 5 * cell, x, y1, 1.25, 0.88);
    }
  }

  embossLine(ctx, x0 + 3 * cell, y0, x0 + 5 * cell, y0 + 2 * cell, 1.1, 0.7);
  embossLine(ctx, x0 + 5 * cell, y0, x0 + 3 * cell, y0 + 2 * cell, 1.1, 0.7);
  embossLine(ctx, x0 + 3 * cell, y0 + 7 * cell, x0 + 5 * cell, y0 + 9 * cell, 1.1, 0.7);
  embossLine(ctx, x0 + 5 * cell, y0 + 7 * cell, x0 + 3 * cell, y0 + 9 * cell, 1.1, 0.7);

  embossRect(ctx, x0 - 7, y0 - 7, x1 - x0 + 14, y1 - y0 + 14, 2.25, 0.93);
  embossRect(ctx, x0 - 10.5, y0 - 10.5, x1 - x0 + 21, y1 - y0 + 21, 0.8, 0.55);

  for (const square of MARKED_SQUARES) {
    const file = square % FILES;
    const rank = Math.floor(square / FILES);
    const cx = x0 + file * cell;
    const cy = y0 + rank * cell;
    const gap = 5;
    const arm = 7;
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        if (file === 0 && sx < 0) continue;
        if (file === FILES - 1 && sx > 0) continue;
        const x = cx + sx * gap;
        const y = cy + sy * gap;
        ctx.strokeStyle = 'rgba(255, 224, 174, 0.14)';
        ctx.lineWidth = 1.05;
        ctx.beginPath();
        ctx.moveTo(x + sx * 0.5, y + sy * (arm + 0.8));
        ctx.lineTo(x + 0.55, y + 0.8);
        ctx.lineTo(x + sx * (arm + 0.55), y + 0.8);
        ctx.stroke();
        ctx.strokeStyle = rgba(0x24140b, 0.8);
        ctx.lineWidth = 1.35;
        ctx.beginPath();
        ctx.moveTo(x, y + sy * arm);
        ctx.lineTo(x, y);
        ctx.lineTo(x + sx * arm, y);
        ctx.stroke();
      }
    }
  }

  // 7. Thin lacquer sheen from the top edge.
  ctx.fillStyle = linear(ctx, 0, 2, 0, 110, [
    [0, 'rgba(255, 236, 200, 0.065)'],
    [1, 'rgba(255, 236, 200, 0)'],
  ]);
  ctx.fillRect(4, 2, W - 8, 110);

  ctx.restore();
}

// -------------------------------------------------------------------------------------------------
// Curtain wall, moon gate and game backdrop
// -------------------------------------------------------------------------------------------------

/** A small squared 回纹 corner scroll, drawn around the origin and mirrored by `sx` / `sy`. */
function fret(ctx: Ctx, x: number, y: number, sx: number, sy: number, unit: number, color: string): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(sx, sy);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.15;
  ctx.lineJoin = 'miter';
  ctx.lineCap = 'square';
  ctx.beginPath();
  ctx.moveTo(0, unit * 3.1);
  ctx.lineTo(0, 0);
  ctx.lineTo(unit * 3.1, 0);
  ctx.lineTo(unit * 3.1, unit * 2.1);
  ctx.lineTo(unit * 1.0, unit * 2.1);
  ctx.lineTo(unit * 1.0, unit * 1.05);
  ctx.lineTo(unit * 2.0, unit * 1.05);
  ctx.stroke();
  ctx.restore();
}

/** A ridge polyline built from layered sines, deterministic per seed. */
function ridgeLine(
  left: number,
  right: number,
  baseY: number,
  height: number,
  seed: number,
  peaks: number,
): [number, number][] {
  const rnd = seeded(seed);
  const p1 = rnd() * TAU;
  const p2 = rnd() * TAU;
  const out: [number, number][] = [];
  const steps = 56;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const env = Math.pow(Math.sin(Math.PI * t), 0.62);
    const wave =
      0.56 +
      0.29 * Math.sin(t * Math.PI * peaks + p1) +
      0.15 * Math.sin(t * Math.PI * peaks * 2.3 + p2);
    out.push([left + (right - left) * t, baseY - height * env * Math.max(0.18, wave)]);
  }
  return out;
}

function paintRidge(
  ctx: Ctx,
  left: number,
  right: number,
  baseY: number,
  bottom: number,
  ridge: readonly [number, number][],
  top: string,
  shade: string,
  ridgeColor: string,
): void {
  ctx.beginPath();
  ctx.moveTo(left, bottom);
  ctx.lineTo(ridge[0]![0], ridge[0]![1]);
  for (let i = 1; i < ridge.length; i++) ctx.lineTo(ridge[i]![0], ridge[i]![1]);
  ctx.lineTo(right, bottom);
  ctx.closePath();
  ctx.fillStyle = linear(ctx, 0, baseY - 120, 0, bottom, [
    [0, top],
    [1, shade],
  ]);
  ctx.fill();

  ctx.strokeStyle = ridgeColor;
  ctx.lineWidth = 0.9;
  ctx.beginPath();
  ctx.moveTo(ridge[0]![0], ridge[0]![1]);
  for (let i = 1; i < ridge.length; i++) ctx.lineTo(ridge[i]![0], ridge[i]![1]);
  ctx.stroke();
}

/** Soft horizontal band of mist inside the moon gate. */
function mistBand(ctx: Ctx, cx: number, cy: number, rx: number, ry: number, alpha: number): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(1, ry / rx);
  ctx.fillStyle = radial(ctx, 0, 0, 0, rx, [
    [0, `rgba(236, 218, 188, ${alpha})`],
    [0.55, `rgba(236, 218, 188, ${alpha * 0.42})`],
    [1, 'rgba(236, 218, 188, 0)'],
  ]);
  ctx.beginPath();
  ctx.arc(0, 0, rx, 0, TAU);
  ctx.fill();
  ctx.restore();
}

/** 450×900 lacquer wall: planks, warm falloff, a wooden console in the lower band, vignette. */
export function paintCurtainWall(ctx: Ctx): void {
  const W = DESIGN_WIDTH;
  const H = DESIGN_HEIGHT;

  ctx.fillStyle = linear(ctx, 0, 0, 0, H, [
    [0, '#261916'],
    [0.28, '#201513'],
    [0.66, '#1a1210'],
    [1, '#110c0a'],
  ]);
  ctx.fillRect(0, 0, W, H);

  // Warm ambient around the upper-middle: the wall is lit, not flat.
  ctx.fillStyle = radial(ctx, W / 2, H * 0.36, 20, 560, [
    [0, 'rgba(134, 84, 48, 0.28)'],
    [0.42, 'rgba(100, 60, 36, 0.13)'],
    [1, 'rgba(60, 36, 22, 0)'],
  ]);
  ctx.fillRect(0, 0, W, H);

  // Lacquered planks: vertical wavy grain, dark and pale strands.
  const rnd = seeded(0x77a1);
  for (let i = 0; i < 34; i++) {
    const x0 = 3 + (i / 33) * (W - 6) + (rnd() - 0.5) * 7;
    const dark = rnd() < 0.56;
    ctx.strokeStyle = dark
      ? rgba(0x070504, 0.09 + rnd() * 0.12)
      : rgba(0x9a6238, 0.028 + rnd() * 0.05);
    ctx.lineWidth = 1 + rnd() * 5;
    const phase = rnd() * TAU;
    const amp = 1.6 + rnd() * 2.6;
    ctx.beginPath();
    for (let y = -12; y <= H + 12; y += 34) {
      const x = x0 + Math.sin(y * 0.0075 + phase) * amp;
      if (y === -12) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  // Plank seams: three quiet vertical joins with a pale lip on one side.
  for (const x of [116, 229, 342]) {
    ctx.fillStyle = 'rgba(5, 3, 2, 0.3)';
    ctx.fillRect(x, 0, 1.2, H);
    ctx.fillStyle = 'rgba(255, 214, 160, 0.045)';
    ctx.fillRect(x + 1.2, 0, 1, H);
  }

  // Two ranges of distant hills rising out of the dark above the console. They sit below the copy
  // blocks of both curtain screens and stay near-black, so they add depth without competing with text.
  paintRidge(
    ctx,
    -10,
    W + 10,
    742,
    812,
    ridgeLine(-10, W + 10, 742, 86, 0x51, 3.1),
    'rgba(72, 50, 38, 0.52)',
    'rgba(28, 20, 16, 0.24)',
    'rgba(236, 210, 156, 0.1)',
  );
  mistBand(ctx, W / 2, 748, W * 0.62, 26, 0.09);
  paintRidge(
    ctx,
    -10,
    W + 10,
    786,
    812,
    ridgeLine(-10, W + 10, 786, 60, 0x93, 2.5),
    'rgba(38, 26, 20, 0.84)',
    'rgba(18, 12, 10, 0.94)',
    'rgba(236, 210, 156, 0.08)',
  );

  // The wooden console along the bottom (木案): the footer copy sits on this, so it stays dark.
  const tableY = 806;
  ctx.fillStyle = linear(ctx, 0, tableY, 0, H, [
    [0, 'rgba(48, 31, 23, 0.94)'],
    [0.14, 'rgba(36, 23, 18, 0.96)'],
    [1, 'rgba(13, 9, 8, 0.99)'],
  ]);
  ctx.fillRect(0, tableY, W, H - tableY);

  ctx.fillStyle = linear(ctx, 0, 0, W, 0, [
    [0, 'rgba(200, 168, 106, 0)'],
    [0.16, 'rgba(232, 207, 149, 0.4)'],
    [0.5, 'rgba(241, 219, 164, 0.58)'],
    [0.84, 'rgba(232, 207, 149, 0.4)'],
    [1, 'rgba(200, 168, 106, 0)'],
  ]);
  ctx.fillRect(0, tableY, W, 1.2);
  ctx.fillStyle = linear(ctx, 0, 0, W, 0, [
    [0, 'rgba(200, 168, 106, 0)'],
    [0.28, 'rgba(200, 168, 106, 0.22)'],
    [0.72, 'rgba(200, 168, 106, 0.22)'],
    [1, 'rgba(200, 168, 106, 0)'],
  ]);
  ctx.fillRect(0, tableY + 3.8, W, 0.8);

  for (let i = 0; i < 7; i++) {
    const gy = tableY + 14 + i * 10 + (rnd() - 0.5) * 3;
    ctx.strokeStyle = i % 3 === 0 ? 'rgba(226, 174, 112, 0.045)' : 'rgba(0, 0, 0, 0.16)';
    ctx.lineWidth = 0.9 + rnd() * 1.1;
    ctx.beginPath();
    for (let x = 6; x <= W - 6; x += 16) {
      const y = gy + Math.sin(x * 0.017 + i * 1.4) * 2.2;
      if (x === 6) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  // 回纹 scrolls tucked into the two ends of the console edge.
  fret(ctx, 22, tableY + 17, 1, 1, 5.2, rgba(C.gold, 0.3));
  fret(ctx, W - 22, tableY + 17, -1, 1, 5.2, rgba(C.gold, 0.3));

  // Vignette + top/bottom scrims keep copy contrast no matter what the widgets draw on top.
  ctx.fillStyle = radial(ctx, W / 2, H * 0.48, H * 0.3, H * 0.72, [
    [0, 'rgba(0, 0, 0, 0)'],
    [0.6, 'rgba(0, 0, 0, 0.13)'],
    [1, 'rgba(0, 0, 0, 0.5)'],
  ]);
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = linear(ctx, 0, 0, 0, 96, [
    [0, 'rgba(0, 0, 0, 0.32)'],
    [1, 'rgba(0, 0, 0, 0)'],
  ]);
  ctx.fillRect(0, 0, W, 96);
  ctx.fillStyle = linear(ctx, 0, H, 0, H - 108, [
    [0, 'rgba(0, 0, 0, 0.36)'],
    [1, 'rgba(0, 0, 0, 0)'],
  ]);
  ctx.fillRect(0, H - 108, W, 108);
}

/**
 * The moon gate that frames the spinning piece: a gilt ring around a small night scene — pale moon,
 * three layers of ink-wash mountains, drifting mist. Painted into a square texture whose centre is
 * the gate centre; {@link drawCurtain} places it at the focus point.
 */
export function paintMoonGate(ctx: Ctx, size: number): void {
  const c = size / 2;
  const R_IN = size * 0.381; // 122 in the 320 design box
  const R_RIM = size * 0.406; // 130
  const R_SHADOW = size * 0.494; // 158 — fills the square without clipping

  // Soft cast shadow on the wall around the opening.
  ctx.fillStyle = radial(ctx, c, c, R_RIM, R_SHADOW, [
    [0, 'rgba(0, 0, 0, 0.5)'],
    [0.4, 'rgba(0, 0, 0, 0.24)'],
    [1, 'rgba(0, 0, 0, 0)'],
  ]);
  ctx.beginPath();
  ctx.arc(c, c, R_SHADOW, 0, TAU);
  ctx.fill();

  // --- Scene inside the opening ---
  ctx.save();
  ctx.beginPath();
  ctx.arc(c, c, R_IN, 0, TAU);
  ctx.clip();

  ctx.fillStyle = linear(ctx, 0, c - R_IN, 0, c + R_IN, [
    [0, '#373232'],
    [0.4, '#2d2421'],
    [0.78, '#211815'],
    [1, '#1a1210'],
  ]);
  ctx.fillRect(c - R_IN, c - R_IN, R_IN * 2, R_IN * 2);

  // Warm horizon haze behind the far mountains.
  ctx.fillStyle = radial(ctx, c, c + R_IN * 0.42, 4, R_IN * 0.95, [
    [0, 'rgba(222, 158, 94, 0.3)'],
    [0.5, 'rgba(180, 116, 70, 0.12)'],
    [1, 'rgba(120, 70, 44, 0)'],
  ]);
  ctx.fillRect(c - R_IN, c - R_IN, R_IN * 2, R_IN * 2);

  // Pale moon upper-right with its halo.
  const mx = c + R_IN * 0.34;
  const my = c - R_IN * 0.45;
  const mr = R_IN * 0.2;
  ctx.fillStyle = radial(ctx, mx, my, mr * 0.6, mr * 3.1, [
    [0, 'rgba(248, 228, 182, 0.3)'],
    [0.5, 'rgba(240, 214, 162, 0.1)'],
    [1, 'rgba(240, 214, 162, 0)'],
  ]);
  ctx.beginPath();
  ctx.arc(mx, my, mr * 3.1, 0, TAU);
  ctx.fill();
  ctx.fillStyle = radial(ctx, mx - mr * 0.28, my - mr * 0.3, mr * 0.08, mr * 1.3, [
    [0, '#fff6dc'],
    [0.55, '#ebd5a5'],
    [1, '#c5a572'],
  ]);
  ctx.beginPath();
  ctx.arc(mx, my, mr, 0, TAU);
  ctx.fill();
  ctx.fillStyle = 'rgba(140, 108, 70, 0.14)';
  for (const [ox, oy, or] of [
    [-0.3, 0.12, 0.24],
    [0.26, -0.2, 0.16],
    [0.14, 0.34, 0.12],
  ] as const) {
    ctx.beginPath();
    ctx.arc(mx + ox * mr, my + oy * mr, or * mr, 0, TAU);
    ctx.fill();
  }

  // Cloud wisps drifting across the moon (the 云气 layer).
  mistBand(ctx, c + R_IN * 0.18, my + mr * 0.56, R_IN * 0.62, R_IN * 0.085, 0.3);
  mistBand(ctx, c - R_IN * 0.28, my - mr * 0.86, R_IN * 0.46, R_IN * 0.06, 0.22);
  ctx.fillStyle = 'rgba(22, 15, 13, 0.5)';
  ctx.beginPath();
  ctx.ellipse(c + R_IN * 0.22, my + mr * 0.5, R_IN * 0.36, R_IN * 0.045, -0.04, 0, TAU);
  ctx.fill();
  ctx.fillStyle = 'rgba(22, 15, 13, 0.36)';
  ctx.beginPath();
  ctx.ellipse(c - R_IN * 0.2, my - mr * 0.9, R_IN * 0.28, R_IN * 0.034, 0.03, 0, TAU);
  ctx.fill();

  // Three mountain layers, far → near.
  const left = c - R_IN - 2;
  const right = c + R_IN + 2;
  paintRidge(
    ctx,
    left,
    right,
    c + R_IN * 0.62,
    c + R_IN + 4,
    ridgeLine(left, right, c + R_IN * 0.62, R_IN * 0.5, 0x031, 2.6),
    'rgba(92, 70, 58, 0.72)',
    'rgba(32, 23, 20, 0.5)',
    'rgba(236, 210, 156, 0.1)',
  );
  mistBand(ctx, c, c + R_IN * 0.34, R_IN * 1.02, R_IN * 0.15, 0.13);
  paintRidge(
    ctx,
    left,
    right,
    c + R_IN * 0.74,
    c + R_IN + 4,
    ridgeLine(left, right, c + R_IN * 0.74, R_IN * 0.43, 0x072, 3.3),
    'rgba(58, 42, 35, 0.86)',
    'rgba(24, 17, 14, 0.74)',
    'rgba(236, 210, 156, 0.16)',
  );
  mistBand(ctx, c, c + R_IN * 0.62, R_IN * 0.96, R_IN * 0.1, 0.11);
  paintRidge(
    ctx,
    left,
    right,
    c + R_IN * 0.9,
    c + R_IN + 4,
    ridgeLine(left, right, c + R_IN * 0.9, R_IN * 0.28, 0x0b3, 4.1),
    'rgba(34, 24, 20, 0.94)',
    'rgba(16, 11, 9, 0.9)',
    'rgba(236, 210, 156, 0.14)',
  );

  // Inner vignette so the scene falls away into the frame.
  ctx.fillStyle = radial(ctx, c, c, R_IN * 0.62, R_IN * 1.02, [
    [0, 'rgba(0, 0, 0, 0)'],
    [0.72, 'rgba(0, 0, 0, 0.18)'],
    [1, 'rgba(0, 0, 0, 0.5)'],
  ]);
  ctx.fillRect(c - R_IN, c - R_IN, R_IN * 2, R_IN * 2);
  ctx.restore();

  // --- Gilt rim ---
  ctx.save();
  ctx.lineCap = 'butt';
  const rimW = R_RIM - R_IN + 1; // covers the clip edge by half a pixel
  const rimR = (R_RIM + R_IN) / 2 - 0.5;
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)';
  ctx.lineWidth = rimW + 2.4;
  ctx.beginPath();
  ctx.arc(c, c, rimR, 0, TAU);
  ctx.stroke();

  ctx.strokeStyle = linear(ctx, c - R_RIM, c - R_RIM, c + R_RIM, c + R_RIM, [
    [0, '#f7e2aa'],
    [0.26, '#d6b273'],
    [0.58, '#9a7f4a'],
    [0.82, '#8a7444'],
    [1, '#c9a86a'],
  ]);
  ctx.lineWidth = rimW;
  ctx.beginPath();
  ctx.arc(c, c, rimR, 0, TAU);
  ctx.stroke();

  // Bright upper-left arc + dark lower-right arc for a rounded metal profile.
  ctx.strokeStyle = 'rgba(255, 240, 200, 0.55)';
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  ctx.arc(c, c, rimR + rimW * 0.22, Math.PI * 1.03, Math.PI * 1.45);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.42)';
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  ctx.arc(c, c, rimR + rimW * 0.24, 0.12, 0.72);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(26, 14, 8, 0.55)';
  ctx.lineWidth = 0.9;
  ctx.beginPath();
  ctx.arc(c, c, R_IN - 0.3, 0, TAU);
  ctx.stroke();

  // Four gilt studs (N/E/S/W), like the fittings on a 月洞门.
  ctx.fillStyle = rgba(C.goldPale, 0.96);
  ctx.strokeStyle = 'rgba(30, 16, 8, 0.55)';
  ctx.lineWidth = 0.8;
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    const sx = c + Math.cos(a) * rimR;
    const sy = c + Math.sin(a) * rimR;
    const d = 3.3;
    ctx.beginPath();
    ctx.moveTo(sx, sy - d);
    ctx.lineTo(sx + d, sy);
    ctx.lineTo(sx, sy + d);
    ctx.lineTo(sx - d, sy);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

/** 450×900 lacquer backdrop behind the game HUD: a quiet desk surface with a warm centre. */
export function paintGameBackdrop(ctx: Ctx): void {
  const W = DESIGN_WIDTH;
  const H = DESIGN_HEIGHT;

  ctx.fillStyle = linear(ctx, 0, 0, 0, H, [
    [0, '#211613'],
    [0.3, '#1d1411'],
    [0.64, '#19110f'],
    [1, '#110c0a'],
  ]);
  ctx.fillRect(0, 0, W, H);

  // Light pooled behind the board, so the frame sits on something lit.
  ctx.fillStyle = radial(ctx, W / 2, H * 0.41, 20, 470, [
    [0, 'rgba(148, 92, 50, 0.28)'],
    [0.46, 'rgba(104, 62, 36, 0.12)'],
    [1, 'rgba(60, 36, 22, 0)'],
  ]);
  ctx.fillRect(0, 0, W, H);

  const rnd = seeded(0x5a7e);
  for (let i = 0; i < 26; i++) {
    const x0 = 3 + (i / 25) * (W - 6) + (rnd() - 0.5) * 7;
    const dark = rnd() < 0.55;
    ctx.strokeStyle = dark
      ? rgba(0x070504, 0.08 + rnd() * 0.1)
      : rgba(0x9a6238, 0.025 + rnd() * 0.04);
    ctx.lineWidth = 1 + rnd() * 4.5;
    const phase = rnd() * TAU;
    const amp = 1.4 + rnd() * 2.2;
    ctx.beginPath();
    for (let y = -12; y <= H + 12; y += 36) {
      const x = x0 + Math.sin(y * 0.0072 + phase) * amp;
      if (y === -12) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  for (const x of [149, 301]) {
    ctx.fillStyle = 'rgba(5, 3, 2, 0.26)';
    ctx.fillRect(x, 0, 1.1, H);
    ctx.fillStyle = 'rgba(255, 214, 160, 0.04)';
    ctx.fillRect(x + 1.1, 0, 0.9, H);
  }

  // Seat shadow under the board slot (HUD_TOP_HEIGHT … + BOARD_HEIGHT), faded at both ends.
  const seatY = HUD_TOP_HEIGHT + BOARD_HEIGHT + 4;
  ctx.save();
  ctx.translate(W / 2, seatY);
  ctx.scale(1, 15 / 190);
  ctx.fillStyle = radial(ctx, 0, 0, 30, 190, [
    [0, 'rgba(0, 0, 0, 0.42)'],
    [0.6, 'rgba(0, 0, 0, 0.2)'],
    [1, 'rgba(0, 0, 0, 0)'],
  ]);
  ctx.beginPath();
  ctx.arc(0, 0, 190, 0, TAU);
  ctx.fill();
  ctx.restore();

  // Corner frets in the screen's outer margin.
  for (const [x, y, sx, sy] of [
    [9, 9, 1, 1],
    [W - 9, 9, -1, 1],
    [9, H - 9, 1, -1],
    [W - 9, H - 9, -1, -1],
  ] as const) {
    fret(ctx, x, y, sx, sy, 4.6, rgba(C.gold, 0.26));
  }

  // Vignette + top/bottom scrims.
  ctx.fillStyle = radial(ctx, W / 2, H * 0.485, H * 0.34, H * 0.74, [
    [0, 'rgba(0, 0, 0, 0)'],
    [0.62, 'rgba(0, 0, 0, 0.14)'],
    [1, 'rgba(0, 0, 0, 0.52)'],
  ]);
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = linear(ctx, 0, 0, 0, 100, [
    [0, 'rgba(0, 0, 0, 0.32)'],
    [1, 'rgba(0, 0, 0, 0)'],
  ]);
  ctx.fillRect(0, 0, W, 100);
  ctx.fillStyle = linear(ctx, 0, H, 0, H - 110, [
    [0, 'rgba(0, 0, 0, 0.36)'],
    [1, 'rgba(0, 0, 0, 0)'],
  ]);
  ctx.fillRect(0, H - 110, W, 110);
}
