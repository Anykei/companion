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

function tauriMock({ people, motion }) {
  let serial = 0;
  let current;
  const callbacks = new Map();
  const subscriptions = new Map();
  const requests = [];
  const reactions = [];
  const settings = { character: 'nika', model: 'fixture-vision', overlay_scale: 1, shortcut: '' };
  const overlay = { name: 'Мира', view: '2d', mood: 'idle', text: '', scale: 1.25, interactive: true,
    mode: 'observe', avatar: { id: 'mira', hair: '#ebcca7', eyes: '#488273', outfit: '#287465', style: 'fantasy',
      accessory: true, motion, level: 1 } };
  const profiles = people.map((person) => ({ id: person.id, look: person.id, name: person.name, view: '2d', score: 10, level: 1,
    stage: 'Знакомство', auto: true, romance: false, accessory: true, motion,
    tone: 'balanced', detail: 'balanced', address: '', notes: '',
    hair: '#372f40', eyes: '#aa6129', style: 'classic', outfit: '#ded9cf' }));
  const emit = (event, payload) => {
    for (const id of subscriptions.get(event) || []) callbacks.get(id)?.({ event, payload });
  };
  window.__companionTest = { profiles, requests, reactions, emit, reopened: 0, overlay };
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
          capture_available: false, capture_may_save_file: false, shortcut: null, capture_detail: '', shortcut_detail: '',
          service_ready: true, service_error: null };
        case 'publish_overlay': window.__companionTest.overlay = args.state; return;
        case 'overlay_snapshot': return overlay;
        case 'overlay_open_panel': window.__companionTest.reopened++; return;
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

async function browserFixture(t, path = '/', { motion = false, reducedMotion = 'no-preference' } = {}) {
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
  const page = await browser.newPage({ viewport: { width: 1120, height: 780 }, reducedMotion });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error));
  await page.addInitScript(tauriMock, { people: characters, motion });
  await page.goto(`http://127.0.0.1:${server.address().port}${path}`);
  if (path === '/') await page.getByRole('heading', { name: 'Ника', exact: true }).waitFor();
  return { page, errors };
}

async function checkBundledPortrait(page, name, filename, contentType, dimensions = { width: 576, height: 512 }) {
  const asset = await page.waitForFunction(({ name, filename }) => {
    const portrait = [...document.querySelectorAll('img.avatar__portrait')]
      .find((element) => element.getAttribute('aria-label') === name);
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

test('compact view can reopen the panel and unmounts the avatar when hidden', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/overlay.html');
  const avatar = page.getByRole('img', { name: 'Мира', exact: true });
  const open = page.getByRole('button', { name: 'Открыть диалог' });
  await avatar.waitFor();
  await checkBundledPortrait(page, 'Мира', /\/mira(?:-[^/]+)?\.png$/, 'image/png');
  assert.equal(await page.locator('.compact-stage').evaluate((node) => getComputedStyle(node).transform),
    'matrix(1.25, 0, 0, 1.25, 0, 0)');
  await open.click();
  assert.equal(await page.evaluate(() => window.__companionTest.reopened), 1);
  await page.evaluate(() => window.__companionTest.emit('companion://mode', { mode: 'hidden', interactive: false }));
  await avatar.waitFor({ state: 'detached' });
  await page.evaluate(() => window.__companionTest.emit('companion://mode', { mode: 'observe', interactive: true }));
  await avatar.waitFor();
  assert.deepEqual(errors, []);
});

test('2D Atelier avatar loads real animated assets for greetings and chat', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { motion: true });
  const avatar = page.locator('.avatar__portrait[aria-label="Ника"]');
  const idle = /\/idle(?:-[^/]+)?\.webp$/;
  await checkBundledPortrait(page, 'Ника', idle, 'image/webp');
  await avatar.press('Enter');
  await checkBundledPortrait(page, 'Ника', /\/wave(?:-[^/]+)?\.webp$/, 'image/webp');
  await checkBundledPortrait(page, 'Ника', idle, 'image/webp');
  await page.getByRole('textbox', { name: 'Сообщение' }).fill('Ждать и отменить');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await checkBundledPortrait(page, 'Ника', /\/think(?:-[^/]+)?\.webp$/, 'image/webp');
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

test('Atelier looks keep their profile identity, chat and saved view', { timeout: 30_000 }, async (t) => {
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
  const modelView = page.getByRole('button', { name: '3D', exact: true });

  await cast.getByRole('button', { name: 'Йоруичи', exact: true }).click();
  await checkBundledPortrait(page, 'Йоруичи', /\/yoruichi(?:-[^/]+)?\.png$/, 'image/png');
  await openLook('storm');
  await checkBundledPortrait(page, 'Йоруичи', /\/storm(?:-[^/]+)?\.png$/, 'image/png');
  await modelView.click();
  await save();

  await openLook('yoruichi_cat');
  assert.equal(await modelView.isDisabled(), true);
  await save();
  await checkBundledPortrait(page, 'Йоруичи', /\/yoruichi_cat(?:-[^/]+)?\.png$/, 'image/png', { width: 633, height: 1059 });
  await page.waitForFunction(() => {
    const snapshot = window.__companionTest.overlay;
    return snapshot.avatar.id === 'yoruichi' && snapshot.avatar.look === 'yoruichi_cat' && snapshot.view === '2d';
  });
  await send('Тактический вопрос Йоруичи');

  await cast.getByRole('button', { name: 'Блэр', exact: true }).click();
  await checkBundledPortrait(page, 'Блэр', /\/blair_human(?:-[^/]+)?\.png$/, 'image/png', { width: 570, height: 1086 });
  assert.equal(await modelView.isDisabled(), true);
  assert.equal(await page.getByText('Тактический вопрос Йоруичи').count(), 0);
  await openLook('blair_cat');
  await save();
  await checkBundledPortrait(page, 'Блэр', /\/blair_cat(?:-[^/]+)?\.png$/, 'image/png', { width: 671, height: 1027 });
  await send('Вопрос Блэр');

  await cast.getByRole('button', { name: 'Йоруичи', exact: true }).click();
  await page.getByText('Тактический вопрос Йоруичи', { exact: true }).waitFor();
  assert.equal(await page.getByText('Вопрос Блэр', { exact: true }).count(), 0);
  await openLook('yoruichi');
  assert.equal(await modelView.isEnabled(), true);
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
