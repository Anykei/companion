<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { stillUrl } from '../../web/atelier/assets.js';
import Avatar from './Avatar.vue';
import AvatarActions from './AvatarActions.vue';
import AvatarConversation from './AvatarConversation.vue';
import CaptureSourceDialog from './CaptureSourceDialog.vue';
import ConfirmDialog from './ConfirmDialog.vue';
import CropDialog from './CropDialog.vue';
import GameSession from './GameSession.vue';
import PersonaEditor from './PersonaEditor.vue';
import ProfileEditor from './ProfileEditor.vue';
import SystemSettings from './SystemSettings.vue';
import WalkSettings from './WalkSettings.vue';
import { avatarSettings, chatModes, moodLabels, scenarioLabels } from './domain';
import type { Exchange } from './domain';
import { hasGestureZones } from './gesture-zones';
import type { Contact } from './director';
import { useDesktop } from './useDesktop';
import type { CharacterId, ChatMode, DesktopSurface, Framing, ModelBackend, Profile, ProfilePatch, Scenario, SpeechCorner } from './types';

const state = reactive(useDesktop());
const stageAvatar = ref<InstanceType<typeof Avatar>>();
function gesture(contact: Contact) {
  void state.gesture(contact, (clip) => stageAvatar.value?.prepareReaction(clip) ?? Promise.resolve(false));
}
const page = ref<'chat' | 'profile' | 'persona' | 'system' | 'game'>('chat');
const draft = ref<Profile>();
const visibleProfile = computed(() => draft.value ?? state.profile);
const displayAvatar = computed(() => {
  if (!visibleProfile.value) return;
  return avatarSettings(visibleProfile.value);
});
const canTouchLook = computed(() => {
  const avatar = displayAvatar.value;
  return avatar !== undefined && (Boolean(state.packageView?.zones.length)
    || state.effectiveFraming === 'torso' && hasGestureZones(avatar.look ?? avatar.id));
});
const framingLabels: Record<Framing, string> = { head: 'Голова', torso: 'По пояс', full: 'В полный рост' };
const fileInput = ref<HTMLInputElement>();
const thread = ref<HTMLElement>();
const questionInput = ref<HTMLTextAreaElement>();
const compact = ref<InstanceType<typeof AvatarConversation>>();
const compactHost = ref<HTMLElement>();
const questionShortcut = ref('');
let openGameSettings = false;
const filePicking = ref(false);
const clipboardStatus = ref('');
const compactKind = computed(() => {
  const kind = state.surface?.kind;
  return kind === 'home' || kind === 'compose' || kind === 'read' ? kind : undefined;
});
const nativeSurface = computed<DesktopSurface | undefined>(() => {
  const kind = state.surface?.kind;
  if (kind === 'compose' && state.pendingCrop) return 'crop';
  if (kind === 'compose' && (state.prompt || state.captureSources || state.captureBusy && lastKind === 'confirm')) return 'confirm';
  return kind;
});
const compactStatus = computed(() => state.preparing ? 'Подготовка запроса…'
  : clipboardStatus.value || state.chat.notice || state.actionError || state.serviceError || state.streamStatus || state.modelNotice);
const canSendCompact = computed(() => Boolean(state.profile && state.chat.draft.trim() && !state.active && !attachmentBusy.value
  && !state.profileBusy && !state.serviceError && !state.modelBlocked));
const canAttachCompact = computed(() => Boolean(state.profile && !attachmentBusy.value && state.chat.attachments.length < 2));
const replacement = ref<number>();
const busyHere = computed(() => state.active?.character === state.character?.id && state.active !== undefined);
const attachmentBusy = computed(() => busyHere.value || state.captureBusy || state.inputBusy || state.preparing
  || state.clearing || state.sceneBusy || Boolean(state.pendingCrop));
const gameScene = computed(() => state.chat.mode === 'game' || state.chat.mode === 'defeat');
const canObserveGame = computed(() => state.profile?.id === 'yoruichi' && state.gameSession?.supported === true);
const hasChatState = computed(() => Boolean(state.chat.exchanges.length || state.chat.draft || state.chat.attachments.length));
const target = computed(() => state.chat.exchanges.at(-1));
const feedbackItem = computed(() => {
  const complete = state.chat.exchanges.filter((item) => item.state === 'complete' && !item.feedbackClosed);
  return complete.find(({ id }) => id === state.chat.coolerSource) ?? complete.at(-1);
});
const adviceExamples = ['Как самостоятельно перепроверить цифры?', 'Как испытать новую сборку в тренировочном бою?'];
const editableProfileFields = ['name', 'address', 'tone', 'detail', 'notes', 'look', 'motion', 'auto', 'romance', 'show_score'] as const;

function edit() {
  if (!state.profile) return;
  draft.value = { ...state.profile, show_score: state.profile.show_score ?? true };
  page.value = 'profile';
}

function closePage() {
  if (state.surface?.kind === 'settings') {
    if (page.value === 'system') state.closeSurface();
    else page.value = 'system';
  } else page.value = 'chat';
  draft.value = undefined;
}
function system() {
  draft.value = undefined;
  if (state.surface) {
    if (state.surface.kind === 'settings' && page.value === 'system') state.closeSurface();
    else state.showSurface('settings');
    return;
  }
  page.value = page.value === 'system' ? 'chat' : 'system';
  if (page.value === 'system') void state.refreshOverlaySpace();
}

