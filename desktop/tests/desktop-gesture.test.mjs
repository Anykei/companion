import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createRenderer, nextTick, ref } from 'vue';
import { beginDesktopGesture, desktopContactCooldown } from '../src/desktop-gesture.ts';
import { contactReaction, createDirector, planContact } from '../src/director.ts';
import { clipDuration, frameAt, geometryAt } from '../../web/atelier/packages.js';
import { createAtelierTimeline } from '../src/atelier-playback.ts';

const cases = [
  ['G01', 'hand_l', [[0, 0, 0], [90, 1, 1]], 'tap', 'wave'],
  ['G02', 'hand_r', [[0, 0, 0], [90, 1, 1]], 'tap', 'think', { mood: 'low', direction: 'down' }],
  ['G03', 'hair', [[0, 0, 0], [80, 0, 0]], 'tap', 'think', { direction: 'up' }],
  ['G04', 'cheek', [[0, 0, 0], [120, 2, 1]], 'tap', 'think', { side: 'left', direction: 'right' }],
  ['G05', 'head', [[0, 0, 0], [250, 0, 0], [340, 18, 0], [500, 0, 0]], 'stroke', 'joy', { policy: 'playful' }],
  ['G06', 'head', [[0, 0, 0], [260, 0, 0], [380, 18, 0], [580, 0, 0]], 'stroke', 'wave', { policy: 'friendly' }],
  ['G07', 'hair', [[0, 0, 0], [300, 1, 1], [750, 0, 0]], 'hold', 'think', { direction: 'down' }],
  ['G08', 'clothes', [[0, 0, 0], [80, 6, 0], [230, 35, 0], [460, 50, 5]], 'drag', null],
  ['G09', 'hair', [[0, 0, 0], [160, 12, 0], [230, 25, 0], [270, 30, 0]], 'drag', null],
  ['G10', 'hair', [[0, 0, 0], [480, 0, 0], [580, 14, 0], [820, 30, 10]], 'drag', null, { touch: false }],
  ['G11', 'head', [[0, 0, 0], [150, 18, 0], [380, 0, 0]], 'stroke', 'joy', { drag: false, policy: 'playful' }],
  ['G12', 'clothes', [[0, 0, 0], [130, 1, 0]], null, null],
  ['G13', 'tail', [[0, 0, 0], [110, 0, 0]], 'tap', 'think',
    { look: 'yoruichi_cat', side: 'right', direction: 'right' }],
  ['G14', 'hand_l', [[0, 0, 0], [80, 0, 0]], null, null, { policy: 'off' }],
  ['G15', 'body', [[0, 0, 0], [160, 28, 0], [260, 29, 0]], 'drag', null],
  ['G16', 'head', [[0, 0, 0], [120, 0, 0]], null, null, { motion: false }],
  ['G17', 'head', [[0, 0, 0], [470, 0, 0], [530, 20, 0, 'body'], [740, 0, 0]], null, null],
  ['G18', 'head', [[0, 0, 0], [250, 6, 0], [460, 24, 0], [560, 0, 0]], 'stroke', 'think', { direction: 'down' }],
];

function track(zone, trace, options = {}) {
  const [first, ...rest] = trace;
  const point = ([time, x, y, next = zone]) => ({ time, x, y, zone: next });
  const gesture = beginDesktopGesture(point(first), {
    touch: options.touch !== false && options.motion !== false && options.policy !== 'off',
    drag: options.drag !== false,
    scale: options.scale,
  });
  for (const move of rest) gesture.sample(point(move));
  return gesture;
}

for (const [id, zone, trace, kind, expected, options = {}] of cases) {
  test(`desktop pointer trace ${id} resolves a single intent and preserves the raw zone`, () => {
    const gesture = track(zone, trace, options);
    const actual = gesture.intent() === 'drag' ? 'drag' : gesture.contact();
    assert.equal(actual, kind);
    const reaction = actual && actual !== 'drag'
      ? contactReaction(actual, zone, options.policy ?? 'reserved', options.mood ?? 'steady',
        options.look ?? 'storm', options.side)
      : null;
    assert.equal(reaction?.gesture ?? null, expected);
    assert.equal(reaction?.direction, options.direction);
  });
}

