import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createRenderer, nextTick, ref } from 'vue';
import { createAtelierTimeline } from '../src/atelier-playback.ts';
import { classifyTouch, contactReaction, createDirector, samePlayback, spritePoint } from '../src/director.ts';

function start() {
  const director = createDirector();
  const epoch = director.reset();
  assert.ok(director.begin(epoch, 'request-a', 0));
  return { director, epoch };
}

test('raw contact zones and dispositions choose the same gesture for either renderer', () => {
  const react = (kind, zone, policy = 'reserved', mood = 'steady', look = 'storm', side = 'left') =>
    contactReaction(kind, zone, policy, mood, look, side);
  assert.deepEqual(react('tap', 'hand_l'), { gesture: 'wave' });
  assert.deepEqual(react('tap', 'hand_r', 'reserved', 'low'), { gesture: 'think', direction: 'down' });
  assert.deepEqual(react('tap', 'hair'), { gesture: 'think', direction: 'up' });
  assert.deepEqual(react('tap', 'cheek'), { gesture: 'think', direction: 'right' });
  assert.deepEqual(react('stroke', 'head', 'friendly'), { gesture: 'wave' });
  assert.deepEqual(react('stroke', 'head', 'playful'), { gesture: 'joy' });
  assert.deepEqual(react('hold', 'hair'), { gesture: 'think', direction: 'down' });
  assert.deepEqual(react('tap', 'ear', 'reserved', 'steady', 'yoruichi_cat'), { gesture: 'think', direction: 'up' });
  assert.deepEqual(react('tap', 'tail', 'reserved', 'steady', 'yoruichi_cat', 'right'), { gesture: 'think', direction: 'right' });
  for (const zone of ['tail', 'ear', 'clothes', 'body', 'foot']) assert.equal(react('tap', zone), null);
  assert.equal(react('tap', 'hand_l', 'off'), null);
});

test('a directed look keeps the exact clip and never substitutes another direction', () => {
  const director = createDirector();
  const epoch = director.reset();
  const clip = (variant, path, action = 'look', phase = 'once') =>
    ({ action, phase, variant, from: 'neutral', to: 'neutral', source: { type: 'frames', frames: [[path, 800]] }, safeMs: [] });
  const timeline = createAtelierTimeline({
    size: [10, 10], still: 'idle.png', anchors: {}, zones: [],
    clips: [clip('calm', 'idle.png', 'idle', 'hold'), clip('left', 'left.png'), clip('right', 'right.png')],
  });
  assert.equal(director.touch(epoch, 100, 'wave', 800, 'left'), false);
  assert.equal(director.touch(epoch, 100, 'think', 800, 'right'), true);
  const direct = director.sample(101);
  assert.equal(direct.variant, 'right');
  assert.equal(timeline.draw(direct, 101).frame.path, 'right.png');
  assert.equal(director.sample(901).variant, undefined);
  assert.equal(timeline.draw({ ...direct, serial: direct.serial + 1, variant: 'down' }, 1000).frame.path, 'idle.png');
});

test('direct input overrides a glance without borrowing its cooldown', () => {
  const director = createDirector();
  const epoch = director.reset();
  assert.ok(director.touch(epoch, 100, 'think', 800, 'left', true));
  assert.ok(director.touch(epoch, 220, 'wave', 500));
  assert.equal(director.sample(221).action, 'wave');
  assert.equal(director.touch(epoch, 250, 'wave', 500), false);
  assert.equal(director.touch(epoch, 250, 'think', 800, 'right', true), false);
});

test('all 36 authored gaze sequences keep their exact variant and return to neutral', () => {
  for (const look of ['storm', 'yoruichi', 'yoruichi_cat']) {
    const manifest = JSON.parse(readFileSync(
      new URL(`../../web/atelier/packs/storm/looks/${look}/manifest.json`, import.meta.url), 'utf8'));
    for (const [framing, view] of Object.entries(manifest.views)) {
      for (const direction of ['left', 'right', 'up', 'down']) {
        const label = `${look}/${framing}/${direction}`;
        const clip = view.clips.find((candidate) => candidate.action === 'look' && candidate.variant === direction);
        assert.ok(clip, label);
        assert.equal(clip.phase, 'once', label);
        assert.equal(clip.from, 'neutral', label);
        assert.equal(clip.to, 'neutral', label);
        const director = createDirector();
        const epoch = director.reset();
        assert.equal(director.touch(epoch, 10, 'think', 900, direction), true, label);
        const timeline = createAtelierTimeline(view);
        const drawn = timeline.draw(director.sample(250), 250);
        assert.equal(drawn.clip, clip, label);
        assert.notEqual(drawn.frame.path, view.still, label);
      }
    }
  }
});

