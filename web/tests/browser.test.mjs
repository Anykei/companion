import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../desktop/node_modules/playwright/index.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const picture = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAKCAIAAAAy3EnLAAAAGklEQVR4nGM8sW8BAymAiSTVDKMaiAO0D1YALeICOpK3kFAAAAAASUVORK5CYII=';
const fixture = String.raw`
import json
import os
import socket
import sys
import threading
import asyncio

import app
import httpx
import uvicorn

class FixtureModel:
    def __init__(self):
        self.verified = set()

    async def models(self):
        return ["fixture-model"]

    async def vision(self, model):
        return "supported" if model in self.verified else "unknown"

    async def verify_vision(self, model):
        if model == "fixture-model":
            self.verified.add(model)
        return await self.vision(model)

    async def stream(self, *, model, messages, images):
        if messages[-1]["content"] == "Замер реакции":
            await asyncio.sleep(.2)
            yield {"delta": "Текст для замера."}
        elif messages[-1]["content"] == "Проверка медленного потока":
            await asyncio.sleep(5.2)
            yield {"delta": "Первый видимый фрагмент."}
            await asyncio.sleep(6)
            yield {"delta": " Продолжение без повторного вступления."}
        elif messages[-1]["content"] == "Как самостоятельно перепроверить цифры?":
            yield {"delta": "Сначала перепроверь исходные цифры."}
        elif messages[-1]["content"] == "Помоги обсудить мой выбор и сравнить риски вариантов.":
            yield {"delta": "1. Иди напрямую, путь короче, но риск выше.\n"
                            "2. Выбери обход, это займёт больше времени.\n"
                            "Реши сам, какой риск тебе подходит."}
        else:
            yield {"delta": "Ответ тестовой модели."}
        yield {"done": True}

def appraisal(request):
    text = json.loads(request.content)["messages"][-1]["content"]
    quote = "перепроверил исходные цифры"
    result = {"tag": "precision", "confidence": 0.96, "evidence": quote} if quote in text else {"tag": "neutral"}
    return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps(result, ensure_ascii=False)}}]})

app.provider.llm = lambda timeout: httpx.AsyncClient(
    base_url="http://127.0.0.1:1234/v1/", transport=httpx.MockTransport(appraisal))

with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    os.environ["LOCAL_LLM_PORT"] = str(port)
    app.HOSTS = {f"127.0.0.1:{port}"}
    service = app.create_app(model_provider=FixtureModel())
    server = uvicorn.Server(uvicorn.Config(service, log_level="error", proxy_headers=False))
    def finish():
        sys.stdin.readline()
        server.should_exit = True
    print(port, flush=True)
    threading.Thread(target=finish, daemon=True).start()
    server.run(sockets=[listener])
`;

async function browserFixture(t) {
  const parent = resolve(tmpdir());
  const isolated = await mkdtemp(join(parent, 'companion-browser-test-'));
  const python = process.env.COMPANION_TEST_PYTHON ?? 'python';
  const server = spawn(python, ['-u', '-c', fixture], {
    cwd: root, env: { ...process.env, COMPANION_DATA_DIR: isolated, COMPANION_AFFINITY_MODE: 'shadow' },
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  server.stdin.on('error', () => undefined);
  const stopped = once(server, 'exit');
  t.after(async () => {
    server.stdin.end('stop\n');
    await Promise.race([stopped, sleep(4000, undefined, {ref: false})]);
    if (server.exitCode === null) server.kill();
    const child = relative(parent, isolated);
    if (child.startsWith('companion-browser-test-') && !child.includes('/') && !child.includes('\\')) {
      await rm(isolated, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
    }
  });
  const lines = createInterface({input: server.stdout});
  const [port] = await Promise.race([
    once(lines, 'line'),
    stopped.then(() => { throw new Error('The local test fixture did not start'); }),
  ]);
  assert.match(port, /^\d+$/);
  const channel = process.env.COMPANION_TEST_BROWSER;
  const browser = await chromium.launch(channel ? {channel} : {});
  t.after(() => browser.close());
  const base = `http://127.0.0.1:${port}`;
  const page = await browser.newPage({viewport: {width: 1152, height: 900}, acceptDownloads: true});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const posts = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && path.startsWith('/api/')) posts.push({path, body: request.postDataJSON()});
  });
  const open = async () => {
    await page.goto(base);
    await page.getByRole('heading', {name: 'Йоруичи', exact: true}).waitFor();
  };
  return {page, base, errors, posts, open};
}

