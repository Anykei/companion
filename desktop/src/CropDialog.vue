<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import type { Attachment } from './domain';
import { checkImageSize, cropRectangle, extractCrop, sourcePoint } from './image';
import type { Point, Rectangle, Size } from './image';
import { errorText, ipc } from './ipc';
import type { NativeCapture } from './ipc';

const props = defineProps<{ source: Blob; label: string; capture?: NativeCapture }>();
const emit = defineEmits<{ complete: [Attachment]; cancel: [] }>();
const dialog = ref<HTMLDialogElement>();
const image = ref<HTMLImageElement>();
const size = ref<Size>();
const selection = ref<Rectangle>();
const preview = ref<Attachment>();
const busy = ref(false);
const error = ref('');
const actualSize = ref(false);
const url = URL.createObjectURL(props.source);
let anchor: Point | undefined;
let pointerId: number | undefined;
let disposed = false;

onMounted(() => dialog.value?.showModal());
onBeforeUnmount(() => { disposed = true; URL.revokeObjectURL(url); });

function loaded() {
  if (!image.value) return;
  const width = props.capture?.width ?? image.value.naturalWidth;
  const height = props.capture?.height ?? image.value.naturalHeight;
  try {
    checkImageSize(width, height);
    size.value = { width, height };
  } catch (reason) { error.value = errorText(reason); }
}

function point(event: PointerEvent) {
  const rect = image.value!.getBoundingClientRect();
  return sourcePoint({ x: event.clientX, y: event.clientY }, rect, size.value!);
}

function start(event: PointerEvent) {
  if (!size.value || !event.isPrimary || event.button !== 0 || busy.value) return;
  event.preventDefault();
  pointerId = event.pointerId;
  anchor = point(event);
  (event.currentTarget as HTMLElement).setPointerCapture(pointerId);
  selection.value = cropRectangle(anchor, anchor, size.value);
}

function move(event: PointerEvent) {
  if (event.pointerId === pointerId && anchor && size.value) selection.value = cropRectangle(anchor, point(event), size.value);
}

function finish(event: PointerEvent) {
  move(event);
  if (event.pointerId === pointerId) resetPointer();
}

function resetPointer() { pointerId = undefined; anchor = undefined; }

function full() {
  if (size.value) selection.value = { x: 0, y: 0, ...size.value };
}

function edit(key: keyof Rectangle, event: Event) {
  const value = (event.target as HTMLInputElement).valueAsNumber;
  if (!Number.isFinite(value) || !size.value || !selection.value) return;
  const next = { ...selection.value, [key]: value };
  selection.value = cropRectangle(next, { x: next.x + Math.max(1, next.width), y: next.y + Math.max(1, next.height) }, size.value);
}

async function prepare() {
  if (!image.value || !selection.value || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const fragment = props.capture
      ? { ...await ipc.captureCrop(props.capture.capture_id, selection.value), label: props.label }
      : await extractCrop(image.value, selection.value, props.label);
    if (!disposed) preview.value = fragment;
  } catch (reason) { if (!disposed) error.value = errorText(reason); }
  finally { if (!disposed) busy.value = false; }
}

function revise() {
  if (!preview.value) {
    emit('cancel');
    return;
  }
  actualSize.value = false;
  preview.value = undefined;
}
</script>

<template>
  <dialog ref="dialog" class="dialog crop-dialog" aria-labelledby="crop-heading" @cancel.prevent="emit('cancel')">
    <header class="dialog-head">
      <div>
        <h2 id="crop-heading">{{ preview ? 'Проверь фрагмент' : 'Выдели фрагмент' }}</h2>
        <p>{{ preview ? 'В чат попадёт только это изображение.' : 'Обведи карточку или укажи координаты в пикселях.' }}</p>
      </div>
      <button class="quiet icon-button" type="button" aria-label="Отменить добавление" @click="emit('cancel')">×</button>
    </header>
    <div v-show="!preview" class="crop-surface" :aria-busy="busy">
      <div class="crop-image" @pointerdown="start" @pointermove="move" @pointerup="finish"
        @pointercancel="resetPointer" @lostpointercapture="resetPointer">
        <img ref="image" :src="url" alt="Исходное изображение для обрезки" draggable="false" @load="loaded"
          @error="error = 'Не удалось прочитать изображение.'" />
        <div v-if="selection && size" class="crop-selection" :style="{
          left: `${selection.x / size.width * 100}%`, top: `${selection.y / size.height * 100}%`,
          width: `${selection.width / size.width * 100}%`, height: `${selection.height / size.height * 100}%`,
        }"></div>
      </div>
    </div>
    <div v-if="preview" class="crop-surface crop-result" :class="{ 'crop-result--actual': actualSize }">
      <img :src="preview.url" alt="Фрагмент, который будет приложен к сообщению" />
    </div>
    <div v-if="!preview && size" class="crop-coordinates">
      <button class="quiet" type="button" @click="full">Выбрать весь кадр</button>
      <label v-for="(label, key) in { x: 'Слева', y: 'Сверху', width: 'Ширина', height: 'Высота' }" :key="key">
        {{ label }} <input type="number" :value="selection?.[key]" :min="key === 'x' || key === 'y' ? 0 : 1"
          :max="key === 'x' || key === 'width' ? size.width : size.height" :disabled="busy || !selection" @change="edit(key, $event)" />
      </label>
    </div>
    <p v-if="capture" class="subtle">{{ label }} · {{ capture.adapter }} · {{ capture.width }} × {{ capture.height }} пикселей<span
      v-if="capture.source_scale !== null"> · масштаб {{ Math.round(capture.source_scale * 100) }}%</span></p>
    <div v-if="preview" class="crop-coordinates">
      <p class="subtle">{{ preview.width }} × {{ preview.height }} пикселей · {{ Math.ceil(preview.bytes / 1024) }} КиБ</p>
      <button class="quiet" type="button" :aria-pressed="actualSize" @click="actualSize = !actualSize">Масштаб 1:1</button>
    </div>
    <p v-if="error" class="notice" role="alert">{{ error }}</p>
    <footer class="dialog-actions">
      <button class="quiet" type="button" @click="revise">{{ preview ? 'Изменить область' : 'Отмена' }}</button>
      <button v-if="preview" class="primary" type="button" @click="emit('complete', preview)">Подтвердить фрагмент</button>
      <button v-else class="primary" type="button" :disabled="!selection || busy" @click="prepare">{{ busy ? 'Подготовка…' : 'Предпросмотр фрагмента' }}</button>
    </footer>
  </dialog>
</template>

<style scoped>
.crop-dialog { width: min(760px, calc(100vw - 32px)); }
.crop-surface { display: grid; place-items: center; border: 1px solid var(--line); background: #10191c; border-radius: 12px; min-height: 120px; }
.crop-image { position: relative; overflow: hidden; max-width: 100%; touch-action: none; cursor: crosshair; }
.crop-surface img { display: block; max-width: 100%; max-height: min(49vh, 550px); object-fit: contain; }
.crop-result--actual { display: block; max-height: min(49vh, 550px); overflow: auto; }
.crop-result--actual img { max-width: none; max-height: none; }
.crop-selection { position: absolute; border: 2px solid #71edd4; box-shadow: 0 0 0 100vmax #0811129c; pointer-events: none; }
.crop-coordinates { display: flex; flex-wrap: wrap; align-items: end; gap: 8px; margin: 12px 0; }
.crop-coordinates label { display: flex; flex-direction: column; font-size: .79rem; }
.crop-coordinates input { width: 76px; }
</style>
