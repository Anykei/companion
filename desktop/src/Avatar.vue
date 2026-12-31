<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { actionDuration, actionUrl, isAnimatedLook, portraitUrl, stillUrl } from '../../web/atelier/assets.js';
import type { AvatarSettings, Mood, View } from './types';

const props = withDefaults(defineProps<{
  settings: AvatarSettings;
  name: string;
  view: View;
  mood: Mood;
  active?: boolean;
  retry?: number;
}>(), { active: true, retry: 0 });
const emit = defineEmits<{ greet: []; unavailable: [] }>();
const host = ref<HTMLElement>();
const failed = ref(false);
const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
const reducedMotion = ref(motionPreference.matches);
const settings = computed(() => ({ ...props.settings, motion: props.settings.motion && !reducedMotion.value }));
const look = computed(() => settings.value.look ?? settings.value.id);
const animated = computed(() => isAnimatedLook(look.value));
const wantsModel = computed(() => props.view === '3d' && animated.value);
const spriteMood = ref<Mood>(props.mood);
const failedSources = ref(new Set<string>());
const imageSrc = computed(() => {
  const still = stillUrl(look.value);
  const choices = animated.value && settings.value.motion
    ? [actionUrl(look.value, spriteMood.value), still, portraitUrl(look.value)]
    : [still, portraitUrl(look.value)];
  return choices.find((source) => !failedSources.value.has(source));
});
type Rig = ReturnType<typeof import('../../web/atelier/avatar3d.js').createAvatar>;
let rig: Rig | undefined;
let canvas: HTMLCanvasElement | null = null;
let version = 0;
let press: { x: number; y: number; id: number } | null = null;

function destroy() {
  canvas?.removeEventListener('webglcontextlost', unavailable);
  canvas = null;
  rig?.destroy();
  rig = undefined;
}

function unavailable() {
  destroy();
  failed.value = true;
  emit('unavailable');
}

function updateMotionPreference(event: MediaQueryListEvent) {
  reducedMotion.value = event.matches;
}

function imageFailed(event: Event) {
  failedSources.value.add((event.currentTarget as HTMLImageElement).src);
}

motionPreference.addEventListener('change', updateMotionPreference);
watch(() => props.mood, (mood, _, cleanup) => {
  spriteMood.value = mood;
  if (mood === 'wave' || mood === 'point' || mood === 'happy' || mood === 'warm') {
    const timer = setTimeout(() => { spriteMood.value = 'idle'; }, actionDuration(mood));
    cleanup(() => clearTimeout(timer));
  }
}, { immediate: true });

watch([() => props.retry, look], () => { failed.value = false; });
watch([() => props.active, wantsModel, settings, host, failed], async () => {
  const revision = ++version;
  if (!props.active || !wantsModel.value || !host.value || failed.value) {
    destroy();
    return;
  }
  try {
    if (rig) {
      rig.update(settings.value);
    } else {
      const { createAvatar } = await import('../../web/atelier/avatar3d.js');
      if (revision !== version || !host.value) return;
      rig = createAvatar(host.value, settings.value);
      canvas = host.value.querySelector('canvas');
      canvas?.addEventListener('webglcontextlost', unavailable);
    }
    rig.setMood(props.mood);
  } catch {
    if (revision === version) unavailable();
  }
}, { immediate: true, flush: 'post', deep: true });

watch(() => props.mood, (mood) => rig?.setMood(mood));

function down(event: PointerEvent) {
  if (event.isPrimary && event.button === 0) press = { x: event.clientX, y: event.clientY, id: event.pointerId };
}

function up(event: PointerEvent) {
  if (press?.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) < 7) emit('greet');
  press = null;
}

onBeforeUnmount(() => {
  ++version;
  motionPreference.removeEventListener('change', updateMotionPreference);
  destroy();
});
</script>

<template>
  <div v-if="active" class="avatar" @pointerdown="down" @pointerup="up"
    @pointercancel="press = null" @keydown.enter.prevent="emit('greet')" @keydown.space.prevent="emit('greet')">
    <div v-if="wantsModel && !failed" ref="host" class="avatar__canvas"></div>
    <img v-else-if="imageSrc" :key="imageSrc" class="avatar__portrait" :src="imageSrc" :alt="name" :aria-label="name"
      tabindex="0" draggable="false" @error="imageFailed">
  </div>
</template>

<style scoped>
.avatar { width: 100%; height: 100%; position: relative; }
.avatar__canvas, .avatar__portrait { position: absolute; inset: 0; }
.avatar__portrait { width: 100%; height: 100%; object-fit: contain; object-position: center bottom; }
</style>
