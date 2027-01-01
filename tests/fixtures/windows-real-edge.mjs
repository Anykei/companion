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
  const scale = Number(process.env.COMPANION_TEST_REAL_EDGE_SCALE ?? 1.25);
  const focusRegression = process.env.COMPANION_TEST_REAL_EDGE_FOCUS === '1';
  assert.ok(scale >= 0.5 && scale <= 2);
  await invoke(panel, 'update_settings', { changes: { overlay_scale: scale } });
  const feedback = [];
  overlay.subscribe(({ method, params }) => {
    if (method !== 'Runtime.consoleAPICalled' || !['warning', 'error'].includes(params.type)) return;
    const messages = params.args.map(item => item.value).filter(item => typeof item === 'string');
    feedback.push(messages.join(' '));
    if (feedback.length > 6) feedback.shift();
  });
  await overlay.send('Runtime.enable');
  await overlay.js(`(() => {
    const path = window.__realEdgeTrace = [];
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) {
      window.addEventListener(type, event => {
        if (type !== 'pointermove' || event.buttons) {
          if (path.length >= 24) path.shift();
          path.push([type, event.clientX, event.clientY, event.buttons, event.pointerId]);
        }
      }, true);
    }
  })()`);
  const action = () => overlay.js("document.querySelector('.avatar__portrait')?.dataset.action");
  const gripAt = (fraction, ceiling = Infinity) => overlay.js(`(() => {
    const canvas = document.querySelector('canvas.avatar__portrait');
    if (!canvas) return null;
    const { width, height } = canvas;
    const rect = canvas.getBoundingClientRect();
    const scale = Math.min(rect.width / width, rect.height / height);
    const left = rect.left + (rect.width - width * scale) / 2;
    const top = rect.bottom - height * scale;
    const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
    const radius = Math.max(2, Math.round(4 / scale));
    for (const height of [${fraction}, .30, .25, .20, .50, .58, .42, .34, .68]) {
      for (const width of [.50, .45, .55, .40, .60, .35, .65, .25, .75]) {
        const x = Math.round(canvas.width * width);
        const y = Math.round(canvas.height * height);
        if (top + y * scale >= ${ceiling}) continue;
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
  for (const app of targets) {
    assert.ok(['notepad', 'explorer', 'edge'].includes(app));
    const driver = spawn(python, [join(fixtures, 'windows_real_edge.py'), app, ...(focusRegression ? ['CompanionLab.EdgeMarker'] : [])], {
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
      driver.stdin.write(JSON.stringify({ action: name, pid: appProcessId, scale }) + '\n');
      return receive();
    };
    async function visibleMarker() {
      let latest;
      try {
        return await until('painted native click-through seat marker', async () => {
          latest = await send('read');
          const { markers, pointer_held: held } = latest;
          if (!held || markers.length !== 1) return false;
          const [marker] = markers;
          return !marker.cloaked && marker.no_activate && marker.click_through && !marker.hit_marker
            && !marker.foreground && [215, 188, 255].every((value, i) => Math.abs(marker.pixel[i] - value) <= 12) && marker;
        }, 1550);
      } catch (error) {
        console.error('Marker diagnostics', JSON.stringify({
          latest, feedback, action: await action(),
          preview: await overlay.js("Boolean(document.querySelector('.overlay[data-edge-preview=true]'))"),
          pointerEvents: await overlay.js('window.__realEdgeTrace'), native: await send('probe'),
        }));
        throw error;
      }
    }
    const hiddenMarker = (duringDrag = false) => until('native seat marker hidden', async () => {
      const { markers, pointer_held: held } = await send('read');
      return markers.length === 0 && (!duringDrag || held);
    }, 1000);
    const dragSteps = (x, y, aimX, aimY, waitMs) => {
      const points = Array.from({ length: 10 }, (_, i) => i + 1).flatMap(step => [
        ['move', Math.round(x - 16 + (aimX - x + 16) * step / 10), Math.round(y + (aimY - y) * step / 10)],
        ['sleep', 30],
      ]);
      return [['move', x, y], ['down'], ['sleep', 100], ['move', x - 16, y], ['sleep', 180],
        ...points, ['sleep', waitMs], ['up'], ['sleep', 250]];
    };
    try {
      assert.equal((await receive()).ready, app);
      for (const look of looks) {
        assert.ok(['storm', 'yoruichi', 'yoruichi_cat'].includes(look));
        const room = await invoke(panel, 'get_overlay_space');
        const walkHome = focusRegression ? {
          monitor: room.monitor,
          x: Math.round(room.work.x + room.work.width * .22),
          y: Math.round(room.work.y + room.work.height - 70),
        } : undefined;
        await invoke(panel, 'update_profile', { character: 'yoruichi', changes: {
          look, framing: 'full', motion: true, desktop_initiative: false, overlay_drag: true, walk_pinned: false,
          ...(walkHome && { walk_home: walkHome }),
        } });
        await panel.send('Page.reload');
        await until(`loaded full avatar ${look}`, async () => {
          const state = await invoke(overlay, 'overlay_snapshot');
          return state?.avatar.look === look && state.avatar.framing === 'full' && state.scale === scale;
        });
        await until('native scaled viewport matches the selected scale', async () => {
          const room = await invoke(panel, 'get_overlay_space');
          const factor = Math.min(scale, room.work.width / 300, room.work.height / 360);
          const [width, height] = await overlay.js('[innerWidth, innerHeight]');
          return room.interactive && (!walkHome || Math.abs(room.origin.x + room.size.width / 2 - walkHome.x) <= 20)
            && Math.abs(width - 300 * factor) <= 1
            && Math.abs(height - 360 * factor) <= 1 && Math.abs(room.size.height - height) <= 1;
        });
        const view = await loadView(look);
        const home = async () => (await invoke(panel, 'get_profiles')).find(item => item.id === 'yoruichi').walk_home;
        const trials = focusRegression ? [[.46, scale >= 2 ? .56 : .43, 2150]]
          : scale >= 2 ? [[.46, .56, 450], [.60, .60, 450], [.33, .58, 60]]
            : [[.46, .43, 450], [.60, .56, 450], [.33, .51, 60]];
        for (const [fraction, horizontal, waitMs] of trials) {
          const previousHome = await home();
          await send('place');
          const target = focusRegression
            ? await until('isolated target became foreground', async () => {
              const next = await send('focus_target');
              return next.focused && next;
            })
            : await send('read');
          await until(`${look} neutral portrait`, async () => await action() === 'idle');
          // Aim at the visible frame with the pointer. The seat anchor is read later to verify placement.
          const [left, top, right] = target.edge;
          const aimX = Math.round((left + (right - left) * horizontal - target.origin[0]) / target.scale);
          const aimY = Math.round((top - target.origin[1]) / target.scale);
          const [x, y] = await until('opaque grip through the native input region',
            () => gripAt(fraction, focusRegression ? aimY - 6 : Infinity));
          await overlay.js('window.__realEdgeTrace.length = 0');
          let preview = false;
          const painted = new Set();
          if (focusRegression) assert.equal(target.markers.length, 0);
          const dragging = pointer(focusRegression ? dragSteps(x, y, aimX, aimY, waitMs)
            : [['move', x, y], ['down'], ['sleep', 100], ['move', x - 16, y],
              ['sleep', 180], ['move', aimX, aimY], ['sleep', waitMs], ['up'], ['sleep', 250]]);
          const reading = focusRegression ? visibleMarker().then(marker => {
            preview = marker;
          }) : until('seat preview', async () => {
            const [selected, action] = await overlay.js(`[Boolean(document.querySelector('.edge-preview, .overlay[data-edge-preview=true]')),
              document.querySelector('.avatar__portrait')?.dataset.action]`);
            painted.add(action);
            return selected;
          }, 900)
            .then(() => { preview = true; }, () => {});
          const results = await Promise.allSettled([dragging, reading]);
          for (const result of results) if (result.status === 'rejected') throw result.reason;
          if (focusRegression) await hiddenMarker();
          const variant = await until(`${look} seated on real ${app}`, () => overlay.js(`(() => {
            const clip = document.querySelector('.avatar__portrait')?.dataset;
            return clip?.action === 'edge' && clip.phase === 'hold' ? clip.variant : null;
          })()`), 5000).catch(async error => {
            const notice = await overlay.js("document.querySelector('.edge-notice')?.textContent");
            console.error('Edge drop diagnostics', JSON.stringify({ look, app, preview, pointer: [aimX, aimY],
              attemptedGrip: [x, y], painted: [...painted], feedback, action: await action(), notice,
              pointerEvents: await overlay.js('window.__realEdgeTrace'),
              edgeAttached: (await invoke(panel, 'desktop_diagnostics')).edge_attached,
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
          assert.deepEqual(await home(), previousHome, 'A temporary seat changed the saved home.');
          console.log('PASS natural pointer drop', { look, app, dpi: 96 * seated.scale, scale, waitMs, drift, focused: seated.focused });
          if (focusRegression) {
            await until('isolated second window became foreground', async () => (await send('focus_other')).other_focused);
            for (let sample = 0; sample < 5; sample++) {
              const next = await send('read');
              assert.equal(next.other_focused, true, 'The fixture lost foreground during the test.');
              assert.equal(next.focused, false);
              const [otherLeft, otherTop, otherRight, otherBottom] = next.other_bounds;
              assert.ok(otherBottom <= next.edge[1] || otherTop >= next.edge[3]
                || otherLeft >= next.edge[2] || otherRight <= next.edge[0], 'The focus window covers the target.');
              assert.equal((await invoke(panel, 'desktop_diagnostics')).edge_attached, true);
              const clip = await overlay.js("(() => { const { action, phase, variant } = document.querySelector('.avatar__portrait').dataset; return { action, phase, variant }; })()");
              assert.deepEqual(clip, { action: 'edge', phase: 'hold', variant });
              assert.ok(Math.hypot(next.origin[0] - seated.origin[0], next.origin[1] - seated.origin[1])
                / seated.scale <= 2, 'The seated overlay jumped after focus changed.');
            }
            await until('the edge target regained foreground', async () => (await send('focus_target')).focused);
            assert.equal((await invoke(panel, 'desktop_diagnostics')).edge_attached, true);
            console.log('PASS marker during drag and stable seat across native focus change', { look, app, marker: preview });
          }
          if (fraction === .46) {
            const moved = await send('move');
            assert.notEqual(moved.edge[1], top);
            await until('seated pose follows the standard window', async () => {
              const next = await send('read');
              return (await action()) === 'edge'
                && Math.abs(next.origin[1] + support * next.scale - next.edge[1]) / next.scale <= 2;
            }, 2000);
          }
          await send('minimize');
          await until('native seat restored after minimize', async () => !(await invoke(panel, 'desktop_diagnostics')).edge_attached
            && await action() === 'idle', 5000);
          assert.deepEqual(await home(), previousHome, 'Losing the temporary seat changed the saved home.');
          if (focusRegression) {
            const target = await send('place');
            const [left, top, right] = target.edge;
            const cancelX = Math.round((left + (right - left) * horizontal - target.origin[0]) / target.scale);
            const cancelY = Math.round((top - target.origin[1]) / target.scale);
            const [x, y] = await until('opaque grip before cancellation', () => gripAt(fraction, cancelY - 6));
            await overlay.js('window.__realEdgeTrace.length = 0');
            const dragging = pointer(dragSteps(x, y, cancelX, cancelY, 3000));
            const cancelling = (async () => {
              await visibleMarker();
              await overlay.js("(() => { const press = window.__realEdgeTrace.find(event => event[0] === 'pointerdown'); if (!press) throw new Error('No captured native pointer to cancel.'); document.querySelector('.overlay').dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: press[4], pointerType: 'mouse', isPrimary: true })); })()");
              await hiddenMarker(true);
            })();
            const results = await Promise.allSettled([dragging, cancelling]);
            for (const result of results) if (result.status === 'rejected') throw result.reason;
            await hiddenMarker();
            assert.equal((await invoke(panel, 'desktop_diagnostics')).edge_attached, false);
            assert.deepEqual(await home(), previousHome);
            console.log('PASS captured drag cancellation hides the native marker', { look, app });
          }
        }
      }
    } finally {
      if (driver.exitCode === null) driver.stdin.end('{"action":"close"}\n');
      await done;
    }
  }
}
