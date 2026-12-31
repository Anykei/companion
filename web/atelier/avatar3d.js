import * as T from '../vendor/three.module.js';
import { createModel, palettes } from './model.js';

const ACTIONS = {
  idle: ['idle', 4],
  thinking: ['think', 2.75],
  talking: ['talk', 2.5],
  happy: ['joy', 2],
  warm: ['shy', 2.5],
  wave: ['wave', 2.25],
  point: ['point', 2.25],
};
const APPEARANCE = ['id', 'look', 'hair', 'eyes', 'outfit', 'style', 'accessory'];
const LOOPING = new Set(['idle', 'thinking', 'talking']);
const REST_YAW = -0.12;
const FPS_INTERVAL = 1000 / 30;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function atelierModel(settings) {
  const id = settings.look ?? settings.id;
  if (id !== 'yoruichi' && id !== 'storm') return createModel({ ...settings, id });
  const defaults = palettes.yoruichi;
  const appearance = { ...settings, id, style: palettes[id].style };
  for (const key of ['hair', 'eyes', 'outfit']) {
    if (appearance[key] === undefined || appearance[key] === defaults[key]) {
      appearance[key] = palettes[id][key];
    }
  }
  return createModel(appearance);
}

export function createAvatar(host, settings) {
  const scene = new T.Scene();
  const turntable = new T.Group();
  scene.add(turntable);
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.1, 90);
  const renderer = new T.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.setClearColor(0, 0);
  const canvas = renderer.domElement;
  canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:pan-y;cursor:grab';
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', '3D-персонаж. Enter для приветствия. Стрелки или перетаскивание для поворота, Home для сброса ракурса.');

  let current = { ...settings };
  let model;
  try {
    model = atelierModel(current);
  } catch (error) {
    renderer.dispose();
    renderer.forceContextLoss();
    throw error;
  }
  turntable.add(model.root);
  const bounds = new T.Box3().setFromObject(turntable);
  host.append(canvas);

  const listeners = new AbortController();
  const on = (target, event, handler) => target.addEventListener(event, handler, { signal: listeners.signal });
  let destroyed = false;
  let visible = true;
  let ready = false;
  let requested = 0;
  let previous = 0;
  let clock = 0;
  let elapsed = 0;
  let mood = 'idle';
  let yaw = REST_YAW;
  let pitch = 0;
  let look = 0;
  let vertical = 0;
  let drag = null;
  let urgent = false;

  function resize() {
    const width = host.clientWidth;
    const height = host.clientHeight;
    ready = width > 0 && height > 0;
    if (!ready || destroyed) return;
    const aspect = width / height;
    const span = Math.max(16.45, bounds.max.y - bounds.min.y + 1.15, 8.7 / aspect);
    camera.position.set(0, (bounds.min.y + bounds.max.y) / 2, 30);
    camera.top = span / 2;
    camera.bottom = -span / 2;
    camera.left = -span * aspect / 2;
    camera.right = span * aspect / 2;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2, 2200 / Math.max(width, height)));
    renderer.setSize(width, height, false);
    requestRender(true);
  }

  function requestRender(immediate = false) {
    urgent ||= immediate;
    if (!requested && !destroyed && ready && visible && !document.hidden) {
      requested = requestAnimationFrame(tick);
    }
  }

  function suspend() {
    cancelAnimationFrame(requested);
    requested = 0;
    previous = 0;
  }

  function tick(now) {
    requested = 0;
    if (destroyed || !ready || !visible || document.hidden) return;
    if (!urgent && previous && now - previous < FPS_INTERVAL - 1) {
      requestRender();
      return;
    }
    urgent = false;
    const motion = current.motion !== false;
    const dt = motion && previous ? clamp((now - previous) / 1000, 0, 0.12) : 0;
    previous = motion ? now : 0;
    clock += dt;
    elapsed += dt;

    const [gesture, duration] = ACTIONS[mood];
    const action = motion && !LOOPING.has(mood) && elapsed >= duration ? 'idle' : gesture;
    const score = Number.isFinite(current.score) ? current.score : (current.level - 1) * 25;
    const bond = Number.isFinite(score) ? clamp(score / 100, 0, 1) : 0;
    const progress = motion ? (elapsed % duration) / duration : 0.5;
    turntable.rotation.set(pitch, yaw, 0);
    model.update(motion ? clock : 0, { action, progress, look, vertical, bond });
    renderer.render(scene, camera);
    if (motion) requestRender();
  }

  function reset() {
    yaw = REST_YAW;
    pitch = look = vertical = 0;
    requestRender(true);
  }

  on(canvas, 'pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0 || drag) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, yaw, pitch };
    canvas.setPointerCapture(event.pointerId);
    canvas.style.cursor = 'grabbing';
  });
  on(canvas, 'pointermove', (event) => {
    if (drag?.id === event.pointerId) {
      yaw = clamp(drag.yaw + (event.clientX - drag.x) * 0.012, -Math.PI, Math.PI);
      pitch = clamp(drag.pitch + (event.clientY - drag.y) * 0.003, -0.22, 0.22);
      requestRender(true);
    } else if (current.motion !== false) {
      const rect = canvas.getBoundingClientRect();
      look = clamp((event.clientX - rect.left) / Math.max(1, rect.width) * 2 - 1, -1, 1);
      vertical = clamp((event.clientY - rect.top) / Math.max(1, rect.height) * 2 - 1, -1, 1);
    }
  });
  on(canvas, 'lostpointercapture', () => {
    drag = null;
    canvas.style.cursor = 'grab';
  });
  on(canvas, 'pointerleave', () => {
    look = vertical = 0;
  });
  on(canvas, 'dblclick', reset);
  on(canvas, 'keydown', (event) => {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    switch (event.key) {
      case 'ArrowLeft': yaw = Math.max(yaw - 0.17, -Math.PI); break;
      case 'ArrowRight': yaw = Math.min(yaw + 0.17, Math.PI); break;
      case 'ArrowUp': pitch = Math.max(pitch - 0.05, -0.22); break;
      case 'ArrowDown': pitch = Math.min(pitch + 0.05, 0.22); break;
      case 'Home': reset(); break;
      default: return;
    }
    event.preventDefault();
    requestRender(true);
  });
  on(document, 'visibilitychange', () => {
    if (document.hidden) suspend();
    else requestRender(true);
  });

  const sizeObserver = new ResizeObserver(resize);
  sizeObserver.observe(host);
  const visibilityObserver = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (visible) requestRender(true);
    else suspend();
  });
  visibilityObserver.observe(canvas);
  resize();

  return {
    update(change) {
      if (destroyed) return;
      const next = { ...current, ...change };
      if (APPEARANCE.some((key) => next[key] !== current[key])) {
        const replacement = atelierModel(next);
        model.dispose();
        renderer.renderLists.dispose();
        model = replacement;
        bounds.setFromObject(model.root);
        turntable.add(model.root);
        if (next.id !== current.id || next.look !== current.look) {
          mood = 'idle';
          elapsed = 0;
          reset();
        }
        resize();
      }
      if (next.motion !== current.motion) previous = 0;
      current = next;
      requestRender(true);
    },
    setMood(next) {
      if (destroyed) return;
      const state = Object.hasOwn(ACTIONS, next) ? next : 'idle';
      if (state === mood && (LOOPING.has(state) || elapsed < ACTIONS[state][1])) return;
      mood = state;
      elapsed = 0;
      requestRender(true);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      suspend();
      listeners.abort();
      sizeObserver.disconnect();
      visibilityObserver.disconnect();
      model.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
