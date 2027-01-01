<script setup lang="ts">
import { invoke } from '@tauri-apps/api/core';
import { onBeforeUnmount, onMounted, ref } from 'vue';
import Avatar from './Avatar.vue';
import { ipc } from './ipc';
import type { Mode, OverlayState } from './types';
import { useOverlayWalk } from './useOverlayWalk';

const state = ref<OverlayState>();
const mode = ref<Mode>('panel');
const visible = ref(document.visibilityState === 'visible');
const avatar = ref<InstanceType<typeof Avatar>>();
const walk = useOverlayWalk(state, mode, visible);
let disposed = false;
let receivedState = false;
let receivedMode = false;
const listeners: Array<() => void> = [];

function render(next: OverlayState) {
  state.value = next;
  if (!receivedMode && next.mode) mode.value = next.mode;
}

function published(next: OverlayState) { receivedState = true; render(next); }
function visibility() { visible.value = document.visibilityState === 'visible'; }

function press(event: PointerEvent) {
  const hit = avatar.value?.silhouetteHit(event.clientX, event.clientY);
  if (hit) walk.press(event, hit);
}

function popup(event: MouseEvent) {
  if (avatar.value?.silhouetteHit(event.clientX, event.clientY)) void walk.menu();
}

onMounted(async () => {
  document.addEventListener('visibilitychange', visibility);
  const subscriptions = await Promise.allSettled([
    ipc.onOverlay(published),
    ipc.onMode('overlay', (event) => {
      receivedMode = true;
      mode.value = event.mode;
    }),
  ]);
  for (const result of subscriptions) {
    if (result.status !== 'fulfilled') continue;
    if (disposed) result.value();
    else listeners.push(result.value);
  }
  if (disposed || subscriptions.some((result) => result.status === 'rejected')) return;
  void ipc.onWalk((action) => void walk.action(action)).then((listener) => {
    if (disposed) listener();
    else listeners.push(listener);
  }).catch(() => undefined);
  try {
    const initial = await ipc.snapshot();
    if (disposed) return;
    if (initial && !receivedState) render(initial);
    await invoke('overlay_ready');
  } catch (error) {
    console.warn('Не удалось подготовить окно наблюдения.', error);
  }
});

onBeforeUnmount(() => {
  disposed = true;
  document.removeEventListener('visibilitychange', visibility);
  for (const stop of listeners) stop();
});
</script>

<template>
  <main v-if="(mode === 'observe' || mode === 'desktop') && visible && state?.avatar" class="overlay"
    :class="{ 'overlay--desktop': mode === 'desktop' }" :inert="mode === 'observe' ? true : undefined"
    @pointerdown="press" @pointermove="walk.move" @pointerup="walk.release($event)"
    @pointercancel="walk.release($event, true)" @lostpointercapture="walk.release($event, true)"
    @contextmenu.prevent="popup">
    <div class="overlay-stage" :style="{ '--avatar-scale': mode === 'desktop' ? Math.min(1, state.scale) : state.scale }">
      <Avatar ref="avatar" :settings="state.avatar" :name="state.name" view="2d" :mood="state.mood"
        :animation="walk.localAnimation.value ?? state.animation" :effects="false"
        :native-silhouette="mode === 'desktop'" :frame-override="mode === 'desktop' ? walk.sample : undefined"
        @present="walk.present" />
    </div>
  </main>
</template>

<style>
:root, body, #app, .overlay { margin: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; }
.overlay { position: relative; pointer-events: none; }
.overlay--desktop { pointer-events: auto; touch-action: none; user-select: none; }
.overlay-stage { position: absolute; inset: 0; transform: scale(var(--avatar-scale, 1)); transform-origin: center bottom; }
</style>
