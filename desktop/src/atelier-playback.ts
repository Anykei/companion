import { clipDuration, completeSeries, findExactClip, frameAt, neutralLook } from '../../web/atelier/packages.js';
import type { AtelierClip, AtelierPhase, AtelierView } from '../../web/atelier/packages.js';
import type { AnimationFrame } from './director';

type Frame = NonNullable<ReturnType<typeof frameAt>>;
type Part = { clip: AtelierClip; starts: number; stop: number; loop: boolean };
type DrawFrame = { frame: Frame; clip?: AtelierClip; offsetMs: number };
type ClipDiagnostic = { key: string; revision: string; found: boolean; joined: boolean; playable: boolean;
  reason: 'ready' | 'missing' | 'incompatible' };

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

function compatible(view: AtelierView, action: string, phase: AtelierPhase, pose: string, variant?: string) {
  if (variant !== undefined) return findExactClip(view, action, variant, phase, { from: pose });
  return view.clips.find((clip) => clip.action === action && clip.phase === phase && clip.from === pose);
}

export function createAtelierTimeline(view: AtelierView) {
  const idle = compatible(view, 'idle', 'hold', neutral);
  let plan: Part[] = [];
  let previous = '';
  let diagnostic: ClipDiagnostic | undefined;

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
    const resourcePhase = phase === 'sequence' ? 'in' : phase;
    const resource = variant !== undefined ? findExactClip(view, action, variant, resourcePhase) : null;
    diagnostic = variant === undefined ? undefined : {
      key: `${action}/${variant}/${resourcePhase}`, revision: `${animation?.epoch ?? 0}/${animation?.serial ?? 0}`,
      found: Boolean(resource), joined: false, playable: false, reason: resource ? 'incompatible' : 'missing',
    };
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

    const series = phase === 'sequence' ? completeSeries(view, action, variant) : null;
    if (phase === 'sequence' && series && pose === series.in.from) {
      append(series.in);
      append(series.hold);
    } else if (phase === 'sequence' && series && pose === series.hold.from) {
      append(series.hold);
    } else if (phase === 'micro' && pose !== neutral && active) {
      const waiting = action === 'think.compare' || action === 'think.reflect';
      const micro = (waiting && variant === undefined && compatible(view, 'wait_long', 'micro', pose, action.split('.')[1]))
        || compatible(view, action, 'micro', pose, variant);
      if (!micro || micro.to !== pose) return;
      const returnAction = active.clip.action === 'wait_long'
        ? (active.clip.variant === 'compare' ? 'think.compare' : 'think.reflect')
        : active.clip.action;
      const hold = compatible(view, returnAction, 'hold', pose,
        active.clip.action === 'wait_long' ? undefined : active.clip.variant);
      if (!hold) return;
      append(micro);
      append(hold);
    } else if (phase === 'ready' || phase === 'out') {
      const exit = compatible(view, action, phase, pose,
        variant ?? (active?.clip.action === action ? active.clip.variant : undefined));
      if (exit?.to === neutral) append(exit);
      else if (exit && phase === 'ready') {
        const settle = view.clips.find((clip) => clip.phase === 'out' && clip.from === exit.to && clip.to === neutral);
        if (settle) {
          append(exit);
          append(settle);
        }
      }
    } else if (phase !== 'sequence') {
      const exit = pose !== neutral && active
        ? compatible(view, active.clip.action, 'out', pose, active.clip.variant) : undefined;
      if (action === 'idle') {
        if (exit) append(exit);
      } else {
        if (pose !== neutral && (action === 'look' || action === 'touch')) return;
        const from = exit?.to ?? pose;
        const requested = variant !== undefined
          ? action === 'look' && phase === 'once'
            ? neutralLook(view, variant) : compatible(view, action, phase, from, variant)
          : (() => {
            const candidates = view.clips.filter((clip) => clip.action === action && clip.phase === phase && clip.from === from);
            return candidates[hash(`${animation?.requestId ?? ''}/${animation?.serial ?? 0}`) % candidates.length];
          })();
        if (requested && (action !== 'look' || requested.to === from)) {
          if (exit) append(exit);
          append(requested);
        }
      }
    }
    const last = next.at(-1);
    if (!last?.loop) {
      if ((last?.clip.to ?? pose) !== neutral) return;
      if (idle) append(idle);
    }
    plan = next;
    if (diagnostic && resource && next.some(({ clip, starts }) => clip === resource && starts >= stamp)) {
      diagnostic = { ...diagnostic, joined: true, playable: true, reason: 'ready' };
    }
  }

  function draw(animation: AnimationFrame | undefined, now: number): DrawFrame {
    command(animation, now);
    const active = activeAt(now);
    if (!active) return { frame: { path: view.still }, offsetMs: 0 };
    const offsetMs = offsetAt(active, now);
    const elapsed = now - active.starts;
    if (active.loop) {
      const variation = (active.clip.action === 'idle' || active.clip.action.startsWith('think.')) && elapsed >= 6000 &&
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

  return { draw, diagnostic: () => diagnostic };
}
