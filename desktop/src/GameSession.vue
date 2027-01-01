<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import CaptureSourceDialog from './CaptureSourceDialog.vue';
import { sourcePoint } from './image';
import type { Point, Rectangle } from './image';
import type { GameProfile, GameSessionStatus } from './types';
import { useGameSession } from './useGameSession';

const props = defineProps<{
  status: GameSessionStatus;
  speechGame: boolean;
  speechQuiet: boolean;
  matchBusy: boolean;
  matchResolutionRequired: boolean;
  matchNotice: string;
  setCountResults: (enabled: boolean) => Promise<void>;
  setSpeechGame: (enabled: boolean) => void;
  nextMatch: () => void;
}>();
const emit = defineEmits<{ close: []; status: [GameSessionStatus] }>();
const session = reactive(useGameSession((status) => emit('status', status)));
const image = ref<HTMLImageElement>();
const imageReady = ref(false);
const fieldLabels = { x: 'Слева', y: 'Сверху', width: 'Ширина', height: 'Высота' };
const phaseLabels = { idle: 'Наблюдение выключено', configuring: 'Подготовка', watching: 'Наблюдение включено', paused: 'Наблюдение на паузе' };
const classifications = { clear: 'Открытый бой', win: 'Победа', loss: 'Поражение', unknown: 'Состояние не определено' };
const reasons: Record<string, string> = {
  window_unfocused: 'Верни фокус выбранному окну, чтобы продолжить.',
  window_minimized: 'Разверни выбранное окно, чтобы продолжить.',
  manual_capture: 'Наблюдение приостановлено на время снимка.',
  user_paused: 'Продолжить можно для того же выбранного окна.',
  zone_changed: 'Изменился размер или масштаб окна. Проверь зону заново.',
  no_tray: 'Фоновое наблюдение доступно при работающем значке в трее.',
  window_closed: 'Выбранное окно закрыто.',
  locked: 'Сеанс Windows был заблокирован.',
  device: 'Получение оконных кадров прервано.',
  source_denied: 'Доступ к выбранному окну прекращён.',
  profile_unverified: 'Для War Thunder доступна экспериментальная диагностика.',
};
const running = computed(() => props.status.phase === 'watching' || props.status.phase === 'paused');
const needsZone = computed(() => props.status.reason === 'zone_changed');
const currentDiagnostic = computed(() => running.value ? props.status.diagnostic : session.probe);
const candidate = computed(() => running.value && !props.matchNotice && currentDiagnostic.value?.candidate);
const contrast = computed(() => {
  const diagnostic = currentDiagnostic.value;
  if (diagnostic?.contrast_suitable != null) return diagnostic.contrast_suitable ? 'Достаточный' : 'Низкий';
  return diagnostic?.contrast == null ? 'Ожидание оценки' : `Перепад яркости ${Math.round(diagnostic.contrast)} из 255`;
});
const selectionStyle = computed(() => {
  const image = session.preview;
  const rect = session.selection;
  if (!image || !rect) return;
  return {
    left: `${100 * rect.x / image.width}%`, top: `${100 * rect.y / image.height}%`,
    width: `${100 * rect.width / image.width}%`, height: `${100 * rect.height / image.height}%`,
  };
});

let pointerId: number | undefined;
let anchor: Point | undefined;
watch(() => session.preview, () => { imageReady.value = false; clearPointer(); }, { flush: 'sync' });
watch(() => props.status.phase, (phase, previous) => {
  if (phase === 'idle' && previous === 'configuring') session.discardConfiguration();
});

function framePoint(event: PointerEvent) {
  return sourcePoint(event, image.value!.getBoundingClientRect(), session.preview!);
}

function beginSelection(event: PointerEvent) {
  if (!session.preview || !image.value || !imageReady.value || !event.isPrimary || event.button !== 0 || session.busy) return;
  event.preventDefault();
  pointerId = event.pointerId;
  anchor = framePoint(event);
  (event.currentTarget as HTMLElement).setPointerCapture(pointerId);
  session.selectZone(anchor, anchor);
}

function moveSelection(event: PointerEvent) {
  if (pointerId === event.pointerId && anchor && session.preview && image.value) {
    session.selectZone(anchor, framePoint(event));
  }
}

function clearPointer() {
  pointerId = undefined;
  anchor = undefined;
}

