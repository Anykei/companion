import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const yTolerance = 1;

function identifiesFrame(path, clip) {
  if (!path) return false;
  const actual = basename(decodeURIComponent(new URL(path).pathname), '.png');
  return clip.source.frames.some(([source]) => {
    const expected = basename(source, '.png');
    return expected !== 'still' && (actual === expected || actual.startsWith(`${expected}-`));
  });
}

function watchCanvas(overlay) {
  return overlay.js(`(() => {
    if (window.__walkDeliveryArt) return true;
    const drawn = new WeakMap();
    const original = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
      const result = original.call(this, source, ...args);
      if (this.canvas.matches('.avatar__portrait') && source instanceof HTMLImageElement) drawn.set(this.canvas, source.src);
      return result;
    };
    window.__walkDeliveryArt = drawn;
    return true;
  })()`);
}

export async function verifyWalkingDelivery({ panel, root, invoke, windowTarget, chooseFraming, button, setMotionPreference,
  until, looks = ['storm', 'yoruichi', 'yoruichi_cat'] }) {
  const profile = async () => (await invoke(panel, 'get_profiles')).find(({ id }) => id === 'yoruichi');
  const action = (name) => invoke(panel, 'walk_overlay_action', { action: name });
  const space = () => invoke(panel, 'get_overlay_space');
  const changeHome = (home) => invoke(panel, 'update_profile', { character: 'yoruichi', changes: { walk_home: home } });
  await setMotionPreference(panel, 'no-preference');
  await chooseFraming(panel, 'full');
  const reports = [];

  for (const look of looks) {
    await invoke(panel, 'set_window_mode', { mode: 'panel' });
    if ((await profile()).look !== look) {
      await button(panel, '.stage-controls button', 'Настроить');
      assert.equal(await panel.js(`(() => {
        const select = [...document.querySelectorAll('select')].find(item =>
          [...item.options].some(option => option.value === 'yoruichi_cat'));
        if (!select) return false;
        select.value = ${JSON.stringify(look)};
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`), true);
      await button(panel, 'button', 'Сохранить');
      await until(`saved ${look} full`, async () => {
        const saved = await profile();
        return saved.look === look && saved.framing === 'full';
      });
    }
    const view = JSON.parse(await readFile(join(root, 'web', 'atelier', 'packs', 'storm', 'looks', look, 'manifest.json'), 'utf8')).views.full;
    const clips = new Map(view.clips.filter(({ action }) => action === 'walk').map((clip) => [`${clip.variant}/${clip.phase}`, clip]));
    assert.equal(clips.size, 6, look);
    const mode = await invoke(panel, 'set_window_mode', { mode: 'desktop' });
    assert.equal(mode.mode, 'desktop', mode.detail);
    const overlay = await windowTarget(`${look} native overlay`, (target) => target.url.endsWith('/overlay.html'));
    await setMotionPreference(overlay, 'no-preference');
    assert.equal(await watchCanvas(overlay), true);
    const snapshot = () => invoke(overlay, 'overlay_snapshot');
    await until(`${look} native overlay ready`, async () => {
      const [scene, current] = await Promise.all([snapshot(), space()]);
      return scene.avatar.look === look && scene.avatar.framing === 'full' && current.interactive;
    });
    assert.ok((await space()).walk_admitted_looks.includes(look), `Windows approval required in the test build for ${look}`);

    const read = async () => {
      const [native, canvas] = await Promise.all([space(), overlay.js(`(() => {
        const canvas = document.querySelector('.avatar__portrait');
        if (!(canvas instanceof HTMLCanvasElement) || canvas.width !== ${view.size[0]} || canvas.height !== ${view.size[1]}) return null;
        const box = canvas.getBoundingClientRect();
        if (!box.width || !box.height) return null;
        const scale = Math.min(box.width / canvas.width, box.height / canvas.height);
        return { action: canvas.dataset.action, phase: canvas.dataset.phase, variant: canvas.dataset.variant,
          asset: window.__walkDeliveryArt.get(canvas),
          base: { x: box.left + box.width / 2 + (${view.anchors.base[0]} - canvas.width / 2) * scale,
            y: box.bottom - (canvas.height - ${view.anchors.base[1]}) * scale } };
      })()`)]);
      if (!canvas) return null;
      return { ...native, ...canvas, x: native.origin.x + canvas.base.x, y: native.origin.y + canvas.base.y };
    };
    await action('corner');
    const start = await until(`${look} initial resting frame`, async () => {
      const measured = await read();
      return measured?.interactive && measured.action === 'idle' ? measured : null;
    });
    const home = { monitor: start.monitor, x: start.x, y: start.y };
    await changeHome(home);
    await until(`${look} saved home published`, async () => {
      const recorded = (await snapshot()).walk.walk_home;
      return recorded && recorded.monitor === home.monitor && Math.hypot(recorded.x - home.x, recorded.y - home.y) < 0.1;
    });

    async function route(command, direction, baseline) {
      const phases = new Map();
      let maxWindowY = 0;
      let maxBaseY = 0;
      let movement = 0;
      const deadline = Date.now() + 15_000;
      await action(command);
      while (Date.now() < deadline) {
        const sample = await read();
        if (sample) {
          assert.equal(sample.monitor, baseline.monitor, `${look}/${direction} changed monitor`);
          maxWindowY = Math.max(maxWindowY, Math.abs(sample.origin.y - baseline.origin.y));
          maxBaseY = Math.max(maxBaseY, Math.abs(sample.y - baseline.y));
          if (sample.action === 'walk') {
            assert.equal(sample.variant, direction, `${look}/${command}`);
            const clip = clips.get(`${direction}/${sample.phase}`);
            assert.ok(clip, `${look}/${direction}/${sample.phase}`);
            if (identifiesFrame(sample.asset, clip)) phases.set(sample.phase, basename(new URL(sample.asset).pathname));
            movement = Math.max(movement, (sample.x - baseline.x) * (direction === 'right' ? 1 : -1));
          }
          if (movement > 15 && sample.action === 'idle') {
            assert.deepEqual([...phases.keys()].sort(), ['hold', 'in', 'out'], `${look}/${direction} visible phases`);
            assert.ok(maxWindowY <= yTolerance && maxBaseY <= yTolerance, JSON.stringify({ look, direction, maxWindowY, maxBaseY }));
            return { sample, evidence: { direction, command, movement, maxWindowY, maxBaseY, images: Object.fromEntries(phases) } };
          }
        }
        await sleep(18);
      }
      assert.fail(`${look}/${direction} did not complete ${command}: ${JSON.stringify({ movement, phases: [...phases] })}`);
    }

    const left = await route('walk', 'left', start);
    const right = await route('home', 'right', left.sample);
    assert.ok(Math.abs(right.sample.x - home.x) < Math.abs(left.sample.x - home.x), `${look} return reduced the home distance`);
    await action('walk');
    await until(`${look} movement before stop`, async () => {
      const sample = await read();
      return sample?.action === 'walk' && Math.abs(sample.x - right.sample.x) > 15;
    });
    await action('stop');
    const stopped = await until(`${look} stop reached rest`, async () => {
      const sample = await read();
      return sample?.action === 'idle' ? sample : null;
    });
    await sleep(350);
    const rest = await read();
    assert.deepEqual(rest.origin, stopped.origin, `${look} stale frame after stop`);
    assert.deepEqual((await profile()).walk_home, home, `${look} changed Home while walking`);
    reports.push({ look, left: left.evidence, right: right.evidence, stopped: stopped.origin, home, dpi: start.scale * 96 });
    overlay.close();
  }
  await invoke(panel, 'set_window_mode', { mode: 'panel' });
  console.log('PASS Windows delivered walking clips, horizontal path, HOME and STOP', JSON.stringify(reports));
  return reports;
}
