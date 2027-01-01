import { contactKind, touchZone } from '../../web/atelier/contact.js';
import type { GesturePoint, Zone } from '../../web/atelier/contact.js';
import type { Gesture } from '../../web/atelier/director.js';
export { contactKind, contactReaction, planContact, touchZone } from '../../web/atelier/contact.js';
export type { Contact, ContactKind, ContactReaction, GesturePoint, Side, TouchPolicy, Zone } from '../../web/atelier/contact.js';
export { createDirector, sceneNow } from '../../web/atelier/director.js';
export type { AnimationFrame, Clip, Cue, Gesture, LookDirection, PublicTurn } from '../../web/atelier/director.js';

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

const taps: Record<Zone, Gesture> = { head: 'shy', cheek: 'shy', hand: 'wave', shoulder: 'point', accessory: 'think' };

export function tapGesture(zone: Zone): Gesture | null {
  return Object.hasOwn(taps, zone) ? taps[zone] : null;
}

export function touchReaction(gesture: Gesture | null, policy: 'off' | 'reserved' | 'friendly' | 'playful', quiet = false): Gesture | null {
  if (!gesture || policy === 'off') return null;
  if (quiet || (policy === 'reserved' && (gesture === 'joy' || gesture === 'shy'))) return 'think';
  if (policy === 'friendly' && gesture === 'joy') return 'wave';
  return gesture;
}

export function classifyTouch(trace: readonly GesturePoint[], options: { interactive?: boolean; cancelled?: boolean } = {}): Gesture | null {
  const kind = contactKind(trace, options);
  if (!kind) return null;
  const group = touchZone(trace[0].zone);
  if (kind === 'stroke') return 'joy';
  if (kind === 'hold') return group === 'head' ? 'joy' : 'think';
  return group ? tapGesture(group) : null;
}
