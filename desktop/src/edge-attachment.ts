import { clipDuration, findExactClip, frameAt, geometryAt, motionSeries } from '../../web/atelier/packages.js';
import type { AtelierClip, AtelierView, Point } from '../../web/atelier/packages.js';
import type { LookDirection } from './director.ts';

const poses = {
  storm: { edge: 'swing', edgePose: 'edge_swing', carry: 'a', carryPose: 'carry' },
  yoruichi: { edge: 'swing', edgePose: 'edge_swing', carry: 'a', carryPose: 'carry' },
  yoruichi_cat: { edge: 'paws', edgePose: 'edge_paws', carry: 'air', carryPose: 'carry_air' },
} as const;

export type EdgeLook = keyof typeof poses;
type Transfer = 'carry_to_edge' | 'edge_to_carry';
type Support = 'grip' | 'seat';
type Series = { in: AtelierClip; hold: AtelierClip; out: AtelierClip };
type Handoffs = Readonly<Record<string, { handoffMs: number }>>;
type TransitionPart = { clip: AtelierClip; initial: Support; handoff?: number };

const handoffFiles = import.meta.env ? import.meta.glob<{ version: number; clips: Handoffs }>(
  '../../web/atelier/packs/storm/handoffs.json', { eager: true, import: 'default' }) : {};
const handoffFile = Object.values(handoffFiles)[0];
const bundledHandoffs = handoffFile?.version === 1 ? handoffFile.clips : {};

function series(view: AtelierView, action: string, variant: string, pose: string): Series | undefined {
  return motionSeries(view, action, variant, { from: 'neutral', to: pose }) ?? undefined;
}

function lastExposure(clip: AtelierClip) {
  const duration = clipDuration(clip);
  return Math.max(0, duration - 0.001);
}

function matchesExposure(view: AtelierView, a: AtelierClip, at: number, b: AtelierClip, bt: number) {
  const first = frameAt(a, at);
  const second = frameAt(b, bt);
  if (first.path !== second.path || `${first.rect}` !== `${second.rect}` || `${first.offset}` !== `${second.offset}`) return false;
  const aGeometry = geometryAt(view, a, at);
  const bGeometry = geometryAt(view, b, bt);
  const keys = new Set([...Object.keys(aGeometry.anchors), ...Object.keys(bGeometry.anchors)]);
  return [...keys].every((key) => `${aGeometry.anchors[key]}` === `${bGeometry.anchors[key]}`)
    && JSON.stringify(aGeometry.zones) === JSON.stringify(bGeometry.zones);
}

function safeSupport(view: AtelierView, clip: AtelierClip, time: number, support: Support) {
  const { anchors } = geometryAt(view, clip, time);
  // The initial edge assets put the same point in base and seat on edge.hold.
  // Transition clips from ART-C1 must explicitly author both points.
  return anchors[support];
}

function exposureBounds(clip: AtelierClip) {
  const starts = [0];
  if (clip.source.type !== 'webp') {
    let time = 0;
    for (const frame of clip.source.frames.slice(0, -1)) {
      time += Number(frame.at(-1));
      starts.push(time);
    }
  }
  return starts;
}

function supportedThroughout(view: AtelierView, clip: AtelierClip, support: Support) {
  return exposureBounds(clip).every((time) => safeSupport(view, clip, time, support));
}

export function edgeClips(view: AtelierView, look: string, handoffs: Handoffs = bundledHandoffs) {
  if (!Object.hasOwn(poses, look)) return;
  const model = poses[look as EdgeLook];
  const seat = series(view, 'edge', model.edge, model.edgePose);
  const carry = series(view, 'carry', model.carry, model.carryPose);
  if (!seat || !carry || !supportedThroughout(view, seat.hold, 'seat')) return;

  function direct(name: Transfer): TransitionPart | undefined {
    const intoSeat = name === 'carry_to_edge';
    const start = intoSeat ? carry!.hold : seat!.hold;
    const end = intoSeat ? seat!.hold : carry!.hold;
    const clip = findExactClip(view, 'transfer', name, 'once', { from: start.from, to: end.from });
    const handoff = handoffs[`yoruichi/${look}/full/transfer/${name}/once`]?.handoffMs;
    if (!clip || clip.source.type === 'webp' || !Number.isInteger(handoff) || !handoff || handoff >= clipDuration(clip)
        || !exposureBounds(clip).includes(handoff) || !supportedThroughout(view, clip, 'grip')
        || !supportedThroughout(view, clip, 'seat') || !matchesExposure(view, clip, 0, start, 0)
        || !matchesExposure(view, clip, lastExposure(clip), end, 0)) return;
    return { clip, initial: intoSeat ? 'grip' : 'seat', handoff };
  }

  // Both directions are accepted together, so a partially imported set cannot strand a pose.
  const down = direct('carry_to_edge');
  const up = direct('edge_to_carry');
  const directPair = down && up ? { down, up } : undefined;

  function micro(direction: LookDirection) {
    const clip = findExactClip(view, 'look', direction, 'micro', { from: model.edgePose, to: model.edgePose, direction });
    if (!clip || clip.mirrorAllowed !== false || clip.motion
        || !matchesExposure(view, clip, lastExposure(clip), clip, 0)) return;
    const { anchors } = geometryAt(view, seat!.hold, 0);
    if (!anchors.seat || !exposureBounds(clip).every((time) => {
      const current = geometryAt(view, clip, time).anchors;
      return `${current.seat}` === `${anchors.seat}` && `${current.base}` === `${anchors.seat}`;
    })) return;
    return clip;
  }

  return { seat, carry, directPair, micro };
}