function game() {
  draft.value = undefined;
  if (state.surface && state.surface.kind !== 'settings') {
    openGameSettings = true;
    state.showSurface('settings');
    return;
  }
  page.value = page.value === 'game' ? state.surface?.kind === 'settings' ? 'system' : 'chat' : 'game';
}

function choose(id: CharacterId) { closePage(); state.choose(id); }

async function persist() {
  const next = draft.value;
  if (!next || !state.profile || !next.name.trim()) return;
  const editable = { ...next, name: next.name.trim() };
  const previous = state.profile;
  const patch: ProfilePatch = Object.fromEntries(editableProfileFields
    .filter((key) => previous[key] !== editable[key]).map((key) => [key, editable[key]]));
  if (await state.saveProfile(next.id, patch)) closePage();
}

async function resetRelationship() {
  const id = draft.value?.id;
  if (id && await state.ask({ title: 'Сбросить отношения?',
    text: 'Симпатия вернётся к начальному значению. Эпизоды и текущее настроение героини будут очищены.', accept: 'Сбросить отношения' }) === 'accept' &&
    await state.resetRelationship(id) && draft.value?.id === id && state.profile?.id === id) {
    const { score, stage, level } = state.profile;
    Object.assign(draft.value, { score, stage, level });
  }
}

async function confirmPersona(title: string, text: string, accept: string) {
  return await state.ask({ title, text, accept }) === 'accept';
}

function openFiles(index?: number) {
  replacement.value = index;
  if (!fileInput.value) return;
  filePicking.value = true;
  fileInput.value.multiple = index === undefined;
  fileInput.value.click();
}

function fileChange(event: Event) {
  const node = event.target as HTMLInputElement;
  const selected = Array.from(node.files ?? []);
  node.value = '';
  filePicking.value = false;
  if (selected.length) void state.addFiles(selected, replacement.value, 'import');
  replacement.value = undefined;
}

function paste(event: ClipboardEvent) {
  if (state.surface ? state.surface.kind !== 'compose' : page.value !== 'chat') return;
  if (state.pendingCrop || state.prompt || attachmentBusy.value) return;
  const files = event.clipboardData?.files;
  if (files?.length) {
    event.preventDefault();
    void state.addFiles(files, undefined, 'paste');
  }
}

function shortcut(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229
      || state.pendingCrop || state.captureSources || state.prompt || filePicking.value) return;
  if (state.surface) {
    if (state.surface.kind === 'closed') return;
    event.preventDefault();
    if (state.surface.kind === 'settings' && page.value !== 'system') closePage();
    else state.closeSurface();
    return;
  }
  event.preventDefault();
  if (state.preparing) void state.stop();
  if (page.value === 'persona') page.value = 'profile';
  else if (page.value !== 'chat') closePage();
  else if (state.profile) void state.setMode('observe');
}

function submitKey(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat) void state.submit();
}

function submitCompact() { if (canSendCompact.value) void state.submit(false, false, true); }

function followUp() {
  if (state.readItem) state.replyTo(state.readItem);
  state.showSurface('compose');
}

async function copyAnswer() {
  const item = state.readItem;
  if (!item) return;
  try { await navigator.clipboard.writeText(item.answer); }
  catch { if (state.readItem === item) clipboardStatus.value = 'Не удалось скопировать ответ.'; return; }
  if (state.readItem === item) clipboardStatus.value = 'Ответ скопирован.';
}

function discussChoice() {
  state.discussChoice();
  if (state.surface) state.showSurface('compose');
  else questionInput.value?.focus();
}

function example(value: string) {
  state.chat.draft = value;
  state.chat.compareDraft = undefined;
  state.point();
  questionInput.value?.focus();
}

function compare() {
  state.startCompare();
  if (state.surface) state.showSurface('compose');
  else questionInput.value?.focus();
}

function reply(item: Exchange) {
  state.replyTo(item);
  if (state.surface) state.showSurface('compose');
  else questionInput.value?.focus();
}

async function changeScenario(event: Event) {
  const field = event.target as HTMLSelectElement;
  await state.setScenario((field.value || undefined) as Scenario | undefined);
  field.value = state.chat.scenario ?? '';
}

async function changeFraming(event: Event) {
  const field = event.target as HTMLSelectElement;
  await state.setFraming(field.value as Framing);
  field.value = state.effectiveFraming;
}

watch(() => [state.character?.id, target.value?.id, target.value?.answer, target.value?.state], (current, previous) => {
  const node = thread.value;
  if (!node) return;
  const nearBottom = node.scrollHeight - node.clientHeight - node.scrollTop < 90;
  if (nearBottom || current[0] !== previous[0] || current[1] !== previous[1]) {
    void nextTick(() => { node.scrollTop = node.scrollHeight; });
  }
});
watch([() => draft.value?.look ?? draft.value?.id, () => draft.value?.motion],
  ([look, motion]) => state.setPreviewLook(look, motion));
