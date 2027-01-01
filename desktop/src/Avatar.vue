<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { actionForMood, actionUrl, effectUrl, isAnimatedLook, portraitUrl, stillUrl } from '../../web/atelier/assets.js';
import { clipDuration, completeSeries, frameAt, geometryAt, loadPack, zoneAt } from '../../web/atelier/packages.js';
import type { AtelierClip, AtelierPack, AtelierView } from '../../web/atelier/packages.js';
import { createAtelierTimeline } from './atelier-playback';
import { contactKind, samePlayback, sceneNow } from './director';
import type { AnimationFrame, Clip, Contact, GesturePoint, PlaybackTicket } from './director';
import { gestureZone, hasGestureZones } from './gesture-zones';
import type { AvatarSettings, Framing, Mood, View } from './types';
import { artworkPoint, canvasLayout, protectedFace, silhouetteMask, silhouetteTop, windowPoint } from './silhouette';
import type { FrameDrawing, Silhouette } from './silhouette';

const props = withDefaults(defineProps<{
  settings: AvatarSettings;
  name: string;
  animation?: AnimationFrame;
  view?: View;
  framing?: Framing;
  mood?: Mood;
  active?: boolean;
  interactive?: boolean;
  effects?: boolean;
  retry?: number;
  nativeSilhouette?: boolean;
  overlayGeometry?: boolean;
  frameOverride?: (now: number) => FrameDrawing | undefined;
}>(), { active: true, interactive: false, effects: false });
const emit = defineEmits<{ gesture: [Contact]; greet: []; unavailable: []; present: [Silhouette] }>();
const geometryEnabled = computed(() => props.nativeSilhouette || props.overlayGeometry);

const spriteWidth = 576;
const spriteHeight = 512;
const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
const reducedMotion = ref(motionPreference.matches);
const visible = ref(!document.hidden);
const look = computed(() => props.settings.look ?? props.settings.id);
const framing = computed(() => props.framing ?? props.settings.framing ?? 'torso');
const pack = shallowRef<AtelierPack>();
const view = computed(() => pack.value?.views[framing.value]);
const animated = computed(() => isAnimatedLook(look.value));
const motion = computed(() => props.settings.motion && !reducedMotion.value);
const requestedClip = computed<Clip>(() => props.animation?.clip ?? actionForMood(props.mood ?? 'idle') as Clip);
const drawable = computed(() => props.active && visible.value && requestedClip.value !== 'off');
const legacyWaiting = computed(() => framing.value === 'torso' && animated.value && props.animation?.phase === 'sequence'
  && !completeSeries(view.value, props.animation.action ?? ''));
const canvasPhase = computed(() => drawable.value && motion.value && Boolean(view.value?.clips.length)
  && requestedClip.value !== 'still' && !legacyWaiting.value);
const restingGesturePose = computed(() => props.interactive && requestedClip.value === 'idle'
  && (props.animation?.requestId ?? null) === null && motion.value
  && (Boolean(view.value?.zones.length && canvasPhase.value) || !canvasPhase.value && hasGestureZones(look.value) && animated.value));
const displayedClip = computed<Clip>(() => {
  if (!drawable.value) return 'off';
  if (props.nativeSilhouette || view.value && framing.value !== 'torso') return 'still';
  return animated.value && motion.value && !restingGesturePose.value ? requestedClip.value : 'still';
});
const moodForClip = { idle: 'idle', think: 'thinking', talk: 'talking', point: 'point', wave: 'wave', joy: 'happy', shy: 'warm', touch: 'idle' } as const;
const failedSources = ref(new Set<string>());
const imageSrc = computed(() => {
  const clip = displayedClip.value;
  if (clip === 'off' || canvasPhase.value) return;
  const packageStill = view.value && pack.value && (props.nativeSilhouette || !pack.value.placeholder || framing.value !== 'torso')
    && pack.value.url(view.value.still);
  const still = packageStill || stillUrl(look.value);
  const choices = clip === 'still'
    ? [still, portraitUrl(look.value)]
    : [actionUrl(look.value, moodForClip[clip]), still, portraitUrl(look.value)];
  return choices.find((source) => !failedSources.value.has(source));
});
const cue = computed(() => props.effects && motion.value && displayedClip.value !== 'off'
  ? props.animation?.cue ?? 'none'
  : 'none');
