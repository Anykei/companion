export type ContactKind = 'tap' | 'stroke' | 'hold';
export type PointerIntent = 'pending' | 'stroke' | 'drag' | 'rejected';

export interface PointerSample {
  x: number;
  y: number;
  time: number;
  zone: string | null;
}

const head = new Set(['head', 'hair', 'forehead', 'face']);
const headGroup = new Set([...head, 'cheek', 'ear', 'ear_l', 'ear_r']);
const contactZones = new Set([...headGroup, 'hand', 'hand_l', 'hand_r', 'shoulder', 'shoulder_l', 'shoulder_r',
  'accessory', 'tail', 'arm_l', 'arm_r']);

const pixelsToDrag = 6;
const tapTime = 250;
const endOfContact = 1800;
const jitter = 2;

export function beginDesktopGesture(start: PointerSample, { touch, drag, scale = 1, stroking = touch }:
{ touch: boolean; drag: boolean; scale?: number; stroking?: boolean }) {
  let intent: PointerIntent = 'pending';
  let latest = start;
  let pathAnchor = start;
  let path = 0;
  let max = 0;
  let inHead = start.zone !== null && headGroup.has(start.zone);
  let sameZone = true;
  const canStroke = touch && stroking && start.zone !== null && head.has(start.zone);
  const canContact = touch && start.zone !== null && contactZones.has(start.zone);
  const strokeScale = Number.isFinite(scale) ? Math.max(0.65, Math.min(1, scale)) : 1;

  function sample(point: PointerSample) {
    if (intent === 'rejected' || intent === 'drag') return intent;
    if (![point.x, point.y, point.time].every(Number.isFinite) || point.time < latest.time) {
      return intent = 'rejected';
    }
    latest = point;
    sameZone &&= point.zone === start.zone;
    inHead &&= point.zone !== null && headGroup.has(point.zone);
    max = Math.max(max, Math.hypot(point.x - start.x, point.y - start.y));
    const distance = Math.hypot(point.x - pathAnchor.x, point.y - pathAnchor.y);
    if (distance >= jitter) {
      path += distance;
      pathAnchor = point;
    }
    if (intent === 'stroke' && !inHead) return intent = 'rejected';
    if (intent === 'pending' && max >= pixelsToDrag) {
      if (canStroke && (!drag || point.time - start.time >= tapTime)) {
        return intent = inHead ? 'stroke' : 'rejected';
      }
      return intent = drag ? 'drag' : 'rejected';
    }
    return intent;
  }

  function contact(): ContactKind | null {
    const elapsed = latest.time - start.time;
    if (!canContact || elapsed > endOfContact) return null;
    if (intent === 'stroke') {
      return elapsed >= 300 && max >= 12 * strokeScale && path >= 36 * strokeScale ? 'stroke' : null;
    }
    if (intent !== 'pending' || !sameZone) return null;
    if (elapsed <= tapTime) return 'tap';
    return elapsed >= 550 ? 'hold' : null;
  }

  return { sample, contact, intent: () => intent };
}

export function desktopContactCooldown() {
  let until = -Infinity;
  let zone: string | null = null;
  let starts: number[] = [];

  return (time: number, next: string | null, busy: boolean) => {
    if (next !== zone) {
      zone = next;
      starts = [];
    }
    starts = starts.filter((at) => time - at < 2100);
    starts.push(time);
    if (starts.length === 4) until = Math.max(until, time + 1600);
    return time >= until && !busy;
  };
}
