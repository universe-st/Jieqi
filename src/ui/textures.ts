/**
 * Textures, painted at boot.
 *
 * The game ships no art assets on purpose: every surface is a canvas-2D command list baked into a
 * texture once (see `ui/canvas-art` for the painters). That keeps the Cordova bundle tiny, avoids any
 * licensing question, and means the whole 古风 look is expressed as code that can be reviewed and
 * tweaked.
 *
 * Textures are baked rather than drawn every frame because a piece is moved, scaled and faded by the
 * tween system; a `Graphics` object per piece would mean rebuilding its command list on every flip.
 * Everything is baked at `BAKE_SCALE` samples per design pixel — the same density as the glyphs — and
 * every consumer sets an explicit display size, so a denser bake is sharper rather than bigger.
 */

import type Phaser from 'phaser';
import type { Color, Kind } from '../core/types';
import {
  bakeCanvasTexture,
  paintBoardPanel,
  paintCurtainWall,
  paintDiscBack,
  paintDiscFace,
  paintEdgeStrip,
  paintFogTile,
  paintGameBackdrop,
  paintGlow,
  paintLegalDot,
  paintMist,
  paintMoonGate,
  paintMote,
  paintPetal,
  paintRing,
  paintSpark,
} from './canvas-art';
import { BOARD_HEIGHT, BOARD_WIDTH, C, DESIGN_HEIGHT, DESIGN_WIDTH, PIECE_RADIUS } from './palette';
import { BAKE_SCALE } from './render-scale';

/** Displayed size of one captured-piece chip in the HUD. */
export const CHIP_DISPLAY = 26;
/** Bake size of the chip canvas, in device samples. */
const CHIP_BAKE = CHIP_DISPLAY * BAKE_SCALE;

export const TEX = {
  discRed: 'disc-red',
  discBlack: 'disc-black',
  discBack: 'disc-back',
  /** The side of a piece, seen when it is turning edge-on during the 定先后 spin. */
  discEdge: 'disc-edge',
  /** Warm-white radial glow; tinted by its consumers (gold, red, hint colours). */
  glow: 'glow',
  glowRed: 'glow-red',
  /** 吃子提示 halos: red under a piece of ours that can be taken, green under one of theirs. */
  glowOwn: 'glow-own',
  glowFoe: 'glow-foe',
  spark: 'spark',
  ring: 'ring',
  /** Pearl dot marking an empty legal-move square (tinted green or red). */
  legalDot: 'legal-dot',
  /** Drifting ambient dust mote. */
  mote: 'mote',
  petalRed: 'petal-red',
  petalGold: 'petal-gold',
  chipBack: 'chip-back',
  /** 迷雾: one soft-edged tile per fogged square, plus a smaller drifting wisp for the particle effect. */
  fog: 'fog',
  mist: 'mist',
  /** The baked 408×452 board panel (wood, gilt frame, river wash, grid, brackets). */
  boardPanel: 'board-panel',
  /** The static 450×900 lacquer wall behind the curtain screens. */
  curtainWall: 'curtain-wall',
  /** The moon gate placed at `focusY` by `backdrop.drawCurtain`. */
  moonGate: 'moon-gate',
  /** The quiet 450×900 lacquer desk behind the game HUD (`backdrop.drawGameBackdrop`). */
  gameBackdrop: 'game-backdrop',
} as const;

/** Bake size of the edge strip; the spin scales it to whatever the piece's diameter is. */
const EDGE_WIDTH = 30;
const EDGE_HEIGHT = 220;

/**
 * Texture key for a captured-piece chip.
 *
 * `kind` is required — the trays never render an identity they are not allowed to show as a face; they
 * ask for the back instead.
 */
export function chipTexture(color: Color, kind: Kind, dim = false): string {
  return `chip-${color}-${kind}${dim ? '-dim' : ''}`;
}

/**
 * Texture key for a complete face-up piece (ivory disc + carved glyph), one per colour and identity.
 *
 * Face-down pieces never reference these: they draw `TEX.discBack` until `PieceView.flipTo(kind)` (or
 * the endgame `revealHidden(kind)`) hands the identity in.
 */
export function pieceFaceTexture(color: Color, kind: Kind): string {
  return `piece-${color}-${kind}`;
}

const DISC_SIZE = PIECE_RADIUS * 2 + 8;
const DISC_CENTER = DISC_SIZE / 2;
/** Outer rim radius of the disc inside its 46×46 texture box (20 design px, 1.5px of shadow slack). */
const DISC_RADIUS = PIECE_RADIUS + 1;

/**
 * The size a piece's disc is **displayed** at, in design pixels.
 *
 * Exported because the discs are baked at {@link BAKE_SCALE} samples per design pixel: every consumer has
 * to say how big the picture is, or the extra pixels turn into a bigger piece.
 */
export const PIECE_DISPLAY = DISC_SIZE;

const KINDS: readonly Kind[] = ['K', 'A', 'E', 'H', 'R', 'C', 'P'];
const COLORS: readonly Color[] = ['red', 'black'];

/**
 * Bakes every chip the HUD can ask for: the back, and each side's seven identities in both a solid and
 * a half-transparent version. Painted opaque on a scratch canvas and composited once, so the "captured
 * while face down" chips come out at one flat alpha instead of a rim darker than its middle.
 */