test('waiting switches at thresholds and keeps the selected pose for a long wait', () => {
  const { director } = start();
  assert.equal(director.sample(349).clip, 'still');
  assert.equal(director.sample(350).action, 'attend');
  const initial = director.sample(3999);
  assert.equal(initial.clip, 'idle');
  assert.equal(initial.nextAt, 4000);
  const thinking = director.sample(4000);
  assert.equal(thinking.clip, 'think');
  assert.equal(thinking.nextAt, 12000);
  assert.equal(thinking.phase, 'sequence');
  assert.equal(director.sample(5100).serial, thinking.serial);
  assert.deepEqual([director.sample(12000).phase, director.sample(12000).cue], ['micro', 'sweat']);
  assert.equal(director.sample(14000).cue, 'none');
  assert.equal(director.sample(14000).nextAt, undefined);
  assert.equal(director.sample(65000).stampMs, 4000);
});

test('a still waiting preference freezes only waiting while calm omits attention cues', () => {
  const { director, epoch } = start();
  director.display({ wait: 'still' });
  const still = director.sample(14000);
  assert.deepEqual([still.clip, still.cue, still.nextAt], ['still', 'none', undefined]);
  assert.ok(director.data(epoch, 'request-a', 14500, 'Публичный текст'));
  assert.equal(director.sample(14500).clip, 'idle');
  director.end(epoch, 'request-a');
  director.display({ wait: 'calm' });
  director.begin(epoch, 'request-b', 15000);
  assert.equal(director.sample(18999).clip, 'idle');
  for (const time of [19000, 27000]) {
    const calm = director.sample(time);
    assert.deepEqual([calm.clip, calm.cue, calm.nextAt], ['think', 'none', undefined]);
  }
});

test('public text keeps the mouth still, accents a sentence and returns to idle in a pause', () => {
  const { director, epoch } = start();
  assert.equal(director.data(epoch, 'request-a', 110, ' '), false);
  assert.equal(director.sample(500).clip, 'idle');
  director.data(epoch, 'request-a', 700, 'Привет');
  const first = director.sample(700);
  assert.equal(first.clip, 'idle');
  for (let time = 701; time < 9650; time += 45) {
    director.data(epoch, 'request-a', time, 'текст');
    assert.equal(director.sample(time).serial, first.serial);
  }
  director.data(epoch, 'request-a', 9651, 'Пример.');
  assert.equal(director.sample(9651).clip, 'point');
  assert.equal(director.sample(9651).action, 'explain');
  assert.equal(director.sample(9651).nextAt, 11151);
  director.data(epoch, 'request-a', 12000, 'Ещё один пример.');
  assert.equal(director.sample(12000).clip, 'idle');
  assert.equal(director.sample(13400).clip, 'idle');
  director.data(epoch, 'request-a', 13520, 'Да');
  assert.equal(director.sample(13520).clip, 'idle');
});

test('touch expires, cooldown blocks repeats and cancel rejects late data', () => {
  const { director, epoch } = start();
  assert.ok(director.touch(epoch, 600, 'wave', 1655));
  assert.equal(director.sample(700).clip, 'wave');
  assert.equal(director.touch(epoch, 730, 'wave', 1655), false);
  assert.equal(director.sample(2300).clip, 'idle');
  assert.ok(director.end(epoch, 'request-a'));
  assert.ok(director.begin(epoch, 'request-b', 2350));
  assert.equal(director.data(epoch, 'request-a', 2400, 'поздно'), false);
  assert.equal(director.sample(2400).clip, 'still');
  assert.equal(director.end(epoch, 'request-a'), false);
});

test('a scene epoch rejects obsolete callbacks and can restore current public progress', () => {
  const { director, epoch } = start();
  const next = director.reset();
  assert.equal(director.data(epoch, 'request-a', 12, 'x'), false);
  assert.equal(director.touch(epoch, 15, 'joy', 1000), false);
  assert.ok(director.begin(next, 'request-b', 30, { first: 600, last: 720, pointed: true }));
  assert.equal(director.sample(1000).clip, 'idle');
  assert.equal(director.sample(1000).requestId, 'request-b');
  assert.equal(director.sample(1000).pointed, true);
  assert.equal(director.data(next, 'request-b', 710, 'устарело'), false);
});