test('duration and displacement boundaries have explicit precedence', () => {
  for (const [time, expectation] of [[250, 'tap'], [251, null], [549, null], [550, 'hold'], [1800, 'hold'], [1801, null]]) {
    assert.equal(track('hand_r', [[0, 0, 0], [time, 0, 0]]).contact(), expectation);
  }
  assert.equal(track('hair', [[0, 0, 0], [249, 6, 0]]).intent(), 'drag');
  assert.equal(track('hair', [[0, 0, 0], [250, 6, 0]]).intent(), 'stroke');
  assert.equal(track('hair', [[0, 0, 0], [90, 5.99, 0]]).contact(), 'tap');
  assert.equal(track('head', [[0, 0, 0], [250, 6, 0], [650, 16, 0], [850, 0, 0]], { scale: 0.5 }).contact(),
    'stroke');
});

test('disabled transfer, contradictory trace, and a transparent release do not become taps', () => {
  assert.equal(track('hand_l', [[0, 0, 0], [70, 8, 0], [120, 0, 0]], { drag: false }).contact(), null);
  assert.equal(track('hand_l', [[0, 0, 0], [100, 1, 0, null]]).contact(), null);
  assert.equal(track('hand_l', [[0, 0, 0], [90, 0, 0], [88, 0, 0]]).intent(), 'rejected');
  assert.equal(track('hand_l', [[0, 0, 0], [99, Number.NaN, 0]]).intent(), 'rejected');
  assert.equal(track('body', [[0, 0, 0], [100, 8, 0]], { motion: false }).intent(), 'drag');
});

test('a late final sample can finish a stroke but it cannot revive a rejected path', () => {
  assert.equal(track('hair', [[0, 0, 0], [500, 18, 0], [850, 0, 0]]).contact(), 'stroke');
  assert.equal(track('hair', [[0, 0, 0], [500, 18, 0, null], [850, 0, 0]]).contact(), null);
  assert.equal(track('hair', [[0, 0, 0], [500, 18, 0], [850, 0, 0, null]]).contact(), null);
});

test('a compatible contact starts once and rapid attempts at one spot leave a pause', () => {
  const ready = desktopContactCooldown();
  assert.equal(ready(0, 'hand_l', false), true);
  assert.equal(ready(300, 'hand_l', true), false);
  assert.equal(ready(600, 'hand_l', true), false);
  assert.equal(ready(900, 'hand_l', true), false);
  assert.equal(ready(1600, 'hand_l', false), false);
  assert.equal(ready(2800, 'hand_l', false), true);
});

const assetRoot = new URL('../../web/atelier/packs/storm/looks/', import.meta.url);
function installedManifest(look) { return JSON.parse(readFileSync(new URL(`${look}/manifest.json`, assetRoot))); }
function manifest(look) {
  const pack = installedManifest(look);
  for (const view of Object.values(pack.views)) view.clips = view.clips.filter(({ action }) => action !== 'touch');
  return pack;
}

test('installed ART-C2 stays visible, addressable and neutral at both boundaries', (t) => {
  const result = [];
  for (const look of ['storm', 'yoruichi', 'yoruichi_cat']) {
    for (const [framing, view] of Object.entries(installedManifest(look).views)) {
      for (const clip of view.clips.filter(({action, phase}) => action === 'touch' && phase === 'once')) {
        const key = `${look}/${framing}/${clip.variant}`;
        const contact = {kind: clip.variant === 'stroke' ? 'stroke' : 'tap',
          zone: clip.variant === 'stroke' ? 'head' : clip.variant, side: 'right'};
        const options = {view, framing, look, policy: 'reserved', mood: 'steady'};
        for (const policy of ['reserved', 'friendly', 'playful']) {
          assert.equal(planContact(contact, {...options, policy})?.clip, clip, key);
        }
        for (const mood of ['focus', 'low']) {
          assert.notEqual(planContact(contact, {...options, mood})?.gesture, 'touch', key);
        }
        assert.equal(planContact(contact, {...options, resting: false}), null, key);
        assert.equal(planContact(contact, {...options, policy: 'off'}), null, key);
        const end = clipDuration(clip) - 0.001;
        const still = readFileSync(new URL(`${look}/${view.still}`, assetRoot));
        assert.deepEqual(frameAt(clip, 0), {path: view.still}, key);
        assert.deepEqual(frameAt(clip, end), {path: view.still}, key);
        assert.deepEqual(geometryAt(view, clip, 0), {anchors: view.anchors, zones: view.zones}, key);
        assert.deepEqual(geometryAt(view, clip, end), {anchors: view.anchors, zones: view.zones}, key);
        assert.ok(clip.source.frames.some(([path]) => !readFileSync(new URL(`${look}/${path}`, assetRoot)).equals(still)), key);
        result.push(key);
      }
    }
  }
  if (!result.length) t.skip('ART-C2 assets are awaiting delivery');
  else t.diagnostic(`${result.length} ART-C2 clips checked`);
});

