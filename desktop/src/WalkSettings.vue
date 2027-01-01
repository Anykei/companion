<script setup lang="ts">
import { computed, reactive } from 'vue';
import type { Diagnostics, OverlaySpace, Profile, ProfilePatch } from './types';

const props = defineProps<{ profile: Profile; diagnostics?: Diagnostics; space?: OverlaySpace; busy: boolean;
  desktopActive: boolean; initiativeReason?: string }>();
const emit = defineEmits<{ pin: []; save: [ProfilePatch]; refresh: [] }>();
const obstacle = reactive({ x: 0, y: 0, width: 120, height: 100 });
const obstacles = computed(() => props.profile.walk_obstacles ?? []);
const firstChoice = computed(() => props.profile.desktop_initiative === null);
const initiativeEnabled = computed(() => !firstChoice.value && props.profile.desktop_initiative !== false);
const desktopUnavailable = computed(() => props.diagnostics?.overlay?.selective_input === 'unavailable'
  || props.diagnostics?.overlay?.selective_input === 'unverified');
const desktopRestriction = computed(() => {
  const overlay = props.diagnostics?.overlay;
  if (!desktopUnavailable.value || !overlay) return '';
  const configured = (capability: string) => capability === 'supported' || capability === 'configured';
  const observe = configured(overlay.topmost) && configured(overlay.click_through) && configured(overlay.transparency);
  return observe ? 'В этом сеансе доступно сквозное наблюдение.' : overlay.detail || 'В этом сеансе доступна панель.';
});
const movementRestriction = computed(() => {
  if (!props.profile.walk_auto || desktopUnavailable.value) return '';
  if (props.profile.walk_pinned) return 'Чтобы Йоруичи могла ходить сама, выключи «Закрепить здесь».';
  if (props.profile.framing !== 'full') return 'Для самостоятельных перемещений выбери вид в полный рост.';
  if (!props.space) return 'Открой режим «Рабочий стол», чтобы проверить доступность перемещений.';
  if (!props.space.walk_admitted_looks?.includes(props.profile.look ?? props.profile.id)) {
    if (props.profile.look === 'yoruichi_cat') return 'Ходьба кошки станет доступна после исправления опоры лап. Занятия и сон доступны отдельно.';
    return 'Самостоятельные перемещения этого облика пока недоступны на этом устройстве.';
  }
  return '';
});

const mayPin = computed(() => Boolean(props.diagnostics?.overlay?.can_pin)
  || (props.desktopActive && props.diagnostics?.overlay?.selective_input === 'configured')
  || (props.profile.walk_pinned && props.diagnostics?.overlay?.selective_input === 'supported'));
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

type InitiativeChoice = 'walk_auto' | 'idle_activities' | 'idle_sleep' | 'overlay_attention';
function toggleInitiative(event: Event) {
  (event.target as HTMLInputElement).checked = initiativeEnabled.value;
  emit('save', { desktop_initiative: !initiativeEnabled.value });
}

function setInitiativeChoice(key: InitiativeChoice, event: Event) {
  const input = event.target as HTMLInputElement;
  const checked = input.checked;
  input.checked = props.profile[key] === true;
  emit('save', firstChoice.value && checked ? { desktop_initiative: true, [key]: checked } : { [key]: checked });
}
</script>

<template>
  <section class="settings-group" aria-labelledby="walk-heading">
    <h3 id="walk-heading">Рабочий стол</h3>
    <p v-if="desktopRestriction" class="subtle" role="status">{{ desktopRestriction }}</p>
    <div v-if="firstChoice" class="inline-controls">
      <p class="subtle">Выбери, что разрешить героине в свободное время. Первое разрешение включает самостоятельность.</p>
      <button class="quiet" type="button" :disabled="busy" @click="emit('save', { desktop_initiative: false })">Оставить выключенной</button>
    </div>
    <label class="switch-field"><span>Самостоятельность</span>
      <input type="checkbox" role="switch" :checked="initiativeEnabled" :disabled="busy" @change="toggleInitiative" />
    </label>
    <p v-if="initiativeReason && !desktopRestriction && !firstChoice" class="subtle" role="status">{{ initiativeReason }}</p>
    <label class="switch-field"><span>Самостоятельные перемещения</span>
      <input type="checkbox" role="switch" :checked="profile.walk_auto" :disabled="busy"
        @change="setInitiativeChoice('walk_auto', $event)" />
    </label>
    <p v-if="movementRestriction" class="subtle" role="status">{{ movementRestriction }}</p>
    <label class="switch-field"><span>Занятия на месте</span>
      <input type="checkbox" role="switch" :checked="profile.idle_activities" :disabled="busy"
        @change="setInitiativeChoice('idle_activities', $event)" />
    </label>
    <label class="switch-field"><span>Дремать в покое</span>
      <input type="checkbox" role="switch" :checked="profile.idle_sleep" :disabled="busy"
        @change="setInitiativeChoice('idle_sleep', $event)" />
    </label>
    <p v-if="!desktopUnavailable && (profile.idle_activities || profile.idle_sleep)" class="subtle">
      {{ profile.framing !== 'full' ? 'Для занятий и сна выбери вид в полный рост.'
        : 'Через 1–3 минуты покоя Йоруичи может заняться чем-нибудь на месте, даже если закреплена.' }}
    </p>
    <label class="switch-field"><span>Замечать курсор</span>
      <input type="checkbox" role="switch" :checked="profile.overlay_attention === true" :disabled="busy || attentionUnavailable"
        @change="setInitiativeChoice('overlay_attention', $event)" />
    </label>
    <p v-if="attentionUnavailable && !desktopUnavailable" class="subtle">В этой системе внимание к курсору недоступно.</p>
    <label class="switch-field"><span>Закрепить здесь</span>
      <input type="checkbox" role="switch" :checked="profile.walk_pinned" :disabled="busy || !mayPin"
        @change="($event.target as HTMLInputElement).checked = Boolean(profile.walk_pinned); emit('pin')" />
    </label>
    <p v-if="!mayPin && !desktopRestriction" class="subtle">Фиксация доступна в режиме «Рабочий стол».</p>
    <label class="switch-field"><span>Касания на рабочем столе</span>
      <input type="checkbox" role="switch" :checked="profile.overlay_touch" :disabled="busy"
        @change="emit('save', { overlay_touch: ($event.target as HTMLInputElement).checked })" />
    </label>
    <label class="switch-field"><span>Перенос за силуэт</span>
      <input type="checkbox" role="switch" :checked="profile.overlay_drag !== false" :disabled="busy"
        @change="emit('save', { overlay_drag: ($event.target as HTMLInputElement).checked })" />
    </label>
    <p v-if="!desktopUnavailable && (profile.overlay_touch || profile.overlay_drag !== false)" class="subtle">
      Для переноса потяни за одежду. Чтобы погладить, задержи нажатие на волосах и проведи туда и обратно.
    </p>
    <details>
      <summary>Запретные зоны для перемещений</summary>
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
