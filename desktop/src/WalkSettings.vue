<script setup lang="ts">
import { computed, reactive } from 'vue';
import type { Diagnostics, OverlaySpace, Profile, ProfilePatch, WalkAction, WalkWeights } from './types';

const props = defineProps<{ profile: Profile; diagnostics?: Diagnostics; space?: OverlaySpace; busy: boolean;
  desktopActive: boolean; initiativeReason?: string }>();
const emit = defineEmits<{ action: [WalkAction]; save: [ProfilePatch]; refresh: [] }>();
const obstacle = reactive({ x: 0, y: 0, width: 120, height: 100 });
const obstacles = computed(() => props.profile.walk_obstacles ?? []);
const weights = computed(() => props.profile.walk_weights ?? { idle: 55, activity: 25, walk: 20 });
const restriction = computed(() => {
  const overlay = props.diagnostics?.overlay;
  if (overlay?.selective_input === 'unavailable' || overlay?.selective_input === 'unverified') {
    const configured = (capability: string) => capability === 'supported' || capability === 'configured';
    const observe = configured(overlay.topmost) && configured(overlay.click_through) && configured(overlay.transparency);
    return observe ? 'В этом сеансе доступно сквозное наблюдение.' : overlay.detail || 'В этом сеансе доступна панель.';
  }
  if (props.profile.framing !== 'full') return 'Для прогулки выбери вид в полный рост.';
  if (!props.space) return 'Проверяем доступность прогулки.';
  if (!props.space.walk_admitted_looks?.includes(props.profile.look ?? props.profile.id)) return 'Прогулка этого облика пока недоступна на этой платформе.';
  if (!props.profile.motion) return 'Для прогулки включи анимацию героини.';
  if (props.profile.walk_pinned) return 'Героиня закреплена.';
  return '';
});

const mayPin = computed(() => Boolean(props.diagnostics?.overlay?.can_pin)
  || (props.desktopActive && props.diagnostics?.overlay?.selective_input === 'configured')
  || (props.profile.walk_pinned && props.diagnostics?.overlay?.selective_input === 'supported'));
const desktopUnavailable = computed(() => props.diagnostics?.overlay?.selective_input === 'unavailable'
  || props.diagnostics?.overlay?.selective_input === 'unverified');
const attentionUnavailable = computed(() => desktopUnavailable.value || props.diagnostics?.cursor_attention?.supported === false);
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
    <h3 id="walk-heading">Рабочий стол</h3>
    <p v-if="restriction" class="subtle" role="status">{{ restriction }}</p>
    <div class="inline-controls">
      <button class="quiet" type="button" :disabled="busy || desktopUnavailable || Boolean(initiativeReason)"
        @click="emit('action', 'inspect')">Осмотреться</button>
      <button class="quiet" type="button" :disabled="busy || Boolean(restriction)" @click="emit('action', 'walk')">Прогуляться</button>
      <button class="quiet" type="button" @click="emit('action', 'stop')">Стой</button>
      <button class="quiet" type="button" :disabled="busy || Boolean(restriction)" @click="emit('action', 'home')">Домой</button>
      <button class="quiet" type="button" @click="emit('action', 'corner')">Вернуть в угол</button>
    </div>
    <p v-if="initiativeReason && initiativeReason !== restriction" class="subtle" role="status">{{ initiativeReason }}</p>
    <label class="switch-field"><span>Гулять самостоятельно</span>
      <input type="checkbox" role="switch" :checked="profile.walk_auto" :disabled="busy"
        @change="emit('action', 'auto')" />
    </label>
    <label class="switch-field"><span>Закрепить здесь</span>
      <input type="checkbox" role="switch" :checked="profile.walk_pinned" :disabled="busy || !mayPin"
        @change="($event.target as HTMLInputElement).checked = Boolean(profile.walk_pinned); emit('action', 'pin')" />
    </label>
    <p v-if="!mayPin && !restriction" class="subtle">Чтобы закрепить положение, открой рабочий стол и вызови меню героини.</p>
    <label class="switch-field"><span>Занятия на месте</span>
      <input type="checkbox" role="switch" :checked="profile.idle_activities" :disabled="busy"
        @change="emit('save', { idle_activities: ($event.target as HTMLInputElement).checked })" />
    </label>
    <label class="switch-field"><span>Дремать в покое</span>
      <input type="checkbox" role="switch" :checked="profile.idle_sleep" :disabled="busy"
        @change="emit('save', { idle_sleep: ($event.target as HTMLInputElement).checked })" />
    </label>
    <label class="switch-field"><span>Касания на рабочем столе</span>
      <input type="checkbox" role="switch" :checked="profile.overlay_touch" :disabled="busy"
        @change="emit('save', { overlay_touch: ($event.target as HTMLInputElement).checked })" />
    </label>
    <label class="switch-field"><span>Замечать курсор</span>
      <input type="checkbox" role="switch" :checked="profile.overlay_attention === true" :disabled="busy || attentionUnavailable"
        @change="emit('save', { overlay_attention: ($event.target as HTMLInputElement).checked })" />
    </label>
    <p v-if="attentionUnavailable && !desktopUnavailable" class="subtle">В этой системе внимание к курсору недоступно.</p>
    <label class="switch-field"><span>Перенос за силуэт</span>
      <input type="checkbox" role="switch" :checked="profile.overlay_drag !== false" :disabled="busy"
        @change="emit('save', { overlay_drag: ($event.target as HTMLInputElement).checked })" />
    </label>
    <p v-if="!desktopUnavailable && (profile.overlay_touch || profile.overlay_drag !== false)" class="subtle">
      Для переноса потяни за одежду. Чтобы погладить, задержи нажатие на волосах и проведи туда и обратно.
    </p>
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
