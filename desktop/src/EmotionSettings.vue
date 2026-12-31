<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { stillUrl } from '../../web/atelier/assets.js';
import { chatModes, emotionLabels, moodLabels, scenarioLabels } from './domain';
import { errorText, ipc } from './ipc';
import type {
  CharacterId, CharacterLook, ChatMode, CompanionPreferences, CompanionPreview, CompanionState,
  Episode, MatchOutcome, MemoryAction, Scenario,
} from './types';

type Section = 'preferences' | 'memory' | 'simulation';
const props = defineProps<{
  section?: Section;
  character: CharacterId;
  current?: CompanionState;
  persona: string;
  mode: ChatMode;
  looks?: CharacterLook[];
  currentLook?: string;
  confirm: (title: string, text: string, accept: string) => Promise<boolean>;
}>();
const emit = defineEmits<{ refresh: []; updated: [state: CompanionState, preferencesChanged: boolean] }>();
const scenarios = Object.keys(scenarioLabels) as Scenario[];
const busy = ref(false);
const error = ref('');
const status = ref('');
const preferences = ref<CompanionPreferences>();
const saved = ref('');
const revision = ref(0);
const mode = ref(props.mode);
const look = ref(props.currentLook ?? props.character);
const scenario = ref<Scenario>('improvise');
const outcome = ref<MatchOutcome | ''>('loss');
const score = ref(20);
const minutes = ref(0);
const history = ref(true);
const action = ref(true);
const like = ref(true);
const preview = ref<CompanionPreview>();
const dates = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });
let disposed = false;

const dirty = computed(() => Boolean(preferences.value) && JSON.stringify(preferences.value) !== saved.value);
const conflict = computed(() => props.current !== undefined && props.current.revision !== revision.value);

function adopt(current: CompanionState) {
  const raw = JSON.stringify(current.preferences);
  preferences.value = JSON.parse(raw) as CompanionPreferences;
  saved.value = raw;
  revision.value = current.revision;
}

watch(() => props.current, (current) => {
  if (!current) return;
  if (JSON.stringify(current.preferences) === saved.value) revision.value = current.revision;
  else if (!dirty.value) adopt(current);
}, { immediate: true });

watch(() => props.section, (section) => {
  error.value = '';
  status.value = '';
  if (section) emit('refresh');
}, { immediate: true });

watch([() => props.persona, preferences, mode, scenario, outcome, score, minutes, history, action, like],
  () => { preview.value = undefined; }, { deep: true });
onBeforeUnmount(() => { disposed = true; });

async function perform(operation: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  status.value = '';
  try { await operation(); }
  catch (failure) { if (!disposed) error.value = errorText(failure); }
  finally { if (!disposed) busy.value = false; }
}

function setLike(topic: Scenario, value: boolean) {
  const draft = preferences.value;
  if (!draft) return;
  if (value && draft.likes.length < 2 && draft.avoid !== topic) draft.likes.push(topic);
  else if (!value) draft.likes = draft.likes.filter((item) => item !== topic);
}

function save() {
  const draft = preferences.value;
  if (!draft || conflict.value || !dirty.value) return;
  void perform(async () => {
    const updated = await ipc.savePreferences(props.character, revision.value, draft);
    if (disposed) return;
    adopt(updated);
    emit('updated', updated, true);
    status.value = 'Предпочтения сохранены.';
  });
}

function memory(command: MemoryAction, episode?: Episode) {
  const current = props.current;
  if (!current) return;
  const confirmations = {
    forget: ['Забыть эпизод?', 'Эпизод и его оставшийся импульс будут удалены. Симпатия сохранится.', 'Забыть'],
    clear: ['Очистить память?', 'Все эпизоды героини будут удалены. Симпатия сохранится.', 'Очистить память'],
    correct: ['Исправить классификацию?', 'Эпизод будет удалён. Симпатия пересчитается с учётом зависимых начислений.', 'Исправить'],
  } as const;
  void perform(async () => {
    if (command !== 'enable' && command !== 'pause') {
      const [title, description, accept] = confirmations[command];
      if (!await props.confirm(title, description, accept)) return;
    }
    if (disposed) return;
    const updated = await ipc.changeMemory(props.character, current.revision, command, episode?.id);
    if (!disposed) emit('updated', updated, false);
  });
}

function simulate() {
  void perform(async () => {
    const result = await ipc.previewCompanion(props.character, {
      mode: mode.value, scenario: scenario.value, score: score.value, outcome: outcome.value || undefined,
      minutes: minutes.value, history: history.value, action: action.value, like: like.value,
      preferences: preferences.value, persona: props.persona,
    });
    if (!disposed) preview.value = result;
  });
}
</script>

