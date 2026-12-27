#!/usr/bin/env node
/**
 * JieQi browser smoke test (workflow E, item 3 of docs/PRODUCT_1.8_PLAN.md).
 *
 * Drives the real game with system Chrome through playwright-core (no bundled browser download):
 *   开始页 →（首次引导）→ 选标准局 → 真实点击落子 → 提示 → 悔棋 → 认输终局
 *   →（新结算面板：复盘 / 再来一局 / 返回菜单）→ 混斗一步 → 迷雾一步 → 返回开始页
 *
 * Every control is clicked with a real mouse through the acceptance backdoor's page coordinates
 * (`__JIEQI__.widgetPoint` / `__JIEQI__.point`); the backdoor is only a fallback when a control is
 * missing on an older build (pre-1.8 has no mode cards, tutorial or result panel).
 *
 * Usage:
 *   pnpm test:ui                                  # full run: desktop + 360x640 + 390x844 + 450x900
 *   pnpm test:ui -- --quick                       # desktop only, skips replay/again sub-flow
 *   UI_URL=http://127.0.0.1:5180 pnpm test:ui     # reuse an already running server (not killed on exit)
 *   CHROME_PATH=/path/to/chrome pnpm test:ui
 *   JIEQI_UI_OUT=/tmp/my-shots pnpm test:ui       # screenshots (default: /tmp/jieqi-ui-smoke)
 *
 * The UX subagent is reworking the start page, tutorial and result panel in parallel. If a widget is
 * renamed, look at the "Present widgets" list in the failure output and update SELECTORS below — all
 * UI control names live in this one object on purpose.
 */

import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, mkdirSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------------------------
// UI control names — the single place to adapt when the UX naming changes.
// Each entry is tried in order; `widgetPoint(name)` decides whether it is on screen.
// ---------------------------------------------------------------------------------------------
const SELECTORS = {
  // Start screen (1.8): clickable mode cards + start button.
  modeCard: {
    standard: ['modeCard_standard', 'modeCardStandard', 'modecard_standard'],
    mixed: ['modeCard_mixed', 'modeCardMixed', 'modecard_mixed'],
    fog: ['modeCard_fog', 'modeCardFog', 'modecard_fog'],
  },
  // Legacy (<= 1.7.x) start flow: startButton opens a dialog containing mode_<mode> buttons.
  legacyModeButton: {
    standard: ['mode_standard', 'modeStandard'],
    mixed: ['mode_mixed', 'modeMixed'],
    fog: ['mode_fog', 'modeFog'],
  },
  startButton: ['startButton', 'startGameButton', 'start_game', 'start_game_button'],
  // First-run tutorial modal. tutorialClose closes only; tutorialStart closes and starts a match.
  tutorialControls: ['tutorialClose', 'tutorialStart', 'tutorialNext', 'tutorialSkip', 'tutorialDone'],
  tutorialClose: ['tutorialClose', 'tutorial_close', 'tutorialDone', 'tutorialSkip'],
  tutorialNext: ['tutorialNext', 'tutorial_next'],
  tutorialStart: ['tutorialStart', 'tutorial_start'],
  // In-game HUD.
  hintButton: ['hintButton', 'hint_button'],
  undoButton: ['undoButton', 'undo_button'],
  menuButton: ['menuButton', 'menu_button'],
  confirmOk: ['confirmOk', 'confirm_ok', 'confirmButton'],
  // Result panel (1.8): resultAgain (再来一局→定先后), resultReplay (复盘), resultMenu (返回菜单).
  resultReplay: ['resultReplay', 'result_replay', 'replayButton'],
  resultAgain: ['resultAgain', 'result_again', 'resultPlayAgain'],
  resultButtonFallback: ['resultButton'],
  resultMenu: ['resultMenu', 'result_menu', 'resultBackMenu', 'resultHome'],
  resultPanelOpen: ['resultAgain', 'resultReplay', 'resultMenu', 'result_again', 'result_replay', 'result_menu'],
  // Review state (after resultReplay): bottom bar has resultButton (查看结算) to reopen the panel.
  resultBackToPanel: ['resultButton', 'result_back', 'replayBack', 'replay_back', 'resultReturn'],
};

const VIEWPORTS = [
  { id: 'desktop', label: 'desktop 1280×900', width: 1280, height: 900 },
  { id: 'mobile-360x640', label: 'mobile 360×640', width: 360, height: 640 },
  { id: 'mobile-390x844', label: 'mobile 390×844', width: 390, height: 844 },
  { id: 'mobile-450x900', label: 'mobile 450×900', width: 450, height: 900 },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const slug = (value) => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'step';

// ---------------------------------------------------------------------------------------------
// CLI / environment
// ---------------------------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = {
    quick: process.env.JIEQI_UI_QUICK === '1' || process.env.QUICK === '1',
    url: process.env.UI_URL || '',
    out: process.env.JIEQI_UI_OUT || '/tmp/jieqi-ui-smoke',
    verbose: process.env.UI_VERBOSE === '1',
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--quick' || arg === '-q') opts.quick = true;
    else if (arg === '--verbose') opts.verbose = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length);
    else if (arg === '--out') { i += 1; if (!argv[i]) throw new Error('--out needs a directory'); opts.out = argv[i]; }
    else if (arg.startsWith('--url=')) opts.url = arg.slice('--url='.length);
    else if (arg === '--url') { i += 1; if (!argv[i]) throw new Error('--url needs an address'); opts.url = argv[i]; }
    else if (arg === '--') continue; // `pnpm test:ui -- --quick` may forward the separator
    else throw new Error(`unknown argument: ${arg} (try --help)`);
  }
  return opts;
}

function printHelp() {
  console.log(
    [
      'Usage: node scripts/ui-smoke.mjs [options]',
      '',
      'Options:',
      '  --quick              desktop viewport only; skips the replay / again sub-flow',
      '  --url <url>          reuse an already running server (also: UI_URL)',
      '  --out <dir>          screenshot directory (also: JIEQI_UI_OUT; default /tmp/jieqi-ui-smoke)',
      '  --verbose            stream Vite dev-server output',
      '  --help               show this help',
      '',
      'Environment:',
      '  UI_URL, CHROME_PATH, JIEQI_UI_OUT, JIEQI_UI_QUICK=1, UI_VERBOSE=1, JIEQI_CHROME_NO_SANDBOX=1, JIEQI_UI_HEADED=1',
    ].join('\n'),
  );
}

// ---------------------------------------------------------------------------------------------
// Chrome discovery — playwright-core never downloads a browser, so use the system one.
// ---------------------------------------------------------------------------------------------
function which(cmd) {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(probe, [cmd], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const first = String(r.stdout || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  return first || null;
}

function isExecutable(file) {
  try {
    return statSync(file).isFile() && (accessSync(file, fsConstants.X_OK), true);
  } catch {
    return false;
  }
}

function findChrome() {
  if (process.env.CHROME_PATH) {
    if (isExecutable(process.env.CHROME_PATH)) return { path: process.env.CHROME_PATH, source: 'CHROME_PATH' };
    throw new Error(`CHROME_PATH is set to "${process.env.CHROME_PATH}", but that is not an executable file.`);
  }
  const candidates = [];
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    );
  } else if (process.platform === 'linux') {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/opt/google/chrome/chrome',
      '/usr/bin/microsoft-edge',
    );
  } else if (process.platform === 'win32') {
    const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  }
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return { path: candidate, source: 'system path' };
  }
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome', 'microsoft-edge']) {
    const found = which(name);
    if (found && isExecutable(found)) return { path: found, source: `PATH (${name})` };
  }
  throw new Error(
    'No system Chrome/Chromium found. Install Google Chrome, or set CHROME_PATH=/path/to/chrome ' +
      '(playwright-core does not download a browser).',
  );
}

