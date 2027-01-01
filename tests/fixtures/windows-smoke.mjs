import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { availableParallelism, cpus, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { verifyDesktopEdge } from './windows-edge-smoke.mjs';
import { verifyRealEdge } from './windows-real-edge.mjs';
import { verifyDesktopIdle } from './windows-idle-runtime.mjs';
import { verifyWalkingDelivery } from './windows-walk-delivery.mjs';

const fixtures = dirname(fileURLToPath(import.meta.url));
const root = resolve(fixtures, '..', '..');
const [exe, option, python = join(root, '.venv', 'Scripts', 'python.exe')] = process.argv.slice(2);
const sourceMode = exe && resolve(exe).toLowerCase() === join(root, 'start-debug.cmd').toLowerCase();
const bmChat = option === '--bm-chat';
const avatarChat = option === '--avatar-chat' || bmChat;
const desktopEdge = option === '--desktop-edge';
const realEdge = option === '--desktop-real-edge';
const desktopIdle = option === '--desktop-idle';
const desktopPaint = option === '--desktop-paint';
const demoDirectory = option === '--chat' && process.env.COMPANION_TEST_DEMO_DIR;
const lifeDemoDirectory = option === '--desktop-life' && process.env.COMPANION_TEST_DEMO_DIR;
const stressDesktopLife = option === '--desktop-life' && process.env.COMPANION_TEST_DESKTOP_STRESS === '1';
const autoGame = option === '--auto-game';
const gameFixture = autoGame && (process.env.COMPANION_TEST_GAME_FIXTURE ?? join(fixtures, 'game_auto_scene.html'));
const gameDemoDirectory = gameFixture && process.env.COMPANION_TEST_DEMO_DIR;
const stressGame = gameFixture && process.env.COMPANION_TEST_GAME_STRESS === '1';
const checkAtelier = process.env.COMPANION_TEST_ATELIER === '1';
const captureKind = option === '--capture-window' ? 'window' : option === '--capture-display' ? 'display' : undefined;
if (process.platform !== 'win32' || !exe || (option && !avatarChat && !captureKind && !realEdge && !['--chat', '--auto-game', '--performance', '--focus', '--system-close', '--walk', '--walk-delivery', '--utterance', '--desktop-life', '--desktop-focus', '--desktop-edge', '--desktop-idle', '--desktop-paint'].includes(option))) {
  throw new Error('Usage on Windows: node tests/fixtures/windows-smoke.mjs start-debug.cmd|path/to/companion-lab.exe [--avatar-chat | --bm-chat | --chat | --auto-game | --desktop-life | --desktop-focus | --desktop-edge | --desktop-real-edge | --desktop-idle | --desktop-paint | --performance | --focus | --walk | --walk-delivery | --utterance | --system-close | --capture-window | --capture-display] [python.exe]');
}

class LauncherExited extends Error {}

async function until(label, sample, limit = 20_000) {
  const end = Date.now() + limit;
  let latest;
  while (Date.now() < end) {
    try {
      const result = await sample();
      if (result) return result;
    } catch (error) {
      if (error instanceof LauncherExited) throw error;
      latest = String(error);
    }
    await sleep(175);
  }
  throw new Error(`${label} timed out${latest ? ` (${latest})` : ''}`);
}

async function localPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  await once(server, 'close');
  return port;
}

async function connect(target, port) {
  const address = new URL(target.webSocketDebuggerUrl);
  assert.equal(address.hostname, '127.0.0.1');
  assert.equal(address.protocol, 'ws:');
  assert.equal(Number(address.port), port);
  const socket = new WebSocket(address);
  let id = 0;
  const callbacks = new Map();
  const notices = new Set();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method) for (const listener of notices) listener(message);
    const callback = callbacks.get(message.id);
    if (callback) {
      callbacks.delete(message.id);
      if (message.error) callback.reject(new Error(message.error.message));
      else callback.resolve(message.result);
    }
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error('CDP connection timed out')); }, 4_000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP websocket failed')); }, { once: true });
  });

  async function send(method, params = {}, timeout = 4_000) {
    const next = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        callbacks.delete(next);
        reject(new Error(`${method} timed out`));
      }, timeout);
      callbacks.set(next, { resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); } });
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  }

  async function js(expression, timeout) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeout);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }

  return {
    send, js,
    subscribe: (listener) => { notices.add(listener); },
    close: () => socket.close(),
  };
}

const has = (selector) => `Boolean(document.querySelector(${JSON.stringify(selector)}))`;
const rendered = (selector) => `document.querySelector(${JSON.stringify(selector)})?.textContent?.trim()`;
const read = (page, selector) => page.js(rendered(selector));
const waitFor = (page, label, predicate) => until(label, () => page.js(predicate));
const yoruichiPortrait = '.avatar__portrait:is([alt="Йоруичи"], [aria-label="Йоруичи"])';

async function checkAtelierFrame(page, label, size, mode = 'canvas', filename) {
  await waitFor(page, label, `(() => {
    const image = document.querySelector(${JSON.stringify(yoruichiPortrait)});
    const [width, height] = ${JSON.stringify(size)};
    if (${JSON.stringify(mode)} === 'canvas') {
      if (!(image instanceof HTMLCanvasElement) || image.width !== width || image.height !== height) return false;
      const pixels = image.getContext('2d').getImageData(0, 0, width, height).data;
      for (let i = 3; i < pixels.length; i += 388) if (pixels[i] > 128) return true;
      return false;
    }
    if (!image?.complete || image.naturalWidth !== width || image.naturalHeight !== height) return false;
    const url = new URL(image.currentSrc);
    return url.origin === location.origin && new RegExp(${JSON.stringify(filename?.source ?? "")}).test(url.pathname);
  })()`);
}

async function chooseFraming(page, framing) {
  await waitFor(page, `select framing ${framing}`, `(() => {
    const select = document.querySelector('.framing-field select');
    if (!select || select.disabled) return false;
    select.value = ${JSON.stringify(framing)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await until(`saved framing ${framing}`, async () => (await invoke(page, 'get_profiles'))
    .find(({ id }) => id === 'yoruichi').framing === framing);
}

function setMotionPreference(page, value) {
  return page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
}

async function button(page, area, text) {
  await waitFor(page, `button ${text}`, `(() => {
    const item = [...document.querySelectorAll(${JSON.stringify(area)})]
      .find(button => button.textContent.trim() === ${JSON.stringify(text)} && !button.disabled);
    if (!item) return false;
    item.click();
    return true;
  })()`);
}

async function invoke(page, command, argument, timeout) {
  return page.js(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(argument ?? {})})`, timeout);
}

async function stormBase(overlay) {
  return overlay.js(`(() => {
    const rect = document.querySelector('.avatar__portrait').getBoundingClientRect();
    const scale = Math.min(rect.width / 512, rect.height / 960);
    return { x: rect.left + rect.width / 2, y: rect.bottom - (960 - 954) * scale };
  })()`);
}

async function verifyOverlayScale(panel, overlay) {
  const saved = await invoke(overlay, 'overlay_snapshot');
  const rows = [];
  for (const mode of ['desktop', 'observe']) {
    if (mode === 'observe') assert.equal((await invoke(panel, 'set_window_mode', { mode })).mode, mode);
    for (const scale of [0.5, 1, 1.5, 2]) {
      await invoke(panel, 'publish_overlay', { state: { ...saved, scale } });
      const { work, scale: dpi, size: observed } = await invoke(panel, 'get_overlay_space');
      const fitted = Math.min(scale, work.width / 300, work.height / 360);
      console.log('SCALE request', JSON.stringify({ mode, requested: scale, fitted, dpi, observed,
        published: (await invoke(overlay, 'overlay_snapshot')).scale,
        viewport: await overlay.js('({width:innerWidth,height:innerHeight})'),
      }));
      const dimensions = await until(`native ${mode} window at scale ${scale}`, async () => {
        const { size } = await invoke(panel, 'get_overlay_space');
        return Math.abs(size.width - 300 * fitted) <= 1 / dpi && Math.abs(size.height - 360 * fitted) <= 1 / dpi ? size : null;
      });
      const points = await until(`Storm face and base at scale ${scale}`, () => overlay.js(`(() => {
        const node = document.querySelector('.avatar__portrait');
        if (!node || Math.abs(innerHeight - ${dimensions.height}) > 1) return null;
        const rect = node.getBoundingClientRect();
        const scale = Math.min(rect.width / 512, rect.height / 960);
        const face = rect.bottom - (960 - 191) * scale;
        const base = rect.bottom - (960 - 954) * scale;
        return face > 0 && face < innerHeight && base > face && base <= innerHeight ? { face, base } : null;
      })()`));
      rows.push({ mode, requested: scale, fitted, dpi, dimensions, ...points });
    }
  }
  await invoke(panel, 'publish_overlay', { state: saved });
  console.log('PASS native overlay scale and visible face/base', JSON.stringify(rows));
}

async function verifyWalking(panel) {
  const profile = async () => (await invoke(panel, 'get_profiles')).find(({ id }) => id === 'yoruichi');
  const space = () => invoke(panel, 'get_overlay_space');
  const action = (name) => invoke(panel, 'walk_overlay_action', { action: name });
  const relative = async (start, distance) => {
    const { origin } = await space();
    return Math.abs(origin.x - start.x) >= distance && Math.abs(origin.y - start.y) < 1 ? origin : null;
  };
  const stable = async () => {
    const samples = [];
    for (let count = 0; count < 10; count++) {
      samples.push((await space()).origin);
      await sleep(60);
    }
    return samples.every(({ x, y }) => x === samples[0].x && y === samples[0].y) ? samples[0] : null;
  };
  assert.equal((await profile()).walk_auto, false);
  await chooseFraming(panel, 'full');
  const mode = await invoke(panel, 'set_window_mode', { mode: 'desktop' });
  assert.equal(mode.mode, 'desktop', mode.detail);
  const desktop = await windowTarget('interactive overlay', (target) => target.url.endsWith('/overlay.html'));
  desktop.subscribe(({ method, params }) => {
    if (method !== 'Runtime.consoleAPICalled') return;
    const text = params.args.map(({ value, description }) => value ?? description ?? '').join(' ');
    if (text.startsWith('Прогулка Йоруичи:')) console.log('DESKTOP ' + text);
  });
  await desktop.send('Runtime.enable');
  await verifyOverlayScale(panel, desktop);
  await invoke(panel, 'set_window_mode', { mode: 'panel' });
  const { work, monitor } = await space();
  const home = { monitor, x: Math.floor(work.width - 165), y: Math.floor(work.height - 36) };
  await invoke(panel, 'update_profile', { character: 'yoruichi', changes: { walk_home: home } });
  await until('published home A', async () => (await invoke(desktop, 'overlay_snapshot')).walk.walk_home?.x === home.x);
  assert.equal((await invoke(panel, 'set_window_mode', { mode: 'desktop' })).mode, 'desktop');
  await until('native desktop input region', async () => {
    const diagnostics = await invoke(panel, 'desktop_diagnostics');
    return diagnostics.overlay.selective_input === 'configured';
  });
  const mask = await until('native desktop silhouette and transparent corners', async () => {
    const result = await run(resolve(python), [join(fixtures, 'windows_native.py'), 'shape', String(appProcessId)],
      { windowsHide: true, timeout: 5000 });
    return JSON.parse(result.stdout.trim());
  });
  assert.deepEqual(mask, { visible_hit: true, transparent_passthrough: true });
  console.log('PASS Win32 silhouette hit and a transparent corner in Desktop mode');
  const offset = await stormBase(desktop);
  await until('restored native home A', async () => {
    const { origin } = await space();
    return Math.hypot(origin.x + offset.x - home.x, origin.y + offset.y - home.y) <= 2;
  });
  const native = await space();
  const first = native.origin;
  console.log('DESKTOP initial native geometry', JSON.stringify(native));
  await action('walk');
  const moving = await until('first native walking route', () => relative(first, 22));
  const end = await until('end of the first route', stable);
  console.log('DESKTOP first route', JSON.stringify({ first, moving, end,
    frame: await desktop.js("document.querySelector('.avatar__portrait')?.dataset.action"),
    space: await space(),
  }));
  assert.ok(Math.abs(end.x - first.x) > 40);
  assert.deepEqual((await profile()).walk_home, home);
  await action('home');
  const returning = await until('native home route', () => relative(end, 22));
  assert.ok((returning.x - end.x) * (moving.x - first.x) < 0);
  const returned = await until('end of home route', stable);
  assert.ok(Math.abs(returned.x - first.x) < Math.abs(end.x - first.x));
  await action('walk');
  await until('route before emergency stop', () => relative(returned, 22));
  await action('stop');
  const stopped = (await space()).origin;
  assert.deepEqual(await stable(), stopped);
  assert.deepEqual((await profile()).walk_home, home);
  await action('walk');
  await until('route from stop to B', () => relative(stopped, 40));
  const beforePin = await until('completed route to B', stable);
  await action('pin');
  const pinned = await until('saved pin B', async () => {
    const current = await profile();
    return current.walk_pinned && current.pinned_anchor;
  });
  assert.equal(pinned.monitor, home.monitor);
  assert.ok(Math.hypot(pinned.x - beforePin.x - offset.x, pinned.y - beforePin.y - offset.y) <= 2);
  assert.deepEqual((await profile()).walk_home, home);
  await action('walk').catch(() => undefined);
  assert.deepEqual(await stable(), beforePin);
  assert.equal((await profile()).score, 10);
  await invoke(panel, 'set_window_mode', { mode: 'panel' });
  console.log('PASS native walking, home, stop, pinned anchor and no relationship changes', JSON.stringify({
    start: first, end, returned, stopped, home, pinned, work: native.work, scale: native.scale,
  }));
  return { home, pinned };
}

