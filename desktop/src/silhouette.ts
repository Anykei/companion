import type { AtelierClip, AtelierFrame, AtelierGeometry, AtelierView, Point } from '../../web/atelier/packages.js';
import type { ScreenPoint, ScreenRect, SilhouetteRect } from './types';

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
  activitySample?: boolean;
  differentFromStill?: boolean;
  motion?: { routeId: string; epoch: number; origin: ScreenPoint; done?: boolean };
  edge?: { id: string; support: 'grip' | 'seat'; anchor: Point };
}

export interface Silhouette {
  view?: AtelierView;
  layout: CanvasLayout;
  base: Point;
  placementBase?: Point;
  speech: ScreenPoint;
  face?: ScreenPoint;
  faceBounds?: ScreenRect;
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

const faceZones = new Set(['face', 'head', 'forehead', 'cheek', 'ear', 'ear_l', 'ear_r']);

export function protectedFace(layout: CanvasLayout, geometry: AtelierGeometry,
  mask: readonly SilhouetteRect[]): ScreenRect | undefined {
  const points = geometry.zones.filter(({ id }) => faceZones.has(id)).flatMap(({ polygon }) => polygon);
  const { face, speech } = geometry.anchors;
  if (points.length && face) points.push(face);
  if (points.length && speech) points.push(speech);
  let bounds: ScreenRect;
  if (points.length) {
    const xs = points.map(([x]) => x);
    const ys = points.map(([, y]) => y);
    const x = Math.min(...xs) - 3;
    const y = Math.min(...ys) - 3;
    bounds = { x, y, width: Math.max(...xs) - x + 3, height: Math.max(...ys) - y + 3 };
  } else if (face) {
    const halfWidth = layout.width * 0.19;
    const halfHeight = Math.max(layout.width * 0.16, Math.abs((speech?.[1] ?? face[1]) - face[1]) + 3);
    bounds = { x: face[0] - halfWidth, y: face[1] - halfHeight, width: 2 * halfWidth, height: 2 * halfHeight };
  } else if (mask.length) {
    const top = Math.min(...mask.map((rect) => rect[1]));
    const bottom = Math.max(...mask.map((rect) => rect[1] + rect[3]));
    const headBottom = top + Math.min((bottom - top) / 2, layout.width * layout.scale * 0.45);
    const rows = mask.filter((rect) => rect[1] < headBottom);
    const left = Math.min(...rows.map((rect) => rect[0]));
    const right = Math.max(...rows.map((rect) => rect[0] + rect[2]));
    return { x: left, y: top, width: right - left, height: headBottom - top };
  } else return;
  const left = Math.max(0, bounds.x);
  const top = Math.max(0, bounds.y);
  const right = Math.min(layout.width, bounds.x + bounds.width);
  const bottom = Math.min(layout.height, bounds.y + bounds.height);
  if (right <= left || bottom <= top) return;
  const { x, y } = windowPoint(layout, [left, top]);
  return { x, y, width: (right - left) * layout.scale, height: (bottom - top) * layout.scale };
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