function readyTouch(view, variant) {
  return { action: 'touch', variant, phase: 'once', from: 'neutral', to: 'neutral',
    source: { type: 'frames', frames: [[view.still, 70], ['fixture-reaction.png', 240], [view.still, 70]] } };
}

test('R01–R03 select one exact ART-C2 clip from the current view across all looks', () => {
  for (const look of ['storm', 'yoruichi', 'yoruichi_cat']) {
    for (const [framing, view] of Object.entries(manifest(look).views)) {
      view.clips.push(readyTouch(view, 'stroke'));
      if (look === 'yoruichi_cat') view.clips.push(readyTouch(view, 'ear'), readyTouch(view, 'tail'));
      const options = { view, framing, look, policy: 'reserved', mood: 'steady' };
      for (const [id, zone, trace, kind, , gestureOptions] of cases.filter(([id]) => ['G05', 'G06', 'G11', 'G18'].includes(id))) {
        const contact = track(zone, trace, gestureOptions).contact();
        assert.equal(contact, kind, id);
        const result = planContact({ kind: contact, zone }, options);
        assert.equal(result?.variant, 'stroke', `${look}/${framing}/${id}`);
        assert.equal(result.gesture, 'touch');
      }
      assert.equal(planContact({ kind: 'hold', zone: 'head' }, options)?.gesture, 'think');
      const ear = planContact({ kind: 'tap', zone: 'ear' }, options);
      const tail = planContact({ kind: track('tail', cases[12][2]).contact(), zone: 'tail', side: 'right' }, options);
      assert.equal(ear?.variant, look === 'yoruichi_cat' ? 'ear' : undefined);
      assert.equal(tail?.variant, look === 'yoruichi_cat' && framing === 'full' ? 'tail' : undefined);
    }
  }
});

test('R04–R05 use human torso arms and enforce mood, policy, and boundary compatibility', () => {
  const view = manifest('storm').views.torso;
  view.clips.push(readyTouch(view, 'stroke'));
  const options = { view, framing: 'torso', look: 'storm', policy: 'reserved', mood: 'steady' };
  for (const side of ['arm_l', 'arm_r']) {
    const kind = track(side, [[0, 0, 0], [100, 0, 0]]).contact();
    assert.equal(planContact({ kind, zone: side }, options)?.gesture, 'wave');
    assert.equal(planContact({ kind, zone: side }, { ...options, framing: 'full' }), null);
  }
  const stroke = { kind: 'stroke', zone: 'hair' };
  for (const restrictions of [{ resting: false }, { policy: 'off' }, { mood: 'cooler' }, { mood: 'defeat' }]) {
    assert.equal(planContact(stroke, { ...options, ...restrictions }), null);
  }
  for (const mood of ['focus', 'low']) {
    assert.equal(planContact(stroke, { ...options, mood })?.variant, 'down');
  }
  const incompatible = view.clips.at(-1);
  incompatible.source.frames.at(-1)[0] = 'wrong-return.png';
  assert.equal(planContact(stroke, options)?.variant, 'down');
  incompatible.source.frames.at(-1)[0] = view.still;
  incompatible.geometry = [{ atMs: 300, anchors: { face: [1, 1] } }];
  assert.equal(planContact(stroke, options)?.variant, 'down');
});

test('R06 directional and special commands use actual clip lengths and expire once', () => {
  for (const look of ['storm', 'yoruichi']) {
    const view = manifest(look).views.full;
    const wave = planContact({ kind: 'tap', zone: 'hand_l' }, { view, framing: 'full', look, policy: 'reserved', mood: 'steady' });
    assert.equal(wave.clip.variant, 'a');
    assert.equal(wave.duration, 1260);
    assert.equal(wave.duration, clipDuration(wave.clip));
    const director = createDirector();
    const epoch = director.reset();
    const timeline = createAtelierTimeline(view);
    assert.equal(director.touch(epoch, 100, wave.gesture, wave.duration, wave.variant), true);
    assert.equal(timeline.draw(director.sample(1301), 1301).clip, wave.clip);
    assert.equal(director.touch(epoch, 1500, wave.gesture, wave.duration), false);
    assert.equal(director.sample(1360).action, 'idle');
    assert.equal(director.touch(epoch, 1860, 'touch', 380, 'left'), false);
    assert.equal(director.touch(epoch, 1860, 'touch', 380), false);
    assert.equal(director.touch(epoch, 1860, 'touch', 380, 'stroke'), true);
    assert.equal(director.sample(1861).variant, 'stroke');
    assert.equal(director.sample(2240).action, 'idle');
  }
});