// ---------------------------------------------------------------------------------------------
// Vite dev server on a free port (or an existing UI_URL). Child is always torn down on exit.
// ---------------------------------------------------------------------------------------------
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolve();
    };
    child.once('exit', finish);
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
      else child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    const timer = setTimeout(() => {
      if (finished) return;
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      setTimeout(finish, 250);
    }, 2500);
    timer.unref();
  });
}

async function waitForHttp(url, timeoutMs, isAlive) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response yet';
  while (Date.now() < deadline) {
    if (isAlive && !isAlive()) throw new Error('Vite dev server exited before it began listening');
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err?.message || String(err);
    }
    await sleep(250);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${url} (${lastError})`);
}

async function startViteServer(verbose) {
  const port = await getFreePort();
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(viteBin)) throw new Error(`Vite is not installed at ${viteBin}. Run "pnpm install" first.`);
  const child = spawn(
    process.execPath,
    [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: ROOT,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    },
  );
  const logs = [];
  let exited = null;
  const capture = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line.trim()) continue;
      logs.push(line);
      if (logs.length > 60) logs.shift();
      if (verbose) console.log(`[vite] ${line}`);
    }
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  child.once('error', (err) => {
    logs.push(`spawn error: ${err.message}`);
    exited = { code: -1, signal: null };
  });
  child.once('exit', (code, signal) => {
    exited = { code, signal };
  });
  const url = `http://127.0.0.1:${port}/`;
  try {
    await waitForHttp(url, 60000, () => exited === null);
  } catch (err) {
    await stopChild(child);
    throw new Error(`${err.message}\n--- vite output ---\n${logs.join('\n') || '(no output)'}`);
  }
  return { url, port, child, logs, stop: () => stopChild(child) };
}

let activeServer = null;
let activeBrowser = null;

async function cleanup() {
  if (activeBrowser) {
    try {
      await activeBrowser.close();
    } catch {
      /* ignore */
    }
    activeBrowser = null;
  }
  if (activeServer) {
    const server = activeServer;
    activeServer = null;
    await server.stop();
  }
}

process.once('SIGINT', () => void cleanup().finally(() => process.exit(130)));
process.once('SIGTERM', () => void cleanup().finally(() => process.exit(143)));
process.once('exit', () => {
  // Last-resort synchronous kill: never leave a spawned Vite dev server behind.
  if (!activeServer?.child) return;
  try {
    if (process.platform !== 'win32' && activeServer.child.pid) process.kill(-activeServer.child.pid, 'SIGKILL');
    else activeServer.child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
});

// ---------------------------------------------------------------------------------------------
// Page helpers (all built on the acceptance backdoor installed by src/debug/backdoor.ts)
// ---------------------------------------------------------------------------------------------
async function getWidget(page, names, pattern) {
  return page.evaluate(
    ({ names, pattern }) => {
      const b = window.__JIEQI__;
      if (!b) return null;
      for (const name of names) {
        try {
          const p = b.widgetPoint(name);
          if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) return { name, x: p.x, y: p.y };
        } catch {
          /* widget tree may be between scenes for a frame */
        }
      }
      if (pattern) {
        let re;
        try {
          re = new RegExp(pattern, 'i');
        } catch {
          return null;
        }
        let all = [];
        try {
          all = b.widgets();
        } catch {
          all = [];
        }
        for (const w of all) {
          if (!re.test(w.name)) continue;
          try {
            const p = b.widgetPoint(w.name);
            if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) return { name: w.name, x: p.x, y: p.y };
          } catch {
            /* ignore */
          }
        }
      }
      return null;
    },
    { names, pattern: pattern ? pattern.source : null },
  );
}

async function widgetNames(page) {
  try {
    return await page.evaluate(() => (window.__JIEQI__?.widgets() ?? []).map((w) => w.name));
  } catch {
    return [];
  }
}

async function waitForWidget(page, names, timeoutMs, pattern) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await getWidget(page, names, pattern);
    if (found) return found;
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(100);
  }
}

async function selectorMiss(page, what, tried) {
  const present = await widgetNames(page);
  const err = new Error(
    `missing UI control for ${what}: none of [${tried.join(', ')}] is clickable on screen. ` +
      `Present widgets: [${present.join(', ') || '(none)'}]. ` +
      'If the UX renamed it, update SELECTORS at the top of scripts/ui-smoke.mjs.',
  );
  err.name = 'SelectorMissError';
  return err;
}

async function clickWidget(page, target) {
  const vp = page.viewportSize();
  if (!target || !Number.isFinite(target.x) || !Number.isFinite(target.y)) {
    throw new Error(`widget ${target?.name ?? '(unknown)'} has no clickable point`);
  }
  if (target.x < 0 || target.y < 0 || target.x > vp.width || target.y > vp.height) {
    throw new Error(
      `widget ${target.name} center (${Math.round(target.x)}, ${Math.round(target.y)}) is outside the ${vp.width}×${vp.height} viewport — layout overflow or off-screen control`,
    );
  }
  await page.mouse.move(target.x, target.y);
  await page.waitForTimeout(40);
  await page.mouse.click(target.x, target.y);
  await page.waitForTimeout(130);
}

async function assertNoOverflow(page, where) {
  const m = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    sh: document.documentElement.scrollHeight,
    iw: window.innerWidth,
    ih: window.innerHeight,
  }));
  if (m.sw > m.iw + 1 || m.sh > m.ih + 1) {
    throw new Error(`page overflows the viewport at ${where}: content ${m.sw}×${m.sh} CSS px vs viewport ${m.iw}×${m.ih}`);
  }
}

async function step(res, name, fn) {
  res.currentStep = name;
  const t0 = Date.now();
  try {
    const detail = await fn();
    res.steps.push({ name, ok: true, ms: Date.now() - t0, detail: detail == null ? '' : String(detail) });
  } catch (err) {
    res.steps.push({ name, ok: false, ms: Date.now() - t0, detail: err?.message || String(err) });
    throw err;
  }
}

async function waitForStart(page, timeout = 12000) {
  await page.waitForFunction(() => window.__JIEQI__?.screen() === 'start', null, { timeout, polling: 100 });
  const controls = [
    ...SELECTORS.modeCard.standard,
    ...SELECTORS.modeCard.mixed,
    ...SELECTORS.modeCard.fog,
    ...SELECTORS.startButton,
  ];
  const found = await waitForWidget(page, controls, 6000);
  if (!found) throw await selectorMiss(page, 'start screen controls', controls);
  return found;
}

