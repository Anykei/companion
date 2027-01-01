<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { clipDuration, geometryAt, loadPack } from '../../web/atelier/packages.js';
import type { AtelierPack, Point } from '../../web/atelier/packages.js';
import type { LookDirection } from './director';
import { createSeatedLook, edgeClips, edgeDrawing, edgeOrigin, edgeTransition } from './edge-attachment';
import type { EdgeDrawing, EdgeLook } from './edge-attachment';
import { chooseLabEdge } from './edge-lab-plan';
import { idleDelay } from './walk-plan';

const looks = { storm: 'Бой', yoruichi: 'Лето', yoruichi_cat: 'Кошка' } as const;
const sectors = { left: 'Слева', right: 'Справа', up: 'Сверху', down: 'Снизу' } as const;
const look = ref<EdgeLook>('storm');
const edgeY = ref(270);
const status = ref('Свободное положение');
const drawing = shallowRef<EdgeDrawing>();
const pack = shallowRef<AtelierPack>();
const scale = 0.36;
const origin = ref<Point>([110, 150]);
const sector = ref<LookDirection>();
const available = ref(true);
const clock = ref(0);
let play: ((time: number) => void) | undefined;
let seated: ReturnType<typeof createSeatedLook> | undefined;
let releaseInterest: (() => void) | undefined;
let request = 0;
const grip: Point = [280, 114];

watch(look, async (id, _, invalidate) => {
  let valid = true;
  invalidate(() => { valid = false; });
  play = undefined;
  seated = undefined;
  releaseInterest = undefined;
  drawing.value = undefined;
  pack.value = undefined;
  sector.value = undefined;
  status.value = 'Свободное положение';
  const result = await loadPack(id, 'yoruichi');
  if (valid && result) {
    pack.value = result;
    const view = result.views.full;
    const clips = view && edgeClips(view, id);
    const start = clips && geometryAt(view, clips.seat.in, 0).anchors.seat;
    if (start) origin.value = edgeOrigin([280, edgeY.value], [0, 0], start, scale);
  }
}, { immediate: true });

function display(next: EdgeDrawing | undefined, targetY = edgeY.value) {
  if (!next) return;
  const point: Point = next.support === 'seat' ? [280, targetY] : grip;
  drawing.value = next;
  origin.value = edgeOrigin(point, [0, 0], next.anchor, scale);
}

function transition(enter: boolean) {
  const view = pack.value?.views.full;
  const clips = view && edgeClips(view, look.value);
  if (!view || !clips || (enter && (seated || !available.value)) || (!enter && !seated)) return;
  if (!enter && releaseInterest) { releaseInterest(); return; }
  seated?.cancel();
  seated = undefined;
  const plan = edgeTransition(view, clips, enter ? 'carry_to_edge' : 'edge_to_carry');
  if (!plan) { play = undefined; status.value = 'Нельзя согласовать опоры перехода'; return; }
  const start = performance.now();
  status.value = enter ? 'Посадка' : 'Снятие';
  play = (time) => {
    display(plan.sample(time - start));
    if (time - start < plan.duration) return;
    if (!enter) {
      status.value = 'В руках';
      play = undefined;
      return;
    }
    status.value = 'На кромке';
    seated = createSeatedLook(view, clips, time);
    play = (at) => {
      display(seated?.sample(at, sector.value, true, true));
      status.value = seated?.reason() || 'На кромке';
    };
  };
}