test('a quick release waits for the native drag and the final frame; cancel preserves home', async (t) => {
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.includes('/desktop/src/') && /^\.\/[a-zA-Z-]+$/u.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  } });
  t.after(() => hook.deregister());
  const assets = new URL('../../web/atelier/packs/', import.meta.url);
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.ok(url.startsWith(assets.href));
    return new Response(readFileSync(new URL(url)));
  });
  const { useOverlayWalk } = await import('../src/useOverlayWalk.ts');
  const { ipc } = await import('../src/ipc.ts');
  const noop = () => {};
  globalThis.window = { addEventListener: noop, removeEventListener: noop, innerWidth: 300, innerHeight: 360,
    devicePixelRatio: 1 };
  const room = { interactive: true, epoch: 9, monitor: 'fixture', scale: 1, origin: { x: 200, y: 200 },
    work: { x: 0, y: 0, width: 900, height: 900 }, size: { width: 300, height: 360 } };
  const deferred = Promise.withResolvers();
  const started = Promise.withResolvers();
  const finishedFrames = [];
  const endings = [];
  const homes = [];
  let first = true;
  t.mock.method(ipc, 'overlaySpace', async () => room);
  t.mock.method(ipc, 'presentOverlayFrame', async (frame) => finishedFrames.push(frame));
  t.mock.method(ipc, 'beginOverlayMotion', async (...args) => {
    if (first) { first = false; started.resolve(args); await deferred.promise; }
  });
  t.mock.method(ipc, 'endOverlayMotion', async (...args) => endings.push(args));
  t.mock.method(ipc, 'walkProfile', async (...args) => homes.push(args));
  const state = ref({ avatar: { id: 'yoruichi', look: 'storm', framing: 'head', motion: false },
    scale: 1, animation: { epoch: 7 }, walk: { overlay_drag: true, touch: 'off', reduced: true } });
  const { createApp } = createRenderer({ createComment: () => ({}), insert: noop, remove: noop });
  let walk;
  const app = createApp({ setup() {
    walk = useOverlayWalk(state, ref('desktop'), ref(true));
    return () => null;
  } });
  app.mount({});
  t.after(() => {
    app.unmount();
    delete globalThis.window;
  });
  const shown = { frame: { frame: { path: 'body.png' }, offsetMs: 0 },
    layout: { x: 0, y: 0, scale: 1, width: 300, height: 360 },
    base: [150, 350], speech: { x: 150, y: 40 }, mask: [[5, 5, 25, 30]], still: true };
  const hit = { zone: 'clothes', canvas: shown };
  let capture;
  const holder = {
    setPointerCapture: (id) => { capture = id; },
    hasPointerCapture: (id) => id === capture,
    releasePointerCapture: () => { capture = undefined; },
  };
  const event = (time, x, buttons = 1) => ({
    pointerId: 1, isPrimary: true, button: 0, buttons, timeStamp: time, screenX: x, screenY: 20,
    clientX: x, clientY: 20, currentTarget: holder,
  });
  await nextTick();
  walk.present(shown);
  walk.press(event(0, 20), hit);
  walk.move(event(50, 29), hit);
  const [, id] = await started.promise;
  const release = walk.release(event(92, 40, 0), false, hit);
  assert.equal(walk.pointerBusy(), true);
  assert.deepEqual(endings, []);
  deferred.resolve();
  await release;
  assert.deepEqual(finishedFrames.findLast(({ routeId }) => routeId === id)?.origin, { x: 220, y: 200 });
  assert.deepEqual(endings, [[9, id, true]]);
  assert.deepEqual(homes, [['yoruichi', { walk_home: { monitor: 'fixture', x: 370, y: 550 } }]]);
  assert.equal(walk.pointerBusy(), false);
  assert.equal(walk.isCarrying(), false);

  walk.press(event(200, 30), hit);
  walk.move(event(270, 45), hit);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(walk.isCarrying(), true);
  await walk.release(event(300, 45, 0), true);
  await walk.release(event(350, 45, 0), false, hit);
  assert.equal(homes.length, 1);
  assert.equal(endings.length, 2);
  assert.notEqual(endings[1][2], true);
  assert.equal(walk.pointerBusy(), false);

});

