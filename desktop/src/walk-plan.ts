import { clipDuration, findExactClip, frameAt, geometryAt, motionSeries, poseTime } from '../../web/atelier/packages.js';
import type { AtelierClip, AtelierFrame, AtelierGeometry, AtelierView } from '../../web/atelier/packages.js';
import type { CompanionMoodName, Mode, WalkPreferences, WalkWeights } from './types';

export type WalkPoint = readonly [number, number];
export interface WalkRect { x: number; y: number; width: number; height: number }
export type WalkDirection = 'left' | 'right';
type Support = NonNullable<AtelierClip['motion']>[number][2];
type WalkPhase = 'in' | 'hold' | 'out';

export interface WalkSeries {
  view: AtelierView;
  variant: string;
  direction: WalkDirection;
  in: AtelierClip;
  hold: AtelierClip;
  out: AtelierClip;
}

interface WalkPart {
  clip: AtelierClip;
  phase: WalkPhase;
  startsMs: number;
  lengthMs: number;
  displacement: number;
}

export interface WalkRoute {
  routeId: string;
  sceneEpoch: number;
  startedAt: number;
  durationMs: number;
  scale: number;
  series: WalkSeries;
  direction: WalkDirection;
  cycles: number;
  start: WalkPoint;
  end: WalkPoint;
  area: WalkRect;
  obstacles: readonly WalkRect[];
  parts: readonly WalkPart[];
}

export interface WalkSample {
  routeId: string;
  sceneEpoch: number;
  phase: WalkPhase;
  clip: AtelierClip;
  offsetMs: number;
  frame: AtelierFrame;
  geometry: AtelierGeometry;
  base: WalkPoint;
  origin: WalkPoint;
  support: Support;
  feet: { left?: WalkPoint; right?: WalkPoint };
  done: boolean;
}

export interface WalkOptions {
  series: readonly WalkSeries[];
  area: WalkRect;
  obstacles?: readonly WalkRect[];
  cursor?: WalkPoint;
  start: WalkPoint;
  scale: number;
  homeX?: number;
  direction?: WalkDirection;
  cycles?: number;
  maxCycles?: number;
  routeId: string;
  sceneEpoch: number;
  startedAt: number;
}

const epsilon = 1e-6;
const cursorMargin = 32;

