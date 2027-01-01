import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { availableParallelism, cpus, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const fixtures = dirname(fileURLToPath(import.meta.url));
const root = resolve(fixtures, '..', '..');
const [exe, option, python = join(root, '.venv', 'Scripts', 'python.exe')] = process.argv.slice(2);
const checkAtelier = process.env.COMPANION_TEST_ATELIER === '1';
const captureKind = option === '--capture-window' ? 'window' : option === '--capture-display' ? 'display' : undefined;
if (process.platform !== 'win32' || !exe || (option && !captureKind && !['--chat', '--performance', '--focus', '--system-close', '--walk'].includes(option))) {
  throw new Error('Usage on Windows: node tests/fixtures/windows-smoke.mjs path/to/companion-lab.exe [--chat | --performance | --focus | --walk | --system-close | --capture-window | --capture-display] [python.exe]');
}

async function until(label, sample, limit = 20_000) {
  const end = Date.now() + limit;
  let latest;
  while (Date.now() < end) {
    try {
      const result = await sample();
      if (result) return result;
    } catch (error) { latest = String(error); }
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
  await until('native desktop input region', async () => {
    const diagnostics = await invoke(panel, 'desktop_diagnostics');
    return diagnostics.overlay.selective_input === 'configured';
  });
  const mask = await until('native desktop silhouette and transparent corners', async () => {
    const result = await run(resolve(python), [join(fixtures, 'windows_native.py'), 'shape', String(launcher.pid)],
      { windowsHide: true, timeout: 5000 });
    return JSON.parse(result.stdout.trim());
  });
  assert.deepEqual(mask, { visible_hit: true, transparent_passthrough: true });
  console.log('PASS Win32 silhouette hit and a transparent corner in Desktop mode');
  const home = (await profile()).walk_home;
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
  await action('pin');
  await until('saved pin', async () => (await profile()).walk_pinned);
  await action('walk').catch(() => undefined);
  assert.deepEqual(await stable(), stopped);
  assert.equal((await profile()).score, 10);
  await invoke(panel, 'set_window_mode', { mode: 'panel' });
  console.log('PASS native walking, home, stop, pinned anchor and no relationship changes', JSON.stringify({
    start: first, end, returned, stopped, home, work: native.work, scale: native.scale,
  }));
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
  return (await processTree(pid)).filter(({ ProcessName }) => ProcessName === 'companion-service')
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
let stub;
let panel;
let focusProbe;

async function targets() {
  if (launcher && launcher.exitCode !== null) throw new Error(`application exited with status ${launcher.exitCode}`);
  const result = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(800) });
  return result.json();
}

async function windowTarget(label, match) {
  const target = await until(`${label} CDP target`, async () => (await targets()).find(match), 25_000);
  const page = await connect(target, debugPort);
  clients.push(page);
  return page;
}

async function openPanel(env) {
  launcher = spawn(resolve(exe), [], { cwd: isolated, env, stdio: ['ignore', 'ignore', 'inherit'] });
  launcher.on('error', (error) => { console.error(String(error)); });
  panel = await windowTarget('main window', (target) => target.type === 'page' && target.title === 'Companion Lab');
  await waitFor(panel, 'Yoruichi profile', has(yoruichiPortrait));
}

async function verifyHomeRestart(env) {
  const { monitor, work } = await invoke(panel, 'get_overlay_space');
  const home = { monitor, x: Math.floor(work.width / 2), y: Math.floor(work.height * 0.7) };
  const changes = { walk_home: home, walk_pinned: true, overlay_drag: false };
  const saved = await invoke(panel, 'update_profile', { character: 'yoruichi', changes });
  assert.deepEqual(saved.walk_home, home);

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
  assert.equal(profile.overlay_drag, false);
  assert.equal((await invoke(panel, 'set_window_mode', { mode: 'desktop' })).mode, 'desktop');
  const overlay = await windowTarget('restarted desktop overlay', (target) => target.url.endsWith('/overlay.html'));
  await checkAtelierFrame(overlay, 'restored Storm full frame', [512, 960]);
  const offset = await overlay.js(`(() => {
    const rect = document.querySelector('.avatar__portrait').getBoundingClientRect();
    const scale = Math.min(rect.width / 512, rect.height / 960);
    return { x: rect.left + rect.width / 2, y: rect.bottom - (960 - 954) * scale };
  })()`);
  const position = await until('saved native home after full application restart', async () => {
    const { origin, monitor: currentMonitor } = await invoke(panel, 'get_overlay_space');
    const actualBase = { x: origin.x + offset.x, y: origin.y + offset.y };
    return currentMonitor === home.monitor && Math.abs(actualBase.x - home.x) <= 1
      && Math.abs(actualBase.y - home.y) <= 1 ? actualBase : null;
  });
  await invoke(panel, 'set_window_mode', { mode: 'panel' });
  console.log('PASS saved home restored after full application restart', JSON.stringify({ home, position }));
}

try {
  if (captureKind || option === '--focus') await requireOwnCaptureSession();
  let llmPort = await localPort();
  if (option === '--chat') {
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
  delete env.WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER;
  await openPanel(env);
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
  const serviceIds = option === '--system-close' ? await sidecars(launcher.pid) : [];
  if (option === '--system-close') assert.ok(serviceIds.length, 'Expected a running packaged service');
  if (captureKind) await verifyCapture(panel, captureKind, launcher.pid);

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
  }

  if (option === '--performance') {
    await measure(panel, launcher.pid, '2D');
  }
  if (option === '--walk') {
    await verifyWalking(panel);
    await verifyHomeRestart(env);
  }
  let baseline;
  if (option === '--focus') {
    focusProbe = startFocusProbe(launcher.pid);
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
      if (option === '--performance') await measure(panel, launcher.pid, 'hidden');
    }
    await invoke(panel, 'set_window_mode', { mode: 'panel' });
    await waitFor(panel, 'panel reopened', has(yoruichiPortrait));
    await waitFor(overlay, 'overlay render stopped', `!${has('.avatar')}`);
  }
  console.log('PASS ten observation / panel cycles and a hidden transition, including renderer shutdown');

  const exited = once(launcher, 'exit');
  if (option === '--system-close') {
    assert.deepEqual(await sidecars(launcher.pid), serviceIds, 'Sidecar processes changed during mode cycles');
    await run(resolve(python), [join(fixtures, 'windows_native.py'), 'close', String(launcher.pid)], {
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
  if (launcher && launcher.exitCode === null) launcher.kill();
  if (stub && stub.exitCode === null) stub.kill();
  const child = relative(parent, isolated);
  if (child.startsWith('companion-native-') && !child.includes('\\') && !child.includes('/')) {
    await rm(isolated, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((error) => console.error(String(error)));
  }
}
