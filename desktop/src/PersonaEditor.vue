<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import EmotionSettings from './EmotionSettings.vue';
import { chatModes } from './domain';
import { errorText, ipc } from './ipc';
import type {
  Character, CharacterId, CharacterLook, ChatMode, CompanionState, Persona, PersonaPreview, PersonaRecord, PersonaValue, PositiveValue,
} from './types';

const props = defineProps<{
  character: CharacterId;
  cast: Character[];
  initialMode: ChatMode;
  threadId: string;
  emotion?: CompanionState;
  looks?: CharacterLook[];
  look?: string;
  initialSection?: 'character' | 'memory';
  confirm: (title: string, text: string, accept: string) => Promise<boolean>;
}>();
const emit = defineEmits<{
  close: [];
  updated: [];
  refreshCompanion: [];
  updateCompanion: [state: CompanionState, preferencesChanged: boolean];
}>();
const draft = ref<Persona>();
const revision = ref(0);
const mode = ref(props.initialMode);
const sections = {
  character: 'Характер', situations: 'Ситуации', values: 'Ценности', reactions: 'Реакции',
  preferences: 'Предпочтения', memory: 'Память', simulation: 'Симулятор',
} as const;
const section = ref<keyof typeof sections>(props.initialSection ?? 'character');
const emotionSection = computed(() => {
  const selected = section.value;
  return selected === 'preferences' || selected === 'memory' || selected === 'simulation' ? selected : undefined;
});
const preview = ref<PersonaPreview>();
const error = ref('');
const busy = ref(false);
const importedFile = ref<HTMLInputElement>();
let disposed = false;

const valueLabels: Record<PersonaValue, string> = {
  precision: 'Тщательная проверка', courage: 'Смелость в деле', care: 'Забота о другом',
  independence: 'Самостоятельность', creativity: 'Изобретательность', banter: 'Добрая ирония',
  recklessness: 'Безответственный риск', contempt: 'Унижение человека',
};
const valueKeys = Object.keys(valueLabels) as PersonaValue[];
const positives = valueKeys.slice(0, 6) as PositiveValue[];
const phases = ['Знакомство', 'Сближение', 'Доверие'];
const initiatives = { off: 'Только по запросу', rare: 'Изредка по событию', event: 'По разрешённым событиям' };
const touches = { off: 'Без реакции', reserved: 'Сдержанные', friendly: 'Дружеские', playful: 'Игривые' };
const waits = { still: 'Без движения', calm: 'Спокойная пауза', expressive: 'Эмоциональная пауза' };

function adopt(saved: PersonaRecord) {
  draft.value = saved.persona;
  revision.value = saved.revision;
}

async function perform(action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try { await action(); }
  catch (failure) { if (!disposed) error.value = errorText(failure); }
  finally { if (!disposed) busy.value = false; }
}