async function send(page, text) {
  await page.getByRole('textbox', {name: 'Сообщение'}).fill(text);
  await page.getByRole('button', {name: 'Отправить', exact: true}).click();
}

test('browser preserves the question when the selected model disappears', {timeout: 30_000}, async t => {
  const {page, posts, open} = await browserFixture(t);
  let models = ['fixture-model'];
  await page.route('**/api/models', route => route.fulfill({json: {models}}));
  await open();
  const selector = page.getByLabel('Локальная модель');
  await selector.getByRole('option', {name: 'fixture-model'}).waitFor({state: 'attached'});
  assert.equal(await selector.inputValue(), 'fixture-model');
  const question = page.getByRole('textbox', {name: 'Сообщение'});
  await question.fill('Черновик для прежней модели');
  models = ['another-model'];
  await page.getByRole('button', {name: 'Обновить список моделей'}).click();
  await page.getByText('Выбранная модель недоступна.', {exact: false}).first().waitFor();
  assert.equal(await selector.inputValue(), '');
  await page.getByRole('button', {name: 'Отправить', exact: true}).click();
  assert.equal(await question.inputValue(), 'Черновик для прежней модели');
  assert.equal(posts.some(({path}) => path === '/api/chat'), false);
  await selector.selectOption('another-model');
  await page.getByRole('button', {name: 'Отправить', exact: true}).click();
  await page.getByText('Ответ тестовой модели.').waitFor();
  assert.equal(posts.find(({path}) => path === '/api/chat').body.model, 'another-model');
});

test('browser local replies preserve the draft and use confirmed advice IDs without leaking local turns', {timeout: 30_000}, async t => {
  const {page, base, errors, posts, open} = await browserFixture(t);
  await page.route('**/api/models', route => route.fulfill({json: {models: []}}));
  await open();
  await page.getByText('Список моделей пуст.', {exact: false}).waitFor();
  await page.getByLabel('Ситуация диалога').selectOption('game');
  await page.getByRole('button', {name: 'Сравнить карточки'}).click();
  await page.getByRole('button', {name: 'Отправить', exact: true}).click();
  await page.getByText('Покажи оба варианта. Проверим, за что придётся заплатить при замене.', {exact: true}).waitFor();
  await page.getByRole('button', {name: 'Отправить как есть'}).waitFor();
  assert.equal(await page.getByLabel('Ситуация диалога').inputValue(), 'game');
  await send(page, 'вцфв');
  await page.getByText('Не разобрала. Можешь повторить?', {exact: true}).waitFor();
  await send(page, 'фцв');
  await page.getByText('Сравнение отложено.', {exact: false}).waitFor();
  assert.equal(await page.getByRole('textbox', {name: 'Сообщение'}).inputValue(), 'фцв');
  assert.equal(posts.filter(item => item.path === '/api/chat').length, 3);
  assert.equal(posts[0].body.model, '');

  await page.unroute('**/api/models');
  await page.getByRole('button', {name: 'Обновить список моделей'}).click();
  await page.locator('#models option[value="fixture-model"]').waitFor({state: 'attached'});
  await page.getByRole('button', {name: 'Отправить как есть'}).click();
  await page.getByText('Ответ тестовой модели.', {exact: true}).waitFor();
  await page.getByRole('button', {name: 'Мне приятно'}).waitFor();
  assert.deepEqual(posts[3].body.messages, [{role: 'user', content: 'фцв'}]);
  assert.equal(posts[3].body.send_as_is, true);
  assert.equal(posts[3].body.mode, 'game');
  await send(page, 'Как самостоятельно перепроверить цифры?');
  await page.getByRole('button', {name: 'Ответить на совет'}).waitFor();
  const advice = posts[4].body;
  assert.equal(advice.thread_id, posts[0].body.thread_id);
  const score = () => page.request.get(base + '/api/profiles').then(response => response.json())
    .then(profiles => profiles.find(profile => profile.id === 'yoruichi').score);
  const originalScore = await score();
  await page.getByRole('button', {name: 'Мне приятно'}).last().click();
  await page.getByRole('button', {name: 'Отменить оценку'}).waitFor();
  assert.deepEqual(posts.at(-1).body, {message_id: advice.request_id, feedback: 'like', thread_id: advice.thread_id});
  await page.getByRole('button', {name: 'Отменить оценку'}).click();
  await page.getByRole('button', {name: 'Чуть сдержаннее'}).last().click();
  await page.locator('#toneStatus').waitFor();
  await page.locator('#resumeTone').click();
  await page.locator('#toneStatus').waitFor({state: 'hidden'});
  assert.deepEqual(posts.filter(item => item.path.endsWith('/feedback')).map(item => item.body.feedback),
    ['like', 'undo', 'cooler', 'resume_tone']);
  assert.equal(await score(), originalScore);
  await page.getByRole('button', {name: 'Ответить на совет'}).click();
  await send(page, 'Я перепроверил цифры.');
  await page.getByText('Ответ тестовой модели.', {exact: true}).last().waitFor();
  assert.equal(posts.at(-1).body.related_answer_id, advice.request_id);
  assert.deepEqual(posts.at(-1).body.images, []);
  await page.getByRole('button', {name: 'Очистить'}).click();
  await page.getByRole('dialog').getByRole('button', {name: 'Очистить'}).click();
  await page.getByRole('heading', {name: 'Какой у тебя план?'}).waitFor();
  assert.deepEqual(posts.at(-1).body, {thread_id: advice.thread_id});
  await send(page, 'Как дела?');
  await page.getByText('Ответ тестовой модели.', {exact: true}).waitFor();
  assert.notEqual(posts.at(-1).body.thread_id, advice.thread_id);
  assert.deepEqual(posts.at(-1).body.messages, [{role: 'user', content: 'Как дела?'}]);
  assert.deepEqual(errors, []);
});