function finishSelection(event: PointerEvent) {
  moveSelection(event);
  if (pointerId === event.pointerId) clearPointer();
}

function editZone(key: keyof Rectangle, event: Event) {
  const field = event.target as HTMLInputElement;
  const current = session.selection;
  const frame = session.preview;
  if (!current || !frame || !Number.isFinite(field.valueAsNumber)) return;
  const next = { ...current, [key]: field.valueAsNumber };
  next.x = Math.min(Math.max(0, next.x), frame.width - 1);
  next.y = Math.min(Math.max(0, next.y), frame.height - 1);
  session.selectZone(next, { x: next.x + Math.max(1, next.width), y: next.y + Math.max(1, next.height) });
  field.value = String(session.selection?.[key] ?? '');
}

function countChange(event: Event) {
  const field = event.target as HTMLInputElement;
  const checked = field.checked;
  field.checked = props.status.count_results;
  void session.updateCount(checked, props.setCountResults);
}

function commentsChange(event: Event) {
  const field = event.target as HTMLInputElement;
  const checked = field.checked;
  field.checked = props.speechGame;
  props.setSpeechGame(checked);
}

async function reviseZone() {
  await session.stop();
  if (!session.error) await session.chooseWindow();
}

onBeforeUnmount(() => session.dispose());
</script>

