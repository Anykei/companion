<script setup lang="ts">
import { invoke } from '@tauri-apps/api/core';
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Avatar from './Avatar.vue';
import { ipc } from './ipc';
import type { Mode, OverlayState } from './types';
import type { Silhouette } from './silhouette';
import { useOverlayAttention } from './useOverlayAttention';
import { useOverlayWalk } from './useOverlayWalk';

const state = ref<OverlayState>();
const mode = ref<Mode>('panel');
const visible = ref(document.visibilityState === 'visible');
const revision = ref<number>();
const avatar = ref<InstanceType<typeof Avatar>>();
const walk = useOverlayWalk(state, mode, visible, revision, (clip) => avatar.value?.prepareReaction(clip) ?? Promise.resolve(false));
const attention = useOverlayAttention(state, mode, visible, revision, walk.attend, walk.attentionBlocked,
  { tracking: walk.edgeSeated, update: walk.edgeSector });
let disposed = false;
let receivedState = false;
let receivedMode = false;
const listeners: Array<() => void> = [];
let lastShown: Silhouette | undefined;
let anchorKey = '';
let anchorInFlight = '';

function nativeRevision(next?: number) {
  if (next !== undefined && (revision.value === undefined || next > revision.value)) revision.value = next;
}

function render(next: OverlayState) {
  state.value = next;
  nativeRevision(next.revision);
  if (!receivedMode && next.mode) mode.value = next.mode;
}

function published(next: OverlayState) { receivedState = true; render(next); }
function visibility() { visible.value = document.visibilityState === 'visible'; }

watch([mode, visible, () => state.value?.avatar.id, () => state.value?.avatar.look,
  () => state.value?.avatar.framing, () => state.value?.scale, () => state.value?.animation?.epoch, revision], () => {
  anchorKey = '';
  anchorInFlight = '';
  lastShown = undefined;
  void nextTick(() => avatar.value?.replayStill());
});

function sendAnchor() {
  const scene = state.value;
  if (!scene || !lastShown || !visible.value || (mode.value !== 'desktop' && mode.value !== 'observe')) return;
  const { speech, face, faceBounds } = lastShown;
  const anchor = { profileId: scene.avatar.id, sceneEpoch: scene.animation?.epoch ?? 0, speech, face, faceBounds,
    revision: revision.value,
    carrying: mode.value === 'desktop' && walk.isCarrying() };
  const key = JSON.stringify(anchor);
  if (key === anchorKey || key === anchorInFlight) return;
  anchorInFlight = key;
  void ipc.presentUtteranceAnchor(anchor).then(() => {
    if (anchorInFlight === key) anchorKey = key;
  }).catch(() => undefined).finally(() => {
    if (anchorInFlight === key) anchorInFlight = '';
  });
}

watch(walk.isCarrying, sendAnchor);

function presented(shown: Silhouette) {
  lastShown = shown;
  walk.present(shown);
  attention.present(shown);
  sendAnchor();
}

function hitAt(x: number, y: number) {
  return avatar.value?.silhouetteHit(x, y);
}

function press(event: PointerEvent) {
  walk.press(event, hitAt(event.clientX, event.clientY));
}

function move(event: PointerEvent) {
  walk.move(event, hitAt(event.clientX, event.clientY), hitAt);
  sendAnchor();
}

function release(event: PointerEvent, cancelled = false) {
  void walk.release(event, cancelled, hitAt(event.clientX, event.clientY));
  sendAnchor();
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
      nativeRevision(event.revision);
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
    @pointerdown="press" @pointermove="move" @pointerup="release($event)"
    @pointercancel="release($event, true)" @lostpointercapture="release($event, true)"
    @contextmenu.prevent="popup">
    <div class="overlay-stage">
      <Avatar ref="avatar" :settings="state.avatar" :name="state.name" view="2d" :mood="state.mood"
        :animation="walk.localAnimation.value ?? state.animation" :effects="false"
        :native-silhouette="mode === 'desktop'" :frame-override="mode === 'desktop' ? walk.sample : undefined"
        overlay-geometry @present="presented" />
    </div>
  </main>
</template>

<style>
:root, body, #app, .overlay { margin: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; }
.overlay { position: relative; pointer-events: none; }
.overlay--desktop { pointer-events: auto; touch-action: none; user-select: none; }
.overlay-stage { position: absolute; inset: 0; }
</style>