test('browser reuses the current match and opens verified choice advice', {timeout: 30_000}, async t => {
  const {page, errors, posts, open} = await browserFixture(t);
  await open();
  const match = page.getByLabel('Исход матча');
  await match.selectOption('loss');
  await page.getByRole('dialog').getByRole('button', {name: 'Подтвердить'}).click();
  await page.getByText('Исход матча отмечен.', {exact: true}).waitFor();
  await send(page, 'Мы проиграли матч');
  await page.getByText('Результат этого матча уже учтён.', {exact: true}).waitFor();
  const first = posts.filter(item => item.path === '/api/chat').at(-1).body;
  assert.match(first.match_id, /^[0-9a-f-]{36}$/);
  await page.getByLabel('Ситуация диалога').selectOption('game');
  await page.getByLabel('Тема задачи').selectOption('try');
  await page.getByRole('button', {name: 'Отправить', exact: true}).waitFor();
  await send(page, 'Мы проиграли матч');
  await page.getByText('Результат этого матча уже учтён.', {exact: true}).waitFor();
  const afterTopic = posts.filter(item => item.path === '/api/chat').at(-1).body;
  assert.equal(afterTopic.match_id, first.match_id);
  assert.notEqual(afterTopic.thread_id, first.thread_id);
  await match.selectOption('next');
  await page.getByText('Начат следующий матч.', {exact: true}).waitFor();
  await send(page, 'Мы проиграли матч');
  await page.getByText('Результат матча учтён.', {exact: true}).waitFor();
  const second = posts.filter(item => item.path === '/api/chat').at(-1).body;
  assert.notEqual(first.match_id, second.match_id);
  assert.equal(afterTopic.thread_id, second.thread_id);

  await page.getByRole('button', {name: 'Обсудить мой выбор', exact: true}).click();
  await page.getByRole('button', {name: 'Отправить', exact: true}).click();
  await page.getByRole('button', {name: 'Ответить на совет', exact: true}).waitFor();
  const choice = posts.filter(item => item.path === '/api/chat').at(-1).body;
  assert.equal(choice.discuss_choice, true);
  assert.equal(choice.related_answer_id, null);
  assert.deepEqual(errors, []);
});

