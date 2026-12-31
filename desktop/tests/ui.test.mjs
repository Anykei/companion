import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve, dirname, extname, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const dist = resolve(root, 'desktop/dist');
const characters = JSON.parse(await readFile(resolve(root, 'characters.json'), 'utf8'));
const fixture = (name) => resolve(root, 'tests/fixtures', name);
const types = {
  '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp', '.html': 'text/html',
};

function tauriMock({ people, motion, capture }) {
  let serial = 0;
  let current;
  const callbacks = new Map();
  const subscriptions = new Map();
  const requests = [];
  const reactions = [];
  const captures = { sources: [], started: [], delivered: [], crops: [], cancelled: [] };
  let releaseCapture;
  const sampleImage = (width, height, type) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const paint = canvas.getContext('2d');
    paint.fillStyle = '#146aaf';
    paint.fillRect(0, 0, width, height);
    return canvas.toDataURL(type);
  };
  const settings = { character: 'nika', model: 'fixture-vision', overlay_scale: 1, shortcut: '' };
  const overlay = { name: 'Мира', view: '2d', mood: 'idle', text: 'Текст только для панели', scale: 1.25, interactive: true,
    mode: 'observe', avatar: { id: 'mira', hair: '#ebcca7', eyes: '#488273', outfit: '#287465', style: 'fantasy',
      accessory: true, motion, level: 1 } };
  const profiles = people.map((person) => ({ id: person.id, look: person.id, name: person.name,
    view: person.id === 'yoruichi' ? '3d' : '2d', score: 10, level: 1,
    stage: 'Знакомство', auto: true, romance: false, accessory: true, motion,
    tone: 'balanced', detail: 'balanced', address: '', notes: '',
    hair: '#372f40', eyes: '#aa6129', style: 'classic', outfit: '#ded9cf' }));
  const emit = (event, payload) => {
    for (const id of subscriptions.get(event) || []) callbacks.get(id)?.({ event, payload });
  };
  window.__companionTest = { profiles, requests, reactions, emit, overlayReady: false, overlay, captures,
    finishCapture: () => releaseCapture?.() };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_, id) => callbacks.delete(id) };
  window.__TAURI_INTERNALS__ = {
    transformCallback(callback) { callbacks.set(++serial, callback); return serial; },
    unregisterCallback(id) { callbacks.delete(id); },
    async invoke(command, args) {
      switch (command) {
        case 'plugin:event|listen': {
          const ids = subscriptions.get(args.event) || [];
          subscriptions.set(args.event, [...ids, args.handler]);
          return args.handler;
        }
        case 'plugin:event|unlisten': return;
        case 'get_characters': return people;
        case 'get_profiles': return profiles;
        case 'update_profile': {
          const index = profiles.findIndex(({ id }) => id === args.character);
          profiles[index] = { ...profiles[index], ...args.changes };
          return profiles[index];
        }
        case 'get_settings': return { ...settings };
        case 'update_settings': Object.assign(settings, args.changes); return { ...settings };
        case 'get_models': return { models: ['fixture-vision'] };
        case 'get_model_capability': return { vision: 'supported' };
        case 'desktop_diagnostics': return { os: 'test', session: 'browser', mode: 'panel', click_through: true,
          capture_available: Boolean(capture), capture_window: Boolean(capture), capture_display: Boolean(capture),
          capture_requires_source: capture === 'chooser', capture_may_save_file: false, shortcut: null, capture_detail: '', shortcut_detail: '',
          service_ready: true, service_error: null };
        case 'capture_sources': {
          captures.sources.push(args);
          return [{ id: 'fixture-source', label: 'Синтетический источник' }];
        }
        case 'capture_once': {
          captures.started.push(args);
          if (capture === 'chooser' && captures.started.length === 1) {
            await new Promise((resolve) => { releaseCapture = resolve; });
          }
          captures.delivered.push(args.captureId);
          return { capture_id: args.captureId, source: args.source, width: 600, height: 300, adapter: 'Имитация захвата',
            source_scale: 1.5, preview_data_url: sampleImage(150, 75, 'image/jpeg') };
        }
        case 'capture_crop': {
          captures.crops.push(args);
          const { width, height } = args.rect;
          const url = sampleImage(width, height, 'image/png');
          return { width, height, url, bytes: atob(url.split(',')[1]).length };
        }
        case 'capture_cancel': captures.cancelled.push(args.captureId); return;
        case 'publish_overlay': window.__companionTest.overlay = args.state; return;
        case 'overlay_snapshot': return overlay;
        case 'overlay_ready': window.__companionTest.overlayReady = true; return;
        case 'react_profile': {
          reactions.push(args.reaction);
          const profile = profiles.find(({ id }) => id === args.character);
          return { ...profile, score: profile.score + 5 };
        }
        case 'chat_start': {
          requests.push(args.request);
          const request_id = args.request.request_id;
          const callback = callbacks.get(args.onEvent.id);
          let index = 0;
          const channel = (event) => callback({ index: index++, message: { request_id, ...event } });
          const question = args.request.messages.at(-1).content;
          if (question === 'Ждать и отменить' || question === 'Прервать поток') {
            if (question === 'Прервать поток') channel({ delta: 'Первый фрагмент' });
            await new Promise((resolve) => {
              current = () => { channel({ cancelled: true }); resolve(); };
            });
            channel({ delta: 'Устаревший фрагмент' });
          } else {
            channel({ delta: 'Защита +3' });
            await new Promise((resolve) => setTimeout(resolve, 40));
            channel({ delta: ', вес +2.' });
            channel({ done: true });
          }
          callback({ index, end: true });
          return;
        }
        case 'chat_cancel': current?.(); current = undefined; return;
        default: throw new Error(`Unexpected IPC command: ${command}`);
      }
    },
  };
}