function isRect(rect: WalkRect) {
  return [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width > 0 && rect.height > 0;
}

function isPoint(point: WalkPoint | undefined): point is WalkPoint {
  return Boolean(point && point.length === 2 && point.every(Number.isFinite));
}

function hasFoot(geometry: AtelierGeometry, support: Support) {
  const { base, foot_l: left, foot_r: right } = geometry.anchors;
  return isPoint(base)
    && (support !== 'left' && support !== 'both' || isPoint(left))
    && (support !== 'right' && support !== 'both' || isPoint(right));
}

function hasMotion(view: AtelierView, clip: AtelierClip) {
  const motion = clip.motion;
  if (!motion || motion.length < 2 || clip.source.type === 'webp') return false;
  if (motion[0][0] !== 0 || motion[0][1] !== 0 || motion.at(-1)![0] !== clipDuration(clip)) return false;
  return motion.every(([time, distance, support], index) => Number.isFinite(time) && Number.isFinite(distance)
    && (index === 0 || time > motion[index - 1][0])
    && ['left', 'right', 'both', 'none'].includes(support)
    && hasFoot(geometryAt(view, clip, Math.min(time, clipDuration(clip) - epsilon)), support))
    && (clip.geometry ?? []).every(({ atMs }) =>
      hasFoot(geometryAt(view, clip, atMs), motionAt(clip, atMs).support));
}

function distance(clip: AtelierClip) {
  return clip.motion?.at(-1)?.[1] ?? 0;
}

export function walkSectorWidth(workWidth: number, tracks: readonly WalkSeries[], scale: number, cycles: number) {
  const spans = tracks.map((track) => scale * Math.abs(distance(track.in) + distance(track.hold) * cycles + distance(track.out)));
  // A full route should reach another sector even on a wide work area.
  return Math.min(workWidth / 3, ...spans.filter((span) => Number.isFinite(span) && span > 0));
}

export function walkingSeries(view?: AtelierView): WalkSeries[] {
  if (!view) return [];
  const tracks: WalkSeries[] = [];
  for (const entry of view.clips) {
    const direction = entry.direction;
    if (entry.action !== 'walk' || entry.phase !== 'in' || entry.from !== 'neutral'
        || (direction !== 'left' && direction !== 'right')) continue;
    const series = motionSeries(view, 'walk', entry.variant, { to: `walk_${direction}`, direction });
    if (!series) continue;
    const { hold, out } = series;
    if (![entry, hold, out].every((clip) => hasMotion(view, clip))) continue;
    if (!hold.motion!.some(([, , support]) => support === 'left')
        || !hold.motion!.some(([, , support]) => support === 'right')
        || distance(hold) * (direction === 'right' ? 1 : -1) <= 0) continue;
    tracks.push({ view, variant: entry.variant, direction, in: entry, hold, out });
  }
  return tracks;
}

export function usesNativeSupportLine(series: WalkSeries): boolean {
  // The host window is tied to one horizontal line. A moving base would require a canvas offset and mask translation.
  const y = series.view.anchors.base?.[1];
  return Number.isFinite(y) && [series.in, series.hold, series.out].every((clip) =>
    (clip.geometry ?? []).every(({ anchors }) => !anchors?.base || anchors.base[1] === y));
}

export function motionAt(clip: AtelierClip, offsetMs: number): { displacement: number; support: Support } {
  const keys = clip.motion;
  if (!keys?.length) return { displacement: 0, support: 'none' };
  const elapsed = Math.max(0, offsetMs);
  const rightIndex = keys.findIndex(([time]) => time > elapsed);
  if (rightIndex < 0) {
    const [, displacement, support] = keys.at(-1)!;
    return { displacement, support };
  }
  const [a, x, support] = keys[Math.max(0, rightIndex - 1)];
  const [b, y] = keys[rightIndex];
  return { displacement: b > a ? x + (y - x) * ((elapsed - a) / (b - a)) : x, support };
}

function poseMotion(clip: AtelierClip, offsetMs: number) {
  // The endpoint is the complete stride, including at a hold-cycle boundary.
  return motionAt(clip, offsetMs >= clipDuration(clip) ? offsetMs : poseTime(clip, offsetMs));
}

// Inspect planted feet on displayed frames, including a complete repeat.
export function holdContactDrift(series: WalkSeries, scale: number): number {
  const { hold, view } = series;
  const length = clipDuration(hold);
  const timestamps = new Set([0, ...(hold.geometry ?? []).map(({ atMs }) => atMs)]);
  if (hold.source.type !== 'webp') {
    let time = 0;
    for (const frame of hold.source.frames) {
      timestamps.add(time);
      time += typeof frame[0] === 'string' ? frame[1] : frame[6]!;
    }
  }
  const frames = [...timestamps].sort((a, b) => a - b);
  const touched = new Map<'left' | 'right', WalkPoint>();
  const stride = motionAt(hold, length).displacement;
  let drift = 0;
  for (const cycle of [0, 1]) {
    for (const time of frames) {
      const { displacement, support } = motionAt(hold, time);
      const anchors = geometryAt(view, hold, time).anchors;
      for (const side of ['left', 'right'] as const) {
        if (support !== side && support !== 'both') {
          touched.delete(side);
          continue;
        }
        const foot = anchors[side === 'left' ? 'foot_l' : 'foot_r'];
        if (!isPoint(anchors.base) || !isPoint(foot)) return Infinity;
        const point: WalkPoint = [scale * (cycle * stride + displacement + foot[0] - anchors.base[0]),
          scale * (foot[1] - anchors.base[1])];
        const planted = touched.get(side);
        if (planted) drift = Math.max(drift, Math.hypot(point[0] - planted[0], point[1] - planted[1]));
        else touched.set(side, point);
      }
    }
  }
  return drift;
}

// Each part stores absolute offsets within the route. Rendering never
// integrates from a previous display tick.
function makeParts(series: WalkSeries, cycles: number): WalkPart[] {
  const parts: WalkPart[] = [];
  let startsMs = 0;
  let displacement = 0;
  function append(clip: AtelierClip, phase: WalkPhase) {
    const lengthMs = clipDuration(clip);
    parts.push({ clip, phase, startsMs, lengthMs, displacement });
    startsMs += lengthMs;
    displacement += distance(clip);
  }
  append(series.in, 'in');
  for (let cycle = 0; cycle < cycles; cycle++) append(series.hold, 'hold');
  append(series.out, 'out');
  return parts;
}

function originAt(base: WalkPoint, anchor: WalkPoint, scale: number): WalkPoint {
  return [base[0] - scale * anchor[0], base[1] - scale * anchor[1]];
}

function baseAt(route: Pick<WalkRoute, 'start' | 'scale'>, part: WalkPart, elapsed: number): WalkPoint {
  return [route.start[0] + route.scale * (part.displacement + poseMotion(part.clip, elapsed).displacement), route.start[1]];
}

function fits(rect: WalkRect, area: WalkRect, obstacles: readonly WalkRect[]) {
  return rect.x >= area.x - epsilon && rect.y >= area.y - epsilon
    && rect.x + rect.width <= area.x + area.width + epsilon && rect.y + rect.height <= area.y + area.height + epsilon
    && obstacles.every((occupied) => rect.x + rect.width <= occupied.x + epsilon
      || occupied.x + occupied.width <= rect.x + epsilon
      || rect.y + rect.height <= occupied.y + epsilon
      || occupied.y + occupied.height <= rect.y + epsilon);
}

function cropRect(view: AtelierView, origin: WalkPoint, scale: number, xTravel = 0): WalkRect {
  return { x: origin[0], y: origin[1], width: view.size[0] * scale + xTravel, height: view.size[1] * scale };
}

export function viewFits(view: AtelierView, base: WalkPoint, scale: number, area: WalkRect,
  obstacles: readonly WalkRect[] = [], clips: readonly AtelierClip[] = []): boolean {
  if (!isPoint(base) || !isPoint(view.anchors.base) || !Number.isFinite(scale) || scale <= 0
      || !isRect(area) || !obstacles.every(isRect)) return false;
  const anchors = [view.anchors.base, ...clips.flatMap((clip) =>
    (clip.geometry ?? []).map(({ atMs }) => geometryAt(view, clip, atMs).anchors.base))];
  return anchors.every((anchor) => isPoint(anchor) && fits(cropRect(view, originAt(base, anchor, scale), scale), area, obstacles));
}

function withCursor(obstacles: readonly WalkRect[], cursor?: WalkPoint): WalkRect[] {
  return cursor
    ? [...obstacles, { x: cursor[0] - cursorMargin, y: cursor[1] - cursorMargin,
      width: 2 * cursorMargin, height: 2 * cursorMargin }]
    : [...obstacles];
}

function phaseFits(route: WalkRoute, part: WalkPart, from: number, area: WalkRect, obstacles: readonly WalkRect[]) {
  const { clip, lengthMs } = part;
  const view = route.series.view;
  // Sweep a conservative full-canvas box through continuous motion and any
  // new discrete frame, using the old anchor until the geometry changes.
  const breakpoints = [from, lengthMs, ...(clip.motion ?? []).map(([time]) => time),
    ...(clip.geometry ?? []).map(({ atMs }) => atMs)];
  const times = [...new Set(breakpoints.filter((time) => from <= time && time <= lengthMs))].sort((a, b) => a - b);
  for (let i = 1; i < times.length; i++) {
    const start = times[i - 1], end = times[i];
    const a = baseAt(route, part, start), b = baseAt(route, part, end);
    const anchor = geometryAt(view, clip, poseTime(clip, start)).anchors.base;
    const origin = originAt([Math.min(a[0], b[0]), a[1]], anchor, route.scale);
    if (!fits(cropRect(view, origin, route.scale, Math.abs(b[0] - a[0])), area, obstacles)) return false;
  }
  const last = geometryAt(view, clip, Math.min(lengthMs, clipDuration(clip) - epsilon)).anchors.base;
  return fits(cropRect(view, originAt(baseAt(route, part, lengthMs), last, route.scale), route.scale), area, obstacles);
}

export function routeClearAhead(route: WalkRoute, time: number, area: WalkRect = route.area,
  obstacles: readonly WalkRect[] = route.obstacles, cursor?: WalkPoint): boolean {
  if (!isRect(area) || !obstacles.every(isRect) || cursor && !isPoint(cursor)) return false;
  const reserved = withCursor(obstacles, cursor);
  const elapsed = Math.max(0, time - route.startedAt);
  return route.parts.every((part) => part.startsMs + part.lengthMs < elapsed
    || phaseFits(route, part, Math.max(0, elapsed - part.startsMs), area, reserved))
    && viewFits(route.series.view, route.end, route.scale, area, reserved);
}

function withParts(route: WalkRoute, parts: readonly WalkPart[]): WalkRoute {
  const last = parts.at(-1)!;
  return { ...route, parts, durationMs: last.startsMs + last.lengthMs, end: baseAt(route, last, last.lengthMs) };
}

function candidate(options: WalkOptions, series: WalkSeries, cycles: number): WalkRoute {
  const { routeId, sceneEpoch, startedAt, scale, start, area } = options;
  return withParts({ routeId, sceneEpoch, startedAt, scale, series, direction: series.direction, cycles,
    start, end: start, durationMs: 0, area, obstacles: options.obstacles ?? [], parts: [] },
  makeParts(series, cycles));
}

export function planWalk(options: WalkOptions): WalkRoute | null {
  const obstacles = options.obstacles ?? [];
  if (!isRect(options.area) || !isPoint(options.start) || options.scale <= 0 || !Number.isFinite(options.scale)
      || !Number.isFinite(options.startedAt) || !options.routeId
      || (options.homeX !== undefined && !Number.isFinite(options.homeX))
      || (options.cursor && !isPoint(options.cursor)) || !obstacles.every(isRect)) return null;
  const { homeX, start, scale } = options;
  const maximum = Math.max(1, Math.min(5, Math.floor(options.maxCycles ?? 5)));
  const requested = Math.max(1, Math.min(maximum, Math.floor(options.cycles ?? 3)));
  let best: WalkRoute | null = null;
  let bestCost = homeX === undefined ? Infinity : Math.abs(homeX - start[0]);
  for (const track of options.series) {
    if (options.direction && track.direction !== options.direction) continue;
    const step = scale * distance(track.hold);
    const transition = scale * (distance(track.in) + distance(track.out));
    if (!Number.isFinite(step) || step === 0) continue;
    const homeCycles = homeX === undefined ? undefined : (homeX - start[0] - transition) / step;
    if (homeCycles !== undefined && homeCycles < 0) continue;
    const cap = homeCycles === undefined ? maximum
      : Math.min(Math.ceil(homeCycles), Math.ceil(options.area.width / Math.abs(step)) + 1);
    if (!Number.isSafeInteger(cap) || cap < 1) continue;
    const desired = homeCycles === undefined ? requested : Math.max(1, Math.min(cap, Math.round(homeCycles)));
    // Try the closest complete cycle count first, then shorten at a boundary.
    for (let offset = 0; offset < cap; offset++) {
      const counts = offset === 0 ? [desired] : [desired - offset, desired + offset];
      for (const cycles of counts) {
        if (cycles < 1 || cycles > cap) continue;
        const cost = homeX === undefined ? (cycles === 1 && requested > 1 ? 8 : offset)
          : Math.abs(homeX - (start[0] + transition + cycles * step));
        if (cost >= bestCost) continue;
        const route = candidate(options, track, cycles);
        if (!routeClearAhead(route, route.startedAt, route.area, route.obstacles, options.cursor)) continue;
        best = route;
        bestCost = cost;
      }
    }
  }
  return best;
}

function partAt(route: WalkRoute, elapsed: number): WalkPart {
  return route.parts.find((part) => elapsed < part.startsMs + part.lengthMs) ?? route.parts.at(-1)!;
}

export function sampleWalk(route: WalkRoute, time: number): WalkSample {
  const elapsed = Math.max(0, time - route.startedAt);
  const part = partAt(route, elapsed);
  const offsetMs = Math.min(part.lengthMs, elapsed - part.startsMs);
  const renderedAt = poseTime(part.clip, Math.min(offsetMs, clipDuration(part.clip) - epsilon));
  const geometry = geometryAt(route.series.view, part.clip, renderedAt);
  const base = baseAt(route, part, offsetMs);
  const origin = originAt(base, geometry.anchors.base, route.scale);
  const foot = (anchor: WalkPoint | undefined): WalkPoint | undefined => anchor
    && [origin[0] + route.scale * anchor[0], origin[1] + route.scale * anchor[1]];
  return { routeId: route.routeId, sceneEpoch: route.sceneEpoch, phase: part.phase, clip: part.clip,
    offsetMs: part.clip.motionSampling === 'frame' ? renderedAt : offsetMs, frame: frameAt(part.clip, renderedAt), geometry, base, origin,
    support: motionAt(part.clip, renderedAt).support, feet: { left: foot(geometry.anchors.foot_l), right: foot(geometry.anchors.foot_r) },
    done: elapsed >= route.durationMs };
}

export function stopWalk(route: WalkRoute, time: number, graceMs = 200): WalkRoute | null {
  const elapsed = Math.max(0, time - route.startedAt);
  if (elapsed >= route.durationMs || graceMs <= 0) return null;
  const current = partAt(route, elapsed);
  if (current.phase === 'out') return route.durationMs - elapsed <= graceMs ? route : null;
  const { out } = route.series;
  if (current.clip.to !== out.from) return null;
  const local = elapsed - current.startsMs;
  const safe = [...(current.clip.safeMs ?? []), current.lengthMs]
    .find((offset) => offset >= local && offset <= current.lengthMs);
  if (safe === undefined || safe - local + clipDuration(out) > graceMs) return null;
  const parts = route.parts.filter((part) => part.startsMs < current.startsMs);
  if (safe > 0) parts.push({ ...current, lengthMs: safe });
  parts.push({ clip: out, phase: 'out', startsMs: current.startsMs + safe,
    lengthMs: clipDuration(out), displacement: current.displacement + poseMotion(current.clip, safe).displacement });
  const shortened = withParts(route, parts);
  return routeClearAhead(shortened, time) ? shortened : null;
}

export interface IdleActivity {
  id: string;
  clips: AtelierClip[];
}

export function idleActivities(view: AtelierView, base: WalkPoint, scale: number, area: WalkRect,
  obstacles: readonly WalkRect[], preferences: {
    activities: boolean; sleep: boolean;
  }, cursor?: WalkPoint): IdleActivity[] {
  const candidates: IdleActivity[] = [];
  const reserved = withCursor(obstacles, cursor);
  for (const entry of view.clips) {
    const { action, variant } = entry;
    if (entry.phase !== 'in' || entry.from !== 'neutral') continue;
    if (action === 'sleep' ? !preferences.sleep
      : !(preferences.activities && (action === 'activity' || action === 'sit'))) continue;
    const partners = view.clips.filter((clip) => clip.action === action && clip.variant === variant);
    const hold = partners.find((clip) => clip.phase === 'hold' && clip.from === entry.to && clip.to === entry.to);
    const out = partners.find((clip) => clip.phase === 'out' && clip.from === entry.to && clip.to === 'neutral');
    if (!hold || !out || (action === 'sit' && !hold.geometry?.some(({ anchors }) => anchors?.seat))) continue;
    const clips = [entry, hold, hold, out];
    if (!viewFits(view, base, scale, area, reserved, clips)) continue;
    candidates.push({ id: `${action}.${variant}`, clips });
  }
  const solo = preferences.activities && neutralLifeClip(view, 'solo');
  if (solo && viewFits(view, base, scale, area, reserved, [solo])) candidates.push({ id: 'life.solo', clips: [solo] });
  return candidates;
}

export function neutralLifeClip(view: AtelierView | undefined, variant: string, direction: AtelierClip['direction'] = 'front') {
  if (!view) return null;
  const clip = findExactClip(view, 'life', variant, 'micro', { from: 'neutral', to: 'neutral', direction });
  if (!clip || clip.source.type !== 'frames' || clip.source.frames[0]?.[0] !== view.still
      || clip.source.frames.at(-1)?.[0] !== view.still) return null;
  return clip;
}

export function quietActivities(view: AtelierView): IdleActivity[] {
  const candidates: IdleActivity[] = [];
  const solo = neutralLifeClip(view, 'solo');
  if (solo) candidates.push({ id: 'life.solo', clips: [solo] });
  for (const [action, detail] of [['think.compare', 'shift'], ['think.reflect', 'breath']] as const) {
    const entry = findExactClip(view, action, 'a', 'in', { from: 'neutral' });
    if (!entry || entry.to === 'neutral') continue;
    const pose = { from: entry.to, to: entry.to };
    const hold = findExactClip(view, action, 'a', 'hold', pose);
    const micro = findExactClip(view, action, detail, 'micro', pose);
    const out = findExactClip(view, action, 'a', 'out', { from: entry.to, to: 'neutral' });
    if (hold && micro && out) candidates.push({ id: action, clips: [entry, hold, micro, hold, out] });
  }
  return candidates;
}

export function lifeDelay(random = Math.random): number {
  return 30_000 + Math.round(45_000 * Math.min(1, Math.max(0, random())));
}

export function idleDelay(random = Math.random): number {
  return 60_000 + Math.round(120_000 * Math.min(1, Math.max(0, random())));
}

const repertoire = new Map<string, readonly string[]>([
  ['storm', ['activity.book', 'activity.glove', 'sit.floor', 'sleep.doze']],
  ['yoruichi', ['activity.book', 'activity.hair', 'sit.floor', 'sleep.doze']],
  ['yoruichi_cat', ['activity.groom', 'activity.yarn', 'sit.loaf', 'sleep.curled']],
]);

export interface InterestPlan {
  id: string;
  interest: string;
  epoch: number;
  approved: boolean;
  route: 'here' | 'horizontal';
  place?: string;
  motive?: 'explore' | 'settle' | 'return';
  newToAvatar?: boolean;
  moreRoom?: boolean;
  reachable?: boolean;
  sameLevel?: boolean;
  released?: boolean;
  revisitWeight?: number;
}

export interface InterestSnapshot extends Pick<WalkPreferences,
  'quiet' | 'reduced' | 'busy' | 'tone' | 'walk_auto' | 'walk_pinned' | 'idle_activities' | 'idle_sleep'> {
  mode: Mode;
  initiativeAllowed: boolean;
  visible: boolean;
  interactive: boolean;
  unlocked: boolean;
  gameActive: boolean;
  pose: string;
  framing: string;
  look: string;
  mood: CompanionMoodName;
  epoch: number;
  walk_weights: WalkWeights;
  plans: readonly InterestPlan[];
  recent: readonly (string | null)[];
  lastMoved: boolean;
  here?: string;
  favorite?: string;
  visited: readonly (string | null)[];
  prefer?: 'walk' | 'activity';
}

export type DesktopInterest = { kind: 'rest' } | { kind: 'activity' | 'walk'; id: string; interest: string };

export function interestAllowed(s: InterestSnapshot) {
  const weights = s.walk_weights;
  return s.initiativeAllowed === true && s.mode === 'desktop' && s.visible === true && s.interactive === true
    && s.unlocked === true && s.busy === false && s.gameActive === false && s.reduced === false && s.quiet === false
    && s.pose === 'neutral' && ['head', 'torso', 'full'].includes(s.framing) && repertoire.has(s.look)
    && (s.tone === 'balanced' || s.tone === 'calm' || s.tone === 'playful')
    && ['steady', 'warm', 'joy', 'focus', 'low'].includes(s.mood)
    && Number.isSafeInteger(s.epoch) && s.epoch >= 0
    && Array.isArray(s.plans) && Array.isArray(s.recent)
    && [weights?.idle, weights?.activity, weights?.walk].every(n => Number.isInteger(n) && n >= 0 && n <= 100)
    && weights.idle > 0;
}

function permitsPath(s: InterestSnapshot, p: InterestPlan) {
  if (typeof p.place !== 'string' || !p.place.trim() || typeof s.here !== 'string' || !s.here.trim() || !Array.isArray(s.visited)
      || p.place === s.here || s.visited.includes(p.place)) return false;
  const explore = p.motive === 'explore';
  const settle = p.motive === 'settle' && p.interest !== 'walk' && p.moreRoom === true;
  const returns = p.motive === 'return' && p.place === s.favorite && s.mood === 'warm';
  return (explore || settle || returns) && s.framing === 'full' && s.walk_auto === true && s.walk_pinned === false
    && s.walk_weights.walk > 0
    && p.released === true && p.reachable === true && p.sameLevel === true;
}

function interestWeight(key: string, s: InterestSnapshot) {
  let weight = key.startsWith('sleep.') ? 0.35 : 1;
  if (s.tone === 'calm' && (key === 'activity.book' || key === 'activity.groom')) weight *= 3;
  if ((s.mood === 'focus' || s.mood === 'low') && (key === 'activity.book' || key === 'activity.groom' || key.startsWith('think.'))) {
    weight *= 3;
  }
  if (['activity.glove', 'activity.hair', 'activity.yarn'].includes(key)) {
    if (s.tone === 'playful') weight *= 3;
    if (s.mood === 'joy') weight *= 1.5;
  }
  if (s.recent.slice(1, 3).includes(key)) weight *= 0.25;
  return weight;
}

export function interestClass(weights: WalkWeights, calm: boolean, activities: boolean, paths: boolean,
  random: () => number) {
  const total = weights.idle * (calm ? 1.5 : 1) + weights.activity + weights.walk;
  const walk = paths ? Math.min(0.15, weights.walk / total) : 0;
  const activity = activities ? Math.min(0.45 - walk, weights.activity / total) : 0;
  if (!walk && !activity) return;
  const roll = random();
  if (!Number.isFinite(roll) || roll < 0 || roll >= 1) return;
  const split = 1 - walk;
  const start = split - activity;
  if (roll < start) return;
  return roll < split
    ? { kind: 'activity' as const, unit: (roll - start) / activity }
    : { kind: 'walk' as const, unit: (roll - split) / walk };
}

export function chooseDesktopInterest(s: InterestSnapshot, random = Math.random): DesktopInterest {
  const rest = { kind: 'rest' } as const;
  if (!s || !interestAllowed(s) || typeof random !== 'function') return rest;
  const weights = s.walk_weights;
  const seen = new Set<string>();
  const groups = { activity: new Map<string, InterestPlan[]>(), walk: new Map<string, InterestPlan[]>() };
  for (const p of s.plans) {
    if (typeof p?.id !== 'string' || !p.id.trim() || seen.has(p.id)) return rest;
    seen.add(p.id);
    if (p.approved !== true || p.epoch !== s.epoch) continue;
    const moves = p.route === 'horizontal';
    if (moves ? !permitsPath(s, p) : p.route !== 'here') continue;
    if (p.interest === 'walk') {
      if (!moves) continue;
    } else {
      const compatible = p.interest === 'life.solo' || (s.framing === 'full' ? repertoire.get(s.look)?.includes(p.interest)
        : p.interest === 'think.compare' || p.interest === 'think.reflect');
      if (!weights.activity || !compatible) continue;
      if (p.interest.startsWith('sleep.') ? s.idle_sleep !== true : s.idle_activities !== true) continue;
    }
    const group = moves ? groups.walk : groups.activity;
    const plans = group.get(p.interest) ?? [];
    plans.push(p);
    group.set(p.interest, plans);
  }

  const keys = new Set([...groups.activity.keys(), ...groups.walk.keys()]);
  if (keys.size > 1 && s.recent[0]) {
    groups.activity.delete(s.recent[0]);
    if (s.prefer !== 'walk') groups.walk.delete(s.recent[0]);
  }
  const activityWeight = groups.activity.size ? weights.activity : 0;
  const walkWeight = groups.walk.size ? weights.walk * (s.tone === 'calm' ? 0.6 : 1) : 0;
  if (!activityWeight && !walkWeight) return rest;
  const roll = random();
  if (!Number.isFinite(roll) || roll < 0 || roll >= 1) return rest;
  const split = activityWeight / (activityWeight + walkWeight);
  const availablePreference = s.prefer && groups[s.prefer].size ? s.prefer : undefined;
  const kind = availablePreference ?? (roll < split ? 'activity' : 'walk');
  const unit = availablePreference ? roll : kind === 'activity' ? roll / split : (roll - split) / (1 - split);
  const choices = [...groups[kind]].map(([key, plans]) => ({ plans, weight: interestWeight(key, s) }));
  let choicePoint = unit * choices.reduce((sum, choice) => sum + choice.weight, 0);
  for (const { plans, weight } of choices) {
    if (choicePoint < weight) {
      const adjusted = plans.map((plan) => plan.revisitWeight ?? 1);
      let planPoint = choicePoint / weight * adjusted.reduce((sum, value) => sum + value, 0);
      const plan = plans.find((_, index) => (planPoint -= adjusted[index]) < 0) ?? plans[plans.length - 1];
      return { kind, id: plan.id, interest: plan.interest };
    }
    choicePoint -= weight;
  }
  return rest;
}
