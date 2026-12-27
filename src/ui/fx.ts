/**
 * Animation helpers.
 *
 * These are the effects that belong to no single widget — impacts, dust, banners, falling petals — and
 * the one utility that keeps the game loop honest when an animation does not finish.
 *
 * 1.8 keeps the vocabulary small and the particle counts capped: a quiet landing gets a ring, a capture
 * gets a glow flash and a fan of sparks, a banner gets a lacquer slab and two rules. Everything that is
 * spawned here is destroyed by its own tween's `onComplete` (or by the scene shutdown listener in
 * `banner`), so nothing accumulates over a long match.
 */

import Phaser from 'phaser';
import { C, DESIGN_HEIGHT, DESIGN_WIDTH, TITLE_STACK, hex } from './palette';
import { BAKE_SCALE } from './render-scale';
import { TEX } from './textures';

/** Hard ceiling on sparks per impact — keeps a phone GPU from being asked for a firework. */
const MAX_SPARKS = 10;
/** Hard ceiling on endgame petals, whatever the caller asks for. */
const MAX_PETALS = 36;

/**
 * Resolves when `promise` does, or after `ms` — whichever comes first.
 *
 * Every animation in this game gates the turn loop, so a single tween that never completes (a scene
 * restart, a killed tween, a tab that was backgrounded mid-move) would freeze the whole match. This is
 * the seatbelt: the visual may be cut short, but the game always moves on.
 */
export function withTimeout<T>(promise: Promise<T>, ms = 2600): Promise<T | void> {
  return Promise.race([
    promise,
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }),
  ]);
}

/** A soft radial flash — the base layer under impacts and reveals. Destroys itself. */
export function flare(
  scene: Phaser.Scene,
  x: number,
  y: number,
  color: number,
  size: number,
  depth: number,
  alpha = 0.5,
  duration = 280,
): void {
  const glow = scene.add
    .image(x, y, TEX.glow)
    .setOrigin(0.5)
    .setDisplaySize(size, size)
    .setTint(color)
    .setDepth(depth)
    .setAlpha(alpha);
  const full = glow.scale;
  glow.setScale(full * 0.55);
  scene.tweens.add({
    targets: glow,
    scale: full * 1.18,
    alpha: 0,
    duration,
    ease: 'Cubic.easeOut',
    onComplete: () => glow.destroy(),
  });
}

/**
 * A capture or heavy impact: a warm flash, an expanding ring and a restrained fan of sparks.
 *
 * `sparks` is clamped to {@link MAX_SPARKS}; the ring, flash and sparks all remove themselves.
 */
export function impact(
  scene: Phaser.Scene,
  x: number,
  y: number,
  color: number,
  options: { sparks?: number; spread?: number; depth?: number; glow?: boolean } = {},
): void {
  const sparks = Phaser.Math.Clamp(Math.round(options.sparks ?? 7), 0, MAX_SPARKS);
  const spread = options.spread ?? 44;
  const depth = options.depth ?? 40;

  if (options.glow !== false) flare(scene, x, y, color, 104, depth, 0.42, 280);

  const ring = scene.add
    .image(x, y, TEX.ring)
    .setOrigin(0.5)
    .setDisplaySize(64, 64)
    .setTint(color)
    .setDepth(depth + 1)
    .setAlpha(0.95);
  const ringBase = ring.scale;
  ring.setScale(ringBase * 0.26);
  scene.tweens.add({
    targets: ring,
    scale: ringBase * 1.42,
    alpha: 0,
    duration: 380,
    ease: 'Cubic.easeOut',
    onComplete: () => ring.destroy(),
  });

  for (let i = 0; i < sparks; i++) {
    const angle = (i / Math.max(1, sparks)) * Math.PI * 2 + Math.random() * 0.5;
    const distance = spread * (0.5 + Math.random() * 0.7);
    const spark = scene.add
      .image(x, y, TEX.spark)
      .setOrigin(0.5)
      .setDisplaySize(12, 12)
      .setTint(i % 3 === 0 ? C.goldBright : color)
      .setDepth(depth + 2)
      .setScale(0.55 + Math.random() * 0.65);
    scene.tweens.add({
      targets: spark,
      x: x + Math.cos(angle) * distance,
      y: y + Math.sin(angle) * distance + 4,
      alpha: 0,
      scale: 0.1,
      duration: 300 + Math.random() * 180,
      ease: 'Quad.easeOut',
      onComplete: () => spark.destroy(),
    });
  }
}

