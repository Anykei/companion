<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import type { GameAutoScene, GameCatalogEntry, GameId, GameSessionStatus } from './types';
import { useGameSession } from './useGameSession';

const props = defineProps<{
  status: GameSessionStatus;
  allowedGames: GameId[];
  autoStart: boolean;
  countResults: boolean;
  speechGame: boolean;
  speechQuiet: boolean;
  matchBusy: boolean;
  matchResolutionRequired: boolean;
  matchNotice: string;
  setCountResults: (enabled: boolean) => Promise<void>;
  setSpeechGame: (enabled: boolean) => void;
  nextMatch: () => void;
}>();
const emit = defineEmits<{
  close: [];
  status: [GameSessionStatus];
  allowedGames: [GameId[]];
  autoStart: [boolean];
}>();
const session = reactive(useGameSession((status) => emit('status', status)));
const enrolling = ref<GameId>();
const executablePath = ref('');
const reasons: Record<string, string> = {
  waiting_game: 'Ожидание окна разрешённой игры.',
  verifying_game: 'Проверка активного игрового клиента.',
  window_unfocused: 'Верни фокус разрешённой игре, чтобы продолжить.',
  window_minimized: 'Разверни игровое окно, чтобы продолжить.',
  manual_capture: 'Распознавание приостановлено на время снимка.',
  user_paused: 'Распознавание приостановлено.',
  zone_changed: 'Расположение элементов интерфейса уточняется.',
  no_tray: 'Для фонового распознавания нужен работающий значок в трее.',
  window_closed: 'Игровое окно закрыто.',
  locked: 'Сеанс Windows был заблокирован.',
  device: 'Получение оконных кадров прервано.',
  source_denied: 'Доступ к игровому окну прекращён.',
  profile_unverified: 'Для этой игры распознавание сцен ещё проверяется.',
};
const scenes: Record<GameAutoScene, string> = {
  menu: 'Меню', start: 'Начало боя', live: 'Идёт бой', result: 'Показан итог', replay: 'Повтор', unknown: 'Сцена не определена',
};
const classifications = { clear: 'Идёт бой', win: 'Замечена победа', loss: 'Замечено поражение', unknown: 'Сцена не определена' };
const enabled = computed(() => props.status.auto_enabled === true);
const game = computed(() => session.catalog?.find(({ id }) => id === props.status.game_id));
const gameName = computed(() => props.status.game_id === 'synthetic' ? 'Синтетический стенд' : game.value?.name);
const scene = computed(() => {
  const value = props.status.auto_scene;
  return value ? scenes[value] : undefined;
});
const statusText = computed(() => {
  if (!enabled.value) return 'Распознавание выключено';
  if (props.status.user_paused || props.status.phase === 'paused') return 'Распознавание на паузе';
  if (props.status.phase === 'watching' && gameName.value) {
    return [gameName.value, scene.value ?? 'Распознавание сцены', 'Локально'].join(' · ');
  }
  return 'Ожидание игры';
});
const canCount = computed(() => enabled.value && (props.status.game_id === 'synthetic' || game.value?.recording_ready === true));
const canPreview = computed(() => enabled.value && props.status.game_id === 'synthetic');
const diagnostic = computed(() => enabled.value ? props.status.diagnostic : undefined);
const previewBounds = computed(() => {
  const bounds = session.preview?.bounds;
  return bounds ? {
    left: `${100 * bounds.x}%`, top: `${100 * bounds.y}%`,
    width: `${100 * bounds.width}%`, height: `${100 * bounds.height}%`,
  } : undefined;
});
watch(canPreview, (available) => { if (!available) session.dismissPreview(); });

function describe(entry: GameCatalogEntry) {
  if (!entry.available) return 'Профиль готовится.';
  if (!entry.installed) return 'Установка ещё не подтверждена.';
  if (!entry.scene_ready) return 'Клиент распознаётся. Ожидается проверка сцен.';
  return entry.recording_ready ? 'Сцены и исходы распознаются.' : 'Доступна диагностика сцен.';
}

function toggleEnrollment(id: GameId) {
  enrolling.value = enrolling.value === id ? undefined : id;
  executablePath.value = '';
}