function reloadError(res) {
  return new Error(
    `the page reloaded ${res.reloadsAfterLoad} time(s) mid-run — a concurrent source edit triggered Vite HMR; ` +
      'wait for edits to settle (or point UI_URL at a production preview / dist build) and re-run',
  );
}

async function waitForPlayerTurn(page, timeoutMs, res) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (res && res.reloadsAfterLoad > 0) throw reloadError(res);
    let status;
    try {
      status = await page.evaluate(() => {
        const b = window.__JIEQI__;
        if (!b) return { ready: false, screen: 'none' };
        let scr;
        try {
          scr = b.screen();
        } catch {
          return { ready: false, screen: 'unavailable' };
        }
        if (scr !== 'game') return { ready: false, screen: scr };
        let s;
        try {
          s = b.state();
        } catch {
          return { ready: false, screen: 'game' };
        }
        if (s.result) return { ready: true, screen: 'game' };
        return { ready: !s.busy && !s.thinking && s.turn === s.player && s.legal.length > 0, screen: 'game' };
      });
    } catch {
      status = null; // execution context destroyed by a navigation/reload
    }
    if (status?.ready) return;
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for the player's turn (screen=${status?.screen ?? 'unavailable'})`);
    }
    await page.waitForTimeout(120);
  }
}

async function describeBoard(page) {
  return page.evaluate(() => {
    const b = window.__JIEQI__;
    const s = b.state();
    return `mode=${s.mode}, player=${s.player}, turn=${s.turn}, ply=${s.ply}, legal=${s.legal.length}, difficulty=${b.difficulty()}`;
  });
}

