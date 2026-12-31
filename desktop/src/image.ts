import type { Attachment } from './domain.ts';

export const MAX_IMAGE_BYTES = 6 * 1024 ** 2;
const MAX_PREVIEW_BYTES = 2 * 1024 ** 2;
const MAX_PIXELS = 40_000_000;
const MAX_DIMENSION = 16_384;
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

export interface Point { x: number; y: number }
export interface Rectangle { x: number; y: number; width: number; height: number }
export interface Size { width: number; height: number }

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export function sourcePoint(pointer: Point, display: Rectangle, image: Size): Point {
  return {
    x: clamp((pointer.x - display.x) / display.width * image.width, 0, image.width),
    y: clamp((pointer.y - display.y) / display.height * image.height, 0, image.height),
  };
}

export function cropRectangle(start: Point, end: Point, image: Size): Rectangle {
  const x = clamp(Math.floor(Math.min(start.x, end.x)), 0, image.width - 1);
  const y = clamp(Math.floor(Math.min(start.y, end.y)), 0, image.height - 1);
  const right = clamp(Math.ceil(Math.max(start.x, end.x)), x + 1, image.width);
  const bottom = clamp(Math.ceil(Math.max(start.y, end.y)), y + 1, image.height);
  return { x, y, width: right - x, height: bottom - y };
}

export function checkImageSize(width: number, height: number): void {
  if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) {
    throw new Error('Снимок слишком большой. Допустимо до 16 384 пикселей по стороне и до 40 Мп.');
  }
}

export async function checkImageFile(source: Blob): Promise<void> {
  if (!source.size || source.size > MAX_IMAGE_BYTES) {
    throw new Error('Размер снимка должен быть от 1 байта до 6 МиБ.');
  }
  const signature = new Uint8Array(await source.slice(0, 12).arrayBuffer());
  const png = signature.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((n, i) => signature[i] === n);
  const jpeg = signature[0] === 255 && signature[1] === 216 && signature[2] === 255;
  const webp = String.fromCharCode(...signature.slice(0, 4)) === 'RIFF' &&
    String.fromCharCode(...signature.slice(8, 12)) === 'WEBP';
  if ((source.type === 'image/png' && png) || (source.type === 'image/jpeg' && jpeg) ||
      (source.type === 'image/webp' && webp)) return;
  throw new Error('Выбери корректный файл PNG, JPEG или WebP.');
}

export function fromCapturePreview(data: string): Blob {
  const header = 'data:image/jpeg;base64,';
  if (!data.startsWith(header) || data.length - header.length > Math.ceil(MAX_PREVIEW_BYTES / 3) * 4) {
    throw new Error('Не удалось открыть предпросмотр кадра.');
  }
  const decoded = atob(data.slice(header.length));
  if (decoded.length < 3 || decoded.length > MAX_PREVIEW_BYTES || decoded.charCodeAt(0) !== 255 ||
      decoded.charCodeAt(1) !== 216 || decoded.charCodeAt(2) !== 255) {
    throw new Error('Не удалось открыть предпросмотр кадра.');
  }
  return new Blob([Uint8Array.from(decoded, (value) => value.charCodeAt(0))], { type: 'image/jpeg' });
}

function encode(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Не удалось подготовить изображение.'));
    reader.readAsDataURL(blob);
  });
}

export async function extractCrop(image: CanvasImageSource, rect: Rectangle, label: string): Promise<Attachment> {
  checkImageSize(rect.width, rect.height);
  const canvas = document.createElement('canvas');
  canvas.width = rect.width;
  canvas.height = rect.height;
  try {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Не удалось подготовить изображение.');
    context.drawImage(image, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
    let result = await encode(canvas, 'image/png');
    if (!result || result.size > MAX_IMAGE_BYTES) result = await encode(canvas, 'image/webp', 0.9);
    if (!result || result.size > MAX_IMAGE_BYTES) result = await encode(canvas, 'image/jpeg', 0.9);
    if (!result || result.size > MAX_IMAGE_BYTES) throw new Error('Фрагмент больше 6 МиБ. Выдели меньшую область.');
    return { url: await toDataUrl(result), width: rect.width, height: rect.height, bytes: result.size, label };
  } finally {
    canvas.width = canvas.height = 0;
  }
}
