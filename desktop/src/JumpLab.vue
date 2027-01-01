<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';

type Delivery = { clip: { source: { frames: [string, number][] } }; events: Record<string, number> };
const looks = { storm: 'Бой', yoruichi: 'Лето', yoruichi_cat: 'Кошка' };
const variants = ['ground_to_edge_left', 'ground_to_edge_right', 'ground_to_edge_up',
  'edge_to_edge_left', 'edge_to_edge_right', 'edge_to_edge_up', 'edge_to_edge_down',
  'edge_to_ground_left', 'edge_to_ground_right', 'edge_to_ground_down'];
const look = ref<keyof typeof looks>('storm');
const variant = ref(variants[0]);
const delivery = ref<Delivery>();
const frame = ref(0);
const playing = ref(false);
const error = ref('');
let timer: ReturnType<typeof setTimeout> | undefined;
let revision = 0;
const frames = computed(() => delivery.value?.clip.source.frames ?? []);
const image = computed(() => frames.value[frame.value]?.[0]);
const imageUrl = computed(() => image.value ? `/art-j/looks/${look.value}/${image.value}` : '');
const elapsed = computed(() => frames.value.slice(0, frame.value).reduce((sum, item) => sum + item[1], 0));

function stop() { playing.value = false; clearTimeout(timer); }
function tick() {
  if (!playing.value || !frames.value.length) return;
  timer = setTimeout(() => { frame.value = (frame.value + 1) % frames.value.length; tick(); }, frames.value[frame.value][1]);
}
function play() { if (playing.value) stop(); else { playing.value = true; tick(); } }
watch([look, variant], async () => {
  stop(); frame.value = 0; delivery.value = undefined; error.value = '';
  const current = ++revision;
  try {
    const response = await fetch(`/art-j/jumps/${look.value}/${variant.value}.json`);
    if (!response.ok) throw new Error('Нет проверенной локальной поставки');
    const data = await response.json() as Delivery;
    if (revision === current) delivery.value = data;
  } catch { if (revision === current) error.value = 'Не удалось открыть поставку в artifacts/art-j-preview.'; }
}, { immediate: true });
onBeforeUnmount(stop);
</script>

<template>
  <main class="jump-lab">
    <h1>ART-J · просмотр кадров</h1>
    <p>Только разработка: кадры без перемещения окна или проверки безопасной траектории.</p>
    <div class="controls">
      <label>Облик <select v-model="look"><option v-for="(name, id) in looks" :key="id" :value="id">{{ name }}</option></select></label>
      <label>Последовательность <select v-model="variant"><option v-for="item in variants" :key="item" :value="item">{{ item }}</option></select></label>
      <button type="button" :disabled="!frames.length" @click="play">{{ playing ? 'Пауза' : 'Воспроизвести' }}</button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <template v-if="frames.length">
      <label>Кадр {{ frame + 1 }} / {{ frames.length }} · {{ elapsed }} мс
        <input v-model.number="frame" type="range" min="0" :max="frames.length - 1" @input="stop">
      </label>
      <div class="stage"><img :src="imageUrl" :alt="`${looks[look]}, кадр ${frame + 1}`"></div>
      <p>{{ image }} · длительность {{ frames[frame][1] }} мс</p>
    </template>
  </main>
</template>

<style scoped>
.jump-lab { padding: 20px; display: grid; gap: 12px; max-width: 900px; }
.controls { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; }
label { display: grid; gap: 4px; }
.stage { height: min(65vh, 650px); background: #394750; overflow: hidden; }
.stage img { display: block; height: 100%; max-width: 100%; object-fit: contain; }
</style>
