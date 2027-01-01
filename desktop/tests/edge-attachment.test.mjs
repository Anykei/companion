import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { clipDuration, frameAt, geometryAt } from '../../web/atelier/packages.js';
import { createSeatedLook, edgeClips, edgeOrigin, edgeTransition, fitsNativeEdgeHandoff } from '../src/edge-attachment.ts';

const looks = ['storm', 'yoruichi', 'yoruichi_cat'];
const directions = ['down', 'right', 'up', 'left'];

async function fixture(look) {
  const path = `../../web/atelier/packs/storm/looks/${look}/manifest.json`;
  const view = JSON.parse(await readFile(new URL(path, import.meta.url))).views.full;
  // The baseline and artist deliveries share the same hold endpoints. Overlay in-memory markers only.
  view.clips = view.clips.filter(({ action, phase }) => action !== 'transfer' && !(action === 'look' && phase === 'micro'));
  return view;
}

function micro(view, look, direction) {
  const { seat: { hold } } = edgeClips(view, look);
  const first = frameAt(hold, 0).path;
  const clip = {
    action: 'look', variant: direction, direction, phase: 'micro', mirrorAllowed: false, from: hold.from, to: hold.to,
    source: { type: 'frames', frames: [[first, 30], [`test/marker-${direction}.png`, 130], [first, 30]] },
    geometry: [{ atMs: 0, ...geometryAt(view, hold, 0) }],
  };
  view.clips.push(clip);
  return clip;
}

function transfers(view, look) {
  const { carry: { hold: carried }, seat: { hold: seated } } = edgeClips(view, look);
  function transfer(start, end, variant) {
    return {
      action: 'transfer', variant, phase: 'once', from: start.from, to: end.to, mirrorAllowed: false,
      source: { type: 'frames', frames: [[frameAt(start, 0).path, 100], ['test/handoff-marker.png', 80], [frameAt(end, 0).path, 100]] },
      geometry: [{ atMs: 0, ...geometryAt(view, start, 0) }, { atMs: 180, ...geometryAt(view, end, 0) }],
    };
  }
  const down = transfer(carried, seated, 'carry_to_edge');
  const up = transfer(seated, carried, 'edge_to_carry');
  view.clips.push(down, up);
  const key = (clip) => `yoruichi/${look}/full/transfer/${clip.variant}/once`;
  return { down, up, handoffs: { [key(down)]: { handoffMs: 100 }, [key(up)]: { handoffMs: 180 } } };
}

test('one accepted seated direction leaves missing directions in edge.hold (S02)', async () => {
  const view = await fixture('storm');
  micro(view, 'storm', 'down');
  const look = createSeatedLook(view, edgeClips(view, 'storm'), 0);
  assert.equal(look.request('up', 0), false);
  assert.equal(look.sample(0, 'up', true, true).clip.action, 'edge');
  assert.equal(look.request('down', 1), true);
  const start = look.sample(1, 'down', true, true);
  assert.equal(start.clip.variant, 'down');
  assert.equal(start.clip.phase, 'micro');
  assert.equal(start.support, 'seat');
  assert.equal(look.sample(500, 'down', true, true).clip.action, 'edge');
});

test('summer skips a labelled safe exposure with the wrong PNG and matches the actual seam (S04, S05)', async () => {
  const view = await fixture('yoruichi');
  micro(view, 'yoruichi', 'down');
  const clips = edgeClips(view, 'yoruichi');
  assert.equal(frameAt(clips.seat.hold, 965).path, 'full/edge3.png');
  assert.equal(frameAt(clips.seat.hold, 1231).path, 'full/edge1.png');
  const matched = createSeatedLook(view, clips, 0);
  matched.request('down', 965);
  assert.equal(matched.sample(965, 'down', true, true).clip.action, 'edge');
  assert.equal(matched.sample(1234, 'down', true, true).clip.action, 'look');
  const left = createSeatedLook(view, clips, 0);
  left.request('down', 965);
  left.sample(1120, undefined, true, true);
  assert.equal(left.sample(1231, 'down', true, true).clip.action, 'edge');
  const menu = createSeatedLook(view, clips, 0);
  menu.request('down', 965);
  menu.sample(1101, 'down', true, false);
  assert.equal(menu.sample(1231, 'down', true, true).clip.action, 'edge');
});