test('hidden and reduced scenes keep public progress without future presentation timers', () => {
  const { director, epoch } = start();
  director.display({ hide: true });
  director.data(epoch, 'request-a', 100, 'x');
  assert.equal(director.sample(120).clip, 'off');
  assert.equal(director.sample(120).nextAt, undefined);
  assert.equal(director.touch(epoch, 140, 'shy', 2000), false);
  director.display({ reduce: true });
  assert.equal(director.sample(200).clip, 'still');
  assert.equal(director.sample(200).nextAt, undefined);
  director.display();
  assert.equal(director.sample(250).clip, 'idle');
  assert.equal(director.sample(250).nextAt, undefined);
  director.end(epoch, 'request-a');
  assert.equal(director.sample(251).clip, 'idle');
});

test('a late first token has priority over the 12-second effect and ready stays on the same series', () => {
  const director = createDirector();
  const epoch = director.reset();
  director.begin(epoch, 'comparison', 0, undefined, 'compare');
  assert.equal(director.sample(4000).action, 'think.compare');
  assert.ok(director.data(epoch, 'comparison', 8770, 'Проверю'));
  const ready = director.sample(8770);
  assert.deepEqual([ready.action, ready.phase, ready.stampMs], ['think.compare', 'ready', 8770]);
  assert.equal(director.sample(12000).cue, 'none');
  director.end(epoch, 'comparison', 33860);
  assert.equal(director.sample(33860).action, 'settle');
});

test('cancellation at 11.9 seconds leaves no effect or old motion in a new request', () => {
  const { director, epoch } = start();
  assert.equal(director.sample(11800).action, 'think.reflect');
  director.end(epoch, 'request-a', 11900, 'cancelled');
  assert.equal(director.sample(11900).phase, 'out');
  director.begin(epoch, 'request-b', 11950);
  assert.equal(director.data(epoch, 'request-a', 12000, 'Опоздавший'), false);
  assert.deepEqual([director.sample(12000).clip, director.sample(12000).cue], ['still', 'none']);
});

test('one speech owner handles started, paused, resumed and ended after the answer', () => {
  const { director, epoch } = start();
  const ticket = { epoch, profileId: 'yoruichi', utteranceId: 'voice-a' };
  director.data(epoch, 'request-a', 200, 'Ответ');
  director.end(epoch, 'request-a', 450);
  assert.ok(director.queueSpeech(ticket));
  assert.equal(director.queueSpeech(ticket), false);
  assert.notEqual(director.sample(470).action, 'talk');
  assert.equal(director.speechPlayback({ ...ticket, profileId: 'mira', state: 'started', time: 480 }), false);
  assert.ok(director.speechPlayback({ ...ticket, state: 'started', time: 490 }));
  assert.equal(director.speechPlayback({ ...ticket, state: 'started', time: 495 }), false);
  assert.equal(director.sample(500).action, 'talk');
  assert.equal(director.sample(510).action, 'talk');
  assert.ok(director.speechPlayback({ ...ticket, state: 'paused', time: 540 }));
  assert.equal(director.sample(550).action, 'idle');
  assert.ok(director.speechPlayback({ ...ticket, state: 'resumed', time: 580 }));
  assert.equal(director.sample(585).action, 'talk');
  assert.ok(director.speechPlayback({ ...ticket, state: 'ended', time: 600 }));
  assert.equal(director.sample(601).action, 'idle');
  assert.equal(director.queueSpeech(ticket), false);
});

test('speech outside a request cannot resume after failure, a new question, hiding or reduced motion', () => {
  const director = createDirector();
  const epoch = director.reset();
  const prepare = (utteranceId) => {
    const ticket = { epoch, profileId: 'yoruichi', utteranceId };
    assert.ok(director.queueSpeech(ticket));
    return (state, time) => director.speechPlayback({ ...ticket, state, time });
  };
  const outside = prepare('event');
  assert.ok(outside('started', 100));
  assert.equal(director.sample(101).action, 'talk');
  assert.ok(outside('failed', 102));
  assert.equal(director.sample(103).action, 'idle');
  const hidden = prepare('hide');
  assert.ok(hidden('started', 110));
  director.display({ hide: true });
  director.display();
  assert.equal(hidden('resumed', 120), false);
  assert.equal(director.sample(121).action, 'idle');
  const reduced = prepare('reduce');
  director.display({ reduce: true });
  assert.equal(reduced('started', 130), false);
  assert.equal(director.sample(131).clip, 'still');
  director.display();
  const question = prepare('question');
  assert.ok(question('started', 140));
  assert.ok(director.begin(epoch, 'new-question', 145));
  assert.equal(question('resumed', 150), false);
  assert.equal(director.sample(151).clip, 'still');
});