/** A quiet landing ripple: one thin ring, no sparks. Used for ordinary moves. */
export function landingRipple(
  scene: Phaser.Scene,
  x: number,
  y: number,
  depth = 30,
  color: number = C.goldDim,
): void {
  const ring = scene.add
    .image(x, y, TEX.ring)
    .setOrigin(0.5)
    .setDisplaySize(52, 52)
    .setTint(color)
    .setDepth(depth)
    .setAlpha(0.4);
  const base = ring.scale;
  ring.setScale(base * 0.34);
  scene.tweens.add({
    targets: ring,
    scale: base * 1.12,
    alpha: 0,
    duration: 300,
    ease: 'Cubic.easeOut',
    onComplete: () => ring.destroy(),
  });
}

/** A soft puff of dust when a piece touches down (four motes, capped). */
export function dust(scene: Phaser.Scene, x: number, y: number, depth = 30): void {
  for (let i = 0; i < 4; i++) {
    const angle = Math.PI + Math.random() * Math.PI;
    const dot = scene.add
      .image(x, y + 6, TEX.spark)
      .setOrigin(0.5)
      .setDisplaySize(10, 10)
      .setTint(C.goldDim)
      .setDepth(depth)
      .setAlpha(0.42)
      .setScale(0.45 + Math.random() * 0.45);
    scene.tweens.add({
      targets: dot,
      x: x + Math.cos(angle) * (12 + Math.random() * 22),
      y: y + Math.sin(angle) * (5 + Math.random() * 9),
      alpha: 0,
      scale: 0.1,
      duration: 340 + Math.random() * 170,
      ease: 'Quad.easeOut',
      onComplete: () => dot.destroy(),
    });
  }
}

/**
 * The 将军 / 胜负 banner: a lacquer slab with coloured rules and a large seal-like title.
 *
 * It expands from a line to a slab, the rules draw outward, the title springs in, then the whole thing
 * lifts and dissolves. Returns a promise so callers can sequence against it; a scene shutdown resolves
 * it immediately (and destroys the slab) so an awaited banner can never strand its caller.
 */
export function banner(
  scene: Phaser.Scene,
  text: string,
  subtitle: string | undefined,
  color: number,
  options: { holdMs?: number; depth?: number } = {},
): Promise<void> {
  const holdMs = options.holdMs ?? 900;
  const depth = options.depth ?? 200;
  const centreX = DESIGN_WIDTH / 2;
  const centreY = DESIGN_HEIGHT * 0.42;

  const glow = scene.add
    .image(centreX, centreY, TEX.glow)
    .setOrigin(0.5)
    .setDisplaySize(DESIGN_WIDTH * 1.12, 236)
    .setTint(color)
    .setDepth(depth)
    .setAlpha(0);
  const plate = scene.add
    .rectangle(centreX, centreY, DESIGN_WIDTH, 130, C.backdrop, 0.86)
    .setDepth(depth + 1)
    .setScale(1, 0.1)
    .setAlpha(0);
  const topRule = scene.add
    .rectangle(centreX, centreY - 58, DESIGN_WIDTH * 0.9, 1.6, color, 0.92)
    .setDepth(depth + 2)
    .setAlpha(0)
    .setScale(0.45, 1);
  const bottomRule = scene.add
    .rectangle(centreX, centreY + 58, DESIGN_WIDTH * 0.9, 1.6, color, 0.92)
    .setDepth(depth + 2)
    .setAlpha(0)
    .setScale(0.45, 1);
  const title = scene.add
    .text(centreX, centreY - (subtitle ? 13 : 0), text, {
      fontFamily: TITLE_STACK,
      fontSize: '54px',
      color: hex(color),
      // Twice the bake density, because the entrance scales the glyphs up from 1.55×: Phaser bakes
      // the text at `fontSize × resolution` and the tween magnifies it afterwards.
      resolution: BAKE_SCALE * 2,
    })
    .setOrigin(0.5)
    .setDepth(depth + 3)
    .setAlpha(0)
    .setScale(1.55);

  const parts: Phaser.GameObjects.GameObject[] = [glow, plate, topRule, bottomRule, title];
  if (subtitle) {
    const sub = scene.add
      .text(centreX, centreY + 36, subtitle, {
        fontFamily: TITLE_STACK,
        fontSize: '18px',
        color: hex(C.gold),
        resolution: BAKE_SCALE,
      })
      .setOrigin(0.5)
      .setDepth(depth + 3)
      .setAlpha(0);
    parts.push(sub);
    scene.tweens.add({
      targets: sub,
      alpha: 1,
      duration: 240,
      delay: 170,
      ease: 'Quad.easeOut',
    });
  }

  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      scene.events.off(Phaser.Scenes.Events.SHUTDOWN, finish);
      scene.tweens.killTweensOf(parts);
      for (const part of parts) {
        if (part.active) part.destroy();
      }
      resolve();
    };
    scene.events.once(Phaser.Scenes.Events.SHUTDOWN, finish);

    scene.tweens.add({ targets: plate, alpha: 1, scaleY: 1, duration: 180, ease: 'Cubic.easeOut' });
    scene.tweens.add({ targets: glow, alpha: 0.38, duration: 240, ease: 'Quad.easeOut' });
    scene.tweens.add({
      targets: [topRule, bottomRule],
      alpha: 1,
      scaleX: 1,
      duration: 300,
      delay: 40,
      ease: 'Cubic.easeOut',
    });
    scene.tweens.add({
      targets: title,
      alpha: 1,
      scale: 1,
      duration: 300,
      delay: 50,
      ease: 'Back.easeOut',
    });

    scene.time.delayedCall(holdMs, () => {
      if (done) return;
      scene.tweens.add({
        targets: parts,
        alpha: 0,
        duration: 280,
        ease: 'Quad.easeIn',
        onComplete: finish,
      });
      scene.tweens.add({
        targets: title,
        y: title.y - 16,
        duration: 280,
        ease: 'Quad.easeIn',
      });
    });
  });
}

