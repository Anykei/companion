<script setup lang="ts">
import { onMounted, ref } from 'vue';

defineProps<{ kind: 'window' | 'display'; items: { id: string; label: string }[] }>();
const emit = defineEmits<{ select: [id: string]; cancel: [] }>();
const dialog = ref<HTMLDialogElement>();
const selection = ref('');
onMounted(() => dialog.value?.showModal());
</script>

<template>
  <dialog ref="dialog" class="dialog prompt-dialog" aria-labelledby="capture-source-title" @cancel.prevent="emit('cancel')">
    <form @submit.prevent="selection && emit('select', selection)">
      <header class="dialog-head"><h2 id="capture-source-title">{{ kind === 'window' ? 'Выбери окно' : 'Выбери дисплей' }}</h2></header>
      <div class="workspace-body">
        <select v-if="items.length" v-model="selection" aria-label="Источник захвата" required>
          <option value="" disabled>Выбрать источник…</option>
          <option v-for="item in items" :key="item.id" :value="item.id">{{ item.label }}</option>
        </select>
        <p v-else>Доступных источников нет.</p>
      </div>
      <footer class="dialog-actions">
        <button class="quiet" type="button" autofocus @click="emit('cancel')">Отмена</button>
        <button class="primary" type="submit" :disabled="!selection">Снять кадр</button>
      </footer>
    </form>
  </dialog>
</template>