function decide() {
  const view = pack.value?.views.full;
  const clips = view && edgeClips(view, look.value);
  const start = clips && geometryAt(view, clips.seat.in, 0).anchors.seat;
  const deadline = clock.value + idleDelay(() => 0.5);
  clock.value = deadline;
  const aligned = Boolean(start && Math.hypot(origin.value[0] + start[0] * scale - 280,
    origin.value[1] + start[1] * scale - edgeY.value) <= 2);
  const chosen = chooseLabEdge({
    mode: 'desktop', visible: true, interactive: true, unlocked: true, initiativeAllowed: true,
    busy: Boolean(play), gameActive: false, reduced: false, quiet: false, pose: seated ? 'edge' : 'neutral',
    framing: 'full', look: look.value, tone: 'balanced', mood: 'steady', epoch: 0,
    walk_auto: false, walk_pinned: false, idle_activities: true, idle_sleep: false,
    walk_weights: { idle: 55, activity: 25, walk: 20 }, recent: [], visited: [], plans: [], lastMoved: false,
  }, { available: available.value, aligned }, clock.value, deadline, () => 0.9);
  if (!chosen || !view || !clips) {
    if (!play) status.value = 'Кромка недоступна, героиня остаётся на месте';
    return;
  }
  const targetY = edgeY.value;
  const enter = clips.seat.in;
  const begun = performance.now();
  const duration = clipDuration(enter);
  status.value = 'Самостоятельный выбор кромки';
  releaseInterest = () => {
    releaseInterest = undefined;
    seated?.cancel();
    const exiting = performance.now();
    const elapsed = Math.min(duration, exiting - begun);
    const exit = seated ? clips.seat.out : enter;
    const exitDuration = seated ? clipDuration(exit) : elapsed;
    const reverse = !seated;
    seated = undefined;
    status.value = 'Освобождение кромки';
    play = (time) => {
      const offset = Math.min(exitDuration, time - exiting);
      display(edgeDrawing(view, exit, Math.max(0, (reverse ? elapsed - offset : offset) - 0.001), 'seat'), targetY);
      if (offset >= exitDuration) {
        drawing.value = undefined;
        play = undefined;
        status.value = 'Свободное положение';
      }
    };
  };
  play = (time) => {
    if (time - begun < duration) {
      display(edgeDrawing(view, enter, time - begun, 'seat'), targetY);
      return;
    }
    status.value = 'На кромке после самостоятельного выбора';
    seated = createSeatedLook(view, clips, time);
    play = (at) => {
      display(seated?.sample(at, sector.value, true, true), targetY);
      status.value = seated?.reason() || 'На кромке после самостоятельного выбора';
    };
  };
}

watch([available, edgeY], () => {
  if (releaseInterest) releaseInterest();
  else if (!available.value && seated) transition(false);
}, { flush: 'sync' });

function direct(direction: LookDirection) {
  sector.value = direction;
  seated?.request(direction, performance.now());
}

function tick(time: number) {
  play?.(time);
  request = requestAnimationFrame(tick);
}

onMounted(() => { request = requestAnimationFrame(tick); });
onBeforeUnmount(() => { cancelAnimationFrame(request); });
</script>

<template>
  <main class="lab">
    <h1>Проверка посадки Йоруичи</h1>
    <div class="controls">
      <label>Облик <select v-model="look"><option v-for="(name, id) in looks" :key="id" :value="id">{{ name }}</option></select></label>
      <label>Высота кромки <input v-model.number="edgeY" type="range" min="220" max="315"></label>
      <button type="button" @click="transition(true)">Посадить</button>
      <button type="button" @click="transition(false)">Снять</button>
    </div>
    <div class="controls" aria-label="Сектор курсора">
      <button v-for="(name, direction) in sectors" :key="direction" type="button" @click="direct(direction)">{{ name }}</button>
      <button type="button" @click="sector = undefined">Увести курсор</button>
    </div>
    <div class="controls">
      <label><input v-model="available" type="checkbox"> Доступная кромка</label>
      <button type="button" @click="decide">Следующий интервал покоя</button>
      <output>{{ Math.round(clock / 1000) }} с виртуального времени</output>
    </div>
    <div class="scene">
      <span v-if="available" class="edge" :style="{ top: `${edgeY}px` }" />
      <img v-if="pack?.views.full" :src="pack.url(drawing?.frame.path ?? pack.views.full.still)" :alt="looks[look]"
        :style="{ left: `${origin[0]}px`, top: `${origin[1]}px`, width: `${pack.views.full.size[0] * scale}px` }">
    </div>
    <dl>
      <dt>Клип</dt><dd data-test="edge-clip">{{ drawing ? [drawing.clip.action, drawing.clip.variant, drawing.clip.phase].join('/') : 'still' }}</dd>
      <dt>Время</dt><dd>{{ Math.round(drawing?.offsetMs ?? 0) }} мс</dd>
      <dt>Опора</dt><dd>{{ drawing?.support ?? 'пол' }}</dd>
      <dt>Состояние</dt><dd>{{ status }}</dd>
      <dt>Записей «Дома»</dt><dd>0</dd>
    </dl>
  </main>
</template>

<style scoped>
.lab { margin: 24px auto; max-width: 760px; padding: 0 16px; }
.controls { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-block: 12px; }
.scene { position: relative; min-height: 390px; overflow: hidden; border: 1px solid currentColor; }
.scene img, .edge { position: absolute; }
.edge { width: 100%; border-top: 2px solid #73d5ad; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; }
dd { margin: 0; }
</style>
