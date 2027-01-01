import { onBeforeUnmount, shallowRef, watch } from 'vue';
import type { Ref } from 'vue';
import { clipDuration, frameAt, geometryAt, loadPack, neutralLook } from '../../web/atelier/packages.js';
import type { AtelierClip, AtelierView, Point } from '../../web/atelier/packages.js';
import { createDirector, planContact, sceneNow } from './director';
import type { AnimationFrame, Contact, LookDirection } from './director';
import { beginDesktopGesture, desktopContactCooldown } from './desktop-gesture';
import { errorText, ipc } from './ipc';
import type { FrameDrawing, Silhouette } from './silhouette';
import { windowPoint } from './silhouette';
import { useOverlayEdge } from './useOverlayEdge';
import type { Mode, OverlayFrame, OverlaySpace, OverlayState, ScreenPoint, WalkAction } from './types';
import { chooseDesktopInterest, idleActivities, idleDelay, pickIdleActivity, planWalk, routeClearAhead, sampleWalk, usesNativeSupportLine, walkingSeries } from './walk-plan';
import type { IdleActivity, InterestWalk, WalkOptions, WalkPoint, WalkRoute } from './walk-plan';

type WalkLease = {
  route: WalkRoute; sceneEpoch: number; space: OverlaySpace; dx: number; y: number;
  lastSample: number; automatic: boolean; pursue: boolean;
};
type DragLease = { routeId: string; epoch: number; sceneEpoch: number; origin: ScreenPoint; space: OverlaySpace };
type PointerHit = { zone: string | null; canvas: Silhouette };
type Grip = {
  id: number;
  holder: HTMLElement;
  start: ScreenPoint;
  pointer: ScreenPoint;
  frame: FrameDrawing;
  layout: Silhouette['layout'];
  source: Silhouette;
  trace: ReturnType<typeof beginDesktopGesture>;
  context: string;
  side?: 'left' | 'right';
  carry?: { enter: AtelierClip; hold: AtelierClip; out: AtelierClip; started: number; anchor: Point };
  zone: string | null;
  released: boolean;
  dragging?: Promise<void>;
  motion?: DragLease;
};
type Activity = { clips: AtelierClip[]; start: number; initiative?: boolean; finished?: () => void };
type WalkCommand = 'walk' | 'home' | 'inspect';
type FramePacket = { frame: OverlayFrame; visible: Silhouette['mask']; edge?: Silhouette;
  accepted?: () => void; settled?: (accepted: boolean) => void };