async function waitForGameReady(page, expectedMode, cfg, res) {
  const deadline = Date.now() + cfg.readyTimeoutMs;
  let screen = 'none';
  for (;;) {
    if (res && res.reloadsAfterLoad > 0) throw reloadError(res);
    try {
      screen = await page.evaluate(() => window.__JIEQI__?.screen?.() ?? 'none');
    } catch {
      screen = 'unavailable';
    }
    if (screen === 'game' || screen === 'start') break; // 'start' after a reload is reported below
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${cfg.readyTimeoutMs}ms waiting for the ${expectedMode} board (screen=${screen})`);
    }
    await page.waitForTimeout(120);
  }
  if (screen !== 'game') {
    throw new Error(`expected the ${expectedMode} board, but the current screen is "${screen}"`);
  }
  await waitForPlayerTurn(page, cfg.aiTimeoutMs, res);
  const s = await page.evaluate(() => {
    const b = window.__JIEQI__;
    const st = b.state();
    const out = {
      screen: b.screen(),
      mode: st.mode,
      player: st.player,
      turn: st.turn,
      ply: st.ply,
      busy: st.busy,
      thinking: st.thinking,
      result: st.result,
      legal: st.legal.length,
    };
    if (typeof b.fog === 'function') {
      try {
        const f = b.fog();
        out.fog = { mode: f.mode, tiles: f.tiles, visible: f.visible.length };
      } catch {
        /* fog() is only meaningful on a fog board */
      }
    }
    return out;
  });
  if (s.screen !== 'game') throw new Error(`expected the game screen, got "${s.screen}"`);
  if (s.mode !== expectedMode) throw new Error(`expected mode "${expectedMode}", got "${s.mode}"`);
  if (s.result) throw new Error(`game ended before the smoke run could play: ${JSON.stringify(s.result)}`);
  if (s.legal <= 0) throw new Error('no legal moves available on the player\'s turn');
  return s;
}

// ---------------------------------------------------------------------------------------------
// Flow pieces
// ---------------------------------------------------------------------------------------------
async function handleTutorial(page, res, shot) {
  const pre = await page.evaluate(() => {
    const b = window.__JIEQI__;
    try {
      if (typeof b.profile === 'function') return { known: true, seen: !!b.profile().tutorialSeen };
    } catch {
      /* older backdoor has no profile() */
    }
    return { known: false, seen: true };
  });
  const firstWait = pre.known && pre.seen === false ? 5000 : 1200;
  const first = await waitForWidget(page, SELECTORS.tutorialControls, firstWait);
  if (!first) {
    if (pre.known && pre.seen === false) {
      res.notes.push('profile().tutorialSeen is false, but no tutorial control appeared within 5s');
    } else {
      res.notes.push('no first-run tutorial on this build (pre-1.8 baseline, or tutorial already seen)');
    }
    return { detail: 'tutorial not shown', started: false };
  }
  const seen = (await widgetNames(page)).filter((n) => /tutorial|guide|onboard/i.test(n));
  res.notes.push(`tutorial widgets present: ${seen.join(', ')}`);
  await shot(page, '02-tutorial');
  const clicked = [];
  let started = false;
  for (let i = 0; i < 6; i += 1) {
    const close = await getWidget(page, SELECTORS.tutorialClose);
    const next = await getWidget(page, SELECTORS.tutorialNext);
    const start = await getWidget(page, SELECTORS.tutorialStart);
    const target = close ?? next ?? start;
    if (!target) break;
    await clickWidget(page, target);
    clicked.push(target.name);
    await page.waitForTimeout(220);
    if (start && target.name === start.name) {
      const scr = await page.evaluate(() => window.__JIEQI__.screen());
      started = scr !== 'start';
      if (started) break;
    }
  }
  try {
    await page.waitForFunction(
      (names) => {
        const b = window.__JIEQI__;
        if (b.screen() !== 'start') return true;
        return names.every((n) => b.widgetPoint(n) === null);
      },
      SELECTORS.tutorialControls,
      { timeout: 4000 },
    );
  } catch {
    res.notes.push(`tutorial controls still present after handling: ${(await widgetNames(page)).filter((n) => /tutorial|guide|onboard/i.test(n)).join(', ')}`);
  }
  return {
    detail: clicked.length ? `dismissed via ${clicked.join(' → ')}` : 'tutorial visible but no known control was clickable',
    started,
  };
}

async function ensureLeftStart(page, res, mode) {
  try {
    await page.waitForFunction(
      () => {
        const scr = window.__JIEQI__?.screen();
        return scr === 'draw' || scr === 'game';
      },
      null,
      { timeout: 5000 },
    );
  } catch {
    res.notes.push(`clicking through the start screen did not start "${mode}"; fell back to backdoor.startGame('${mode}')`);
    await page.evaluate((m) => window.__JIEQI__.startGame(m), mode);
  }
}

async function enterMode(page, res, shot, mode) {
  await waitForStart(page);
  await assertNoOverflow(page, `start screen before ${mode}`);
  const card = await getWidget(page, SELECTORS.modeCard[mode], `^modeCard_?${mode}$`);
  if (card) {
    // 1.8 flow: clickable mode card selects the mode in place, startButton starts it directly.
    await clickWidget(page, card);
    await page.waitForTimeout(150);
    const selected = await page.evaluate(() => window.__JIEQI__.state().mode);
    if (selected !== mode) res.notes.push(`clicked ${card.name} but state().mode is "${selected}" (expected "${mode}")`);
    await shot(page, `mode-${mode}-selected`);
    const start = await waitForWidget(page, SELECTORS.startButton, 3000);
    if (!start) {
      res.notes.push(`no start button (${SELECTORS.startButton.join(' / ')}); fell back to backdoor.startGame('${mode}')`);
      await page.evaluate((m) => window.__JIEQI__.startGame(m), mode);
      return `backdoor.startGame('${mode}') (missing startButton after ${card.name})`;
    }
    await clickWidget(page, start);
    // Transitional builds: mode cards exist, but startButton still opens the legacy 玩法 dialog.
    const legacy = await waitForWidget(page, SELECTORS.legacyModeButton[mode], 1000);
    if (legacy) {
      await clickWidget(page, legacy);
      res.notes.push(`startButton opened the legacy 玩法 dialog despite mode cards; clicked ${legacy.name}`);
      return `${card.name} → ${start.name} → ${legacy.name} (dialog)`;
    }
    await ensureLeftStart(page, res, mode);
    return `${card.name} → ${start.name}`;
  }

  // Legacy (<= 1.7.x) flow: startButton opens the 玩法 dialog containing mode_standard / mode_mixed / mode_fog.
  const start = await waitForWidget(page, SELECTORS.startButton, 2000);
  if (start) {
    await clickWidget(page, start);
    const legacy = await waitForWidget(page, SELECTORS.legacyModeButton[mode], 2500);
    if (legacy) {
      await clickWidget(page, legacy);
      res.notes.push(`legacy flow (no modeCard_${mode}): ${start.name} → ${legacy.name}`);
      await ensureLeftStart(page, res, mode);
      return `${start.name} → ${legacy.name} (legacy 玩法 dialog)`;
    }
    const scr = await page.evaluate(() => window.__JIEQI__.screen());
    if (scr !== 'start') {
      res.notes.push(`no mode card or 玩法 dialog; ${start.name} started the board directly`);
      return `${start.name} (direct start)`;
    }
  }
  const present = await widgetNames(page);
  res.notes.push(
    `no mode card (${SELECTORS.modeCard[mode].join(' / ')}) or legacy dialog button (${SELECTORS.legacyModeButton[mode].join(' / ')}) for "${mode}"; ` +
      `used backdoor.startGame('${mode}'). Present widgets: [${present.join(', ')}]`,
  );
  await page.evaluate((m) => window.__JIEQI__.startGame(m), mode);
  return `backdoor.startGame('${mode}') (fallback)`;
}

async function playMove(page, res, cfg, opts = {}) {
  const { label = 'move', visibleOnly = false } = opts;
  const before = await page.evaluate((visibleOnlyFlag) => {
    const b = window.__JIEQI__;
    const s = b.state();
    let legal = s.legal.slice();
    let visibilityFiltered = false;
    if (visibleOnlyFlag && typeof b.fog === 'function') {
      try {
        const fog = b.fog();
        if (fog.mode && Array.isArray(fog.visible)) {
          const vis = new Set(fog.visible);
          const v = legal.filter((m) => {
            const [f, t] = m.split('>').map((x) => x.trim());
            return vis.has(f) && vis.has(t);
          });
          if (v.length) {
            legal = v;
            visibilityFiltered = true;
          }
        }
      } catch {
        /* ignore */
      }
    }
    return { ply: s.ply, legal, player: s.player, turn: s.turn, mode: s.mode, visibilityFiltered };
  }, visibleOnly);
  if (!before.legal.length) {
    throw new Error(`no legal moves for ${label} (ply=${before.ply}, turn=${before.turn}, player=${before.player})`);
  }
  if (visibleOnly && !before.visibilityFiltered) {
    res.notes.push(`fog: no fully-visible legal move found; clicked an unrestricted legal move for ${label}`);
  }
  const move = before.legal[0];
  const [from, to] = move.split('>').map((s) => s.trim());
  const points = await page.evaluate(
    ([f, t]) => {
      const b = window.__JIEQI__;
      return { from: b.point(f), to: b.point(t) };
    },
    [from, to],
  );
  await page.mouse.move(points.from.x, points.from.y);
  await page.waitForTimeout(40);
  await page.mouse.click(points.from.x, points.from.y);
  await page.waitForTimeout(220);
  await page.mouse.move(points.to.x, points.to.y);
  await page.waitForTimeout(40);
  await page.mouse.click(points.to.x, points.to.y);
  let real = true;
  try {
    await page.waitForFunction(
      (ply) => {
        const b = window.__JIEQI__;
        return b.screen() === 'game' && b.state().ply > ply;
      },
      before.ply,
      { timeout: 6000, polling: 100 },
    );
  } catch {
    real = false;
    const ok = await page.evaluate(([f, t]) => window.__JIEQI__.move(f, t), [from, to]);
    if (!ok) throw new Error(`real click did not register and backdoor.move("${from}", "${to}") returned false`);
  }
  if (!real) res.notes.push(`${label}: real click on ${move} did not register within 6s; used backdoor.move()`);
  await waitForPlayerTurn(page, cfg.aiTimeoutMs, res);
  const after = await page.evaluate(() => {
    const s = window.__JIEQI__.state();
    return { ply: s.ply, turn: s.turn, player: s.player, result: s.result, status: s.status };
  });
  if (after.ply <= before.ply) throw new Error(`move ${move} did not advance ply (${before.ply} -> ${after.ply})`);
  if (after.result) res.notes.push(`${label}: game ended during the move step (${after.result.text})`);
  return { move, from, to, real, beforePly: before.ply, afterPly: after.ply, status: after.status };
}

async function doHint(page, res) {
  const before = await page.evaluate(() => {
    const s = window.__JIEQI__.state();
    return { ply: s.ply, status: s.status };
  });
  // 1.8 shows "提示：…" plus hintArrow; <= 1.7.x showed "建议：…". Both settle on a non-empty status.
  const hintReady = () => {
    const s = window.__JIEQI__.state();
    return (
      s.status.includes('建议：') ||
      s.status.includes('提示：') ||
      (Object.prototype.hasOwnProperty.call(s, 'hintArrow') && !!s.hintArrow)
    );
  };
  const btn = await getWidget(page, SELECTORS.hintButton);
  let via = btn ? btn.name : 'backdoor.hint()';
  if (btn) {
    await clickWidget(page, btn);
  } else {
    res.notes.push(`hintButton missing (${SELECTORS.hintButton.join(' / ')}); used backdoor.hint()`);
    await page.evaluate(() => window.__JIEQI__.hint());
  }
  let shown = true;
  try {
    await page.waitForFunction(
      (prevStatus) => {
        const s = window.__JIEQI__.state();
        const ready =
          s.status.includes('建议：') ||
          s.status.includes('提示：') ||
          (Object.prototype.hasOwnProperty.call(s, 'hintArrow') && !!s.hintArrow);
        return ready && (s.status !== prevStatus || !!s.hintArrow);
      },
      before.status,
      { timeout: 8000, polling: 100 },
    );
  } catch {
    shown = false;
  }
  if (!shown) {
    // The button may have been disabled for a frame; retry once through the backdoor and say so.
    await page.evaluate(() => window.__JIEQI__.hint());
    try {
      await page.waitForFunction(hintReady, null, { timeout: 8000, polling: 100 });
    } catch {
      /* handled below */
    }
    res.notes.push(`hint via ${via} did not settle within 8s; retried via backdoor.hint()`);
    via = `${via} (retried via backdoor.hint())`;
  }
  const after = await page.evaluate(() => {
    const b = window.__JIEQI__;
    const s = b.state();
    return {
      ply: s.ply,
      status: s.status,
      selection: s.selection,
      hasHintArrow: Object.prototype.hasOwnProperty.call(s, 'hintArrow'),
      hintArrow: s.hintArrow ?? null,
    };
  });
  const hasStatus = after.status.includes('建议：') || after.status.includes('提示：');
  if (!hasStatus && after.hintArrow === null) {
    throw new Error(`hint produced neither a 建议/提示 status nor a hintArrow (status="${after.status}")`);
  }
  if (after.ply !== before.ply) throw new Error(`hint changed ply (${before.ply} -> ${after.ply})`);
  const arrow = after.hasHintArrow ? `, hintArrow=${after.hintArrow === null ? 'null' : JSON.stringify(after.hintArrow)}` : '';
  return `via ${via}; status="${after.status}"; selection=${after.selection ?? '—'}${arrow}`;
}

async function doUndo(page, res, cfg) {
  const before = await page.evaluate(() => {
    const s = window.__JIEQI__.state();
    return { ply: s.ply, status: s.status };
  });
  if (before.ply <= 0) throw new Error('nothing to undo before the undo step (ply is 0)');
  const btn = await getWidget(page, SELECTORS.undoButton);
  let via = btn ? btn.name : 'backdoor.undo()';
  if (btn) {
    await clickWidget(page, btn);
  } else {
    res.notes.push(`undoButton missing (${SELECTORS.undoButton.join(' / ')}); used backdoor.undo()`);
    await page.evaluate(() => window.__JIEQI__.undo());
  }
  let dropped = true;
  try {
    await page.waitForFunction((ply) => window.__JIEQI__.state().ply < ply, before.ply, { timeout: 6000, polling: 100 });
  } catch {
    dropped = false;
  }
  if (!dropped) {
    await page.evaluate(() => window.__JIEQI__.undo());
    await page.waitForFunction((ply) => window.__JIEQI__.state().ply < ply, before.ply, { timeout: 8000, polling: 100 });
    res.notes.push(`undo via ${via} did not lower ply within 6s; retried via backdoor.undo()`);
    via = `${via} (retried via backdoor.undo())`;
  }
  await waitForPlayerTurn(page, cfg.aiTimeoutMs, res);
  const after = await page.evaluate(() => {
    const s = window.__JIEQI__.state();
    return { ply: s.ply, turn: s.turn, player: s.player, result: s.result, status: s.status };
  });
  if (after.result) throw new Error(`undo ended the game: ${JSON.stringify(after.result)}`);
  if (!(after.ply < before.ply)) throw new Error(`undo did not lower ply (${before.ply} -> ${after.ply})`);
  return `via ${via}; ply ${before.ply} -> ${after.ply}; status="${after.status}"`;
}

async function resignAndWaitResult(page) {
  await page.evaluate(() => window.__JIEQI__.resign());
  await page.waitForFunction(
    () => {
      const b = window.__JIEQI__;
      return b.screen() === 'game' && b.state().result !== null;
    },
    null,
    { timeout: 10000, polling: 100 },
  );
  return page.evaluate(() => window.__JIEQI__.state().result);
}

async function waitForResultPanelOpen(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const again = await getWidget(page, SELECTORS.resultAgain);
    if (again) return again;
    const apiOpen = await page.evaluate(() => {
      const b = window.__JIEQI__;
      if (typeof b.resultState === 'function') {
        try {
          const r = b.resultState();
          if (r && typeof r.modalOpen === 'boolean') return r.modalOpen;
        } catch {
          /* ignore */
        }
      }
      return null;
    });
    if (apiOpen === true) {
      const any = await getWidget(page, SELECTORS.resultPanelOpen);
      if (any) return any;
    }
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(120);
  }
}

async function handleResultFlow(page, res, shot, cfg) {
  // The 1.7.1 baseline only shows an end banner: no resultState()/isReviewing() and no result* widgets.
  const modern = await page.evaluate(() => {
    const b = window.__JIEQI__;
    if (typeof b.resultState === 'function' || typeof b.isReviewing === 'function' || typeof b.dismissResult === 'function') return true;
    try {
      return b.widgets().some((w) => /^result/i.test(w.name));
    } catch {
      return false;
    }
  });
  if (!modern) {
    res.notes.push('no result panel on this build (pre-1.8 baseline: end banner only); returned with backdoor.backToMenu()');
    await sleep(300);
    await shot(page, '06-result-legacy');
    await page.evaluate(() => window.__JIEQI__.backToMenu());
    await waitForStart(page);
    return 'legacy end banner → backdoor.backToMenu() → start';
  }

  const first = await waitForResultPanelOpen(page, cfg.resultPanelTimeoutMs);
  if (!first) throw await selectorMiss(page, 'result panel after resign', SELECTORS.resultPanelOpen);
  await assertNoOverflow(page, 'result panel');
  await shot(page, '06-result-panel');

  if (cfg.quick) {
    const menu = await getWidget(page, SELECTORS.resultMenu);
    if (!menu) throw await selectorMiss(page, 'result menu button (resultMenu)', SELECTORS.resultMenu);
    await clickWidget(page, menu);
    await waitForStart(page);
    return `${first.name} panel → ${menu.name} → start (quick: replay/again skipped)`;
  }

  // 1) 复盘: resultReplay closes the panel and keeps the finished board; bottom bar shows resultButton.
  const replay = await getWidget(page, SELECTORS.resultReplay);
  if (!replay) throw await selectorMiss(page, 'result replay button (resultReplay)', SELECTORS.resultReplay);
  await clickWidget(page, replay);
  const reviewing = await page
    .waitForFunction(
      () => {
        const b = window.__JIEQI__;
        if (typeof b.isReviewing === 'function') {
          try {
            if (b.isReviewing() === true) return true;
          } catch {
            /* fall through to the widget check */
          }
        }
        return b.widgetPoint('resultButton') !== null;
      },
      null,
      { timeout: 6000, polling: 100 },
    )
    .then(() => true)
    .catch(() => false);
  if (!reviewing) {
    throw await selectorMiss(page, 'review mode after resultReplay (isReviewing()===true or resultButton)', [
      ...SELECTORS.resultBackToPanel,
      'isReviewing()',
    ]);
  }
  await page.waitForTimeout(300);
  const reviewState = await page.evaluate(() => {
    const b = window.__JIEQI__;
    const s = b.state();
    return { screen: b.screen(), ply: s.ply, finished: s.result !== null, reviewing: typeof s.reviewing === 'boolean' ? s.reviewing : null };
  });
  if (reviewState.screen !== 'game' || !reviewState.finished) {
    throw new Error(`replay mode lost the finished board: ${JSON.stringify(reviewState)}`);
  }
  await shot(page, '07-replay-board');

  // 1.9 复盘回放: real clicks through the perspective chips and the step transport. Guarded by the
  // backdoor's replay() probe so the same script still describes pre-1.9 builds it cannot drive.
  const replayProbe = await page.evaluate(() => {
    const b = window.__JIEQI__;
    if (typeof b.replay !== 'function') return null;
    try {
      return { probe: b.replay(), widgets: ['replayStart', 'replayNext', 'replayEnd', 'replayPrev', 'replayPlay', 'replayRed', 'replayBlack', 'replayFull'].filter((n) => b.widgetPoint(n) !== null) };
    } catch {
      return null;
    }
  });
  if (replayProbe && replayProbe.probe) {
    const before = replayProbe.probe;
    if (before.total === 0) {
      // A match resigned at ply 0 (e.g. after undoing the opening moves) has an empty but valid
      // timeline: 复盘回放 must still open cleanly on the opening position, with no move log.
      if (before.ply !== 0 || before.perspective !== 'full' || before.logRows !== 0) {
        throw new Error(`复盘回放 on a 0-ply match is not the empty opening in 全视角: ${JSON.stringify(before)}`);
      }
      res.notes.push(`复盘回放: 0 手认输局 → 回放停在开局 (total=0, logRows=0, widgets [${replayProbe.widgets.join(', ')}])，步进断言跳过`);
    } else {
    if (before.ply !== before.total || before.perspective !== 'full') {
      throw new Error(`复盘回放 did not open at the final ply in 全视角: ${JSON.stringify(before)}`);
    }
    const press = async (name) => {
      const w = await getWidget(page, [name]);
      if (!w) throw await selectorMiss(page, `复盘回放 control (${name})`, [name]);
      await clickWidget(page, w);
      await page.waitForTimeout(140);
    };
    const readReplay = () => page.evaluate(() => window.__JIEQI__.replay());

    await press('replayStart');
    let r = await readReplay();
    if (r.ply !== 0) throw new Error(`replayStart did not jump to the opening: ${JSON.stringify(r)}`);
    await press('replayNext');
    r = await readReplay();
    if (r.ply !== 1) throw new Error(`replayNext did not advance one ply: ${JSON.stringify(r)}`);
    await press('replayPrev');
    r = await readReplay();
    if (r.ply !== 0) throw new Error(`replayPrev did not step back one ply: ${JSON.stringify(r)}`);

    for (const [chip, perspective, flipped] of [
      ['replayBlack', 'black', true],
      ['replayRed', 'red', false],
      ['replayFull', 'full', false],
    ]) {
      await press(chip);
      r = await readReplay();
      if (r.perspective !== perspective || r.flipped !== flipped) {
        throw new Error(`${chip} did not switch to ${perspective} (flipped=${flipped}): ${JSON.stringify(r)}`);
      }
    }
    await press('replayEnd');
    r = await readReplay();
    if (r.ply !== r.total) throw new Error(`replayEnd did not return to the final ply: ${JSON.stringify(r)}`);
    await shot(page, '07c-replay-fog-or-full-final');
    res.notes.push(
      `复盘回放: 开局→0, 下一步→1, 上一步→0, 红/黑/全视角切换 (flipped), 终局→${r.total}; ` +
        `probe widgets [${replayProbe.widgets.join(', ')}]`,
    );
    }
  } else {
    res.notes.push('no 1.9 replay() probe / replay controls on this build');
  }

  // 2) 复盘 → 查看结算 (resultButton), with backdoor.openResult() as the documented fallback.
  let back = await getWidget(page, SELECTORS.resultBackToPanel);
  let backVia;
  if (back) {
    await clickWidget(page, back);
    backVia = back.name;
  } else {
    const hasOpen = await page.evaluate(() => typeof window.__JIEQI__.openResult === 'function');
    if (!hasOpen) throw await selectorMiss(page, 'review → result panel control (resultButton)', SELECTORS.resultBackToPanel);
    res.notes.push(`review "back to result" button missing (${SELECTORS.resultBackToPanel.join(' / ')}); used backdoor.openResult()`);
    await page.evaluate(() => window.__JIEQI__.openResult());
    backVia = 'backdoor.openResult()';
  }
  const reopened = await waitForResultPanelOpen(page, 6000);
  if (!reopened) throw await selectorMiss(page, 'result panel after returning from replay', SELECTORS.resultPanelOpen);
  await page.waitForTimeout(200);
  await shot(page, '07b-result-panel-reopened');

  // 3) 再来一局 (resultAgain → 定先后 → fresh board).
  const again = await getWidget(page, [...SELECTORS.resultAgain, ...SELECTORS.resultButtonFallback]);
  if (!again) throw await selectorMiss(page, 'result "again" button (resultAgain)', SELECTORS.resultAgain);
  await clickWidget(page, again);
  try {
    await page.waitForFunction(
      () => {
        const b = window.__JIEQI__;
        const scr = b.screen();
        if (scr === 'draw') return true;
        if (scr === 'game') {
          const s = b.state();
          return s.result === null && s.ply === 0 && !s.busy;
        }
        return false;
      },
      null,
      { timeout: 10000, polling: 100 },
    );
  } catch {
    throw new Error(
      `clicking "${again.name}" did not start a new game (screen=${await page.evaluate(() => window.__JIEQI__.screen())}, widgets=[${(await widgetNames(page)).join(', ')}])`,
    );
  }
  await waitForGameReady(page, 'standard', cfg, res);
  const fresh = await page.evaluate(() => {
    const s = window.__JIEQI__.state();
    return { ply: s.ply, result: s.result, mode: s.mode, player: s.player };
  });
  // A fresh game has no result. When the draw hands the player 黑, the AI has already played its
  // opening move (ply 1) by the time waitForGameReady sees the player's turn; anything above that
  // means the old game was not replaced.
  if (fresh.result || fresh.ply > 1) throw new Error(`"${again.name}" did not deal a fresh game: ${JSON.stringify(fresh)}`);
  await shot(page, '08-result-again');

  // 4) Resign the fresh game, then 返回菜单 (resultMenu).
  await resignAndWaitResult(page);
  const second = await waitForResultPanelOpen(page, cfg.resultPanelTimeoutMs);
  if (!second) throw await selectorMiss(page, 'result panel after second resign', SELECTORS.resultPanelOpen);
  const menu = await getWidget(page, SELECTORS.resultMenu);
  if (!menu) throw await selectorMiss(page, 'result menu button (resultMenu)', SELECTORS.resultMenu);
  await clickWidget(page, menu);
  await waitForStart(page);
  return `${replay.name} → ${backVia} → ${again.name} (fresh standard game, ply ${fresh.ply}${fresh.player === 'black' ? ' after AI opening' : ''}) → resign → ${menu.name} → start`;
}

async function returnToMenu(page, res) {
  const menu = await getWidget(page, SELECTORS.menuButton);
  if (menu) {
    await clickWidget(page, menu);
    const confirm = await waitForWidget(page, SELECTORS.confirmOk, 1800);
    if (confirm) {
      await clickWidget(page, confirm);
    } else {
      await page.waitForTimeout(500);
    }
    try {
      await waitForStart(page, 5000);
      return `${menu.name}${confirm ? ` → ${confirm.name}` : ' (no confirm dialog)'} → start`;
    } catch {
      res.notes.push(`menu flow via ${menu.name}${confirm ? ` → ${confirm.name}` : ''} did not reach the start screen; fell back to backdoor.backToMenu()`);
    }
  } else {
    res.notes.push(`menuButton missing (${SELECTORS.menuButton.join(' / ')}); used backdoor.backToMenu()`);
  }
  const scr = await page.evaluate(() => window.__JIEQI__.screen());
  if (scr !== 'start') await page.evaluate(() => window.__JIEQI__.backToMenu());
  await waitForStart(page);
  return 'backdoor.backToMenu() → start';
}

// ---------------------------------------------------------------------------------------------
// One viewport = one fresh browser context (fresh localStorage, so the first-run tutorial is exercised)
// ---------------------------------------------------------------------------------------------
async function runViewport(browser, vp, cfg) {
  const res = {
    id: vp.id,
    label: vp.label,
    width: vp.width,
    height: vp.height,
    steps: [],
    notes: [],
    screenshots: [],
    consoleErrors: [],
    pageErrors: [],
    backdoorErrors: [],
    reloadsAfterLoad: 0,
    status: 'RUNNING',
    failure: null,
    startedAt: Date.now(),
    durationMs: 0,
    readyMs: null,
    currentStep: 'launch',
  };
  const dir = path.join(cfg.outDir, vp.id);
  mkdirSync(dir, { recursive: true });
  res.outDir = dir;
  const shot = async (page, name) => {
    const file = path.join(dir, `${name}.png`);
    try {
      await page.screenshot({ path: file, fullPage: false });
      res.screenshots.push(file);
    } catch (err) {
      res.notes.push(`screenshot ${name} failed: ${err.message}`);
    }
    return file;
  };

  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    deviceScaleFactor: 1,
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  let sawFirstNavigation = false;
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    if (!sawFirstNavigation) {
      sawFirstNavigation = true;
      return;
    }
    res.reloadsAfterLoad += 1;
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') res.consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => res.pageErrors.push(err?.stack || err?.message || String(err)));

  try {
    await step(res, 'load start screen', async () => {
      const t0 = Date.now();
      await page.goto(cfg.url, { waitUntil: 'domcontentloaded', timeout: 90000 });
      await page.waitForFunction(() => !!window.__JIEQI__ && window.__JIEQI__.screen() === 'start', null, {
        timeout: cfg.readyTimeoutMs,
        polling: 100,
      });
      res.readyMs = Date.now() - t0;
      const first = await waitForWidget(
        page,
        [...SELECTORS.startButton, ...SELECTORS.modeCard.standard, ...SELECTORS.modeCard.mixed, ...SELECTORS.modeCard.fog],
        8000,
      );
      if (!first) {
        throw await selectorMiss(page, 'start screen controls', [...SELECTORS.startButton, ...SELECTORS.modeCard.standard]);
      }
      await assertNoOverflow(page, 'start screen');
      const mode = await page.evaluate(() => window.__JIEQI__.state().mode);
      return `ready in ${res.readyMs} ms; default mode "${mode}"; first control "${first.name}"`;
    });

    let tutorialStartedGame = false;
    await step(res, 'tutorial (first launch, if present)', async () => {
      const tut = await handleTutorial(page, res, shot);
      tutorialStartedGame = tut.started;
      return tut.detail;
    });
    await shot(page, '01-start');

    // ---- 标准局: 进入 → 真实点击落子 → 提示 → 悔棋 → 终局 → 结算面板 ----
    if (!tutorialStartedGame) {
      await step(res, 'enter standard via UI', async () => enterMode(page, res, shot, 'standard'));
    } else {
      res.notes.push('tutorialStart started the first match directly; the standard entry click step was skipped');
    }
    await step(res, 'standard board ready', async () => {
      await waitForGameReady(page, 'standard', cfg, res);
      return describeBoard(page);
    });
    await assertNoOverflow(page, 'standard board');
    await shot(page, '03-standard-board');
    await step(res, 'standard: real-click move + AI reply', async () => {
      const m = await playMove(page, res, cfg, { label: 'standard' });
      return `${m.move} via ${m.real ? 'real mouse click' : 'backdoor fallback'}; ply ${m.beforePly} -> ${m.afterPly}`;
    });
    await step(res, 'standard: hint', async () => {
      const detail = await doHint(page, res);
      await shot(page, '04-hint');
      return detail;
    });
    await step(res, 'standard: undo', async () => {
      const detail = await doUndo(page, res, cfg);
      await shot(page, '05-after-undo');
      return detail;
    });
    await step(res, 'standard: resign to terminal', async () => {
      const r = await resignAndWaitResult(page);
      return `result: ${r.text} (winner=${r.winner ?? 'draw'}, kind=${r.kind})`;
    });
    await step(res, 'result panel: replay / again / menu', async () => handleResultFlow(page, res, shot, cfg));
    await shot(page, '09-back-at-start');

    // ---- 混斗: one real move, then back to the menu through the HUD ----
    await step(res, 'enter mixed via UI', async () => enterMode(page, res, shot, 'mixed'));
    await step(res, 'mixed board ready', async () => {
      await waitForGameReady(page, 'mixed', cfg, res);
      return describeBoard(page);
    });
    await assertNoOverflow(page, 'mixed board');
    await shot(page, '10-mixed-board');
    await step(res, 'mixed: real-click move + AI reply', async () => {
      const m = await playMove(page, res, cfg, { label: 'mixed' });
      return `${m.move} via ${m.real ? 'real mouse click' : 'backdoor fallback'}; ply ${m.beforePly} -> ${m.afterPly}`;
    });
    await shot(page, '11-mixed-after-move');
    await step(res, 'mixed: return to menu', async () => `via ${await returnToMenu(page, res)}`);

    // ---- 迷雾: verify fog is active and play one move ----
    await step(res, 'enter fog via UI', async () => enterMode(page, res, shot, 'fog'));
    await step(res, 'fog board ready (fog active)', async () => {
      await waitForGameReady(page, 'fog', cfg, res);
      const fog = await page.evaluate(() => window.__JIEQI__.fog());
      if (!fog.mode) throw new Error('fog board reports fog().mode === false');
      if (!(fog.tiles > 0)) throw new Error(`fog board reports ${fog.tiles} fogged tiles (expected > 0)`);
      return `${await describeBoard(page)}; fog tiles=${fog.tiles}, visible=${fog.visible.length}`;
    });
    await assertNoOverflow(page, 'fog board');
    await shot(page, '12-fog-board');
    await step(res, 'fog: real-click move + AI reply', async () => {
      const m = await playMove(page, res, cfg, { label: 'fog', visibleOnly: true });
      return `${m.move} via ${m.real ? 'real mouse click' : 'backdoor fallback'}; ply ${m.beforePly} -> ${m.afterPly}`;
    });
    await shot(page, '13-fog-after-move');
    await step(res, 'fog: return to menu', async () => `via ${await returnToMenu(page, res)}`);

    await step(res, 'runtime errors after full flow', async () => {
      res.backdoorErrors = await page.evaluate(() => {
        try {
          return window.__JIEQI__.errors();
        } catch (err) {
          return [`__JIEQI__.errors() threw: ${err?.message || err}`];
        }
      });
      const all = [
        ...res.backdoorErrors.map((e) => `backdoor: ${e}`),
        ...res.pageErrors.map((e) => `pageerror: ${e}`),
        ...res.consoleErrors.map((e) => `console: ${e}`),
      ];
      if (all.length) throw new Error(`${all.length} runtime error(s) captured:\n      ${all.join('\n      ')}`);
      if (res.reloadsAfterLoad > 0) {
        throw new Error(`the page reloaded ${res.reloadsAfterLoad} time(s) after load — a concurrent source edit triggered Vite HMR; re-run once edits settle`);
      }
      return 'backdoor errors 0, console errors 0, page errors 0';
    });
  } catch (err) {
    res.failure = { step: res.currentStep, message: err?.message || String(err) };
    try {
      await shot(page, `FAIL-${slug(res.currentStep)}`);
    } catch {
      /* ignore */
    }
    try {
      res.backdoorErrors = await page.evaluate(() => (window.__JIEQI__?.errors?.() ?? []));
    } catch {
      /* page may be gone */
    }
  } finally {
    try {
      await context.close();
    } catch {
      /* ignore */
    }
  }

  res.durationMs = Date.now() - res.startedAt;
  const errorCount = res.backdoorErrors.length + res.pageErrors.length + res.consoleErrors.length;
  if (!res.failure && errorCount > 0) {
    res.failure = { step: 'runtime errors', message: `${errorCount} runtime error(s) captured outside the final check` };
  }
  res.status = res.failure ? 'FAIL' : 'PASS';
  return res;
}

function printViewport(res) {
  console.log(`\n▶ ${res.label}`);
  for (const s of res.steps) {
    const detail = s.detail ? ` — ${s.detail.split('\n').join('\n        ')}` : '';
    console.log(`  ${s.ok ? '✓' : '✗'} ${s.name} (${(s.ms / 1000).toFixed(1)}s)${detail}`);
  }
  for (const note of res.notes) console.log(`  ! note: ${note}`);
  if (res.failure) {
    const failedPrinted = res.steps.some((s) => !s.ok && s.name === res.failure.step);
    if (!failedPrinted) {
      console.log(`  ✗ FAILURE at "${res.failure.step}":`);
      for (const line of String(res.failure.message).split('\n')) console.log(`      ${line}`);
    }
  }
  console.log(
    `  errors: backdoor=${res.backdoorErrors.length} console=${res.consoleErrors.length} page=${res.pageErrors.length}` +
      (res.readyMs != null ? ` | page ready ${res.readyMs} ms` : ''),
  );
  for (const e of res.consoleErrors) console.log(`    console: ${e}`);
  for (const e of res.pageErrors) console.log(`    pageerror: ${String(e).split('\n')[0]}`);
  for (const e of res.backdoorErrors) console.log(`    backdoor: ${e}`);
  if (res.reloadsAfterLoad > 0) console.log(`  ! page reloaded ${res.reloadsAfterLoad} time(s) mid-run (concurrent edit / HMR?)`);
  console.log(
    `  ${res.status === 'PASS' ? 'PASS' : 'FAIL'} ${res.label} in ${(res.durationMs / 1000).toFixed(1)}s ` +
      `(${res.screenshots.length} screenshot${res.screenshots.length === 1 ? '' : 's'} → ${res.outDir})`,
  );
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------
async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`error: ${err.message}`);
    return 2;
  }
  if (opts.help) {
    printHelp();
    return 0;
  }

  const chrome = findChrome();
  const outDir = path.resolve(opts.out);
  mkdirSync(outDir, { recursive: true });
  const viewports = opts.quick ? VIEWPORTS.slice(0, 1) : VIEWPORTS;
  const cfg = {
    url: '',
    outDir,
    quick: opts.quick,
    readyTimeoutMs: opts.quick ? 90000 : 120000,
    aiTimeoutMs: opts.quick ? 60000 : 120000,
    resultPanelTimeoutMs: opts.quick ? 6000 : 12000,
  };

  console.log(`JieQi UI smoke — ${opts.quick ? 'quick (desktop viewport only)' : `full (${viewports.length} viewports)`}`);
  console.log(`Chrome: ${chrome.path} (${chrome.source})`);
  let server = null;
  if (opts.url) {
    cfg.url = `${opts.url.replace(/\/+$/, '')}/`;
    console.log(`Server: ${cfg.url} (existing UI_URL — will not be stopped)`);
  } else {
    server = await startViteServer(opts.verbose);
    activeServer = server;
    cfg.url = server.url;
    console.log(`Server: ${cfg.url} (spawned Vite dev server on a free port — will be stopped on exit)`);
  }
  console.log(`Output: ${outDir}`);

  const launchArgs = [
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
  ];
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (process.env.JIEQI_CHROME_NO_SANDBOX === '1' || uid === 0) launchArgs.push('--no-sandbox');
  const headless = process.env.JIEQI_UI_HEADED !== '1';

  const browser = await chromium.launch({ executablePath: chrome.path, headless, args: launchArgs });
  activeBrowser = browser;
  console.log(`Browser: Chrome ${browser.version()} (${headless ? 'headless' : 'headed'})`);

  const results = [];
  try {
    for (const vp of viewports) {
      const res = await runViewport(browser, vp, cfg);
      printViewport(res);
      results.push(res);
    }
  } finally {
    try {
      await browser.close();
    } catch {
      /* ignore */
    }
    activeBrowser = null;
    if (server) {
      const stopping = server;
      activeServer = null;
      await stopping.stop();
    }
  }

  const failed = results.filter((r) => r.status !== 'PASS');
  console.log('\n━━ Summary ━━');
  for (const r of results) {
    console.log(
      `  ${r.status.padEnd(4)}  ${r.label.padEnd(20)} ${(r.durationMs / 1000).toFixed(1).padStart(6)}s  ` +
        `(ready ${r.readyMs ?? '-'} ms, errors ${r.backdoorErrors.length + r.consoleErrors.length + r.pageErrors.length}, notes ${r.notes.length})`,
    );
  }
  const totalNotes = results.reduce((n, r) => n + r.notes.length, 0);
  console.log(`  ${results.length - failed.length}/${results.length} viewport(s) PASS${totalNotes ? ` — ${totalNotes} note(s)/fallback(s) above` : ''}`);
  console.log(`  screenshots: ${outDir}/<viewport>/*.png`);
  if (failed.length) {
    console.log(`  FAIL — ${failed.length}/${results.length} viewport(s) failed: ${failed.map((r) => r.label).join(', ')}`);
    return 1;
  }
  return 0;
}

let exitCode = 1;
try {
  exitCode = await main();
} catch (err) {
  console.error(`\nUI smoke could not run: ${err?.message || err}`);
  if (process.env.UI_VERBOSE === '1' && err?.stack) console.error(err.stack);
  exitCode = 1;
} finally {
  await cleanup();
}
process.exitCode = exitCode;
