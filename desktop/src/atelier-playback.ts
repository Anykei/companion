import { clipDuration, completeSeries, frameAt, selectClip } from '../../web/atelier/packages.js';
import type { AtelierClip, AtelierView } from '../../web/atelier/packages.js';
import type { AnimationFrame } from './director';

type Frame = NonNullable<ReturnType<typeof frameAt>>;
type Part = { clip: AtelierClip; starts: number; stop: number; loop: boolean };
type DrawFrame = { frame: Frame; clip?: AtelierClip; offsetMs: number };

const neutral = 'neutral';

function part(clip: AtelierClip, starts: number, loop = clip.phase === 'hold'): Part {
  return { clip, starts, loop, stop: loop ? Infinity : starts + clipDuration(clip) };
}

function offsetAt(active: Part, time: number) {
  const duration = clipDuration(active.clip);
  const offset = Math.max(0, time - active.starts);
  return active.loop ? offset % duration : Math.min(offset, duration - 0.001);
}

function nextSafe(active: Part, time: number) {
  const duration = clipDuration(active.clip);
  const offset = offsetAt(active, time);
  const next = active.clip.safeMs?.find((safe) => safe >= offset) ?? duration;
  return time + next - offset;
}

function hash(value: string) {
  let result = 0;
  for (const letter of value) result = (Math.imul(result, 31) + letter.charCodeAt(0)) >>> 0;
  return result;
}

function compatible(view: AtelierView, action: string, phase: string, pose: string, variant?: string) {
  const candidates = view.clips.filter((clip) => clip.action === action && clip.phase === phase && clip.from === pose);
  return candidates.find((clip) => clip.variant === variant) ?? candidates[0];
}

export function createAtelierTimeline(view: AtelierView) {
  const idle = selectClip(view, 'idle', 'hold');
  let plan: Part[] = [];
  let previous = '';

  function activeAt(time: number) {
    return plan.find((candidate) => candidate.starts <= time && time < candidate.stop);
  }

  function command(animation: AnimationFrame | undefined, now: number) {
    const action = animation?.action ?? 'idle';
    const phase = animation?.phase ?? 'hold';
    const stamp = Math.min(now, animation?.stampMs ?? now);
    const variant = animation?.variant;
    const key = `${animation?.epoch}/${animation?.serial}/${action}/${phase}/${variant ?? ''}`;
    if (previous === key) return;
    previous = key;
    const displayed = activeAt(stamp) ?? activeAt(now);
    // Audio state controls every speech frame. A new command cannot inherit a talk pose or its safe point.
    const active = displayed?.clip.action === 'talk' ? undefined : displayed;
    const pose = active?.clip.to ?? neutral;
    let start = stamp;
    const next: Part[] = [];
    if (active && active.clip.action !== 'idle') {
      start = nextSafe(active, Math.max(stamp, active.starts));
      if (start > active.starts) next.push({ ...active, stop: start });
    }

    function append(clip: AtelierClip, loop?: boolean) {
      const current = part(clip, start, loop);
      next.push(current);
      if (!current.loop) start = current.stop;
    }

    const series = completeSeries(view, action);
    if (phase === 'sequence' && series && pose === series.in.from) {
      append(series.in);
      append(series.hold);
    } else if (phase === 'sequence' && series && pose === series.hold.from) {
      append(series.hold);
    } else if (phase === 'micro' && pose !== neutral && active) {
      const waiting = action === 'think.compare' || action === 'think.reflect';
      const micro = (waiting && compatible(view, 'wait_long', 'micro', pose, action.split('.')[1]))
        || compatible(view, action, 'micro', pose, variant);
      if (micro && micro.to === pose) append(micro);
      const returnAction = active.clip.action === 'wait_long'
        ? (active.clip.variant === 'compare' ? 'think.compare' : 'think.reflect')
        : active.clip.action;
      const hold = compatible(view, returnAction, 'hold', pose, active.clip.variant);
      if (hold) append(hold);
    } else if (phase === 'ready' || phase === 'out') {
      const exit = compatible(view, action, phase, pose, variant)
        ?? (active && compatible(view, active.clip.action, phase, pose, active.clip.variant));
      if (exit) append(exit);
    } else if (action !== 'idle') {
      const exit = pose !== neutral && active
        ? compatible(view, active.clip.action, 'out', pose, active.clip.variant) : undefined;
      if (exit) append(exit);
      const from = exit?.to ?? pose;
      const candidates = view.clips.filter((clip) => clip.action === action && clip.phase === phase && clip.from === from);
      const requested = candidates.find((clip) => clip.variant === variant)
        ?? candidates[hash(`${animation?.requestId ?? ''}/${animation?.serial ?? 0}`) % candidates.length];
      if (requested) append(requested);
    }
    if (!next.at(-1)?.loop && idle) append(idle);
    plan = next;
  }

  function draw(animation: AnimationFrame | undefined, now: number): DrawFrame {
    command(animation, now);
    const active = activeAt(now);
    if (!active) return { frame: { path: view.still }, offsetMs: 0 };
    const offsetMs = offsetAt(active, now);
    const elapsed = now - active.starts;
    if (active.loop) {
      const variation = active.clip.action !== 'talk' && elapsed >= 6000 &&
        view.clips.filter((clip) => clip.action === active.clip.action && clip.phase === 'micro'
        && clip.from === active.clip.to && clip.to === clip.from);
      if (variation && variation.length) {
        const interval = Math.floor(elapsed / 6000);
        const micro = variation[(hash(active.clip.variant) + interval) % variation.length];
        const position = elapsed % 6000;
        if (position < clipDuration(micro)) {
          const frame = frameAt(micro, position);
          if (frame) return { frame, clip: micro, offsetMs: position };
        }
      }
    }
    return { frame: frameAt(active.clip, offsetMs) ?? { path: view.still }, clip: active.clip, offsetMs };
  }

  return { draw };
}
