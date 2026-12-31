import type { PersonaPolicy } from './types';

export type Gesture = 'wave' | 'shy' | 'joy' | 'point' | 'think';
export type Clip = 'off' | 'still' | 'idle' | 'talk' | Gesture;
export type Cue = 'none' | 'dots' | 'sweat';
export type Zone = 'head' | 'cheek' | 'hand' | 'shoulder' | 'accessory';

export interface AnimationFrame {
  epoch: number;
  requestId: string | null;
  serial: number;
  clip: Clip;
  cue: Cue;
}

export interface PlaybackTicket {
  epoch: number;
  requestId: string | null;
  serial: number;
  run: number;
}

export interface PublicTurn {
  first: number | null;
  last: number | null;
  pointed: boolean;
}

interface Turn extends PublicTurn {
  id: string;
  start: number;
  pointUntil: number;
}

const gestures = new Set<Gesture>(['wave', 'shy', 'joy', 'point', 'think']);
const waitingThresholds = [4000, 5100, 12000, 13100] as const;
const pauseDelay = 1400;
const pointAfter = 8500;
const pointDuration = 2120;

export function createDirector() {
  let epoch = 0;
  let serial = 0;
  let previous = '';
  let turn: Turn | undefined;
  let gesture: { clip: Gesture; until: number } | undefined;
  let cooldown = 0;
  let hidden = false;
  let reduced = false;
  let waiting: PersonaPolicy['waiting'] = 'expressive';

  function reset() {
    epoch++;
    serial++;
    previous = '';
    turn = gesture = undefined;
    cooldown = 0;
    return epoch;
  }

  function display({ hide = false, reduce = false, wait = waiting } = {}) {
    if (hide === hidden && reduce === reduced && wait === waiting) return;
    const visibilityChanged = hide !== hidden || reduce !== reduced;
    hidden = hide;
    reduced = reduce;
    waiting = wait;
    if (visibilityChanged) {
      previous = '';
      serial++;
      gesture = undefined;
      cooldown = 0;
      if (turn) turn.pointUntil = 0;
    }
  }

  function begin(version: number, id: string, time: number, restored?: PublicTurn) {
    if (version !== epoch || !id || !Number.isFinite(time) || turn) return false;
    turn = { id, start: time, first: null, last: null, pointed: false, ...restored, pointUntil: 0 };
    gesture = undefined;
    return true;
  }

  function data(version: number, id: string, time: number, text: string) {
    if (version !== epoch || turn?.id !== id || !Number.isFinite(time)
        || time < (turn.last ?? turn.start) || typeof text !== 'string' || !text.trim()) return false;
    if (turn.first === null) {
      turn.first = time;
      gesture = undefined;
    }
    turn.last = time;
    if (!hidden && !reduced && !turn.pointed && time - turn.first >= pointAfter && /[.!?…][»"'”)]*\s*$/u.test(text)) {
      turn.pointUntil = time + pointDuration;
      turn.pointed = true;
    }
    return true;
  }

  function end(version: number, id: string) {
    if (version !== epoch || turn?.id !== id) return false;
    turn = gesture = undefined;
    return true;
  }

  function touch(version: number, time: number, clip: Gesture, duration: number) {
    if (version !== epoch || hidden || reduced || !Number.isFinite(time) || time < cooldown
        || !gestures.has(clip) || !Number.isFinite(duration) || duration <= 0) return false;
    gesture = { clip, until: time + Math.min(duration, 3000) };
    cooldown = gesture.until + 500;
    return true;
  }

  function cancelTouch() { gesture = undefined; }

  function sample(time: number) {
    if (gesture && time >= gesture.until) gesture = undefined;
    let clip: Clip = 'idle';
    let cue: Cue = 'none';
    let cause = 'rest';
    let nextAt: number | undefined;
    if (hidden || reduced) clip = hidden ? 'off' : 'still';
    else if (gesture) {
      clip = gesture.clip;
      cause = 'touch';
      nextAt = gesture.until;
    } else if (turn) {
      cause = turn.id;
      if (turn.first === null) {
        const delay = time - turn.start;
        if (waiting === 'still') clip = 'still';
        else if (delay >= 4000 && (waiting === 'calm' || delay < 12000)) clip = 'think';
        if (waiting === 'expressive' && delay >= 4000 && delay < 5100) cue = 'dots';
        if (waiting === 'expressive' && delay >= 12000 && delay < 13100) cue = 'sweat';
        const thresholds = waiting === 'expressive' ? waitingThresholds : waiting === 'calm' ? [4000] : [];
        const threshold = thresholds.find((at) => at > delay);
        if (threshold !== undefined) nextAt = turn.start + threshold;
      } else if (time < turn.pointUntil) {
        clip = 'point';
        nextAt = turn.pointUntil;
      } else if (turn.last !== null && time - turn.last < pauseDelay) {
        clip = 'talk';
        nextAt = turn.last + pauseDelay;
      }
    }

    const requestId = turn?.id ?? null;
    const key = JSON.stringify([epoch, requestId, cause, clip]);
    const changed = key !== previous;
    if (changed) {
      serial++;
      previous = key;
    }
    return { epoch, requestId, serial, clip, cue, changed, nextAt, pointed: turn?.pointed ?? false };
  }

  return { reset, display, begin, data, end, touch, cancelTouch, sample };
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