test('all nine Atelier views drop the speech frame immediately when playback stops or pauses', () => {
  for (const look of ['storm', 'yoruichi', 'yoruichi_cat']) {
    const manifest = new URL(`../../web/atelier/packs/storm/looks/${look}/manifest.json`, import.meta.url);
    const { views } = JSON.parse(readFileSync(manifest, 'utf8'));
    for (const [framing, view] of Object.entries(views)) {
      for (const stopAt of [1076, 1240, 1609, 1917]) {
        for (const outcome of ['ended', 'paused', 'failed', 'cancelled', 'stop', 'hide', 'reduce']) {
          const timeline = createAtelierTimeline(view);
          const director = createDirector();
          const ticket = { epoch: director.reset(), profileId: 'yoruichi', utteranceId: 'speech' };
          const play = (state, time, change) => director.speechPlayback({ ...ticket, state, time, ...change });
          const draw = (time) => timeline.draw(director.sample(time), time);
          assert.ok(director.queueSpeech(ticket));
          assert.equal(play('started', 950, { utteranceId: 'other' }), false);
          assert.notEqual(draw(980).clip?.action, 'talk');
          assert.ok(play('started', 1000));
          assert.equal(draw(stopAt - 1).clip?.action, 'talk');
          if (outcome === 'stop') assert.ok(director.stopSpeech());
          else if (outcome === 'hide') director.display({ hide: true });
          else if (outcome === 'reduce') director.display({ reduce: true });
          else assert.ok(play(outcome, stopAt));
          assert.notEqual(draw(stopAt).clip?.action, 'talk', `${look}/${framing}/${outcome}/${stopAt}`);
          assert.notEqual(draw(stopAt + 17).clip?.action, 'talk');
          director.display();
          assert.equal(play('resumed', stopAt + 25), outcome === 'paused');
          assert.equal(draw(stopAt + 25).clip?.action === 'talk', outcome === 'paused');
          assert.equal(director.queueSpeech(ticket), false);
        }
      }
    }
  }
});

test('panel and desktop execute the same reserved touch policy, including restrained and reduced motion', async (t) => {
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.includes('/desktop/src/') && /^\.\/[a-zA-Z-]+$/u.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  } });
  t.after(() => hook.deregister());
  const packRoot = new URL('../../web/atelier/packs/', import.meta.url);
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.ok(url.startsWith(packRoot.href));
    return new Response(readFileSync(new URL(url)));
  });
  const { useDesktop } = await import('../src/useDesktop.ts');
  const { useOverlayWalk } = await import('../src/useOverlayWalk.ts');
  const { ipc } = await import('../src/ipc.ts');
  const { loadPack } = await import('../../web/atelier/packages.js');
  for (const command of Object.keys(ipc)) t.mock.method(ipc, command, async () => undefined);
  ipc.characters = () => new Promise(() => {});
  ipc.overlaySpace = async () => ({ interactive: false });
  const pack = await loadPack('storm', 'yoruichi');
  assert.ok(pack.views.full.zones.find(({ id }) => id === 'hand_l'));

  let reduced = false;
  const noop = () => {};
  globalThis.window = { addEventListener: noop, removeEventListener: noop, innerWidth: 1920, innerHeight: 1080,
    devicePixelRatio: 1, matchMedia: () => ({ matches: reduced, addEventListener: noop, removeEventListener: noop }) };
  globalThis.document = { hidden: false, addEventListener: noop, removeEventListener: noop };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const { createApp } = createRenderer({ createComment: () => ({}), insert: noop, remove: noop });
  let state;
  ipc.publish = async (value) => { state = value; };
  const tap = [0, 80].map((time) => ({ id: 1, zone: 'hand', x: 10, y: 10, t: time }));
  const hand = classifyTouch(tap, { interactive: true });
  assert.equal(hand, 'wave');
  for (const [name, mood, policy, disallowMotion, expected] of [
    ['neutral', 'steady', 'reserved', false, 'wave'], ['focused', 'focus', 'reserved', false, 'look'],
    ['low', 'low', 'reserved', false, 'look'], ['off', 'steady', 'off', false, 'idle'],
    ['reduced', 'steady', 'reserved', true, 'idle'],
  ]) {
    reduced = disallowMotion;
    const profile = { id: 'yoruichi', look: 'storm', framing: 'full', motion: true, overlay_touch: true, overlay_drag: true,
      policy: { touch: policy, waiting: 'expressive', initiative: 'off' } };
    let panel, desktop, desktopApp;
    const panelApp = createApp({ setup() {
      panel = useDesktop();
      panel.profiles.yoruichi = profile;
      panel.settings.value.character = 'yoruichi';
      panel.applyCompanion('yoruichi', { mood: { state: mood } });
      panel.scenePack.value = pack;
      return () => null;
    } });
    try {
      panelApp.mount({});
      await nextTick();
      await nextTick();
      panel.scenePack.value = pack;
      panel.setGesturesEnabled(true);
      panel.gesture({ kind: 'tap', zone: 'hand_l' });
      await nextTick();
      await nextTick();
      desktopApp = createApp({ setup() {
        desktop = useOverlayWalk(ref(state), ref('desktop'), ref(true));
        return () => null;
      } });
      desktopApp.mount({});
      const pointer = { pointerId: 1, isPrimary: true, button: 0, buttons: 1, screenX: 10, screenY: 10,
        clientX: 10, clientY: 10, timeStamp: 0,
        currentTarget: { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop } };
      const hit = { zone: 'hand_l', canvas: {
        view: pack.views.full,
        frame: { frame: { path: 'body.png' }, offsetMs: 0 },
        layout: { x: 0, y: 0, scale: 1, width: 300, height: 360 },
        base: [150, 350], speech: { x: 150, y: 50 }, mask: [[5, 5, 25, 30]], still: true,
      } };
      desktop.present(hit.canvas);
      desktop.press(pointer, hit);
      await desktop.release({ ...pointer, buttons: 0, timeStamp: 80 }, false, hit);
      assert.equal(panel.animation.value.action ?? 'idle', expected, name);
      assert.equal(desktop.localAnimation.value?.action ?? 'idle', expected, name);
      const prior = desktop.localAnimation.value?.serial;
      desktop.press(pointer, hit);
      desktop.move({ ...pointer, screenX: 60, clientX: 60, timeStamp: 60 }, hit);
      await desktop.release({ ...pointer, buttons: 0, timeStamp: 130 }, false, hit);
      assert.ok(!desktop.localAnimation.value || desktop.localAnimation.value.serial === prior,
        'a movement did not start a touch animation');
    } finally {
      desktopApp?.unmount();
      panelApp.unmount();
    }
  }
});

