<script setup lang="ts">
import { computed, reactive } from 'vue';
import type { Diagnostics, OverlaySpace, Profile, ProfilePatch, WalkAction, WalkWeights } from './types';

const props = defineProps<{ profile: Profile; diagnostics?: Diagnostics; space?: OverlaySpace; busy: boolean }>();
const emit = defineEmits<{ action: [WalkAction]; save: [ProfilePatch]; refresh: [] }>();
const obstacle = reactive({ x: 0, y: 0, width: 120, height: 100 });
const obstacles = computed(() => props.profile.walk_obstacles ?? []);
const weights = computed(() => props.profile.walk_weights ?? { idle: 55, activity: 25, walk: 20 });
const restriction = computed(() => {
  const support = props.diagnostics?.overlay?.selective_input;
  if (support === 'unavailable' || support === 'unverified') return 'В этом сеансе доступно наблюдение.';
  if (props.profile.look !== 'storm' || props.profile.framing !== 'full') return 'Для прогулки выбери Storm в полный рост.';
  if (!props.profile.motion) return 'Для прогулки включи анимацию героини.';
  if (props.profile.walk_pinned) return 'Героиня закреплена.';
  return '';
});
const obstacleFits = computed(() => {
  const work = props.space?.work;
  return work && obstacles.value.length < 16
    && Object.values(obstacle).every(Number.isFinite)
    && obstacle.x >= work.x && obstacle.y >= work.y && obstacle.width >= 1 && obstacle.height >= 1
    && obstacle.x + obstacle.width <= work.x + work.width && obstacle.y + obstacle.height <= work.y + work.height;
});

function addObstacle() {
  if (!props.space || !obstacleFits.value) return;
  emit('save', { walk_obstacles: [...obstacles.value, { ...obstacle, monitor: props.space.monitor }] });
}

function setWeight(key: keyof WalkWeights, value: number) {
  if (Number.isInteger(value) && value >= 0 && value <= 100) emit('save', { walk_weights: { ...weights.value, [key]: value } });
}
</script>

<template>
  <section class="settings-group" aria-labelledby="walk-heading">
    <h3 id="walk-heading">Прогулки</h3>
    <p v-if="restriction" class="subtle" role="status">{{ restriction }}</p>
    <div class="inline-controls">
      <button class="quiet" type="button" :disabled="busy || Boolean(restriction)" @click="emit('action', 'walk')">Прогуляться</button>
      <button class="quiet" type="button" @click="emit('action', 'stop')">Стой</button>
      <button class="quiet" type="button" :disabled="busy || Boolean(restriction)" @click="emit('action', 'home')">Домой</button>
      <button class="quiet" type="button" @click="emit('action', 'corner')">Вернуть в угол</button>
    </div>
    <label class="switch-field"><span>Гулять самостоятельно</span>
      <input type="checkbox" role="switch" :checked="profile.walk_auto" :disabled="busy"
        @change="emit('action', 'auto')" />
    </label>
    <label class="switch-field"><span>Закрепить здесь</span>
      <input type="checkbox" role="switch" :checked="profile.walk_pinned" :disabled="busy"
        @change="emit('action', 'pin')" />
    </label>
    <label class="switch-field"><span>Касания на рабочем столе</span>
      <input type="checkbox" role="switch" :checked="profile.overlay_touch" :disabled="busy"
        @change="emit('save', { overlay_touch: ($event.target as HTMLInputElement).checked })" />
    </label>
    <label class="switch-field"><span>Перенос за силуэт</span>
      <input type="checkbox" role="switch" :checked="profile.overlay_drag !== false" :disabled="busy"
        @change="emit('save', { overlay_drag: ($event.target as HTMLInputElement).checked })" />
    </label>
    <details>
      <summary>Привычки в покое</summary>
      <div class="field-grid">
        <label v-for="(label, key) in { idle: 'Покой', activity: 'Занятие', walk: 'Прогулка' }" :key="key" class="field">
          {{ label }}
          <input type="number" min="0" max="100" step="1" :value="weights[key]" :disabled="busy"
            @change="setWeight(key, ($event.target as HTMLInputElement).valueAsNumber)" />
        </label>
      </div>
    </details>
    <details>
      <summary>Зоны, свободные от прогулок</summary>
      <button class="quiet" type="button" :disabled="busy" @click="emit('refresh')">Определить монитор</button>
      <div v-if="space" class="field-grid">
        <label v-for="(label, key) in { x: 'От левого края', y: 'От верхнего края', width: 'Ширина', height: 'Высота' }"
          :key="key" class="field">{{ label }}
          <input v-model.number="obstacle[key]" type="number" min="0" step="1" :disabled="busy" />
        </label>
      </div>
      <button v-if="space" type="button" class="quiet" :disabled="busy || !obstacleFits"
        @click="addObstacle">Добавить зону</button>
      <ul v-if="obstacles.length">
        <li v-for="(zone, i) in obstacles" :key="i">
          {{ zone.x }}, {{ zone.y }} · {{ zone.width }} × {{ zone.height }}
          <button type="button" class="quiet" :disabled="busy" :aria-label="`Удалить зону ${i + 1}`"
            @click="emit('save', { walk_obstacles: obstacles.filter((_, n) => n !== i) })">Удалить</button>
        </li>
      </ul>
    </details>
  </section>
</template>
