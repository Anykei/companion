import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { clipDuration } from '../../web/atelier/packages.js';
import { chooseLabEdge } from '../src/edge-lab-plan.ts';
import { tapGesture, touchReaction, touchZone } from '../src/director.ts';
import {
  chooseDesktopInterest, holdContactDrift, idleActivities, idleDelay, lifeDelay, motionAt, planWalk, quietActivities, routeClearAhead,
  sampleWalk, stopWalk, usesNativeSupportLine, viewFits, walkingSeries,
} from '../src/walk-plan.ts';

const anchors = { base: [64, 79], grip: [64, 40], fx: [64, 0], foot_l: [74, 77], foot_r: [38, 77] };
const size = [128, 80];

function views() {
  const clips = [];
  for (const direction of ['left', 'right']) {
    const sign = direction === 'left' ? -1 : 1;
    const pose = 'walk_' + direction;
    const common = { direction, variant: direction, action: 'walk' };
    clips.push({
      ...common, phase: 'in', from: 'neutral', to: pose,
      source: { type: 'frames', frames: [['in.png', 20]] },
      motion: [[0, 0, 'both'], [20, 0, 'both']],
    }, {
      ...common, phase: 'hold', from: pose, to: pose,
      source: { type: 'frames', frames: ['a', 'b', 'c', 'd'].map((name) => [name + '.png', 175]) },
      motion: [[0, 0, 'left'], [175, sign * 17, 'left'], [350, sign * 34, 'right'],
        [525, sign * 51, 'right'], [700, sign * 68, 'left']],
      geometry: [
        { atMs: 0, anchors },
        { atMs: 175, anchors: { foot_l: [74 - sign * 17, 77] } },
        { atMs: 350, anchors: { foot_r: [74, 77] } },
        { atMs: 525, anchors: { foot_r: [74 - sign * 17, 77] } },
      ],
      safeMs: [0, 350],
    }, {
      ...common, phase: 'out', from: pose, to: 'neutral',
      source: { type: 'frames', frames: [['out.png', 80]] },
      motion: [[0, 0, 'both'], [80, 0, 'both']],
    });
  }
  return { size, still: 'idle.png', anchors, zones: [], clips };
}

function settings(patch = {}) {
  return {
    series: walkingSeries(views()), area: { x: 0, y: 0, width: 600, height: 300 },
    start: [250, 150], scale: 0.5, routeId: 'route', sceneEpoch: 5, startedAt: 2000, ...patch,
  };
}

test('absolute time yields equal +102 and -102 displacements at 30 Hz, 60 Hz and with dropped frames', () => {
  for (const [direction, sign] of [['left', -1], ['right', 1]]) {
    const route = planWalk(settings({ direction, cycles: 3 }));
    assert.ok(route);
    assert.equal(route.cycles, 3);
    const holdStart = route.startedAt + 20;
    const holdEnd = holdStart + 2100;
    const mixed = sampleWalk(route, holdStart + 870);
    assert.equal(mixed.phase, 'hold');
    assert.equal(mixed.offsetMs, 170);
    assert.equal(mixed.routeId, 'route');
    assert.equal(mixed.sceneEpoch, 5);
    for (const interval of [1000 / 30, 1000 / 60, 1200]) {
      for (let t = holdStart; t < holdEnd; t += interval) sampleWalk(route, t);
      assert.deepEqual(sampleWalk(route, holdStart + 870), mixed);
      assert.deepEqual(sampleWalk(route, holdEnd).base, [250 + sign * 102, 150]);
    }
    const terminal = sampleWalk(route, route.startedAt + route.durationMs + 500);
    assert.deepEqual(terminal.base, [250 + sign * 102, 150]);
    assert.equal(terminal.done, true);
    assert.deepEqual(terminal.origin, [250 + sign * 102 - 64 * 0.5, 150 - 79 * 0.5]);
  }
});