test('playback callbacks must match epoch, request, clip serial and mount run', () => {
  const ticket = { epoch: 5, requestId: 'request-b', serial: 12, run: 6 };
  assert.ok(samePlayback(ticket, { ...ticket }));
  assert.equal(samePlayback(ticket, undefined), false);
  for (const change of [{ epoch: 4 }, { requestId: null }, { serial: 11 }, { run: 5 }]) {
    assert.equal(samePlayback(ticket, { ...ticket, ...change }), false);
  }
});

test('contain center bottom leaves blank space at top or at sides', () => {
  assert.equal(spritePoint(100, 50, 288, 356), null);
  assert.deepEqual(spritePoint(144, 228, 288, 356), [288, 256]);
  assert.deepEqual(spritePoint(400, 256, 800, 512), [288, 256]);
  assert.equal(spritePoint(10, 250, 800, 512), null);
  assert.equal(spritePoint(288, 356, 288, 356), null);
  assert.equal(spritePoint(0, 0, 0, 0), null);
});

test('gestures are opt-in and movement, cancellation or a second pointer cannot count as a tap', () => {
  const tap = [{ x: 0, y: 0, t: 0, zone: 'hand', id: 1 }, { x: 2, y: 0, t: 200, zone: 'hand', id: 1 }];
  const opt = { interactive: true };
  assert.equal(classifyTouch(tap), null);
  assert.equal(classifyTouch(tap, opt), 'wave');
  assert.equal(classifyTouch(tap, { ...opt, cancelled: true }), null);
  for (const partial of [{ id: 2 }, { zone: null }, { x: 7 }, { t: 310 }, { t: -50 }]) {
    assert.equal(classifyTouch([tap[0], { ...tap[1], ...partial }], opt), null);
  }
  assert.equal(classifyTouch([tap[0], { ...tap[1], t: 700 }], opt), 'think');
});

test('a head stroke stays inside one zone and differs from a tap', () => {
  const trace = [0, 12, 24, 10].map((x, i) => ({ x, y: 1, t: i * 180, zone: 'head', id: 2 }));
  assert.equal(classifyTouch(trace, { interactive: true }), 'joy');
  trace[2].zone = 'cheek';
  assert.equal(classifyTouch(trace, { interactive: true }), null);
});