<template>
  <div v-if="section" class="emotion-settings">
    <p v-if="error" class="notice" role="alert">{{ error }}</p>
    <p v-if="status" class="subtle" role="status">{{ status }}</p>
    <template v-if="section === 'preferences'">
      <button v-if="!preferences" type="button" class="quiet" @click="emit('refresh')">Загрузить предпочтения</button>
      <fieldset v-else class="persona-fields" :disabled="busy">
        <label class="field">Личный вкус
          <textarea v-model="preferences.taste" rows="3" maxlength="240"></textarea>
        </label>
        <fieldset class="persona-phase">
          <legend>Любимые темы</legend>
          <div class="persona-values">
            <label v-for="topic in scenarios" :key="topic">
              <input type="checkbox" :checked="preferences.likes.includes(topic)"
                :disabled="preferences.avoid === topic || (preferences.likes.length === 2 && !preferences.likes.includes(topic))"
                @change="setLike(topic, ($event.target as HTMLInputElement).checked)">
              {{ scenarioLabels[topic] }}
            </label>
          </div>
          <p class="subtle">Можно выбрать до двух тем.</p>
        </fieldset>
        <div class="field-grid">
          <label class="field">Не предлагает первой
            <select v-model="preferences.avoid">
              <option value="">Любая тема</option>
              <option v-for="topic in scenarios" :key="topic" :value="topic" :disabled="preferences.likes.includes(topic)">{{ scenarioLabels[topic] }}</option>
            </select>
          </label>
          <label class="field">Полупериод настроения, мин
            <input v-model.number="preferences.half_life" type="number" step="1" min="10" max="45">
          </label>
        </div>
        <p v-if="conflict" class="notice" role="status">Предпочтения изменились в другом окне.</p>
        <div class="persona-tools">
          <button v-if="conflict && current" class="quiet" type="button" @click="adopt(current)">Открыть сохранённые настройки</button>
          <button class="primary" type="button" :disabled="!dirty || conflict || !Number.isInteger(preferences.half_life)
            || preferences.half_life < 10 || preferences.half_life > 45" @click="save">Сохранить предпочтения</button>
        </div>
      </fieldset>
    </template>

    <template v-else-if="section === 'memory'">
      <button v-if="!current" type="button" class="quiet" @click="emit('refresh')">Загрузить память</button>
      <fieldset v-else class="persona-fields" :disabled="busy">
        <p class="subtle">Для этой героини можно хранить до 24 подтверждённых эпизодов на 30 суток. Записи содержат дату, тему и эмоциональную отметку.</p>
        <div class="persona-tools">
          <button v-if="!current.memory_enabled" class="primary" type="button" @click="memory('enable')">Включить память</button>
          <button v-else class="quiet" type="button" @click="memory('pause')">Приостановить память</button>
          <button class="quiet" type="button" @click="memory('clear')">Очистить память</button>
        </div>
        <p v-if="!current.memory_enabled" role="status" class="subtle">Память выключена.</p>
        <p v-else-if="!current.episodes.length" role="status" class="subtle">Сохранённых эпизодов пока нет.</p>
        <ul v-else class="episode-list" aria-label="Сохранённые эпизоды">
          <li v-for="episode in current.episodes" :key="episode.id" class="persona-phase">
            <div class="episode-title">
              <strong>{{ scenarioLabels[episode.topic] }}</strong>
              <span>{{ emotionLabels[episode.emotion] }}</span>
            </div>
            <time class="subtle" :datetime="episode.occurred_at">{{ dates.format(new Date(episode.occurred_at)) }}</time>
            <div class="persona-tools">
              <button class="quiet" type="button" :aria-label="'Забыть · ' + scenarioLabels[episode.topic]" @click="memory('forget', episode)">Забыть</button>
              <button class="quiet" type="button" :aria-label="'Исправить · ' + scenarioLabels[episode.topic]" @click="memory('correct', episode)">Исправить</button>
            </div>
          </li>
        </ul>
      </fieldset>
    </template>

    <form v-else class="persona-fields" @submit.prevent="simulate">
      <p class="subtle">Проверь характер, настроение и условный эпизод на отдельном сценарии.</p>
      <fieldset class="persona-fields" :disabled="busy">
        <div class="simulation-setup">
          <img class="simulation-portrait" :src="stillUrl(look)" alt="Облик для симулятора">
          <div class="field-grid">
            <label class="field">Облик в симуляторе
              <select v-model="look">
                <option v-if="!looks?.length" :value="character">Текущий</option>
                <option v-for="item in looks" :key="item.id" :value="item.id">{{ item.label }}</option>
              </select>
            </label>
            <label class="field">Ситуация в симуляторе
              <select v-model="mode"><option v-for="(label, name) in chatModes" :key="name" :value="name">{{ label }}</option></select>
            </label>
            <label class="field">Сценарий
              <select v-model="scenario"><option v-for="(label, name) in scenarioLabels" :key="name" :value="name">{{ label }}</option></select>
            </label>
            <label class="field">Исход матча
              <select v-model="outcome"><option value="">Без исхода</option><option value="win">Победа</option><option value="loss">Поражение</option></select>
            </label>
          </div>
        </div>
        <div class="field-grid">
          <label class="field">Начальная симпатия
            <input v-model.number="score" type="number" min="0" max="100" step="1" required>
          </label>
          <label class="field">Прошло минут
            <input v-model.number="minutes" type="number" min="0" max="120" step="1" required>
          </label>
        </div>
        <div class="persona-values">
          <label><input v-model="history" type="checkbox"> Есть вчерашний эпизод</label>
          <label><input v-model="like" type="checkbox"> Мне приятно</label>
          <label><input v-model="action" type="checkbox"> Пользователь рассказал о поступке</label>
        </div>
        <div class="persona-tools"><button class="primary" type="submit">Запустить симуляцию</button></div>
      </fieldset>
      <div v-if="preview" class="persona-preview" aria-label="Результат симуляции" role="status">
        <p>{{ moodLabels[preview.mood.state] }} · Симпатия {{ preview.score }} / 100</p>
        <details><summary>Итоговая инструкция</summary><pre>{{ preview.system }}</pre></details>
      </div>
    </form>
  </div>
</template>