test('a later base key offsets the canvas origin without moving the support line', () => {
  const view = views();
  const hold = view.clips.find((clip) => clip.direction === 'right' && clip.phase === 'hold');
  hold.geometry[1].anchors.base = [65, 77];
  const route = planWalk(settings({ direction: 'right', series: walkingSeries(view) }));
  const sample = sampleWalk(route, route.startedAt + 20 + 175);
  assert.deepEqual(sample.base, [258.5, 150]);
  assert.deepEqual(sample.origin, [226, 111.5]);
  assert.equal(usesNativeSupportLine(route.series), false);
  assert.equal(usesNativeSupportLine(walkingSeries(view).find(({ direction }) => direction === 'left')), true);
});

test('whole silhouette and intermediate path enforce margins, blocked rectangles and one complete cycle minimum', () => {
  const narrow = settings({ start: [32, 150], direction: 'right', cycles: 5 });
  const two = planWalk({ ...narrow, area: { ...narrow.area, width: 134 } });
  assert.equal(two.cycles, 2);
  assert.equal(two.end[0], 100);
  assert.equal(planWalk({ ...narrow, area: { ...narrow.area, width: 97 } }), null);
  const across = settings({ direction: 'right', cycles: 3, obstacles: [{ x: 288, y: 80, width: 2, height: 78 }] });
  assert.equal(planWalk(across), null);
  const otherSide = planWalk({ ...across, direction: undefined });
  assert.equal(otherSide.direction, 'left');
  assert.equal(planWalk({ ...across, obstacles: [], cursor: [320, 148] }), null);
  assert.equal(routeClearAhead(otherSide, otherSide.startedAt + 200, otherSide.area, [], [190, 130]), false);
  assert.equal(planWalk({ ...narrow, start: [32, 12] }), null);
  assert.equal(viewFits(views(), [32, 150], 0.5, narrow.area), true);
});

test('Home chooses the nearest reachable whole cycle without teleporting or going to a worse point', () => {
  const options = settings({ area: { x: -600, y: -200, width: 600, height: 300 }, start: [-180, -10], homeX: -430 });
  const route = planWalk(options);
  assert.ok(route);
  assert.equal(route.direction, 'left');
  assert.equal(route.cycles, 7);
  assert.equal(route.end[0], -418);
  assert.equal(planWalk({ ...options, homeX: -180 }), null);
  assert.equal(planWalk({ ...options, homeX: -181 }), null);
  const outside = planWalk({ ...options, homeX: -1800 });
  assert.ok(outside);
  assert.equal(outside.end[0], -554);
  const obstruction = [{ x: -216, y: -80, width: 10, height: 90 }];
  assert.equal(planWalk({ ...options, obstacles: obstruction }), null);
});

test('safe interruption prefixes the sampled history, or lets the caller freeze the same support point', () => {
  const route = planWalk(settings({ direction: 'right', cycles: 3 }));
  const during = route.startedAt + 20 + 340;
  const shortened = stopWalk(route, during);
  assert.ok(shortened);
  assert.equal(shortened.durationMs, 20 + 350 + 80);
  assert.deepEqual(sampleWalk(shortened, during), sampleWalk(route, during));
  assert.equal(sampleWalk(shortened, during + 10).phase, 'out');
  assert.deepEqual(shortened.end, [267, 150]);
  assert.equal(stopWalk(route, route.startedAt + 25), null);
  assert.equal(stopWalk(route, during, 89), null);
  assert.equal(stopWalk(route, route.startedAt + route.durationMs), null);
});

test('an incomplete palette and non-addressable or truncated motion cannot generate a walk', () => {
  const view = views();
  const rightOut = view.clips.find((clip) => clip.direction === 'right' && clip.phase === 'out');
  rightOut.source = { type: 'webp', file: 'right.webp', durationMs: 80 };
  const leftHold = view.clips.find((clip) => clip.direction === 'left' && clip.phase === 'hold');
  leftHold.motion[4][0] = 699;
  assert.deepEqual(walkingSeries(view), []);
  assert.deepEqual(walkingSeries(), []);
  assert.equal(planWalk(settings({ series: walkingSeries(view) })), null);
});