async function browserFixture(t, path = '/', { motion = false, reducedMotion = 'no-preference', capture } = {}) {
  const server = createServer(async (req, res) => {
    const path = resolve(dist, `.${req.url === '/' ? '/index.html' : req.url}`);
    if (!path.startsWith(dist + sep)) { res.writeHead(404).end(); return; }
    try {
      const body = await readFile(path);
      res.writeHead(200, { 'Content-Type': types[extname(path)] }).end(body);
    }
    catch { res.writeHead(404).end(); }
  });
  t.after(() => server.close());
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const channel = process.env.COMPANION_TEST_BROWSER;
  const browser = await chromium.launch(channel ? { channel } : {});
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1120, height: 780 }, reducedMotion, deviceScaleFactor: capture ? 1.5 : 1 });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error));
  await page.addInitScript(tauriMock, { people: characters, motion, capture });
  await page.goto(`http://127.0.0.1:${server.address().port}${path}`);
  if (path === '/') await page.getByRole('heading', { name: 'Ника', exact: true }).waitFor();
  return { page, errors };
}

async function checkBundledPortrait(page, name, filename, contentType, dimensions = { width: 576, height: 512 }) {
  const asset = await page.waitForFunction(({ name, filename }) => {
    const portrait = [...document.querySelectorAll('img.avatar__portrait')]
      .find((element) => element.alt === name);
    if (!portrait?.complete || !portrait.naturalWidth || !portrait.currentSrc) return null;
    const { pathname, origin } = new URL(portrait.currentSrc);
    if (origin !== location.origin || !new RegExp(filename).test(pathname)) return null;
    return { url: portrait.currentSrc, width: portrait.naturalWidth, height: portrait.naturalHeight };
  }, { name, filename: filename.source });
  const { url, width, height } = await asset.jsonValue();
  assert.deepEqual({ width, height }, dimensions);
  const response = await page.request.get(url);
  assert.ok(response.ok());
  assert.equal(response.headers()['content-type'], contentType);
}

async function crop(page, path) {
  await page.locator('input[type="file"]').setInputFiles(path);
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Выбрать весь кадр' }).click();
  for (const [label, value] of [['Слева', 60], ['Сверху', 54], ['Ширина', 400], ['Высота', 192]]) {
    const field = dialog.getByRole('spinbutton', { name: label });
    await field.fill(String(value));
    await field.press('Tab');
  }
  await dialog.getByRole('button', { name: 'Предпросмотр фрагмента' }).click();
  await dialog.getByRole('img', { name: 'Фрагмент, который будет приложен к сообщению' }).waitFor();
  await dialog.getByRole('button', { name: 'Подтвердить фрагмент' }).click();
}