test('R07 a prepared old reaction stays cancelled and the new clip starts once after decoding', async (t) => {
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.includes('/desktop/src/') && /^\.\/[a-zA-Z-]+$/u.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  } });
  t.after(() => hook.deregister());
  t.mock.method(globalThis, 'fetch', async (url) => new Response(readFileSync(new URL(url))));
  let time = 0;
  t.mock.method(performance, 'now', () => time);
  const { useOverlayWalk } = await import('../src/useOverlayWalk.ts');
  const { ipc } = await import('../src/ipc.ts');
  const noop = () => {};
  globalThis.window = { addEventListener: noop, removeEventListener: noop, innerWidth: 300, innerHeight: 360,
    devicePixelRatio: 1 };
  t.mock.method(ipc, 'overlaySpace', () => new Promise(() => {}));
  const home = t.mock.method(ipc, 'walkProfile', async () => {});
  const move = t.mock.method(ipc, 'beginOverlayMotion', async () => {});
  const fixture = ref({ avatar: { id: 'yoruichi', look: 'storm', framing: 'head', motion: true },
    scale: 1, animation: { epoch: 7 }, walk: { overlay_drag: false, touch: 'reserved', mood: 'steady', initiative: 'off' } });
  const { createApp } = createRenderer({ createComment: () => ({}), insert: noop, remove: noop });
  const prepared = [];
  let walk;
  const app = createApp({ setup() {
    walk = useOverlayWalk(fixture, ref('desktop'), ref(true), undefined, clip => {
      const request = Promise.withResolvers();
      prepared.push({ clip, ...request });
      return request.promise;
    });
    return () => null;
  } });
  app.mount({});
  t.after(() => { app.unmount(); delete globalThis.window; });

  let captured;
  const holder = { setPointerCapture: id => { captured = id; }, hasPointerCapture: id => id === captured,
    releasePointerCapture: () => { captured = undefined; } };
  const event = (timeStamp, x, buttons = 1) => ({ pointerId: 1, isPrimary: true, button: 0, buttons, timeStamp,
    screenX: x, screenY: 20, currentTarget: holder });
  const drawing = (view, zone) => ({ zone, canvas: { view, frame: { frame: { path: view.still }, offsetMs: 0 },
    layout: { x: 0, y: 0, scale: 1, width: 300, height: 360 }, base: [150, 350], speech: { x: 150, y: 40 },
    mask: [[5, 5, 25, 30]], still: true } });

  const head = manifest('storm').views.head;
  head.clips.push(readyTouch(head, 'stroke'));
  const first = drawing(head, 'hair');
  walk.present(first.canvas);
  walk.press(event(0, 20), first);
  walk.move(event(320, 40), first);
  const stale = walk.release(event(520, 20, 0), false, first);
  assert.equal(prepared[0].clip.variant, 'stroke');
  assert.equal(walk.localAnimation.value, undefined);

  fixture.value.avatar.look = 'yoruichi_cat';
  prepared[0].resolve(true);
  await stale;
  assert.equal(walk.localAnimation.value, undefined);

  const cat = manifest('yoruichi_cat').views.head;
  cat.clips.push(readyTouch(cat, 'ear'));
  const second = drawing(cat, 'ear');
  walk.present(second.canvas);
  time = 1000;
  walk.press(event(1000, 20), second);
  const release = walk.release(event(1080, 20, 0), false, second);
  assert.equal(prepared[1].clip.variant, 'ear');
  time = 1520;
  prepared[1].resolve(true);
  await release;
  assert.equal(walk.localAnimation.value?.variant, 'ear');
  assert.equal(walk.localAnimation.value.stampMs, performance.timeOrigin + 1520);

  const serial = walk.localAnimation.value.serial;
  for (let i = 0; i < 100; i++) {
    walk.press(event(1530 + i, 20), second);
    await walk.release(event(1590 + i, 20, 0), false, second);
  }
  assert.equal(walk.localAnimation.value.serial, serial);
  assert.equal(prepared.length, 2);
  assert.equal(home.mock.callCount(), 0);
  assert.equal(move.mock.callCount(), 0);
});
