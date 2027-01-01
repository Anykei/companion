import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { clipDuration, completeSeries, findExactClip, frameAt, geometryAt, motionSeries, selectClip, validateManifest, zoneAt }
  from '../../web/atelier/packages.js';
import { createAtelierTimeline } from '../src/atelier-playback.ts';

const root = new URL('../../web/atelier/packs/', import.meta.url);
const inventory = JSON.parse(readFileSync(new URL('catalogs.json', root), 'utf8'));
const owner = { characterId: 'yoruichi', lookId: 'storm' };
const prefix = 'storm/looks/storm/';
const data = () => JSON.parse(readFileSync(new URL(prefix + 'manifest.json', root), 'utf8'));
const size = (path) => inventory.assets[prefix + path];
const contract = JSON.parse(readFileSync(new URL('../../scripts/atelier_contract/contract/units.json', import.meta.url), 'utf8'));
let deliveries = {};
try {
  deliveries = JSON.parse(readFileSync(new URL('storm/deliveries.json', root), 'utf8')).units;
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const registry = JSON.parse(readFileSync(new URL(
  '../../scripts/atelier_contract/life041/contract/registry.json', import.meta.url), 'utf8'));
const life041 = inventory.life041 ? JSON.parse(readFileSync(new URL(inventory.life041, root), 'utf8')) : null;

function exactKeys(pack) {
  for (const [framing, view] of Object.entries(pack.views)) {
    const viewKey = `${pack.lookId}/${framing}`;
    const expected = new Set(contract.baseKeys[viewKey]);
    for (const [unit, receipt] of Object.entries(deliveries)) {
      assert.deepEqual([...receipt.keys].sort(), contract.units[unit].map(({ key }) => key).sort());
      for (const key of receipt.keys) {
        if (key.startsWith(`${viewKey}/`)) expected.add(key.slice(viewKey.length + 1));
      }
    }
    if (life041) {
      assert.equal(life041.version, 1);
      assert.equal(life041.contract, registry.contract);
      for (const [batch, clips] of Object.entries(life041.batches)) {
        assert.deepEqual(Object.keys(clips).sort(), registry.rows.filter(row => row.batch === batch)
          .map(({ key }) => key).sort());
        for (const key of Object.keys(clips)) {
          if (key.startsWith(`${viewKey}/`)) expected.add(key.slice(viewKey.length + 1));
        }
      }
    }
    const actual = view.clips.map(({ action, variant, phase }) => `${action}/${variant}/${phase}`).sort();
    assert.deepEqual(actual, [...expected].sort(), viewKey);
  }
}

test('Storm v1 resolves all three sizes and full compatible think routes', () => {
  const issues = [];
  const pack = validateManifest(data(), owner, size, (error) => issues.push(error));
  assert.deepEqual(issues, []);
  assert.deepEqual(Object.values(pack.views).map((view) => view.size), [[448, 448], [576, 512], [512, 960]]);
  exactKeys(pack);
  assert.equal(pack.effects.length, 5);
  for (const view of Object.values(pack.views)) {
    for (const action of ['think.compare', 'think.reflect']) {
      const { in: enter, hold, ready, out } = completeSeries(view, action);
      assert.equal(enter.from, 'neutral');
      assert.equal(enter.to, hold.from);
      assert.equal(hold.to, ready.from);
      assert.equal(out.to, 'neutral');
      assert.equal(frameAt(hold, 0).path, frameAt(hold, clipDuration(hold)).path);
    }
  }
});

test('Summer and Cat expose all animated views, speech anchors and effects in the Yoruichi catalog', () => {
  const catalog = JSON.parse(readFileSync(new URL('storm/catalog.json', root), 'utf8'));
  assert.equal(catalog.defaultLookId, 'storm');
  assert.deepEqual(catalog.looks.map(({ characterId, lookId }) => [characterId, lookId]),
    ['storm', 'yoruichi', 'yoruichi_cat'].map((lookId) => ['yoruichi', lookId]));

  for (const [lookId, height] of [
    ['yoruichi', 960],
    ['yoruichi_cat', 736],
  ]) {
    const entry = catalog.looks.find((look) => look.lookId === lookId);
    assert.equal(entry.placeholder, false);
    const manifest = new URL('storm/' + entry.manifest, root);
    const path = 'storm/' + entry.manifest.slice(0, -'manifest.json'.length);
    const issues = [];
    const pack = validateManifest(JSON.parse(readFileSync(manifest, 'utf8')), entry,
      (asset) => inventory.assets[path + asset], (issue) => issues.push(issue));
    assert.deepEqual(issues, []);
    assert.deepEqual(Object.values(pack.views).map(({ size }) => size), [[448, 448], [576, 512], [512, height]]);
    exactKeys(pack);
    assert.equal(pack.effects.length, 5);
    for (const view of Object.values(pack.views)) {
      const idle = selectClip(view, 'idle', 'hold');
      assert.equal(idle.source.type, 'frames');
      assert.ok(new Set(idle.source.frames.map(([file]) => file)).size > 1);
      assert.ok(selectClip(view, 'talk', 'hold'));
      assert.ok(completeSeries(view, 'think.compare'));
      assert.ok(completeSeries(view, 'think.reflect'));
      assert.ok(view.anchors.speech);
      assert.ok(view.zones.length > 0);
    }
  }
});

test('invalid path, duplicates and incompatible series are isolated to the affected view', () => {
  const raw = data();
  const torso = raw.views.torso;
  const expected = completeSeries(torso, 'think.compare');
  torso.clips.push({ ...structuredClone(expected.out), from: 'unrelated' });
  const idle = selectClip(torso, 'idle', 'hold');
  idle.source.frames[0][0] = '../../unsafe.png';
  const issues = [];
  const pack = validateManifest(raw, owner, size, (error) => issues.push(error));
  assert.ok(completeSeries(pack.views.head, 'think.compare'));
  const broken = completeSeries(pack.views.torso, 'think.compare', expected.variant);
  assert.equal(broken, null);
  assert.ok(completeSeries(pack.views.torso, 'think.reflect'));
  assert.equal(selectClip(pack.views.torso, 'idle', 'hold', idle.variant), null);
  assert.equal(issues.length, 2);
  assert.throws(() => validateManifest(raw, { ...owner, characterId: 'blair' }, size), /не совпадает/);
});

test('a gesture and motion series resolve only their requested key and pose', () => {
  const view = validateManifest(data(), owner, size).views.full;
  const right = findExactClip(view, 'look', 'right', 'once', { from: 'neutral', to: 'neutral', direction: 'right' });
  assert.equal(right?.variant, 'right');
  assert.equal(findExactClip(view, 'look', 'right', 'once', { from: 'edge_swing' }), null);
  assert.equal(findExactClip(view, 'look', 'right', 'once', { direction: 'left' }), null);
  assert.equal(findExactClip(view, 'look', 'right', 'micro', { from: 'neutral' }), null);
  assert.equal(findExactClip(view, 'walk', 'right', 'hold', { from: 'walk_right' })?.direction, 'right');
  for (const action of ['carry', 'edge']) {
    const variant = view.clips.find((clip) => clip.action === action && clip.phase === 'in').variant;
    const series = motionSeries(view, action, variant);
    assert.equal(series.in.to, series.hold.from);
    assert.equal(series.hold.to, series.out.from);
    assert.equal(series.out.to, 'neutral');
    assert.equal(motionSeries(view, action, 'missing'), null);
    assert.equal(completeSeries(view, action, variant), null);
    const mixed = { ...view, clips: view.clips.map((clip) => clip === series.out ? { ...clip, variant: 'other' } : clip) };
    assert.equal(motionSeries(mixed, action, variant), null);
  }
});

test('R06 exact wave plays 1260 ms and a missing requested variant stays at rest', () => {
  for (const lookId of ['storm', 'yoruichi']) {
    const raw = JSON.parse(readFileSync(new URL(`storm/looks/${lookId}/manifest.json`, root), 'utf8'));
    const view = raw.views.full;
    const timeline = createAtelierTimeline(view);
    const starts = 700;
    const wave = { epoch: 5, serial: 1, stampMs: starts, action: 'wave', phase: 'once', variant: 'a' };
    assert.equal(timeline.draw(wave, starts).clip?.variant, 'a', lookId);
    assert.deepEqual(timeline.diagnostic(), {
      key: 'wave/a/once', revision: '5/1', found: true, joined: true, playable: true, reason: 'ready',
    });
    assert.equal(timeline.draw(wave, starts + 1201).clip?.action, 'wave', lookId);
    assert.equal(timeline.draw(wave, starts + 1260).clip?.action, 'idle', lookId);
    const missing = { ...wave, serial: 2, variant: 'unavailable', stampMs: starts + 1400 };
    assert.equal(timeline.draw(missing, starts + 1400).clip?.action, 'idle', lookId);
    assert.equal(timeline.diagnostic().reason, 'missing');
  }
});

test('an exact neutral gesture requested from an incompatible pose preserves the held animation', () => {
  const view = data().views.full;
  const timeline = createAtelierTimeline(view);
  const compare = completeSeries(view, 'think.compare');
  const think = { epoch: 4, serial: 1, stampMs: 0, action: 'think.compare', phase: 'sequence', variant: compare.variant };
  assert.equal(timeline.draw(think, 2000).clip, compare.hold);
  const look = { ...think, serial: 2, stampMs: 2000, action: 'look', phase: 'once', variant: 'right' };
  assert.equal(timeline.draw(look, 2000).clip, compare.hold);
  assert.equal(timeline.draw(look, 2200).clip, compare.hold);
  assert.deepEqual(timeline.diagnostic(), {
    key: 'look/right/once', revision: '4/2', found: true, joined: false, playable: false, reason: 'incompatible',
  });
});

test('atlas bounds, dynamic geometry and transparent-zone selection have defined input coordinates', () => {
  const hand = { id: 'hand_l', polygon: [[1, 1], [4, 1], [4, 4], [1, 4]] };
  const body = { id: 'body', polygon: [[0, 0], [8, 0], [8, 8], [0, 8]] };
  const clip = {
    action: 'react', variant: 'a', phase: 'once', from: 'neutral', to: 'neutral',
    geometry: [{ atMs: 0, zones: [hand, body] }, { atMs: 50, anchors: { grip: [3, 3] } }],
    source: { type: 'atlas', file: 'atlas.png', frames: [[1, 1, 7, 7, 1, 2, 60]] },
  };
  const raw = { schemaVersion: 1, ...owner, views: { head: {
    size: [10, 10], still: 'still.png', anchors: { base: [1, 1], grip: [2, 2], fx: [0, 0] },
    zones: [body], clips: [clip],
  } } };
  const view = validateManifest(raw, owner, () => [10, 10]).views.head;
  assert.deepEqual(frameAt(view.clips[0], 10), { path: 'atlas.png', rect: [1, 1, 7, 7], offset: [1, 2] });
  assert.equal(zoneAt(geometryAt(view, clip, 10).zones, 2, 2), 'hand_l');
  assert.equal(zoneAt(geometryAt(view, clip, 55).zones, 2, 2), 'body');
  assert.deepEqual(geometryAt(view, clip, 55).anchors.grip, [3, 3]);
  clip.source.frames[0][0] = 4;
  assert.equal(validateManifest(raw, owner, () => [10, 10]).views.head.clips.length, 0);
});