export function useOverlayWalk(state: Ref<OverlayState | undefined>, mode: Ref<Mode>, visible: Ref<boolean>,
  revision?: Ref<number | undefined>, prepareReaction?: (clip: AtelierClip) => Promise<boolean>) {
  const localAnimation = shallowRef<AnimationFrame>();
  const currentView = shallowRef<AtelierView>();
  const attentionBlocked = shallowRef(true);
  const reaction = createDirector();
  const edge = useOverlayEdge(() => idle());
  const reactionEpoch = reaction.reset();
  let room: OverlaySpace | undefined;
  let legacyStormClips: AtelierClip[] | undefined;
  let roomQuery: Promise<OverlaySpace | undefined> | undefined;
  let roomGeneration = 0;
  let silhouette: Silhouette | undefined;
  let route: WalkLease | undefined;
  let grip: Grip | undefined;
  const pointerHeld = shallowRef(false);
  const carrying = shallowRef(false);
  const contactReady = desktopContactCooldown();
  let preparingContact: object | undefined;
  let contactUntil = -Infinity;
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
  let menuSelection: WalkCommand | undefined;
  let lastSentMask: Silhouette['mask'] | undefined;
  let lastSentEpoch: number | undefined;
  let lastSentBase: ScreenPoint | undefined;
  let earlyCommand: { command: WalkCommand; expires: number } | undefined;
  let viewport = { width: window.innerWidth, height: window.innerHeight, ratio: window.devicePixelRatio };

  const sceneEpoch = () => state.value?.animation?.epoch ?? 0;
  const pointerContext = () => JSON.stringify([sceneEpoch(), revision?.value, roomGeneration,
    state.value?.avatar.id, state.value?.avatar.look, state.value?.avatar.framing, state.value?.scale]);
  const inOverlay = () => visible.value && (mode.value === 'desktop' || mode.value === 'observe');
  const inDesktop = () => mode.value === 'desktop' && visible.value;
  const canAct = () => inDesktop() && !menuOpen && state.value?.walk && !state.value.walk.busy && !state.value.walk.reduced;
  const canWalkSettings = () => canAct() && !edge.active.value && !state.value?.walk?.walk_pinned && !state.value?.walk?.quiet
    && state.value?.avatar.id === 'yoruichi' && state.value.avatar.framing === 'full';
  const canWalk = () => Boolean(canWalkSettings() && state.value?.avatar.look
    && room?.walk_admitted_looks?.includes(state.value.avatar.look));
  const canInitiate = () => canAct() && state.value?.walk?.initiative !== 'off' && !state.value?.walk?.quiet;
  const neutral = () => {
    const clip = silhouette?.frame.clip;
    return Boolean(silhouette?.mask.length && (!clip
      || clip.action === 'idle' && clip.from === 'neutral' && clip.to === 'neutral'));
  };
  const readyForInterest = () => Boolean(canInitiate() && room?.interactive && neutral() && !grip && !route && !starting
    && !activity && !localAnimation.value && !preparingContact && !edge.active.value);
  const canAttendEdge = () => canInitiate() && edge.seated.value && !edge.glancing.value && !grip;
  const idleAllowed = () => {
    const settings = state.value?.walk;
    return settings && (settings.walk_auto || settings.idle_activities || settings.idle_sleep);
  };

  function showError(error: unknown) {
    console.warn('Прогулка Йоруичи:', errorText(error));
  }

  function noticeAvailability() { attentionBlocked.value = !readyForInterest() && !canAttendEdge(); }

  function cancelLocalContact() {
    preparingContact = undefined;
    contactUntil = -Infinity;
    clearTimeout(reactionTimer);
    localAnimation.value = undefined;
    reaction.cancelTouch();
  }

  function stopLease() {
    const active = route;
    route = undefined;
    const waiting = queued;
    queued = undefined;
    waiting?.settled?.(false);
    if (active) void ipc.endOverlayMotion(active.space.epoch, active.route.routeId).catch(() => undefined);
  }

  function cancelGrip() {
    const held = grip;
    grip = undefined;
    pointerHeld.value = false;
    carrying.value = false;
    if (!held) return;
    if (held.motion && queued?.frame.routeId === held.motion.routeId) {
      queued.settled?.(false);
      queued = undefined;
    }
    if (held.holder.hasPointerCapture(held.id)) held.holder.releasePointerCapture(held.id);
    if (held.motion) void ipc.endOverlayMotion(held.motion.epoch, held.motion.routeId).catch(() => undefined);
  }

  function suspend() {
    void edge.cancel();
    generation++;
    earlyCommand = undefined;
    menuSelection = undefined;
    clearTimeout(idleTimer);
    stopLease();
    activity = undefined;
    cancelLocalContact();
    noticeAvailability();
  }

  function stop() {
    suspend();
    cancelGrip();
    noticeAvailability();
  }

  function idle() {
    clearTimeout(idleTimer);
    noticeAvailability();
    if (!canInitiate() || !idleAllowed() || grip || route || starting || activity || localAnimation.value
        || preparingContact || edge.active.value) return;
    const delay = idleDelay(Math.random);
    const deadline = sceneNow() + delay;
    idleTimer = setTimeout(async () => {
      if (sceneNow() - deadline > 1000) { idle(); return; }
      if (!readyForInterest() || !idleAllowed()) { idle(); return; }
      await inspect(false);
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
  watch(revision ? [...sceneGeometry, revision] : sceneGeometry, resetTransport, { flush: 'sync' });
  watch([() => state.value?.walk?.busy, () => state.value?.walk?.reduced, () => state.value?.walk?.quiet,
    () => state.value?.walk?.walk_pinned, () => state.value?.walk?.walk_auto, () => state.value?.walk?.overlay_drag,
    () => state.value?.walk?.idle_activities, () => state.value?.walk?.idle_sleep, () => state.value?.walk?.initiative],
  () => {
    if (!canAct() && !grip) stop();
    else if (route?.automatic && (!canWalk() || !state.value?.walk?.walk_auto)
        || activity?.initiative && (!canInitiate() || !idleAllowed()) || starting && !canInitiate()) suspend();
    else if (route && !canWalk()) stopLease();
    if (grip && !state.value?.walk?.overlay_drag && grip.trace.intent() === 'drag') cancelGrip();
    idle();
  }, { flush: 'sync' });

  watch([() => state.value?.avatar.look, () => state.value?.avatar.id, () => state.value?.avatar.framing],
    async ([look, id, framing], _, onCleanup) => {
    let active = true;
    onCleanup(() => { active = false; });
    currentView.value = undefined;
    if (!look || !id) return;
    const pack = await loadPack(look, id);
    if (active) {
      currentView.value = pack?.views[framing ?? 'full'];
      noticeAvailability();
    }
  }, { immediate: true });

  watch(localAnimation, noticeAvailability, { flush: 'sync' });
  watch([() => state.value?.walk?.touch, () => state.value?.walk?.mood], () => {
    if (!preparingContact && sceneNow() >= contactUntil) return;
    cancelLocalContact();
    idle();
  }, { flush: 'sync' });

  async function getRoom() {
    if (!inOverlay()) return;
    if (!roomQuery) {
      const current = roomGeneration;
      const query = ipc.overlaySpace().then(async (context) => {
        if (state.value?.avatar.look === 'storm' && context.walk_sources?.storm === 'legacy_x11' && !legacyStormClips) {
          const { default: legacy } = await import('./walk-storm-legacy.json', { with: { type: 'json' } });
          legacyStormClips = legacy.clips as unknown as AtelierClip[];
        }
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

  function surroundings(context: OverlaySpace, shown: Silhouette, view: AtelierView, automatic: boolean) {
    const stored = state.value?.walk?.walk_home;
    const home = stored?.monitor === context.monitor ? stored
      : firstAnchor.get(`${state.value?.avatar.id}/${context.monitor}`);
    const { x, scale, width } = shown.layout;
    const base = windowPoint(shown.layout, shown.placementBase ?? shown.base);
    const right = Math.max(0, context.size.width - x - width * scale);
    const area = { ...context.work, x: context.work.x + x, width: context.work.width - x - right };
    const start: WalkPoint = [context.origin.x + base.x, context.origin.y + base.y];
    const cursor: WalkPoint | undefined = automatic && context.cursor ? [context.cursor.x, context.cursor.y] : undefined;
    const obstacles = state.value?.walk?.walk_obstacles.filter(({ monitor }) => monitor === context.monitor) ?? [];
    const walkingView = state.value?.avatar.look === 'storm' && context.walk_sources?.storm === 'legacy_x11'
      ? { ...view, clips: legacyStormClips ?? [] } : view;
    const paths: WalkOptions = { series: walkingSeries(walkingView).filter(usesNativeSupportLine), area, obstacles, cursor, start, scale,
      routeId: crypto.randomUUID(), sceneEpoch: sceneEpoch(), startedAt: sceneNow() + 120 };
    return { home, paths };
  }

  async function walk(home = false, automatic = false, interest?: InterestWalk) {
    if (!canWalk() || grip || route || starting || activity || !currentView.value || !silhouette) return;
    starting = true;
    const token = ++generation;
    const view = currentView.value;
    noticeAvailability();
    try {
      const context = await getRoom();
      const shown = silhouette;
      if (!context?.interactive || !shown || token !== generation || !canWalk() || grip
          || automatic && (!canInitiate() || !state.value?.walk?.walk_auto)) return;
      const { home: target, paths } = surroundings(context, shown, view, automatic);
      if (home && (!target || Math.abs(target.y - paths.start[1]) > 3)) return;
      const { x } = shown.layout;
      const proposal = planWalk({ ...paths, homeX: interest?.homeX ?? (home ? target?.x : undefined),
        direction: interest?.direction, cycles: interest?.cycles ?? (state.value?.walk?.mood === 'joy' ? 4 : 2),
        maxCycles: interest?.cycles });
      if (interest && proposal && proposal.cycles > interest.cycles) return;
      if (!proposal) return;
      const positions = proposal.parts.flatMap((part) => [0, part.lengthMs,
        ...(part.clip.motion?.map(([at]) => at) ?? []), ...(part.clip.geometry?.map(({ atMs }) => atMs) ?? [])]
        .filter((at) => at <= part.lengthMs)
        .flatMap((at) => [Math.max(0, at - 0.001), at])
        .map((at) => sampleWalk(proposal, proposal.startedAt + part.startsMs + at).origin[0] - x));
      const minX = Math.max(context.work.x, Math.floor(Math.min(...positions)));
      const maxX = Math.min(context.work.x + context.work.width - context.size.width, Math.ceil(Math.max(...positions)));
      await ipc.beginOverlayMotion(context.epoch, proposal.routeId, sceneEpoch(), 'walk',
        { minX, maxX }, automatic);
      if (token !== generation || !canWalk()) {
        await ipc.endOverlayMotion(context.epoch, proposal.routeId);
        return;
      }
      route = { route: proposal, sceneEpoch: sceneEpoch(), space: context, dx: x,
        y: context.origin.y, lastSample: sceneNow(), automatic, pursue: Boolean(interest) };
    } catch (error) { showError(error); }
    finally {
      starting = false;
      if (!route && interest && token === generation && readyForInterest()) activityHere();
      idle();
    }
  }

  function activityCandidates(view = currentView.value, shown = silhouette, context = room, destination?: WalkPoint) {
    const settings = state.value?.walk;
    if (!view || !shown || !context || !settings || state.value?.avatar.framing !== 'full') return [];
    const base = windowPoint(shown.layout, shown.placementBase ?? shown.base);
    const cursor = context.cursor;
    return idleActivities(view, destination ?? [context.origin.x + base.x, context.origin.y + base.y],
      shown.layout.scale, context.work,
      settings.walk_obstacles.filter(({ monitor }) => monitor === context.monitor),
      { activities: settings.idle_activities, sleep: settings.idle_sleep, quiet: settings.quiet,
        joy: settings.mood === 'joy', tone: settings.tone }, cursor ? [cursor.x, cursor.y] : undefined);
  }

  function startActivity(selected: IdleActivity) {
    previousActivity = selected.id;
    const [enter, hold, out] = selected.clips;
    activity = { clips: [enter, hold, hold, out], start: sceneNow(), initiative: true };
    noticeAvailability();
  }

  function activityHere() {
    const candidates = activityCandidates().filter(({ id }) => id.startsWith('activity.') && id !== previousActivity);
    const selected = pickIdleActivity(candidates);
    if (selected) startActivity(selected);
  }

  function glanceClip(direction: LookDirection) {
    return neutralLook(currentView.value, direction);
  }

  function attend(direction: LookDirection) {
    if (canAttendEdge()) return edge.attend(direction);
    const clip = glanceClip(direction);
    if (!readyForInterest() || !clip) return false;
    const time = sceneNow();
    const duration = clipDuration(clip);
    if (!reaction.touch(reactionEpoch, time, 'think', duration, direction, true)) return false;
    clearTimeout(idleTimer);
    localAnimation.value = reaction.sample(time);
    reactionTimer = setTimeout(() => { localAnimation.value = undefined; idle(); }, duration);
    noticeAvailability();
    return true;
  }

  async function inspect(immediate: boolean) {
    if (!readyForInterest()) return;
    clearTimeout(idleTimer);
    starting = true;
    const token = ++generation;
    noticeAvailability();
    let finished: (() => void) | undefined;
    try {
      const context = await getRoom();
      const shown = silhouette;
      const settings = state.value?.walk;
      const view = currentView.value;
      if (token !== generation || !context?.interactive || !shown || !neutral() || !settings || !view || !canInitiate() || grip) return;
      const { home, paths } = surroundings(context, shown, view, true);
      const weights = settings.walk_weights;
      const activities = activityCandidates(view, shown, context);
      const choice = chooseDesktopInterest({
        ...paths, home: home ? [home.x, home.y] : undefined,
        paths: settings.walk_auto && canWalk() && (!immediate || settings.idle_activities) ? paths : undefined,
        activities: immediate ? activities.filter(({ id }) => !id.startsWith('sleep.')) : activities,
        fitsDestination: settings.idle_activities ? (point) => activityCandidates(view, shown, context, point)
          .some(({ id }) => id.startsWith('activity.') && id !== previousActivity) : undefined,
        weights: { rest: weights.idle, activity: weights.activity, walk: weights.walk },
        previousIdle, previousActivity, inspect: immediate,
      });
      if (choice.kind !== 'look') previousIdle = choice.kind;
      if (choice.kind === 'rest') return;
      if (choice.kind === 'activity') {
        finished = () => {
          if (token !== generation || !canInitiate() || grip) return;
          const current = activityCandidates().find(({ id }) => id === choice.activity.id);
          if (current) startActivity(current);
        };
      }
      if (choice.kind === 'walk') {
        finished = () => {
          if (token === generation && canInitiate() && !grip) void walk(false, true, choice.path);
        };
      }
      const glance = choice.kind !== 'activity' || immediate ? glanceClip(choice.direction) : undefined;
      if (glance) {
        activity = { clips: [glance], start: sceneNow(), initiative: true, finished };
        finished = undefined;
      }
    } finally {
      starting = false;
      finished?.();
      idle();
    }
  }

  function frameAtActivity(now: number): FrameDrawing | undefined {
    if (!activity) return;
    let elapsed = now - activity.start;
    for (const clip of activity.clips) {
      const length = clipDuration(clip);
      if (elapsed < length) return { frame: frameAt(clip, elapsed), clip, offsetMs: elapsed };
      elapsed -= length;
    }
    const finished = activity.finished;
    activity = undefined;
    finished?.();
    idle();
  }

  function sample(now: number): FrameDrawing | undefined {
    if (edge.active.value) return edge.sample(now);
    if (grip) {
      const motion = grip.motion;
      if (grip.released) return { ...(silhouette?.frame ?? grip.frame), motion: undefined };
      if (!motion && (now < contactUntil || !canAct())) return;
      const drawn = grip.carry ? carryFrame(grip.carry, now) : grip.frame;
      const origin = motion ? dragOrigin(grip, motion, drawn) : undefined;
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

  function dragOrigin(pressed: Grip, motion: DragLease, drawn: FrameDrawing) {
    const carry = pressed.carry;
    const anchor = carry && currentView.value && geometryAt(currentView.value, drawn.clip, drawn.offsetMs).anchors.grip;
    const dx = carry && anchor ? (carry.anchor[0] - anchor[0]) * pressed.layout.scale : 0;
    const dy = carry && anchor ? (carry.anchor[1] - anchor[1]) * pressed.layout.scale : 0;
    return place({ x: motion.origin.x + pressed.pointer.x - pressed.start.x + dx,
      y: motion.origin.y + pressed.pointer.y - pressed.start.y + dy }, motion.space);
  }

  function moveStill(pressed: Grip) {
    const motion = pressed.motion;
    const shown = silhouette;
    if (!motion || !shown?.still || pressed.released) return;
    const origin = dragOrigin(pressed, motion, shown.frame);
    queued = {
      frame: { epoch: motion.epoch, sceneEpoch: motion.sceneEpoch, frame: ++number, routeId: motion.routeId, origin,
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
    void ipc.presentOverlayFrame(frame).then(async () => {
      if (current !== roomGeneration || frame.epoch !== room?.epoch) {
        packet.settled?.(false);
        return;
      }
      if (frame.mask !== undefined) {
        lastSentMask = visible;
        lastSentEpoch = frame.epoch;
      }
      lastSentBase = frame.baseOffset;
      if (packet.edge) await edge.presented(packet.edge, frame.frame);
      packet.settled?.(true);
      packet.accepted?.();
    }).catch(() => {
      packet.settled?.(false);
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
    noticeAvailability();
    if (grip?.released) return;
    const context = room;
    if (!context || !matchesViewport(context)) return;
    if (!shown.frame.motion && !edge.active.value) void restoreHome(context, shown);
    if (!inDesktop() || !context.interactive) return;
    const moves = shown.frame.motion;
    const baseOffset = windowPoint(shown.layout, shown.placementBase ?? shown.base);
    if (!moves && !edge.changedPosition(shown) && shown.mask === lastSentMask && context.epoch === lastSentEpoch
        && lastSentBase?.x === baseOffset.x && lastSentBase.y === baseOffset.y) return;
    const packet: FramePacket = {
      frame: { epoch: moves?.epoch ?? context.epoch, sceneEpoch: sceneEpoch(), frame: ++number,
        routeId: moves?.routeId, origin: moves?.origin, baseOffset },
      visible: shown.mask,
      edge: shown.frame.edge ? shown : undefined,
    };
    if (moves?.done) packet.accepted = () => {
      const active = route;
      if (active?.route.routeId !== moves.routeId) return;
      stopLease();
      if (!active.pursue) {
        void getRoom().then(() => idle());
        return;
      }
      const token = generation;
      starting = true;
      noticeAvailability();
      void getRoom().then((context) => {
        starting = false;
        if (context?.interactive && context.epoch === active.space.epoch
            && token === generation && canInitiate() && !grip) activityHere();
        idle();
      });
    };
    else if (!moves && shown.mask.length && earlyCommand) packet.accepted = () => {
      const request = earlyCommand;
      earlyCommand = undefined;
      if (request && sceneNow() < request.expires) {
        if (request.command === 'inspect') void inspect(true);
        else void walk(request.command === 'home');
      }
    };
    queued = packet;
    drain();
  }

  async function startDrag(pressed: Grip) {
    if (pressed !== grip || !state.value?.walk?.overlay_drag) return;
    cancelLocalContact();
    if (edge.active.value) await edge.cancel(false);
    const context = await getRoom();
    if (!context?.interactive || pressed !== grip || pressed.context !== pointerContext()
        || !inDesktop() || !state.value?.walk?.overlay_drag) return;
    const routeId = crypto.randomUUID();
    const epoch = sceneEpoch();
    try {
      await ipc.beginOverlayMotion(context.epoch, routeId, epoch, 'drag');
      if (pressed !== grip || pressed.context !== pointerContext() || !inDesktop() || !state.value?.walk?.overlay_drag) {
        await ipc.endOverlayMotion(context.epoch, routeId);
        return;
      }
      pressed.motion = { routeId, epoch: context.epoch, sceneEpoch: epoch, origin: context.origin, space: context };
      carrying.value = true;
      const view = currentView.value;
      const pose = pressed.frame.clip;
      if (view && state.value.avatar.framing === 'full' && canAct() && !state.value.walk?.quiet && !pressed.released
          && (!pose || pose.action === 'idle' && pose.from === 'neutral' && pose.to === 'neutral')) {
        const enter = view.clips.find(({ action, phase, from }) => action === 'carry' && phase === 'in' && from === 'neutral');
        const hold = view.clips.find(({ action, phase, from, variant }) =>
          action === 'carry' && phase === 'hold' && from === enter?.to && variant === enter?.variant);
        const out = view.clips.find(({ action, phase, from, to, variant }) =>
          action === 'carry' && phase === 'out' && from === hold?.to && to === 'neutral' && variant === enter?.variant);
        const anchor = geometryAt(view, pose, pressed.frame.offsetMs).anchors.grip;
        if (enter && hold && out && anchor) pressed.carry = { enter, hold, out, anchor, started: sceneNow() };
      }
      moveStill(pressed);
    } catch (error) { if (grip === pressed) showError(error); }
  }

  function press(event: PointerEvent, hit?: PointerHit) {
    if (grip) {
      if (event.pointerId !== grip.id || event.button !== 0 || !event.isPrimary) {
        cancelGrip();
        idle();
      }
      return;
    }
    if (!inDesktop() || !hit || !event.isPrimary || event.button !== 0 || !state.value?.walk
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const touch = Boolean(canAct()) && !edge.active.value && state.value.walk.touch !== 'off';
    const drag = state.value.walk.overlay_drag === true;
    if (!drag && !touch) return;
    const holder = event.currentTarget as HTMLElement;
    try { holder.setPointerCapture(event.pointerId); } catch { return; }
    if (!holder.hasPointerCapture(event.pointerId)) return;
    const point = { x: event.screenX, y: event.screenY };
    const side = hit.canvas.face ? event.clientX < hit.canvas.face.x ? 'left' : 'right' : undefined;
    if (edge.active.value) edge.interrupt();
    else if (sceneNow() >= contactUntil) stop();
    grip = { id: event.pointerId, holder, zone: hit.zone, side, frame: { ...hit.canvas.frame, motion: undefined },
      layout: hit.canvas.layout, source: hit.canvas, start: point, pointer: point, released: false, context: pointerContext(),
      trace: beginDesktopGesture({ ...point, time: event.timeStamp, zone: hit.zone },
        { touch, drag, scale: state.value?.scale }) };
    pointerHeld.value = true;
    idle();
  }

  function trackPointer(pressed: Grip, event: PointerEvent, hit?: PointerHit) {
    pressed.pointer = { x: event.screenX, y: event.screenY };
    if (pressed.trace.sample({ ...pressed.pointer, time: event.timeStamp, zone: hit?.zone ?? null }) === 'drag') {
      pressed.dragging ??= startDrag(pressed);
    }
  }

  function move(event: PointerEvent, hit?: PointerHit, hitAt?: (x: number, y: number) => PointerHit | undefined) {
    const pressed = grip;
    if (!pressed || pressed.released || pressed.id !== event.pointerId) return;
    if (!(event.buttons & 1) || !pressed.holder.hasPointerCapture(pressed.id)) {
      cancelGrip();
      idle();
      return;
    }
    if (hitAt) {
      for (const point of event.getCoalescedEvents?.() ?? []) {
        trackPointer(pressed, point, hitAt(point.clientX, point.clientY));
      }
    }
    trackPointer(pressed, event, hit);
    moveStill(pressed);
  }

  async function placeGrip(pressed: Grip) {
    await pressed.dragging;
    const motion = pressed.motion;
    if (pressed !== grip || pressed.context !== pointerContext() || !motion) return;
    const shown = silhouette ?? pressed.source;
    const origin = dragOrigin(pressed, motion, shown.frame);
    const baseOffset = windowPoint(shown.layout, shown.placementBase ?? shown.base);
    const accepted = await new Promise<boolean>((settled) => {
      queued = { frame: { epoch: motion.epoch, sceneEpoch: motion.sceneEpoch, frame: ++number,
        routeId: motion.routeId, origin, baseOffset }, visible: shown.mask, settled };
      drain();
    });
    if (pressed !== grip) return;
    const character = state.value?.avatar.id;
    try {
      if (accepted && canAct() && revision?.value !== undefined && currentView.value && state.value?.avatar.look
          && await edge.attach(currentView.value, state.value.avatar.look, shown,
            { epoch: motion.epoch, sceneEpoch: motion.sceneEpoch, revision: revision.value }, motion.routeId)) {
        pressed.motion = undefined;
        return;
      }
      await ipc.endOverlayMotion(motion.epoch, motion.routeId, accepted);
      pressed.motion = undefined;
      if (!accepted || pressed !== grip || pressed.context !== pointerContext() || !inDesktop() || !character) return;
      const home = { monitor: motion.space.monitor, x: origin.x + baseOffset.x, y: origin.y + baseOffset.y };
      await ipc.walkProfile(character, { walk_home: home });
      if (pressed !== grip || !inDesktop()) return;
      if (!state.value?.walk?.walk_pinned) {
        const slot = `${character}/${home.monitor}`;
        homed.add(slot);
        firstAnchor.set(slot, home);
      }
      if (pressed.carry && canAct()) {
        const { enter, hold, out } = pressed.carry;
        if (shown.frame.clip === hold) activity = { clips: [out], start: sceneNow() };
        else if (shown.frame.clip === enter) activity = { clips: [enter, out], start: sceneNow() - shown.frame.offsetMs };
      }
    } catch (error) { if (pressed === grip) showError(error); }
  }

  async function release(event: PointerEvent, cancelled = false, hit?: PointerHit) {
    const pressed = grip;
    if (!pressed || pressed.released || pressed.id !== event.pointerId) return;
    if (cancelled || !pressed.holder.hasPointerCapture(pressed.id)) {
      cancelGrip();
      idle();
      return;
    }
    trackPointer(pressed, event, hit);
    pressed.released = true;
    if (pressed.holder.hasPointerCapture(pressed.id)) pressed.holder.releasePointerCapture(pressed.id);
    if (pressed.trace.intent() === 'drag') {
      await placeGrip(pressed);
      if (pressed === grip) cancelGrip();
    } else {
      grip = undefined;
      pointerHeld.value = false;
      const kind = pressed.trace.contact();
      if (kind && pressed.zone) await startContact(pressed, { kind, zone: pressed.zone, side: pressed.side });
    }
    idle();
  }

  async function startContact(pressed: Grip, contact: Contact) {
    const current = state.value;
    const walk = current?.walk;
    const painted = silhouette?.frame.clip;
    const contactPose = neutral() || painted?.action === 'look' && painted.from === 'neutral' && painted.to === 'neutral';
    if (!current || !walk || pressed.context !== pointerContext() || !canAct() || !contactPose) return;
    const view = silhouette?.view ?? currentView.value;
    const motion = planContact(contact, { policy: walk.touch, mood: walk.mood, look: current.avatar.look ?? current.avatar.id,
      framing: current.avatar.framing, view, specialAllowed: neutral() });
    if (!motion?.clip || motion.duration === undefined
        || !contactReady(sceneNow(), contact.zone, Boolean(localAnimation.value || preparingContact))) return;
    if (prepareReaction) {
      const ticket = {};
      preparingContact = ticket;
      idle();
      const ready = await prepareReaction(motion.clip);
      if (preparingContact !== ticket) return;
      preparingContact = undefined;
      if (!ready || grip || pressed.context !== pointerContext() || !canAct() || silhouette?.view !== view
          || state.value?.walk?.touch !== walk.touch || state.value.walk?.mood !== walk.mood) return;
    }
    const time = sceneNow();
    const duration = motion.duration;
    if (!reaction.touch(reactionEpoch, time, motion.gesture, duration, motion.variant)) return;
    contactUntil = time + duration;
    localAnimation.value = reaction.sample(time);
    reactionTimer = setTimeout(() => { localAnimation.value = undefined; idle(); }, duration);
  }

  async function menu() {
    if (!inDesktop() || menuOpen) return;
    stop();
    menuOpen = true;
    noticeAvailability();
    clearTimeout(idleTimer);
    try { await ipc.walkMenu(); }
    catch (error) { showError(error); }
    finally {
      menuOpen = false;
      const selected = menuSelection;
      menuSelection = undefined;
      if (selected) void action(selected);
      else idle();
    }
  }

  async function action(command: WalkAction) {
    if (command === 'suspend') { suspend(); return; }
    if (command === 'stop' || command === 'corner' || command === 'anchor') { stop(); idle(); return; }
    if (command === 'walk' || command === 'home' || command === 'inspect') {
      if (menuOpen) { menuSelection = command; return; }
      const allowed = command === 'inspect' ? canInitiate() : room ? canWalk() : canWalkSettings();
      if (!allowed) return;
      if (!lastSentMask?.length || lastSentEpoch !== room?.epoch) {
        earlyCommand = { command, expires: sceneNow() + 4000 };
      } else if (command === 'inspect') await inspect(true);
      else await walk(command === 'home');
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
  return { action, sample, present, press, move, release, menu, localAnimation, attentionBlocked, attend,
    edgeSeated: edge.seated, edgeSector: edge.sector,
    pointerBusy: () => pointerHeld.value, isCarrying: () => carrying.value };
}