watch(() => state.revealConversation, async () => {
  closePage();
  await nextTick();
  if (thread.value) thread.value.scrollTop = thread.value.scrollHeight;
});
watch(() => state.mode, (mode) => {
  if (!state.surface && mode !== 'panel' && page.value === 'game') closePage();
});
watch(() => state.surface, (shown) => {
  clipboardStatus.value = '';
  if (shown?.kind === 'settings') {
    page.value = openGameSettings ? 'game' : 'system';
    openGameSettings = false;
    draft.value = undefined;
    void state.refreshOverlaySpace();
  } else if (shown?.kind === 'history') {
    page.value = 'chat';
    draft.value = undefined;
  }
});
watch(() => state.diagnostics?.question_shortcut, (value) => { questionShortcut.value = value ?? ''; });

let lastSurface: typeof state.surface;
let lastKind: DesktopSurface | undefined;
let lastHeight: number | undefined;
let geometryObserver: ResizeObserver | undefined;
async function syncCompactGeometry() {
  await nextTick();
  const kind = nativeSurface.value;
  const shown = state.surface;
  if (!kind || !shown) return;
  const measured = kind === 'compose' || kind === 'home' || kind === 'read';
  const article = kind === 'read' ? compactHost.value?.querySelector('article') : undefined;
  const overflow = article ? Math.max(0, article.scrollHeight - article.clientHeight) : 0;
  const height = measured && compactHost.value
    ? Math.min(kind === 'read' ? 450 : 520, Math.ceil(compactHost.value.getBoundingClientRect().height) + overflow) : undefined;
  const activate = shown !== lastSurface && shown.activate;
  if (kind === lastKind && height === lastHeight && !activate) return;
  lastSurface = shown;
  lastKind = kind;
  lastHeight = height;
  try { await state.syncSurface(kind, height, activate); }
  catch { return; }
  if (activate && state.surface === shown && nativeSurface.value === kind) compact.value?.focus();
}
watch([nativeSurface, () => state.surface], () => void syncCompactGeometry(), { flush: 'post' });
watch(compactHost, (host) => {
  geometryObserver?.disconnect();
  if (host) {
    geometryObserver = new ResizeObserver(() => void syncCompactGeometry());
    geometryObserver.observe(host);
  }
});
function blurCompact() {
  const kind = state.surface?.kind;
  if ((kind !== 'compose' && kind !== 'read') || filePicking.value || state.captureBusy
      || state.inputBusy || state.pendingCrop || state.prompt || state.captureSources) return;
  state.closeSurface();
}
onMounted(() => {
  document.addEventListener('keydown', shortcut);
  document.addEventListener('paste', paste);
  window.addEventListener('blur', blurCompact);
});
onBeforeUnmount(() => {
  document.removeEventListener('keydown', shortcut);
  document.removeEventListener('paste', paste);
  window.removeEventListener('blur', blurCompact);
  geometryObserver?.disconnect();
});
watch(page, (shown) => { state.walkMenuOpen = shown !== 'chat'; }, { flush: 'sync' });
</script>