const effect = computed(() => pack.value?.effects.find(({ id }) => id === cue.value));
const effectSource = computed(() => {
  const active = cue.value;
  if (active === 'none') return;
  const source = effect.value?.source;
  return source?.type === 'webp' && pack.value ? pack.value.url(source.file) : effectUrl(active);
});
const box = shallowRef<{ width: number; height: number }>();
const effectAnchor = shallowRef<[number, number]>();
const effectStyle = computed(() => {
  const data = effect.value;
  const image = view.value;
  const area = box.value;
  const anchor = effectAnchor.value ?? (data && image?.anchors[data.anchor]);
  if (!data || !image || !area || !anchor || !canvasPhase.value) return;
  const [width, height] = image.size;
  const scale = Math.min(area.width / width, area.height / height);
  return {
    left: `${(area.width - width * scale) / 2 + (anchor[0] - data.pivot[0]) * scale}px`,
    top: `${area.height - height * scale + (anchor[1] - data.pivot[1]) * scale}px`,
    width: `${data.size[0] * scale}px`,
    height: `${data.size[1] * scale}px`,
  };
});

type Playback = PlaybackTicket & { src: string };
const playback = shallowRef<Playback>();
const canvas = ref<HTMLCanvasElement>();
let nativeFrame: Silhouette | undefined;
let stillSource: { image: HTMLImageElement; pixels: Uint8ClampedArray } | undefined;
watch(canvas, (node, _, onCleanup) => {
  if (!node) return;
  const observer = new ResizeObserver(([entry]) => { box.value = entry.contentRect; });
  observer.observe(node);
  onCleanup(() => observer.disconnect());
});
let run = 0;
let alpha: { ticket: Playback; pixels: Uint8ClampedArray } | undefined;
let trace: { ticket: Playback; points: GesturePoint[]; element: HTMLElement } | undefined;
let canvasTicket: Playback | undefined;
let painted: Pick<FrameDrawing, 'frame' | 'clip' | 'offsetMs' | 'edge'> & { view: AtelierView } | undefined;
let frameLoop = 0;
let prepareCanvasReaction: ((clip: AtelierClip) => Promise<boolean>) | undefined;

function prepareReaction(clip: AtelierClip) { return prepareCanvasReaction?.(clip) ?? Promise.resolve(false); }

function emitSilhouette(element: HTMLElement, current: AtelierView, drawing: FrameDrawing,
  mask: Silhouette['mask'], layout = canvasLayout(element.getBoundingClientRect(), ...current.size)) {
  if (!layout) return;
  const geometry = geometryAt(current, drawing.clip, drawing.offsetMs);
  const { base, speech: speak, fx, face: head } = geometry.anchors;
  if (!base) return;
  const speech = speak ? windowPoint(layout, speak) : fx ? windowPoint(layout, fx) : silhouetteTop(mask);
  if (!speech) return;
  nativeFrame = { view: current, frame: drawing, base, placementBase: current.anchors.base, mask, layout, speech,
    face: head ? windowPoint(layout, head) : undefined, faceBounds: protectedFace(layout, geometry, mask),
    still: element instanceof HTMLImageElement };
  emit('present', nativeFrame);
}

function emitStill() {
  const current = view.value;
  if (!geometryEnabled.value || !current || !stillSource) return;
  const { image, pixels } = stillSource;
  if (!image.isConnected || !imageSrc.value || image.src !== new URL(imageSrc.value, document.baseURI).href) return;
  const layout = canvasLayout(image.getBoundingClientRect(), ...current.size);
  if (layout) emitSilhouette(image, current, { frame: { path: current.still }, offsetMs: 0 },
    silhouetteMask(pixels, layout, window.innerWidth, window.innerHeight), layout);
}

