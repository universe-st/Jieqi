#!/usr/bin/env node
/**
 * JieQi 1.10 online smoke test — two browser pages, one host and one guest, over the dev LAN link
 * (BroadcastChannel, only compiled in dev builds). It drives the real lobby and board controls with
 * real mouse clicks through the acceptance backdoor's page coordinates.
 *
 * Flow: 开始页 → 联机大厅（局域网）→ 房主选混斗创建房间 → 客机自动发现并加入 → 房主接受
 *       → 双端开局 → 双方各走几步 → 客机认输 → 双端结算（客机终局校验通过）
 *       → 房主发起再来一局 → 客机接受 → 交换执色、新局走一步 → 客机中途退出（按认输）
 *       → 房主收到终局结果，且整局（含联机对局）未写入本地人机战绩
 *
 * Usage:
 *   UI_URL=http://127.0.0.1:5199 node scripts/ui-online-smoke.mjs
 *   pnpm test:ui:online            # starts its own Vite dev server on 5198
 *   JIEQI_UI_OUT=/tmp/my-shots     # screenshots (default /tmp/jieqi-online-smoke)
 *   JIEQI_UI_HEADED=1              # watch it in a visible Chrome window
 */

import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.env.JIEQI_UI_OUT || '/tmp/jieqi-online-smoke';
const VIEWPORT = { width: 390, height: 844 };
const STARTED_SERVER = !process.env.UI_URL;
const PORT = Number(process.env.UI_PORT || 5198);
const UI_URL = process.env.UI_URL || `http://127.0.0.1:${PORT}`;

function isExecutable(file) {
  try {
    return statSync(file).isFile() && (accessSync(file, fsConstants.X_OK), true);
  } catch {
    return false;
  }
}

function findChrome() {
  const candidates = [process.env.CHROME_PATH];
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    );
  } else if (process.platform === 'linux') {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/opt/google/chrome/chrome',
      '/usr/bin/microsoft-edge',
    );
  } else if (process.platform === 'win32') {
    candidates.push(
      path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  }
  for (const candidate of candidates.filter(Boolean)) {
    if (isExecutable(candidate)) return candidate;
  }
  throw new Error('No system Chrome/Chromium found — set CHROME_PATH.');
}

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'pnpm',
      ['dev', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'],
      { cwd: ROOT, stdio: 'ignore', detached: false },
    );
    activeServer = child;
    child.on('exit', (code) => {
      if (!resolved) reject(new Error(`vite exited early with code ${code}`));
    });
    let resolved = false;
    const deadline = Date.now() + 30000;
    const poll = async () => {
      if (resolved) return;
      try {
        const res = await fetch(UI_URL);
        if (res.ok) {
          resolved = true;
          resolve();
          return;
        }
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) {
        reject(new Error(`dev server did not answer on ${UI_URL}`));
        return;
      }
      setTimeout(poll, 250);
    };
    void poll();
  });
}

let activeServer = null;
let browser = null;
const cleanup = () => {
  try {
    browser?.close();
  } catch {
    // ignore
  }
  if (activeServer && !activeServer.killed) {
    try {
      activeServer.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
};
process.on('exit', cleanup);
process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` — ${detail}` : ''}`);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function watchPage(page, tag, problems) {
  page.on('pageerror', (error) => problems.push(`[${tag}] pageerror: ${error.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') problems.push(`[${tag}] console.error: ${msg.text()}`);
  });
}

async function shot(page, name) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
}

async function waitScreen(page, name, timeout = 30000) {
  const ok = await page.evaluate((n) => window.__JIEQI__.waitForScreen(n, 30000), name);
  if (!ok) throw new Error(`screen "${name}" did not come up within ${timeout}ms`);
}

const stateOf = (page) => page.evaluate(() => window.__JIEQI__.state());
const lobbyOf = (page) => page.evaluate(() => window.__JIEQI__.lobby());
const statsCount = (page) => page.evaluate(() => window.__JIEQI__.stats().total);

async function waitFn(page, label, fn, arg = null, timeout = 20000) {
  try {
    await page.waitForFunction(fn, arg, { timeout, polling: 100 });
  } catch {
    const info = await page
      .evaluate(() => ({
        screen: window.__JIEQI__?.screen?.(),
        state: window.__JIEQI__?.state?.(),
        lobby: window.__JIEQI__?.lobby?.(),
        widgets: window.__JIEQI__
          ?.widgets?.()
          .filter((w) => !w.name.startsWith('board') && !w.name.startsWith('square'))
          .map((w) => w.name)
          .slice(0, 60),
      }))
      .catch(() => null);
    throw new Error(`timeout waiting for ${label}; page=${JSON.stringify(info)?.slice(0, 1600)}`);
  }
}

