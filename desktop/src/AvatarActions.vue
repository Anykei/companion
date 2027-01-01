<script setup lang="ts">
defineProps<{ ready: boolean; busy: boolean; retry: boolean; loading: boolean }>();
const emit = defineEmits<{ ask: []; read: []; stop: []; settings: []; enter: []; leave: [] }>();
</script>

<template>
  <div class="avatar-actions" role="group" aria-label="Разговор с героиней"
    @pointerenter="emit('enter')" @pointerleave="emit('leave')">
    <button v-if="ready" class="avatar-actions__read" type="button" @click="emit('read')">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 6a5 5 0 0 0-4-2H3v14h5a5 5 0 0 1 4 2m0-14a5 5 0 0 1 4-2h5v14h-5a5 5 0 0 0-4 2m0-14v14"/>
      </svg>
      Читать
    </button>
    <button v-if="busy" class="avatar-actions__question" type="button" @click="emit('stop')">
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5"/></svg>
      Остановить
    </button>
    <button v-else class="avatar-actions__question" type="button" :disabled="loading" @click="emit('ask')">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M21 11.5a8.5 8.5 0 0 1-12 7.8L4 21l1.7-5A8.5 8.5 0 1 1 21 11.5Z"/>
        <path d="M9 10.5h.01M12.5 10.5h.01M16 10.5h.01"/>
      </svg>
      {{ retry ? 'Повторить' : 'Спросить' }}
    </button>
    <button class="avatar-actions__settings" type="button" aria-label="Настройки" title="Настройки" @click="emit('settings')">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M10 2h4l.6 2.4 1.7.7 2.2-1.2 2.8 2.8-1.2 2.2.7 1.7 2.2.4v4l-2.2.5-.7 1.7 1.2 2.2-2.8 2.8-2.2-1.2-1.7.7L14 23h-4l-.6-2.3-1.7-.7-2.2 1.2-2.8-2.8 1.2-2.2-.7-1.7L1 14v-4l2.2-.5.7-1.7-1.2-2.2L5.5 2.8 7.7 4l1.7-.7Z" transform="translate(1 1) scale(.91)"/>
        <circle cx="12" cy="12" r="3.1"/>
      </svg>
    </button>
  </div>
</template>

<style scoped>
.avatar-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  width: 100%;
  height: 46px;
  padding: 3px 4px;
  border: 1px solid #554b68b3;
  border-radius: 23px;
  background: #282337;
  box-shadow: 0 0 1px #28233780;
  overflow: hidden;
}
.avatar-actions button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  height: 38px;
  min-width: 38px;
  min-height: 36px;
  padding: 0 10px;
  border: 0;
  border-radius: 21px;
  background: transparent;
  color: #fffaff;
  font-size: 13.5px;
  font-weight: 650;
  line-height: 1;
  white-space: nowrap;
}
.avatar-actions button:hover:enabled { background: #44394f; }
.avatar-actions button:focus-visible { outline: 2px solid #e8d6ff; outline-offset: -3px; }
.avatar-actions .avatar-actions__read { flex: 0 0 104px; background: #e9d8fc; color: #252239; }
.avatar-actions .avatar-actions__read:hover:enabled { background: #f3e7ff; }
.avatar-actions__read:focus-visible { outline-color: #694584; }
.avatar-actions__question { flex: 1; }
.avatar-actions .avatar-actions__settings { flex: 0 0 39px; padding: 0; }
.avatar-actions svg {
  flex: none;
  width: 17px;
  height: 17px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.avatar-actions__settings svg { width: 21px; height: 21px; }
</style>