test('Storm ships two complete directional sequences and planted hold contacts at frame boundaries', () => {
  const source = new URL('../../web/atelier/packs/storm/looks/storm/manifest.json', import.meta.url);
  const view = JSON.parse(readFileSync(source, 'utf8')).views.full;
  const tracks = walkingSeries(view);
  assert.deepEqual(tracks.map(({ direction }) => direction), ['left', 'right']);
  for (const track of tracks) {
    assert.ok(holdContactDrift(track, 1) <= 2, track.direction);
    const logical = settings({ series: [track], area: { x: -1500, y: 0, width: 3000, height: 1000 }, start: [0, 600] });
    const route = planWalk({ ...logical, cycles: 2 });
    assert.ok(route);
    assert.equal(route.cycles, 2);
    assert.equal(route.end[0], track.direction === 'left' ? -832 : 831.5);
    const shown = sampleWalk(route, route.startedAt + 900);
    assert.equal(shown.phase, 'hold');
    assert.ok(shown.frame.path.startsWith('full/life/'));
    assert.ok(shown.support === 'left' || shown.support === 'right');
    assert.deepEqual(sampleWalk(route, route.startedAt + route.durationMs).base, route.end);
  }
});

test('Storm keeps the displayed foot planted between PNG changes across refresh rates and dropped frames', () => {
  const source = new URL('../../web/atelier/packs/storm/looks/storm/manifest.json', import.meta.url);
  const tracks = walkingSeries(JSON.parse(readFileSync(source, 'utf8')).views.full);
  for (const track of tracks) {
    const route = planWalk(settings({ series: [track], cycles: 2,
      area: { x: 0, y: 0, width: 1920, height: 1080 }, start: [960, 810], startedAt: 0 }));
    const holdStart = clipDuration(track.in);
    const holdEnd = holdStart + 2 * clipDuration(track.hold);
    for (const fps of [30, 60, 144]) {
      for (const shift of [0, 0.5]) {
        const contacts = new Map();
        const sides = new Set();
        for (let i = 0; i * 1000 / fps + shift < holdEnd; i++) {
          const time = i * 1000 / fps + shift;
          if (time < holdStart || i % 11 === 7) continue;
          const frame = sampleWalk(route, time);
          for (const side of ['left', 'right']) {
            if (frame.support !== side && frame.support !== 'both') { contacts.delete(side); continue; }
            sides.add(side);
            const point = frame.feet[side];
            const planted = contacts.get(side);
            if (!planted) contacts.set(side, point);
            else assert.ok(Math.hypot(point[0] - planted[0], point[1] - planted[1]) <= 2,
              `${track.direction} ${fps} Hz +${shift} ms, foot ${side} at ${time}`);
          }
        }
        assert.equal(sides.size, 2);
      }
    }
  }
});

test('all supplied walking tracks keep continuous support at the start, repeat and end of the cycle', () => {
  for (const look of ['storm', 'yoruichi', 'yoruichi_cat']) {
    const source = new URL(`../../web/atelier/packs/storm/looks/${look}/manifest.json`, import.meta.url);
    const tracks = walkingSeries(JSON.parse(readFileSync(source, 'utf8')).views.full);
    assert.deepEqual(tracks.map(({ direction }) => direction), ['left', 'right']);
    for (const track of tracks) {
      const route = planWalk(settings({ series: [track], cycles: 2, startedAt: 0,
        area: { x: 0, y: 0, width: 1920, height: 1080 }, start: [960, 810] }));
      assert.equal(route.cycles, 2);
      for (const part of route.parts.slice(1)) {
        const before = sampleWalk(route, part.startsMs - 0.001);
        const after = sampleWalk(route, part.startsMs);
        const planted = ['left', 'right'].filter((side) => [before, after]
          .every(({ support }) => support === 'both' || support === side));
        assert.ok(planted.length, `${look}/${track.direction}/${part.phase}`);
        for (const side of planted) {
          const [oldX, oldY] = before.feet[side];
          const [newX, newY] = after.feet[side];
          assert.ok(Math.hypot(newX - oldX, newY - oldY) <= 2, `${look}/${track.direction}/${part.phase}/${side}`);
        }
      }
    }
  }
});