/**
 * Falling lacquer petals for the endgame. Purely decorative; every object removes itself.
 *
 * Count is capped at {@link MAX_PETALS}; each petal gets four finite tweens (fall + fade, a short
 * sideways sway, and a rotation), so the whole shower is over within about six seconds.
 */
export function petalFall(scene: Phaser.Scene, count = 40, depth = 190): void {
  const total = Phaser.Math.Clamp(Math.round(count), 0, MAX_PETALS);
  for (let i = 0; i < total; i++) {
    const x = 16 + Math.random() * (DESIGN_WIDTH - 32);
    const startY = -28 - Math.random() * 180;
    const delay = Math.random() * 700;
    const fall = 3200 + Math.random() * 2000;
    const drift = (Math.random() * 90 - 45) * (0.7 + Math.random() * 0.6);
    const spin = (Math.random() < 0.5 ? -1 : 1) * (160 + Math.random() * 220);
    const petal = scene.add
      .image(x, startY, Math.random() < 0.5 ? TEX.petalRed : TEX.petalGold)
      .setOrigin(0.5)
      .setDepth(depth + (i % 3))
      .setDisplaySize(18, 12)
      .setScale(0.65 + Math.random() * 0.7)
      .setAlpha(0.9)
      .setAngle(Math.random() * 360);

    scene.tweens.add({
      targets: petal,
      y: DESIGN_HEIGHT + 36,
      duration: fall,
      delay,
      ease: 'Sine.easeIn',
      onComplete: () => petal.destroy(),
    });
    scene.tweens.add({
      targets: petal,
      alpha: 0,
      duration: fall * 0.21,
      delay: delay + fall * 0.78,
      ease: 'Quad.easeIn',
    });
    // duration × (repeat + 1) × 2 (yoyo) = fall: the sway ends on the same tick as the fall itself.
    scene.tweens.add({
      targets: petal,
      x: x + drift,
      duration: fall / 8,
      delay,
      yoyo: true,
      repeat: 3,
      ease: 'Sine.easeInOut',
    });
    scene.tweens.add({
      targets: petal,
      angle: petal.angle + spin,
      duration: fall,
      delay,
      ease: 'Sine.easeInOut',
    });
  }
}

/** A brief wash of colour over the whole canvas. */
export function screenWash(scene: Phaser.Scene, color: number, alpha = 0.35): void {
  const wash = scene.add
    .rectangle(DESIGN_WIDTH / 2, DESIGN_HEIGHT / 2, DESIGN_WIDTH, DESIGN_HEIGHT, color, alpha)
    .setDepth(180);
  scene.tweens.add({
    targets: wash,
    alpha: 0,
    duration: 460,
    ease: 'Quad.easeOut',
    onComplete: () => wash.destroy(),
  });
}
