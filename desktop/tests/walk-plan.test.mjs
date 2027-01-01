import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { clipDuration } from '../../web/atelier/packages.js';
import { tapGesture, touchReaction, touchZone } from '../src/director.ts';
import {
  chooseDesktopInterest, chooseIdle, holdContactDrift, idleActivities, idleDelay, motionAt, pickIdleActivity, planWalk, routeClearAhead,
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

test('seeded idle policy has a fresh interval and always allows rest', () => {
  const weights = { rest: 2, activity: 3, walk: 5 };
  const allowed = { activity: true, walk: true };
  assert.equal(idleDelay(() => 0), 60000);
  assert.equal(idleDelay(() => 0.5), 120000);
  assert.equal(idleDelay(() => 1), 180000);
  assert.equal(chooseIdle(weights, allowed, undefined, () => 0), 'rest');
  assert.equal(chooseIdle(weights, allowed, undefined, () => 0.3), 'activity');
  assert.equal(chooseIdle(weights, allowed, undefined, () => 0.7), 'walk');
  assert.equal(chooseIdle(weights, allowed, 'walk', () => 0.99), 'activity');
  assert.equal(chooseIdle(weights, { activity: false, walk: false }, undefined, () => 0.99), 'rest');
});

test('Storm can sit, read or play with a glove without repeating the last activity', () => {
  const source = new URL('../../web/atelier/packs/storm/looks/storm/manifest.json', import.meta.url);
  const view = JSON.parse(readFileSync(source, 'utf8')).views.full;
  const area = { x: 0, y: 0, width: 1300, height: 900 };
  const choose = (change = {}) => idleActivities(view, [650, 800], 0.5, area, [],
    { activities: true, sleep: false, quiet: false, joy: false, ...change });
  const all = choose();
  assert.deepEqual(all.map(({ id }) => id), ['sit.floor', 'activity.glove', 'activity.book']);
  assert.deepEqual([0.1, 0.5, 0.85].map((roll) => pickIdleActivity(all, undefined, () => roll)?.id),
    ['sit.floor', 'activity.glove', 'activity.book']);
  assert.equal(pickIdleActivity(all, 'sit.floor', () => 0).id, 'activity.glove');
  assert.deepEqual(choose({ activities: false }), []);
  assert.deepEqual(choose({ activities: false, sleep: true }).map(({ id }) => id), ['sleep.doze']);
  assert.deepEqual(choose({ quiet: true, sleep: true }).map(({ id }) => id), ['activity.book']);
  assert.equal(pickIdleActivity(choose({ joy: true }), undefined, () => 0.75).id, 'activity.glove');
  assert.deepEqual(idleActivities(view, [650, 800], 0.5, area, [{ x: 640, y: 785, width: 20, height: 15 }],
    { activities: true, sleep: true, quiet: false, joy: false }), []);
});

test('inspection uses a short feasible route, with in-place and glance fallbacks', () => {
  const paths = settings({ cursor: [130, 150] });
  const book = { id: 'activity.book', weight: 3, clips: [] };
  const input = {
    start: paths.start, area: paths.area, cursor: paths.cursor, paths,
    weights: { rest: 2, activity: 3, walk: 5 }, activities: [book], inspect: true,
  };
  const free = chooseDesktopInterest({ ...input, home: [318, 150] }, () => 0.9);
  assert.deepEqual(free, { kind: 'walk', direction: 'right', path: { direction: 'right', homeX: 318, cycles: 2 } });
  const otherLevel = chooseDesktopInterest({ ...input, home: [318, 180] }, () => 0.9);
  assert.equal(otherLevel.kind, 'walk');
  assert.equal(otherLevel.path.homeX, undefined);
  const far = chooseDesktopInterest({ ...input, home: [488, 150] }, () => 0.9);
  assert.equal(far.kind, 'walk');
  assert.equal(far.path.homeX, undefined);
  const inPlace = { kind: 'activity', direction: 'right', activity: book };
  assert.deepEqual(chooseDesktopInterest({ ...input, fitsDestination: () => false }, () => 0.9), inPlace);
  const obstructed = { ...paths, obstacles: [
    { x: 290, y: 80, width: 100, height: 100 },
    { x: 200, y: 80, width: 16, height: 100 },
  ] };
  assert.deepEqual(chooseDesktopInterest({ ...input, paths: obstructed }, () => 0.9), inPlace);
  assert.deepEqual(chooseDesktopInterest({ ...input, paths: undefined }, () => 0.9), inPlace);
  assert.deepEqual(chooseDesktopInterest({ ...input, paths: undefined }, () => 0), inPlace);
  assert.deepEqual(chooseDesktopInterest({ ...input, paths: undefined, inspect: false }, () => 0), { kind: 'rest' });
  const resting = { ...input, paths: undefined, previousActivity: book.id };
  assert.deepEqual(chooseDesktopInterest(resting, () => 0.9), { kind: 'look', direction: 'right' });
  assert.deepEqual(chooseDesktopInterest({ ...resting, inspect: false }, () => 0.9), { kind: 'rest' });
});

test('in-place interests use the current look and avoid the protected pointer', () => {
  const manifest = (look) => JSON.parse(readFileSync(new URL(
    `../../web/atelier/packs/storm/looks/${look}/manifest.json`, import.meta.url), 'utf8'));
  const area = { x: 0, y: 0, width: 1400, height: 1000 };
  const preferences = { activities: true, sleep: false, quiet: false, joy: false, tone: 'calm' };
  const summer = idleActivities(manifest('yoruichi').views.full, [650, 860], 0.5, area, [], preferences);
  const cat = idleActivities(manifest('yoruichi_cat').views.full, [650, 860], 0.5, area, [], preferences);
  assert.ok(summer.some(({ id }) => ['activity.book', 'activity.hair'].includes(id)));
  assert.ok(cat.some(({ id }) => ['activity.groom', 'activity.yarn'].includes(id)));
  for (const activities of [summer, cat]) {
    const selected = chooseDesktopInterest({ start: [650, 860], area, activities,
      weights: { rest: 2, activity: 3, walk: 5 }, inspect: true }, () => 0.9);
    assert.equal(selected.kind, 'activity');
    assert.equal(selected.activity.clips[0].from, 'neutral');
    assert.equal(selected.activity.clips[2].to, 'neutral');
  }
  assert.deepEqual(idleActivities(manifest('storm').views.full, [650, 860], 0.5, area, [], preferences, [650, 850]), []);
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