type EdgeClips = NonNullable<ReturnType<typeof edgeClips>>;
type Frame = ReturnType<typeof frameAt>;
export type EdgeDrawing = { frame: Frame; clip: AtelierClip; offsetMs: number; support: Support; anchor: Point };

export function edgeDrawing(view: AtelierView, clip: AtelierClip, offsetMs: number, support: Support): EdgeDrawing | undefined {
  const anchor = safeSupport(view, clip, offsetMs, support);
  return anchor && { frame: frameAt(clip, offsetMs), clip, offsetMs, support, anchor };
}

export function edgeTransition(view: AtelierView, clips: EdgeClips, name: Transfer, direct = true) {
  const intoSeat = name === 'carry_to_edge';
  const transfer = intoSeat ? clips.directPair?.down : clips.directPair?.up;
  const pieces: TransitionPart[] = direct && transfer ? [transfer] : intoSeat
    ? [{ clip: clips.carry.out, initial: 'grip' }, { clip: clips.seat.in, initial: 'seat' }]
    : [{ clip: clips.seat.out, initial: 'seat' }, { clip: clips.carry.in, initial: 'grip' }];

  if (!pieces.every(({ clip, initial }) => supportedThroughout(view, clip, initial))) return;
  const duration = pieces.reduce((sum, { clip }) => sum + clipDuration(clip), 0);
  return {
    duration,
    handoff: direct ? transfer?.handoff : undefined,
    sample(elapsed: number) {
      let offset = Math.max(elapsed, 0);
      for (const { clip, initial, handoff } of pieces) {
        const time = clipDuration(clip);
        if (offset < time) {
          const support = handoff !== undefined && offset >= handoff ? (initial === 'seat' ? 'grip' : 'seat') : initial;
          return edgeDrawing(view, clip, offset, support);
        }
        offset -= time;
      }
      return edgeDrawing(view, intoSeat ? clips.seat.hold : clips.carry.hold, 0, intoSeat ? 'seat' : 'grip');
    },
  };
}

export function edgeOrigin(target: Point, canvasOrigin: Point, anchor: Point, scale: number): Point {
  return [target[0] - canvasOrigin[0] - anchor[0] * scale, target[1] - canvasOrigin[1] - anchor[1] * scale];
}

export function fitsNativeEdgeHandoff(view: AtelierView, transition: ReturnType<typeof edgeTransition>,
  layout: { x: number; y: number; scale: number }, grip: Point, contact: Point): boolean {
  const handoff = transition?.handoff;
  if (handoff === undefined || ![...grip, ...contact, layout.x, layout.y, layout.scale].every(Number.isFinite)
      || layout.scale <= 0) return false;
  const before = transition?.sample(handoff - 0.001);
  const after = transition?.sample(handoff);
  if (before?.support !== 'grip' || after?.support !== 'seat') return false;
  const sameExposureGrip = geometryAt(view, after.clip, after.offsetMs).anchors.grip;
  if (!sameExposureGrip) return false;
  const canvas: Point = [layout.x, layout.y];
  const seatPosition = edgeOrigin(contact, canvas, after.anchor, layout.scale);
  // Check the visible exposure change and the movement caused by switching supports alone.
  return [before.anchor, sameExposureGrip].every((anchor) => {
    const position = edgeOrigin(grip, canvas, anchor, layout.scale);
    return Math.hypot(position[0] - seatPosition[0], position[1] - seatPosition[1]) <= 2;
  });
}

type PendingLook = { direction: LookDirection; expires: number; clip: AtelierClip };

export function createSeatedLook(view: AtelierView, clips: EdgeClips, started: number) {
  let holdStart = started;
  let next: PendingLook | undefined;
  let active: { start: number; clip: AtelierClip; resume: number } | undefined;
  let lastLook = -Infinity;
  let skip = '';
  const hold = clips.seat.hold;
  const holdLength = clipDuration(hold);

  return {
    request(direction: LookDirection, time: number) {
      next = undefined;
      const clip = clips.micro(direction);
      if (!clip) { skip = 'Нет совместимого сидячего взгляда для этого направления.'; return false; }
      if (active || time - lastLook < 4000) { skip = 'Действует пауза между взглядами.'; return false; }
      next = { direction, clip, expires: time + holdLength };
      return true;
    },
    cancel() { next = undefined; active = undefined; },
    reason() { return skip; },
    sample(time: number, currentSector: LookDirection | undefined, stableSupport: boolean, enabled: boolean) {
      if (!enabled) { active = undefined; next = undefined; }
      if (active) {
        const elapsed = time - active.start;
        const duration = clipDuration(active.clip);
        if (elapsed < duration) return edgeDrawing(view, active.clip, elapsed, 'seat');
        holdStart = active.start + duration - active.resume;
        active = undefined;
      }
      const offset = Math.max(0, time - holdStart) % holdLength;
      if (next && (time >= next.expires || currentSector !== next.direction)) {
        skip = 'Курсор ушёл или ожидание стыка завершилось.';
        next = undefined;
      }
      if (next && stableSupport && matchesExposure(view, hold, offset, next.clip, 0)) {
        active = { start: time, clip: next.clip, resume: offset };
        next = undefined;
        lastLook = time;
        skip = '';
        return edgeDrawing(view, active.clip, 0, 'seat');
      }
      return edgeDrawing(view, hold, offset, 'seat');
    },
  };
}
