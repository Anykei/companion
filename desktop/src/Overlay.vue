<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import Avatar from './Avatar.vue';
import { errorText, ipc } from './ipc';
import type { Mode, OverlayState } from './types';

const state = ref<OverlayState>();
const mode = ref<Mode>('observe');
const interactive = ref(false);
const visible = ref(document.visibilityState === 'visible');
const notice = ref('');
let disposed = false;
let receivedState = false;
let receivedMode = false;
const listeners: Array<() => void> = [];

function render(next: OverlayState) {
  state.value = next;
  if (!receivedMode) {
    if (typeof next.interactive === 'boolean') interactive.value = next.interactive;
    if (next.mode) mode.value = next.mode;
  }
}

function published(next: OverlayState) { receivedState = true; render(next); }
function visibility() { visible.value = document.visibilityState === 'visible'; }

async function open() {
  try { await ipc.reopen(); }
  catch (error) { notice.value = errorText(error); }
}

function drag(event: PointerEvent) {
  if (event.button !== 0 || !interactive.value || (event.target as HTMLElement).closest('button')) return;
  void ipc.dragOverlay().catch((error) => { notice.value = errorText(error); });
}

function key(event: KeyboardEvent) {
  if (event.key === 'Escape' && interactive.value) void open();
}

onMounted(async () => {
  document.addEventListener('keydown', key);
  document.addEventListener('visibilitychange', visibility);
  try {
    const subscriptions = await Promise.allSettled([
      ipc.onOverlay(published),
      ipc.onMode('overlay', (event) => {
        receivedMode = true;
        mode.value = event.mode;
        interactive.value = event.interactive;
      }),
    ]);
    for (const result of subscriptions) {
      if (result.status !== 'fulfilled') continue;
      if (disposed) result.value();
      else listeners.push(result.value);
    }
    const initial = await ipc.snapshot();
    if (initial && !disposed && !receivedState) render(initial);
  } catch (error) { notice.value = errorText(error); }
});

onBeforeUnmount(() => {
  disposed = true;
  document.removeEventListener('keydown', key);
  document.removeEventListener('visibilitychange', visibility);
  for (const stop of listeners) stop();
});
</script>

<template>
  <main v-if="mode === 'observe' && visible" class="compact" :class="{ 'compact--interactive': interactive }">
    <header v-if="interactive" class="compact-header" @pointerdown="drag">
      <strong>{{ state?.name ?? 'Companion Lab' }}</strong>
      <button type="button" @click="open">Открыть диалог</button>
    </header>
    <div v-if="state" class="compact-stage" :style="{ '--avatar-scale': state.scale }">
      <Avatar :settings="state.avatar" :name="state.name" :view="state.view" :mood="state.mood" />
    </div>
    <p v-if="state?.text || notice" class="compact-line" role="status">{{ notice || state?.text }}</p>
  </main>
</template>

<style>
:root, body, #app { margin: 0; min-width: 0; height: 100%; overflow: hidden; background: transparent; }
:root { color-scheme: dark; font-family: 'Segoe UI', system-ui, sans-serif; color: #e9f8ef; }
.compact { position: relative; width: 100%; height: 100%; overflow: hidden; }
.compact-stage { position: absolute; inset: 0; transform: scale(var(--avatar-scale, 1)); transform-origin: center bottom; }
.compact--interactive { background: #1c2a2ee8; border-radius: 12px; }
.compact--interactive .compact-stage { inset: 39px 0 0; }
.compact-header { position: relative; z-index: 1; height: 39px; display: flex; gap: 8px; align-items: center; justify-content: space-between; padding: 0 7px; cursor: grab; background: #162426; }
.compact-header strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.compact-header button { color: #d5f8e8; font: inherit; font-size: .74rem; background: #23423c; border: 1px solid #638279; border-radius: 5px; padding: 4px; cursor: pointer; white-space: nowrap; }
.compact-line { position: absolute; bottom: 3px; left: 8px; right: 8px; margin: 0; padding: 5px 7px; border-radius: 7px; background: #142125ec; font-size: .79rem; overflow-wrap: anywhere; }
</style>