async function clickNamed(page, name, label = '') {
  const point = await page.evaluate((n) => window.__JIEQI__.widgetPoint(n), name);
  if (!point) {
    const widgets = await page.evaluate(() => window.__JIEQI__.widgets().map((w) => w.name));
    throw new Error(`widget "${name}" is not on screen${label ? ` (${label})` : ''}; present: ${widgets.join(', ')}`);
  }
  const vp = page.viewportSize();
  if (point.x < 0 || point.y < 0 || point.x > vp.width || point.y > vp.height) {
    throw new Error(`widget "${name}" centre (${Math.round(point.x)}, ${Math.round(point.y)}) is outside ${vp.width}×${vp.height}`);
  }
  await page.mouse.move(point.x, point.y);
  await page.mouse.click(point.x, point.y);
  await sleep(120);
}

async function moveOnce(actor, from, to) {
  return actor.evaluate(([f, t]) => window.__JIEQI__.move(f, t), [from, to]);
}

/** Both pages play `count` legal plies, whoever is to move. Returns the number actually played. */
async function playMoves(host, guest, count, label) {
  let played = 0;
  let attempts = 0;
  while (played < count && attempts < count * 5) {
    attempts += 1;
    let hs = await stateOf(host);
    let gs = await stateOf(guest);
    if (hs.result) break;
    await waitFn(host, 'engines in step', (ply) => {
      const a = window.__JIEQI__.state();
      return a.ply >= ply && !a.busy;
    }, Math.min(hs.ply, gs.ply));
    hs = await stateOf(host);
    gs = await stateOf(guest);
    if (hs.ply !== gs.ply) continue;
    const actor = hs.turn === hs.online.myColor ? host : guest;
    const actorState = actor === host ? hs : gs;
    if (actorState.online.awaitingHost || actorState.busy) {
      await sleep(150);
      continue;
    }
    const legal = actorState.legal;
    if (!legal || legal.length === 0) break;
    const pick = legal[(played * 7 + attempts * 5) % legal.length];
    const [from, to] = pick.split('>');
    const before = actorState.ply;
    await moveOnce(actor, from, to);
    const applied = await Promise.race([
      (async () => {
        for (let i = 0; i < 80; i++) {
          const a = await stateOf(host);
          const b = await stateOf(guest);
          if (a.ply > before && b.ply > before && !a.busy && !b.busy) return true;
          if (a.result && b.result) return true;
          await sleep(100);
        }
        return false;
      })(),
      sleep(12000).then(() => false),
    ]);
    if (applied) played += 1;
  }
  const hs = await stateOf(host);
  const gs = await stateOf(guest);
  check(`${label}: both pages agree after play`, hs.ply === gs.ply && hs.turn === gs.turn, `ply=${hs.ply}/${gs.ply}`);
  return played;
}

