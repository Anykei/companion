<script setup lang="ts">
import { computed, ref } from 'vue';
import { isAnimatedLook } from '../../web/atelier/assets.js';
import type { CharacterLook, Profile } from './types';

const draft = defineModel<Profile>({ required: true });
defineProps<{ busy: boolean; looks?: CharacterLook[] }>();
const emit = defineEmits<{ close: []; save: []; resetRelationship: []; greet: []; persona: [] }>();
const page = ref<'look' | 'voice' | 'bond'>('look');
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
        <label v-if="animated" class="switch-field"><span>Анимация <small>Дыхание, моргание и мимика</small></span><input v-model="draft.motion" type="checkbox" role="switch" /></label>
        <p v-else class="subtle">Для этого облика доступна статичная иллюстрация.</p>
      </template>
      <template v-else-if="page === 'voice'">
        <div class="field-grid">
          <label class="field">Имя героини<input v-model="draft.name" maxlength="24" autocomplete="off" /></label>
          <label class="field">Как тебя называть<input v-model="draft.address" maxlength="36" autocomplete="off" /></label>
          <label class="field">Манера общения<select v-model="draft.tone"><option value="calm">Спокойная</option><option value="balanced">Нейтральная</option><option value="playful">Игривая</option></select></label>
          <label class="field">Длина ответа<select v-model="draft.detail"><option value="short">Коротко</option><option value="balanced">По ситуации</option><option value="long">Подробно</option></select></label>
        </div>
        <label class="field">Личные пожелания<textarea v-model="draft.notes" rows="4" maxlength="400" placeholder="Например, без сюжетных спойлеров"></textarea></label>
        <button class="quiet" type="button" :disabled="busy" @click="emit('persona')">Редактор характера</button>
      </template>
      <template v-else>
        <div class="group-title"><h3>{{ draft.stage }}</h3><span v-if="draft.show_score">{{ draft.score }} / 100</span></div>
        <label class="switch-field"><span>Автоматическая симпатия <small>Героиня учитывает поступки в беседе.</small></span><input v-model="draft.auto" type="checkbox" role="switch" /></label>
        <label class="switch-field"><span>Показывать число симпатии</span><input v-model="draft.show_score" type="checkbox" role="switch" /></label>
        <label class="switch-field"><span>Разрешить лёгкий флирт <small>В обычном разговоре на этапе доверия.</small></span><input v-model="draft.romance" type="checkbox" role="switch" /></label>
        <button class="quiet" type="button" @click="emit('greet')">Проверить приветствие</button>
        <button class="quiet" type="button" :disabled="busy" @click="emit('resetRelationship')">Сбросить отношения</button>
      </template>
    </div>
    <footer class="workspace-footer">
      <button class="quiet" type="button" :disabled="busy" @click="emit('close')">Отмена</button>
      <button class="primary" type="button" :disabled="busy || !draft.name.trim()" @click="emit('save')">Сохранить</button>
    </footer>
  </section>
</template>