async function authorize() {
  const gameId = enrolling.value;
  const path = executablePath.value.trim();
  if (!gameId || !path) return;
  executablePath.value = '';
  if (!await session.authorize(gameId, path)) return;
  enrolling.value = undefined;
  if (!props.allowedGames.includes(gameId)) {
    await session.changeAllowed(props.allowedGames, gameId, true, enabled.value, (games) => emit('allowedGames', games));
  } else if (enabled.value) await session.refreshObserver(props.allowedGames);
}

function recognitionChange(event: Event) {
  const field = event.target as HTMLInputElement;
  const checked = field.checked;
  field.checked = enabled.value;
  if (checked) void session.start(props.allowedGames);
  else stopRecognition();
}

function stopRecognition() {
  if (props.autoStart) emit('autoStart', false);
  void session.stop();
}

function allowedChange(entry: GameCatalogEntry, event: Event) {
  const field = event.target as HTMLInputElement;
  const checked = field.checked;
  field.checked = props.allowedGames.includes(entry.id);
  void session.changeAllowed(props.allowedGames, entry.id, checked, enabled.value, (games) => emit('allowedGames', games));
}

function countChange(event: Event) {
  const field = event.target as HTMLInputElement;
  const checked = field.checked;
  field.checked = props.countResults;
  void session.run(() => props.setCountResults(checked));
}

onMounted(session.loadCatalog);
onBeforeUnmount(session.dispose);
</script>

