<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { isAnimatedLook, stillUrl } from '../../web/atelier/assets.js';
import Avatar from './Avatar.vue';
import CaptureSourceDialog from './CaptureSourceDialog.vue';
import ConfirmDialog from './ConfirmDialog.vue';
import CropDialog from './CropDialog.vue';
import ProfileEditor from './ProfileEditor.vue';
import SystemSettings from './SystemSettings.vue';
import { avatarSettings, levels, previewLevel } from './domain';
import { hasGestureZones } from './gesture-zones';
import { useDesktop } from './useDesktop';
import type { CharacterId, Profile, Vote } from './types';

const state = reactive(useDesktop());
const page = ref<'chat' | 'profile' | 'system'>('chat');
const draft = ref<Profile>();
const visibleProfile = computed(() => draft.value ?? state.profile);
const displayAvatar = computed(() => {
  if (!visibleProfile.value) return;
  const settings = avatarSettings(visibleProfile.value);
  if (draft.value) settings.level = previewLevel(draft.value.score);
  return settings;
});
const hasAnimatedLook = computed(() => {
  const avatar = displayAvatar.value;
  return avatar !== undefined && isAnimatedLook(avatar.look ?? avatar.id);
});
const canTouchLook = computed(() => {
  const avatar = displayAvatar.value;
  return avatar !== undefined && hasGestureZones(avatar.look ?? avatar.id);
});
const fileInput = ref<HTMLInputElement>();
const thread = ref<HTMLElement>();
const questionInput = ref<HTMLTextAreaElement>();
const replacement = ref<number>();
const busyHere = computed(() => state.active?.character === state.character?.id && state.active !== undefined);
const attachmentBusy = computed(() => busyHere.value || state.captureBusy || state.inputBusy || state.preparing || Boolean(state.pendingCrop));
const hasChatState = computed(() => Boolean(state.chat.exchanges.length || state.chat.draft || state.chat.attachments.length));
const target = computed(() => state.chat.exchanges.at(-1));

function edit() {
  if (!state.profile) return;
  draft.value = { ...state.profile };
  page.value = 'profile';
}

function closePage() { page.value = 'chat'; draft.value = undefined; }
function system() { draft.value = undefined; page.value = page.value === 'system' ? 'chat' : 'system'; }

function choose(id: CharacterId) { closePage(); state.choose(id); }

async function persist() {
  const next = draft.value;
  if (!next || !state.profile || !next.name.trim()) return;
  const { id, level: _level, stage: _stage, ...editable } = { ...next, name: next.name.trim() };
  const previous = state.profile;
  const patch = Object.fromEntries(Object.entries(editable).filter(([key, value]) => previous[key as keyof Profile] !== value));
  if (await state.saveProfile(id, patch)) closePage();
}

async function reset() {
  const id = draft.value?.id;
  if (id && await state.ask({ title: 'Вернуть исходный профиль?',
    text: 'Внешность, манера общения и взаимность вернутся к начальным значениям.', accept: 'Вернуть профиль' }) === 'accept' &&
    await state.saveProfile(id)) closePage();
}

function openFiles(index?: number) {
  replacement.value = index;
  if (!fileInput.value) return;
  fileInput.value.multiple = index === undefined;
  fileInput.value.click();
}

function fileChange(event: Event) {
  const node = event.target as HTMLInputElement;
  const selected = Array.from(node.files ?? []);
  node.value = '';
  if (selected.length) void state.addFiles(selected, replacement.value, 'import');
  replacement.value = undefined;
}

function paste(event: ClipboardEvent) {
  if (page.value !== 'chat' || state.pendingCrop || state.prompt || attachmentBusy.value) return;
  const files = event.clipboardData?.files;
  if (files?.length) {
    event.preventDefault();
    void state.addFiles(files, undefined, 'paste');
  }
}

function shortcut(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || state.pendingCrop || state.captureSources || state.prompt) return;
  event.preventDefault();
  if (page.value !== 'chat') closePage();
  else if (state.profile) void state.setMode('observe');
}

function submitKey(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  void state.submit();
}

function example(value: string) {
  state.chat.draft = value;
  state.point();
  questionInput.value?.focus();
}

const reactions: { kind: Vote; label: string }[] = [
  { kind: 'warm', label: 'Мне приятно' }, { kind: 'less', label: 'Чуть сдержаннее' },
];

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
onMounted(() => { document.addEventListener('keydown', shortcut); document.addEventListener('paste', paste); });
onBeforeUnmount(() => { document.removeEventListener('keydown', shortcut); document.removeEventListener('paste', paste); });
</script>