function rawDraft() { return JSON.stringify(draft.value); }
function load() {
  void perform(async () => {
    const saved = await ipc.getPersona(props.character);
    if (!disposed) adopt(saved);
  });
}
function save() {
  void perform(async () => {
    const saved = await ipc.savePersona(props.character, revision.value, rawDraft());
    if (!disposed) {
      adopt(saved);
      emit('updated');
      emit('close');
    }
  });
}
function reset() {
  void perform(async () => {
    if (!await props.confirm('Вернуть шаблон характера?', 'Постоянные настройки характера и текущий черновик вернутся к встроенному шаблону.', 'Вернуть шаблон')) return;
    const saved = await ipc.resetPersona(props.character, revision.value);
    if (!disposed) {
      adopt(saved);
      emit('updated');
    }
  });
}
function showPreview() {
  void perform(async () => {
    const result = await ipc.previewPersona(props.character, mode.value, rawDraft(), props.threadId);
    if (!disposed) preview.value = result;
  });
}
function copy(event: Event) {
  const field = event.target as HTMLSelectElement;
  const character = field.value as CharacterId | '';
  field.value = '';
  if (!character) return;
  void perform(async () => {
    if (!await props.confirm('Скопировать характер?', 'Настройки выбранной героини заменят текущий черновик.', 'Скопировать')) return;
    const source = await ipc.getPersona(character);
    if (!disposed) draft.value = { ...source.persona, id: props.character };
  });
}
function importDraft(event: Event) {
  const field = event.target as HTMLInputElement;
  const file = field.files?.[0];
  field.value = '';
  if (!file) return;
  void perform(async () => {
    if (file.size > 16_384) throw new Error('Лимит файла 16 КиБ.');
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    await ipc.previewPersona(props.character, mode.value, raw, props.threadId);
    if (!disposed && await props.confirm('Импортировать характер?', 'Проверенный JSON заменит текущий черновик.', 'Импортировать')) {
      draft.value = JSON.parse(raw) as Persona;
    }
  });
}
function exportDraft() {
  if (!draft.value) return;
  const file = new Blob([JSON.stringify(draft.value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${props.character}-persona.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function setValue(key: PersonaValue, weight: number) {
  if (!draft.value) return;
  draft.value.values[key] = weight;
  if (weight === 0) {
    for (const phase of draft.value.arc) phase.keys = phase.keys.filter((item) => item !== key);
  }
}
function toggleKey(index: number, key: PositiveValue, checked: boolean) {
  const phase = draft.value?.arc[index];
  if (!phase) return;
  if (!checked) phase.keys = phase.keys.filter((item) => item !== key);
  else if (phase.keys.length < 2) phase.keys.push(key);
}

watch([draft, mode], () => { preview.value = undefined; }, { deep: true });
onMounted(load);
onBeforeUnmount(() => { disposed = true; });
</script>

<template>
  <section class="workspace" aria-labelledby="persona-heading">
    <header class="workspace-head">
      <h2 id="persona-heading">Характер героини</h2>
      <button class="quiet icon-button" type="button" aria-label="Закрыть редактор характера" :disabled="busy" @click="emit('close')">×</button>
    </header>
    <div v-if="draft" class="tabs" role="group" aria-label="Разделы характера">
      <button v-for="(label, name) in sections" :key="name" type="button" :aria-pressed="section === name"
        @click="section = name">{{ label }}</button>
    </div>
    <div class="workspace-body settings-body">
      <p v-if="error" class="notice" role="alert">{{ error }}</p>
      <p v-if="!draft && busy" role="status">Загружаю характер…</p>
      <button v-else-if="!draft" type="button" class="quiet" @click="load">Повторить загрузку</button>
      <EmotionSettings v-if="draft" :section="emotionSection" :character="character" :current="emotion"
        :mode="initialMode" :persona="rawDraft()" :looks="looks" :current-look="look" :confirm="confirm"
        @refresh="emit('refreshCompanion')" @updated="(state, changed) => emit('updateCompanion', state, changed)" />
      <fieldset v-if="draft && !emotionSection" class="persona-fields" :disabled="busy">
        <template v-if="section === 'character'">
          <label class="field">Название характера<input v-model="draft.label" maxlength="48"></label>
          <label class="field">Манера речи<textarea v-model="draft.persona" rows="5" maxlength="800"></textarea></label>
          <label class="field">Пример реплики<textarea v-model="draft.example" rows="2" maxlength="200"></textarea></label>
        </template>
        <template v-else-if="section === 'situations'">
          <label v-for="(label, name) in chatModes" :key="name" class="field">{{ label }}
            <textarea v-model="draft.modes[name]" rows="2" maxlength="240"></textarea>
          </label>
        </template>
        <template v-else-if="section === 'values'">
          <div class="field-grid">
            <label v-for="key in valueKeys" :key="key" class="field">{{ valueLabels[key] }}
              <select :value="draft.values[key]" @change="setValue(key, Number(($event.target as HTMLSelectElement).value))">
                <option v-if="key === 'recklessness' || key === 'contempt'" :value="-2">Резко против</option>
                <option v-if="key === 'recklessness' || key === 'contempt'" :value="-1">Не одобряет</option>
                <option :value="0">Нейтрально</option>
                <option v-if="positives.includes(key as PositiveValue)" :value="1">Ценит</option>
                <option v-if="positives.includes(key as PositiveValue)" :value="2">Особенно ценит</option>
              </select>
            </label>
          </div>
          <fieldset v-for="(phase, index) in draft.arc" :key="index" class="persona-phase">
            <legend>{{ phases[index] }}</legend>
            <label class="field">Мотив<textarea v-model="phase.motive" rows="2" maxlength="180"></textarea></label>
            <label class="field">Отклик на одобрение<textarea v-model="phase.echo" rows="2" maxlength="180"></textarea></label>
            <p class="subtle">До двух ведущих ценностей</p>
            <div class="persona-values">
              <label v-for="key in positives" :key="key">
                <input type="checkbox" :checked="phase.keys.includes(key)"
                  :disabled="draft.values[key] === 0 || (phase.keys.length === 2 && !phase.keys.includes(key))"
                  @change="toggleKey(index, key, ($event.target as HTMLInputElement).checked)">
                {{ valueLabels[key] }}
              </label>
            </div>
          </fieldset>
        </template>
        <div v-else class="field-grid">
          <label class="field">Инициатива
            <select v-model="draft.initiative"><option v-for="(label, key) in initiatives" :key="key" :value="key">{{ label }}</option></select>
          </label>
          <label class="field">Касания
            <select v-model="draft.touch"><option v-for="(label, key) in touches" :key="key" :value="key">{{ label }}</option></select>
          </label>
          <label class="field">Ожидание
            <select v-model="draft.waiting"><option v-for="(label, key) in waits" :key="key" :value="key">{{ label }}</option></select>
          </label>
        </div>
        <div class="persona-tools">
          <label class="field">Скопировать характер
            <select @change="copy"><option value="">Выбрать героиню</option>
              <option v-for="person in cast.filter(({ id }) => id !== character)" :key="person.id" :value="person.id">{{ person.name }}</option>
            </select>
          </label>
          <input ref="importedFile" type="file" accept=".json,application/json" hidden @change="importDraft">
          <button type="button" class="quiet" @click="importedFile?.click()">Импорт JSON</button>
          <button type="button" class="quiet" @click="exportDraft">Скачать JSON</button>
        </div>
        <div class="persona-tools">
          <label class="field">Режим предпросмотра
            <select v-model="mode"><option v-for="(label, key) in chatModes" :key="key" :value="key">{{ label }}</option></select>
          </label>
          <button type="button" class="quiet" @click="showPreview">Предпросмотр инструкции</button>
        </div>
        <div v-if="preview" class="persona-preview" aria-label="Итоговая инструкция">
          <p>Касания · {{ touches[preview.policy.touch] }}. Ожидание · {{ waits[preview.policy.waiting] }}.</p>
          <pre>{{ preview.system }}</pre>
        </div>
      </fieldset>
    </div>
    <footer class="workspace-footer">
      <template v-if="!emotionSection">
        <button class="quiet reset-button" type="button" :disabled="busy || !draft" @click="reset">Вернуть шаблон</button>
        <button class="quiet" type="button" :disabled="busy" @click="emit('close')">Отмена</button>
        <button class="primary" type="button" :disabled="busy || !draft" @click="save">Сохранить характер</button>
      </template>
      <button v-else class="quiet" type="button" @click="emit('close')">К профилю</button>
    </footer>
  </section>
</template>