test('browser character editor previews, imports, exports and resets with server revisions', {timeout: 30_000}, async t => {
  const {page, base, errors, posts, open} = await browserFixture(t);
  const saved = () => page.request.get(base + '/api/personas/yoruichi').then(response => response.json());
  const original = await saved();
  await open();
  await page.getByRole('button', {name: 'Настроить', exact: true}).click();
  await page.locator('[data-tab="persona"]').click();
  await page.locator('#personaPrompt').waitFor();
  assert.match(await page.locator('#personaPrompt').textContent(), /Ты уверенная/);
  await page.getByLabel('Базовая инструкция').fill('Сначала проверь источник. Позже сравни цифры.');
  await page.getByLabel('Ситуация предпросмотра').selectOption('work');
  await page.locator('#personaPrompt').waitFor();
  assert.match(await page.locator('#personaPrompt').textContent(), /Сначала проверь источник\./);
  assert.equal((await saved()).revision, original.revision);
  await page.getByRole('button', {name: 'Сохранить характер'}).click();
  await page.getByText('Характер сохранён.', {exact: true}).waitFor();
  const updated = await saved();
  assert.equal(updated.revision, original.revision + 1);
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', {name: 'Скачать JSON'}).click();
  assert.equal((await downloaded).suggestedFilename(), 'yoruichi-persona.json');

  const imported = {...original.persona, label: 'Пробный импорт'};
  const source = `{"label":"повтор",${JSON.stringify(imported).slice(1)}`;
  const load = async raw => {
    await page.locator('#personaFile').setInputFiles({name: 'yoruichi.json', mimeType: 'application/json', buffer: Buffer.from(raw)});
    await page.getByRole('dialog').getByRole('button', {name: 'Подтвердить'}).click();
  };
  await load(source);
  await page.getByText('Повтор поля JSON', {exact: true}).waitFor();
  await load(JSON.stringify(imported));
  await page.getByText('Характер импортирован в черновик.', {exact: true}).waitFor();
  assert.equal(await page.getByLabel('Название характера').inputValue(), imported.label);
  assert.deepEqual((await saved()).persona, updated.persona);
  await page.getByRole('button', {name: 'Отменить правки'}).click();
  await page.getByText('Открыта сохранённая версия характера.', {exact: true}).waitFor();
  await page.getByRole('button', {name: 'Вернуть шаблон'}).click();
  await page.getByRole('dialog').getByRole('button', {name: 'Подтвердить'}).click();
  await page.getByText('Исходный характер восстановлен.', {exact: true}).waitFor();
  assert.deepEqual((await saved()).persona, original.persona);
  await page.locator('[data-tab="bond"]').click();
  const showScore = page.getByRole('switch', {name: /Показывать число/});
  await showScore.setChecked(false);
  await page.getByRole('button', {name: 'Сохранить настройки'}).click();
  await page.locator('#editor').waitFor({state: 'hidden'});
  assert.equal(await page.locator('#scoreText').isVisible(), false);
  assert.equal(await page.locator('#score').count(), 0);
  await page.getByRole('button', {name: /Взаимность.*Настроить/}).click();
  await page.getByRole('button', {name: 'Сбросить отношения'}).click();
  await page.getByRole('dialog').getByRole('button', {name: 'Сбросить', exact: true}).click();
  await page.getByText('Отношения сброшены.', {exact: true}).waitFor();
  assert.deepEqual(posts.at(-1), {path: '/api/profiles/yoruichi/relationship/reset', body: {}});
  assert.deepEqual(errors, []);
});

