/**
 * Entry point: loads the typeface, then builds the Phaser game, installs the 古风 theme, and mounts the
 * acceptance backdoor.
 *
 * Four scenes, in the order a session actually visits them: **载入 → 开始界面 → 定先后 → 棋盘**. Only the
 * first is started automatically; each hands over to the next explicitly, which is what keeps "the
 * player's colour" a value that is *passed* from the draw to the board rather than a global somebody has
 * to remember to update.
 *
 * The font is fetched **before** the game is constructed, and that ordering is load-bearing rather than
 * tidy: pieces, the 楚河汉界 on the board and every HUD chip are baked into textures through a canvas 2D
 * context, and a canvas asked for a glyph before the face has landed draws the fallback and never
 * repaints. Loading it here means the first thing the game ever draws is already in 霞鹜文楷 — and the
 * progress of that download is what the loading page (a DOM overlay, `ui/loading.ts`) reports, together
 * with the soundtrack the boot scene queues.
 */

import Phaser from 'phaser';
import { MVVMPlugin, setTheme } from '@phaser-mvvm/phaser';

import { warmPika } from './ai';
import { installBackdoor } from './debug/backdoor';
import { BootScene } from './scenes/BootScene';
import { DrawScene } from './scenes/DrawScene';
import { GameScene } from './scenes/GameScene';
import { OnlineLobbyScene } from './scenes/OnlineLobbyScene';
import { StartScene } from './scenes/StartScene';
import { loadGameFont } from './ui/font';
import { loadingPage } from './ui/loading';
import { C, DESIGN_HEIGHT, DESIGN_WIDTH } from './ui/palette';
import { RENDER_SCALE } from './ui/render-scale';
import { JIEQI_THEME } from './ui/theme';
import { isNativeLinkAvailable } from './platform/link';

const page = loadingPage();

async function boot(): Promise<void> {
  page.setPhase('正在载入字体');
  // Resolves either way: a font that cannot be fetched is a game in the system serif, not a dead screen.
  await loadGameFont((fraction) => page.setFont(fraction));

  page.setPhase('正在载入音乐');

  // Start loading the PikaJieQi WASM engine in its worker while the menus are up, so the first AI
  // reply is not delayed by the download/initialisation.
  warmPika();

  // Set before the first widget exists, so nothing is ever painted in the framework's default palette.
  setTheme(JIEQI_THEME);

  // Tell the UI layer that the game is a magnified *design*, not a reflowing space: the pages keep laying
  // out 450×900 (and keep their safe-area insets, snapping grid and glyph density in those units) while
  // the game below is `RENDER_SCALE` times bigger with the camera zoomed to match. See `ui/render-scale`.
  MVVMPlugin.configure({
    designResolution: { width: DESIGN_WIDTH, height: DESIGN_HEIGHT },
    // No focus frames anywhere in this game. 揭棋 is played with a finger (and the HUD is the only mvvm
    // surface), so the ring — the framework's "the keyboard is here" cue — is a box nobody asked for:
    // it appeared around a slider whenever a dialog focused one, and the user asked for it twice.
    // Focus itself is untouched: `Tab`/D-Pad still move, `Enter` still activates, the accessibility
    // mirror still reports the focused control. Delete this line (or set `true`) to bring the ring back
    // for a keyboard/gamepad build — it is the only switch, see phaser-mvvm ADR-0012.
    focus: { ring: false },
  });

  // The Android WebView repaints the full canvas (450×900 × device pixel ratio) every animation
  // frame, and the board is mostly static. Cap the native build to 30 fps and stop preserving the
  // WebGL drawing buffer in release: preserveDrawingBuffer forces the GPU to keep and copy the back
  // buffer every frame, which runs phones noticeably hot during long games. Dev keeps 60 fps and
  // the preserved buffer for automated canvas screenshots.
  const native = isNativeLinkAvailable();
  const game = new Phaser.Game({
    type: Phaser.AUTO,
    parent: 'game',
    backgroundColor: C.backdrop,
    ...(native ? { fps: { target: 30, limit: 30 } } : {}),
    scale: {
      // A fixed design resolution scaled to fit. The board and the HUD are then pixel-identical on every
      // phone, which is what a board game wants — a reflowing chessboard is a worse chessboard.
      //
      // The game size is the design **times the device pixel ratio**, and every scene zooms its camera by
      // the same factor (`applyRenderScale`): that is what turns the drawing buffer into a device-pixel
      // one, so the board's lines and the pieces are rasterised at the density of the screen instead of
      // being upsampled by the browser. The CSS size of the canvas — what the player sees — is unchanged.
      mode: Phaser.Scale.FIT,
      // Rounded because a canvas backing store is whole pixels: a phone reporting `dpr = 2.625` would
      // otherwise ask for 1181.25 and get a buffer the snap grid no longer matches.
      width: Math.round(DESIGN_WIDTH * RENDER_SCALE),
      height: Math.round(DESIGN_HEIGHT * RENDER_SCALE),
      autoCenter: Phaser.Scale.CENTER_BOTH,
    },
    render: {
      antialias: true,
      // Only the dev build needs this for automated canvas screenshots.
      preserveDrawingBuffer: import.meta.env.DEV,
    },
    // The framework's DOM input bridge and accessibility mirror need a container to attach to.
    dom: { createContainer: true },
    plugins: {
      scene: [{ key: 'MVVMPlugin', plugin: MVVMPlugin, mapping: 'mvvm', start: true }],
    },
    // The first entry is started for us; the rest are reached with `scene.start(...)`. `boot` queues the
    // soundtrack and hands over to the menu, so no screen is ever the first to wait for a file.
    scene: [BootScene, StartScene, OnlineLobbyScene, DrawScene, GameScene],
  });

  installBackdoor(game);

  (window as unknown as { jieqiGame: Phaser.Game }).jieqiGame = game;
}

void boot();
