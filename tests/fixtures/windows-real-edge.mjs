import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function verifyRealEdge({ panel, overlay, python, fixtures, root, appProcessId, invoke, until }) {
  const targets = (process.env.COMPANION_TEST_REAL_EDGE_APPS ?? 'notepad,explorer,edge').split(',');
  const looks = (process.env.COMPANION_TEST_REAL_EDGE_LOOKS ?? 'storm,yoruichi,yoruichi_cat').split(',');
  const action = () => overlay.js("document.querySelector('.avatar__portrait')?.dataset.action");
  const gripAt = fraction => overlay.js(`(() => {
    const canvas = document.querySelector('canvas.avatar__portrait');
    if (!canvas) return null;
    const { width, height } = canvas;
    const rect = canvas.getBoundingClientRect();
    const scale = Math.min(rect.width / width, rect.height / height);
    const left = rect.left + (rect.width - width * scale) / 2;
    const top = rect.bottom - height * scale;
    const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
    const radius = Math.max(2, Math.round(4 / scale));
    for (const height of [${fraction}, .50, .58, .42, .34, .68]) {
      for (const width of [.50, .45, .55, .40, .60, .35, .65, .25, .75]) {
        const x = Math.round(canvas.width * width);
        const y = Math.round(canvas.height * height);
        const points = [[0,0],[radius,0],[-radius,0],[0,radius],[0,-radius]];
        if (points.every(([dx, dy]) => pixels[4 * ((y + dy) * canvas.width + x + dx) + 3] >= 185)) {
          return [Math.round(left + x * scale), Math.round(top + y * scale)];
        }
      }
    }
    return null;
  })()`);
  const pointer = steps => run(python, [join(fixtures, 'windows_desktop_life.py'), String(appProcessId), JSON.stringify(steps)], {
    windowsHide: true, timeout: 8000, env: { ...process.env, COMPANION_TEST_EDGE_POINTER: '1' },
  });
  const loadView = async look => JSON.parse(await readFile(join(root, 'web/atelier/packs/storm/looks', look, 'manifest.json'), 'utf8')).views.full;
  for (const look of looks) {
    assert.ok(['storm', 'yoruichi', 'yoruichi_cat'].includes(look));
    await invoke(panel, 'update_profile', { character: 'yoruichi', changes: {
      look, framing: 'full', motion: true, desktop_initiative: false, overlay_drag: true, walk_pinned: false,
    } });
    await panel.send('Page.reload');
    await until(`loaded full avatar ${look}`, async () => {
      const state = await invoke(overlay, 'overlay_snapshot');
      return state?.avatar.look === look && state.avatar.framing === 'full';
    });
    const view = await loadView(look);
    for (const app of targets) {
      assert.ok(['notepad', 'explorer', 'edge'].includes(app));
      const driver = spawn(python, [join(fixtures, 'windows_real_edge.py'), app], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
      });
      driver.stdin.on('error', () => {});
      const done = once(driver, 'exit');
      const lines = createInterface({ input: driver.stdout })[Symbol.asyncIterator]();
      const receive = async () => {
        const line = await lines.next();
        assert.ok(!line.done, `Could not drive a real ${app} window.`);
        return JSON.parse(line.value);
      };
      const send = async name => {
        driver.stdin.write(JSON.stringify({ action: name, pid: appProcessId }) + '\n');
        return receive();
      };
      try {
        assert.equal((await receive()).ready, app);
        for (const [fraction, horizontal, waitMs] of [[.46, .43, 450], [.60, .56, 450], [.33, .51, 60]]) {
          const target = await send('place');
          await until(`${look} neutral portrait`, async () => await action() === 'idle');
          const [x, y] = await until('opaque grip through the native input region', () => gripAt(fraction));
          // Aim at the visible frame with the pointer. The seat anchor is read later to verify placement.
          const [left, top, right] = target.edge;
          const aimX = Math.round((left + (right - left) * horizontal - target.origin[0]) / target.scale);
          const aimY = Math.round((top - target.origin[1]) / target.scale);
          let preview = false;
          const dragging = pointer([['move', x, y], ['down'], ['sleep', 100], ['move', x - 16, y],
            ['sleep', 180], ['move', aimX, aimY], ['sleep', waitMs], ['up'], ['sleep', 250]]);
          const reading = until('seat preview', () => overlay.js("Boolean(document.querySelector('.edge-preview'))"), 900)
            .then(() => { preview = true; }, () => {});
          await Promise.all([dragging, reading]);
          const variant = await until(`${look} seated on real ${app}`, () => overlay.js(`(() => {
            const clip = document.querySelector('.avatar__portrait')?.dataset;
            return clip?.action === 'edge' && clip.phase === 'hold' ? clip.variant : null;
          })()`), 5000).catch(async error => {
            const notice = await overlay.js("document.querySelector('.edge-notice')?.textContent");
            console.error('Edge drop diagnostics', JSON.stringify({ look, app, preview, pointer: [aimX, aimY],
              action: await action(), notice, edgeAttached: (await invoke(panel, 'desktop_diagnostics')).edge_attached,
              ...await send('probe') }));
            throw error;
          });
          const seated = await send('read');
          const seat = view.clips.find(clip => clip.action === 'edge' && clip.variant === variant && clip.phase === 'hold');
          const anchor = seat.geometry[0].anchors.seat ?? view.anchors.seat;
          const support = await overlay.js(`(() => {
            const canvas = document.querySelector('.avatar__portrait');
            const rect = canvas.getBoundingClientRect();
            const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
            return rect.bottom - (canvas.height - ${anchor[1]}) * scale;
          })()`);
          const drift = Math.abs(seated.origin[1] + support * seated.scale - top) / seated.scale;
          assert.ok(drift <= 2, `${look} / ${app}: contact drift ${drift} DIP`);
          if (target.focused) assert.equal(seated.focused, true, 'Dragging changed the foreground app.');
          assert.equal((await invoke(panel, 'desktop_diagnostics')).edge_attached, true);
          console.log('PASS natural pointer drop', { look, app, dpi: 96 * seated.scale, waitMs, drift, focused: seated.focused });
          await send('minimize');
          await until('native seat restored after minimize', async () => !(await invoke(panel, 'desktop_diagnostics')).edge_attached
            && await action() === 'idle', 5000);
        }
      } finally {
        if (driver.exitCode === null) driver.stdin.end('{"action":"close"}\n');
        await done;
      }
    }
  }
}
