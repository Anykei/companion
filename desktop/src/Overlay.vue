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
watch(walk.lifeEvent, event => {
  if (event) void invoke('report_desktop_life', { event: { ...event, elapsed_ms: Math.round(performance.now()) } })
    .catch(() => undefined);
}, { flush: 'sync' });
const attention = useOverlayAttention(state, mode, visible, revision, walk.attend, walk.attentionBlocked,
  { tracking: walk.edgeSeated, update: walk.edgeSector });
let disposed = false;
let receivedState = false;
let receivedMode = false;
const listeners: Array<() => void> = [];
let lastShown: Silhouette | undefined;
let anchorKey = '';
let anchorInFlight = '';
let suppressContext = false;
let overAvatar = false;
let hoverTimer: ReturnType<typeof setTimeout> | undefined;
let hintTimer: ReturnType<typeof setTimeout> | undefined;
const hintKey = 'companion-desktop-question-hint';
let hinted = localStorage.getItem(hintKey) === 'shown';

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
  if (!hinted && hintTimer === undefined && actionsAvailable()) {
    hintTimer = setTimeout(async () => {
      hintTimer = undefined;
      if (!actionsAvailable() || overAvatar || walk.pointerBusy()) return;
      hinted = true;
      if (await ipc.walkActions(true).catch(() => false)) {
        localStorage.setItem(hintKey, 'shown');
        hintTimer = setTimeout(() => {
          hintTimer = undefined;
          if (!overAvatar) void ipc.walkActions(false).catch(() => undefined);
        }, 1200);
      }
    }, 750);
  }
}

function hitAt(x: number, y: number) {
  return avatar.value?.silhouetteHit(x, y);
}

function actionsAvailable() {
  return mode.value === 'desktop' && visible.value && state.value?.actions_suppressed !== true;
}

function resetHover() {
  clearTimeout(hoverTimer);
  hoverTimer = undefined;
  overAvatar = false;
}

function leaveAvatar(immediate = false) {
  if (!overAvatar && !immediate) return;
  resetHover();
  void ipc.walkActions(false, immediate).catch(() => undefined);
}

function hoverAvatar() {
  if (overAvatar) return;
  overAvatar = true;
  hoverTimer = setTimeout(() => {
    hoverTimer = undefined;
    if (actionsAvailable() && overAvatar && !walk.pointerBusy()) void ipc.walkActions(true).catch(() => undefined);
  }, 400);
}

function press(event: PointerEvent) {
  if (event.button === 2) {
    suppressContext = walk.pointerBusy() || Boolean(event.buttons & 1);
    return;
  }
  leaveAvatar(true);
  walk.press(event, hitAt(event.clientX, event.clientY));
}

function move(event: PointerEvent) {
  const hit = hitAt(event.clientX, event.clientY);
  if (hit && !event.buttons && !walk.pointerBusy() && actionsAvailable()) hoverAvatar();
  else leaveAvatar();
  walk.move(event, hit, hitAt);
  sendAnchor();
}

function release(event: PointerEvent, cancelled = false) {
  void walk.release(event, cancelled, hitAt(event.clientX, event.clientY));
  sendAnchor();
}

function popup(event: MouseEvent) {
  const blocked = suppressContext || Boolean(event.buttons & 1) || walk.pointerBusy();
  suppressContext = false;
  if (!blocked && avatar.value?.silhouetteHit(event.clientX, event.clientY)) {
    clearTimeout(hoverTimer);
    overAvatar = true;
    void walk.menu();
  }
}

watch([mode, visible, () => state.value?.actions_suppressed], () => {
  if (!actionsAvailable()) leaveAvatar(true);
});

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
  resetHover();
  clearTimeout(hintTimer);
  document.removeEventListener('visibilitychange', visibility);
  for (const stop of listeners) stop();
});
</script>

<template>
  <main v-if="(mode === 'observe' || mode === 'desktop') && visible && state?.avatar" class="overlay"
    :class="{ 'overlay--desktop': mode === 'desktop' }" :inert="mode === 'observe' ? true : undefined"
    :data-life-state="walk.lifeEvent.value?.phase" :data-life-action="walk.lifeEvent.value?.action"
    @pointerdown="press" @pointermove="move" @pointerleave="leaveAvatar()" @pointerup="release($event)"
    @pointercancel="release($event, true)" @lostpointercapture="release($event, true)"
    @contextmenu.prevent="popup">
    <div class="overlay-stage">
      <Avatar ref="avatar" :settings="state.avatar" :name="state.name" view="2d" :mood="state.mood"
        :animation="walk.localAnimation.value ?? state.animation" :effects="false"
        :native-silhouette="mode === 'desktop'" :frame-override="mode === 'desktop' ? walk.sample : undefined"
        overlay-geometry @present="presented" />
    </div>
    <span v-if="walk.edgePreview.value" class="edge-preview" aria-hidden="true"
      :style="{ left: `${walk.edgePreview.value.x}px`, top: `${walk.edgePreview.value.y}px` }" />
    <p v-if="walk.edgeNotice.value" class="edge-notice" role="status">{{ walk.edgeNotice.value }}</p>
  </main>
</template>

<style>
:root, body, #app, .overlay { margin: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; }
.overlay { position: relative; pointer-events: none; }
.overlay--desktop { pointer-events: auto; touch-action: none; user-select: none; }
.overlay-stage { position: absolute; inset: 0; }
.edge-preview { position: absolute; width: 18px; height: 3px; border-radius: 2px; pointer-events: none;
  background: #d7bcff; box-shadow: 0 0 4px #302344; transform: translate(-50%, -50%); }
.edge-notice { position: absolute; inset: auto 8px 8px; width: fit-content; max-width: calc(100% - 16px);
  margin: auto; padding: 5px 9px; border-radius: 8px; pointer-events: none;
  background: #2a2438; color: #fff; font: 13px/1.3 system-ui, sans-serif; }
</style>