test('browser preferences, mood, memory and the simulator use isolated scenarios and server revisions', {timeout: 30_000}, async t => {
  const {page, base, errors, posts, open} = await browserFixture(t);
  const endpoint = base + '/api/companions/yoruichi';
  const state = () => page.request.get(endpoint).then(response => response.json());
  const score = () => page.request.get(base + '/api/profiles').then(response => response.json())
    .then(profiles => profiles.find(profile => profile.id === 'yoruichi').score);
  const confirm = () => page.getByRole('dialog').getByRole('button', {name: 'Подтвердить'}).click();
  const start = await state();
  const startingScore = await score();
  assert.equal(start.memory_enabled, false);
  await open();
  await page.getByLabel('Ситуация диалога').selectOption('game');
  await page.getByLabel('Тема задачи').selectOption('compare');
  await page.getByLabel('Исход матча').selectOption('loss');
  await confirm();
  await page.getByText('Настроение · Собранность', {exact: true}).waitFor();
  assert.equal(await score(), startingScore);
  assert.equal(posts.filter(item => item.path.endsWith('/scene')).length, 1);

  await page.getByRole('button', {name: 'Настроить', exact: true}).click();
  await page.getByRole('button', {name: 'Предпочтения', exact: true}).click();
  const taste = page.getByLabel('Личный вкус');
  await taste.fill('Черновик этого окна.');
  const remote = await page.request.put(endpoint + '/preferences', {data: {
    revision: start.revision, preferences: {...start.preferences, likes: ['compare', 'choose'], taste: 'Сохранено в другом окне.'},
  }});
  assert.equal(remote.status(), 200);
  await page.getByText('Другое окно сохранило предпочтения.', {exact: false}).waitFor();
  assert.equal(await taste.inputValue(), 'Черновик этого окна.');
  await page.getByRole('button', {name: 'Сохранить предпочтения'}).click();
  await page.getByText('Настройки памяти уже изменились.', {exact: false}).waitFor();
  assert.equal(await taste.inputValue(), 'Черновик этого окна.');
  await page.getByRole('button', {name: 'Отменить правки'}).click();
  assert.equal(await taste.inputValue(), 'Сохранено в другом окне.');
  await taste.fill('Люблю независимые решения.');
  await page.getByRole('button', {name: 'Сохранить предпочтения'}).click();
  await page.getByText('Предпочтения сохранены.', {exact: true}).waitFor();
  assert.equal((await state()).preferences.taste, 'Люблю независимые решения.');

  await page.getByRole('button', {name: 'Память', exact: true}).click();
  await page.getByRole('button', {name: 'Включить память'}).click();
  await confirm();
  await page.getByText('Память включена.', {exact: true}).waitFor();
  const before = await state();
  await page.getByRole('button', {name: 'Симулятор', exact: true}).click();
  const simulator = page.locator('#simulationPage');
  await simulator.getByLabel('Тема симулятора', {exact: true}).selectOption('compare');
  await simulator.getByLabel('Был похожий эпизод').check();
  await simulator.getByLabel('Поступок подтверждён').check();
  await simulator.getByRole('button', {name: 'Рассчитать'}).click();
  await simulator.getByRole('heading', {name: /Симпатия 20 → 21/}).waitFor();
  assert.equal((await state()).revision, before.revision);
  assert.equal((await state()).episodes.length, 0);
  assert.equal(await score(), startingScore);
  await page.locator('#cancelProfile').click();

  const file = {name: 'synthetic.png', mimeType: 'image/png', buffer: Buffer.from(picture, 'base64')};
  await page.locator('#files').setInputFiles(file);
  await page.getByText('Снимки · 1/2', {exact: true}).waitFor();
  await send(page, 'Я перепроверил исходные цифры и нашёл ошибку в таблице.');
  await page.getByRole('button', {name: 'Мне приятно'}).waitFor();
  const first = posts.filter(item => item.path === '/api/chat').at(-1).body;
  assert.equal(first.scenario, 'compare');
  assert.equal(first.images.length, 1);
  await page.locator('#files').setInputFiles(file);
  await page.getByText('Снимки · 1/2', {exact: true}).waitFor();
  await page.getByLabel('Тема задачи').selectOption('improvise');
  await confirm();
  await page.getByRole('heading', {name: 'Какой у тебя план?'}).waitFor();
  await send(page, 'Какой вариант выбрать?');
  await page.getByRole('button', {name: 'Мне приятно'}).waitFor();
  const second = posts.filter(item => item.path === '/api/chat').at(-1).body;
  assert.equal(second.scenario, 'improvise');
  assert.notEqual(second.thread_id, first.thread_id);
  assert.deepEqual(second.images, []);
  assert.deepEqual(second.messages, [{role: 'user', content: 'Какой вариант выбрать?'}]);

  await page.getByRole('button', {name: 'Настроить', exact: true}).click();
  await page.getByRole('button', {name: 'Память', exact: true}).click();
  await page.getByRole('list', {name: 'Сохранённые эпизоды'}).getByText('Сравнение в равных условиях').waitFor();
  await page.getByRole('button', {name: 'Забыть', exact: true}).click();
  await confirm();
  await page.getByText('Эпизод удалён.', {exact: true}).waitFor();
  assert.equal((await state()).episodes.length, 0);
  assert.equal(await score(), startingScore);
  assert.deepEqual(errors, []);
});

