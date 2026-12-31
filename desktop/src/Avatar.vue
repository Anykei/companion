<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { actionForMood, actionUrl, isAnimatedLook, portraitUrl, stillUrl } from '../../web/atelier/assets.js';
import { classifyTouch, samePlayback, spritePoint } from './director';
import type { AnimationFrame, Clip, Gesture, GesturePoint, PlaybackTicket, Zone } from './director';
import type { AvatarSettings, Mood, View } from './types';

const props = withDefaults(defineProps<{
  settings: AvatarSettings;
  name: string;
  animation?: AnimationFrame;
  view?: View;
  mood?: Mood;
  active?: boolean;
  interactive?: boolean;
  effects?: boolean;
  retry?: number;
}>(), { active: true, interactive: false, effects: false });
const emit = defineEmits<{ gesture: [Gesture]; greet: []; unavailable: [] }>();

const spriteWidth = 576;
const spriteHeight = 512;
const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
const reducedMotion = ref(motionPreference.matches);
const visible = ref(!document.hidden);
const look = computed(() => props.settings.look ?? props.settings.id);
const animated = computed(() => isAnimatedLook(look.value));
const motion = computed(() => props.settings.motion && !reducedMotion.value);
const requestedClip = computed<Clip>(() => props.animation?.clip ?? actionForMood(props.mood ?? 'idle') as Clip);
const restingGesturePose = computed(() => props.interactive && requestedClip.value === 'idle'
  && (props.animation?.requestId ?? null) === null && animated.value && motion.value);
const displayedClip = computed<Clip>(() => {
  if (!props.active || !visible.value || requestedClip.value === 'off') return 'off';
  return animated.value && motion.value && !restingGesturePose.value ? requestedClip.value : 'still';
});
const moodForClip = { idle: 'idle', think: 'thinking', talk: 'talking', point: 'point', wave: 'wave', joy: 'happy', shy: 'warm' } as const;
const failedSources = ref(new Set<string>());
const imageSrc = computed(() => {
  const clip = displayedClip.value;
  if (clip === 'off') return;
  const still = stillUrl(look.value);
  const choices = clip === 'still'
    ? [still, portraitUrl(look.value)]
    : [actionUrl(look.value, moodForClip[clip]), still, portraitUrl(look.value)];
  return choices.find((source) => !failedSources.value.has(source));
});
const cue = computed(() => props.effects && motion.value && displayedClip.value !== 'off'
  ? props.animation?.cue ?? 'none'
  : 'none');

type Playback = PlaybackTicket & { src: string };
const playback = shallowRef<Playback>();
let run = 0;
let alpha: { ticket: Playback; pixels: Uint8ClampedArray } | undefined;
let trace: { ticket: Playback; points: GesturePoint[]; element: HTMLElement } | undefined;

// Coarse zones for the static Atelier pose only. Bounds use the supplied
// blink/mouth rectangles in each atlas and must also hit an opaque pixel.
type Face = { eyes: readonly number[]; mouth: readonly number[] };
const faceByLook: Record<string, Face> = {
  nika: { eyes: [197, 125, 133, 54], mouth: [250, 192, 55, 34] },
  rin: { eyes: [199, 125, 114, 71], mouth: [244, 196, 48, 36] },
  mira: { eyes: [199, 100, 116, 52], mouth: [249, 156, 45, 36] },
  yoruichi: { eyes: [241, 135, 100, 29], mouth: [272, 183, 42, 26] },
  storm: { eyes: [241, 135, 100, 29], mouth: [272, 183, 42, 26] },
};

function zoneAt(face: Face, x: number, y: number): Zone | undefined {
  const [eyeX, eyeY, eyeWidth, eyeHeight] = face.eyes;
  const [mouthX, mouthY, mouthWidth, mouthHeight] = face.mouth;
  if (y >= eyeY - eyeHeight && y <= eyeY + eyeHeight * 0.14
      && x >= eyeX + eyeWidth * 0.23 && x <= eyeX + eyeWidth * 0.77) return 'head';
  const cheekHeight = Math.max(12, mouthHeight * 0.6);
  if (y >= mouthY - cheekHeight && y <= mouthY + cheekHeight
      && ((x >= mouthX - 22 && x < mouthX) || (x > mouthX + mouthWidth && x <= mouthX + mouthWidth + 22))) return 'cheek';
}

function cancelGesture() {
  const previous = trace;
  trace = undefined;
  if (!previous) return;
  const { element, points } = previous;
  const id = points[0].id;
  if (element.hasPointerCapture(id)) element.releasePointerCapture(id);
}