test('tracks with interpolated motion keep moving between drawing keys', () => {
  const route = planWalk(settings({ direction: 'right', cycles: 1 }));
  const hold = route.startedAt + 20;
  const midpoint = sampleWalk(route, hold + 87.5);
  assert.equal(midpoint.base[0], 254.25);
});

test('a completed desktop interest schedules the next after 30 to 75 seconds', () => {
  assert.equal(lifeDelay(() => 0), 30000);
  assert.equal(lifeDelay(() => 0.5), 52500);
  assert.equal(lifeDelay(() => 1), 75000);
});

test('Storm activities require compatible poses, independent permissions, and free space', () => {
  const source = new URL('../../web/atelier/packs/storm/looks/storm/manifest.json', import.meta.url);
  const view = JSON.parse(readFileSync(source, 'utf8')).views.full;
  const area = { x: 0, y: 0, width: 1300, height: 900 };
  const choose = (change = {}) => idleActivities(view, [650, 800], 0.5, area, [],
    { activities: true, sleep: false, ...change });
  assert.deepEqual(choose().map(({ id }) => id), ['sit.floor', 'activity.glove', 'activity.book']);
  assert.deepEqual(choose({ activities: false }), []);
  assert.deepEqual(choose({ activities: false, sleep: true }).map(({ id }) => id), ['sleep.doze']);
  assert.deepEqual(idleActivities(view, [650, 800], 0.5, area, [{ x: 640, y: 785, width: 20, height: 15 }],
    { activities: true, sleep: true }), []);
});

const book = { id: 'B', interest: 'activity.book', epoch: 7, approved: true, route: 'here' };
const glove = { ...book, id: 'G', interest: 'activity.glove' };
const path = { ...book, id: 'P', place: 'left', motive: 'explore', newToAvatar: true, interest: 'walk', route: 'horizontal', reachable: true, sameLevel: true, released: true };
const toBook = { ...path, id: 'PB', motive: 'settle', moreRoom: true, interest: book.interest };
const idleSnapshot = {
  here: 'middle', visited: [], mode: 'desktop', initiativeAllowed: true, visible: true, interactive: true, unlocked: true, busy: false,
  gameActive: false, reduced: false, quiet: false, pose: 'neutral', framing: 'full',
  look: 'storm', tone: 'balanced', mood: 'steady', epoch: 7, recent: [], lastMoved: false,
  walk_auto: true, walk_pinned: false, idle_activities: true, idle_sleep: false,
  walk_weights: { idle: 55, activity: 25, walk: 20 }, plans: [book, glove, path],
};
const pick = (patch, u) => chooseDesktopInterest({ ...idleSnapshot, ...patch }, () => u);
function blocked(patch) {
  assert.deepEqual(chooseDesktopInterest({ ...idleSnapshot, ...patch }, () => assert.fail('Случайный выбор запрещён')), { kind: 'rest' });
}
function count(patch, key) {
  let n = 0;
  for (let i = 0; i < 1000; i++) if (pick(patch, (i + 0.5) / 1000).interest === key) n++;
  return n;
}

test('Жёсткие запреты отрабатывают до случайного выбора', () => {
  for (const patch of [
    { initiativeAllowed: false }, { initiativeAllowed: undefined }, { tone: undefined }, { mode: 'observe' }, { mode: 'hidden' }, { visible: false }, { interactive: false },
    { unlocked: false }, { busy: true }, { gameActive: true }, { reduced: true }, { quiet: true },
    { framing: 'head' }, { framing: 'torso' },
    { pose: 'edge' }, { gameActive: undefined }, { walk_weights: null }, { plans: [] },
  ]) blocked(patch);
});