test('client sends two confirmed crops with zero control-frame pixels and restores a separate draft', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t);
  await page.getByRole('button', { name: 'Мира', exact: true }).click();
  const question = page.getByRole('textbox', { name: 'Сообщение' });
  await question.fill('Кому отдать и что мы потеряем при замене?');
  await page.locator('input[type="file"]').setInputFiles(fixture('card-a.png'));
  await page.getByRole('dialog').getByRole('button', { name: 'Отмена', exact: true }).click();
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  await crop(page, fixture('card-a.png'));
  await crop(page, fixture('card-b.png'));
  await page.getByRole('button', { name: 'Рин', exact: true }).click();
  assert.equal(await question.inputValue(), '');
  await question.fill('Черновик Рин');
  await page.getByRole('button', { name: 'Мира', exact: true }).click();
  assert.equal(await question.inputValue(), 'Кому отдать и что мы потеряем при замене?');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await page.getByText('Защита +3, вес +2.', { exact: true }).waitFor();
  const result = await page.evaluate(async () => {
    const requests = window.__companionTest.requests;
    return Promise.all(requests[0].images.map(async (url) => {
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let frame = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i] > 170 && rgba[i + 1] < 80 && rgba[i + 2] > 140) frame++;
      }
      return { width: canvas.width, height: canvas.height, frame };
    }));
  });
  assert.deepEqual(result, Array(2).fill({ width: 400, height: 192, frame: 0 }));
  const warm = page.getByRole('button', { name: 'Мне приятно' });
  await warm.click();
  await page.getByText('15 / 100').waitFor();
  assert.equal(await page.evaluate(() => window.__companionTest.reactions.length), 1);
  assert.deepEqual(errors, []);
});

test('client stops before the first fragment and excludes the stopped pair on retry', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t);
  const question = page.getByRole('textbox', { name: 'Сообщение' });
  await question.fill('Ждать и отменить');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await page.getByText('Ожидаю первый фрагмент…').waitFor();
  await page.getByRole('button', { name: 'Остановить' }).click();
  await page.getByText('Ответ остановлен.').waitFor();
  assert.equal(await question.inputValue(), 'Ждать и отменить');
  await question.fill('Текстовый вопрос');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await page.getByText('Защита +3, вес +2.', { exact: true }).waitFor();
  const request = await page.evaluate(() => window.__companionTest.requests.at(-1));
  assert.deepEqual(request.messages, [{ role: 'user', content: 'Текстовый вопрос' }]);
  assert.deepEqual(request.images, []);
  await question.fill('Прервать поток');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await page.getByText('Первый фрагмент', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Остановить' }).click();
  await page.getByText('Ответ прерван').waitFor();
  assert.equal(await page.getByText('Устаревший фрагмент', { exact: true }).count(), 0);
  assert.deepEqual(errors, []);
});

test('observation shows only the transparent avatar and unmounts it when hidden', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/overlay.html');
  const avatar = page.locator('.avatar__portrait[alt="Мира"]');
  await avatar.waitFor();
  await checkBundledPortrait(page, 'Мира', /\/mira(?:-[^/]+)?\.png$/, 'image/png');
  await page.waitForFunction(() => window.__companionTest.overlayReady);
  assert.equal(await page.locator('.overlay-stage').evaluate((node) => getComputedStyle(node).transform),
    'matrix(1.25, 0, 0, 1.25, 0, 0)');
  assert.equal(await page.locator('header, button, [role=status], canvas').count(), 0);
  assert.equal(await page.getByText('Текст только для панели').count(), 0);
  assert.deepEqual(await page.locator('html, body, #app, .overlay, .overlay-stage').evaluateAll(
    (elements) => elements.map((element) => getComputedStyle(element).backgroundColor)),
  Array(5).fill('rgba(0, 0, 0, 0)'));
  assert.equal(await page.locator('.overlay').evaluate((element) => element.inert), true);
  await page.evaluate(() => window.__companionTest.emit('companion://mode', { mode: 'hidden', interactive: false }));
  await avatar.waitFor({ state: 'detached' });
  await page.evaluate(() => window.__companionTest.emit('companion://mode', { mode: 'observe', interactive: true }));
  await avatar.waitFor();
  assert.deepEqual(errors, []);
});

test('2D Atelier avatar loads real animated assets for greetings and chat', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { motion: true });
  const idle = /\/idle(?:-[^/]+)?\.webp$/;
  await checkBundledPortrait(page, 'Ника', idle, 'image/webp');
  await page.getByRole('button', { name: 'Поздороваться', exact: true }).click();
  await checkBundledPortrait(page, 'Ника', /\/wave(?:-[^/]+)?\.webp$/, 'image/webp');
  await checkBundledPortrait(page, 'Ника', idle, 'image/webp');
  await page.getByRole('textbox', { name: 'Сообщение' }).fill('Ждать и отменить');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await checkBundledPortrait(page, 'Ника', /\/think(?:-[^/]+)?\.webp$/, 'image/webp');
  const cue = page.locator('.avatar__cue--dots');
  await cue.waitFor();
  assert.match(await cue.getAttribute('src'), /\/dots(?:-[^/]+)?\.webp$/);
  await page.getByRole('button', { name: 'Остановить' }).click();
  await checkBundledPortrait(page, 'Ника', idle, 'image/webp');
  assert.deepEqual(errors, []);
});

