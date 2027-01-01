import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const portrait = '.avatar__portrait';
const settingsClose = '[aria-label="Закрыть настройки приложения"]';

async function observePaint(overlay, fast, roll, early, until) {
  const source = `(() => {
    if (window.__idleRuntime) return;
    const probe = window.__idleRuntime = { seen: new Map(), frames: new WeakMap(), timers: [], completedIdle: false };
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (asset, ...coordinates) {
      draw.call(this, asset, ...coordinates);
      if (this.canvas.matches(${JSON.stringify(portrait)}) && asset instanceof HTMLImageElement) {
        probe.frames.set(this.canvas, { path: new URL(asset.src).pathname, coordinates });
      }
    };
    // Keep the weighted choice reproducible. Even the fast mode leaves frame
    // presentation, image loading and communication with the native window real.
    Math.random = () => ${early} && !probe.completedIdle ? 0 : ${roll};
    const set = window.setTimeout.bind(window);
    const clear = window.clearTimeout.bind(window);
    window.setTimeout = (callback, delay, ...args) => {
      if (typeof callback !== 'function' || !Number.isFinite(delay) || delay < 60_000 || delay > 180_000) {
        return set(callback, delay, ...args);
      }
      const event = { delay, scheduled: Math.round(performance.now()), type: 'scheduled' };
      probe.timers.push(event);
      const id = set((...values) => {
        event.type = 'fired';
        event.actual = Math.round(performance.now()) - event.scheduled;
        probe.completedIdle = true;
        callback(...values);
      }, ${fast ? '1500' : 'delay'}, ...args);
      probe.seen.set(id, event);
      return id;
    };
    window.clearTimeout = (id) => {
      const event = probe.seen.get(id);
      if (event?.type === 'scheduled') event.type = 'cancelled';
      probe.seen.delete(id);
      clear(id);
    };
  })()`;
  const previousDocument = await overlay.js('performance.timeOrigin');
  await overlay.send('Page.enable');
  await overlay.send('Page.addScriptToEvaluateOnNewDocument', { source });
  await overlay.send('Page.reload');
  await until('overlay document reloaded', () => overlay.js(
    `performance.timeOrigin !== ${previousDocument} && document.readyState === 'complete'`).catch(() => false));
  if (!await overlay.js('Boolean(window.__idleRuntime)')) {
    console.log('Attaching native idle observation to the loaded WebView.');
    await overlay.js(source);
  }
}