<template>
  <section class="workspace" aria-labelledby="game-session-heading">
    <header class="workspace-head">
      <h2 id="game-session-heading">Игровая сессия</h2>
      <button class="quiet icon-button" type="button" aria-label="Закрыть игровую сессию" @click="emit('close')">×</button>
    </header>
    <div class="workspace-body settings-body" :aria-busy="session.busy">
      <section class="settings-group" aria-labelledby="game-recognition-heading">
        <h3 id="game-recognition-heading">Распознавание</h3>
        <label class="switch-field">
          <span>Распознавать игры</span>
          <input type="checkbox" role="switch" :checked="enabled"
            :disabled="!enabled && (session.busy || !allowedGames.length)"
            @change="recognitionChange" />
        </label>
        <p class="subtle">Companion Lab получает кадры всего активного окна разрешённой игры и обрабатывает их локально.</p>
        <p class="game-state" role="status">
          <strong>{{ statusText }}</strong>
          <span v-if="enabled && gameName && status.phase !== 'watching'">Текущая игра · {{ gameName }}</span>
          <span v-if="status.reason && reasons[status.reason]">{{ reasons[status.reason] }}</span>
        </p>
        <p v-if="!allowedGames.length" class="subtle">Разреши игру, чтобы включить распознавание.</p>
      </section>
      <section class="settings-group" aria-labelledby="game-catalog-heading">
        <h3 id="game-catalog-heading">Разрешённые игры</h3>
        <p v-if="!session.catalog && session.busy" class="subtle">Проверяется список установленных клиентов…</p>
        <div v-for="entry in session.catalog" :key="entry.id" class="game-catalog-entry">
          <label class="switch-field">
            <span>{{ entry.name }}<small class="subtle">{{ describe(entry) }}</small></span>
            <input type="checkbox" role="switch" :aria-label="`Разрешить ${entry.name}`"
              :checked="allowedGames.includes(entry.id)"
              :disabled="session.busy || !entry.available && !allowedGames.includes(entry.id)"
              @change="allowedChange(entry, $event)" />
          </label>
          <template v-if="entry.id === 'war_thunder' && entry.available">
            <button type="button" class="quiet" :aria-expanded="enrolling === entry.id" :disabled="session.busy"
              @click="toggleEnrollment(entry.id)">{{ entry.installed ? 'Проверить клиент заново' : 'Разрешить установленный клиент' }}</button>
            <form v-if="enrolling === entry.id" class="game-enrollment" @submit.prevent="authorize">
              <p class="subtle">Укажи путь к игровому клиенту. Companion Lab проверит сведения файла перед добавлением.</p>
              <label class="field">Путь к исполняемому файлу
                <input v-model="executablePath" type="text" autocomplete="off" spellcheck="false"
                  :disabled="session.busy" required />
              </label>
              <div class="inline-controls">
                <button type="submit" class="quiet" :disabled="session.busy || !executablePath.trim()">Проверить клиент</button>
                <button type="button" class="quiet" :disabled="session.busy" @click="toggleEnrollment(entry.id)">Отмена</button>
              </div>
            </form>
          </template>
        </div>
      </section>
      <section class="settings-group" aria-labelledby="game-permissions-heading">
        <h3 id="game-permissions-heading">Разрешения и матч</h3>
        <label class="switch-field">
          <span>Распознавать при запуске Companion Lab</span>
          <input type="checkbox" role="switch" :checked="autoStart" :disabled="!allowedGames.length && !autoStart"
            @change="emit('autoStart', ($event.target as HTMLInputElement).checked)" />
        </label>
        <label class="switch-field">
          <span>Учитывать результаты<small v-if="!canCount" class="subtle">Учёт доступен для активной игры с проверенными исходами.</small></span>
          <input type="checkbox" role="switch" :checked="countResults"
            :disabled="session.busy || matchBusy" @change="countChange" />
        </label>
        <label class="switch-field">
          <span>Комментарии в игре</span>
          <input type="checkbox" role="switch" :checked="speechGame"
            @change="setSpeechGame(($event.target as HTMLInputElement).checked)" />
        </label>
        <p v-if="speechQuiet && enabled" class="subtle">Тишина включена. Локальное распознавание продолжается.</p>
        <label class="switch-field">
          <span>Анализ сцены локальной моделью<small class="subtle">Ожидается подключение адаптера. Кадры остаются в Companion Lab.</small></span>
          <input type="checkbox" role="switch" disabled />
        </label>
        <p v-if="matchResolutionRequired" class="notice">Начни следующий матч, чтобы учитывать новый исход.</p>
        <div class="inline-controls">
          <button type="button" class="quiet" :disabled="matchBusy" @click="nextMatch">Следующий матч</button>
        </div>
      </section>
      <section v-if="diagnostic || canPreview || matchNotice || session.error" class="settings-group" aria-labelledby="game-diagnostic-heading">
        <h3 id="game-diagnostic-heading">Диагностика</h3>
        <dl v-if="diagnostic" class="diagnostics">
          <dt>Состояние</dt><dd>{{ scene ?? classifications[diagnostic.classification] }}</dd>
          <template v-if="diagnostic.elapsed_ms != null">
            <dt>Обработка кадра</dt><dd>{{ Math.round(diagnostic.elapsed_ms) }} мс</dd>
          </template>
        </dl>
        <p v-if="diagnostic?.candidate && !matchNotice" class="game-candidate" role="status">
          {{ diagnostic.candidate === 'win' ? 'Диагностический кандидат: победа' : 'Диагностический кандидат: поражение' }}
        </p>
        <p v-if="matchNotice" class="game-candidate" role="status">{{ matchNotice }}</p>
        <template v-if="canPreview">
          <div class="inline-controls">
            <button type="button" class="quiet" :disabled="session.busy" @click="session.showPreview()">Показать найденную рамку</button>
            <button v-if="session.preview" type="button" class="quiet" @click="session.dismissPreview()">Закрыть кадр</button>
          </div>
          <p v-if="session.waitingPreview" class="subtle" role="status">Переключись в окно стенда, чтобы получить диагностический кадр.</p>
          <div v-if="session.preview" class="game-diagnostic-preview">
            <img :src="session.preview.data_url" alt="Диагностический кадр разрешённой игры" />
            <div v-if="previewBounds" class="game-diagnostic-bounds" :style="previewBounds"></div>
          </div>
        </template>
        <p v-if="session.error" class="notice" role="alert">{{ session.error }}</p>
      </section>
    </div>
    <footer v-if="enabled" class="workspace-footer">
      <button type="button" class="quiet" :disabled="session.busy" @click="session.pause(!status.user_paused)">
        {{ status.user_paused ? 'Продолжить' : 'Пауза' }}
      </button>
      <button type="button" class="primary" @click="stopRecognition">Остановить</button>
    </footer>
  </section>
</template>

<style scoped>
.game-state { display: grid; gap: 5px; }
.game-state span { color: var(--subtle); }
.game-candidate { color: var(--mint); }
.game-catalog-entry, .game-enrollment { display: grid; gap: 8px; }
.game-catalog-entry > button { justify-self: start; }
.game-diagnostic-preview { position: relative; justify-self: start; max-width: 100%; }
.game-diagnostic-preview img { display: block; max-width: 100%; max-height: 36vh; }
.game-diagnostic-bounds { position: absolute; border: 2px solid #71edd4; pointer-events: none; }
</style>
