<script setup lang="ts">
import { onMounted, ref } from 'vue';
import type { Attachment } from './domain';

defineProps<{ title: string; text: string; accept: string; alternative?: string; attachments?: Attachment[]; question?: string }>();
const emit = defineEmits<{ close: [choice: 'accept' | 'cancel' | 'alternative'] }>();
const dialog = ref<HTMLDialogElement>();
onMounted(() => dialog.value?.showModal());
</script>

<template>
  <dialog ref="dialog" class="dialog prompt-dialog" aria-labelledby="prompt-title" @cancel.prevent="emit('close', 'cancel')">
    <header class="dialog-head"><div><h2 id="prompt-title">{{ title }}</h2><p>{{ text }}</p></div></header>
    <p v-if="question" class="prompt-question">{{ question }}</p>
    <ul v-if="attachments?.length" class="prompt-fragments" aria-label="Фрагменты к запросу">
      <li v-for="(attachment, index) in attachments" :key="index">
        <img :src="attachment.url" :alt="`Фрагмент ${index + 1}`">
      </li>
    </ul>
    <footer class="dialog-actions">
      <button class="quiet" type="button" autofocus @click="emit('close', 'cancel')">Отмена</button>
      <button v-if="alternative" class="quiet" type="button" @click="emit('close', 'alternative')">{{ alternative }}</button>
      <button class="primary" type="button" @click="emit('close', 'accept')">{{ accept }}</button>
    </footer>
  </dialog>
</template>

<style scoped>
.dialog-head p, .prompt-question { overflow-wrap: anywhere; }
.prompt-question { max-height: 7rem; overflow: auto; white-space: pre-wrap; }
.prompt-fragments { display: flex; flex-wrap: wrap; gap: .5rem; padding: 0; list-style: none; }
.prompt-fragments img { display: block; width: 76px; height: 54px; object-fit: contain; }
</style>