async function verifyEmotions(page) {
  const character = 'nika';
  const profileScore = async () => (await invoke(page, 'get_profiles')).find(({ id }) => id === character).score;
  const originalScore = await profileScore();
  const initial = await invoke(page, 'get_companion_state', { character });
  assert.deepEqual(initial.preferences.likes, ['compare', 'improvise']);
  assert.equal(initial.preferences.half_life, 20);
  assert.equal(initial.memory_enabled, false);
  assert.deepEqual(initial.episodes, []);
  assert.equal(initial.mood.state, 'steady');

  const options = { mode: 'game', scenario: 'compare', score: 20, outcome: 'loss', minutes: 0 };
  const portrayal = await invoke(page, 'preview_companion', { character, options });
  const expired = await invoke(page, 'preview_companion', { character, options: { ...options, minutes: 120 } });
  assert.equal(portrayal.mood.state, 'focus');
  assert.equal(expired.mood.state, 'steady');
  assert.equal(portrayal.score, 20);
  assert.equal(expired.score, 20);
  const afterPreview = await invoke(page, 'get_companion_state', { character });
  assert.equal(afterPreview.mood.state, 'steady');
  assert.equal(afterPreview.revision, initial.revision);

  const enabled = await invoke(page, 'update_companion_memory', { character, revision: initial.revision, action: 'enable' });
  assert.equal(enabled.memory_enabled, true);
  assert.ok(enabled.revision > initial.revision);
  const paused = await invoke(page, 'update_companion_memory', { character, revision: enabled.revision, action: 'pause' });
  assert.equal(paused.memory_enabled, false);
  assert.deepEqual(paused.episodes, []);

  const report = { character, threadId: randomUUID(), operationId: randomUUID(), outcome: 'loss' };
  const applied = await invoke(page, 'report_companion_scene', report);
  const duplicate = await invoke(page, 'report_companion_scene', report);
  assert.equal(applied.mood.state, 'focus');
  assert.equal(duplicate.mood.state, 'focus');
  assert.ok(Math.abs(duplicate.mood.v) <= Math.abs(applied.mood.v) + 0.002, 'Replay increased the valence impulse');
  assert.ok(Math.abs(duplicate.mood.e) <= Math.abs(applied.mood.e) + 0.002, 'Replay increased the energy impulse');
  assert.deepEqual(duplicate.episodes, []);
  assert.equal(await profileScore(), originalScore);
  console.log('PASS Companion preferences, memory pause, isolated simulation, mood expiry, deduplicated outcome with unchanged score');
}