test('До книги по горизонтали можно идти только при обоих разрешениях и допуске маршрута', () => {
  const plans = [toBook];
  assert.deepEqual(pick({ plans }, 0.95), { kind: 'walk', id: 'PB', interest: 'activity.book' });
  for (const patch of [{ walk_auto: false }, { idle_activities: false }, { walk_pinned: true },
    { walk_weights: { idle: 1, activity: 0, walk: 100 } }])
    blocked({ plans, ...patch });
  for (const patch of [{ approved: false }, { released: false }, { reachable: false }, { epoch: 6 },
    { route: 'jump' }, { route: 'edge' }, { sameLevel: false }, { sameLevel: undefined }])
    blocked({ plans: [{ ...toBook, ...patch }] });
  blocked({ plans: [toBook, toBook] });
  assert.equal(pick({ walk_auto: false, plans: [book, toBook] }, 0.9).id, 'B');
});

test('Выбор класса не зависит от числа путей, а доступные классы заполняют весь диапазон', () => {
  const paths = Array.from({ length: 60 }, (_, i) => ({ ...path, id: String(i) }));
  const many = { plans: [...paths, book], walk_weights: { idle: 1, activity: 100, walk: 100 } };
  assert.equal(count(many, 'walk'), 500);
  assert.equal(count(many, undefined), 0);
  assert.equal(count({ ...many, plans: paths }, undefined), 0);
  assert.equal(count({ plans: [book, glove, { ...book, id: 'B2' }, path] }, book.interest), count({}, book.interest));
});

test('Характер и недавний опыт меняют выбор с сохранением запрета повторов', () => {
  assert.equal(pick({ tone: 'calm' }, 0.3).id, 'B');
  assert.equal(pick({ tone: 'playful' }, 0.3).id, 'G');
  assert.ok(count({ mood: 'joy' }, glove.interest) > count({}, glove.interest));
  assert.ok(count({ recent: ['sit.floor', book.interest] }, book.interest) < count({}, book.interest));
  assert.equal(pick({ recent: [book.interest], plans: [book, toBook], walk_auto: false }, 0.9).id, 'B');
  assert.equal(pick({ recent: [book.interest] }, 0.3).id, 'G');
  for (const mood of ['focus', 'low'])
    assert.ok(count({ mood }, book.interest) > count({}, book.interest));
});

test('Облик и разрешение сна проверяются независимо', () => {
  const sleep = { ...book, interest: 'sleep.curled' };
  const cat = { look: 'yoruichi_cat', idle_activities: false, plans: [sleep] };
  blocked(cat);
  blocked({ ...cat, idle_sleep: true, look: 'storm' });
  blocked({ look: 'yoruichi', plans: [glove] });
  assert.equal(pick({ ...cat, idle_sleep: true }, 0.92).interest, 'sleep.curled');
  assert.equal(pick({ look: 'yoruichi', plans: [{ ...book, interest: 'activity.hair' }] }, 0.92).interest, 'activity.hair');
  blocked({ plans: [{ ...book, interest: 'edge' }] });
});

test('Результат воспроизводим. Нет поправок к симпатии и исполнения внешней команды', () => {
  const snapshot = { ...idleSnapshot, affinity: 10, command: 'walk' };
  const before = structuredClone(snapshot);
  const a = chooseDesktopInterest(snapshot, () => 0.73);
  assert.deepEqual(a, pick({ affinity: 99 }, 0.73));
  assert.deepEqual(snapshot, before);
  assert.equal(pick(snapshot, 0).id, 'B');
  for (const u of [NaN, -0.001, 1, Infinity]) assert.equal(pick({}, u).kind, 'rest');
});

test('Единственное разрешённое занятие можно повторить после паузы', () => {
  const basis = { plans: [book], walk_auto: false };
  const idle = pick(basis, 0.1);
  assert.equal(idle.id, 'B');
  assert.equal(pick(basis, 0.9).id, 'B');
  assert.equal(pick({ ...basis, recent: [book.interest] }, 0.9).id, 'B');
  assert.equal(pick({ ...basis, recent: [null, book.interest] }, 0.9).id, 'B');
  assert.equal(pick({ ...basis, recent: [null, null, null] }, 0.9).id, 'B');
});

