import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function verifyDesktopEdge({ panel, python, fixtures, root, appProcessId, invoke, windowTarget,
  chooseFraming, button, checkAtelierFrame, setMotionPreference, until }) {
  const ordinary = Boolean(process.env.COMPANION_TEST_EDGE_TARGET);
  const marked = Boolean(process.env.COMPANION_EDGE_FIXTURE);
  assert.notEqual(ordinary, marked, 'Launch the smoke test through windows_edge_target.py with exactly one target mode.');
  const targetMode = ordinary ? 'ordinary' : 'marked';
  async function measure(action = 'read') {
    const { stdout } = await run(python, [join(fixtures, 'windows_edge_measure.py'), String(appProcessId), action], { windowsHide: true });
    const snapshot = JSON.parse(stdout);
    assert.equal(snapshot.targetMode, targetMode);
    return snapshot;
  }
  async function pointer(steps) {
    const { stdout } = await run(python, [join(fixtures, 'windows_desktop_life.py'), String(appProcessId), JSON.stringify(steps)],
      { windowsHide: true, timeout: 9000, env: { ...process.env, COMPANION_TEST_EDGE_POINTER: '1' } });
    return JSON.parse(stdout);
  }

  const profile = async () => (await invoke(panel, 'get_profiles')).find(({ id }) => id === 'yoruichi');
  await chooseFraming(panel, 'full');
  await setMotionPreference(panel, 'no-preference');
  const testAttention = process.env.COMPANION_TEST_EDGE_ATTENTION === '1';
  if (testAttention) {
    await until('cursor attention setting', () => panel.js(`(() => {
      const label = [...document.querySelectorAll('label')].find(item => item.textContent.trim() === 'Замечать курсор');
      const checkbox = label?.querySelector('input');
      if (!checkbox || checkbox.disabled) return false;
      if (!checkbox.checked) checkbox.click();
      return true;
    })()`));
    await until('saved cursor attention setting', async () => (await profile()).overlay_attention);
  }
  await until('overlay initialized for the isolated edge fixture', async () => (await invoke(panel, 'desktop_diagnostics')).overlay.readiness);
  await button(panel, '.topbar button', 'Рабочий стол');
  const overlay = await windowTarget('the native edge overlay', (target) => target.url.endsWith('/overlay.html'));
  await setMotionPreference(overlay, 'no-preference');
  await checkAtelierFrame(overlay, 'the full Storm frame for the native edge', [512, 960]);
  assert.equal(await invoke(overlay, 'edge_fixture_available'), true);
  if (ordinary) {
    await until('native settings panel closed before editor focus', async () => !(await measure()).panelVisible);
  }
  const view = JSON.parse(await readFile(join(root, 'web/atelier/packs/storm/looks/storm/manifest.json'), 'utf8')).views.full;
  const carry = view.clips.find(({ action, phase, variant }) => action === 'carry' && phase === 'hold' && variant === 'a');
  const seat = view.clips.find(({ action, phase, variant }) => action === 'edge' && phase === 'hold' && variant === 'swing');
  const canvas = "document.querySelector('canvas.avatar__portrait')";
  const frame = () => overlay.js(`${canvas}?.dataset.action + '/' + ${canvas}?.dataset.phase`);
  const local = async () => overlay.js(`(() => {
    const image = ${canvas};
    const box = image.getBoundingClientRect();
    const scale = Math.min(box.width / image.width, box.height / image.height);
    const x = box.left + (box.width - image.width * scale) / 2;
    const y = box.bottom - image.height * scale;
    return { x, y, scale };
  })()`);
  const clothes = (seated = false) => overlay.js(`(() => {
    const image = ${canvas};
    const canvas = image.getBoundingClientRect();
    const scale = Math.min(canvas.width / image.width, canvas.height / image.height);
    const left = canvas.left + (canvas.width - image.width * scale) / 2;
    const top = canvas.bottom - image.height * scale;
    const zone = ${JSON.stringify((seated ? seat.geometry[0].zones : view.zones).find(({ id }) => id === 'clothes').polygon)};
    const alpha = image.getContext('2d').getImageData(0,0,image.width,image.height).data;
    for (let y=25;y<image.height-25;y+=3) for (let x=25;x<image.width-25;x+=3) {
      if (![[0,0],[6,0],[-6,0],[0,6],[0,-6]].every(([dx,dy]) => alpha[((y+dy) * image.width + x+dx) * 4 + 3] >= 185)) continue;
      let inside = false;
      for (let i=0,j=zone.length-1;i<zone.length;j=i++) {
        const [a,b]=zone[i], [c,d]=zone[j];
        if ((b>y)!==(d>y) && x<(c-a)*(y-b)/(d-b)+a) inside=!inside;
      }
      if (inside) return [Math.round(left+x*scale), Math.round(top+y*scale)];
    }
    return null;
  })()`);

  const previous = (await profile()).walk_home;
  let pinned;
  let pinnedOrigin;
  if (ordinary) {
    await until('registered Desktop position is ready to pin', async () => (await invoke(panel, 'desktop_diagnostics')).overlay.can_pin);
    if (!(await profile()).walk_pinned) {
      await invoke(panel, 'walk_overlay_action', { action: 'pin' });
    }
    pinned = await until('Desktop pin was saved', async () => {
      const current = await profile();
      return current.walk_pinned && current.pinned_anchor;
    });
    pinnedOrigin = (await measure()).overlay;
  }
  const checkPin = async () => {
    if (!ordinary) return;
    const current = await profile();
    assert.equal(current.walk_pinned, true);
    assert.deepEqual(current.pinned_anchor, pinned);
  };
  const initial = await until('focus belongs to the isolated test fixture', async () => {
    const snapshot = await measure('focus');
    return snapshot.focusOnFixture && snapshot;
  }, 8_000);
  const editorBefore = await measure('editor-before');
  assert.deepEqual(editorBefore.captionButtons, ['close', 'maximize', 'minimize']);
  assert.equal(editorBefore.markersPresent, 'a');
  console.log('PASS native editor accepted the first physical key and all three caption buttons were reachable');
  async function dock(name) {
    await until('painted idle prior to the edge drag', async () => await frame() === 'idle/hold');
    const [x, y] = await until('painted garment grip', clothes);
    const native = await measure();
    const viewport = await local();
    const [baseX, baseY] = view.anchors.grip;
    const [carryX, carryY] = carry.geometry[0].anchors.grip;
    const [targetX, targetY] = carry.geometry[0].anchors.seat;
    const offsetX = viewport.x + viewport.scale * (targetX + baseX - carryX);
    const offsetY = viewport.y + viewport.scale * (targetY + baseY - carryY);
    const goalX = Math.round(x + ((native.edge[0] + native.edge[2]) / 2 - native.overlay[0]) / native.scale - offsetX);
    const goalY = Math.round(y + (native.edge[1] - native.overlay[1]) / native.scale - offsetY);
    console.log(`Checking ${name}`, { goal: [goalX, goalY], fixture: native.edge, overlay: native.overlay });
    await pointer([['move', x, y], ['down'], ['sleep', 75], ['move', x - 16, y], ['sleep', 240], ['move', goalX, goalY],
      ['sleep', 820], ['move', goalX, goalY], ['sleep', 35], ['up'], ['sleep', 220]]);
    await until('edge hold rendered after the real drop', async () => {
      if (await frame() === 'edge/hold') return true;
      throw new Error(JSON.stringify({ frame: await frame(), native: await measure(), home: (await profile()).walk_home }));
    });
  }
  let maxContactDrift = 0;
  const assertContact = async () => {
    const native = await measure();
    const geometry = await local();
    const [seatX, seatY] = seat.geometry[0].anchors.seat;
    const screenX = native.overlay[0] + native.scale * (geometry.x + geometry.scale * seatX);
    const screenY = native.overlay[1] + native.scale * (geometry.y + geometry.scale * seatY);
    assert.ok(screenX > native.edge[0] + 112 * native.scale && screenX < native.edge[2] - 112 * native.scale);
    const drift = Math.abs(screenY - native.edge[1]) / native.scale;
    assert.ok(drift <= 2, JSON.stringify({ screenY, native }));
    maxContactDrift = Math.max(maxContactDrift, drift);
    assert.equal(native.focusOnOverlay, false);
    assert.equal(native.focusOnFixture, true);
    return screenY;
  };

  await dock('initial edge drop');
  await assertContact();
  await checkPin();
  await sleep(2200);
  assert.equal(await frame(), 'edge/hold');
  const editorAfter = await measure('editor-after');
  assert.deepEqual(editorAfter.captionButtons, editorBefore.captionButtons);
  assert.equal(editorAfter.markersPresent, 'ab');
  assert.equal(editorAfter.throughOverlayBounds, true, 'An uncovered point inside the overlay bounds must reach the editor.');
  assert.equal(editorAfter.focusOnFixture, true);
  assert.equal(await frame(), 'edge/hold');
  console.log('PASS transparent overlay point reached the editor, keyboard focus stayed there, and caption buttons remained reachable');
  if (testAttention) {
    assert.ok(view.clips.some(({ action, phase, variant }) => action === 'look' && phase === 'micro' && variant === 'left'));
    await until('seated attention lease', async () => (await invoke(panel, 'desktop_diagnostics')).cursor_attention.active);
    const geometry = await local();
    const [faceX, faceY] = seat.geometry[0].anchors.face;
    const x = Math.round(geometry.x + geometry.scale * faceX);
    const y = Math.round(geometry.y + geometry.scale * faceY);
    await Promise.all([
      pointer([['move', x - 330, y], ['sleep', 4200], ['move', x - 115, y], ['sleep', 1800]]),
      until('native seated left glance from the delivered pack', async () => await frame() === 'look/micro'
        && await overlay.js(`${canvas}?.dataset.variant`) === 'left'),
    ]);
    await until('seated glance returned to the holding pose', async () => await frame() === 'edge/hold');
    await assertContact();
    console.log('PASS native seated look/left/micro returned to the same contact');
  }
  const oldY = await assertContact();
  await measure('move');
  await until('stable seat followed the small move', async () => (await assertContact()) !== oldY);
  console.log('PASS slow reposition of the editing window preserved the seated contact', { maxContactDrift });
  assert.deepEqual((await profile()).walk_home, previous);
  let homeBeforeMinimize = previous;
  if (process.env.COMPANION_TEST_EDGE_LIFT === '1') {
    const [seatedX, seatedY] = await until('painted garment on the seated pose', () => clothes(true));
    const beforeLift = await measure();
    console.log('Checking physical lift from the seated pose');
    await pointer([['move', seatedX, seatedY], ['down'], ['sleep', 80], ['move', seatedX, seatedY + 16],
      ['sleep', 220], ['move', seatedX + 30, seatedY + 105], ['sleep', 300],
      ['move', seatedX + 30, seatedY + 105], ['sleep', 35], ['up'], ['sleep', 220]]);
    await until('manual lift replaced the seat pose', async () => await frame() === 'idle/hold');
    const afterLift = await measure();
    assert.ok(afterLift.overlay[1] > beforeLift.overlay[1] + 85 * beforeLift.scale,
      'The figure must follow the pointer during removal from the edge.');
    assert.equal(afterLift.focusOnFixture, true);
    homeBeforeMinimize = await until('home written after successful manual placement', async () => {
      const home = (await profile()).walk_home;
      return home && JSON.stringify(home) !== JSON.stringify(previous) ? home : undefined;
    });
    if (ordinary) {
      pinned = await until('pin updated after manual placement', async () => {
        const current = await profile();
        return current.walk_pinned && current.pinned_anchor
          && JSON.stringify(current.pinned_anchor) !== JSON.stringify(pinned) && current.pinned_anchor;
      });
      pinnedOrigin = afterLift.overlay;
    }
    await dock('second edge drop after lift');
    await assertContact();
    assert.deepEqual((await profile()).walk_home, homeBeforeMinimize);
    console.log('PASS physical lift and redock after one ordinary placement');
  }
  const minimized = await measure('minimize');
  assert.equal(minimized.minimized, true);
  console.log('PASS the editor entered the native minimized state', { method: minimized.minimizeMethod });
  await until('loss of the target returned to the floor', async () => await frame() === 'idle/hold');
  assert.deepEqual((await profile()).walk_home, homeBeforeMinimize);
  await checkPin();
  if (ordinary) {
    await until('physical silhouette returned to the pinned position', async () => {
      const { overlay: [x, y], scale } = await measure();
      const drift = Math.hypot(x - pinnedOrigin[0], y - pinnedOrigin[1]) / scale;
      assert.ok(drift <= 2, JSON.stringify({ expected: pinnedOrigin, actual: [x, y], drift }));
      return true;
    });
    console.log('PASS pinned origin and saved anchor restored after target loss');
  }
  console.log('PASS isolated native edge dock, stationary hold, slow follow, loss and unchanged home', {
    targetMode, dpi: initial.scale * 96, maxContactDrift,
  });
  await invoke(panel, 'set_window_mode', { mode: 'panel' });
}