function silhouetteHit(x: number, y: number) {
  if (!nativeFrame?.mask.some(([left, top, width, height]) =>
    x >= left && x < left + width && y >= top && y < top + height)) return;
  const point = artworkPoint(nativeFrame.layout, x, y);
  const current = view.value;
  if (!point || !current) return;
  const { clip, offsetMs } = nativeFrame.frame;
  const { zones, anchors } = geometryAt(current, clip, offsetMs);
  const side: GesturePoint['side'] = point[0] < (anchors.face?.[0] ?? current.size[0] / 2) ? 'left' : 'right';
  return { zone: zoneAt(zones, ...point), canvas: nativeFrame, side };
}

defineExpose({ silhouetteHit, replayStill: emitStill, prepareReaction });

function cancelGesture() {
  const previous = trace;
  trace = undefined;
  if (!previous) return;
  const { element, points } = previous;
  const id = points[0].id;
  if (element.hasPointerCapture(id)) element.releasePointerCapture(id);
}

watch([() => props.retry, look], () => { failedSources.value = new Set(); });
watch([look, () => props.settings.id], async ([next, owner], _, onCleanup) => {
  let current = true;
  onCleanup(() => { current = false; });
  pack.value = undefined;
  const result = await loadPack(next, owner);
  if (current && result) pack.value = result;
}, { immediate: true });

watch([imageSrc, look, framing, canvasPhase, geometryEnabled, () => props.nativeSilhouette,
  () => props.animation?.epoch, () => props.animation?.requestId, () => props.animation?.serial], () => {
  cancelGesture();
  alpha = undefined;
  const src = imageSrc.value;
  if (stillSource && (!src || stillSource.image.src !== new URL(src, document.baseURI).href)) stillSource = undefined;
  playback.value = src ? {
    src, run: ++run, epoch: props.animation?.epoch ?? 0,
    requestId: props.animation?.requestId ?? null, serial: props.animation?.serial ?? 0,
  } : undefined;
  canvasTicket = canvasPhase.value ? {
    src: '', run: ++run, epoch: props.animation?.epoch ?? 0,
    requestId: props.animation?.requestId ?? null, serial: props.animation?.serial ?? 0,
  } : undefined;
}, { immediate: true, flush: 'sync' });

