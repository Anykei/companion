import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMessages, newConversation, phraseVote } from '../src/domain.ts';
import { checkImageFile, checkImageSize, cropRectangle, sourcePoint } from '../src/image.ts';

test('only six complete pairs enter the next request', () => {
  const exchanges = Array.from({ length: 10 }, (_, index) => ({
    state: index % 4 === 1 ? 'cancelled' : 'complete',
    question: `Вопрос ${index}`,
    answer: `Ответ ${index}`,
    attachments: ['previous-image'],
  }));
  const messages = buildMessages(exchanges, 'Следующий вопрос');
  assert.equal(messages.length, 13);
  assert.deepEqual(messages[0], { role: 'user', content: 'Вопрос 2' });
  assert.deepEqual(messages.at(-1), { role: 'user', content: 'Следующий вопрос' });
  assert.equal(messages.some(({ content }) => /(?:1|5|9)$/.test(content)), false);
  assert.equal(messages.some((message) => message.attachments), false);
});

test('drafts, messages and attachments belong to their own conversations', () => {
  const first = newConversation();
  const second = newConversation();
  first.draft = 'черновик';
  first.attachments.push({ url: 'local' });
  first.exchanges.push({ state: 'complete' });
  assert.deepEqual(second, newConversation());
});

test('recognizes only complete, explicit reply rating phrases', () => {
  assert.equal(phraseVote(' Мне приятно!  '), 'warm');
  assert.equal(phraseVote('чуть сдержаннее…'), 'less');
  assert.equal(phraseVote('Мне приятно, что ты спросила.'), undefined);
});

test('pixel coordinates use actual image size and clamp to its bounds', () => {
  const original = { width: 520, height: 300 };
  const displayed = { x: 100, y: 80, width: 260, height: 150 };
  const first = sourcePoint({ x: 130, y: 107 }, displayed, original);
  const last = sourcePoint({ x: 330, y: 203 }, displayed, original);
  assert.deepEqual(cropRectangle(last, first, original), { x: 60, y: 54, width: 400, height: 192 });
  assert.deepEqual(cropRectangle({ x: -40, y: -14 }, { x: 600, y: 800 }, original), { x: 0, y: 0, ...original });
});

test('rejects large, mislabeled and degenerate images', async () => {
  assert.throws(() => checkImageSize(10_000, 10_000));
  assert.throws(() => checkImageSize(0, 100));
  await assert.rejects(checkImageFile(new Blob([new Uint8Array(6 * 1024 ** 2 + 1)], { type: 'image/png' })), /6 МиБ/);
  await assert.rejects(checkImageFile(new Blob(['text'], { type: 'image/jpeg' })), /PNG, JPEG или WebP/);
});
