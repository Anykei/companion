import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { clipDuration, completeSeries, frameAt, geometryAt, selectClip, validateManifest, zoneAt }
  from '../../web/atelier/packages.js';

const root = new URL('../../web/atelier/packs/', import.meta.url);
const inventory = JSON.parse(readFileSync(new URL('catalogs.json', root), 'utf8'));
const owner = { characterId: 'yoruichi', lookId: 'storm' };
const prefix = 'storm/looks/storm/';
const data = () => JSON.parse(readFileSync(new URL(prefix + 'manifest.json', root), 'utf8'));
const size = (path) => inventory.assets[prefix + path];

test('Storm v1 resolves all three sizes and full compatible think routes', () => {
  const issues = [];
  const pack = validateManifest(data(), owner, size, (error) => issues.push(error));
  assert.deepEqual(issues, []);
  assert.deepEqual(Object.values(pack.views).map((view) => view.size), [[448, 448], [576, 512], [512, 960]]);
  assert.equal(Object.values(pack.views).reduce((sum, view) => sum + view.clips.length, 0), 151);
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

  for (const [lookId, height, clipCounts] of [
    ['yoruichi', 960, [42, 50, 64]],
    ['yoruichi_cat', 736, [44, 45, 68]],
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
    assert.deepEqual(Object.values(pack.views).map(({ clips }) => clips.length), clipCounts);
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
  torso.clips.push(structuredClone(expected.out));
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
