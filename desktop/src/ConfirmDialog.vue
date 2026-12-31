<script setup lang="ts">
import { onMounted, ref } from 'vue';

defineProps<{ title: string; text: string; accept: string; alternative?: string }>();
const emit = defineEmits<{ close: [choice: 'accept' | 'cancel' | 'alternative'] }>();
const dialog = ref<HTMLDialogElement>();
onMounted(() => dialog.value?.showModal());
</script>

<template>
  <dialog ref="dialog" class="dialog prompt-dialog" aria-labelledby="prompt-title" @cancel.prevent="emit('close', 'cancel')">
    <header class="dialog-head"><div><h2 id="prompt-title">{{ title }}</h2><p>{{ text }}</p></div></header>
    <footer class="dialog-actions">
      <button class="quiet" type="button" autofocus @click="emit('close', 'cancel')">Отмена</button>
      <button v-if="alternative" class="quiet" type="button" @click="emit('close', 'alternative')">{{ alternative }}</button>
      <button class="primary" type="button" @click="emit('close', 'accept')">{{ accept }}</button>
    </footer>
  </dialog>
</template>
