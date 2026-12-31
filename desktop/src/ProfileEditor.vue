<script setup lang="ts">
import { computed, ref } from 'vue';
import { isAnimatedLook } from '../../web/atelier/assets.js';
import { levels, previewLevel } from './domain';
import type { CharacterLook, Profile } from './types';

const draft = defineModel<Profile>({ required: true });
defineProps<{ busy: boolean; looks?: CharacterLook[] }>();
const emit = defineEmits<{ close: []; save: []; reset: []; greet: [] }>();
const page = ref<'look' | 'voice' | 'bond'>('look');
const palettes = {
  hair: ['Волосы', '#372f40', '#562549', '#ebcca7', '#ad5642', '#7b78a5', '#7594a2'],
  eyes: ['Глаза', '#aa6129', '#9f447c', '#488273', '#3373b5', '#725697', '#454054'],
  outfit: ['Одежда', '#ded9cf', '#754674', '#287465', '#3a4869', '#ac485f', '#2f2c3b'],
};
const accessories = { nika: 'Очки в тонкой оправе', rin: 'Игровые наушники', mira: 'Золотые серьги', yoruichi: '', blair: '' };
const look = computed({
  get: () => draft.value.look ?? draft.value.id,
  set: (value: string) => { draft.value.look = value; },
});
const animated = computed(() => isAnimatedLook(look.value));
</script>

<template>
  <section class="workspace" aria-labelledby="profile-heading">
    <header class="workspace-head">
      <h2 id="profile-heading">Настройки героини</h2>
      <button class="quiet icon-button" type="button" aria-label="Закрыть настройки героини" :disabled="busy" @click="emit('close')">×</button>
    </header>
    <div class="tabs" role="group" aria-label="Разделы настроек героини">
      <button type="button" :aria-pressed="page === 'look'" @click="page = 'look'">Внешность</button>
      <button type="button" :aria-pressed="page === 'voice'" @click="page = 'voice'">Общение</button>
      <button type="button" :aria-pressed="page === 'bond'" @click="page = 'bond'">Взаимность</button>
    </div>
    <div class="workspace-body settings-body">
      <template v-if="page === 'look'">
        <label v-if="looks && looks.length > 1" class="field">Облик
          <select v-model="look">
            <option v-for="choice in looks" :key="choice.id" :value="choice.id">{{ choice.label }}</option>
          </select>
        </label>
        <template v-if="animated">
          <label v-if="draft.id !== 'yoruichi'" class="field">Гардероб
            <select v-model="draft.style"><option value="classic">Классика</option><option value="casual">Повседневный</option><option value="fantasy">Фэнтези</option></select>
          </label>
          <div v-for="(paints, key) in palettes" :key="key" class="palette">
            <span>{{ paints[0] }}</span>
            <div class="swatches">
              <button v-for="color in paints.slice(1)" :key="color" type="button" :style="{ '--swatch': color }"
                :aria-label="`${paints[0]}, ${color}`" :aria-pressed="draft[key] === color" @click="draft[key] = color"></button>
              <input v-model="draft[key]" :aria-label="`${paints[0]}, свой цвет`" type="color" />
            </div>
          </div>
          <label v-if="accessories[draft.id]" class="switch-field"><span>Аксессуары <small>{{ accessories[draft.id] }}</small></span><input v-model="draft.accessory" type="checkbox" role="switch" /></label>
          <label class="switch-field"><span>Анимация <small>Дыхание, моргание и мимика</small></span><input v-model="draft.motion" type="checkbox" role="switch" /></label>
        </template>
      </template>
      <template v-else-if="page === 'voice'">
        <div class="field-grid">
          <label class="field">Имя героини<input v-model="draft.name" maxlength="24" autocomplete="off" /></label>
          <label class="field">Как тебя называть<input v-model="draft.address" maxlength="36" autocomplete="off" /></label>
          <label class="field">Манера общения<select v-model="draft.tone"><option value="calm">Спокойная</option><option value="balanced">Нейтральная</option><option value="playful">Игривая</option></select></label>
          <label class="field">Длина ответа<select v-model="draft.detail"><option value="short">Коротко</option><option value="balanced">По ситуации</option><option value="long">Подробно</option></select></label>
        </div>
        <label class="field">Личные пожелания<textarea v-model="draft.notes" rows="4" maxlength="400" placeholder="Например, без сюжетных спойлеров"></textarea></label>
      </template>
      <template v-else>
        <div class="group-title"><h3>{{ levels[previewLevel(draft.score) - 1] }}</h3><span>{{ draft.score }} / 100</span></div>
        <input v-model.number="draft.score" type="range" min="0" max="100" step="1" aria-label="Уровень взаимности" />
        <div class="level-marks">
          <button v-for="(level, index) in levels" :key="level" type="button" class="quiet" @click="draft.score = index * 20">{{ level }}</button>
        </div>
        <label class="switch-field"><span>Менять по реакциям <small>{{ draft.auto ? 'Оценки под ответами меняют баллы.' : 'Уровень зафиксирован вручную.' }}</small></span><input v-model="draft.auto" type="checkbox" role="switch" /></label>
        <label class="switch-field"><span>Лёгкий флирт <small>{{ draft.romance ? draft.score < 60 ? 'Включится при 60 баллах.' : 'Разрешён.' : 'Общение остаётся дружеским.' }}</small></span><input v-model="draft.romance" type="checkbox" role="switch" /></label>
        <button class="quiet" type="button" @click="emit('greet')">Проверить приветствие</button>
      </template>
    </div>
    <footer class="workspace-footer">
      <button class="quiet reset-button" type="button" :disabled="busy" @click="emit('reset')">Сбросить профиль</button>
      <button class="quiet" type="button" :disabled="busy" @click="emit('close')">Отмена</button>
      <button class="primary" type="button" :disabled="busy || !draft.name.trim()" @click="emit('save')">Сохранить</button>
    </footer>
  </section>
</template>