test('2D Atelier avatar follows the system motion preference', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { motion: true, reducedMotion: 'reduce' });
  await checkBundledPortrait(page, 'Ника', /\/nika(?:-[^/]+)?\.png$/, 'image/png');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await checkBundledPortrait(page, 'Ника', /\/idle(?:-[^/]+)?\.webp$/, 'image/webp');
  assert.deepEqual(errors, []);
});

test('Atelier looks keep their profile identity, chat and legacy settings while rendering 2D', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t);
  const cast = page.getByRole('navigation', { name: 'Выбор героини' });
  const castNames = await cast.getByRole('button').allTextContents();
  assert.deepEqual(castNames.map((name) => name.trim()), ['Ника', 'Рин', 'Мира', 'Йоруичи', 'Блэр']);

  const openLook = async (value) => {
    await page.getByRole('button', { name: 'Настроить', exact: true }).click();
    await page.getByRole('combobox', { name: 'Облик' }).selectOption(value);
  };
  const save = async () => {
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await page.getByRole('heading', { name: 'Настройки героини' }).waitFor({ state: 'hidden' });
  };
  const send = async (question) => {
    await page.getByRole('textbox', { name: 'Сообщение' }).fill(question);
    await page.getByRole('button', { name: 'Отправить' }).click();
    await page.getByText('Защита +3, вес +2.', { exact: true }).waitFor();
  };
  await cast.getByRole('button', { name: 'Йоруичи', exact: true }).click();
  await checkBundledPortrait(page, 'Йоруичи', /\/yoruichi(?:-[^/]+)?\.png$/, 'image/png');
  await openLook('storm');
  await checkBundledPortrait(page, 'Йоруичи', /\/storm(?:-[^/]+)?\.png$/, 'image/png');
  assert.equal(await page.getByRole('button', { name: '3D', exact: true }).count(), 0);
  assert.equal(await page.locator('.stage canvas').count(), 0);
  await save();

  await openLook('yoruichi_cat');
  await save();
  await checkBundledPortrait(page, 'Йоруичи', /\/yoruichi_cat(?:-[^/]+)?\.png$/, 'image/png');
  await page.waitForFunction(() => {
    const snapshot = window.__companionTest.overlay;
    return snapshot.avatar.id === 'yoruichi' && snapshot.avatar.look === 'yoruichi_cat';
  });
  await send('Тактический вопрос Йоруичи');

  await cast.getByRole('button', { name: 'Блэр', exact: true }).click();
  await checkBundledPortrait(page, 'Блэр', /\/blair(?:-[^/]+)?\.png$/, 'image/png');
  assert.equal(await page.getByText('Тактический вопрос Йоруичи').count(), 0);
  await openLook('blair_cat');
  await save();
  await checkBundledPortrait(page, 'Блэр', /\/blair_cat(?:-[^/]+)?\.png$/, 'image/png');
  await send('Вопрос Блэр');

  await cast.getByRole('button', { name: 'Йоруичи', exact: true }).click();
  await page.getByText('Тактический вопрос Йоруичи', { exact: true }).waitFor();
  assert.equal(await page.getByText('Вопрос Блэр', { exact: true }).count(), 0);
  await openLook('yoruichi');
  await save();

  const observed = await page.evaluate(() => {
    const { profiles, requests } = window.__companionTest;
    return {
      characters: requests.map(({ character }) => character),
      looks: profiles.filter(({ id }) => id === 'yoruichi' || id === 'blair').map(({ look, view }) => ({ look, view })),
    };
  });
  assert.deepEqual(observed, {
    characters: ['yoruichi', 'blair'],
    looks: [{ look: 'yoruichi', view: '3d' }, { look: 'blair_cat', view: '2d' }],
  });
  assert.deepEqual(errors, []);
});

