<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import type { Attachment } from './domain';

const props = defineProps<{
  kind: 'home' | 'compose' | 'read';
  name: string;
  draft: string;
  text?: string;
  status?: string;
  destination?: string;
  busy: boolean;
  preparing: boolean;
  connectionBlocked: boolean;
  otherHistory: boolean;
  canSend: boolean;
  canAttach: boolean;
  ready: boolean;
  retry: boolean;
  loading: boolean;
  attachments: Attachment[];
  canCaptureWindow: boolean;
  canCaptureDisplay: boolean;
}>();
const emit = defineEmits<{
  'update:draft': [value: string];
  ask: []; close: []; send: []; read: []; stop: []; settings: [];
  follow: []; copy: []; file: []; remove: [index: number]; capture: [kind: 'window' | 'display'];
}>();

const editor = ref<HTMLTextAreaElement>();
const answer = ref<HTMLElement>();
const attachmentsOpen = ref(false);

function fit() {
  const field = editor.value;
  if (!field) return;
  field.style.height = 'auto';
  field.style.height = `${Math.min(field.scrollHeight + 2, 112)}px`;
}

function enter(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat && props.canSend) emit('send');
}

function focus() {
  (props.kind === 'compose' ? editor.value : props.kind === 'read' ? answer.value : undefined)?.focus();
}

function closeAttachments(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || !attachmentsOpen.value) return;
  event.preventDefault();
  attachmentsOpen.value = false;
}

watch([() => props.kind, () => props.draft], () => void nextTick(fit), { immediate: true });
watch(() => props.kind, () => { attachmentsOpen.value = false; });
defineExpose({ focus });
</script>

<template>
  <section class="near-avatar" :aria-label="kind === 'read' ? 'Ответ героини' : 'Разговор с героиней'" @keydown="closeAttachments">
    <div v-if="kind === 'home'" class="near-avatar-actions" role="group" aria-label="Разговор">
      <button v-if="busy || preparing" class="quiet" type="button" @click="emit('stop')">Остановить</button>
      <button v-else class="primary" type="button" :disabled="loading" @click="emit('ask')">{{ retry ? 'Повторить' : 'Спросить' }}</button>
      <button v-if="ready" class="quiet" type="button" @click="emit('read')">Читать</button>
      <button class="quiet icon-button" type="button" aria-label="Настройки" title="Настройки" @click="emit('settings')">⚙</button>
    </div>
    <template v-else>
      <header class="near-avatar-head">
        <h1>{{ name }}</h1>
        <button type="button" class="quiet icon-button" aria-label="Свернуть" title="Свернуть" @click="emit('close')">−</button>
      </header>
      <form v-if="kind === 'compose'" class="near-avatar-form" @submit.prevent="canSend && emit('send')">
        <p v-if="destination && !connectionBlocked" class="near-avatar-status">{{ destination }}</p>
        <p v-if="otherHistory" class="near-avatar-status">История другого подключения не будет отправлена.</p>
        <p v-if="status" class="near-avatar-status" role="status">{{ status }}</p>
        <ul v-if="attachments.length" class="near-avatar-files" aria-label="Подтверждённые фрагменты">
          <li v-for="(attachment, index) in attachments" :key="index">
            <img :src="attachment.url" :alt="attachment.label">
            <button type="button" class="quiet icon-button" :disabled="busy || preparing" :aria-label="`Удалить фрагмент ${index + 1}`"
              @click="emit('remove', index)">×</button>
          </li>
        </ul>
        <textarea ref="editor" :value="draft" aria-label="Вопрос" :disabled="busy" maxlength="4000" rows="1"
          placeholder="О чём спросить?" @input="emit('update:draft', ($event.target as HTMLTextAreaElement).value)" @keydown="enter"></textarea>
        <div v-if="attachmentsOpen" class="near-avatar-actions" role="group" aria-label="Добавить фрагмент">
          <button type="button" class="quiet" :disabled="!canAttach" @click="attachmentsOpen = false; emit('file')">Файл</button>
          <button v-if="canCaptureWindow" type="button" class="quiet" :disabled="!canAttach"
            @click="attachmentsOpen = false; emit('capture', 'window')">Снять окно</button>
          <button v-if="canCaptureDisplay" type="button" class="quiet" :disabled="!canAttach"
            @click="attachmentsOpen = false; emit('capture', 'display')">Снять дисплей</button>
        </div>
        <div class="near-avatar-actions near-avatar-foot">
          <button class="quiet icon-button" type="button" aria-label="Добавить вложение" title="Добавить вложение"
            :aria-expanded="attachmentsOpen" :disabled="!canAttach" @click="attachmentsOpen = !attachmentsOpen">📎</button>
          <button v-if="busy || preparing" class="primary stop" type="button" @click="emit('stop')">Остановить</button>
          <button v-else-if="connectionBlocked" class="quiet" type="button" @click="emit('settings')">Настройки</button>
          <button v-else class="primary" type="submit" :disabled="!canSend">Отправить</button>
        </div>
      </form>
      <template v-else>
        <article ref="answer" tabindex="0" class="near-avatar-answer" aria-label="Полный ответ">{{ text }}</article>
        <p v-if="status" class="near-avatar-status" role="status">{{ status }}</p>
        <div class="near-avatar-actions near-avatar-foot">
          <button type="button" class="quiet" @click="emit('copy')">Копировать</button>
          <button type="button" class="primary" :disabled="busy" @click="emit('follow')">Уточнить</button>
        </div>
      </template>
    </template>
  </section>
</template>

<style scoped>
.near-avatar {
  display: grid;
  align-content: start;
  gap: 10px;
  padding: 11px 13px;
  min-width: 0;
  color: var(--text);
  background: #282337;
  --text: #fffaff;
  --subtle: #cfc2dd;
  --line: #605572;
  --mint: #e9d8fc;
  --mint-ink: #252239;
  --soft-mint: #44394f;
  --focus: #e9d8fc;
}
.near-avatar-head, .near-avatar-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 8px; }
.near-avatar-head, .near-avatar-foot { justify-content: space-between; }
.near-avatar-head h1 { font-size: .98rem; letter-spacing: -.015em; overflow-wrap: anywhere; min-width: 0; }
.near-avatar-form { display: grid; gap: 8px; min-width: 0; }
.near-avatar-form textarea { resize: none; width: 100%; line-height: 22px; min-height: 40px; background: #1c1829; }
.near-avatar-actions button { min-height: 36px; }
.near-avatar-actions .primary:hover:enabled { color: #252239; background: #f3e7ff; }
.near-avatar-status { font-size: .85rem; color: var(--subtle); overflow-wrap: anywhere; max-height: 72px; overflow: auto; }
.near-avatar-answer { min-width: 0; max-height: min(390px, max(100px, calc(100dvh - 117px))); overflow: auto;
  background: #1c1829; border: 1px solid var(--line); border-radius: 9px; padding: 10px 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
.near-avatar-files { display: flex; gap: 7px; list-style: none; padding: 0; margin: 0; }
.near-avatar-files li { display: flex; align-items: center; gap: 3px; border: 1px solid var(--line); border-radius: 8px; padding: 3px; }
.near-avatar-files img { width: 45px; height: 36px; object-fit: contain; background: #1c1829; border-radius: 5px; }
</style>