export async function verifyDesktopIdle({ panel, invoke, windowTarget, until, setMotionPreference, chooseFraming, button }) {
  const fast = process.env.COMPANION_TEST_IDLE_FAST === '1';
  const early = !fast && process.env.COMPANION_TEST_IDLE_EARLY === '1';
  const look = process.env.COMPANION_TEST_IDLE_LOOK ?? 'yoruichi';
  const expected = process.env.COMPANION_TEST_IDLE_EXPECT ?? 'activity';
  assert.ok(['storm', 'yoruichi', 'yoruichi_cat'].includes(look), 'Unknown Yoruichi look.');
  assert.ok(['activity', 'walk'].includes(expected), 'Unknown independent action.');
  assert.ok(look !== 'yoruichi_cat' || expected === 'activity', 'This Cat probe covers stationary animation.');
  await setMotionPreference(panel, 'no-preference');
  const overlay = await windowTarget('native idle overlay', (target) => target.url.endsWith('/overlay.html'));
  const warnings = [];
  overlay.subscribe((message) => {
    if (message.method !== 'Runtime.consoleAPICalled' || !['warning', 'error'].includes(message.params.type)) return;
    const text = message.params.args.map(({ value, description }) => value ?? description ?? '').join(' ');
    if (!text || warnings.at(-1) === text) return;
    warnings.push(text);
    if (warnings.length > 10) warnings.shift();
  });
  await overlay.send('Runtime.enable');
  await observePaint(overlay, fast, expected === 'walk' ? 0.94 : 0.82, early, until);
  await setMotionPreference(overlay, 'no-preference');

  const snapshot = () => invoke(overlay, 'overlay_snapshot');
  const space = () => invoke(panel, 'get_overlay_space');
  const attention = async () => (await invoke(panel, 'desktop_diagnostics')).cursor_attention;
  const profile = async () => (await invoke(panel, 'get_profiles')).find(({ id }) => id === 'yoruichi');
  const sample = () => overlay.js(`(() => {
    const figure = document.querySelector(${JSON.stringify(portrait)});
    const probe = window.__idleRuntime;
    return { tag: figure?.tagName, action: figure?.dataset.action, phase: figure?.dataset.phase,
      variant: figure?.dataset.variant, frame: figure && probe?.frames.get(figure),
      source: figure?.currentSrc, size: [figure?.width, figure?.height], viewport: [innerWidth, innerHeight],
      document: document.readyState, observed: Boolean(probe), visibility: document.visibilityState,
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches, timers: probe?.timers.slice(-12) };
  })()`);
  const click = (selector) => panel.js(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
  const editor = '.workspace[aria-labelledby="profile-heading"]';
  const chooseProfile = (value) => panel.js(`(() => {
    const select = [...document.querySelectorAll(${JSON.stringify(editor + ' select')})]
      .find(node => [...node.options].some(option => option.value === ${JSON.stringify(value)}));
    if (!select || select.disabled) return false;
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await until('native avatar after the observer attaches', async () => {
    const art = await sample();
    return art.observed && (art.frame || art.source);
  });
  await until('show native avatar actions', () => invoke(overlay, 'walk_overlay_actions', { visible: true }));
  await until('open settings via the avatar actions', () => click('.avatar-actions button[aria-label="Настройки"]'));
  await until('settings pause the runtime scheduler', async () => (await snapshot()).walk.speech_busy === true);
  await button(panel, '.topbar button', 'Героиня');
  await until(`choose appearance ${look}`, () => chooseProfile(look));
  await until('motion enabled in the appearance editor', () => panel.js(`(() => {
    const input = document.querySelector(${JSON.stringify(editor + ' input[type="checkbox"]')});
    if (!input || input.disabled) return false;
    if (!input.checked) input.click();
    return true;
  })()`));
  await button(panel, editor + ' button', 'Общение');
  await until('balanced tone chosen', () => chooseProfile('balanced'));
  await button(panel, editor + ' footer button', 'Сохранить');
  await chooseFraming(panel, 'full');
  for (const [label, field] of [
    ['Самостоятельность', 'desktop_initiative'], ['Самостоятельные перемещения', 'walk_auto'],
    ['Занятия на месте', 'idle_activities'], ['Дремать в покое', 'idle_sleep'], ['Замечать курсор', 'overlay_attention'],
  ]) {
    await until(`enable ${field} in settings`, () => panel.js(`(() => {
      const label = [...document.querySelectorAll('label')].find(item => item.textContent.trim() === ${JSON.stringify(label)});
      const input = label?.querySelector('input[type="checkbox"]');
      if (!input || input.disabled) return false;
      if (!input.checked) input.click();
      return true;
    })()`));
    await until(`saved setting ${field}`, async () => (await profile())?.[field] === true);
  }
  const settings = await panel.js(`(() => {
    const scale = document.querySelector('.settings-body input[type="range"]');
    const quiet = [...document.querySelectorAll('label')].find(label => label.textContent.trim() === 'Тишина')?.querySelector('input');
    if (!scale || !quiet) return false;
    scale.value = '1.25';
    scale.dispatchEvent(new Event('change', { bubbles: true }));
    if (quiet.checked) quiet.click();
    return true;
  })()`);
  assert.equal(settings, true);
  await until(`profile reached the native ${look} overlay`, async () => {
    const [scene, room, art] = await Promise.all([snapshot(), space(), sample()]);
    const avatar = scene?.avatar;
    const walk = scene?.walk;
    if (avatar?.look === look && avatar.framing === 'full' && avatar.motion === true && scene.scale === 1.25
        && walk?.walk_auto && walk.idle_activities && walk.idle_sleep && walk.attention
        && room.interactive && art.tag === 'CANVAS' && art.frame?.path) return true;
    const saved = await profile();
    throw new Error(JSON.stringify({
      saved: { look: saved?.look, framing: saved?.framing, initiative: saved?.desktop_initiative },
      native: { mode: scene?.mode, scale: scene?.scale, look: avatar?.look, framing: avatar?.framing, motion: avatar?.motion,
        initiative: walk?.initiative, busy: walk?.busy, quiet: walk?.quiet, reduced: walk?.reduced,
        walk: walk?.walk_auto, activities: walk?.idle_activities, sleep: walk?.idle_sleep, attention: walk?.attention },
      room: { interactive: room?.interactive, size: room?.size, admitted: room?.walk_admitted_looks },
      art, warnings,
    }));
  });
  const attentionInSettings = await attention();
  assert.equal(await click(settingsClose), true);

  const started = Date.now();
  const eligible = await until('settings closed and runtime eligible', async () => {
    const scene = await snapshot();
    const walk = scene?.walk;
    if (!walk || walk.busy || walk.speech_busy || walk.reduced || walk.quiet || walk.walk_pinned
        || scene.actions_suppressed || scene.scale !== 1.25) return false;
    return { initiative: walk.initiative, mood: walk.mood, weights: walk.walk_weights };
  });
  const frames = new Set(), actions = new Set();
  const firstRoom = await space();
  console.log('Native idle profile after closing settings', JSON.stringify({ ...eligible, look, expected, fast, early,
    work: firstRoom.work, origin: firstRoom.origin, size: firstRoom.size, cursor: firstRoom.cursor,
    admittedLooks: firstRoom.walk_admitted_looks, dpi: firstRoom.scale * 96 }));
  let latest;
  let movement = 0;
  let attentionAfterClose = false;
  const acted = () => expected === 'walk' ? movement > 100 : ['activity', 'sit', 'sleep'].some((action) => actions.has(action));
  const deadline = started + (fast ? 20_000 : early ? 75_000 : 190_000);
  do {
    latest = await sample();
    if (latest.frame && latest.action === 'idle') frames.add(JSON.stringify(latest.frame));
    if (latest.action) actions.add(latest.action);
    if (attentionInSettings?.supported && !attentionAfterClose && latest.action === 'idle') {
      attentionAfterClose = (await attention())?.active === true;
    }
    if (latest.action === 'walk') {
      const room = await space();
      movement = Math.max(movement, Math.abs(room.origin.x - firstRoom.origin.x));
    }
    if (frames.size > 1 && acted() && (!attentionInSettings?.supported || attentionAfterClose)) break;
    await sleep(220);
  } while (Date.now() < deadline);
  const report = { look, expected, elapsedMs: Date.now() - started, idleFrames: frames.size, actions: [...actions], movement,
    timers: latest?.timers, visibility: latest?.visibility, warnings,
    attention: { supported: attentionInSettings?.supported, inSettings: attentionInSettings?.active, afterClose: attentionAfterClose } };
  console.log('Native idle animation and independent activity', JSON.stringify(report));
  assert.ok(frames.size > 1, 'The native overlay stayed on one resting frame.');
  assert.ok(acted(), `No independent ${expected} reached actual native presentation.`);
  if (attentionInSettings?.supported) {
    assert.equal(attentionInSettings.active, false, 'Cursor attention must pause while settings are open.');
    assert.equal(attentionAfterClose, true, 'Cursor attention must resume after settings close.');
  }
}