test('new 2D looks animate with their own clips and keep unverified touch zones disabled', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { motion: true });
  const cast = page.getByRole('navigation', { name: 'Выбор героини' });
  const idle = /\/idle(?:-[^/]+)?\.webp$/;
  const wave = /\/wave(?:-[^/]+)?\.webp$/;
  const urls = new Set();
  for (const [name, look] of [['Блэр', null], ['Блэр', 'blair_cat'], ['Йоруичи', 'yoruichi_cat']]) {
    await cast.getByRole('button', { name, exact: true }).click();
    if (look) {
      await page.getByRole('button', { name: 'Настроить', exact: true }).click();
      await page.getByRole('combobox', { name: 'Облик' }).selectOption(look);
      await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await page.getByRole('heading', { name: 'Настройки героини' }).waitFor({ state: 'hidden' });
    }
    await checkBundledPortrait(page, name, idle, 'image/webp');
    await page.getByRole('button', { name: 'Поздороваться', exact: true }).click();
    await checkBundledPortrait(page, name, wave, 'image/webp');
    urls.add(await page.getByRole('img', { name, exact: true }).getAttribute('src'));
    assert.equal(await page.getByRole('button', { name: 'Касания', exact: true }).count(), 0);
  }
  assert.equal(urls.size, 3);
  assert.deepEqual(errors, []);
});

test('capture ignores a late selected window after hiding and allows a different source next', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { capture: 'chooser' });
  const dialog = page.getByRole('dialog');
  const select = async (label, heading) => {
    await page.getByRole('button', { name: label, exact: true }).click();
    await dialog.getByRole('heading', { name: heading }).waitFor();
    await dialog.getByRole('combobox', { name: 'Источник захвата' }).selectOption('fixture-source');
    await dialog.getByRole('button', { name: 'Снять кадр' }).click();
  };
  await select('Снять окно', 'Выбери окно');
  await page.waitForFunction(() => window.__companionTest.captures.started.length === 1);
  await page.evaluate(() => window.__companionTest.emit('companion://mode', { mode: 'hidden', interactive: false }));
  await page.waitForFunction(() => window.__companionTest.captures.cancelled.length === 1);
  await page.evaluate(() => window.__companionTest.finishCapture());
  await page.waitForFunction(() => window.__companionTest.captures.delivered.length === 1);
  assert.equal(await dialog.count(), 0);
  await page.evaluate(() => window.__companionTest.emit('companion://mode', { mode: 'panel', interactive: false }));
  await select('Снять дисплей', 'Выбери дисплей');
  await dialog.getByRole('heading', { name: 'Выдели фрагмент' }).waitFor();
  await page.getByRole('dialog').getByRole('button', { name: 'Отмена', exact: true }).click();
  const observed = await page.evaluate(() => window.__companionTest.captures);
  assert.deepEqual(observed.sources.map((call) => call.source), ['window', 'display']);
  assert.deepEqual(observed.started.map((call) => call.sourceId), ['fixture-source', 'fixture-source']);
  assert.notEqual(observed.started[0].captureId, observed.started[1].captureId);
  assert.deepEqual(observed.cancelled, observed.started.map((call) => call.captureId));
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  assert.deepEqual(errors, []);
});

test('native preview selects original pixels at fractional DPI and sends only the confirmed crop', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { capture: 'portal' });
  await page.getByRole('button', { name: 'Снять окно', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const image = dialog.getByRole('img', { name: 'Исходное изображение для обрезки' });
  await page.waitForFunction(() => document.querySelector('.crop-image img')?.naturalWidth === 150);
  const area = await image.boundingBox();
  await page.mouse.move(area.x + area.width / 4, area.y + area.height / 3);
  await page.mouse.down();
  await page.mouse.move(area.x + area.width / 2, area.y + 2 * area.height / 3);
  await page.mouse.up();
  await dialog.getByRole('button', { name: 'Предпросмотр фрагмента' }).click();
  const preview = dialog.getByRole('img', { name: 'Фрагмент, который будет приложен к сообщению' });
  await preview.waitFor();
  const cropUrl = await preview.getAttribute('src');
  const rect = await page.evaluate(() => window.__companionTest.captures.crops[0].rect);
  assert.deepEqual(rect, { x: 150, y: 100, width: 150, height: 100 });
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  await dialog.getByRole('button', { name: 'Подтвердить фрагмент' }).click();
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  await page.getByRole('textbox', { name: 'Сообщение' }).fill('Опиши подтверждённую область');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await page.getByText('Защита +3, вес +2.', { exact: true }).waitFor();
  const { captures, requests } = await page.evaluate(() => window.__companionTest);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].images, [cropUrl]);
  assert.deepEqual(captures.cancelled, [captures.started[0].captureId]);
  assert.deepEqual(errors, []);
});