async function attachCard(page, file, count) {
  const { root: { nodeId: rootId } } = await page.send('DOM.getDocument');
  const { nodeId } = await page.send('DOM.querySelector', { nodeId: rootId, selector: 'input[type=file]' });
  assert.ok(nodeId);
  await page.send('DOM.setFileInputFiles', { nodeId, files: [join(fixtures, file)] });
  if (!await page.js(has('dialog[open]'))) {
    await page.js("document.querySelector('input[type=file]').dispatchEvent(new Event('change', { bubbles: true }))");
  }
  await button(page, '.crop-coordinates button', 'Выбрать весь кадр');
  for (const [index, value] of [60, 54, 400, 192].entries()) {
    await page.js(`(() => {
      const item = document.querySelectorAll('.crop-coordinates input')[${index}];
      item.value = ${value};
      item.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  }
  await button(page, 'dialog button', 'Предпросмотр фрагмента');
  await waitFor(page, 'preview rendered', "document.querySelector('.crop-result img')?.naturalWidth === 400");
  await button(page, 'dialog button', 'Подтвердить фрагмент');
  await waitFor(page, 'confirmed fragment', `document.querySelectorAll('.attachment').length === ${count}`);
}

async function submit(page, text) {
  await page.js(`(() => {
    const input = document.querySelector('.composer textarea');
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(page, 'enabled send action', "(() => { const send = document.querySelector('.composer button[type=submit]:enabled'); if (!send) return false; send.click(); return true; })()");
}

const run = promisify(execFile);

async function requireOwnCaptureSession() {
  if (process.env.COMPANION_TEST_ISOLATED_ID === '1') return;
  const command = 'if (Get-Process -Name companion-lab -ErrorAction SilentlyContinue | Where-Object SessionId -EQ (Get-Process -Id $PID).SessionId) { exit 3 }';
  try {
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true });
  } catch (error) {
    if (error.code === 3) throw new Error('A Companion Lab instance is already running in this Windows session.');
    throw error;
  }
}

function startFocusProbe(processId) {
  const child = spawn(resolve(python), [join(fixtures, 'windows_native.py'), 'focus', String(processId)], {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  child.on('error', (error) => console.error(String(error)));
  child.stdin.on('error', () => undefined);
  const lines = createInterface({ input: child.stdout });
  const reports = lines[Symbol.asyncIterator]();
  const done = once(child, 'close');
  return {
    async read(phase) {
      const { value, done } = await Promise.race([reports.next(), sleep(12_000, undefined, { ref: false }).then(() => {
        throw new Error(`Timed out waiting for the ${phase} input report`);
      })]);
      assert.ok(!done, `The input probe ended before the ${phase} report`);
      const report = JSON.parse(value);
      assert.equal(report.phase, phase);
      assert.equal(report.clicks, 20);
      assert.ok(report.scrolls > 0);
      assert.equal(report.focus_losses, 0);
      return report;
    },
    observe() { child.stdin.write('observe\n'); },
    desktop() { child.stdin.write('desktop\n'); },
    caption(tail) { child.stdin.write(`caption ${tail}\n`); },
    async close() {
      if (child.exitCode === null) {
        child.stdin.end('quit\n');
        await Promise.race([done, sleep(3_000, undefined, { ref: false })]).catch(() => undefined);
        if (child.exitCode === null) child.kill();
      }
      lines.close();
    },
  };
}

async function verifyUtterance(panel) {
  const probe = startFocusProbe(appProcessId);
  try {
    await probe.read('baseline');
    const mode = await invoke(panel, 'set_window_mode', { mode: 'observe' });
    assert.equal(mode.mode, 'observe');
    const overlay = await windowTarget('the observation window', (target) => target.url.endsWith('/overlay.html'));
    const bubble = await windowTarget('the caption window', (target) => target.url.endsWith('/utterance.html'));
    const caption = 'Какой ход ты бы повторил?';
    const epoch = await until('published profile and scene for the caption', async () => {
      const snapshot = await invoke(overlay, 'overlay_snapshot');
      return snapshot?.avatar?.id === 'yoruichi' && snapshot.animation ? snapshot.animation.epoch : undefined;
    });
    const utteranceId = randomUUID();
    const utterance = { utteranceId, profileId: 'yoruichi', sceneEpoch: epoch,
      source: { kind: 'preview', eventId: randomUUID() }, kind: 'speech', caption, ttlMs: 7000, voice: false };
    assert.equal(await invoke(panel, 'publish_utterance', { utterance }), true);
    const side = await until('painted short caption', async () => {
      const result = await bubble.js("document.querySelector('.bubble:not([hidden])')?.dataset.tail");
      return await read(bubble, '.caption') === caption && result;
    });
    assert.ok(['left', 'right', 'top', 'bottom'].includes(side));
    probe.caption(side);
    const report = await probe.read('caption');
    assert.equal(await invoke(panel, 'publish_utterance', { utterance }), false);
    await invoke(panel, 'clear_utterance', { utteranceId });
    await waitFor(bubble, 'caption hidden after dismissal', `!${has('.bubble:not([hidden])')}`);
    console.log('PASS native caption, both input points, wheel, focus, replay rejection and dismissal', JSON.stringify(report));
  } finally {
    await probe.close();
    await invoke(panel, 'set_window_mode', { mode: 'panel' });
  }
}

async function verifyDesktopFocus(panel) {
  await until('overlay initialization', async () => (await invoke(panel, 'desktop_diagnostics')).overlay.readiness);
  const probe = startFocusProbe(appProcessId);
  try {
    await probe.read('baseline');
    assert.equal((await invoke(panel, 'set_window_mode', { mode: 'desktop' })).mode, 'desktop');
    await until('registered Desktop silhouette', async () => (await invoke(panel, 'desktop_diagnostics')).overlay.can_pin);
    probe.desktop();
    console.log('PASS Desktop transparent corners, click and wheel passthrough', JSON.stringify(await probe.read('desktop')));
  } finally {
    await probe.close();
    await invoke(panel, 'set_window_mode', { mode: 'panel' });
  }
}

async function verifyDesktopLife(panel) {
  const native = async (steps) => {
    const { stdout } = await run(resolve(python), [join(fixtures, 'windows_desktop_life.py'),
      String(appProcessId), JSON.stringify(steps)], { windowsHide: true, timeout: 9000 });
    return JSON.parse(stdout);
  };
  const profile = async () => (await invoke(panel, 'get_profiles')).find(({ id }) => id === 'yoruichi');
  const stats = async () => (await invoke(panel, 'desktop_diagnostics')).cursor_attention;
  assert.ok((await stats()).supported);
  await setMotionPreference(panel, 'no-preference');
  await chooseFraming(panel, 'full');
  async function setDesktopPreference(label, field, enabled) {
    await waitFor(panel, label, `(() => {
      const input = [...document.querySelectorAll('label')].find(item => item.textContent.trim() === ${JSON.stringify(label)})
        ?.querySelector('input');
      if (!input || input.disabled) return false;
      if (input.checked !== ${enabled}) input.click();
      return true;
    })()`);
    await until(`saved ${field}`, async () => (await profile())[field] === enabled);
  }
  await button(panel, '.topbar button', 'Настройки');
  await setDesktopPreference('Касания на рабочем столе', 'overlay_touch', true);
  await setDesktopPreference('Замечать курсор', 'overlay_attention', true);
  await setDesktopPreference('Занятия на месте', 'idle_activities', true);
  await until('native overlay initialized', async () => (await invoke(panel, 'desktop_diagnostics')).overlay.readiness);
  await button(panel, '.topbar button', 'Рабочий стол');
  await until('interactive Desktop mode', async () => (await invoke(panel, 'desktop_diagnostics')).mode === 'desktop');
  const overlay = await windowTarget('the native Desktop life overlay', (target) => target.url.endsWith('/overlay.html'));
  await setMotionPreference(overlay, 'no-preference');
  await checkAtelierFrame(overlay, 'visible full Storm frame for pointer gestures', [512, 960]);
  const manifest = JSON.parse(await readFile(join(root, 'web/atelier/packs/storm/looks/storm/manifest.json'), 'utf8')).views.full;
  const idleZones = manifest.clips.filter(({ action, phase }) => action === 'idle' && phase === 'hold')
    .flatMap(({ geometry }) => (geometry ?? []).map(({ zones }) => zones).filter(Boolean));
  const canvas = "document.querySelector('canvas.avatar__portrait')";
  const idle = () => waitFor(overlay, 'settled neutral frame', `${canvas}?.dataset.action === 'idle'`);
  const labels = [];
  async function save(label) {
    if (!lifeDemoDirectory) return;
    await mkdir(lifeDemoDirectory, { recursive: true });
    const pngs = [];
    for (let frame = 0; frame < 6; frame++) {
      const png = `life-${labels.length + 1}-${frame + 1}.png`;
      const data = await overlay.js(`${canvas}.toDataURL()`);
      await writeFile(join(lifeDemoDirectory, png), Buffer.from(data.split(',')[1], 'base64'));
      pngs.push(png);
      if (frame < 5) await sleep(115);
    }
    labels.push({ pngs, label });
    await writeFile(join(lifeDemoDirectory, 'frames.json'), JSON.stringify(labels, null, 2));
  }
  const coordinate = (kind) => until(`visible ${kind} point`, () => overlay.js(`(() => {
    const image = ${canvas};
    if (!image) return null;
    const {zones,anchors,idleZones} = ${JSON.stringify({ zones: manifest.zones, anchors: manifest.anchors, idleZones })};
    const rect = image.getBoundingClientRect();
    const scale = Math.min(rect.width / image.width, rect.height / image.height);
    const left = rect.left + (rect.width - image.width * scale) / 2;
    const top = rect.bottom - image.height * scale;
    const position = (x,y) => [Math.round(left+x*scale), Math.round(top+y*scale)];
    const kind = ${JSON.stringify(kind)};
    if (kind === 'face') return position(...anchors.face);
    const alpha = image.getContext('2d').getImageData(0,0,image.width,image.height).data;
    const currentAvatar = image.closest('.avatar')?.__vueParentComponent?.exposed;
    function raw(geometry,x,y) {
      for (const {id,polygon} of geometry) {
        let inside = false;
        for (let i=0,j=polygon.length-1;i<polygon.length;j=i++) {
          const [a,b]=polygon[i], [c,d]=polygon[j];
          if ((b>y)!==(d>y) && x<(c-a)*(y-b)/(d-b)+a) inside=!inside;
        }
        if (inside) return id;
      }
      return null;
    }
    function at(x,y) {
      if (alpha[(y * image.width + x) * 4 + 3] < 180) return null;
      const base = raw(zones,x,y);
      if (kind === 'stroke' ? !['hair','head','forehead'].includes(base) : base !== kind) return null;
      if (kind.startsWith('hand') && !idleZones.every(z => raw(z,x,y) === kind)) return null;
      return currentAvatar?.silhouetteHit ? currentAvatar.silhouetteHit(...position(x,y))?.zone : base;
    }
    if (kind === 'stroke') {
      if ([217,233,249,265,281,298].every(x => ['hair','head','forehead'].includes(at(x,175)))) {
        return [position(217,175), position(298,175)];
      }
      const distance = Math.ceil(27/scale);
      for (let y=80;y<300;y+=4) for (let x=10;x<image.width-distance-10;x+=3) {
        if (['hair','head','forehead'].includes(at(x,y)) &&
            [0,1,2,3,4,5].every(i => ['hair','head','forehead'].includes(at(x+Math.floor(distance*i/5),y)))) {
          return [position(x,y), position(x+distance,y)];
        }
      }
    } else {
      const authored = {hand_l:[392,527], clothes:[288,398]}[kind];
      if (authored && at(...authored) === kind) return position(...authored);
      for (let y=12;y<image.height-12;y+=3) for (let x=12;x<image.width-12;x+=3) {
        if (at(x,y) === kind && at(x+4,y) === kind && at(x-4,y) === kind && at(x,y+4) === kind) return position(x,y);
      }
    }
    return null;
  })()`));
  await idle();
  await until('attention is polling only the Desktop overlay', async () => {
    const observed = await stats();
    if (!observed.active) {
      const { mode, revision, walk } = await invoke(overlay, 'overlay_snapshot');
      const details = { observed, mode, revision,
        attention: walk.attention, initiative: walk.initiative, quiet: walk.quiet, busy: walk.busy, reduced: walk.reduced,
        visibility: await overlay.js('document.visibilityState') };
      throw new Error(JSON.stringify(details));
    }
    return true;
  });
  const origin = await coordinate('face');
  const { origin: windowOrigin, work } = await invoke(panel, 'get_overlay_space');
  const faceInWork = windowOrigin.x + origin[0] - work.x;
  const side = faceInWork > work.width / 2 ? -1 : 1;
  const direction = side < 0 ? 'left' : 'right';
  const [, before] = await Promise.all([
    native([['move', origin[0] + side * 420, origin[1]], ['sleep', 4400],
      ['move', origin[0] + side * 120, origin[1]], ['sleep', 1400]]),
    (async () => {
      await sleep(3500);
      const observed = await stats();
      await waitFor(overlay, `rendered glance to the ${direction}`, `${canvas}?.dataset.action === 'look' && ${canvas}?.dataset.variant === '${direction}'`);
      await save(`Курсор ${side < 0 ? 'слева' : 'справа'} · взгляд в его сторону`);
      return observed;
    })(),
  ]);
  assert.equal((await stats()).looks, before.looks + 1);
  await idle();
  await sleep(600);

  await overlay.js(`(() => {
    window.__desktopLifeEvents = [];
    for (const type of ['pointerdown','pointermove','pointerup','pointercancel','lostpointercapture']) {
      document.addEventListener(type, event => {
        if (type === 'pointermove' && !(event.buttons & 1)) return;
        const figure = document.querySelector('.avatar');
        const hit = figure?.__vueParentComponent?.exposed?.silhouetteHit?.(event.clientX, event.clientY);
        window.__desktopLifeEvents.push({type, button:event.button, primary:event.isPrimary, zone:hit?.zone,
          x:event.screenX, y:event.screenY, t:event.timeStamp, frame:${canvas}?.dataset.action});
      }, true);
    }
  })()`);
  async function handTap() {
    const hand = await coordinate('hand_l');
    const firstWave = overlay.js(`new Promise(resolve => {
      const figure = ${canvas};
      window.__desktopLifeEvents.length = 0;
      const sample = new OffscreenCanvas(48, 90);
      const ctx = sample.getContext('2d', { willReadFrequently: true });
      let frameId;
      let neutral;
      const deadline = setTimeout(() => { cancelAnimationFrame(frameId); resolve(null); }, 3500);
      function frame() {
        const events = window.__desktopLifeEvents;
        const press = events.find(({ type }) => type === 'pointerdown');
        if (press && events.some(({ type, x, y }) => (type === 'pointermove' || type === 'pointerup') &&
            Math.hypot(x - press.x, y - press.y) >= 6)) {
          clearTimeout(deadline);
          resolve('moved');
          return;
        }
        ctx.clearRect(0, 0, 48, 90);
        ctx.drawImage(figure, 0, 0, 48, 90);
        const pixels = ctx.getImageData(0, 0, 48, 90).data;
        if (figure.dataset.action === 'idle') neutral = pixels;
        if (figure.dataset.action === 'wave' && neutral && pixels.some((channel, index) => channel !== neutral[index])) {
          clearTimeout(deadline);
          resolve(performance.timeOrigin + performance.now());
          return;
        }
        frameId = requestAnimationFrame(frame);
      }
      frame();
    })`, 9500);
    const [input, visibleWave] = await Promise.all([native([['move', ...hand], ['down'], ['sleep', 90], ['up']]), firstWave]);
    if (visibleWave === 'moved') return undefined;
    assert.ok(visibleWave, JSON.stringify(await overlay.js('window.__desktopLifeEvents')));
    return visibleWave - input.releases[0];
  }
  async function steadyHandTap() {
    for (let attempt = 0; attempt < 4; attempt++) {
      await idle();
      await sleep(600);
      const latency = await handTap();
      if (latency !== undefined) return latency;
      console.log('Skipped an invalid tap because the physical pointer moved');
    }
    throw new Error('The system cursor moved during four consecutive press and release pairs');
  }
  const latencies = [await steadyHandTap()];
  console.log('PASS physical hand tap reached the visible wave', { releaseToFrameMs: Math.round(latencies[0]) });
  await save('Касание кисти · приветствие');
  await idle();
  await sleep(600);

  const [from, to] = await coordinate('stroke');
  await native([['move', ...from], ['down'], ['sleep', 285], ['move', ...to], ['sleep', 120],
    ['move', ...from], ['sleep', 90], ['up']]);
  const authoredStroke = manifest.clips.some(({ action, variant, phase }) => action === 'touch' && variant === 'stroke' && phase === 'once');
  await waitFor(overlay, 'rendered calm response after the stroke', authoredStroke
    ? `${canvas}?.dataset.action === 'touch' && ${canvas}?.dataset.variant === 'stroke'`
    : `${canvas}?.dataset.action === 'look'`);
  await save(authoredStroke ? 'Поглаживание · движение волос' : 'Поглаживание · спокойный взгляд');
  await idle();

  async function dragHome(direction, show) {
    const clothes = await coordinate('clothes');
    const previous = (await profile()).walk_home;
    await Promise.all([
      native([['move', ...clothes], ['down'], ['sleep', 80], ['move', clothes[0] + direction * 24, clothes[1]],
        ['sleep', 280], ['move', clothes[0] + direction * 48, clothes[1] - (show ? 12 : 0)], ['sleep', 360], ['up']]),
      (async () => {
        await waitFor(overlay, 'rendered carry during physical transfer', `${canvas}?.dataset.action === 'carry'`);
        if (show) await save('Перенос за одежду · поза в руке');
      })(),
    ]);
    return until('the new home after one completed drag', async () => {
      const current = (await profile()).walk_home;
      return current && JSON.stringify(current) !== JSON.stringify(previous) && current;
    });
  }
  const home = await dragHome(side, true);
  await idle();
  const faceAfterDrag = await coordinate('face');
  await Promise.all([
    native([['move', faceAfterDrag[0] + side * 390, faceAfterDrag[1]], ['sleep', 5000]]),
    (async () => {
      await sleep(350);
      await invoke(panel, 'walk_overlay_action', { action: 'inspect' });
      await waitFor(overlay, 'a visible glance after Look around', `${canvas}?.dataset.action === 'look'`);
      await save('Осмотреться · выбор места для занятия');
      await waitFor(overlay, 'a compatible activity from the same owner', `['activity','sit'].includes(${canvas}?.dataset.action)`);
      await save('Занятие на месте · домашняя опора сохранена');
    })(),
  ]);
  assert.deepEqual((await profile()).walk_home, home);
  if (stressDesktopLife) {
    await idle();
    await invoke(panel, 'set_window_mode', { mode: 'panel' });
    await button(panel, '.topbar button', 'Настройки');
    await setDesktopPreference('Замечать курсор', 'overlay_attention', false);
    await setDesktopPreference('Занятия на месте', 'idle_activities', false);
    await button(panel, '.topbar button', 'Рабочий стол');
    await until('attention disabled for repeated gestures', async () => !(await stats()).active);
    for (let index = 1; index < 30; index++) latencies.push(await steadyHandTap());
    const sorted = [...latencies].sort((a, b) => a - b);
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
    console.log('Physical hand taps', { samples: sorted.length, p95, min: sorted[0], max: sorted.at(-1), sorted: sorted.map(Math.round) });
    assert.ok(p95 <= 100, 'The 30 physical taps exceeded the 100 ms p95 budget');
    for (let index = 1; index < 20; index++) {
      await idle();
      await dragHome(index % 2 === 1 ? -side : side, false);
    }
    console.log('PASS 20 physical drags, carry frames and changed home anchors');
    await invoke(panel, 'set_window_mode', { mode: 'panel' });
    await button(panel, '.topbar button', 'Настройки');
    await setDesktopPreference('Замечать курсор', 'overlay_attention', true);
    await button(panel, '.topbar button', 'Рабочий стол');
    await idle();
    await until('attention restored for the Observe transition', async () => (await stats()).active);
  }
  await invoke(panel, 'set_window_mode', { mode: 'observe' });
  const disabled = await stats();
  assert.equal(disabled.active, false);
  await sleep(550);
  assert.equal((await stats()).polls, disabled.polls);
  console.log('PASS native glance, stroke, carry and home, inspect and activity, no polling in Observe');
  await invoke(panel, 'set_window_mode', { mode: 'panel' });
  if (checkAtelier) await chooseFraming(panel, 'torso');
}

const demoFrames = [];

async function saveDemoFrame(label, panel, overlay, bubble, evidence) {
  const { origin, size } = await invoke(panel, 'get_overlay_space');
  const frame = await overlay.js(`(() => {
    const canvas = document.querySelector('.avatar__portrait');
    const box = canvas.getBoundingClientRect();
    return {image: canvas.toDataURL(), window: [screenX, screenY], canvas: {
      left: box.left, top: box.top, width: box.width, height: box.height,
    }};
  })()`);
  const index = demoFrames.length + 1;
  const avatar = `${index}-avatar.png`;
  await writeFile(join(demoDirectory, avatar), Buffer.from(frame.image.split(',')[1], 'base64'));
  const entry = { label, avatar, origin, size, canvas: frame.canvas, evidence };
  if (bubble) {
    const bounds = await bubble.js('({x:screenX, y:screenY, width:innerWidth, height:innerHeight})');
    await bubble.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    const { data } = await bubble.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
    entry.caption = `${index}-caption.png`;
    entry.captionBox = { x: bounds.x - frame.window[0], y: bounds.y - frame.window[1],
      width: bounds.width, height: bounds.height };
    await writeFile(join(demoDirectory, entry.caption), Buffer.from(data, 'base64'));
  }
  demoFrames.push(entry);
  await writeFile(join(demoDirectory, 'frames.json'), JSON.stringify(demoFrames, null, 2));
}

async function prepareDemo(panel) {
  await mkdir(demoDirectory, { recursive: true });
  await chooseFraming(panel, 'full');
  await until('native overlay ready', async () => (await invoke(panel, 'desktop_diagnostics')).overlay.readiness);
  assert.equal((await invoke(panel, 'set_window_mode', { mode: 'desktop' })).mode, 'desktop');
  const overlay = await windowTarget('the native demo overlay', (target) => target.url.endsWith('/overlay.html'));
  await setMotionPreference(overlay, 'no-preference');
  await checkAtelierFrame(overlay, 'the pinned starting frame', [512, 960]);
  await until('an accepted native pose for pinning', async () => (await invoke(panel, 'desktop_diagnostics')).overlay.can_pin);
  await invoke(panel, 'walk_overlay_action', { action: 'pin' });
  const profile = async () => (await invoke(panel, 'get_profiles')).find(({ id }) => id === 'yoruichi');
  const pin = await until('the demo pin persisted', async () => (await profile()).pinned_anchor);
  for (const [id, label, height] of [['storm', 'Бой', 960], ['yoruichi', 'Лето', 960], ['yoruichi_cat', 'Кошка', 736], ['storm', 'Бой', 960]]) {
    if ((await profile()).look !== id) {
      await invoke(panel, 'set_window_mode', { mode: 'panel' });
      await button(panel, '.stage-controls button', 'Настроить');
      assert.equal(await panel.js(`(() => {
        const select = [...document.querySelectorAll('select')].find(x => [...x.options].some(option => option.value === 'yoruichi_cat'));
        if (!select) return false;
        select.value = ${JSON.stringify(id)};
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`), true);
      await button(panel, 'button', 'Сохранить');
      await until(`saved look ${id}`, async () => (await profile()).look === id);
      assert.equal((await invoke(panel, 'set_window_mode', { mode: 'desktop' })).mode, 'desktop');
    }
    const catalog = join(root, 'web', 'atelier', 'packs', 'storm', 'looks', id, 'manifest.json');
    const base = JSON.parse(await readFile(catalog, 'utf8')).views.full.anchors.base;
    await checkAtelierFrame(overlay, `the visible frame for ${id}`, [512, height]);
    const anchor = await until(`the pinned base in ${id}`, async () => {
      const { origin } = await invoke(panel, 'get_overlay_space');
      if ((await invoke(overlay, 'overlay_snapshot')).avatar.look !== id) return null;
      const offset = await overlay.js(`(() => {
        const canvas = document.querySelector('.avatar__portrait');
        if (!(canvas instanceof HTMLCanvasElement) || canvas.width !== 512 || canvas.height !== ${height}) return null;
        const box = canvas.getBoundingClientRect();
        const scale = Math.min(box.width / 512, box.height / ${height});
        return [box.left + box.width / 2 + (${base[0]} - 256) * scale, box.bottom - (${height} - ${base[1]}) * scale];
      })()`);
      if (!offset) return null;
      const x = origin.x + offset[0];
      const y = origin.y + offset[1];
      const delta = Math.hypot(x - pin.x, y - pin.y);
      return delta <= 2 ? { x, y, delta, base } : null;
    });
    await saveDemoFrame(`Закрепление · ${label}`, panel, overlay, null, anchor);
  }
  await invoke(panel, 'set_window_mode', { mode: 'panel' });
  console.log('PASS four native pinned look changes held the saved support', JSON.stringify(pin));
  return overlay;
}

async function verifyGameSession(panel) {
  if (process.env.COMPANION_TEST_GAME_CYCLES_ONLY === '1') {
    const target = spawn(resolve(python), [join(fixtures, 'windows_auto_cycle_target.py')],
      { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    const lines = createInterface({ input: target.stdout });
    try {
      const source = await Promise.race([
        once(lines, 'line').then(([line]) => JSON.parse(line)),
        once(target, 'exit').then(() => { throw new Error('The WGC lifecycle target exited before activation.'); }),
      ]);
      assert.equal(source.foreground, true);
      await verifyAutoGame(panel, null, async () => {
        const { stdout } = await run(resolve(python), [join(fixtures, 'windows_native.py'), 'activate-fixture',
          'Companion fixture · WGC lifecycle', String(source.pid)], { windowsHide: true, timeout: 8000 });
        const focused = JSON.parse(stdout);
        assert.equal(focused.hwnd, source.hwnd);
        return focused;
      });
    } finally {
      lines.close();
      target.stdin.end('quit\n');
      if (target.exitCode === null) await once(target, 'exit');
    }
    return;
  }
  const gameUrl = pathToFileURL(resolve(gameFixture)).href;
  const edgePort = await localPort();
  const browser = spawn(process.env.COMPANION_TEST_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', [
    '--no-first-run', '--no-default-browser-check', '--disable-renderer-backgrounding',
    '--disable-features=msEdgeOnboarding,msEdgeSignIn',
    '--disable-backgrounding-occluded-windows', `--user-data-dir=${join(isolated, 'game-edge')}`,
    '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${edgePort}`,
    '--window-size=1160,880', '--window-position=80,80', `--app=${gameUrl}`,
  ], { stdio: 'ignore' });
  let browserError;
  browser.on('error', (error) => { browserError = error; });
  let game;
  try {
    const target = await until('isolated Edge test window', async () => {
      if (browserError) throw browserError;
      const response = await fetch(`http://127.0.0.1:${edgePort}/json/list`);
      return (await response.json()).find((page) => page.url === gameUrl);
    });
    game = await connect(target, edgePort);
    await waitFor(game, 'rendered synthetic match window', has('#banner'));
    await game.send('Page.bringToFront');
    const title = await game.js(`(() => {
      document.title = 'Companion fixture ' + ${JSON.stringify(randomUUID())};
      const marker = document.createElement('span');
      Object.assign(marker.style, { position:'fixed', left:'1px', bottom:'1px', width:'3px', height:'3px' });
      document.body.append(marker);
      let step = 0;
      setInterval(() => { marker.style.background = ++step % 2 ? '#f5fbff' : '#192731'; }, 80);
      return document.title;
    })()`);
    async function activateGame() {
      await game.send('Page.bringToFront');
      const pids = (await processTree(browser.pid)).filter(({ ProcessName }) => ProcessName === 'msedge').map(({ Id }) => String(Id));
      const { stdout } = await run(resolve(python), [join(fixtures, 'windows_native.py'), 'activate-fixture', title, ...pids],
        { windowsHide: true, timeout: 8000 });
      const foreground = JSON.parse(stdout);
      assert.equal(foreground.foreground, true);
      return foreground;
    }
    await verifyAutoGame(panel, game, activateGame);
  } finally {
    await game?.send('Browser.close').catch(() => undefined);
    game?.close();
    if (browser.exitCode === null && browser.pid) {
      await run('taskkill.exe', ['/PID', String(browser.pid), '/T', '/F'], { windowsHide: true }).catch(() => undefined);
    }
  }
}

async function verifyAutoGame(panel, game, activateGame) {
  const status = () => invoke(panel, 'game_session_status');
  const context = () => invoke(panel, 'game_match_context');
  const fixture = await activateGame();
  const source = { pid: fixture.pid, hwnd: fixture.hwnd };
  const recordingBefore = await context();
  assert.equal(recordingBefore.match, null);
  const show = (scene, layout = 0) => game.js(`draw(${scene}, ${layout})`);
  const showStart = (header, value) => game.js(`(() => {
    draw(0, 0);
    panel(document.querySelector('#banner'), ${JSON.stringify(header)}, ${JSON.stringify(value)});
  })()`);
  async function startRecognition() {
    await until('previous native capture has released its source', async () => {
      await invoke(panel, 'game_auto_start', { allowedGames: [], fixture: source });
      return true;
    }, 5000);
    await activateGame();
    let restoredFocus = false;
    const began = performance.now();
    await until('automatic capture is watching the fixture', async () => {
      const current = await status();
      if (!restoredFocus && current.reason === 'waiting_game' && performance.now() - began > 1700) {
        restoredFocus = true;
        await activateGame();
      }
      if (current.phase !== 'watching' || current.game_id !== 'synthetic') throw new Error(JSON.stringify(current));
      return true;
    }, 7000);
  }
  async function exerciseCycles() {
    for (let cycle = 0; cycle < 20; cycle++) {
      await startRecognition();
      await invoke(panel, 'game_auto_stop');
      assert.equal((await status()).auto_enabled, false);
      console.log(`WGC lifecycle ${cycle + 1}/20`);
    }
    console.log('PASS 20 sequential automatic WGC starts and stops');
  }
  async function expectScene(scene, classification, recoverFocus = false) {
    const began = performance.now();
    return until(`WGC auto scene ${scene}`, async () => {
      const current = await status();
      if (recoverFocus && current.reason === 'waiting_game' && performance.now() - began > 1700) {
        recoverFocus = false;
        await activateGame();
      }
      if (current.auto_scene !== scene || classification && current.diagnostic?.classification !== classification) {
        throw new Error(JSON.stringify(current));
      }
      return current;
    }, 8000);
  }
  await invoke(panel, 'game_auto_start', { allowedGames: [] });
  await sleep(1200);
  const unknown = await status();
  assert.ok(!unknown.game_id && !unknown.diagnostic && !unknown.auto_candidate);
  await invoke(panel, 'game_auto_stop');
  console.log('PASS an unapproved foreground program produces no capture diagnostic');
  if (process.env.COMPANION_TEST_GAME_CYCLES_ONLY === '1') {
    await exerciseCycles();
    assert.deepEqual(await context(), recordingBefore);
    return;
  }
  await show(1, 0);
  await until('auto discovery takes the explicit isolated fixture', async () => {
    await invoke(panel, 'game_auto_start', { allowedGames: [], fixture: source });
    return true;
  }, 6000);
  await activateGame();
  let first;
  try { first = await expectScene('result', 'win', true); }
  catch (error) {
    if (gameDemoDirectory) {
      const sample = await invoke(panel, 'game_auto_preview').catch(() => undefined);
      if (sample?.data_url) {
        await mkdir(gameDemoDirectory, { recursive: true });
        await writeFile(join(gameDemoDirectory, 'unrecognized-fixture.jpg'), Buffer.from(sample.data_url.split(',')[1], 'base64'));
      }
    }
    throw error;
  }
  assert.equal(first.game_id, 'synthetic');
  assert.ok(first.auto_bounds?.width > 0);
  const diagnosticPreview = await invoke(panel, 'game_auto_preview');
  assert.ok(diagnosticPreview.data_url.startsWith('data:image/jpeg;base64,'));
  assert.ok(diagnosticPreview.bounds?.width > 0 && diagnosticPreview.bounds.x + diagnosticPreview.bounds.width <= 1);
  await show(1, 2);
  const moved = await until('full-frame locator found the moved result', async () => {
    const current = await status();
    return current.auto_scene === 'result' && current.auto_bounds?.x !== first.auto_bounds.x && current.auto_bounds;
  });
  assert.notEqual(moved.x, first.auto_bounds.x);
  assert.deepEqual(await context(), recordingBefore);
  assert.ok(!(await status()).auto_candidate);
  console.log('PASS native full-frame WGC follows a moved result without an ROI, and diagnostics write no match');

  await button(panel, '.topbar button', 'Настройки');
  await button(panel, '.settings-group button', 'Реплики');
  await panel.js('document.querySelector(\'[aria-label="Закрыть настройки приложения"]\').click()');
  await waitFor(panel, 'open automatic recognition settings', `(() => {
    const item = [...document.querySelectorAll('.topbar button')].find(x => x.textContent.trim().startsWith('Игровая сессия'));
    if (!item || item.disabled) return false;
    item.click(); return true;
  })()`);
  async function switchGame(label, checked) {
    await waitFor(panel, label, `(() => {
      const row = [...document.querySelectorAll('label')].find(x => x.textContent.includes(${JSON.stringify(label)}));
      const input = row?.querySelector('input[type=checkbox]');
      if (!input || input.disabled) return false;
      if (input.checked !== ${checked}) input.click();
      return true;
    })()`);
  }
  await switchGame('Комментарии в игре', true);
  await switchGame('Учитывать результаты', true);
  await until('enabled auto recording through the UI', async () => (await status()).count_results);
  await invoke(panel, 'set_window_mode', { mode: 'observe' });
  await activateGame();
  const frames = [];
  async function save(label, detail, bubble) {
    if (!gameDemoDirectory) return;
    await mkdir(gameDemoDirectory, { recursive: true });
    const filename = `frame-${frames.length + 1}`;
    const { data } = await game.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const frame = { image: `${filename}.png`, label, detail };
    await writeFile(join(gameDemoDirectory, frame.image), Buffer.from(data, 'base64'));
    if (bubble) {
      await bubble.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
      const reply = await bubble.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      frame.reply = `${filename}-reply.png`;
      await writeFile(join(gameDemoDirectory, frame.reply), Buffer.from(reply.data, 'base64'));
    }
    frames.push(frame);
    await writeFile(join(gameDemoDirectory, 'frames.json'), JSON.stringify(frames, null, 2));
  }
  assert.equal((await context()).match, null);
  await save('Окно обнаружено автоматически', 'Старый итог виден · новая запись не создана');

  async function round(outcome, previousId) {
    await showStart('АНГАР', 'ОЧЕРЕДЬ');
    await expectScene('menu');
    await sleep(900);
    await showStart('ПОДГОТОВКА', 'ВХОД В БОЙ');
    await expectScene('start');
    await sleep(900);
    await show(0, 0);
    await expectScene('live', 'clear');
    const started = await until('automatic start allocated a game-bound match', async () => {
      const { match } = await context();
      return match?.id !== previousId && match?.game_id === 'synthetic' && match?.outcome === null && match;
    });
    await save('Начало боя подтверждено', `Матч ${started.id.slice(0, 8)} · автоматическая граница`);
    await show(outcome === 'win' ? 1 : 2, 0);
    await expectScene('result', outcome);
    return until('automatic outcome recorded once in its original match', async () => {
      const { match } = await context();
      return match?.id === started.id && match.outcome === outcome && match.event_id && match;
    });
  }
  const firstMatch = await round('win', null);
  const bubble = await windowTarget('the native auto game caption', (target) => target.url.endsWith('/utterance.html'));
  await waitFor(bubble, 'automatic native reaction', has('.bubble:not([hidden]) .caption'));
  await save('Победа учтена', `Событие ${firstMatch.event_id.slice(0, 8)} · одна реплика`, bubble);
  const second = await round('loss', firstMatch.id);
  assert.notEqual(second.event_id, firstMatch.event_id);
  await save('Следующий бой учтён автоматически', `Другой матч ${second.id.slice(0, 8)} · поражение`);
  await invoke(panel, 'game_auto_stop');
  assert.ok(!(await status()).auto_enabled);
  await show(1, 1);
  await sleep(1100);
  assert.equal((await context()).match.event_id, second.event_id);
  console.log('PASS two native automatic rounds, one reaction, exact game binding, and persistent stop');
  if (stressGame) {
    await invoke(panel, 'set_window_mode', { mode: 'panel' });
    await waitFor(panel, 'reopen auto preferences before measuring diagnostic load', `(() => {
      const item = [...document.querySelectorAll('.topbar button')].find(x => x.textContent.trim().startsWith('Игровая сессия'));
      if (!item || item.disabled) return false;
      if (item.getAttribute('aria-pressed') !== 'true') item.click();
      return true;
    })()`);
    await switchGame('Учитывать результаты', false);
    await until('automatic recording disabled for all benchmark samples', async () =>
      (await invoke(panel, 'get_settings')).game_count_results === false);
    await invoke(panel, 'set_window_mode', { mode: 'observe' });
    await activateGame();
    await exerciseCycles();

    const measurements = [];
    for (const observing of [false, true]) {
      if (observing) await startRecognition();
      for (let sample = 1; sample <= 3; sample++) {
        await showStart('АНГАР', 'ОЧЕРЕДЬ');
        if (observing) await expectScene('menu');
        await sleep(900);
        await showStart('ПОДГОТОВКА', 'ВХОД В БОЙ');
        if (observing) await expectScene('start');
        await sleep(900);
        await show(0);
        if (observing) await expectScene('live', 'clear');
        await sleep(1300);
        const previousCandidates = (await status()).diagnostic?.candidates ?? 0;
        const before = await processTree(appProcessId);
        const startedAt = performance.now();
        await show(1);
        const frameTimes = game.js(`new Promise(resolve => {
          const durations = [];
          let first, previous;
          function tick(now) {
            first ??= now;
            if (previous !== undefined) durations.push(now - previous);
            previous = now;
            if (now - first < 4200) requestAnimationFrame(tick);
            else resolve(durations);
          }
          requestAnimationFrame(tick);
        })`, 8000);
        const sampledGpu = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
          $ids = @(${before.map(({ Id }) => Number(Id)).join(',')})
          $engine = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match '^pid_([0-9]+)_' -and [int]$Matches[1] -in $ids }
          if ($engine) { ($engine | Measure-Object -Property UtilizationPercentage -Sum).Sum }
        `], { windowsHide: true, timeout: 8000 }).then(({ stdout }) => stdout.trim() ? Number(stdout.trim()) : null).catch(() => null);
        const candidate = observing ? until('new automatic diagnostic candidate for timing', async () => {
          const diagnostic = (await status()).diagnostic;
          return diagnostic?.candidate === 'win' && diagnostic.candidates > previousCandidates;
        }, 6000).then(() => Math.round(performance.now() - startedAt)) : Promise.resolve(null);
        const [durations, candidateMs, gpuSample] = await Promise.all([frameTimes, candidate, sampledGpu]);
        const elapsed = (performance.now() - startedAt) / 1000;
        const after = await processTree(appProcessId);
        const cpu = after.reduce((sum, task) => {
          const previous = before.find(({ Id }) => Id === task.Id);
          return sum + (previous ? Math.max(0, task.CPU - previous.CPU) : 0);
        }, 0);
        const slow = durations.toSorted((a, b) => b - a).slice(0, Math.ceil(durations.length / 100));
        const fps = (times) => Math.round(times.length * 10000 / times.reduce((sum, time) => sum + time, 0)) / 10;
        const result = {
          observing, sample, candidateMs, gpuSample,
          cpuOneCorePercent: Math.round(cpu / elapsed * 1000) / 10,
          ramMiB: Math.round(after.reduce((sum, { WorkingSet64 }) => sum + WorkingSet64, 0) / 1048576),
          fps: fps(durations), fpsOnePercentLow: fps(slow),
        };
        measurements.push(result);
        console.log('AUTO GAME TIMING', JSON.stringify(result));
      }
    }
    if (gameDemoDirectory) {
      await writeFile(join(gameDemoDirectory, 'measurements.json'), JSON.stringify(measurements, null, 2));
    }
    await game.send('Browser.close').catch(() => undefined);
    await until('closing source releases the auto worker', async () => {
      const current = await status();
      return current.phase === 'paused' && !current.game_id;
    });
    await invoke(panel, 'game_auto_stop');
    console.log('PASS losing the selected window releases capture');
  }
  await invoke(panel, 'set_window_mode', { mode: 'panel' });
}

async function verifyCapture(page, kind, appPid) {
  const status = await invoke(page, 'desktop_diagnostics');
  assert.ok(status[`capture_${kind}`] && status.capture_requires_source, 'Windows.Graphics.Capture source chooser is unavailable');
  const title = `Companion Capture Fixture ${process.pid}`;
  const command = [join(fixtures, 'windows_capture_target.py'), title];
  if (kind === 'display') command.push(String(appPid));
  const target = spawn(resolve(python), command, {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  target.stdin.on('error', () => undefined);
  const tokens = [];
  const lines = createInterface({ input: target.stdout });
  lines.on('line', (line) => tokens.push(line));
  const token = (label, predicate) => {
    const already = tokens.find(predicate);
    if (already) return Promise.resolve(already);
    if (target.exitCode !== null) return Promise.reject(new Error('The synthetic fixture exited before capture'));
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        lines.off('line', accept);
        target.off('exit', exited);
        target.off('error', failed);
      };
      const failed = (error) => { cleanup(); reject(error); };
      const accept = (line) => { if (predicate(line)) { cleanup(); resolve(line); } };
      const exited = () => failed(new Error('The synthetic fixture exited before capture'));
      const timeout = setTimeout(() => failed(new Error(`The synthetic fixture did not report ${label}`)), 5_000);
      lines.on('line', accept);
      target.once('exit', exited);
      target.once('error', failed);
    });
  };
  const safe = async (id, tag) => {
    const bad = `UNSAFE ${id} `;
    const outcome = await token(tag, (line) => line === `${tag} ${id}` || line.startsWith(bad));
    if (outcome.startsWith(bad)) throw new Error(outcome.slice(bad.length));
  };
  const shape = { x: 0, y: 0, width: 1, height: 1 };
  const snapshot = async (label) => {
    await token(`frame ${label}`, (line) => line === `FRAME ${label}`);
    const captureId = randomUUID();
    const options = await invoke(page, 'capture_sources', { captureId, source: kind });
    let monitor;
    let sourceLabel;
    if (kind === 'display') {
      monitor = JSON.parse((await token('monitor', (line) => line.startsWith('MONITOR '))).slice(8));
      const [left, top, right, bottom] = monitor.bounds;
      const device = monitor.device.replace(/^\\\\\.\\/, '');
      assert.ok(device && right > left && bottom > top, 'The fixture monitor returned invalid geometry');
      sourceLabel = `${device} · ${right - left} × ${bottom - top}`;
    } else {
      const owner = (await token('native owner', (line) => /^OWNER \d+$/.test(line))).slice(6);
      sourceLabel = `${title} · PID ${owner}`;
    }
    const matches = options.filter(({ label }) => label === sourceLabel);
    assert.equal(matches.length, 1, 'The native source chooser did not uniquely identify the synthetic fixture');
    let frame;
    let marker;
    let watch;
    try {
      if (monitor) {
        target.stdin.write(`watch ${captureId}\n`);
        await safe(captureId, 'SAFE');
        watch = (line) => {
          if (line.startsWith(`UNSAFE ${captureId} `)) {
            void invoke(page, 'capture_cancel', { captureId }).catch(() => undefined);
          }
        };
        lines.on('line', watch);
      }
      frame = await page.js(`(async () => {
        const args = ${JSON.stringify({ captureId, source: kind, sourceId: matches[0].id })};
        const { preview_data_url, ...frame } = await window.__TAURI_INTERNALS__.invoke('capture_once', args);
        return frame;
      })()`, 15_000);
      if (monitor) {
        target.stdin.write(`done ${captureId}\n`);
        await safe(captureId, 'DONE');
        const [left, top, right, bottom] = monitor.bounds;
        assert.deepEqual([frame.width, frame.height], [right - left, bottom - top]);
      }
      assert.equal(frame.capture_id, captureId);
      assert.equal(frame.source, kind);
      assert.equal(frame.adapter, 'Windows.Graphics.Capture');
      assert.ok(frame.width >= 600 && frame.height >= 420);
      const crop = { x: Math.floor(frame.width / 2) - 8, y: Math.floor(frame.height / 2) - 8, width: 16, height: 16 };
      marker = await page.js(`(async () => {
        const fragment = await window.__TAURI_INTERNALS__.invoke('capture_crop', ${JSON.stringify({ captureId, rect: crop })});
        const decoded = new Image();
        decoded.src = fragment.url;
        await decoded.decode();
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 16;
        const context = canvas.getContext('2d');
        context.drawImage(decoded, 0, 0);
        const [red, green, blue, alpha] = context.getImageData(7, 7, 1, 1).data;
        return alpha === 255 && blue < 120 && (${JSON.stringify(label)} === 'A' ? red > 170 && green < 120 : green > 150 && red < 120);
      })()`);
      assert.ok(marker, `Unexpected synthetic marker for frame ${label}`);
      console.log(JSON.stringify({ frame: label, source: kind, adapter: frame.adapter,
        size: [frame.width, frame.height], scale: frame.source_scale, crop, ...(monitor ? { monitor } : {}) }));
    } finally {
      if (watch) lines.off('line', watch);
      await invoke(page, 'capture_cancel', { captureId }).catch(() => undefined);
    }
    await assert.rejects(invoke(page, 'capture_crop', { captureId, rect: shape }));
  };
  try {
    await snapshot('A');
    if (kind === 'window') {
      target.stdin.write('next\n');
      await snapshot('B');
    }
    console.log(`PASS selected synthetic ${kind}, native crop, and capture release`);
  } finally {
    if (target.exitCode === null) {
      const exited = once(target, 'exit');
      target.stdin.end('quit\n');
      await Promise.race([exited, sleep(3_000, undefined, { ref: false })]);
      if (target.exitCode === null) target.kill();
    }
    lines.close();
  }
}

async function processTree(pid) {
  const command = `
    $tree = @([int]$env:COMPANION_NATIVE_PID)
    $entries = @(Get-CimInstance -ClassName Win32_Process)
    for ($i = 0; $i -lt $tree.Length; $i++) {
      $tree += @($entries | Where-Object ParentProcessId -EQ $tree[$i] | Select-Object -ExpandProperty ProcessId)
    }
    ConvertTo-Json -Compress -InputObject @(Get-Process -Id $tree -ErrorAction SilentlyContinue |
       Select-Object Id, ProcessName, CPU, WorkingSet64)
  `;
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...process.env, COMPANION_NATIVE_PID: String(pid) }, windowsHide: true, timeout: 8_000,
  });
  return JSON.parse(stdout);
}

async function sidecars(pid) {
  return (await processTree(pid)).filter(({ ProcessName }) => sourceMode ? /^python(?:3|w)?$/i.test(ProcessName) : ProcessName === 'companion-service')
    .map(({ Id }) => Id).sort((a, b) => a - b);
}

async function remainingProcesses(ids) {
  const command = 'ConvertTo-Json -Compress -InputObject @(Get-Process -Id ($env:COMPANION_NATIVE_PIDS.Split(",")) -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)';
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...process.env, COMPANION_NATIVE_PIDS: ids.join(',') }, windowsHide: true, timeout: 8_000,
  });
  return JSON.parse(stdout);
}

async function measure(page, pid, mode) {
  await page.js(`(() => {
    if (window.__companionNativeFrames !== undefined) return;
    window.__companionNativeFrames = 0;
    const native = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => native(time => { window.__companionNativeFrames++; callback(time); });
  })()`);
  const reading = async () => ({ processes: await processTree(pid),
    cdp: await page.js(`({ frames: window.__companionNativeFrames, time: performance.now(),
        width: screen.width, height: screen.height, scale: devicePixelRatio })`) });
  const start = await reading();
  await sleep(2_000);
  const end = await reading();
  const duration = (end.cdp.time - start.cdp.time) / 1_000;
  const initialCPU = new Map(start.processes.map(({ Id, CPU }) => [Id, CPU ?? 0]));
  const cpu = end.processes.reduce((sum, { Id, CPU }) => sum + Math.max(0, (CPU ?? 0) - (initialCPU.get(Id) ?? 0)), 0);
  const bytes = end.processes.reduce((sum, { WorkingSet64 }) => sum + WorkingSet64, 0);
  console.log(JSON.stringify({ mode, seconds: duration.toFixed(2),
    framesPerSecond: ((end.cdp.frames - start.cdp.frames) / duration).toFixed(1),
    cpuMachinePercent: (100 * cpu / duration / availableParallelism()).toFixed(2),
    workingSetMiB: (bytes / 1024 ** 2).toFixed(1), processes: end.processes.length,
    display: { width: end.cdp.width, height: end.cdp.height, scale: end.cdp.scale }, cpuModel: cpus()[0]?.model }));
}

const parent = resolve(tmpdir());
const isolated = await mkdtemp(join(parent, 'companion-native-'));
const debugPort = await localPort();
const clients = [];
const generations = [];
let launcher;
let appProcessId;
let stub;
let panel;
let focusProbe;

async function targets() {
  if (launcher && launcher.exitCode !== null) throw new LauncherExited(`application exited with status ${launcher.exitCode}`);
  const result = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(800) });
  return result.json();
}

async function windowTarget(label, match) {
  const target = await until(`${label} CDP target`, async () => (await targets()).find(match), sourceMode && !appProcessId ? 160_000 : 25_000);
  const page = await connect(target, debugPort);
  clients.push(page);
  return page;
}

async function openPanel(env) {
  appProcessId = undefined;
  launcher = sourceMode
    ? spawn(process.execPath, ['scripts/start_debug.mjs'], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] })
    : spawn(resolve(exe), [], { cwd: isolated, env, stdio: ['ignore', 'ignore', 'inherit'] });
  launcher.on('error', (error) => { console.error(String(error)); });
  panel = await windowTarget('main window', (target) => target.type === 'page' && target.title === 'Companion Lab');
  appProcessId = sourceMode ? (await processTree(launcher.pid)).find(({ ProcessName }) => ProcessName === 'companion-lab')?.Id : launcher.pid;
  assert.ok(appProcessId, 'The debug application must be owned by this test launcher.');
  if (!avatarChat && !desktopEdge && !realEdge && !desktopIdle && !desktopPaint) await waitFor(panel, 'Yoruichi profile', has(yoruichiPortrait));
}

async function waitForDesktop() {
  await until('default interactive Desktop mode', async () => {
    const state = await invoke(panel, 'desktop_diagnostics');
    return state.mode === 'desktop' && state.overlay.readiness && state.overlay.selective_input === 'configured';
  });
}

function desktopActions(overlay) {
  async function pointer(steps) {
    const timeout = steps.some(([action]) => action === 'panel_paint') ? 16_000 : 7_000;
    const { stdout } = await run(resolve(python), [join(fixtures, 'windows_desktop_life.py'), String(appProcessId),
      JSON.stringify(steps)], { windowsHide: true, timeout });
    return JSON.parse(stdout);
  }

  async function openActions() {
    const point = await until('opaque Storm silhouette point', () => overlay.js(`(() => {
      const avatar = document.querySelector('.avatar');
      const hit = avatar?.__vueParentComponent?.exposed?.silhouetteHit;
      if (!hit) return null;
      const {x, y, width, height} = avatar.querySelector('canvas').getBoundingClientRect();
      for (const vertical of [.70, .62, .78, .54, .46, .38, .30]) {
        for (const horizontal of [.5, .45, .55, .4, .6]) {
          const point = [Math.round(x + width * horizontal), Math.round(y + height * vertical)];
          if ([[0,0], [8,0], [-8,0], [0,8], [0,-8]].every(([dx, dy]) => hit(point[0] + dx, point[1] + dy))) return point;
        }
      }
      return null;
    })()`));
    await pointer([['move', ...point], ['sleep', 130], ['right']]);
    await waitFor(panel, 'native violet actions strip', has('.avatar-actions'));
    const observed = await panel.js("({ focus: document.hasFocus(), width: innerWidth, height: innerHeight, color: getComputedStyle(document.querySelector('.avatar-actions')).backgroundColor })");
    assert.deepEqual(observed, { focus: false, width: 270, height: 48, color: 'rgb(40, 35, 55)' });
    if (desktopPaint || process.env.COMPANION_TEST_ACTION_PAINT === '1') {
      const css = await panel.js(`(() => {
        const pill = document.querySelector('.avatar-actions');
        const { x, y, width, height } = pill.getBoundingClientRect();
        return { root: getComputedStyle(document.documentElement).backgroundColor,
          host: getComputedStyle(pill.parentElement).backgroundColor,
          pill: { x, y, width, height, radius: getComputedStyle(pill).borderRadius } };
      })()`);
      const { panelPaint } = await pointer([['panel_paint']]);
      const diagnosis = JSON.stringify({ ...panelPaint, css });
      assert.ok(panelPaint.client.every((size, axis) =>
        Math.abs(size - [observed.width, observed.height][axis] * panelPaint.scale) <= 1),
      `Unexpected action strip client size: ${diagnosis}`);
      assert.deepEqual(panelPaint.frame, [0, 0, 0, 0], `Unexpected action strip frame: ${diagnosis}`);
      assert.deepEqual(panelPaint.region, [0, 0, ...panelPaint.client],
        `Action strip region does not match the client: ${diagnosis}`);
      for (const edge of ['top', 'left']) {
        assert.ok(panelPaint[edge].samples >= 6, `Could not inspect the owned ${edge} edge: ${diagnosis}`);
        assert.equal(panelPaint[edge].light, 0, `Light pixels on the ${edge} edge: ${diagnosis}`);
      }
      for (const arc of ['topLeft', 'topRight', 'bottomLeft', 'bottomRight']) {
        assert.ok(panelPaint.arcs[arc] >= 3, `Missing antialiasing on the ${arc} arc: ${diagnosis}`);
      }
      console.log('PASS native action strip edges and corner passthrough', diagnosis);
    }
  }

  async function pickAction(label) {
    const point = await panel.js(`(() => {
      const buttons = [...document.querySelectorAll('.avatar-actions button')];
      const button = buttons.find(item => (item.getAttribute('aria-label') ?? item.textContent.trim()) === ${JSON.stringify(label)});
      const bounds = button?.getBoundingClientRect();
      return bounds && [bounds.x + bounds.width / 2, bounds.y + bounds.height / 2];
    })()`);
    assert.ok(point, `Missing actions button: ${label}`);
    await pointer([['panel_click', ...point]]);
  }
  return { openActions, pickAction };
}

async function verifyAvatarChat() {
  const overlay = await windowTarget('Desktop overlay', (target) => target.url.endsWith('/overlay.html'));
  await waitForDesktop();
  await checkAtelierFrame(overlay, 'Storm renders in the native overlay', [576, 512]);
  assert.equal(await panel.js(has('.main-grid, .near-avatar')), false, 'The main window must start with no chat panel.');
  const { openActions, pickAction } = desktopActions(overlay);
  const composer = '.near-avatar textarea';
  const key = async (label, code) => {
    const fields = { key: label, code: label, windowsVirtualKeyCode: code };
    await panel.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...fields });
    await panel.send('Input.dispatchKeyEvent', { type: 'keyUp', ...fields });
  };
  await openActions();
  await pickAction('Спросить');
  try {
    await waitFor(panel, 'native question editor focus', `document.hasFocus() && document.activeElement?.matches('${composer}') && outerWidth <= 420`);
  } catch (error) {
    const observed = await panel.js(`({ focus: document.hasFocus(), active: document.activeElement?.tagName,
      width: outerWidth, innerWidth, compact: ${has(composer)}, settings: ${has('.settings-group')} })`);
    throw new Error(`${error.message}: ${JSON.stringify(observed)}`);
  }
  assert.equal(await panel.js(has('.main-grid')), false);
  await panel.send('Input.insertText', { text: 'Как сравнить защиту и вес?' });
  await waitFor(panel, 'question can be sent', "document.querySelector('.near-avatar button[type=submit]')?.disabled === false");
  await key('Enter', 13);
  await until('one text-only generation', () => generations.length === 1);
  assert.deepEqual(generations[0].attachments, []);
  await waitFor(panel, 'compact editor hides after acceptance', `!${has(composer)} && !document.hasFocus()`);
  await until('answer ready without bringing up a panel', async () => (await invoke(overlay, 'overlay_snapshot')).reply_ready);
  assert.equal(await panel.js(has('.main-grid, .near-avatar')), false);

  await openActions();
  await pickAction('Читать');
  await waitFor(panel, 'full answer at the avatar', "document.querySelector('.near-avatar-answer')?.textContent.includes('+3 к защите и +2 к весу')");
  await button(panel, '.near-avatar button', 'Уточнить');
  await waitFor(panel, 'focused follow-up', `document.activeElement?.matches('${composer}')`);
  await panel.send('Input.insertText', { text: 'Черновик уточнения' });
  await key('Escape', 27);
  await waitFor(panel, 'Escape hides the question editor', `!${has(composer)} && !document.hasFocus()`);
  await openActions();
  await pickAction('Спросить');
  await waitFor(panel, 'draft restored in compact editor', `document.querySelector('${composer}')?.value === 'Черновик уточнения'`);
  assert.equal(generations.length, 1, 'Closing a draft and reading an answer must not submit a request.');
  console.log('PASS native Desktop startup, passive action strip, compact question, text-only request, answer, follow-up, and Escape draft recovery');
}

async function verifyBmChat() {
  const overlay = await windowTarget('Desktop overlay', (target) => target.url.endsWith('/overlay.html'));
  await waitForDesktop();
  const { models, route } = await invoke(panel, 'get_models', undefined, 60_000);
  assert.equal(route.backend_id, 'radxa_ssh');
  assert.equal(route.endpoint, 'http://127.0.0.1:1235/v1');
  assert.ok(models.includes('qwen3-vl-8b-instruct'));
  const preferences = await invoke(panel, 'get_settings');
  assert.equal(preferences.model_backend, 'radxa_ssh');
  assert.equal(preferences.model, 'qwen3-vl-8b-instruct');
  const { openActions, pickAction } = desktopActions(overlay);
  const composer = '.near-avatar textarea';
  const snapshot = () => invoke(overlay, 'overlay_snapshot');

  async function ask(text) {
    await waitFor(panel, 'focused BM editor', `document.hasFocus() && document.activeElement?.matches('${composer}')`);
    await panel.send('Input.insertText', { text });
    await waitFor(panel, 'BM question can be sent', "document.querySelector('.near-avatar button[type=submit]')?.disabled === false");
    const start = performance.now();
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await panel.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...enter });
    await panel.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
    await until('BM native request began', async () => (await snapshot()).question_busy === true);
    return start;
  }

  async function readReply(start) {
    await until('BM native request completed', async () => {
      const state = await snapshot();
      return state.question_busy === false && state.reply_ready === true && !state.question_retry;
    }, 140_000);
    const totalMs = Math.round(performance.now() - start);
    await openActions();
    await pickAction('Читать');
    await waitFor(panel, 'readable Russian BM answer', "/[А-Яа-яЁё]/.test(document.querySelector('.near-avatar-answer')?.textContent ?? '')");
    return { totalMs, chars: await panel.js("document.querySelector('.near-avatar-answer').textContent.length") };
  }

  await openActions();
  await pickAction('Спросить');
  const reply = await readReply(await ask('Зачем разведчику лёгкое снаряжение? Объясни коротко.'));
  await button(panel, '.near-avatar button', 'Уточнить');
  const followUp = await readReply(await ask('А если играю за танка? Ответь кратко.'));
  await button(panel, '.near-avatar button', 'Уточнить');
  await ask('Перечисли двенадцать общих советов о снаряжении для разведчика.');
  await openActions();
  await pickAction('Остановить');
  await until('cancelled BM request retained as a draft', async () => {
    const state = await snapshot();
    return state.question_busy === false && state.question_retry === true;
  });
  assert.equal(await panel.js(has('.main-grid')), false);
  console.log('PASS BM native text, follow-up and cancellation', JSON.stringify({ reply, followUp }));
}

async function verifyHomeRestart(env, { home, pinned }) {
  const exited = once(launcher, 'exit');
  await invoke(panel, 'quit_app').catch(() => undefined);
  const [code] = await Promise.race([exited, sleep(8_000, undefined, { ref: false }).then(() => {
    throw new Error('First application exit timed out during home restart probe');
  })]);
  assert.equal(code, 0);
  for (const page of clients.splice(0)) page.close();
  await openPanel(env);

  const profile = (await invoke(panel, 'get_profiles')).find(({ id }) => id === 'yoruichi');
  assert.deepEqual(profile.walk_home, home);
  assert.equal(profile.walk_pinned, true);
  assert.deepEqual(profile.pinned_anchor, pinned);
  assert.equal((await invoke(panel, 'set_window_mode', { mode: 'desktop' })).mode, 'desktop');
  const overlay = await windowTarget('restarted desktop overlay', (target) => target.url.endsWith('/overlay.html'));
  await checkAtelierFrame(overlay, 'restored Storm full frame', [512, 960]);
  const offset = await stormBase(overlay);
  const position = await until('saved native pin B after full application restart', async () => {
    const { origin, monitor: currentMonitor } = await invoke(panel, 'get_overlay_space');
    const actualBase = { x: origin.x + offset.x, y: origin.y + offset.y };
    return currentMonitor === pinned.monitor && Math.hypot(actualBase.x - pinned.x, actualBase.y - pinned.y) <= 2
      ? actualBase : null;
  });
  await invoke(panel, 'walk_overlay_action', { action: 'pin' });
  await until('pin cleared', async () => {
    const snapshot = await invoke(overlay, 'overlay_snapshot');
    return snapshot.walk.walk_pinned === false && snapshot.walk.pinned_anchor === null;
  });
  await invoke(panel, 'walk_overlay_action', { action: 'home' });
  const { size } = await invoke(panel, 'get_overlay_space');
  const stride = 668 * Math.min(size.width / 512, size.height / 960);
  const returned = await until('native return to within one stride of original home A', async () => {
    const { origin } = await invoke(panel, 'get_overlay_space');
    const actualBase = { x: origin.x + offset.x, y: origin.y + offset.y };
    return Math.abs(actualBase.y - home.y) <= 2
      && Math.abs(actualBase.x - home.x) <= stride + 2
      && Math.abs(actualBase.x - home.x) < Math.abs(position.x - home.x) - 30
      && await overlay.js("document.querySelector('.avatar__portrait')?.dataset.action === 'idle'") ? actualBase : null;
  });
  await invoke(panel, 'set_window_mode', { mode: 'panel' });
  console.log('PASS pinned B restored after restart and unpin returned toward original home A',
    JSON.stringify({ home, pinned, position, returned }));
}

try {
  if (captureKind || option === '--focus') await requireOwnCaptureSession();
  let llmPort = bmChat ? 1235 : await localPort();
  if (option === '--chat' || option === '--avatar-chat') {
    stub = spawn(resolve(python), [join(fixtures, 'mock_lm.py'), '--port', '0'], {
      cwd: root, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
    });
    stub.on('error', (error) => { console.error(String(error)); });
    let activePort;
    const lines = createInterface({ input: stub.stdout });
    lines.on('line', (line) => {
      const match = /127\.0\.0\.1:(\d+)\/v1/.exec(line);
      if (match) activePort = Number(match[1]);
      else if (line.startsWith('{')) generations.push(JSON.parse(line));
    });
    llmPort = await until('mock LM Studio listener', () => activePort);
  }

  const env = { ...process.env, COMPANION_DATA_DIR: join(isolated, 'data'), LOCAL_LLM_PORT: String(llmPort),
    LM_API_TOKEN: '', WEBVIEW2_USER_DATA_FOLDER: join(isolated, 'webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${debugPort}` };
  if (autoGame) env.COMPANION_GAME_TEST_FIXTURE = '1';
  if (bmChat) {
    env.COMPANION_AFFINITY_MODE = 'off';
    delete env.BM_API_TOKEN;
  }
  delete env.WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER;
  await openPanel(env);
  if (bmChat) {
    await verifyBmChat();
  } else if (avatarChat) {
    await verifyAvatarChat();
  } else if (desktopIdle) {
    await waitForDesktop();
    await verifyDesktopIdle({ panel, invoke, windowTarget, until, setMotionPreference, chooseFraming, button });
  } else if (realEdge) {
    await waitForDesktop();
    const overlay = await windowTarget('the native edge overlay', (target) => target.url.endsWith('/overlay.html'));
    await setMotionPreference(overlay, 'no-preference');
    await verifyRealEdge({ panel, overlay, python: resolve(python), fixtures, root, appProcessId, invoke, until });
  } else if (desktopEdge || desktopPaint) {
    const overlay = await windowTarget('Desktop overlay', (target) => target.url.endsWith('/overlay.html'));
    await waitForDesktop();
    const { openActions, pickAction } = desktopActions(overlay);
    await openActions();
    await pickAction('Настройки');
    if (desktopEdge) {
      await verifyDesktopEdge({ panel, python: resolve(python), fixtures, root, appProcessId, invoke, windowTarget,
        chooseFraming, button, checkAtelierFrame, setMotionPreference, until });
    } else {
      const close = '[aria-label="Закрыть настройки приложения"]';
      await waitFor(panel, 'settings appeared', has(close));
      await panel.js(`document.querySelector(${JSON.stringify(close)}).click()`);
      await waitFor(panel, 'settings dismissed', `!${has(close)}`);
      await openActions();
    }
  } else {
  const cast = await panel.js("[...document.querySelectorAll('.cast button')].map(button => button.textContent.trim())");
  assert.ok(cast.length === 0 || cast.length === 1 && cast[0] === 'Йоруичи');
  const profiles = await invoke(panel, 'get_profiles');
  assert.equal(profiles.length, 5);
  assert.equal(profiles.find(({ id }) => id === 'yoruichi').look, 'storm');
  assert.equal(profiles.find(({ id }) => id === 'mira').view, '3d');
  console.log('PASS Yoruichi-only selection, default Storm look and five preserved profiles');
  if (checkAtelier) {
    const { product } = await panel.send('Browser.getVersion');
    await setMotionPreference(panel, 'no-preference');
    await checkAtelierFrame(panel, 'Storm torso frame', [576, 512]);
    await chooseFraming(panel, 'head');
    await checkAtelierFrame(panel, 'Storm head frame', [448, 448]);
    await chooseFraming(panel, 'full');
    await checkAtelierFrame(panel, 'Storm full frame', [512, 960]);
    await button(panel, '.stage-actions button', 'Поздороваться');
    await checkAtelierFrame(panel, 'Storm gesture remains in full view', [512, 960]);
    await setMotionPreference(panel, 'reduce');
    await checkAtelierFrame(panel, 'Storm full still with reduced motion', [512, 960], 'image', /\.png$/);
    await setMotionPreference(panel, 'no-preference');
    await chooseFraming(panel, 'torso');
    await checkAtelierFrame(panel, 'Storm torso motion restored', [576, 512]);
    console.log(`PASS Storm head, torso and full, persisted framing, greeting and reduced motion (${product})`);
  }
  const serviceIds = option === '--system-close' ? await sidecars(appProcessId) : [];
  if (option === '--system-close') assert.ok(serviceIds.length, 'Expected a running packaged service');
  if (captureKind) await verifyCapture(panel, captureKind, appProcessId);
  if (gameFixture) await verifyGameSession(panel);

  if (stub) {
    const snapshot = await invoke(panel, 'get_persona', { character: 'yoruichi' });
    assert.equal(snapshot.persona.id, 'yoruichi');
    const draft = { ...snapshot.persona, persona: 'Держись спокойно. Проверяй цифры. Учитывай интересы отряда.' };
    const raw = JSON.stringify(draft);
    const preview = await invoke(panel, 'preview_persona', { character: 'yoruichi', mode: 'work', raw });
    assert.ok(preview.system.includes(draft.persona));
    assert.equal((await invoke(panel, 'get_persona', { character: 'yoruichi' })).revision, snapshot.revision);
    const saved = await invoke(panel, 'save_persona', { character: 'yoruichi', revision: snapshot.revision, raw });
    assert.ok(saved.revision > snapshot.revision);
    await assert.rejects(() => invoke(panel, 'save_persona', { character: 'yoruichi', revision: snapshot.revision, raw }));
    const reset = await invoke(panel, 'reset_persona', { character: 'yoruichi', revision: saved.revision });
    assert.equal(reset.persona.persona, snapshot.persona.persona);
    console.log('PASS Persona Studio IPC, preview without writes, revision conflict and reset');
    await verifyEmotions(panel);
    await waitFor(panel, 'fixture model', "document.querySelector('.model-controls select')?.value === 'fixture-vision'");
    await attachCard(panel, 'card-a.png', 1);
    await attachCard(panel, 'card-b.png', 2);
    assert.equal(generations.length, 0);
    await submit(panel, 'Сравни защиту и вес');
    await waitFor(panel, 'completed answer', has('.reactions'));
    assert.match(await read(panel, '.assistant-message p'), /\+3 к защите и \+2 к весу/);
    await until('model image receipt', () => generations.length === 1);
    assert.deepEqual(generations[0].attachments, [
      { width: 400, height: 192, control_frame: false }, { width: 400, height: 192, control_frame: false },
    ]);
    await button(panel, '.reactions button', 'Мне приятно');
    await waitFor(panel, 'feedback acknowledged without score change', `(() => {
      const like = [...document.querySelectorAll('.reactions button')].find((item) => item.textContent.trim() === 'Мне приятно');
      return like?.getAttribute('aria-pressed') === 'true' && document.querySelector('.bond progress')?.value === 10;
    })()`);
    console.log('PASS two UI-confirmed crops, Cyrillic streaming and score-neutral feedback');

    await button(panel, '.topbar button', 'Настройки');
    await button(panel, '.settings-group button', 'Реплики');
    await waitFor(panel, 'short replies enabled', "[...document.querySelectorAll('.settings-group button')].some(b => b.textContent.trim() === 'Реплики' && b.getAttribute('aria-pressed') === 'true')");
    await waitFor(panel, 'close settings', `(() => {
      const close = document.querySelector('[aria-label="Закрыть настройки приложения"]');
      if (!close) return false;
      close.click();
      return true;
    })()`);
    const demoOverlay = demoDirectory ? await prepareDemo(panel) : null;
    await attachCard(panel, 'card-a.png', 1);
    await attachCard(panel, 'card-b.png', 2);
    const bubble = await windowTarget('the native reply window', (target) => target.url.endsWith('/utterance.html'));
    const question = 'Сравни защиту и вес для рабочего стола';
    await panel.js(`(() => {
      const input = document.querySelector('.composer textarea');
      input.value = ${JSON.stringify(question)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    if (demoOverlay) {
      focusProbe = startFocusProbe(appProcessId);
      await focusProbe.read('baseline');
    }
    await button(panel, '.composer button', 'Спросить и вернуться к героине');
    const expectedCaption = "document.querySelector('.bubble:not([hidden]) .caption')?.textContent === 'Защита выросла на 3 пункта, а вес — на 2 единицы.'";
    await waitFor(bubble, 'finished short native reply only', expectedCaption);
    assert.equal((await invoke(panel, 'desktop_diagnostics')).mode, demoOverlay ? 'desktop' : 'observe');
    await until('two generations after two explicit questions', () => generations.length === 2);
    assert.deepEqual(generations[1].attachments, generations[0].attachments);
    if (demoOverlay) {
      const side = await bubble.js("document.querySelector('.bubble:not([hidden])').dataset.tail");
      focusProbe.caption(side);
      const input = await focusProbe.read('caption');
      await focusProbe.close();
      focusProbe = undefined;
      await saveDemoFrame('Запрошенный совет', panel, demoOverlay, bubble, input);
      const match = async () => (await invoke(panel, 'get_companion_state', { character: 'yoruichi' })).match;
      await button(panel, '.topbar button', 'Настройки');
      await button(panel, '.settings-group button', 'Победа');
      const outcome = await until('one recorded outcome', async () => {
        const current = await match();
        return current?.outcome === 'win' && current.event_id && current;
      });
      assert.equal(await bubble.js(expectedCaption), true);
      await saveDemoFrame('Победа отмечена', panel, demoOverlay, bubble, { event: outcome.event_id });
      await button(panel, '.settings-group button', 'Победа');
      await waitFor(panel, 'repeated result settled', `[...document.querySelectorAll('.settings-group button')]
        .some(b => b.textContent.trim() === 'Победа' && !b.disabled)`);
      assert.deepEqual(await match(), outcome);
      assert.equal(await bubble.js(expectedCaption), true);
      assert.equal(generations.length, 2);
      await saveDemoFrame('Повтор результата не создал событие', panel, demoOverlay, bubble, { event: outcome.event_id });
      console.log('PASS native requested reply retained through a win and its replay, guarded input:', JSON.stringify(input));
      await waitFor(panel, 'settings dismissed before reopening the panel', `(() => {
        const close = document.querySelector('[aria-label="Закрыть настройки приложения"]');
        if (!close) return false;
        close.click();
        return true;
      })()`);
    }
    await invoke(panel, 'set_window_mode', { mode: 'panel' });
    await waitFor(panel, 'full answer stayed in the chat', "document.querySelector('.exchange:last-child .assistant-message p')?.textContent.includes('Полный разбор остаётся в диалоге.')");
    if (demoOverlay) await chooseFraming(panel, 'torso');
    console.log('PASS accepted two-image request returned to the overlay with only the short reply and no summary request');
  }

  if (option === '--performance') {
    await measure(panel, appProcessId, '2D');
  }
  if (option === '--walk') {
    const anchors = await verifyWalking(panel);
    await verifyHomeRestart(env, anchors);
  }
  if (option === '--walk-delivery') {
    const looks = process.env.COMPANION_TEST_WALK_LOOKS?.split(',');
    assert.ok(!looks || looks.every((look) => ['storm', 'yoruichi', 'yoruichi_cat'].includes(look)), 'Unknown delivered look');
    await verifyWalkingDelivery({ panel, root, invoke, windowTarget, chooseFraming, button, setMotionPreference, until, looks });
  }
  if (option === '--utterance') await verifyUtterance(panel);
  if (option === '--desktop-focus') await verifyDesktopFocus(panel);
  if (option === '--desktop-life') await verifyDesktopLife(panel);
  let baseline;
  if (option === '--focus') {
    focusProbe = startFocusProbe(appProcessId);
    baseline = await focusProbe.read('baseline');
    console.log('PASS native overlay input baseline:', JSON.stringify(baseline));
  }
  let overlay;
  for (let cycle = 0; cycle < 10; cycle++) {
    if (cycle === 0 && focusProbe) {
      const mode = await invoke(panel, 'set_window_mode', { mode: 'observe' });
      assert.equal(mode.mode, 'observe');
    } else {
      await button(panel, '.topbar button', 'Наблюдение');
    }
    overlay ??= await windowTarget('overlay window', (target) => target.type === 'page' && target.url.endsWith('/overlay.html'));
    await waitFor(overlay, '2D observation render', has(`.overlay ${yoruichiPortrait}`));
    assert.equal(await overlay.js(has('button, header, .compact-line')), false);
    if (cycle === 0) {
      if (checkAtelier) {
        await setMotionPreference(overlay, 'no-preference');
        const dimensions = option === '--walk' ? [512, 960] : [576, 512];
        await checkAtelierFrame(overlay, 'Storm frame in the observation WebView', dimensions);
        console.log('PASS Storm PNG playback in the observation WebView');
      }
      if (focusProbe) {
        focusProbe.observe();
        const observed = await focusProbe.read('observe');
        assert.equal(observed.target_hwnd, baseline.target_hwnd);
        assert.equal(observed.overlay_hwnd, baseline.overlay_hwnd);
        console.log('PASS native overlay input:', JSON.stringify(observed));
        await focusProbe.close();
        focusProbe = undefined;
      }
      await invoke(panel, 'set_window_mode', { mode: 'hidden' });
      await waitFor(overlay, 'hidden overlay renderer stopped', `!${has('.avatar')}`);
      await waitFor(panel, 'hidden panel renderer stopped', `!${has('.avatar')}`);
      if (option === '--performance') await measure(panel, appProcessId, 'hidden');
    }
    await invoke(panel, 'set_window_mode', { mode: 'panel' });
    await waitFor(panel, 'panel reopened', has(yoruichiPortrait));
    await waitFor(overlay, 'overlay render stopped', `!${has('.avatar')}`);
  }
  console.log('PASS ten observation / panel cycles and a hidden transition, including renderer shutdown');
  }

  const exited = once(launcher, 'exit');
  if (option === '--system-close') {
    assert.deepEqual(await sidecars(appProcessId), serviceIds, 'Sidecar processes changed during mode cycles');
    await run(resolve(python), [join(fixtures, 'windows_native.py'), 'close', String(appProcessId)], {
      windowsHide: true, timeout: 8_000,
    });
  } else {
    await invoke(panel, 'quit_app').catch(() => undefined);
  }
  const [code] = await Promise.race([exited, sleep(8_000, undefined, { ref: false }).then(() => {
    throw new Error('Application exit timed out');
  })]);
  assert.equal(code, 0);
  if (option === '--system-close') {
    await until('sidecar shutdown', async () => (await remainingProcesses(serviceIds)).length === 0, 5_000);
    console.log('PASS sidecar process IDs stayed stable and all exited after WM_CLOSE');
  }
  console.log('PASS normal application exit');
} finally {
  await focusProbe?.close();
  if (launcher && launcher.exitCode === null && panel) {
    const exited = once(launcher, 'exit');
    await invoke(panel, 'quit_app').catch(() => undefined);
    await Promise.race([exited, sleep(8_000, undefined, { ref: false })]);
  }
  for (const page of clients) page.close();
  if (launcher && launcher.exitCode === null) {
    if (sourceMode) await run('taskkill.exe', ['/PID', String(launcher.pid), '/T', '/F'], { windowsHide: true }).catch(() => undefined);
    else launcher.kill();
  }
  if (stub && stub.exitCode === null) stub.kill();
  const child = relative(parent, isolated);
  if (child.startsWith('companion-native-') && !child.includes('\\') && !child.includes('/')) {
    await rm(isolated, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((error) => console.error(String(error)));
  }
}
