import type { AtelierClip, AtelierFrame, Point } from '../../web/atelier/packages.js';
import type { ScreenPoint, SilhouetteRect } from './types';

export interface CanvasLayout {
  x: number;
  y: number;
  scale: number;
  width: number;
  height: number;
}

export interface FrameDrawing {
  frame: AtelierFrame;
  clip?: AtelierClip;
  offsetMs: number;
  motion?: { routeId: string; epoch: number; origin: ScreenPoint; done?: boolean };
}

export interface Silhouette {
  layout: CanvasLayout;
  base: Point;
  speech: ScreenPoint;
  face?: ScreenPoint;
  mask: SilhouetteRect[];
  frame: FrameDrawing;
  still: boolean;
}

export function windowPoint(layout: CanvasLayout, [x, y]: Point): ScreenPoint {
  return { x: layout.x + x * layout.scale, y: layout.y + y * layout.scale };
}

export function silhouetteTop(mask: readonly SilhouetteRect[]): ScreenPoint | undefined {
  if (!mask.length) return undefined;
  const top = Math.min(...mask.map((rect) => rect[1]));
  const firstRows = mask.filter((rect) => rect[1] <= top + 8);
  const left = Math.min(...firstRows.map((rect) => rect[0]));
  const right = Math.max(...firstRows.map((rect) => rect[0] + rect[2]));
  return { x: (left + right) / 2, y: top };
}

export function canvasLayout(rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
  width: number, height: number): CanvasLayout | undefined {
  const scale = Math.min(rect.width / width, rect.height / height);
  if (!Number.isFinite(scale) || scale <= 0) return;
  return {
    x: rect.left + (rect.width - width * scale) / 2,
    y: rect.top + rect.height - height * scale,
    width, height, scale,
  };
}

export function artworkPoint(layout: CanvasLayout, x: number, y: number): Point | undefined {
  const px = Math.floor((x - layout.x) / layout.scale);
  const py = Math.floor((y - layout.y) / layout.scale);
  if (px < 0 || py < 0 || px >= layout.width || py >= layout.height) return;
  return [px, py];
}

export function silhouetteMask(pixels: Uint8ClampedArray, layout: CanvasLayout,
  windowWidth: number, windowHeight: number): SilhouetteRect[] {
  // Sample the same inverse transform as the pointer hit test and merge
  // consecutive rows with the same spans. No bounding-box fallback.
  const left = Math.max(0, Math.floor(layout.x));
  const top = Math.max(0, Math.floor(layout.y));
  const right = Math.min(windowWidth, Math.ceil(layout.x + layout.width * layout.scale));
  const bottom = Math.min(windowHeight, Math.ceil(layout.y + layout.height * layout.scale));
  const result: SilhouetteRect[] = [];
  let previous = new Map<string, SilhouetteRect>();
  const sourceX = Array.from({ length: Math.max(0, right - left) },
    (_, offset) => Math.floor((left + offset + 0.5 - layout.x) / layout.scale));

  for (let y = top; y < bottom; y++) {
    const py = Math.floor((y + 0.5 - layout.y) / layout.scale);
    if (py < 0 || py >= layout.height) continue;
    const row = new Map<string, SilhouetteRect>();
    let start = -1;
    for (let x = left; x <= right; x++) {
      const px = sourceX[x - left];
      const visible = x < right && px >= 0 && px < layout.width && pixels[(py * layout.width + px) * 4 + 3] >= 16;
      if (visible && start < 0) start = x;
      if (visible || start < 0) continue;
      const width = x - start;
      const key = `${start}:${width}`;
      const last = previous.get(key);
      if (last && last[1] + last[3] === y) {
        last[3]++;
        row.set(key, last);
      } else {
        const rect: SilhouetteRect = [start, y, width, 1];
        result.push(rect);
        row.set(key, rect);
      }
      start = -1;
    }
    previous = row;
  }
  return result;
}