<template>
  <div v-if="state.surface?.kind === 'actions'" class="compact-host compact-host--actions">
    <AvatarActions :ready="Boolean(state.currentAnswer)" :busy="busyHere || state.preparing" :retry="Boolean(state.chat.draft.trim() && state.chat.notice)" :loading="!state.profile && state.loading"
      @ask="state.showSurface('compose')" @read="state.openAnswer" @settings="system" @stop="state.stop"
      @enter="state.hoverActions(true)" @leave="state.hoverActions(false)" />
  </div>
  <div v-else-if="compactKind" class="compact-host" ref="compactHost">
    <AvatarConversation ref="compact" :kind="compactKind" :name="state.profile?.name ?? state.character?.name ?? 'Companion Lab'"
      :draft="state.chat.draft" :text="state.readItem?.answer" :status="compactStatus" :busy="Boolean(state.active)"
      :preparing="state.preparing" :destination="state.modelDestination" :connection-blocked="state.modelBlocked" :other-history="state.otherModelHistory"
      :can-send="canSendCompact" :can-attach="canAttachCompact" :ready="Boolean(state.currentAnswer)"
      :retry="Boolean(state.chat.draft.trim() && state.chat.notice)" :loading="!state.profile && state.loading"
      :attachments="state.chat.attachments" :can-capture-window="Boolean(state.diagnostics?.capture_window)"
      :can-capture-display="Boolean(state.diagnostics?.capture_display)" @update:draft="state.chat.draft = $event"
      @ask="state.showSurface('compose')" @close="state.closeSurface" @read="state.openAnswer" @stop="state.stop"
      @capture="state.capture" @settings="system" @send="submitCompact" @follow="followUp" @copy="copyAnswer" @file="openFiles()"
      @remove="state.chat.attachments.splice($event, 1)" />
    <button v-if="compactKind === 'home' && state.serviceError" type="button" class="quiet compact-restart" @click="state.initialize(true)">Перезапустить службу</button>
  </div>
  <div v-else-if="state.surface?.kind !== 'closed'" class="app-shell" :class="{ 'app-shell--service': state.surface?.kind === 'settings' }">
    <header class="topbar">
      <a class="brand" href="#dialogue" @click.prevent="state.surface ? state.showSurface('home') : closePage()"><span class="brand-mark" aria-hidden="true">✦</span>Companion Lab</a>
      <div class="topbar-actions">
        <button v-if="state.answerReady" type="button" class="quiet ready-answer" @click="state.openAnswer">Ответ готов</button>
        <button class="quiet" type="button" title="Открыть доступный для взаимодействия оверлей"
          :disabled="!state.profile" @click="closePage(); state.setMode('desktop')">Рабочий стол</button>
        <button class="quiet" type="button" title="Показать героиню поверх окон" :disabled="!state.profile" @click="state.setMode('observe')">Наблюдение</button>
        <button v-if="canObserveGame" class="quiet" type="button" :aria-pressed="page === 'game'" @click="game">
          Игровая сессия<span v-if="state.gameSession?.auto_enabled && state.gameSession.phase === 'paused'"> · пауза</span><span v-else-if="state.gameSession?.auto_enabled"> · включена</span>
        </button>
        <button class="quiet" type="button" title="Скрыть героиню и панель" @click="state.setMode('hidden')">Скрыть</button>
        <button class="quiet" type="button" :aria-pressed="page === 'system'" @click="system">Настройки</button>
        <button v-if="state.surface?.kind === 'settings'" class="quiet" type="button" :disabled="!state.profile" @click="edit">Героиня</button>
        <button v-if="state.surface?.kind === 'settings'" class="quiet" type="button" @click="state.showSurface('history')">История</button>
      </div>
    </header>

    <div v-if="state.serviceError" class="banner" role="alert"><span>{{ state.serviceError }}</span>
      <button class="quiet" type="button" :disabled="state.loading" @click="state.initialize(true)">Перезапустить службу</button>
    </div>
    <div v-if="state.actionError" class="banner" role="alert"><span>{{ state.actionError }}</span>
      <button class="quiet icon-button" type="button" aria-label="Закрыть уведомление" @click="state.announce('')">×</button>
    </div>

    <main id="dialogue" class="main-grid">
      <aside v-if="state.surface?.kind !== 'settings'" class="character-card" aria-label="Героиня">
        <div class="stage" :class="state.character ? `stage--${state.character.id}` : ''">
          <div class="stage-controls" v-if="visibleProfile">
            <div class="stage-actions">
              <button type="button" class="quiet stage-edit" :disabled="busyHere" @click="state.greet(visibleProfile)">Поздороваться</button>
              <button v-if="canTouchLook" type="button" class="quiet stage-edit" :aria-pressed="state.gesturesEnabled"
                :disabled="!state.gesturesAvailable" @click="state.setGesturesEnabled(!state.gesturesEnabled)">Касания</button>
            </div>
            <button type="button" class="quiet stage-edit" :disabled="busyHere || page === 'profile'" @click="edit">Настроить</button>
          </div>
          <Avatar v-if="displayAvatar && visibleProfile" ref="stageAvatar" :key="state.character?.id" :settings="displayAvatar" :name="visibleProfile.name"
            view="2d" :framing="state.effectiveFraming" :animation="state.animation"
            :interactive="canTouchLook && state.gesturesEnabled" :active="state.mode === 'panel'" effects
            @gesture="gesture" />
          <p v-else class="stage-placeholder" role="status">{{ state.loading ? 'Запуск локальной службы…' : 'Героини загружаются из локальной службы.' }}</p>
          <p v-if="state.utterance && state.mode === 'panel'" class="stage-utterance" :class="{ 'stage-utterance--thought': state.utterance.kind === 'thought' }"
            role="status">{{ state.utterance.caption }}</p>
          <p v-else-if="state.greetingText" class="stage-message" role="status">{{ state.greetingText }}</p>
          <p v-else-if="visibleProfile && state.effectiveFraming !== state.preferredFraming" class="stage-message" role="status">
            Выбранный вид недоступен. Сейчас показан вид «{{ framingLabels[state.effectiveFraming] }}».
          </p>
          <p v-else-if="visibleProfile && !state.sceneAnimated" class="stage-message">Для этого вида доступна статичная иллюстрация.</p>
        </div>
        <div v-if="visibleProfile && state.character" class="character-info">
          <p class="character-role">{{ state.character.role }}</p>
          <h1>{{ visibleProfile.name || state.character.name }}</h1>
          <p class="tagline">{{ state.character.tagline }}</p>
          <label v-if="state.availableFramings.length > 1" class="field framing-field">Крупность персонажа
            <select aria-label="Крупность персонажа" :value="state.effectiveFraming" :disabled="state.profileBusy" @change="changeFraming">
              <option v-for="framing in state.availableFramings" :key="framing" :value="framing">{{ framingLabels[framing] }}</option>
            </select>
          </label>
          <p v-if="state.companion" class="character-mood" role="status">
            <span>Настроение</span> <strong>{{ moodLabels[state.companion.mood.state] }}</strong>
          </p>
          <button type="button" class="bond" :disabled="busyHere || page === 'profile'" @click="edit">
            <span>{{ visibleProfile.stage }}</span>
            <template v-if="visibleProfile.show_score !== false">
              <span>{{ visibleProfile.score }} / 100</span>
              <progress :value="visibleProfile.score" max="100" aria-label="Уровень взаимности"></progress>
            </template>
          </button>
        </div>
        <nav v-if="state.cast.length" class="cast" aria-label="Выбор героини">
          <button v-for="person in state.cast" :key="person.id" :aria-pressed="state.character?.id === person.id" type="button" @click="choose(person.id)">
            <img class="cast-avatar" :src="stillUrl(state.profiles[person.id]?.look ?? person.id)" alt="">
            <span>{{ state.profiles[person.id]?.name ?? person.name }}</span>
          </button>
        </nav>
      </aside>

      <PersonaEditor v-if="page === 'persona' && draft" :key="draft.id" :character="draft.id" :cast="state.cast"
        :initial-mode="state.chat.mode" :thread-id="state.chat.id" :confirm="confirmPersona"
        :emotion="state.companion" :looks="state.character?.looks" :look="draft.look"
        @updated="state.personaUpdated(draft.id)" @refresh-companion="state.refreshCompanion(draft.id)"
        @update-companion="(record, changed) => state.applyCompanion(draft!.id, record, changed)"
        @close="page = 'profile'" />
      <ProfileEditor v-else-if="page === 'profile' && draft" v-model="draft" :busy="state.profileBusy" :looks="state.character?.looks"
        @save="persist" @reset-relationship="resetRelationship" @close="closePage" @persona="page = 'persona'" @greet="state.greet(draft)" />
      <GameSession v-else-if="page === 'game' && canObserveGame && state.gameSession" :status="state.gameSession"
        :allowed-games="state.settings.game_allowed ?? []" :auto-start="Boolean(state.settings.game_auto_start)"
        :count-results="state.settings.game_count_results === true"
        :speech-game="Boolean(state.settings.speech_game)" :speech-quiet="Boolean(state.settings.speech_quiet)"
        :match-busy="state.sceneBusy" :match-resolution-required="state.matchResolutionRequired"
        :match-notice="state.gameMatchNotice" :set-count-results="state.setGameCountResults"
        :set-speech-game="(enabled) => state.updateSettings({ speech_game: enabled })" :next-match="state.nextMatch"
        @close="closePage" @status="state.acceptGameSessionStatus"
        @allowed-games="(games) => state.updateSettings({ game_allowed: games })"
        @auto-start="(enabled) => state.updateSettings({ game_auto_start: enabled })" />
      <SystemSettings v-else-if="page === 'system'" :settings="state.settings" :diagnostics="state.diagnostics" :has-model="Boolean(state.model && !state.modelBlocked)"
        :vision="state.vision" @close="closePage" @scale="state.updateSettings({ overlay_scale: $event })"
        @shortcut="state.configureShortcut" @refresh="state.getDiagnostics" @quit="state.quit" @verify="state.verifyVision" @vision="state.markCapability">
        <section v-if="state.surface?.kind === 'settings'" class="settings-group" aria-labelledby="appearance-and-model">
          <h3 id="appearance-and-model">Героиня и модель</h3>
          <label v-if="state.cast.length > 1" class="field">Героиня
            <select :value="state.character?.id" @change="state.choose(($event.target as HTMLSelectElement).value as CharacterId)">
              <option v-for="person in state.cast" :key="person.id" :value="person.id">{{ state.profiles[person.id]?.name ?? person.name }}</option>
            </select>
          </label>
          <label v-if="state.availableFramings.length > 1" class="field framing-field">Крупность персонажа
            <select aria-label="Крупность персонажа" :value="state.effectiveFraming" :disabled="state.profileBusy" @change="changeFraming">
              <option v-for="framing in state.availableFramings" :key="framing" :value="framing">{{ framingLabels[framing] }}</option>
            </select>
          </label>
          <label class="field">Подключение модели
            <select :value="state.modelBackend" :disabled="Boolean(state.active) || state.preparing || state.backendChanging"
              @change="state.chooseBackend(($event.target as HTMLSelectElement).value as ModelBackend)">
              <option v-for="(label, name) in state.backendLabels" :key="name" :value="name">{{ label }}</option>
            </select>
          </label>
          <label class="field">Локальная модель
            <select aria-label="Локальная модель" :value="state.model" :disabled="Boolean(state.active) || state.preparing || state.backendChanging || !state.models.length"
              @change="state.updateSettings({ model: ($event.target as HTMLSelectElement).value })">
              <option v-if="state.model && !state.models.includes(state.model)" :value="state.model" disabled>{{ state.model }} · недоступна</option>
              <option v-else-if="!state.models.length" value="">{{ state.modelBusy ? 'Поиск моделей…' : 'Нет модели' }}</option>
              <option v-for="item in state.models" :key="item" :value="item">{{ item }}</option>
            </select>
          </label>
          <button class="quiet" type="button" :disabled="state.modelBusy || state.backendChanging" @click="state.loadModels">Обновить модели</button>
          <p v-if="state.modelNotice" role="status">{{ state.modelNotice }}</p>
        </section>
        <section v-if="state.surface?.kind === 'settings'" class="settings-group" aria-labelledby="question-shortcut-heading">
          <h3 id="question-shortcut-heading">Быстрый вопрос</h3>
          <form class="inline-controls" @submit.prevent="state.configureQuestionShortcut(questionShortcut)">
            <label class="field">Сочетание для вопроса
              <input v-model="questionShortcut" autocomplete="off" placeholder="Ctrl+Alt+J" />
            </label>
            <button type="submit" class="quiet">Сохранить</button>
          </form>
          <p v-if="state.diagnostics?.question_shortcut_detail" role="status">{{ state.diagnostics.question_shortcut_detail }}</p>
        </section>
        <section class="settings-group" aria-labelledby="speech-settings">
          <h3 id="speech-settings">Реплики рядом с героиней</h3>
          <div class="inline-controls" role="group" aria-label="Вид реакции">
            <button type="button" class="quiet" :aria-pressed="state.settings.speech_mode !== 'speech'"
              @click="state.updateSettings({ speech_mode: 'gesture' })">Только жест</button>
            <button type="button" class="quiet" :aria-pressed="state.settings.speech_mode === 'speech'"
              @click="state.updateSettings({ speech_mode: 'speech' })">Реплики</button>
          </div>
          <label class="switch-field"><span>Тишина</span><input type="checkbox" role="switch" :checked="state.settings.speech_quiet"
            @change="state.updateSettings({ speech_quiet: ($event.target as HTMLInputElement).checked })" /></label>
          <label class="switch-field"><span>Мысли при долгом ожидании</span><input type="checkbox" role="switch"
            :checked="state.settings.speech_thoughts !== false" :disabled="state.settings.speech_mode !== 'speech'"
            @change="state.updateSettings({ speech_thoughts: ($event.target as HTMLInputElement).checked })" /></label>
          <label class="switch-field"><span>Комментарии в игре</span><input type="checkbox" role="switch" :checked="state.settings.speech_game"
            @change="state.updateSettings({ speech_game: ($event.target as HTMLInputElement).checked })" /></label>
          <label v-if="state.settings.speech_game" class="field">Угол для комментариев
            <select :value="state.settings.speech_corner ?? 'top_left'"
              @change="state.updateSettings({ speech_corner: ($event.target as HTMLSelectElement).value as SpeechCorner })">
              <option value="top_left">Верхний левый</option><option value="top_right">Верхний правый</option>
              <option value="bottom_left">Нижний левый</option><option value="bottom_right">Нижний правый</option>
            </select>
          </label>
          <div class="inline-controls">
            <button type="button" class="quiet" :disabled="Boolean(state.active || state.settings.speech_quiet)" @click="state.previewUtterance">Проверить</button>
            <button type="button" class="quiet" :disabled="!state.utterance" @click="state.stopUtterance()">Остановить реплику</button>
          </div>
        </section>
        <section v-if="gameScene" class="settings-group" aria-labelledby="match-settings">
          <h3 id="match-settings">Матч</h3>
          <p v-if="state.match?.outcome" role="status">{{ state.match.outcome === 'win' ? 'Победа отмечена' : 'Поражение отмечено' }}</p>
          <p v-if="state.matchResolutionRequired" role="status">Выбери «Следующий матч», чтобы отметить новый исход.</p>
          <div class="inline-controls">
            <button type="button" class="quiet" :disabled="!state.profile || state.sceneBusy || state.matchResolutionRequired" @click="state.reportOutcome('win')">Победа</button>
            <button type="button" class="quiet" :disabled="!state.profile || state.sceneBusy || state.matchResolutionRequired" @click="state.reportOutcome('loss')">Поражение</button>
            <button type="button" class="quiet" :disabled="!state.profile || state.sceneBusy" @click="state.nextMatch">Следующий матч</button>
          </div>
        </section>
        <WalkSettings v-if="state.profile" :profile="state.profile" :diagnostics="state.diagnostics" :space="state.overlaySpace"
          :busy="state.profileBusy" @pin="state.togglePin" @save="state.saveProfile(state.profile!.id, $event)"
          :desktop-active="state.mode === 'desktop'" :initiative-reason="state.desktopInitiativeReason" @refresh="state.refreshOverlaySpace" />
      </SystemSettings>

      <section v-else class="workspace chat" aria-labelledby="chat-heading">
        <header class="workspace-head chat-head">
          <div><h2 id="chat-heading">Диалог</h2><p class="provider"><span :class="{ connected: state.model && !state.modelBlocked }"></span>{{ state.backendLabels[state.modelBackend] }}</p></div>
          <div class="model-controls">
            <select aria-label="Локальная модель" :value="state.model" :disabled="!state.models.length || state.preparing || Boolean(state.active)"
              @change="state.updateSettings({ model: ($event.target as HTMLSelectElement).value })">
              <option v-if="state.model && !state.models.includes(state.model)" :value="state.model" disabled>{{ state.model }} · недоступна</option>
              <option v-else-if="!state.models.length" value="">{{ state.modelBusy ? 'Поиск моделей…' : 'Нет модели' }}</option>
              <option v-for="item in state.models" :key="item" :value="item">{{ item }}</option>
            </select>
            <button class="quiet icon-button" type="button" aria-label="Обновить список моделей" title="Обновить список моделей" :disabled="state.modelBusy" @click="state.loadModels">↻</button>
            <button class="quiet clear-button" type="button" :disabled="!hasChatState || attachmentBusy" @click="state.clearChat()">Очистить</button>
          </div>
        </header>
        <div class="chat-context">
          <label>Ситуация
            <select aria-label="Ситуация" :value="state.chat.mode" :disabled="Boolean(state.active) || attachmentBusy"
              @change="state.setChatMode(($event.target as HTMLSelectElement).value as ChatMode)">
              <option v-for="(label, name) in chatModes" :key="name" :value="name">{{ label }}</option>
            </select>
          </label>
          <label>Тема
            <select aria-label="Тема" :value="state.chat.scenario ?? ''" :disabled="!state.profile || Boolean(state.active) || attachmentBusy" @change="changeScenario">
              <option value="">Свободная</option>
              <option v-for="(label, name) in scenarioLabels" :key="name" :value="name">{{ label }}</option>
            </select>
          </label>
          <button type="button" class="quiet" :disabled="attachmentBusy" @click="state.clearChat(true)">Новая тема</button>
          <button v-if="state.cooler && feedbackItem" type="button" class="quiet" :disabled="state.profileBusy || Boolean(state.active)"
            @click="state.giveFeedback(feedbackItem, 'resume_tone')">Вернуть обычный тон</button>
        </div>
        <div v-if="(gameScene || state.match?.outcome || state.matchResolutionRequired) && state.companion"
          class="chat-context match-context" role="group" aria-label="Исход матча">
          <template v-if="state.match?.outcome || state.matchResolutionRequired">
            <p v-if="state.matchResolutionRequired" role="status">Выбери «Следующий матч», чтобы отметить новый исход.</p>
            <p v-else role="status">{{ state.match?.outcome === 'win' ? 'Победа отмечена' : 'Поражение отмечено' }}</p>
            <button type="button" class="quiet" :disabled="state.sceneBusy" @click="state.nextMatch">Следующий матч</button>
          </template>
          <template v-else>
            <span>Исход матча</span>
            <button type="button" class="quiet"
              :disabled="state.sceneBusy" @click="state.reportOutcome('win')">Победа</button>
            <button type="button" class="quiet"
              :disabled="state.sceneBusy" @click="state.reportOutcome('loss')">Поражение</button>
          </template>
        </div>

        <div ref="thread" class="workspace-body thread" role="log" aria-label="Диалог с героиней">
          <div v-if="!state.chat.exchanges.length" class="empty-chat">
            <div class="empty-mark" aria-hidden="true">✦</div>
            <h3>{{ state.character ? 'Что обсуждаем?' : 'Выбери героиню' }}</h3>
            <p v-if="state.character">Напиши вопрос или приложи до двух фрагментов, чтобы сравнить снаряжение.</p>
            <button v-if="state.character" class="example" type="button" @click="example(state.character.example)">{{ state.character.example }} <span aria-hidden="true">↗</span></button>
            <div v-if="state.character" class="topic-shortcuts">
              <button class="quiet" type="button" @click="compare">Сравнить две карточки</button>
              <button v-for="suggestion in adviceExamples" :key="suggestion" class="quiet" type="button" @click="example(suggestion)">{{ suggestion }}</button>
            </div>
          </div>
          <article v-for="item in state.chat.exchanges" :key="item.id" class="exchange">
            <p class="user-message">{{ item.question }} <small v-if="item.attachmentCount">Фрагменты · {{ item.attachmentCount }}</small></p>
            <div v-if="item.answer || item.state === 'thinking' || item.state === 'talking'" class="assistant-message">
              <strong>{{ state.profile?.name }}</strong>
              <p v-if="item.answer">{{ item.answer }}</p>
              <p v-else class="subtle">Ожидаю первый фрагмент…</p>
              <small v-if="item.timing" class="subtle">{{ item.timing }}</small>
              <small v-if="item.state === 'cancelled' || item.state === 'error'" class="subtle">Ответ прерван</small>
              <div v-if="item.state === 'complete' && !item.feedbackClosed" class="reactions" role="group" aria-label="Отклик на ответ">
                <button class="quiet" type="button" :aria-pressed="Boolean(item.liked)" :disabled="state.profileBusy || Boolean(state.active)"
                  @click="state.giveFeedback(item, item.liked ? 'undo' : 'like')">Мне приятно</button>
                <button class="quiet" type="button" :disabled="state.profileBusy || Boolean(state.active)"
                  @click="state.giveFeedback(item, 'cooler')">Чуть сдержаннее</button>
                <button v-if="state.canReplyTo(item)" class="quiet" type="button" :disabled="Boolean(state.active)"
                  @click="reply(item)">Ответить на совет</button>
              </div>
              <small v-if="item.state === 'complete' && state.character?.id === 'yoruichi' && state.companion?.affinity_mode" class="subtle">
                {{ state.companion.affinity_mode === 'off' ? 'Автооценка выключена' : state.companion.affinity_mode === 'shadow'
                  ? 'Оценка пробная, балл не меняется' : 'Автооценка учитывает подтверждённые поступки' }}
              </small>
            </div>
          </article>
        </div>

        <p v-if="state.preparing || state.chat.notice || state.streamStatus || state.modelNotice" class="notice chat-notice" role="status">{{ state.preparing ? 'Подготовка запроса…' : state.chat.notice || state.streamStatus || state.modelNotice }}</p>
        <form v-if="!state.surface" class="composer" @submit.prevent="state.submit()">
          <div v-if="state.chat.relatedAnswerId" class="chat-link">
            <span>Ответ на совет</span>
            <button v-if="state.chat.missingAdvice" type="button" class="quiet" @click="state.retryAsNew">Отправить как новый вопрос</button>
            <button type="button" class="quiet" aria-label="Снять привязку к совету" @click="state.chat.relatedAnswerId = undefined; state.chat.missingAdvice = undefined">×</button>
          </div>
          <div v-else-if="state.chat.discussChoice" class="chat-link">
            <span>Обсуждение выбора</span>
            <button type="button" class="quiet" aria-label="Закрыть обсуждение выбора" @click="state.chat.discussChoice = undefined">×</button>
          </div>
          <div v-if="state.chat.attachments.length" class="attachments" aria-label="Подтверждённые фрагменты">
            <div v-for="(attachment, index) in state.chat.attachments" :key="`${index}-${attachment.label}`" class="attachment">
              <img :src="attachment.url" :alt="`Фрагмент ${index + 1}`" />
              <div><strong>Фрагмент {{ index + 1 }}</strong><small>{{ attachment.width }} × {{ attachment.height }}</small>
                <div class="attachment-actions">
                  <button type="button" class="quiet" :disabled="attachmentBusy" @click="openFiles(index)">Заменить</button>
                  <button v-if="state.chat.attachments.length === 2" type="button" class="quiet" :disabled="attachmentBusy"
                    :aria-label="index === 0 ? 'Поставить фрагмент вторым' : 'Поставить фрагмент первым'" @click="state.reorder(index, index === 0 ? 1 : -1)">{{ index === 0 ? '→' : '←' }}</button>
                  <button type="button" class="quiet" :disabled="attachmentBusy" :aria-label="`Удалить фрагмент ${index + 1}`" @click="state.chat.attachments.splice(index, 1)">×</button>
                </div>
              </div>
            </div>
          </div>
          <textarea ref="questionInput" v-model="state.chat.draft" aria-label="Сообщение" rows="2" maxlength="4000"
            :disabled="!state.profile || busyHere || state.clearing" placeholder="Задай вопрос героине…" @keydown="submitKey"></textarea>
          <div class="composer-actions">
            <button class="quiet" type="button" :disabled="!state.profile || attachmentBusy || state.chat.attachments.length >= 2" @click="openFiles()">Добавить файл</button>
            <button v-if="state.character?.id === 'yoruichi' && !state.chat.relatedAnswerId && !state.chat.discussChoice" class="quiet"
              type="button" :disabled="attachmentBusy" @click="discussChoice">Обсудить мой выбор</button>
            <button v-if="state.captureBusy" class="quiet" type="button" @click="state.cancelCapture()">Отменить захват</button>
            <template v-else>
              <button v-for="(label, kind) in { window: 'Снять окно', display: 'Снять дисплей' }" :key="kind"
                class="quiet" type="button" :disabled="!state.profile || attachmentBusy || state.chat.attachments.length >= 2 ||
                  state.diagnostics?.[kind === 'window' ? 'capture_window' : 'capture_display'] === false"
                :title="state.diagnostics?.capture_detail" @click="state.capture(kind)">{{ label }}</button>
            </template>
            <span class="capacity" :title="'Можно вставить снимок из буфера обмена'">{{ state.chat.attachments.length }} / 2</span>
            <button v-if="state.active || state.preparing" class="primary stop" :disabled="state.active?.stopping" type="button" @click="state.stop">{{ state.active?.stopping ? 'Остановка…' : 'Остановить' }}</button>
            <button v-if="!state.active && !state.preparing && state.chat.bypass" class="quiet" type="button"
              :disabled="!state.chat.draft.trim() || attachmentBusy || state.profileBusy || Boolean(state.serviceError) || state.modelBlocked"
              @click="state.submit(true)">Отправить как есть</button>
            <button v-if="!state.active && !state.preparing && state.chat.attachments.length" class="quiet" type="button"
              :disabled="!state.chat.draft.trim() || attachmentBusy || state.profileBusy || Boolean(state.serviceError) || state.modelBlocked"
              :aria-describedby="state.replyHint ? 'reply-hint' : undefined"
              @click="state.submit(false, true)">Спросить и вернуться к героине</button>
            <button v-if="!state.active && !state.preparing" class="primary" type="submit" :disabled="!state.profile || !state.chat.draft.trim() || attachmentBusy || state.profileBusy || Boolean(state.serviceError) || state.modelBlocked">
              {{ target && (target.state === 'error' || target.state === 'cancelled') && target.question === state.chat.draft.trim() ? 'Повторить' : 'Отправить' }} <span aria-hidden="true">↑</span>
            </button>
          </div>
          <p v-if="!state.active && state.chat.attachments.length && state.replyHint" id="reply-hint" class="subtle">{{ state.replyHint }}</p>
        </form>
        <footer v-else class="workspace-footer">
          <button type="button" class="primary" @click="state.showSurface('compose')">Спросить</button>
        </footer>
        <footer class="chat-footer">Локальная модель · Диалоги хранятся до выхода</footer>
      </section>
    </main>
  </div>
  <input ref="fileInput" type="file" accept="image/png,image/jpeg,image/webp" hidden @change="fileChange" @cancel="filePicking = false" />
  <CaptureSourceDialog v-if="state.captureSources" :kind="state.captureSources.kind" :items="state.captureSources.items"
      @select="state.selectCaptureSource" @cancel="state.cancelCapture" />
    <CropDialog v-if="state.pendingCrop" :key="state.pendingCrop.id" :source="state.pendingCrop.data"
      :label="state.pendingCrop.label" :capture="state.pendingCrop.capture" @complete="state.acceptCrop" @cancel="state.cancelCrop" />
    <ConfirmDialog v-if="state.prompt" v-bind="state.prompt" @close="state.answerPrompt" />
  <span class="visually-hidden" role="status">{{ state.currentAnswer ? 'Ответ готов к чтению.' : '' }}</span>
</template>
