import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { onBeforeUnmount, onMounted, watch } from 'vue';
import type { Ref } from 'vue';
import type { LookDirection } from './director';
import type { Silhouette } from './silhouette';
import type { Mode, OverlayState, ScreenPoint } from './types';

type Notice = {
  direction: LookDirection | null;
  sector?: boolean;
  generation: number;
  sceneEpoch: number;
  revision: number;
};

let lastGeneration = 0;

function nextGeneration() {
  lastGeneration = Math.max(lastGeneration + 1, Date.now() * 1000);
  return lastGeneration;
}

export function useOverlayAttention(state: Ref<OverlayState | undefined>, mode: Ref<Mode>, visible: Ref<boolean>,
  revision: Readonly<Ref<number | undefined>>, attend: (direction: LookDirection) => boolean,
  blocked?: Readonly<Ref<boolean>>, seat?: { tracking: Readonly<Ref<boolean>>; update(direction?: LookDirection): void }) {
  let face: ScreenPoint | undefined;
  let generation = 0;
  let key = '';
  let ready = false;
  let disposed = false;
  let listening: (() => void) | undefined;
  let requested = false;
  const sceneEpoch = () => state.value?.animation?.epoch ?? 0;
  const enabled = () => {
    const settings = state.value?.walk;
    return mode.value === 'desktop' && visible.value && revision.value !== undefined
      && settings?.attention === true && (settings.initiative === 'rare' || settings.initiative === 'event');
  };
  const suspended = () => Boolean(blocked?.value || state.value?.walk?.busy || state.value?.walk?.quiet
    || state.value?.walk?.reduced);

  function update() {
    if (!ready) return;
    const point = enabled() && !disposed ? face : undefined;
    if (!point && !requested) return;
    const stamp = { sceneEpoch: sceneEpoch(), revision: revision.value ?? 0, face: point,
      scale: state.value?.scale ?? 1, suspended: suspended(), trackSector: seat?.tracking.value === true };
    const proposed = JSON.stringify(stamp);
    if (proposed === key) return;
    key = proposed;
    requested = Boolean(point);
    generation = nextGeneration();
    void invoke<void>('set_cursor_attention', { request: { ...stamp, generation } }).catch(() => undefined);
  }

  watch([mode, visible, sceneEpoch, revision, () => state.value?.avatar.look,
    () => state.value?.avatar.framing, () => state.value?.scale], () => {
    face = undefined;
    update();
  }, { flush: 'sync' });
  watch(enabled, (active) => {
    if (!active) seat?.update();
    update();
  }, { flush: 'sync' });
  watch(suspended, () => { if (suspended()) seat?.update(); update(); }, { flush: 'sync' });
  if (seat) watch(seat.tracking, () => { seat.update(); update(); }, { flush: 'sync' });

  onMounted(() => {
    void listen<Notice>('companion://cursor-attention', ({ payload }) => {
      if (!disposed && enabled() && !suspended() && payload.generation === generation
          && payload.sceneEpoch === sceneEpoch() && payload.revision === revision.value) {
        if (payload.sector) seat?.update(payload.direction ?? undefined);
        else if (payload.direction) {
          if (seat?.tracking.value) seat.update(payload.direction);
          attend(payload.direction);
        }
      }
    }, { target: 'overlay' }).then((stop) => {
      if (disposed) { stop(); return; }
      listening = stop;
      ready = true;
      update();
    }).catch(() => undefined);
  });
  onBeforeUnmount(() => {
    disposed = true;
    update();
    listening?.();
  });

  function present(shown: Silhouette) {
    if (suspended()) return;
    const next = shown.face;
    if (next && face && Math.hypot(next.x - face.x, next.y - face.y) < 4) return;
    face = next;
    update();
  }

  return { present };
}