test('Storm stays visible in three views and its animation never drives text or silent articulation', {timeout: 30_000}, async t => {
  const {page, base, errors, posts, open} = await browserFixture(t);
  const getProfiles = () => page.request.get(base + '/api/profiles').then(response => response.json());
  const frame = page.locator('#portraitCanvas');
  await open();
  await frame.waitFor();
  assert.equal(await page.getByRole('navigation', {name: 'Выбор собеседницы'}).count(), 0);
  const profiles = await getProfiles();
  assert.ok(profiles.some(profile => profile.id === 'nika'));
  assert.ok(profiles.some(profile => profile.id === 'mira'));
  assert.equal(profiles.find(profile => profile.id === 'yoruichi').look, 'storm');
  assert.equal(await frame.getAttribute('data-framing'), 'torso');
  const waitActions = await page.evaluate(async () => {
    const {loadPack} = await import('/atelier/packages.js');
    const {views} = await loadPack('storm', 'yoruichi');
    return ['head', 'torso', 'full'].flatMap(view => ['think.reflect', 'think.compare'].map(action =>
      avatarClip(views[view], {action, phase: 'micro', stampMs: 12000}, 12000).clip?.action));
  });
  assert.deepEqual(waitActions, Array(6).fill('wait_long'));

  await page.getByRole('button', {name: 'Настроить', exact: true}).click();
  for (const [framing, height] of [['head', 448], ['full', 960]]) {
    await page.getByLabel('Крупность', {exact: true}).selectOption(framing);
    await page.locator('#portraitCanvas[data-framing="' + framing + '"]').waitFor();
    assert.equal(await frame.getAttribute('height'), String(height));
  }
  await page.getByRole('button', {name: 'Сохранить настройки'}).click();
  await page.locator('#editor').waitFor({state: 'hidden'});
  assert.equal((await getProfiles()).find(profile => profile.id === 'yoruichi').framing, 'full');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.locator('#portraitCanvas[data-action="still"]').waitFor();
  await page.waitForFunction(() => {
    const canvas = document.getElementById('portraitCanvas');
    return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some(
      (channel, index) => index % 4 === 3 && channel >= 16);
  });
  const points = await frame.evaluate(async canvas => {
    const {loadPack, zoneAt} = await import('/atelier/packages.js');
    const view = (await loadPack('storm', 'yoruichi')).views.full;
    const rgba = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    const rect = canvas.getBoundingClientRect();
    const css = getComputedStyle(canvas);
    const pl = parseFloat(css.paddingLeft), pr = parseFloat(css.paddingRight);
    const pt = parseFloat(css.paddingTop), pb = parseFloat(css.paddingBottom);
    const width = rect.width - pl - pr, height = rect.height - pt - pb;
    const scale = Math.min(width / canvas.width, height / canvas.height);
    const offsetX = rect.left + pl + (width - canvas.width * scale) / 2;
    const offsetY = rect.top + pt + height - canvas.height * scale;
    const point = (x, y) => [offsetX + x * scale, offsetY + y * scale];
    let transparent, touch;
    for (let y = 16; y < 300 && !(transparent && touch); y += 4) {
      for (let x = 16; x < canvas.width; x += 4) {
        const alpha = rgba[4 * (y * canvas.width + x) + 3];
        if (alpha < 16 && !transparent) transparent = point(x, y);
        const zone = zoneAt(view.zones, x, y);
        if (alpha >= 16 && !touch && ['head', 'cheek', 'hair', 'forehead'].includes(zone)) touch = point(x, y);
      }
    }
    return {transparent, touch};
  });
  assert.ok(points.transparent && points.touch);
  await page.mouse.click(...points.transparent);
  assert.equal(await page.locator('#greeting').isVisible(), false);
  await page.mouse.click(...points.touch);
  await page.locator('#greeting').waitFor();
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.locator('#portraitCanvas[data-action="idle"]').waitFor();

  await page.evaluate(() => {
    const canvas = document.querySelector('#portraitCanvas');
    window.stormCommands = [];
    new MutationObserver(() => window.stormCommands.push(canvas.dataset.action))
      .observe(canvas, {attributes: true, attributeFilter: ['data-action']});
  });
  await send(page, 'Проверка медленного потока');
  await page.locator('#portraitCanvas[data-action="think.reflect"]').waitFor();
  await page.getByLabel('Крупность в диалоге').selectOption('head');
  await page.locator('#portraitCanvas[data-framing="head"][data-action="think.reflect"]').waitFor();
  await page.getByText('Первый видимый фрагмент.', {exact: true}).waitFor();
  assert.equal(await page.getByRole('button', {name: 'Остановить', exact: true}).count(), 1);
  await page.getByText('Ожидаю продолжение', {exact: true}).waitFor();
  await page.getByText('Первый видимый фрагмент. Продолжение без повторного вступления.', {exact: true}).waitFor();
  await page.locator('#streamStatus').waitFor({state: 'hidden'});
  assert.ok(!(await page.evaluate(() => window.stormCommands)).includes('talk'));
  assert.equal(posts.filter(item => item.path === '/api/chat').length, 1);
  assert.equal((await getProfiles()).find(profile => profile.id === 'yoruichi').framing, 'head');
  assert.deepEqual(errors, []);
});