watch([canvas, view, canvasPhase, geometryEnabled, () => props.nativeSilhouette], ([element, current, running, native], _, onCleanup) => {
  const currentPack = pack.value;
  if (!element || !current || !currentPack || !running) return;
  const ctx = element.getContext('2d', { willReadFrequently: Boolean(props.interactive || native) });
  if (!ctx) return;
  const timeline = createAtelierTimeline(current);
  const images = new Map<string, HTMLImageElement>();
  const failed = new Set<string>();
  let lastImage = '';
  let lastSelection: ReturnType<typeof timeline.diagnostic>;
  let maskKey = '';
  let mask: Silhouette['mask'] = [];
  let neutralPixels: Uint32Array | undefined;
  let differentFromStill = false;
  let lastMotion = '';
  const blank = () => ctx.clearRect(0, 0, current.size[0], current.size[1]);

  function imageFor(path: string) {
    if (failed.has(path)) return;
    const url = currentPack!.url(path);
    if (!url) return;
    const cached = images.get(path);
    if (cached) {
      images.delete(path);
      images.set(path, cached);
      return cached;
    }
    const image = new Image();
    image.decoding = 'async';
    image.onerror = () => { failed.add(path); images.delete(path); };
    image.src = url;
    images.set(path, image);
    if (images.size > 16) images.delete(images.keys().next().value!);
    return image;
  }

  prepareCanvasReaction = async (clip) => {
    if (!current.clips.includes(clip)) return false;
    const first = imageFor(frameAt(clip, 0).path);
    const rest = imageFor(current.still);
    if (!first || !rest) return false;
    const source = clip.source;
    const changed = source.type === 'frames' ? source.frames.find(([path]) => path !== current.still) : undefined;
    const firstMovement = changed && imageFor(changed[0]);
    try {
      await Promise.all([first.decode(), rest.decode(), firstMovement?.decode()]);
      if (native && !neutralPixels) {
        const comparison = document.createElement('canvas');
        [comparison.width, comparison.height] = current.size;
        const context = comparison.getContext('2d');
        if (context) {
          context.drawImage(rest, 0, 0);
          const pixels = context.getImageData(0, 0, comparison.width, comparison.height).data;
          neutralPixels = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4);
        }
      }
    }
    catch { return false; }
    return element.isConnected && view.value === current && canvasPhase.value;
  };

  function paint() {
    const now = sceneNow();
    const next: FrameDrawing = (native && props.frameOverride?.(now)) || timeline.draw(props.animation, now);
    const { frame, clip, offsetMs } = next;
    const leavingSpeech = painted?.clip?.action === 'talk' && clip?.action !== 'talk';
    const source = imageFor(frame.path);
    const image = source?.complete && source.naturalWidth ? source : undefined;
    const imageKey = `${frame.path}/${frame.rect?.join(',') ?? ''}/${frame.offset?.join(',') ?? ''}`;
    if (image) {
      if (imageKey !== lastImage) {
        blank();
        if (frame.rect) {
          const [x, y, width, height] = frame.rect;
          const [dx, dy] = frame.offset ?? [0, 0];
          ctx!.drawImage(image, x, y, width, height, dx, dy, width, height);
        } else ctx!.drawImage(image, 0, 0);
        lastImage = imageKey;
      }
      painted = { view: current!, frame, clip, offsetMs, edge: next.edge };
    } else if (!next.edge && clip?.action !== 'carry' && (!lastImage || failed.has(frame.path) || leavingSpeech)) {
      const path = current!.still;
      const still = imageFor(path);
      const stillKey = `${path}//`;
      if (still?.complete && still.naturalWidth) {
        if (lastImage !== stillKey) { blank(); ctx!.drawImage(still, 0, 0); }
        lastImage = stillKey;
        painted = { view: current!, frame: { path }, offsetMs: 0 };
      } else if (leavingSpeech) {
        // While the neutral image decodes, withdraw the old pixels and their input mask.
        blank();
        lastImage = '';
        painted = { view: current!, frame: { path }, offsetMs: 0 };
      }
    }
    const action = painted?.clip?.action ?? 'still';
    const phase = painted?.clip?.phase ?? '';
    const variant = painted?.clip?.variant ?? '';
    if (element!.dataset.action !== action) element!.dataset.action = action;
    if (element!.dataset.phase !== phase) element!.dataset.phase = phase;
    if (element!.dataset.variant !== variant) element!.dataset.variant = variant;
    const selection = timeline.diagnostic();
    if (lastSelection !== selection) {
      lastSelection = selection;
      if (selection) element!.dataset.clipSelection = JSON.stringify({ look: currentPack!.lookId, view: framing.value, ...selection });
      else delete element!.dataset.clipSelection;
    }
    if (clip) {
      const ahead = frameAt(clip, Math.min(clipDuration(clip) - 0.001, offsetMs + 160));
      if (ahead?.path !== frame.path && ahead) imageFor(ahead.path);
    }
    if (effect.value && painted) {
      const location = geometryAt(painted.view, painted.clip, painted.offsetMs).anchors[effect.value.anchor];
      if (location?.[0] !== effectAnchor.value?.[0] || location?.[1] !== effectAnchor.value?.[1]) effectAnchor.value = location;
    } else effectAnchor.value = undefined;
    if (native && painted && element!.isConnected) {
      const layout = canvasLayout(element!.getBoundingClientRect(), ...current!.size);
      if (layout) {
        const key = `${lastImage}/${layout.x}/${layout.y}/${layout.scale}/${window.innerWidth}/${window.innerHeight}`;
        const imageChanged = maskKey !== key;
        if (imageChanged) {
          try {
            const pixels = ctx!.getImageData(0, 0, current!.size[0], current!.size[1]).data;
            mask = silhouetteMask(pixels, layout, window.innerWidth, window.innerHeight);
            differentFromStill = false;
            if (lastImage === `${current!.still}//` || (next.activitySample && neutralPixels)) {
              const rgba = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4);
              if (lastImage === `${current!.still}//`) neutralPixels = rgba;
              else differentFromStill = rgba.some((pixel, index) => pixel !== neutralPixels![index]);
            }
          } catch { mask = []; }
          maskKey = key;
        }
        const drawn: FrameDrawing = image && lastImage === imageKey
          ? { ...next, differentFromStill: next.activitySample && differentFromStill }
          : { frame: painted.frame, clip: painted.clip, offsetMs: painted.offsetMs, edge: painted.edge };
        const moving = drawn.motion ? `${drawn.motion.routeId}/${drawn.motion.origin.x}/${drawn.motion.origin.y}/${drawn.motion.done}` : '';
        const poseChanged = nativeFrame?.frame.clip !== drawn.clip || nativeFrame?.frame.offsetMs !== drawn.offsetMs;
        if (imageChanged || moving !== lastMotion || poseChanged) {
          lastMotion = moving;
          emitSilhouette(element!, current!, drawn, mask, layout);
        }
      }
    }
    frameLoop = requestAnimationFrame(paint);
  }

  frameLoop = requestAnimationFrame(paint);
  onCleanup(() => {
    cancelAnimationFrame(frameLoop);
    prepareCanvasReaction = undefined;
    for (const image of images.values()) image.onerror = null;
    images.clear();
    painted = undefined;
    nativeFrame = undefined;
    blank();
  });
}, { flush: 'post' });

