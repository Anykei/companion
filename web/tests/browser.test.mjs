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

import app
import httpx
import uvicorn

class FixtureModel:
    async def models(self):
        return ["fixture-model"]

    async def stream(self, *, model, messages, images):
        if messages[-1]["content"] == "Как самостоятельно перепроверить цифры?":
            yield {"delta": "Сначала перепроверь исходные цифры."}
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
    await page.getByRole('heading', {name: 'Ника', exact: true}).waitFor();
  };
  return {page, base, errors, posts, open};
}

async function send(page, text) {
  await page.getByRole('textbox', {name: 'Сообщение'}).fill(text);
  await page.getByRole('button', {name: 'Отправить', exact: true}).click();
}

test('browser local replies preserve the draft and use confirmed advice IDs without leaking local turns', {timeout: 30_000}, async t => {
  const {page, base, errors, posts, open} = await browserFixture(t);
  await page.route('**/api/models', route => route.fulfill({json: {models: []}}));
  await open();
  await page.getByText('Список моделей пуст.', {exact: false}).waitFor();
  await page.getByLabel('Ситуация диалога').selectOption('game');
  await page.getByRole('button', {name: 'Сравнить карточки'}).click();
  await page.getByRole('button', {name: 'Отправить', exact: true}).click();
  await page.getByText('Пришли обе карточки или напиши их характеристики.', {exact: false}).waitFor();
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
    .then(profiles => profiles.find(profile => profile.id === 'nika').score);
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
  await page.getByRole('heading', {name: 'Что сравним?'}).waitFor();
  assert.deepEqual(posts.at(-1).body, {thread_id: advice.thread_id});
  await send(page, 'Как дела?');
  await page.getByText('Ответ тестовой модели.', {exact: true}).waitFor();
  assert.notEqual(posts.at(-1).body.thread_id, advice.thread_id);
  assert.deepEqual(posts.at(-1).body.messages, [{role: 'user', content: 'Как дела?'}]);
  assert.deepEqual(errors, []);
});

test('browser character editor previews, imports, exports and resets with server revisions', {timeout: 30_000}, async t => {
  const {page, base, errors, posts, open} = await browserFixture(t);
  const saved = () => page.request.get(base + '/api/personas/nika').then(response => response.json());
  const original = await saved();
  await open();
  await page.getByRole('button', {name: 'Настроить', exact: true}).click();
  await page.locator('[data-tab="persona"]').click();
  await page.locator('#personaPrompt').waitFor();
  assert.match(await page.locator('#personaPrompt').textContent(), /Ты любопытна/);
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
  assert.equal((await downloaded).suggestedFilename(), 'nika-persona.json');

  const imported = {...original.persona, label: 'Пробный импорт'};
  const source = `{"label":"повтор",${JSON.stringify(imported).slice(1)}`;
  const load = async raw => {
    await page.locator('#personaFile').setInputFiles({name: 'nika.json', mimeType: 'application/json', buffer: Buffer.from(raw)});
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
  assert.deepEqual(posts.at(-1), {path: '/api/profiles/nika/relationship/reset', body: {}});
  assert.deepEqual(errors, []);
});

test('browser preferences, mood, memory and the simulator use isolated scenarios and server revisions', {timeout: 30_000}, async t => {
  const {page, base, errors, posts, open} = await browserFixture(t);
  const endpoint = base + '/api/companions/nika';
  const state = () => page.request.get(endpoint).then(response => response.json());
  const score = () => page.request.get(base + '/api/profiles').then(response => response.json())
    .then(profiles => profiles.find(profile => profile.id === 'nika').score);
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
    revision: start.revision, preferences: {...start.preferences, taste: 'Сохранено в другом окне.'},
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
  await simulator.getByLabel('Тема симулятора', {exact: true}).selectOption('improvise');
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
  await page.getByRole('heading', {name: 'Что сравним?'}).waitFor();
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