function bakeChips(scene: Phaser.Scene): void {
  interface ChipSpec {
    key: string;
    color: Color | null;
    kind: Kind | null;
    alpha: number;
  }

  const specs: ChipSpec[] = [{ key: TEX.chipBack, color: null, kind: null, alpha: 1 }];
  for (const color of COLORS) {
    for (const kind of KINDS) {
      specs.push({ key: chipTexture(color, kind), color, kind, alpha: 1 });
      // 0.5 read as a smudge on the dark HUD panel — the face, the glyph and the rim all washed
      // into the wood. 0.72 keeps "this was face down when I took it" legible as a *piece*.
      specs.push({ key: chipTexture(color, kind, true), color, kind, alpha: 0.72 });
    }
  }

  const pending = specs.filter((chip) => !scene.textures.exists(chip.key));
  if (pending.length === 0) return;

  const scratch = document.createElement('canvas');
  scratch.width = CHIP_BAKE;
  scratch.height = CHIP_BAKE;
  const scratchCtx = scratch.getContext('2d');
  if (!scratchCtx) return;

  for (const chip of pending) {
    scratchCtx.setTransform(1, 0, 0, 1, 0, 0);
    scratchCtx.clearRect(0, 0, CHIP_BAKE, CHIP_BAKE);
    scratchCtx.globalAlpha = 1;
    scratchCtx.setTransform(CHIP_BAKE / CHIP_DISPLAY, 0, 0, CHIP_BAKE / CHIP_DISPLAY, 0, 0);
    const c = CHIP_DISPLAY / 2;
    const r = CHIP_DISPLAY * 0.46;
    if (chip.color === null || chip.kind === null) {
      paintDiscBack(scratchCtx, c, c, r);
    } else {
      paintDiscFace(scratchCtx, c, c, r, chip.color, chip.kind, {
        glyphRatio: 1.12,
        shadow: false,
      });
    }

    const texture = scene.textures.createCanvas(chip.key, CHIP_BAKE, CHIP_BAKE);
    if (!texture) continue;
    const ctx = texture.context;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, CHIP_BAKE, CHIP_BAKE);
    ctx.globalAlpha = chip.alpha;
    ctx.drawImage(scratch, 0, 0);
    ctx.globalAlpha = 1;
    texture.refresh();
  }
}

/**
 * Bakes every texture. Safe to call more than once; existing keys are skipped so a scene restart does
 * not thrash the texture manager.
 */
export function buildTextures(scene: Phaser.Scene): void {
  const d = BAKE_SCALE;
  const bake = (
    key: string,
    width: number,
    height: number,
    paint: (ctx: CanvasRenderingContext2D) => void,
  ): void => {
    bakeCanvasTexture(scene, key, width, height, d, paint);
  };

  // --- Pieces ------------------------------------------------------------------------------------
  bake(TEX.discRed, DISC_SIZE, DISC_SIZE, (ctx) =>
    paintDiscFace(ctx, DISC_CENTER, DISC_CENTER, DISC_RADIUS, 'red', null),
  );
  bake(TEX.discBlack, DISC_SIZE, DISC_SIZE, (ctx) =>
    paintDiscFace(ctx, DISC_CENTER, DISC_CENTER, DISC_RADIUS, 'black', null),
  );
  for (const color of COLORS) {
    for (const kind of KINDS) {
      bake(pieceFaceTexture(color, kind), DISC_SIZE, DISC_SIZE, (ctx) =>
        paintDiscFace(ctx, DISC_CENTER, DISC_CENTER, DISC_RADIUS, color, kind),
      );
    }
  }
  bake(TEX.discBack, DISC_SIZE, DISC_SIZE, (ctx) =>
    paintDiscBack(ctx, DISC_CENTER, DISC_CENTER, DISC_RADIUS),
  );
  bake(TEX.discEdge, EDGE_WIDTH, EDGE_HEIGHT, (ctx) => paintEdgeStrip(ctx, EDGE_WIDTH, EDGE_HEIGHT));

  // --- Light, particles, markers ---------------------------------------------------------------
  bake(TEX.glow, 160, 160, (ctx) => paintGlow(ctx, 160, 0xfff3dc, 0.95));
  bake(TEX.glowRed, 160, 160, (ctx) => paintGlow(ctx, 160, C.check, 1));
  bake(TEX.glowOwn, 160, 160, (ctx) => paintGlow(ctx, 160, C.hintOwn, 1));
  bake(TEX.glowFoe, 160, 160, (ctx) => paintGlow(ctx, 160, C.hintFoe, 1));
  bake(TEX.spark, 12, 12, (ctx) => paintSpark(ctx, 12));
  bake(TEX.ring, 64, 64, (ctx) => paintRing(ctx, 64));
  bake(TEX.legalDot, 24, 24, (ctx) => paintLegalDot(ctx, 24));
  bake(TEX.mote, 12, 12, (ctx) => paintMote(ctx, 12));
  bake(TEX.petalRed, 18, 12, (ctx) => paintPetal(ctx, 18, 12, C.cinnabar));
  bake(TEX.petalGold, 18, 12, (ctx) => paintPetal(ctx, 18, 12, C.goldBright));
  // 迷雾 stays in the weather-soft style the user asked for in 1.5.2; both textures are displayed
  // at an explicit size, so they are safe to bake dense.
  bake(TEX.fog, 64, 64, (ctx) => paintFogTile(ctx, 64));
  bake(TEX.mist, 24, 24, (ctx) => paintMist(ctx, 24));

  // --- Large static surfaces ---------------------------------------------------------------------
  bake(TEX.boardPanel, BOARD_WIDTH, BOARD_HEIGHT, paintBoardPanel);
  bake(TEX.curtainWall, DESIGN_WIDTH, DESIGN_HEIGHT, paintCurtainWall);
  bake(TEX.moonGate, 320, 320, (ctx) => paintMoonGate(ctx, 320));
  bake(TEX.gameBackdrop, DESIGN_WIDTH, DESIGN_HEIGHT, paintGameBackdrop);

  bakeChips(scene);
}
