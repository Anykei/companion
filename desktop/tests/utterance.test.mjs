import assert from 'node:assert/strict';
import test from 'node:test';
import { replyCaption, createUtterancePolicy } from '../src/utterance.ts';

test('only a complete first conclusion can leave the conversation', () => {
  assert.equal(replyCaption('Прибавка к защите +3 обойдётся в +2 к весу. Полное сравнение ниже.'),
    'Прибавка к защите +3 обойдётся в +2 к весу.');
  assert.equal(replyCaption('Вес 4.5 кг. Защита выше.'), 'Вес 4.5 кг.');
  assert.equal(replyCaption('Вес неизвестен. Сравнить защиту всё равно можно.'), 'Вес неизвестен.');
  assert.equal(replyCaption('**Защита выросла на 3.**'), 'Защита выросла на 3.');
  assert.equal(replyCaption('Вес изменился на +'), null);
  assert.equal(replyCaption('Нет. Вес остался прежним.'), null);
  assert.equal(replyCaption(`Первая мысль: ${'непрерывное сравнение '.repeat(5)}. Вторая короткая.`), null);
  assert.equal(replyCaption('**Итоги:**\n- см. таблицу ниже'), null);
});

test('manual outcomes are recent, distinct, paced, and opted in for game', () => {
  const chooser = createUtterancePolicy(() => 0);
  const options = { initiative: 'event', speech: true, game: false, allowGame: false, quiet: false,
    restrained: false, busy: false };
  const event = (id, receivedAt, outcome = 'win') => ({ id, receivedAt, outcome });
  const first = chooser.match(event('one', 0), 0, options);
  assert.ok(first);
  assert.equal(chooser.match(event('one', 0), 200, options), null);
  assert.equal(chooser.match(event('two', 100), 200, options), null);
  assert.equal(chooser.match(event('late', 0), 50_000, options), null);
  assert.equal(chooser.match(event('game', 50_000), 50_000, { ...options, game: true }), null);
  const second = chooser.match(event('three', 50_000), 50_000, options);
  assert.ok(second);
  assert.notEqual(first.caption, second.caption);
  assert.equal(chooser.match(event('quiet', 240_000), 240_000, { ...options, quiet: true }), null);
  assert.equal(chooser.match(event('rare', 220_000), 220_000, { ...options, initiative: 'rare' }), null);
  assert.ok(chooser.match(event('four', 240_000, 'loss'), 240_000, { ...options, speech: false })?.gesture);
});