test('the three looks play four exact micro directions with stationary seat and normal hold between them (S06, S07)', async () => {
  for (const id of looks) {
    const view = await fixture(id);
    for (const direction of directions) micro(view, id, direction);
    const clips = edgeClips(view, id);
    const seated = createSeatedLook(view, clips, 0);
    const seat = geometryAt(view, clips.seat.hold, 0).anchors.seat;
    let time = 0;
    for (const direction of [...directions, ...directions.toReversed()]) {
      assert.equal(seated.request(direction, time), true);
      for (let frame = 0; frame < clipDuration(clips.seat.hold); frame += 11) {
        const shown = seated.sample(time + frame, direction, true, true);
        assert.deepEqual(shown.anchor, seat);
        assert.notEqual(shown.clip.from, 'neutral');
        if (shown.clip.action === 'look') {
          assert.equal(shown.clip.variant, direction);
          break;
        }
        assert.ok(frame + 11 < clipDuration(clips.seat.hold), 'look reached a compatible exposure');
      }
      time += 6000;
      assert.equal(seated.sample(time, direction, true, true).clip.action, 'edge');
    }
    assert.equal(seated.sample(time + 30_000, 'left', true, true).clip.action, 'edge');
  }
});

test('direct transfers switch their supports at distinct real exposure boundaries without a neutral clip (T01, T03)', async () => {
  for (const look of looks) {
    const view = await fixture(look);
    const { handoffs } = transfers(view, look);
    const clips = edgeClips(view, look, handoffs);
    assert.ok(clips.directPair);
    const enter = edgeTransition(view, clips, 'carry_to_edge');
    const lift = edgeTransition(view, clips, 'edge_to_carry');
    assert.equal(enter.sample(85).support, 'grip');
    assert.equal(enter.sample(145).support, 'seat');
    assert.equal(lift.sample(179.99).support, 'seat');
    assert.equal(lift.sample(190).support, 'grip');
    for (const at of [0, 76, 116, 229]) {
      assert.equal(enter.sample(at).clip.action, 'transfer');
      assert.equal(lift.sample(at).clip.action, 'transfer');
      assert.notEqual(enter.sample(at).clip.to, 'neutral');
      assert.notEqual(lift.sample(at).clip.to, 'neutral');
    }
    assert.equal(enter.sample(enter.duration).clip.phase, 'hold');
    assert.equal(lift.sample(lift.duration).clip.action, 'carry');
  }
});

test('partial, discontinuous, and incompatible transfers authorize only the baseline sequences (T02, T04)', async () => {
  const view = await fixture('storm');
  const { handoffs } = transfers(view, 'storm');
  const key = 'yoruichi/storm/full/transfer/carry_to_edge/once';
  for (const invalid of [{}, ...[0, 50, 280].map((handoffMs) => ({ ...handoffs, [key]: { handoffMs } }))]) {
    const clips = edgeClips(view, 'storm', invalid);
    assert.equal(clips.directPair, undefined);
    const plan = edgeTransition(view, clips, 'carry_to_edge');
    assert.deepEqual([plan.sample(0).clip.action, plan.sample(clipDuration(clips.carry.out)).clip.action], ['carry', 'edge']);
    const lift = edgeTransition(view, clips, 'edge_to_carry');
    assert.deepEqual([lift.sample(0).clip.action, lift.sample(clipDuration(clips.seat.out)).clip.action], ['edge', 'carry']);
  }
  const missing = edgeClips({ ...view, clips: view.clips.filter(({ variant }) => variant !== 'edge_to_carry') }, 'storm', handoffs);
  assert.equal(missing.directPair, undefined);
  assert.deepEqual(edgeOrigin([-300, 240], [10, 4], [256, 666], 0.5), [-438, -97]);
});

test('native direct landing admits a continuous handoff using its measured targets, including the actual snap', async () => {
  const view = await fixture('storm');
  const { down, handoffs } = transfers(view, 'storm');
  const layout = { x: 12, y: 7, scale: 0.375 };
  const world = ([x, y]) => [-280 + layout.x + x * layout.scale, 140 + layout.y + y * layout.scale];
  const clips = edgeClips(view, 'storm', handoffs);
  const plan = edgeTransition(view, clips, 'carry_to_edge');
  const before = plan.sample(99.999);
  const after = plan.sample(100);
  const grip = world(before.anchor);
  const seat = world(after.anchor);
  assert.equal(fitsNativeEdgeHandoff(view, plan, layout, grip, seat), true);
  assert.equal(fitsNativeEdgeHandoff(view, plan, layout, grip, [seat[0], seat[1] + 2]), true);
  assert.equal(fitsNativeEdgeHandoff(view, plan, layout, grip, [seat[0], seat[1] + 2.01]), false);
  assert.equal(fitsNativeEdgeHandoff(view, plan, layout, grip, [seat[0], seat[1] - 16]), false);
  assert.equal(fitsNativeEdgeHandoff(view, edgeTransition(view, clips, 'carry_to_edge', false), layout, grip, seat), false);

  // The two visible exposures alone can align while the transfer within the new exposure still jumps.
  const geometry = geometryAt(view, down, 100);
  down.geometry.splice(1, 0, { atMs: 100, ...geometry, anchors: { ...geometry.anchors,
    grip: [geometry.anchors.grip[0] + 30, geometry.anchors.grip[1]] } });
  assert.equal(fitsNativeEdgeHandoff(view, plan, layout, grip, seat), false);
});