function eventPlayback(event: Event) {
  const image = event.currentTarget as HTMLImageElement;
  const ticket = playback.value;
  if (!ticket || Number(image.dataset.playback) !== ticket.run) return;
  return { image, ticket };
}

function loaded(event: Event) {
  const current = eventPlayback(event);
  if (!current || (!restingGesturePose.value && !geometryEnabled.value)) return;
  const { image, ticket } = current;
  const [width, height] = geometryEnabled.value && view.value ? view.value.size : [spriteWidth, spriteHeight];
  if (image.naturalWidth !== width || image.naturalHeight !== height) return;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  try {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return;
    context.drawImage(image, 0, 0);
    if (samePlayback(ticket, playback.value)) {
      const pixels = context.getImageData(0, 0, width, height).data;
      if (geometryEnabled.value) {
        stillSource = { image, pixels };
        emitStill();
      } else alpha = { ticket, pixels };
    }
  } catch {
    // Missing or unreadable image data cannot identify a visible hit.
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function imageFailed(event: Event) {
  const current = eventPlayback(event);
  if (current && samePlayback(current.ticket, playback.value)) failedSources.value.add(current.ticket.src);
}

function currentTicket() { return canvasPhase.value ? canvasTicket : playback.value; }

function packageHit(px: number, py: number) {
  if (!painted || painted.view !== view.value) return;
  const { zones, anchors } = geometryAt(painted.view, painted.clip, painted.offsetMs);
  return { zone: zoneAt(zones, px, py), faceX: anchors.face?.[0] };
}

function hit(event: PointerEvent): GesturePoint | undefined {
  if (!restingGesturePose.value) return;
  const source = canvasPhase.value ? canvas.value : undefined;
  if (!source && (!alpha || !samePlayback(alpha.ticket, playback.value))) return;
  const width = source?.width ?? spriteWidth;
  const height = source?.height ?? spriteHeight;
  const element = event.currentTarget as HTMLElement;
  const rect = element.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  const layout = canvasLayout(rect, width, height);
  const pixel = layout && artworkPoint(layout, event.clientX, event.clientY);
  if (!pixel) return;
  const [px, py] = pixel;
  const location = source ? packageHit(px, py) : { zone: gestureZone(look.value, px, py), faceX: width / 2 };
  const zone = location?.zone;
  if (!zone) return;
  try {
    const value = source ? source.getContext('2d')?.getImageData(px, py, 1, 1).data[3]
      : alpha?.pixels[(py * width + px) * 4 + 3];
    if ((value ?? 0) < 16) return;
  } catch { return; }
  const scale = Math.max(0.65, Math.min(1, rect.width * 2 / width, rect.height * 2 / height));
  return { id: event.pointerId, zone, x: x / scale, y: y / scale, t: performance.now(),
    side: px < (location?.faceX ?? width / 2) ? 'left' : 'right' };
}

function down(event: PointerEvent) {
  if (trace) { cancelGesture(); return; }
  if (!event.isPrimary || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const point = hit(event);
  const ticket = currentTicket();
  if (!point || !ticket) return;
  const element = event.currentTarget as HTMLElement;
  try { element.setPointerCapture(event.pointerId); }
  catch { return; }
  if (!element.hasPointerCapture(event.pointerId)) return;
  trace = { points: [point], ticket, element };
}

function move(event: PointerEvent) {
  if (!trace || trace.points[0].id !== event.pointerId) return;
  const point = hit(event);
  if (!point || trace.points.length >= 512) { cancelGesture(); return; }
  trace.points.push(point);
}

function up(event: PointerEvent) {
  if (!trace || trace.points[0].id !== event.pointerId) return;
  const finished = trace;
  const last = hit(event);
  cancelGesture();
  if (!last || !samePlayback(finished.ticket, currentTicket())) return;
  const kind = contactKind([...finished.points, last], { interactive: props.interactive });
  const first = finished.points[0];
  if (kind) emit('gesture', { kind, zone: first.zone, side: first.side });
}

function otherPointer(event: PointerEvent) {
  if (trace && event.pointerId !== trace.points[0].id) cancelGesture();
}

function updateMotionPreference(event: MediaQueryListEvent) { reducedMotion.value = event.matches; }
function updateVisibility() { visible.value = !document.hidden; }
onMounted(() => {
  motionPreference.addEventListener('change', updateMotionPreference);
  document.addEventListener('visibilitychange', updateVisibility);
  document.addEventListener('pointerdown', otherPointer, true);
  window.addEventListener('resize', emitStill);
});
onBeforeUnmount(() => {
  motionPreference.removeEventListener('change', updateMotionPreference);
  document.removeEventListener('visibilitychange', updateVisibility);
  document.removeEventListener('pointerdown', otherPointer, true);
  window.removeEventListener('resize', emitStill);
  cancelGesture();
  cancelAnimationFrame(frameLoop);
  alpha = undefined;
});
</script>

<template>
  <div v-if="playback || canvasPhase" class="avatar" :class="{ 'avatar--touch': restingGesturePose }" :data-framing="framing"
    @pointerdown="down" @pointermove="move" @pointerup="up"
    @pointercancel="cancelGesture" @lostpointercapture="cancelGesture">
    <img v-if="playback" :key="playback.run" class="avatar__portrait" :data-playback="playback.run" :src="playback.src" :alt="name"
      draggable="false" @load="loaded" @error="imageFailed">
    <canvas v-else-if="view" ref="canvas" class="avatar__portrait" :width="view.size[0]" :height="view.size[1]"
      role="img" :aria-label="name" />
    <img v-if="cue !== 'none'" :key="cue" class="avatar__cue" :class="'avatar__cue--' + cue" :src="effectSource" :style="effectStyle"
      alt="" aria-hidden="true" draggable="false">
  </div>
</template>

<style scoped>
.avatar { width: 100%; height: 100%; position: relative; }
.avatar__portrait { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; object-position: center bottom; }
.avatar--touch { touch-action: none; user-select: none; }
.avatar__cue { position: absolute; top: 16%; right: 22%; pointer-events: none; }
.avatar__cue--dots { width: clamp(36px, 22%, 86px); }
.avatar__cue--sweat { width: clamp(16px, 10%, 34px); }
</style>
