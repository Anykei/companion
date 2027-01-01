<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Diagnostics, Settings, Vision } from './types';

const props = defineProps<{ settings: Settings; diagnostics?: Diagnostics; hasModel: boolean; vision: Vision }>();
const emit = defineEmits<{
  close: []; scale: [number]; shortcut: [string]; refresh: []; quit: []; verify: [];
  vision: ['supported' | 'unsupported'];
}>();
const combination = ref(props.settings.shortcut);
const overlaySupport = {
  unverified: 'Требует проверки', unavailable: 'Недоступно', supported: 'Поддерживается системой', configured: 'Настроено в текущем окне',
};
const activityLabels: Record<string, string> = {
  look: 'Осматривается', walk: 'Идёт', 'think.compare': 'Сравнивает', 'think.reflect': 'Размышляет',
  'activity.book': 'Читает', 'activity.glove': 'Поправляет перчатку', 'activity.hair': 'Поправляет волосы',
  'activity.groom': 'Умывается', 'activity.yarn': 'Играет с клубком', 'sit.floor': 'Сидит',
  'sit.loaf': 'Сидит', 'sleep.doze': 'Дремлет', 'sleep.curled': 'Дремлет', 'life.solo': 'Занята на месте',
};
const phaseLabels = { chosen: 'Выбрано', shown: 'Показано', completed: 'Завершено', cancelled: 'Отменено' };
const desktopActivity = computed(() => {
  if (props.diagnostics?.edge_attached) return 'Сидит на кромке окна';
  const event = props.diagnostics?.life_events?.at(-1);
  if (event?.phase === 'shown') return activityLabels[event.action] ?? 'Занята на месте';
  if (event?.phase === 'chosen') return 'Готовится к занятию';
  return 'В покое';
});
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
          <dt>Сборка</dt><dd>{{ [diagnostics.version, diagnostics.build_channel, diagnostics.build_sha].filter(Boolean).join(' · ') || 'Нет данных' }}</dd>
          <dt>Ревизия графики</dt><dd :title="diagnostics.asset_revision || undefined">{{ diagnostics.asset_revision?.slice(0, 12) || 'Нет данных' }}</dd>
          <dt>Чем сейчас занята</dt><dd>{{ desktopActivity }}</dd>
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
        <details v-if="diagnostics?.build_channel === 'debug' && diagnostics.life_events?.length">
          <summary>Недавние действия на рабочем столе</summary>
          <ol>
            <li v-for="(event, index) in diagnostics.life_events" :key="index">
              {{ (event.elapsed_ms / 1000).toFixed(2) }} с · {{ activityLabels[event.action] || event.action }} · {{ phaseLabels[event.phase] }}
            </li>
          </ol>
        </details>
      </section>
    </div>
    <footer class="workspace-footer"><button class="quiet reset-button" type="button" @click="emit('quit')">Выйти из Companion Lab</button></footer>
  </section>
</template>