test('Для движения нужна причина, цель доступна и недавно не посещалась', () => {
  const approach = extras => ({ plans: [{ ...path, ...extras }] });
  blocked(approach({ motive: undefined }));
  assert.equal(pick(approach({ newToAvatar: false }), 0.94).id, 'P');
  blocked(approach({ place: 'middle' }));
  blocked({ ...approach({}), visited: ['left'] });
  blocked({ plans: [{ ...toBook, moreRoom: false }] });
  assert.equal(pick(approach({}), .94).id, 'P');
  const familiar = { ...approach({ motive: 'return', newToAvatar: false }), favorite: 'left' };
  blocked(familiar);
  assert.equal(pick({ ...familiar, mood: 'warm' }, .94).id, 'P');
});

test('Приоритет пути и повторная попытка на месте проверяют безопасность кандидатов', () => {
  assert.equal(count({}, 'walk'), 444);
  assert.equal(count({ walk_auto: false }, undefined), 0);
  assert.equal(pick({ prefer: 'walk' }, 0).id, 'P');
  assert.equal(pick({ prefer: 'walk', walk_pinned: true }, 0).id, 'B');
  assert.equal(pick({ prefer: 'activity' }, 0.99).id, 'G');
  assert.equal(pick({ prefer: 'activity', idle_activities: false }, 0.99).id, 'P');
  const secondPath = { ...path, id: 'Q', place: 'right', revisitWeight: 0.25 };
  assert.equal(pick({ plans: [path, secondPath] }, 0.75).id, 'P');
  assert.equal(pick({ plans: [path, secondPath] }, 0.9).id, 'Q');
});

test('AI06 uses the lab clock and rejects a lost fixture or an unavailable surface', () => {
  const target = { available: true, aligned: true };
  const next = idleDelay(() => 0.5);
  assert.equal(chooseLabEdge(idleSnapshot, target, next - 1, next, () => 0.9), false);
  assert.equal(chooseLabEdge(idleSnapshot, target, next, next, () => 0.1), false);
  assert.equal(chooseLabEdge(idleSnapshot, target, next, next, () => 0.9), true);
  assert.equal(chooseLabEdge(idleSnapshot, target, next + 1001, next, () => 0.9), false);
  assert.equal(chooseLabEdge(idleSnapshot, { ...target, available: false }, next, next, () => 0.9), false);
  assert.equal(chooseLabEdge(idleSnapshot, { ...target, aligned: false }, next, next, () => 0.9), false);
  assert.equal(chooseLabEdge({ ...idleSnapshot, visible: false }, target, next, next, () => 0.9), false);
});

test('in-place interests use the current look and avoid the protected pointer', () => {
  const manifest = (look) => JSON.parse(readFileSync(new URL(
    `../../web/atelier/packs/storm/looks/${look}/manifest.json`, import.meta.url), 'utf8'));
  const area = { x: 0, y: 0, width: 1400, height: 1000 };
  const preferences = { activities: true, sleep: false };
  const summer = idleActivities(manifest('yoruichi').views.full, [650, 860], 0.5, area, [], preferences);
  const cat = idleActivities(manifest('yoruichi_cat').views.full, [650, 860], 0.5, area, [], preferences);
  assert.ok(summer.some(({ id }) => ['activity.book', 'activity.hair'].includes(id)));
  assert.ok(cat.some(({ id }) => ['activity.groom', 'activity.yarn'].includes(id)));
  for (const [look, activities] of [['yoruichi', summer], ['yoruichi_cat', cat]]) {
    const plans = activities.map(({ id }) => ({ ...book, id, interest: id }));
    const selected = pick({ look, plans }, 0.9);
    assert.equal(selected.kind, 'activity');
    const activity = activities.find(({ id }) => id === selected.id);
    assert.equal(activity.clips[0].from, 'neutral');
    assert.equal(activity.clips.at(-1).to, 'neutral');
  }
  assert.deepEqual(idleActivities(manifest('storm').views.full, [650, 860], 0.5, area, [], preferences, [650, 850]), []);
});

