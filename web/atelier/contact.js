import { clipDuration, geometryAt, selectClip } from './packages.js';

const zones = new Map([
  ['head', 'head'], ['hair', 'head'], ['forehead', 'head'], ['ear', 'head'], ['cheek', 'cheek'],
  ['hand', 'hand'], ['hand_l', 'hand'], ['hand_r', 'hand'], ['arm_l', 'hand'], ['arm_r', 'hand'],
  ['shoulder', 'shoulder'], ['shoulder_l', 'shoulder'], ['shoulder_r', 'shoulder'], ['accessory', 'accessory'],
]);
const leftZones = new Set(['hand_l', 'arm_l', 'shoulder_l']);
const rightZones = new Set(['hand_r', 'arm_r', 'shoulder_r']);
const headZones = new Set(['head', 'hair', 'forehead']);
const headGroup = new Set([...headZones, 'ear']);

export function touchZone(zone) { return zones.get(zone); }

export function contactKind(trace, { interactive = false, cancelled = false } = {}) {
  if (!interactive || cancelled || trace.length < 2) return null;
  const first = trace[0];
  if (!touchZone(first.zone) && first.zone !== 'tail') return null;
  let max = 0;
  let path = 0;
  let lastTime = first.t;
  let pathAnchor = first;
  let sameZone = true;
  const strokeAllowed = headZones.has(first.zone);
  for (const point of trace) {
    if (point.id !== first.id || point.t < lastTime || ![point.t, point.x, point.y].every(Number.isFinite)) return null;
    sameZone &&= point.zone === first.zone;
    if (!sameZone && (!strokeAllowed || !headGroup.has(point.zone))) return null;
    max = Math.max(max, Math.hypot(point.x - first.x, point.y - first.y));
    const distance = Math.hypot(point.x - pathAnchor.x, point.y - pathAnchor.y);
    if (distance >= 2) { path += distance; pathAnchor = point; }
    lastTime = point.t;
  }
  const elapsed = lastTime - first.t;
  if (strokeAllowed && elapsed >= 300 && elapsed <= 1800 && max >= 12 && path >= 36) return 'stroke';
  if (max >= 6 || !sameZone) return null;
  if (elapsed >= 550 && elapsed <= 1800) return 'hold';
  return elapsed <= 250 ? 'tap' : null;
}

export function contactReaction(kind, zone, policy, mood, look, side, framing) {
  if (!zone || policy === 'off' || mood === 'cooler' || mood === 'defeat') return null;
  const catZone = zone === 'ear' || zone === 'tail';
  const group = touchZone(zone);
  if (catZone ? look !== 'yoruichi_cat' : !group) return null;
  if (zone === 'tail' && framing && framing !== 'full') return null;
  if ((zone === 'arm_l' || zone === 'arm_r') && (framing !== 'torso' || look === 'yoruichi_cat')) return null;
  if (kind === 'stroke' && !headZones.has(zone)) return null;
  const toward = leftZones.has(zone) ? 'left' : rightZones.has(zone) ? 'right' : side;
  const away = toward === 'left' ? 'right' : toward === 'right' ? 'left' : undefined;
  const glance = direction => direction ? { gesture: 'think', direction } : null;
  if (kind === 'hold' || mood === 'focus' || mood === 'low') return glance('down');
  if (kind === 'stroke') {
    if (policy === 'reserved') return glance('down');
    return { gesture: policy === 'friendly' ? 'wave' : 'joy' };
  }
  if (zone === 'tail') return policy === 'playful' ? { gesture: 'joy' } : glance(toward);
  if (zone === 'ear') return policy === 'reserved' ? glance('up') : { gesture: policy === 'friendly' ? 'wave' : 'joy' };
  switch (group) {
    case 'head': return policy === 'reserved' ? glance('up') : { gesture: policy === 'friendly' ? 'shy' : 'joy' };
    case 'cheek': return policy === 'reserved' ? glance(away) : { gesture: policy === 'friendly' ? 'shy' : 'wave' };
    case 'hand': return { gesture: policy === 'playful' ? 'point' : 'wave' };
    case 'shoulder': return policy === 'reserved' ? glance(toward) : { gesture: 'point' };
    case 'accessory': return policy === 'friendly' ? { gesture: 'shy' } : glance(toward);
    default: return null;
  }
}

function neutral(clip) { return clip?.from === 'neutral' && clip.to === 'neutral'; }

function sameGeometry(view, geometry) {
  const names = Object.keys(view.anchors);
  return names.length === Object.keys(geometry.anchors).length && names.every(name => {
    const [x, y] = view.anchors[name];
    return geometry.anchors[name]?.[0] === x && geometry.anchors[name]?.[1] === y;
  }) && JSON.stringify(geometry.zones) === JSON.stringify(view.zones);
}

export function planContact(contact, { policy, mood, look, framing, view, resting = true, specialAllowed = true }) {
  if (!resting || policy === 'off' || mood === 'cooler' || mood === 'defeat') return null;
  const { kind, zone, side } = contact;
  const fallback = contactReaction(kind, zone, policy, mood, look, side, framing);
  const special = kind === 'stroke' && headZones.has(zone) ? 'stroke'
    : kind === 'tap' && look === 'yoruichi_cat' && zone === 'ear' ? 'ear'
    : kind === 'tap' && look === 'yoruichi_cat' && framing === 'full' && zone === 'tail' ? 'tail' : undefined;
  if (special && view && specialAllowed && mood !== 'focus' && mood !== 'low') {
    const clip = selectClip(view, 'touch', 'once', special);
    if (neutral(clip) && clip.variant === special && !clip.motion && clip.source.type === 'frames'
        && clip.source.frames[0]?.[0] === view.still && clip.source.frames.at(-1)?.[0] === view.still
        && sameGeometry(view, geometryAt(view, clip, 0))
        && sameGeometry(view, geometryAt(view, clip, clipDuration(clip) - 0.001))) {
      return { gesture: 'touch', variant: special, clip, duration: clipDuration(clip) };
    }
  }
  if (!fallback) return null;
  const { gesture, direction: variant } = fallback;
  if (!view) return { gesture, variant };
  const action = gesture === 'think' ? 'look' : gesture;
  const clip = selectClip(view, action, 'once', variant);
  if (!neutral(clip) || (variant && clip.variant !== variant)) return null;
  return { gesture, variant, clip, duration: clipDuration(clip) };
}