<template>
  <section class="workspace" aria-labelledby="game-session-heading">
    <header class="workspace-head">
      <h2 id="game-session-heading">Игровая сессия</h2>
      <button class="quiet icon-button" type="button" aria-label="Закрыть игровую сессию" @click="emit('close')">×</button>
    </header>
    <div class="workspace-body settings-body" :aria-busy="session.busy">
      <section class="settings-group" aria-labelledby="game-source-heading">
        <h3 id="game-source-heading">Окно и область результата</h3>
        <p v-if="!running" class="subtle">
          Windows передаёт кадры выбранного окна. После настройки распознаётся только выделенная область.
        </p>
        <p class="game-state" role="status">
          <strong>{{ phaseLabels[status.phase] }}</strong>
          <span v-if="status.reason && reasons[status.reason]">{{ reasons[status.reason] }}</span>
        </p>
        <label v-if="!running" class="field">Профиль распознавания
          <select :value="session.profile" :disabled="session.busy"
            @change="session.changeProfile(($event.target as HTMLSelectElement).value as GameProfile)">
            <option value="synthetic">Синтетический стенд · русский</option>
            <option value="war_thunder">War Thunder · экспериментальный</option>
          </select>
        </label>
        <p v-if="session.profile === 'war_thunder' || running && status.profile === 'war_thunder'" class="subtle">
          Для учёта в War Thunder нужна проверка профиля на игровых кадрах.
        </p>
        <div v-if="!running" class="inline-controls">
          <button type="button" class="quiet" :disabled="session.busy" @click="session.chooseWindow">
            {{ session.preview ? 'Выбрать другое окно' : 'Выбрать окно' }}
          </button>
        </div>
        <p v-if="session.preview || running && status.source_name" class="game-source">
          {{ session.preview?.source_name ?? status.source_name }}
        </p>
        <template v-if="session.preview && !running">
          <p class="subtle">Обведи итоговый заголовок или задай область в пикселях.</p>
          <div class="game-preview">
            <div class="game-preview-image" @pointerdown="beginSelection" @pointermove="moveSelection"
              @pointerup="finishSelection" @pointercancel="clearPointer" @lostpointercapture="clearPointer">
              <img ref="image" :src="session.preview.preview_data_url" alt="Предпросмотр выбранного окна"
                draggable="false" @load="imageReady = true" @error="session.error = 'Предпросмотр окна недоступен.'" />
              <div v-if="selectionStyle" class="game-zone" :style="selectionStyle"></div>
            </div>
          </div>
          <div v-if="session.selection" class="game-coordinate-fields">
            <label v-for="(label, key) in fieldLabels" :key="key" class="field">{{ label }}
              <input type="number" step="1" :min="key === 'x' || key === 'y' ? 0 : 1"
                :value="session.selection[key]" :disabled="session.busy" @change="editZone(key, $event)" />
            </label>
          </div>
          <div class="inline-controls">
            <button type="button" class="quiet" :disabled="session.busy || !session.selection || !imageReady" @click="session.checkZone">Проверить зону</button>
            <button v-if="session.probe" type="button" class="quiet" :disabled="session.busy || session.saved"
              @click="session.saveCalibration">{{ session.saved ? 'Калибровка сохранена' : 'Сохранить калибровку' }}</button>
          </div>
        </template>
        <dl v-if="currentDiagnostic" class="diagnostics">
          <dt>Распознанное состояние</dt><dd>{{ classifications[currentDiagnostic.classification] }}</dd>
          <dt>Контраст</dt><dd>{{ contrast }}</dd>
          <dt>Язык</dt><dd>{{ (running ? status.profile : session.profile) === 'war_thunder'
            ? 'Русский · ожидается проверка профиля' : 'Русский · локальный профиль' }}</dd>
          <template v-if="currentDiagnostic.elapsed_ms !== undefined">
            <dt>Обработка кадра</dt><dd>{{ Math.round(currentDiagnostic.elapsed_ms) }} мс</dd>
          </template>
        </dl>
        <p v-if="candidate" class="game-candidate" role="status">
          {{ candidate === 'win' ? 'Замечена победа' : 'Замечено поражение' }}
        </p>
        <p v-if="matchNotice" class="game-candidate" role="status">{{ matchNotice }}</p>
        <p v-if="session.error" class="notice" role="alert">{{ session.error }}</p>
      </section>
      <section class="settings-group" aria-labelledby="game-permissions-heading">
        <h3 id="game-permissions-heading">Разрешения и матч</h3>
        <label class="switch-field">
          <span>Учитывать результаты<small v-if="!status.count_results" class="subtle">Пока выключено, доступны диагностические результаты.</small></span>
          <input type="checkbox" role="switch" :checked="status.count_results"
            :disabled="!running || session.busy || needsZone || status.profile === 'war_thunder' || matchBusy"
            @change="countChange" />
        </label>
        <label class="switch-field">
          <span>Комментарии в игре</span>
          <input type="checkbox" role="switch" :checked="speechGame" @change="commentsChange" />
        </label>
        <p v-if="speechQuiet && running" class="subtle">Тишина включена. Захват продолжится без комментариев.</p>
        <p v-if="matchResolutionRequired" class="notice">Начни следующий матч, чтобы учитывать новый исход.</p>
        <div class="inline-controls">
          <button type="button" class="quiet" :disabled="matchBusy" @click="nextMatch">Следующий матч</button>
        </div>
      </section>
    </div>
    <footer class="workspace-footer">
      <template v-if="running">
        <button v-if="needsZone" type="button" class="quiet" :disabled="session.busy" @click="reviseZone">Проверить зону заново</button>
        <button v-else type="button" class="quiet" :disabled="session.busy" @click="session.pause(!status.user_paused)">
          {{ status.user_paused ? 'Продолжить' : 'Пауза' }}
        </button>
        <button type="button" class="primary" @click="session.stop()">Остановить наблюдение</button>
      </template>
      <template v-else>
        <button v-if="session.preview || status.phase === 'configuring'" type="button" class="quiet"
          @click="session.stop()">Отменить настройку</button>
        <button type="button" class="primary" :disabled="!session.probe || session.busy || !imageReady" @click="session.start()">Начать наблюдение</button>
      </template>
    </footer>
    <CaptureSourceDialog v-if="session.choices" kind="window" :items="session.choices" @keydown.esc.stop
      @select="session.selectWindow" @cancel="session.stop()" />
  </section>
</template>

<style scoped>
.game-state { display: grid; gap: 5px; }
.game-state span { color: var(--subtle); }
.game-source { overflow-wrap: anywhere; }
.game-preview { display: grid; place-items: center; min-height: 100px; border: 1px solid var(--line); border-radius: 12px; background: #10191c; }
.game-preview-image { position: relative; overflow: hidden; max-width: 100%; touch-action: none; cursor: crosshair; }
.game-preview-image img { display: block; max-width: 100%; max-height: min(45vh, 500px); object-fit: contain; }
.game-zone { position: absolute; border: 2px solid #71edd4; box-shadow: 0 0 0 100vmax #0811129c; pointer-events: none; }
.game-coordinate-fields { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(75px, 1fr)); }
.game-coordinate-fields input { min-width: 0; width: 100%; }
.game-candidate { color: var(--mint); }
</style>
