import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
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
if (process.platform !== 'win32' || !exe || (option && !['--chat', '--performance', '--focus', '--system-close'].includes(option))) {
  throw new Error('Usage on Windows: node tests/fixtures/windows-smoke.mjs path/to/companion-lab.exe [--chat | --performance | --focus | --system-close] [python.exe]');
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
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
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

  async function send(method, params = {}) {
    const next = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        callbacks.delete(next);
        reject(new Error(`${method} timed out`));
      }, 4_000);
      callbacks.set(next, { resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); } });
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  }

  async function js(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }

  return { send, js, close: () => socket.close() };
}

const has = (selector) => `Boolean(document.querySelector(${JSON.stringify(selector)}))`;
const rendered = (selector) => `document.querySelector(${JSON.stringify(selector)})?.textContent?.trim()`;
const read = (page, selector) => page.js(rendered(selector));
const waitFor = (page, label, predicate) => until(label, () => page.js(predicate));
const miraPortrait = 'img.avatar__portrait[aria-label="Мира"]';

async function checkAtelierFrame(page, label, filename) {
  await waitFor(page, label, `(() => {
    const image = document.querySelector(${JSON.stringify(miraPortrait)});
    if (!image?.complete || image.naturalWidth !== 576 || image.naturalHeight !== 512) return false;
    const url = new URL(image.currentSrc);
    return url.origin === location.origin && new RegExp(${JSON.stringify(filename.source)}).test(url.pathname);
  })()`);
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

async function invoke(page, command, argument) {
  return page.js(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(argument ?? {})})`);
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

try {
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
  launcher = spawn(resolve(exe), [], { cwd: isolated, env, stdio: ['ignore', 'ignore', 'inherit'] });
  launcher.on('error', (error) => { console.error(String(error)); });
  panel = await windowTarget('main window', (target) => target.type === 'page' && target.title === 'Companion Lab');
  await waitFor(panel, 'character profiles', "document.querySelectorAll('.cast button').length >= 3");
  const cast = await panel.js("[...document.querySelectorAll('.cast button')].map(button => button.textContent.trim())");
  assert.deepEqual(cast.slice(0, 3), ['Ника', 'Рин', 'Мира']);
  if (checkAtelier) {
    assert.deepEqual(cast.slice(3), ['Йоруичи', 'Блэр']);
    await button(panel, '.cast button', 'Блэр');
    await waitFor(panel, 'Blair static Atelier portrait', `(() => {
      const image = document.querySelector('.avatar__portrait[aria-label="Блэр"]');
      return image?.complete && image.naturalWidth > 0 && image.currentSrc.includes('blair_human-');
    })()`);
    const changed = await invoke(panel, 'update_profile', { character: 'yoruichi', changes: { look: 'storm' } });
    assert.equal(changed.look, 'storm');
    const profiles = await invoke(panel, 'get_profiles');
    assert.equal(profiles.find(({ id }) => id === 'yoruichi').look, 'storm');
    assert.equal(profiles.find(({ id }) => id === 'blair').look, 'blair');
    console.log('PASS Yoruichi and Blair profiles, independent look settings and static Blair portrait');
  }
  await button(panel, '.cast button', 'Мира');
  await button(panel, '.segment button', '2D');
  await waitFor(panel, 'Mira portrait', has('.avatar__portrait[aria-label="Мира"]'));
  await until('persisted Mira 2D profile', async () => {
    const profiles = await invoke(panel, 'get_profiles');
    return profiles.some((profile) => profile.id === 'mira' && profile.view === '2d');
  });
  assert.equal((await invoke(panel, 'get_settings')).character, 'mira');
  console.log('PASS main window, service IPC, character profiles, saved Mira portrait');
  if (checkAtelier) {
    const { product } = await panel.send('Browser.getVersion');
    await setMotionPreference(panel, 'no-preference');
    await checkAtelierFrame(panel, 'Atelier idle WebP', /\/idle-[^/]+\.webp$/);
    await panel.js(`document.querySelector(${JSON.stringify(miraPortrait)})
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
    await checkAtelierFrame(panel, 'Atelier greeting WebP', /\/wave-[^/]+\.webp$/);
    await checkAtelierFrame(panel, 'Atelier return to idle', /\/idle-[^/]+\.webp$/);
    await setMotionPreference(panel, 'reduce');
    await checkAtelierFrame(panel, 'Atelier static PNG with reduced motion', /\/mira-[^/]+\.png$/);
    await setMotionPreference(panel, 'no-preference');
    await button(panel, '.segment button', '3D');
    const view = await waitFor(panel, 'Atelier 3D or portrait fallback', `(() => {
      const canvas = document.querySelector('.avatar__canvas canvas');
      if (canvas?.width && canvas.height && canvas.getContext('webgl2')) return 'WebGL2';
      if (document.querySelector('.stage-message')?.textContent.includes('WebGL 2 недоступен')) return 'portrait fallback';
      return false;
    })()`);
    await button(panel, '.segment button', '2D');
    await checkAtelierFrame(panel, 'Atelier 2D restored', /\/idle-[^/]+\.webp$/);
    console.log(`PASS Atelier idle, greeting, reduced motion, and 3D switch (${view}; ${product})`);
  }
  const serviceIds = option === '--system-close' ? await sidecars(launcher.pid) : [];
  if (option === '--system-close') assert.ok(serviceIds.length, 'Expected a running packaged service');

  if (stub) {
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
    await waitFor(panel, 'feedback applied', "document.querySelector('.bond progress')?.value === 15");
    await button(panel, '.cast button', 'Рин');
    await waitFor(panel, 'fresh Rin chat', has('.empty-chat'));
    await button(panel, '.cast button', 'Мира');
    await waitFor(panel, 'Mira chat restored', has('.reactions'));
    console.log('PASS two UI-confirmed crops, Cyrillic streaming, feedback, separate conversations');
  }

  if (option === '--performance') {
    await measure(panel, launcher.pid, '2D');
    await button(panel, '.segment button', '3D');
    await waitFor(panel, '3D renderer or fallback', `${has('.avatar__canvas canvas')} || ${has('.stage-message')}`);
    if (await panel.js(has('.avatar__canvas canvas'))) await measure(panel, launcher.pid, '3D');
    else console.log('3D unavailable; portrait fallback visible');
    await button(panel, '.segment button', '2D');
    await waitFor(panel, '2D portrait after measurement', has('.avatar__portrait[aria-label="Мира"]'));
  }

  let overlay;
  for (let cycle = 0; cycle < 10; cycle++) {
    await button(panel, '.topbar button', 'Компактно');
    overlay ??= await windowTarget('overlay window', (target) => target.type === 'page' && target.url.endsWith('/overlay.html'));
    await waitFor(overlay, 'compact 2D render', has('.compact .avatar__portrait[aria-label="Мира"]'));
    if (cycle === 0) {
      if (checkAtelier) {
        await setMotionPreference(overlay, 'no-preference');
        await checkAtelierFrame(overlay, 'Atelier compact idle WebP', /\/idle-[^/]+\.webp$/);
        console.log('PASS Atelier animated WebP in the compact WebView');
      }
      if (option === '--focus') {
        const { stdout } = await run(resolve(python), [join(fixtures, 'windows_native.py'), 'focus', String(launcher.pid)], {
          windowsHide: true, timeout: 8_000,
        });
        console.log('PASS native overlay input:', stdout.trim());
      }
      await invoke(panel, 'set_window_mode', { mode: 'hidden' });
      await waitFor(overlay, 'hidden overlay renderer stopped', `!${has('.avatar')}`);
      await waitFor(panel, 'hidden panel renderer stopped', `!${has('.avatar')}`);
      if (option === '--performance') await measure(panel, launcher.pid, 'hidden');
    }
    await invoke(overlay, 'overlay_open_panel');
    await waitFor(panel, 'panel reopened', has('.avatar__portrait[aria-label="Мира"]'));
    await waitFor(overlay, 'overlay render stopped', `!${has('.avatar')}`);
  }
  console.log('PASS ten compact / panel cycles and a hidden transition, overlay IPC and release of its DOM renderer');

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
  for (const page of clients) page.close();
  if (launcher && launcher.exitCode === null) launcher.kill();
  if (stub && stub.exitCode === null) stub.kill();
  const child = relative(parent, isolated);
  if (child.startsWith('companion-native-') && !child.includes('\\') && !child.includes('/')) {
    await rm(isolated, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((error) => console.error(String(error)));
  }
}
