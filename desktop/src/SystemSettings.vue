<script setup lang="ts">
import { ref, watch } from 'vue';
import type { Diagnostics, Settings, Vision } from './types';

const props = defineProps<{ settings: Settings; diagnostics?: Diagnostics; hasModel: boolean; vision: Vision }>();
const emit = defineEmits<{
  close: []; scale: [number]; shortcut: [string]; refresh: []; quit: []; verify: [];
  vision: ['supported' | 'unsupported']; move: ['up' | 'down' | 'left' | 'right'];
}>();
const combination = ref(props.settings.shortcut);
const overlaySupport = {
  unverified: 'Требует проверки', unavailable: 'Недоступно', supported: 'Поддерживается системой', configured: 'Настроено в текущем окне',
};
watch(() => props.settings.shortcut, (value) => { combination.value = value; });
</script>

<template>
  <section class="workspace" aria-labelledby="system-heading">
    <header class="workspace-head"><h2 id="system-heading">Настройки приложения</h2>
      <button class="quiet icon-button" type="button" aria-label="Закрыть настройки приложения" @click="emit('close')">×</button>
    </header>
    <div class="workspace-body settings-body">
      <section class="settings-group">
        <h3>Режим наблюдения</h3>
        <label class="field">Масштаб героини · {{ Math.round(settings.overlay_scale * 100) }}%
          <input type="range" min="0.5" max="2" step="0.05" :value="settings.overlay_scale"
            @change="emit('scale', ($event.target as HTMLInputElement).valueAsNumber)" />
        </label>
        <p v-if="diagnostics?.overlay?.scale_limit !== undefined
          && diagnostics.overlay.scale_limit + 0.005 < settings.overlay_scale" class="subtle" role="status">
          На текущем мониторе героиня помещается при масштабе {{ Math.round(diagnostics.overlay.scale_limit * 100) }}%.
        </p>
        <div class="inline-controls">
          <button v-for="(mark, direction) in { left: '←', up: '↑', down: '↓', right: '→' }" :key="direction" class="quiet" type="button"
            :aria-label="`Переместить ${ { left: 'влево', up: 'вверх', down: 'вниз', right: 'вправо' }[direction] }`"
            @click="emit('move', direction)">{{ mark }}</button>
        </div>
      </section>
      <slot />
      <form class="settings-group" @submit.prevent="emit('shortcut', combination)">
        <h3>Глобальное сочетание</h3>
        <div class="inline-controls">
          <input v-model="combination" type="text" placeholder="Например, Ctrl+Shift+Space" aria-label="Глобальное сочетание" maxlength="100" />
          <button class="quiet" type="submit">Назначить</button>
        </div>
        <p v-if="diagnostics" class="subtle">{{ diagnostics.shortcut || 'Сочетание не назначено' }} · {{ diagnostics.shortcut_detail }}</p>
      </form>
      <section class="settings-group">
        <h3>Изображения в LM Studio</h3>
        <p class="subtle">{{ { unknown: 'Поддержка изображений неизвестна.', supported: 'Модель принимает изображения.', unsupported: 'Модель принимает текст.' }[vision] }}</p>
        <div class="inline-controls">
          <button class="quiet" type="button" :disabled="!hasModel" @click="emit('verify')">Проверить на картинке</button>
          <button class="quiet" type="button" :disabled="!hasModel" @click="emit('vision', 'supported')">Модель с изображениями</button>
          <button class="quiet" type="button" :disabled="!hasModel" @click="emit('vision', 'unsupported')">Текстовая модель</button>
        </div>
      </section>
      <section class="settings-group">
        <div class="group-title"><h3>Диагностика</h3><button class="quiet" type="button" @click="emit('refresh')">Обновить</button></div>
        <dl v-if="diagnostics" class="diagnostics">
          <dt>Среда</dt><dd>{{ diagnostics.os }} · {{ diagnostics.session }}</dd>
          <dt>Локальная служба</dt><dd>{{ diagnostics.service_ready ? 'Работает' : diagnostics.service_error || 'Недоступна' }}</dd>
          <template v-if="diagnostics.overlay">
            <dt>Прозрачность</dt><dd>{{ overlaySupport[diagnostics.overlay.transparency] }}</dd>
            <dt>Поверх окон</dt><dd>{{ overlaySupport[diagnostics.overlay.topmost] }}</dd>
            <dt>Пропуск ввода</dt><dd>{{ overlaySupport[diagnostics.overlay.click_through] }}</dd>
            <dt>Касания поверх окон</dt><dd>{{ overlaySupport[diagnostics.overlay.selective_input] }}</dd>
            <dt>Окно персонажа</dt><dd>{{ diagnostics.overlay.detail || (diagnostics.overlay.readiness ? 'Готово' : 'Подготовка') }}</dd>
          </template>
          <dt>Захват окна</dt><dd>{{ diagnostics.capture_window ? 'Доступен' : 'Недоступен' }}</dd>
          <dt>Захват дисплея</dt><dd>{{ diagnostics.capture_display ? 'Доступен' : 'Недоступен' }}</dd>
          <dt>Источник кадров</dt><dd>{{ diagnostics.capture_detail }}</dd>
        </dl>
      </section>
    </div>
    <footer class="workspace-footer"><button class="quiet reset-button" type="button" @click="emit('quit')">Выйти из Companion Lab</button></footer>
  </section>
</template>