test('Summer and Cat use their supplied canvas and geometry in every browser framing', {timeout: 30_000}, async t => {
  const {page, base, errors, posts, open} = await browserFixture(t);
  await open();
  for (const [look, fullHeight] of [['yoruichi', 960], ['yoruichi_cat', 736]]) {
    await page.getByRole('button', {name: 'Настроить', exact: true}).click();
    await page.locator('#look').selectOption(look);
    for (const [framing, width, height] of [['head', 448, 448], ['torso', 576, 512], ['full', 512, fullHeight]]) {
      await page.getByLabel('Крупность', {exact: true}).selectOption(framing);
      await page.waitForFunction(({framing, width, height}) => {
        const canvas = document.getElementById('portraitCanvas');
        if (canvas?.dataset.framing !== framing || canvas.width !== width || canvas.height !== height) return false;
        const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
        for (let index = 3; index < pixels.length; index += 132) if (pixels[index] >= 16) return true;
        return false;
      }, {framing, width, height});
    }
    await page.getByRole('button', {name: 'Сохранить настройки', exact: true}).click();
    await page.locator('#editor').waitFor({state: 'hidden'});
    const data = await page.request.get(base + '/api/profiles').then(response => response.json());
    const profile = data.find(({id}) => id === 'yoruichi');
    assert.deepEqual([profile.look, profile.framing, profile.score], [look, 'full', 10]);
  }
  assert.equal(posts.filter(item => item.path === '/api/chat').length, 0);
  assert.deepEqual(errors, []);
});

