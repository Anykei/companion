import type { Gesture } from '../../web/atelier/director.js';
export { createDirector, sceneNow } from '../../web/atelier/director.js';
export type { AnimationFrame, Clip, Cue, Gesture, PublicTurn } from '../../web/atelier/director.js';

export type Zone = 'head' | 'cheek' | 'hand' | 'shoulder' | 'accessory';

export interface PlaybackTicket {
  epoch: number;
  requestId: string | null;
  serial: number;
  run: number;
}

export function samePlayback(expected: PlaybackTicket, current: PlaybackTicket | undefined) {
  return current !== undefined && expected.epoch === current.epoch && expected.requestId === current.requestId
    && expected.serial === current.serial && expected.run === current.run;
}

export function spritePoint(x: number, y: number, w: number, h: number, iw = 576, ih = 512): [number, number] | null {
  if (!(w > 0 && h > 0 && iw > 0 && ih > 0)) return null;
  const scale = Math.min(w / iw, h / ih);
  const a = Math.floor((x - (w - iw * scale) / 2) / scale);
  const b = Math.floor((y - (h - ih * scale)) / scale);
  return a >= 0 && a < iw && b >= 0 && b < ih ? [a, b] : null;
}

export interface GesturePoint {
  id: number;
  zone: Zone;
  x: number;
  y: number;
  t: number;
}

const taps: Record<Zone, Gesture> = { head: 'shy', cheek: 'shy', hand: 'wave', shoulder: 'point', accessory: 'think' };

export function classifyTouch(trace: readonly GesturePoint[], { interactive = false, cancelled = false } = {}): Gesture | null {
  if (!interactive || cancelled || trace.length < 2) return null;
  const first = trace[0];
  if (!Object.hasOwn(taps, first.zone)) return null;
  let max = 0;
  let length = 0;
  let previous = first;
  for (const point of trace) {
    if (point.id !== first.id || point.zone !== first.zone || point.t < previous.t
        || ![point.t, point.x, point.y].every(Number.isFinite)) return null;
    max = Math.max(max, Math.hypot(point.x - first.x, point.y - first.y));
    const distance = Math.hypot(point.x - previous.x, point.y - previous.y);
    if (distance >= 2) length += distance;
    previous = point;
  }
  const elapsed = previous.t - first.t;
  if (first.zone === 'head' && elapsed >= 300 && elapsed <= 1800 && max >= 12 && length >= 36) return 'joy';
  if (max > 6) return null;
  if (elapsed >= 550 && elapsed <= 1800) return first.zone === 'head' ? 'joy' : 'think';
  return elapsed <= 250 ? taps[first.zone] : null;
}