<template>
  <div class="app-shell">
    <header class="topbar">
      <a class="brand" href="#dialogue" @click.prevent="closePage()"><span class="brand-mark" aria-hidden="true">✦</span>Companion Lab</a>
      <div class="topbar-actions">
        <button class="quiet" type="button" title="Показать героиню поверх окон" :disabled="!state.profile" @click="state.setMode('observe')">Наблюдение</button>
        <button class="quiet" type="button" title="Скрыть героиню и панель" @click="state.setMode('hidden')">Скрыть</button>
        <button class="quiet" type="button" :aria-pressed="page === 'system'" @click="system">Настройки</button>
      </div>
    </header>

    <div v-if="state.serviceError" class="banner" role="alert"><span>{{ state.serviceError }}</span>
      <button class="quiet" type="button" :disabled="state.loading" @click="state.initialize(true)">Перезапустить службу</button>
    </div>
    <div v-if="state.actionError" class="banner" role="alert"><span>{{ state.actionError }}</span>
      <button class="quiet icon-button" type="button" aria-label="Закрыть уведомление" @click="state.announce('')">×</button>
    </div>

    <main id="dialogue" class="main-grid">
      <aside class="character-card" aria-label="Героиня">
        <div class="stage" :class="state.character ? `stage--${state.character.id}` : ''">
          <div class="stage-controls" v-if="visibleProfile">
            <div class="stage-actions">
              <button type="button" class="quiet stage-edit" :disabled="busyHere" @click="state.greet(visibleProfile)">Поздороваться</button>
              <button v-if="canTouchLook" type="button" class="quiet stage-edit" :aria-pressed="state.gesturesEnabled"
                :disabled="!visibleProfile.motion" @click="state.setGesturesEnabled(!state.gesturesEnabled)">Касания</button>
            </div>
            <button type="button" class="quiet stage-edit" :disabled="busyHere || page === 'profile'" @click="edit">Настроить</button>
          </div>
          <Avatar v-if="displayAvatar && visibleProfile" :key="state.character?.id" :settings="displayAvatar" :name="visibleProfile.name"
            view="2d" :animation="state.animation" :interactive="canTouchLook && state.gesturesEnabled" :active="state.mode === 'panel'" effects
            @gesture="state.gesture" />
          <p v-else class="stage-placeholder" role="status">{{ state.loading ? 'Запуск локальной службы…' : 'Героини загружаются из локальной службы.' }}</p>
          <p v-if="state.greetingText" class="stage-message" role="status">{{ state.greetingText }}</p>
          <p v-else-if="visibleProfile && !hasAnimatedLook" class="stage-message">Этот облик доступен как иллюстрация.</p>
        </div>
        <div v-if="visibleProfile && state.character" class="character-info">
          <p class="character-role">{{ state.character.role }}</p>
          <h1>{{ visibleProfile.name || state.character.name }}</h1>
          <p class="tagline">{{ state.character.tagline }}</p>
          <button type="button" class="bond" :disabled="busyHere || page === 'profile'" @click="edit">
            <span>{{ draft ? levels[previewLevel(draft.score) - 1] : visibleProfile.stage }}</span>
            <span>{{ visibleProfile.score }} / 100</span>
            <progress :value="visibleProfile.score" max="100" aria-label="Уровень взаимности"></progress>
          </button>
        </div>
        <nav v-if="state.cast.length" class="cast" aria-label="Выбор героини">
          <button v-for="person in state.cast" :key="person.id" :aria-pressed="state.character?.id === person.id" type="button" @click="choose(person.id)">
            <img class="cast-avatar" :src="stillUrl(state.profiles[person.id]?.look ?? person.id)" alt="">
            <span>{{ state.profiles[person.id]?.name ?? person.name }}</span>
          </button>
        </nav>
      </aside>

      <ProfileEditor v-if="page === 'profile' && draft" v-model="draft" :busy="state.profileBusy" :looks="state.character?.looks"
        @save="persist" @reset="reset" @close="closePage" @greet="state.greet(draft && { ...draft, level: previewLevel(draft.score) })" />
      <SystemSettings v-else-if="page === 'system'" :settings="state.settings" :diagnostics="state.diagnostics" :has-model="Boolean(state.model)"
        :vision="state.vision" @close="closePage" @scale="state.updateSettings({ overlay_scale: $event })" @move="state.position"
        @shortcut="state.configureShortcut" @refresh="state.getDiagnostics" @quit="state.quit" @verify="state.verifyVision" @vision="state.markCapability" />

      <section v-else class="workspace chat" aria-labelledby="chat-heading">
        <header class="workspace-head chat-head">
          <div><h2 id="chat-heading">Диалог</h2><p class="provider"><span :class="{ connected: state.model }"></span>LM Studio</p></div>
          <div class="model-controls">
            <select aria-label="Локальная модель" :value="state.model" :disabled="!state.models.length || state.preparing || Boolean(state.active)"
              @change="state.updateSettings({ model: ($event.target as HTMLSelectElement).value })">
              <option v-if="!state.models.length" value="">{{ state.modelBusy ? 'Поиск моделей…' : 'Нет модели' }}</option>
              <option v-for="item in state.models" :key="item" :value="item">{{ item }}</option>
            </select>
            <button class="quiet icon-button" type="button" aria-label="Обновить список моделей" title="Обновить список моделей" :disabled="state.modelBusy" @click="state.loadModels">↻</button>
            <button class="quiet clear-button" type="button" :disabled="!hasChatState || busyHere" @click="state.clearChat">Очистить</button>
          </div>
        </header>

        <div ref="thread" class="workspace-body thread" role="log" aria-label="Диалог с героиней">
          <div v-if="!state.chat.exchanges.length" class="empty-chat">
            <div class="empty-mark" aria-hidden="true">✦</div>
            <h3>{{ state.character ? 'Что обсуждаем?' : 'Выбери героиню' }}</h3>
            <p v-if="state.character">Напиши вопрос или приложи до двух фрагментов, чтобы сравнить снаряжение.</p>
            <button v-if="state.character" class="example" type="button" @click="example(state.character.example)">{{ state.character.example }} <span aria-hidden="true">↗</span></button>
          </div>
          <article v-for="item in state.chat.exchanges" :key="item.id" class="exchange">
            <p class="user-message">{{ item.question }} <small v-if="item.attachmentCount">Фрагменты · {{ item.attachmentCount }}</small></p>
            <div v-if="item.answer || item.state === 'thinking' || item.state === 'talking'" class="assistant-message">
              <strong>{{ state.profile?.name }}</strong>
              <p v-if="item.answer">{{ item.answer }}</p>
              <p v-else class="subtle">Ожидаю первый фрагмент…</p>
              <small v-if="item.timing" class="subtle">{{ item.timing }}</small>
              <small v-if="item.state === 'cancelled' || item.state === 'error'" class="subtle">Ответ прерван</small>
              <div v-if="item.state === 'complete' && state.profile?.auto" class="reactions" role="group" aria-label="Оценить ответ">
                <button v-for="vote in reactions" :key="vote.kind" class="quiet" type="button" :aria-pressed="item.feedback === vote.kind"
                  :disabled="state.profileBusy || Boolean(state.active)" @click="state.character && state.react(state.character.id, item, vote.kind)">{{ vote.label }}</button>
              </div>
            </div>
          </article>
        </div>

        <p v-if="state.chat.notice || state.modelError" class="notice chat-notice" role="status">{{ state.chat.notice || state.modelError }}</p>
        <form class="composer" @submit.prevent="state.submit">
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
            :disabled="!state.profile || busyHere || state.preparing" placeholder="Задай вопрос героине…" @keydown="submitKey"></textarea>
          <div class="composer-actions">
            <input ref="fileInput" type="file" accept="image/png,image/jpeg,image/webp" hidden @change="fileChange" />
            <button class="quiet" type="button" :disabled="!state.profile || attachmentBusy || state.chat.attachments.length >= 2" @click="openFiles()">Добавить файл</button>
            <button v-if="state.captureBusy" class="quiet" type="button" @click="state.cancelCapture()">Отменить захват</button>
            <template v-else>
              <button v-for="(label, kind) in { window: 'Снять окно', display: 'Снять дисплей' }" :key="kind"
                class="quiet" type="button" :disabled="!state.profile || attachmentBusy || state.chat.attachments.length >= 2 ||
                  state.diagnostics?.[kind === 'window' ? 'capture_window' : 'capture_display'] === false"
                :title="state.diagnostics?.capture_detail" @click="state.capture(kind)">{{ label }}</button>
            </template>
            <span class="capacity" :title="'Можно вставить снимок из буфера обмена'">{{ state.chat.attachments.length }} / 2</span>
            <button v-if="state.active" class="primary stop" :disabled="state.active.stopping" type="button" @click="state.stop">{{ state.active.stopping ? 'Остановка…' : 'Остановить' }}</button>
            <button v-else class="primary" type="submit" :disabled="!state.model || !state.chat.draft.trim() || state.preparing || attachmentBusy || state.profileBusy || Boolean(state.serviceError)">
              {{ target && (target.state === 'error' || target.state === 'cancelled') && target.question === state.chat.draft.trim() ? 'Повторить' : 'Отправить' }} <span aria-hidden="true">↑</span>
            </button>
          </div>
        </form>
        <footer class="chat-footer">Локальная модель · Диалоги хранятся до выхода</footer>
      </section>
    </main>
    <CaptureSourceDialog v-if="state.captureSources" :kind="state.captureSources.kind" :items="state.captureSources.items"
      @select="state.selectCaptureSource" @cancel="state.cancelCapture" />
    <CropDialog v-if="state.pendingCrop" :key="state.pendingCrop.id" :source="state.pendingCrop.data"
      :label="state.pendingCrop.label" :capture="state.pendingCrop.capture" @complete="state.acceptCrop" @cancel="state.cancelCrop" />
    <ConfirmDialog v-if="state.prompt" v-bind="state.prompt" @close="state.answerPrompt" />
  </div>
</template>