test('the browser selects the installed Cat ear reaction from the visible head view', {timeout: 30_000}, async t => {
  const {page, errors, posts, open} = await browserFixture(t);
  await page.route('**/looks/yoruichi_cat/manifest.json', async route => {
    const response = await route.fetch();
    const pack = await response.json();
    const view = pack.views.head;
    if (!view.clips.some(({action, variant, phase}) => action === 'touch' && variant === 'ear' && phase === 'once')) {
      const animated = view.clips.find(({action, source}) => action === 'idle' && source.type === 'frames').source.frames[0][0];
      view.clips.push({action: 'touch', variant: 'ear', phase: 'once', from: 'neutral', to: 'neutral',
        source: {type: 'frames', frames: [[view.still, 70], [animated, 700], [view.still, 70]]}});
    }
    await route.fulfill({response, json: pack});
  });
  await open();
  await page.getByRole('button', {name: 'Настроить', exact: true}).click();
  await page.locator('#look').selectOption('yoruichi_cat');
  await page.getByLabel('Крупность', {exact: true}).selectOption('head');
  await page.getByRole('button', {name: 'Сохранить настройки', exact: true}).click();
  await page.locator('#editor').waitFor({state: 'hidden'});
  const canvas = page.locator('#portraitCanvas[data-framing="head"][data-action="idle"]');
  await canvas.waitFor();
  const ear = await canvas.evaluate(async element => {
    const {geometryAt, loadPack, zoneAt} = await import('/atelier/packages.js');
    const view = (await loadPack('yoruichi_cat', 'yoruichi')).views.head;
    const {width: w, height: h} = element;
    const rgba = element.getContext('2d').getImageData(0, 0, w, h).data;
    const allZones = [view.zones, ...view.clips.filter(({action}) => action === 'idle')
      .flatMap(clip => [0, ...(clip.geometry ?? []).map(({atMs}) => atMs)].map(time => geometryAt(view, clip, time).zones))];
    const rect = element.getBoundingClientRect();
    const css = getComputedStyle(element);
    const left = parseFloat(css.paddingLeft), top = parseFloat(css.paddingTop);
    const width = rect.width - left - parseFloat(css.paddingRight);
    const height = rect.height - top - parseFloat(css.paddingBottom);
    const scale = Math.min(width / w, height / h);
    for (let y = 16; y < h; y += 3) for (let x = 16; x < w; x += 3) {
      if (rgba[4 * (y * w + x) + 3] < 128 || !allZones.every(zones => zoneAt(zones, x, y) === 'ear')) continue;
      return [rect.left + left + (width - w * scale) / 2 + x * scale, rect.top + top + height - h * scale + y * scale];
    }
    return null;
  });
  assert.ok(ear);
  await page.mouse.click(...ear);
  await page.locator('#portraitCanvas[data-action="touch"][data-variant="ear"]').waitFor();
  await canvas.waitFor();
  assert.equal(posts.filter(item => item.path === '/api/chat').length, 0);
  assert.deepEqual(errors, []);
});

test('Storm publishes a matching first model fragment with and without animation', {timeout: 30_000}, async t => {
  const {page, errors, posts, open} = await browserFixture(t);
  await open();
  const results = [];
  for (const mode of ['no-preference', 'reduce', 'reduce', 'no-preference', 'no-preference', 'reduce']) {
    await page.emulateMedia({reducedMotion: mode});
    const action = mode === 'reduce' ? 'still' : 'idle';
    await page.locator('#portraitCanvas[data-action="' + action + '"]').waitFor();
    await page.evaluate(() => {
      window.firstStormTextMs = undefined;
      const thread = document.querySelector('#thread');
      const previous = thread.querySelector('.entry.assistant:last-of-type p');
      document.getElementById('form').addEventListener('submit', () => {
        const started = performance.now();
        const observer = new MutationObserver(() => {
          const current = thread.querySelector('.entry.assistant:last-of-type p');
          if (!current || current === previous || !current.textContent.trim()) return;
          observer.disconnect();
          requestAnimationFrame(() => { window.firstStormTextMs = performance.now() - started; });
        });
        observer.observe(thread, {subtree: true, childList: true, characterData: true});
      }, {capture: true, once: true});
    });
    await send(page, 'Замер реакции');
    await page.waitForFunction(() => Number.isFinite(window.firstStormTextMs));
    await page.getByRole('button', {name: 'Отправить', exact: true}).waitFor();
    results.push({mode, ms: await page.evaluate(() => Math.round(window.firstStormTextMs))});
  }
  const middle = mode => results.filter(item => item.mode === mode).map(item => item.ms).sort((a, b) => a - b)[1];
  const animated = middle('no-preference'), staticFrame = middle('reduce');
  console.log("Storm mock first displayed text (200 ms upstream): animated " + animated + " ms, static " + staticFrame + " ms");
  assert.ok(animated > 0 && staticFrame > 0);
  assert.equal(posts.filter(item => item.path === '/api/chat').length, 6);
  assert.deepEqual(errors, []);
});