test('head and torso offer two pose-connected activities in each released look', () => {
  for (const look of ['storm', 'yoruichi', 'yoruichi_cat']) {
    const url = new URL(`../../web/atelier/packs/storm/looks/${look}/manifest.json`, import.meta.url);
    const { views } = JSON.parse(readFileSync(url, 'utf8'));
    for (const framing of ['head', 'torso']) {
      const activities = quietActivities(views[framing]);
      assert.deepEqual(activities.map(({ id }) => id), ['think.compare', 'think.reflect']);
      for (const { clips } of activities) {
        assert.deepEqual(clips.map(({ phase }) => phase), ['in', 'hold', 'micro', 'hold', 'out']);
        assert.equal(clips[0].from, 'neutral');
        assert.equal(clips.at(-1).to, 'neutral');
        clips.slice(1).forEach(({ from }, i) => assert.equal(clips[i].to, from));
      }
      const plans = activities.map(({ id }) => ({ ...book, id, interest: id }));
      const snapshot = { look, framing, plans: [...plans, path] };
      assert.equal(pick(snapshot, 0).id, 'think.compare');
      assert.equal(pick({ ...snapshot, recent: ['think.compare'] }, 0).id, 'think.reflect');
      blocked({ ...snapshot, idle_activities: false });
    }
  }
});
test('reserved touch keeps the hand, softens hair and leaves clothing for carrying', () => {
  const reaction = (name, policy) => {
    const zone = touchZone(name);
    return touchReaction(zone ? tapGesture(zone) : null, policy);
  };
  assert.equal(reaction('hand_l', 'reserved'), 'wave');
  assert.equal(reaction('hair', 'reserved'), 'think');
  assert.equal(reaction('clothes', 'reserved'), null);
  assert.equal(reaction('hand_l', 'off'), null);
});

test('motion interpolates between absolute keys and changes support at an exact key', () => {
  const track = walkingSeries(views())[1];
  assert.deepEqual(motionAt(track.hold, 87.5), { displacement: 8.5, support: 'left' });
  assert.deepEqual(motionAt(track.hold, 350), { displacement: 34, support: 'right' });
  assert.deepEqual(motionAt(track.hold, 700), { displacement: 68, support: 'left' });
});

test('Storm’s legacy X11 metadata still plans both routes using the current pack’s canvases', () => {
  const directory = new URL('../../web/atelier/packs/storm/looks/storm/', import.meta.url);
  const current = JSON.parse(readFileSync(new URL('manifest.json', directory), 'utf8')).views.full;
  const legacy = JSON.parse(readFileSync(new URL('../src/walk-storm-legacy.json', import.meta.url), 'utf8'));
  assert.equal(legacy.version, 1);
  assert.equal(legacy.clips.length, 6);
  const tracks = walkingSeries({ ...current, clips: legacy.clips }).filter(usesNativeSupportLine);
  assert.deepEqual(tracks.map(({ direction }) => direction).sort(), ['left', 'right']);
  const paths = new Set(legacy.clips.flatMap(({ source }) => source.frames.map(([path]) => path)));
  assert.equal(paths.size, 25);
  for (const path of paths) assert.equal(readFileSync(new URL(path, directory)).subarray(1, 4).toString('ascii'), 'PNG');
  for (const series of tracks) {
    const route = planWalk({ series: [series], scale: 0.5, start: [960, 810], area: { x: 0, y: 0, width: 1920, height: 1080 },
      sceneEpoch: 1, startedAt: 0, routeId: 'legacy-storm', cycles: 2 });
    assert.equal(route.cycles, 2);
    assert.equal(sampleWalk(route, route.durationMs).done, true);
  }
});
