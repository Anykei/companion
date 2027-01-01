import { onBeforeUnmount, shallowRef, watch } from 'vue';
import type { Ref } from 'vue';
import { clipDuration, frameAt, geometryAt, loadPack } from '../../web/atelier/packages.js';
import type { AtelierClip, AtelierView, Point } from '../../web/atelier/packages.js';
import { createDirector, sceneNow, tapGesture, touchReaction, touchZone } from './director';
import type { AnimationFrame } from './director';
import { errorText, ipc } from './ipc';
import type { FrameDrawing, Silhouette } from './silhouette';
import { windowPoint } from './silhouette';
import type { Mode, OverlayFrame, OverlaySpace, OverlayState, ScreenPoint, WalkAction } from './types';
import { chooseIdle, idleActivities, idleDelay, pickIdleActivity, planWalk, routeClearAhead, sampleWalk, walkingSeries } from './walk-plan';
import type { WalkRoute } from './walk-plan';

type WalkLease = { route: WalkRoute; sceneEpoch: number; space: OverlaySpace; dx: number; y: number; lastSample: number; automatic: boolean };
type DragLease = { routeId: string; epoch: number; origin: ScreenPoint; space: OverlaySpace };
type Grip = {
  id: number;
  holder: HTMLElement;
  start: ScreenPoint;
  pointer: ScreenPoint;
  frame: FrameDrawing;
  layout: Silhouette['layout'];
  carry?: { enter: AtelierClip; hold: AtelierClip; out: AtelierClip; started: number; anchor: Point };
  zone: string | null;
  moved: boolean;
  released: boolean;
  timer?: ReturnType<typeof setTimeout>;
  motion?: DragLease;
};
type Activity = { clips: AtelierClip[]; start: number };
type FramePacket = { frame: OverlayFrame; visible: Silhouette['mask']; accepted?: () => void };
export function useOverlayWalk(state: Ref<OverlayState | undefined>, mode: Ref<Mode>, visible: Ref<boolean>,
  revision?: Ref<number | undefined>) {
  const localAnimation = shallowRef<AnimationFrame>();
  const currentView = shallowRef<AtelierView>();
  const reaction = createDirector();
  const reactionEpoch = reaction.reset();
  let room: OverlaySpace | undefined;
  let roomQuery: Promise<OverlaySpace | undefined> | undefined;
  let roomGeneration = 0;
  let silhouette: Silhouette | undefined;
  let route: WalkLease | undefined;
  let grip: Grip | undefined;
  let activity: Activity | undefined;
  let previousIdle: 'rest' | 'activity' | 'walk' = 'rest';
  let previousActivity: string | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let reactionTimer: ReturnType<typeof setTimeout> | undefined;
  let polling: ReturnType<typeof setInterval> | undefined;
  let queued: FramePacket | undefined;
  let pending = false;
  let number = 0;
  let generation = 0;
  let starting = false;
  const homed = new Set<string>();
  let restoredPin: string | undefined;
  let restoring: string | undefined;
  let failedRestore: { key: string; attempts: number } | undefined;
  let restoreRetry: ReturnType<typeof setTimeout> | undefined;
  const firstAnchor = new Map<string, ScreenPoint>();
  let menuOpen = false;
  let lastOrigin: ScreenPoint | undefined;
  let lastSentMask: Silhouette['mask'] | undefined;
  let lastSentEpoch: number | undefined;
  let lastSentBase: ScreenPoint | undefined;
  let earlyCommand: { home: boolean; expires: number } | undefined;
  let viewport = { width: window.innerWidth, height: window.innerHeight, ratio: window.devicePixelRatio };

  const sceneEpoch = () => state.value?.animation?.epoch ?? 0;
  const inOverlay = () => visible.value && (mode.value === 'desktop' || mode.value === 'observe');
  const inDesktop = () => mode.value === 'desktop' && visible.value;
  const canAct = () => inDesktop() && !menuOpen && state.value?.walk && !state.value.walk.busy && !state.value.walk.reduced;
  const canWalk = () => canAct() && !state.value?.walk?.walk_pinned && !state.value?.walk?.quiet
    && state.value?.avatar.framing === 'full' && state.value.avatar.look === 'storm';
  const idleAllowed = () => {
    const settings = state.value?.walk;
    return settings && (settings.walk_auto || settings.idle_activities || settings.idle_sleep);
  };

  function showError(error: unknown) {
    console.warn('Прогулка Йоруичи:', errorText(error));
  }

  function stopLease() {
    const active = route;
    route = undefined;
    queued = undefined;
    if (active) void ipc.endOverlayMotion(active.space.epoch, active.route.routeId).catch(() => undefined);
  }

  function cancelGrip() {
    const held = grip;
    grip = undefined;
    if (!held) return;
    clearTimeout(held.timer);
    if (held.holder.hasPointerCapture(held.id)) held.holder.releasePointerCapture(held.id);
    if (held.motion) void ipc.endOverlayMotion(held.motion.epoch, held.motion.routeId).catch(() => undefined);
  }

  function stop() {
    generation++;
    earlyCommand = undefined;
    stopLease();
    cancelGrip();
    activity = undefined;
    clearTimeout(reactionTimer);
    localAnimation.value = undefined;
    reaction.cancelTouch();
  }

  function idle() {
    clearTimeout(idleTimer);
    if (!canAct() || !idleAllowed() || grip || route || starting || activity || localAnimation.value) return;
    const delay = idleDelay(Math.random);
    const deadline = sceneNow() + delay;
    idleTimer = setTimeout(async () => {
      if (sceneNow() - deadline > 1000) { idle(); return; }
      if (!canAct() || !idleAllowed() || grip || route || starting) return;
      const token = generation;
      await getRoom();
      const settings = state.value?.walk;
      if (token !== generation || !settings || !canAct() || !idleAllowed() || grip || route || starting) {
        idle();
        return;
      }
      const candidates = activityCandidates();
      const weights = settings.walk_weights;
      const selected = chooseIdle({ rest: weights.idle, activity: weights.activity, walk: weights.walk },
        { activity: candidates.length > 0, walk: settings.walk_auto && Boolean(canWalk()) }, previousIdle, Math.random);
      previousIdle = selected;
      if (selected === 'walk') await walk(false, true);
      if (selected === 'activity') {
        const next = pickIdleActivity(candidates, previousActivity, Math.random);
        if (next) {
          previousActivity = next.id;
          const [enter, hold, out] = next.clips;
          activity = { clips: [enter, hold, hold, out], start: sceneNow() };
        }
      }
      if (!route && !activity) idle();
    }, delay);
  }

  function resetTransport() {
    stop();
    roomGeneration++;
    room = undefined;
    roomQuery = undefined;
    clearTimeout(restoreRetry);
    restoreRetry = undefined;
    restoring = failedRestore = undefined;
    silhouette = undefined;
    lastSentMask = undefined;
    lastSentEpoch = undefined;
    lastSentBase = undefined;
    if (inOverlay()) void getRoom();
    idle();
  }

  function viewportChanged() {
    const next = { width: window.innerWidth, height: window.innerHeight, ratio: window.devicePixelRatio };
    if (viewport.width === next.width && viewport.height === next.height && viewport.ratio === next.ratio) return;
    viewport = next;
    resetTransport();
  }

  const sceneGeometry = [mode, visible, sceneEpoch, () => state.value?.avatar.id,
    () => state.value?.avatar.look, () => state.value?.avatar.framing, () => state.value?.scale];
  watch(revision ? [...sceneGeometry, revision] : sceneGeometry, resetTransport);
  watch([() => state.value?.walk?.busy, () => state.value?.walk?.reduced, () => state.value?.walk?.quiet,
    () => state.value?.walk?.walk_pinned, () => state.value?.walk?.walk_auto, () => state.value?.walk?.overlay_drag,
    () => state.value?.walk?.idle_activities, () => state.value?.walk?.idle_sleep],
  () => {
    if (state.value?.walk?.reduced || (!canAct() && !grip)) stop();
    else if (!canWalk()) stopLease();
    if (grip && !state.value?.walk?.overlay_drag && grip.moved) cancelGrip();
    idle();
  }, { flush: 'sync' });

  watch([() => state.value?.avatar.look, () => state.value?.avatar.id], async ([look, id], _, onCleanup) => {
    let active = true;
    onCleanup(() => { active = false; });
    currentView.value = undefined;
    if (!look || !id) return;
    const pack = await loadPack(look, id);
    if (active) currentView.value = pack?.views.full;
  }, { immediate: true });

  async function getRoom() {
    if (!inOverlay()) return;
    if (!roomQuery) {
      const current = roomGeneration;
      const query = ipc.overlaySpace().then((context) => {
        if (!inOverlay() || roomGeneration !== current) return;
        const changed = room?.epoch !== context.epoch;
        room = context;
        if (changed && silhouette && !route && !grip) present(silhouette);
        return context;
      }).catch((error) => {
        if (roomGeneration === current) {
          room = undefined;
          showError(error);
        }
        return undefined;
      }).finally(() => { if (roomQuery === query) roomQuery = undefined; });
      roomQuery = query;
    }
    return roomQuery;
  }

  watch(() => inDesktop(), (entered) => {
    clearInterval(polling);
    room = undefined;
    if (!entered) return;
    void getRoom();
    polling = setInterval(async () => {
      if (!route && room?.interactive) return;
      const active = route;
      const current = await getRoom();
      if (active && route === active && (
        !current?.interactive || current.epoch !== active.space.epoch || current.monitor !== active.space.monitor
        || !routeClearAhead(active.route, sceneNow(), current.work,
          state.value?.walk?.walk_obstacles.filter(({ monitor }) => monitor === current.monitor),
          active.automatic && current.cursor ? [current.cursor.x, current.cursor.y] : undefined)
      )) {
        stopLease();
        idle();
      }
    }, 140);
  }, { immediate: true });

  watch([() => state.value?.walk?.pinned_anchor, () => state.value?.walk?.walk_pinned], () => {
    if (!state.value?.walk?.walk_pinned) restoredPin = undefined;
    if (room && silhouette && inOverlay()) void restoreHome(room, silhouette);
  });

  function place(point: ScreenPoint, context: OverlaySpace): ScreenPoint {
    const { work, size } = context;
    return {
      x: Math.max(work.x, Math.min(point.x, work.x + work.width - size.width)),
      y: Math.max(work.y, Math.min(point.y, work.y + work.height - size.height)),
    };
  }

  function matchesViewport({ size }: OverlaySpace) {
    return Math.abs(size.width - window.innerWidth) <= 1.5 && Math.abs(size.height - window.innerHeight) <= 1.5;
  }

  async function restoreHome(context: OverlaySpace, shown: Silhouette) {
    const source = state.value;
    const id = source?.avatar.id;
    if (!id || !matchesViewport(context) || grip || route || starting || restoring || restoreRetry !== undefined) return;
    const slot = `${id}/${context.monitor}`;
    const baseOffset = windowPoint(shown.layout, shown.placementBase ?? shown.base);
    if (!firstAnchor.has(slot)) firstAnchor.set(slot, { x: context.origin.x + baseOffset.x, y: context.origin.y + baseOffset.y });
    const pinned = source.walk?.walk_pinned;
    const home = pinned ? source.walk?.pinned_anchor ?? source.walk?.walk_home : source.walk?.walk_home;
    if (!home || (!pinned && (!inDesktop() || homed.has(slot)))
        || (home.monitor !== context.monitor && (!pinned || !context.monitors || context.monitors.includes(home.monitor)))) return;
    const key = JSON.stringify([slot, pinned, home, source.avatar.look, source.avatar.framing,
      context.scale, context.work, context.work_origin, context.size, baseOffset]);
    if (pinned && restoredPin === key || failedRestore?.key === key && failedRestore.attempts >= 2) return;
    const current = roomGeneration;
    restoring = key;
    try {
      await ipc.restoreOverlayHome(context.epoch, sceneEpoch(),
        { x: home.x - baseOffset.x, y: home.y - baseOffset.y }, baseOffset);
      if (current !== roomGeneration || restoring !== key) return;
      if (pinned) restoredPin = key;
      else homed.add(slot);
      failedRestore = undefined;
      await getRoom();
    } catch (error) {
      if (current !== roomGeneration || restoring !== key) return;
      const attempts = failedRestore?.key === key ? failedRestore.attempts + 1 : 1;
      failedRestore = { key, attempts };
      if (attempts === 1) {
        restoreRetry = setTimeout(async () => {
          restoreRetry = undefined;
          const next = await getRoom();
          if (current === roomGeneration && next && silhouette) void restoreHome(next, silhouette);
        }, 160);
      } else showError(error);
    } finally {
      if (current === roomGeneration && restoring === key) restoring = undefined;
    }
  }

  async function walk(home = false, automatic = false) {
    if (!canWalk() || grip || route || starting || activity || !currentView.value || !silhouette) return;
    starting = true;
    const token = ++generation;
    const view = currentView.value;
    try {
      const context = await getRoom();
      const shown = silhouette;
      if (!context?.interactive || !shown || token !== generation || !canWalk() || grip) return;
      const stored = state.value?.walk?.walk_home;
      const target = stored?.monitor === context.monitor ? stored
        : firstAnchor.get(`${state.value?.avatar.id}/${context.monitor}`);
      if (home && (!target || Math.abs(target.y - context.origin.y - shown.layout.y - shown.base[1] * shown.layout.scale) > 3)) return;
      const { x, y, scale, width } = shown.layout;
      const right = Math.max(0, context.size.width - x - width * scale);
      const area = { ...context.work, x: context.work.x + x, width: context.work.width - x - right };
      const start: [number, number] = [context.origin.x + x + shown.base[0] * scale,
        context.origin.y + y + shown.base[1] * scale];
      const routeId = crypto.randomUUID();
      const proposal = planWalk({ series: walkingSeries(view), area,
        obstacles: state.value?.walk?.walk_obstacles.filter(({ monitor }) => monitor === context.monitor),
        cursor: automatic && context.cursor ? [context.cursor.x, context.cursor.y] : undefined,
        start, scale, homeX: home ? target?.x : undefined,
        cycles: state.value?.walk?.mood === 'joy' ? 4 : 2,
        routeId, sceneEpoch: sceneEpoch(), startedAt: sceneNow() + 120,
      });
      if (!proposal) return;
      const positions = proposal.parts.flatMap((part) => [0, part.lengthMs,
        ...(part.clip.motion?.map(([at]) => at) ?? []), ...(part.clip.geometry?.map(({ atMs }) => atMs) ?? [])]
        .filter((at) => at <= part.lengthMs)
        .flatMap((at) => [Math.max(0, at - 0.001), at])
        .map((at) => sampleWalk(proposal, proposal.startedAt + part.startsMs + at).origin[0] - x));
      const minX = Math.max(context.work.x, Math.floor(Math.min(...positions)));
      const maxX = Math.min(context.work.x + context.work.width - context.size.width, Math.ceil(Math.max(...positions)));
      await ipc.beginOverlayMotion(context.epoch, routeId, sceneEpoch(), 'walk',
        { minX, maxX }, automatic);
      if (token !== generation || !canWalk()) { await ipc.endOverlayMotion(context.epoch, routeId); return; }
      route = { route: proposal, sceneEpoch: sceneEpoch(), space: context, dx: x,
        y: context.origin.y, lastSample: sceneNow(), automatic };
    } catch (error) { showError(error); }
    finally { starting = false; if (!route) idle(); }
  }

  function activityCandidates() {
    const view = currentView.value;
    const shown = silhouette;
    const context = room;
    const settings = state.value?.walk;
    if (!view || !shown || !context || !settings || state.value?.avatar.framing !== 'full') return [];
    const base = windowPoint(shown.layout, shown.base);
    return idleActivities(view, [context.origin.x + base.x, context.origin.y + base.y], shown.layout.scale,
      context.work, settings.walk_obstacles.filter(({ monitor }) => monitor === context.monitor),
      { activities: settings.idle_activities, sleep: settings.idle_sleep, quiet: settings.quiet, joy: settings.mood === 'joy' });
  }

  function frameAtActivity(now: number): FrameDrawing | undefined {
    if (!activity) return;
    let elapsed = now - activity.start;
    for (const clip of activity.clips) {
      const length = clipDuration(clip);
      if (elapsed < length) return { frame: frameAt(clip, elapsed), clip, offsetMs: elapsed };
      elapsed -= length;
    }
    activity = undefined;
    idle();
  }

  function sample(now: number): FrameDrawing | undefined {
    if (grip) {
      const motion = grip.motion;
      const { start, pointer, carry, layout } = grip;
      const drawn = carry ? carryFrame(carry, now) : grip.frame;
      const anchor = carry && currentView.value && geometryAt(currentView.value, drawn.clip, drawn.offsetMs).anchors.grip;
      const dx = carry && anchor ? (carry.anchor[0] - anchor[0]) * layout.scale : 0;
      const dy = carry && anchor ? (carry.anchor[1] - anchor[1]) * layout.scale : 0;
      const origin = motion ? place({ x: motion.origin.x + pointer.x - start.x + dx,
        y: motion.origin.y + pointer.y - start.y + dy }, motion.space) : undefined;
      return { ...drawn, motion: motion && origin ? { routeId: motion.routeId, epoch: motion.epoch, origin } : undefined };
    }
    if (route) {
      const active = route;
      if (now - active.lastSample > 500 || !canWalk() || active.sceneEpoch !== sceneEpoch()) {
        stopLease();
        idle();
        return;
      }
      active.lastSample = now;
      const frame = sampleWalk(active.route, now);
      return { frame: frame.frame, clip: frame.clip, offsetMs: frame.offsetMs, motion: {
        routeId: frame.routeId, epoch: active.space.epoch, done: frame.done,
        origin: { x: frame.origin[0] - active.dx, y: active.y },
      } };
    }
    return frameAtActivity(now);
  }

  function carryFrame(carry: NonNullable<Grip['carry']>, now: number): FrameDrawing {
    const elapsed = Math.max(0, now - carry.started);
    const intro = clipDuration(carry.enter);
    const clip = elapsed < intro ? carry.enter : carry.hold;
    const offsetMs = elapsed < intro ? elapsed : (elapsed - intro) % clipDuration(clip);
    return { frame: frameAt(clip, offsetMs), clip, offsetMs };
  }

  function moveStill(pressed: Grip) {
    const motion = pressed.motion;
    const shown = silhouette;
    if (!motion || !shown?.still) return;
    const origin = place({ x: motion.origin.x + pressed.pointer.x - pressed.start.x,
      y: motion.origin.y + pressed.pointer.y - pressed.start.y }, motion.space);
    queued = {
      frame: { epoch: motion.epoch, sceneEpoch: sceneEpoch(), frame: ++number, routeId: motion.routeId, origin,
        baseOffset: windowPoint(shown.layout, shown.placementBase ?? shown.base) },
      visible: shown.mask,
    };
    drain();
  }

  function drain() {
    if (pending || !queued) return;
    pending = true;
    const packet = queued;
    queued = undefined;
    const { frame, visible } = packet;
    const current = roomGeneration;
    if (lastSentMask !== visible || lastSentEpoch !== frame.epoch) frame.mask = visible;
    void ipc.presentOverlayFrame(frame).then(() => {
      if (current !== roomGeneration || frame.epoch !== room?.epoch) return;
      if (frame.mask !== undefined) {
        lastSentMask = visible;
        lastSentEpoch = frame.epoch;
      }
      lastSentBase = frame.baseOffset;
      if (frame.origin && grip?.motion?.routeId === frame.routeId) lastOrigin = frame.origin;
      packet.accepted?.();
    }).catch(() => {
      if (current !== roomGeneration) return;
      lastSentMask = undefined;
      lastSentBase = undefined;
      if (frame.routeId && route?.route.routeId === frame.routeId) stopLease();
      if (inDesktop() && frame.epoch === room?.epoch) {
        void getRoom();
      }
    }).finally(() => { pending = false; drain(); });
  }

  function present(shown: Silhouette) {
    if (!inOverlay()) return;
    silhouette = shown;
    const context = room;
    if (!context || !matchesViewport(context)) return;
    if (!shown.frame.motion) void restoreHome(context, shown);
    if (!inDesktop() || !context.interactive) return;
    const moves = shown.frame.motion;
    const baseOffset = windowPoint(shown.layout, shown.placementBase ?? shown.base);
    if (!moves && shown.mask === lastSentMask && context.epoch === lastSentEpoch
        && lastSentBase?.x === baseOffset.x && lastSentBase.y === baseOffset.y) return;
    const packet: FramePacket = {
      frame: { epoch: moves?.epoch ?? context.epoch, sceneEpoch: sceneEpoch(), frame: ++number,
        routeId: moves?.routeId, origin: moves?.origin, baseOffset },
      visible: shown.mask,
    };
    if (moves?.done) packet.accepted = () => {
      if (route?.route.routeId !== moves.routeId) return;
      stopLease();
      void getRoom().then(() => idle());
    };
    else if (!moves && shown.mask.length && earlyCommand) packet.accepted = () => {
      const request = earlyCommand;
      earlyCommand = undefined;
      if (request && sceneNow() < request.expires) void walk(request.home);
    };
    queued = packet;
    drain();
  }

  async function startDrag(pressed: Grip) {
    if (pressed.moved || !state.value?.walk?.overlay_drag) return;
    pressed.moved = true;
    clearTimeout(pressed.timer);
    const context = await getRoom();
    if (!context?.interactive || pressed !== grip || pressed.released) return;
    const routeId = crypto.randomUUID();
    try {
      await ipc.beginOverlayMotion(context.epoch, routeId, sceneEpoch(), 'drag');
      if (pressed !== grip || pressed.released) await ipc.endOverlayMotion(context.epoch, routeId);
      else {
        pressed.motion = { routeId, epoch: context.epoch, origin: context.origin, space: context };
        const view = currentView.value;
        if (view && state.value?.avatar.framing === 'full' && !state.value.walk?.reduced && !state.value.walk?.quiet) {
          const enter = view.clips.find(({ action, phase, from }) => action === 'carry' && phase === 'in' && from === 'neutral');
          const hold = view.clips.find(({ action, phase, from, variant }) =>
            action === 'carry' && phase === 'hold' && from === enter?.to && variant === enter?.variant);
          const out = view.clips.find(({ action, phase, from, to, variant }) =>
            action === 'carry' && phase === 'out' && from === hold?.to && to === 'neutral' && variant === enter?.variant);
          const anchor = geometryAt(view, pressed.frame.clip, pressed.frame.offsetMs).anchors.grip;
          if (enter && hold && out && anchor) pressed.carry = { enter, hold, out, anchor, started: sceneNow() };
        }
        moveStill(pressed);
      }
    } catch (error) { showError(error); }
  }

  function press(event: PointerEvent, hit: { zone: string | null; canvas: Silhouette }) {
    if (!inDesktop() || grip || !event.isPrimary || event.button !== 0 || !state.value?.walk) return;
    if (!state.value.walk.overlay_drag && state.value.walk.touch === 'off') return;
    const holder = event.currentTarget as HTMLElement;
    try { holder.setPointerCapture(event.pointerId); } catch { return; }
    if (!holder.hasPointerCapture(event.pointerId)) return;
    const point = { x: event.screenX, y: event.screenY };
    stop();
    const pressed: Grip = { id: event.pointerId, holder, zone: hit.zone, frame: { ...hit.canvas.frame, motion: undefined }, layout: hit.canvas.layout,
      start: point, pointer: point, moved: false, released: false };
    grip = pressed;
    lastOrigin = undefined;
    if (state.value.walk.overlay_drag) pressed.timer = setTimeout(() => { void startDrag(pressed); }, 280);
    idle();
  }

  function move(event: PointerEvent) {
    const pressed = grip;
    if (!pressed || pressed.id !== event.pointerId) return;
    pressed.pointer = { x: event.screenX, y: event.screenY };
    if (Math.hypot(pressed.pointer.x - pressed.start.x, pressed.pointer.y - pressed.start.y) >= 6) {
      if (state.value?.walk?.overlay_drag) void startDrag(pressed);
      else pressed.moved = true;
    }
    moveStill(pressed);
  }

  async function release(event: PointerEvent, cancelled = false) {
    const pressed = grip;
    if (!pressed || pressed.id !== event.pointerId) return;
    const shown = silhouette;
    const character = state.value?.avatar.id;
    pressed.released = true;
    grip = undefined;
    clearTimeout(pressed.timer);
    if (pressed.holder.hasPointerCapture(pressed.id)) pressed.holder.releasePointerCapture(pressed.id);
    if (pressed.motion) {
      try { await ipc.endOverlayMotion(pressed.motion.epoch, pressed.motion.routeId, !cancelled && Boolean(lastOrigin)); }
      catch (error) { showError(error); return; }
    }
    if (pressed.moved) {
      const context = await getRoom();
      if (!cancelled && character && character === state.value?.avatar.id && context && shown && pressed.motion && lastOrigin) {
        const base = windowPoint(shown.layout, shown.placementBase ?? shown.base);
        const home = { monitor: context.monitor, x: context.origin.x + base.x, y: context.origin.y + base.y };
        if (!state.value.walk?.walk_pinned) {
          const slot = `${character}/${context.monitor}`;
          homed.add(slot);
          firstAnchor.set(slot, home);
        }
        try { await ipc.walkProfile(character, { walk_home: home }); } catch (error) { showError(error); }
      }
      if (!cancelled && canAct() && shown?.frame.clip?.to === pressed.carry?.hold.to && pressed.carry) {
        activity = { clips: [pressed.carry.out], start: sceneNow() };
      }
    } else if (!cancelled && canAct() && state.value?.walk && state.value.walk.touch !== 'off' && pressed.zone) {
      const zone = touchZone(pressed.zone);
      const gesture = touchReaction(zone ? tapGesture(zone) : null, state.value.walk.touch, state.value.walk.quiet);
      const time = sceneNow();
      if (gesture && reaction.touch(reactionEpoch, time, gesture, 1200)) {
        localAnimation.value = reaction.sample(time);
        reactionTimer = setTimeout(() => { localAnimation.value = undefined; idle(); }, 1200);
      }
    }
    idle();
  }

  async function menu() {
    if (!inDesktop()) return;
    stop();
    menuOpen = true;
    clearTimeout(idleTimer);
    try { await ipc.walkMenu(); }
    catch (error) { showError(error); }
    finally { menuOpen = false; idle(); }
  }

  async function action(command: WalkAction) {
    if (command === 'stop' || command === 'corner' || command === 'anchor') { stop(); idle(); return; }
    if (command === 'walk' || command === 'home') {
      if (canWalk() && (!lastSentMask?.length || lastSentEpoch !== room?.epoch)) {
        earlyCommand = { home: command === 'home', expires: sceneNow() + 4000 };
      } else await walk(command === 'home');
      return;
    }
    const current = state.value;
    if (!current?.walk || !inDesktop()) return;
    try {
      if (command === 'auto') {
        await ipc.walkProfile(current.avatar.id, { walk_auto: !current.walk.walk_auto });
      }
    } catch (error) { showError(error); }
  }

  onBeforeUnmount(() => {
    stop();
    window.removeEventListener('resize', viewportChanged);
    clearInterval(polling);
    clearTimeout(idleTimer);
    clearTimeout(restoreRetry);
  });
  window.addEventListener('resize', viewportChanged);
  return { action, sample, present, press, move, release, menu, localAnimation,
    isCarrying: () => Boolean(grip?.moved) };
}