watch([() => props.retry, look], () => { failedSources.value = new Set(); });
watch([imageSrc, look, () => props.animation?.epoch, () => props.animation?.requestId, () => props.animation?.serial], () => {
  cancelGesture();
  alpha = undefined;
  const src = imageSrc.value;
  playback.value = src ? {
    src, run: ++run, epoch: props.animation?.epoch ?? 0,
    requestId: props.animation?.requestId ?? null, serial: props.animation?.serial ?? 0,
  } : undefined;
}, { immediate: true, flush: 'sync' });

function eventPlayback(event: Event) {
  const image = event.currentTarget as HTMLImageElement;
  const ticket = playback.value;
  if (!ticket || Number(image.dataset.playback) !== ticket.run) return;
  return { image, ticket };
}

function loaded(event: Event) {
  const current = eventPlayback(event);
  if (!current || !restingGesturePose.value || current.ticket.src !== stillUrl(look.value)) return;
  const { image, ticket } = current;
  if (image.naturalWidth !== spriteWidth || image.naturalHeight !== spriteHeight) return;
  const canvas = document.createElement('canvas');
  canvas.width = spriteWidth;
  canvas.height = spriteHeight;
  try {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return;
    context.drawImage(image, 0, 0);
    if (samePlayback(ticket, playback.value)) {
      alpha = { ticket, pixels: context.getImageData(0, 0, spriteWidth, spriteHeight).data };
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

function hit(event: PointerEvent): GesturePoint | undefined {
  const face = faceByLook[look.value];
  if (!face || !restingGesturePose.value || !alpha || !samePlayback(alpha.ticket, playback.value)) return;
  const element = event.currentTarget as HTMLElement;
  const rect = element.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  const pixel = spritePoint(x, y, rect.width, rect.height, spriteWidth, spriteHeight);
  if (!pixel) return;
  const [px, py] = pixel;
  const zone = zoneAt(face, px, py);
  if (!zone || alpha.pixels[(py * spriteWidth + px) * 4 + 3] < 128) return;
  const scale = Math.max(0.65, Math.min(1, rect.width * 2 / spriteWidth, rect.height * 2 / spriteHeight));
  return { id: event.pointerId, zone, x: x / scale, y: y / scale, t: performance.now() };
}

function down(event: PointerEvent) {
  if (trace) { cancelGesture(); return; }
  if (!event.isPrimary || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const point = hit(event);
  const ticket = playback.value;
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
  if (!point || point.zone !== trace.points[0].zone || trace.points.length >= 512) { cancelGesture(); return; }
  trace.points.push(point);
}

function up(event: PointerEvent) {
  if (!trace || trace.points[0].id !== event.pointerId) return;
  const finished = trace;
  const last = hit(event);
  cancelGesture();
  if (!last || !samePlayback(finished.ticket, playback.value)) return;
  const action = classifyTouch([...finished.points, last], { interactive: props.interactive });
  if (action) emit('gesture', action);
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
});
onBeforeUnmount(() => {
  motionPreference.removeEventListener('change', updateMotionPreference);
  document.removeEventListener('visibilitychange', updateVisibility);
  document.removeEventListener('pointerdown', otherPointer, true);
  cancelGesture();
  alpha = undefined;
});
</script>

<template>
  <div v-if="playback" class="avatar" :class="{ 'avatar--touch': restingGesturePose }"
    @pointerdown="down" @pointermove="move" @pointerup="up"
    @pointercancel="cancelGesture" @lostpointercapture="cancelGesture">
    <img :key="playback.run" class="avatar__portrait" :data-playback="playback.run" :src="playback.src" :alt="name"
      draggable="false" @load="loaded" @error="imageFailed">
    <span v-if="cue !== 'none'" class="avatar__cue" :class="'avatar__cue--' + cue" aria-hidden="true">
      <template v-if="cue === 'dots'">•••</template>
    </span>
  </div>
</template>

<style scoped>
.avatar { width: 100%; height: 100%; position: relative; }
.avatar__portrait { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; object-position: center bottom; }
.avatar--touch { touch-action: none; user-select: none; }
.avatar__cue { position: absolute; top: 16%; right: 22%; pointer-events: none; }
.avatar__cue--dots { border-radius: 12px; padding: 2px 6px; background: #e9f8ef; color: #23423c; line-height: 1; }
.avatar__cue--sweat { width: 8px; height: 14px; border-radius: 55% 55% 52% 52%; background: #81c7df; transform: rotate(22deg); }
</style>