async function waitResultDialog(page, label) {
  await waitFn(
    page,
    `${label}: settlement dialog`,
    () => {
      const s = window.__JIEQI__.state();
      return s.result !== null && !s.busy && window.__JIEQI__.widgetPoint('resultAgain') !== null;
    },
    null,
    25000,
  );
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  if (STARTED_SERVER) await startServer();
  const chromePath = findChrome();
  const args = [
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--autoplay-policy=no-user-gesture-required',
  ];
  if (process.env.JIEQI_CHROME_NO_SANDBOX === '1' || typeof process.getuid === 'function' && process.getuid() === 0) {
    args.push('--no-sandbox');
  }
  browser = await chromium.launch({
    executablePath: chromePath,
    headless: process.env.JIEQI_UI_HEADED !== '1',
    args,
  });
  const context = await browser.newContext({ viewport: VIEWPORT });
  await context.addInitScript(() => {
    try {
      localStorage.setItem('jieqi.tutorial.v1', JSON.stringify({ seen: true }));
    } catch {
      // ignore
    }
  });
  const problems = [];
  const host = await context.newPage();
  const guest = await context.newPage();
  watchPage(host, 'host', problems);
  watchPage(guest, 'guest', problems);

  console.log(`JieQi online smoke — ${UI_URL}, viewport ${VIEWPORT.width}×${VIEWPORT.height}`);
  await Promise.all([host.goto(UI_URL, { waitUntil: 'domcontentloaded' }), guest.goto(UI_URL, { waitUntil: 'domcontentloaded' })]);
  await Promise.all([
    waitFn(host, 'host backdoor', () => !!window.__JIEQI__ && window.__JIEQI__.screen() === 'start', null, 45000),
    waitFn(guest, 'guest backdoor', () => !!window.__JIEQI__ && window.__JIEQI__.screen() === 'start', null, 45000),
  ]);
  await sleep(900);
  await shot(host, '00-start-host');
  const statsBefore = { host: await statsCount(host), guest: await statsCount(guest) };

  // ---- lobby: both enter via the real button ---------------------------------------------------
  await clickNamed(host, 'onlineButton', 'start screen');
  await clickNamed(guest, 'onlineButton', 'start screen');
  await waitScreen(host, 'lobby');
  await waitScreen(guest, 'lobby');
  await waitFn(guest, 'lan transport detected', () => window.__JIEQI__.lobby()?.lanSupported === true, null, 8000);
  await waitFn(host, 'lan transport detected', () => window.__JIEQI__.lobby()?.lanSupported === true, null, 8000);
  await sleep(300);
  await shot(host, '01-lobby-choose');
  check('lobby choose step on host', (await lobbyOf(host)).step === 'choose');
  check('lobby has no error at rest', (await lobbyOf(host)).error === '' && (await lobbyOf(guest)).error === '');

  // ---- host creates a 混斗 room ---------------------------------------------------------------
  await clickNamed(host, 'lobbyLan');
  await clickNamed(host, 'lobbyHost');
  await waitFn(host, 'host config step', () => window.__JIEQI__.lobby()?.step === 'hostConfig');
  await clickNamed(host, 'lobbyMode_mixed');
  await sleep(200);
  await shot(host, '02-host-config');
  check('host config picked 混斗', (await lobbyOf(host)).mode === 'mixed');
  const hostMode = (await lobbyOf(host)).mode;
  await clickNamed(host, 'lobbyCreate');
  await waitFn(host, 'host waiting', () => {
    const l = window.__JIEQI__.lobby();
    return l && l.step === 'hostWait' && l.endpoints.length > 0;
  }, null, 10000);
  const endpoints = (await lobbyOf(host)).endpoints;
  console.log(`  host endpoints: ${endpoints.join(', ')}`);
  await shot(host, '03-host-wait');

  // ---- guest joins via discovery --------------------------------------------------------------
  await clickNamed(guest, 'lobbyLan');
  await clickNamed(guest, 'lobbyJoin');
  await waitFn(guest, 'guest join step', () => window.__JIEQI__.lobby()?.step === 'joinLan');
  await waitFn(guest, 'guest discovered the room', () => (window.__JIEQI__.lobby()?.rooms ?? 0) > 0, null, 12000);
  await sleep(300);
  await shot(guest, '04-guest-rooms');
  await clickNamed(guest, 'lobbyRoom0');
  await waitFn(host, 'host saw join request', () => window.__JIEQI__.lobby()?.joinRequest === true, null, 8000);
  await sleep(250);
  await shot(host, '05-host-join-request');
  await clickNamed(host, 'lobbyHostAccept');

  // ---- both enter the game --------------------------------------------------------------------
  for (const [page, who] of [[host, 'host'], [guest, 'guest']]) {
    await waitFn(page, `${who} entered game`, () => {
      const s = window.__JIEQI__.state();
      return s.screen === 'game' && s.online !== null && !s.busy && s.legal.length > 0;
    }, null, 25000);
  }
  const hs0 = await stateOf(host);
  const gs0 = await stateOf(guest);
  check('host is 房主 in a LAN match', hs0.online.role === 'host' && hs0.online.link === 'lan');
  check('guest is 客机 in a LAN match', gs0.online.role === 'guest' && gs0.online.link === 'lan');
  check('colours are opposite and agreed', hs0.online.myColor !== gs0.online.myColor && hs0.player === hs0.online.myColor && gs0.player === gs0.online.myColor);
  check('both deal the host-chosen mode', hs0.mode === hostMode && gs0.mode === hostMode && hs0.online.mode === hostMode);
  check('same starting turn (red opens)', hs0.turn === gs0.turn && hs0.turn === 'red');
  check('guest shadow agrees on legal move count', hs0.legal.length === gs0.legal.length, `${hs0.legal.length}/${gs0.legal.length}`);
  await sleep(700);
  await shot(host, '06-game-host');
  await shot(guest, '07-game-guest');

  // ---- a few moves from both sides ------------------------------------------------------------
  const played1 = await playMoves(host, guest, 6, 'first game');
  check('played at least four plies over the wire', played1 >= 4, `played=${played1}`);
  const hsMid = await stateOf(host);
  const gsMid = await stateOf(guest);
  check('mid-game plies match', hsMid.ply === gsMid.ply && hsMid.ply >= 4, `ply=${hsMid.ply}`);
  check('mid-game turn matches on both', hsMid.turn === gsMid.turn);
  await shot(host, '08-midgame-host');
  await shot(guest, '09-midgame-guest');
  const hostColor0 = hsMid.online.myColor;
  const guestColor0 = gsMid.online.myColor;

  // ---- guest resigns → both settle; guest verification passes ---------------------------------
  await guest.evaluate(() => window.__JIEQI__.resign());
  await Promise.all([waitResultDialog(host, 'host'), waitResultDialog(guest, 'guest')]);
  const hsOver = await stateOf(host);
  const gsOver = await stateOf(guest);
  check('host won the resignation', hsOver.result.winner === hostColor0, JSON.stringify(hsOver.result));
  check('guest agrees on the result', gsOver.result.winner === hsOver.result.winner && gsOver.result.kind === hsOver.result.kind);
  check('guest verification passed', gsOver.online.verification === 'ok');
  check('host marks itself authoritative', hsOver.online.verification === 'host');
  await sleep(400);
  await shot(host, '10-result-host');
  await shot(guest, '11-result-guest');

  // ---- host asks for a rematch, guest accepts → colours swap -----------------------------------
  await clickNamed(host, 'resultAgain');
  await waitFn(guest, 'guest got the rematch invitation', () => window.__JIEQI__.widgetPoint('confirmOk') !== null, null, 8000);
  await sleep(250);
  await shot(guest, '12-rematch-invite');
  await clickNamed(guest, 'confirmOk');
  for (const [page, who, expectColor] of [[host, 'host', guestColor0], [guest, 'guest', hostColor0]]) {
    await waitFn(page, `${who} started the rematch`, (expected) => {
      const s = window.__JIEQI__.state();
      return s.screen === 'game' && s.online !== null && s.result === null && s.ply === 0 && !s.busy && s.online.myColor === expected && s.legal.length > 0;
    }, expectColor, 25000);
  }
  const hs1 = await stateOf(host);
  const gs1 = await stateOf(guest);
  check('rematch swapped colours', hs1.online.myColor === guestColor0 && gs1.online.myColor === hostColor0);
  check('rematch reset verification on guest', gs1.online.verification === 'pending');
  check('rematch kept the mode', hs1.mode === hostMode && gs1.mode === hostMode);
  await sleep(500);
  await shot(guest, '13-rematch-guest');
  const played2 = await playMoves(host, guest, 2, 'rematch');
  check('rematch accepts moves from the new colours', played2 >= 1, `played=${played2}`);

  // ---- guest leaves through the menu → host gets the win; no local stats written ----------------
  await clickNamed(guest, 'menuButton');
  await waitFn(guest, 'leave confirm visible', () => window.__JIEQI__.widgetPoint('confirmOk') !== null, null, 5000);
  await clickNamed(guest, 'confirmOk');
  await waitScreen(guest, 'start', 15000);
  await waitResultDialog(host, 'host after guest left');
  const hsFinal = await stateOf(host);
  check('host won when the guest left', hsFinal.result.winner === hs1.online.myColor, JSON.stringify(hsFinal.result));
  check('host saw the peer leave', hsFinal.online.peerPresent === false);
  await sleep(400);
  await shot(host, '14-final-host');
  const statsAfter = { host: await statsCount(host), guest: await statsCount(guest) };
  check('online games never touch the local PvE record', statsAfter.host === statsBefore.host && statsAfter.guest === statsBefore.guest, `${JSON.stringify(statsBefore)} → ${JSON.stringify(statsAfter)}`);

  check('no page or console errors', problems.length === 0, problems.join(' | ').slice(0, 800));
  console.log(`\nPASS — ${results.length} checks, screenshots in ${OUT}`);
}

main()
  .catch(async (error) => {
    console.error(`\nFAIL — ${error.message}`);
    try {
      const pages = browser?.contexts()?.[0]?.pages?.() ?? [];
      for (let i = 0; i < pages.length; i++) {
        await pages[i].screenshot({ path: path.join(OUT, `failure-${i}.png`) }).catch(() => {});
      }
    } catch {
      // ignore
    }
    process.exitCode = 1;
  })
  .finally(() => {
    cleanup();
  });
