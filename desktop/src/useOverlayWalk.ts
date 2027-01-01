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
import { chooseDesktopInterest, idleActivities, lifeDelay, neutralLifeClip, planWalk, quietActivities, routeClearAhead, sampleWalk, usesNativeSupportLine, walkingSeries, walkSectorWidth } from './walk-plan';
import type { IdleActivity, InterestPlan, WalkOptions, WalkPoint, WalkRoute } from './walk-plan';

type WalkLease = {
  route: WalkRoute; sceneEpoch: number; space: OverlaySpace; dx: number; y: number;
  lastSample: number; moved?: boolean; plan: LocalPlan; history: InterestHistory; places: InterestPlaces;
};
type DragLease = { routeId: string; epoch: number; sceneEpoch: number; origin: ScreenPoint; space: OverlaySpace };
type PointerHit = { zone: string | null; canvas: Silhouette };
type Grip = {
  id: number;
  holder: HTMLElement;
  start: ScreenPoint;
  startClient: ScreenPoint;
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
type Activity = { clips: AtelierClip[]; start: number; initiative?: boolean; interest?: string;
  shown?: () => void; finished?: () => void };
type LifeEvent = { action: string; phase: 'chosen' | 'shown' | 'completed' | 'cancelled' };
type LocalPlan = {
  summary: InterestPlan;
  activity?: IdleActivity;
  route?: WalkRoute;
};
type InterestHistory = { recent: string[] };
type InterestPlaces = {
  geometry: string; sectorWidth: number; visited: Map<string, number>; favorite?: string;
};
type InterestMemory = { history: InterestHistory; places?: InterestPlaces };
const idleWalkCycles = 2;
const firstGlanceMs = 4_500;
const firstActivityMs = 19_000;
const walkPriorityMs = 150_000;
const noReturnMs = 20_000;
const revisitMs = 120_000;
type FramePacket = { frame: OverlayFrame; visible: Silhouette['mask']; edge?: Silhouette;
  accepted?: () => void; settled?: (accepted: boolean) => void };
export function useOverlayWalk(state: Ref<OverlayState | undefined>, mode: Ref<Mode>, visible: Ref<boolean>,
  revision?: Ref<number | undefined>, prepareReaction?: (clip: AtelierClip) => Promise<boolean>,
  conversationBusy?: Ref<boolean>, now = sceneNow, random = Math.random) {
  const localAnimation = shallowRef<AnimationFrame>();
  const currentView = shallowRef<AtelierView>();
  const attentionBlocked = shallowRef(true);
  const lifeEvent = shallowRef<LifeEvent>();
  const edgeNotice = shallowRef('');
  let edgeNoticeTimer: ReturnType<typeof setTimeout> | undefined;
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
  const memories = new Map<string, InterestMemory>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let orientRemaining = firstGlanceMs;
  let idleRemaining = firstActivityMs;
  let idleSince: number | undefined;
  let walkSince: number | undefined;
  let walkRemaining = walkPriorityMs;
  let refusedPaths = 0;
  let nextAttempt = -Infinity;
  let orienting = false;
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
  let menuOpen = false;
  let lastSentMask: Silhouette['mask'] | undefined;
  let lastSentEpoch: number | undefined;
  let lastSentBase: ScreenPoint | undefined;
  let viewport = { width: window.innerWidth, height: window.innerHeight, ratio: window.devicePixelRatio };

  const sceneEpoch = () => state.value?.animation?.epoch ?? 0;
  const pointerContext = () => JSON.stringify([sceneEpoch(), revision?.value, roomGeneration,
    state.value?.avatar.id, state.value?.avatar.look, state.value?.avatar.framing, state.value?.scale]);
  const inOverlay = () => visible.value && (mode.value === 'desktop' || mode.value === 'observe');
  const inDesktop = () => mode.value === 'desktop' && visible.value;
  const conversationActive = () => Boolean(conversationBusy?.value || state.value?.walk?.speech_busy);
  const busy = () => Boolean(conversationActive() || state.value?.walk?.busy);
  const passiveActions = () => inDesktop() && state.value?.walk?.busy === true
    && state.value.walk.speech_busy === false && !conversationActive() && state.value.actions_suppressed !== true;
  const canAct = () => Boolean(inDesktop() && !menuOpen && state.value?.walk && !busy() && !state.value.walk.reduced
    && state.value.actions_suppressed !== true);
  const canGrip = () => inDesktop() && !menuOpen && !conversationActive();
  const canReactToGrip = () => {
    const snapshot = state.value;
    const walk = snapshot?.walk;
    return Boolean(canGrip() && walk && !walk.reduced
      && snapshot?.actions_suppressed !== true && (!walk.busy || walk.speech_busy === false));
  };
  const contactActive = () => Boolean(preparingContact || sceneNow() < contactUntil);
  const walkAvailable = () => Boolean(!edge.active.value && !state.value?.walk?.walk_pinned && state.value?.walk?.walk_auto
    && state.value.avatar.id === 'yoruichi' && state.value.avatar.framing === 'full' && state.value.avatar.look
    && room?.walk_admitted_looks?.includes(state.value.avatar.look));
  const canWalk = () => canInitiate() && walkAvailable();
  const initiativeEnabled = () => {
    const settings = state.value?.walk;
    return Boolean(inDesktop() && state.value?.actions_suppressed !== true && settings && !settings.reduced
      && settings.initiative && settings.initiative !== 'off'
      && !settings.quiet && state.value?.avatar.id === 'yoruichi');
  };
  const canInitiate = () => initiativeEnabled() && canAct();
  const neutral = () => {
    const clip = silhouette?.frame.clip;
    return Boolean(silhouette?.mask.length && (!clip
      || clip.action === 'idle' && clip.from === 'neutral' && clip.to === 'neutral'));
  };
  const atRest = () => !grip && !route && !starting
    && !activity && !localAnimation.value && !preparingContact;
  const readyForInterest = () => Boolean(canInitiate() && room?.interactive && neutral() && atRest() && !edge.active.value);
  const attentionEnabled = () => {
    const walk = state.value?.walk;
    return walk?.attention === true && (walk.initiative === 'rare' || walk.initiative === 'event') && !walk.quiet;
  };
  const canAttend = () => Boolean(canAct() && attentionEnabled()
    && room?.interactive && neutral() && atRest() && !edge.active.value);
  const canAttendEdge = () => Boolean(canAct() && attentionEnabled()
    && edge.seated.value && !edge.glancing.value && !grip);
  const idleAllowed = () => {
    const settings = state.value?.walk;
    return Boolean(settings && (settings.idle_activities || walkAvailable() ||
      settings.idle_sleep && state.value?.avatar.framing === 'full'));
  };

  function showError(error: unknown) {
    console.warn('Прогулка Йоруичи:', errorText(error));
  }

  function noticeAvailability() { attentionBlocked.value = !canAttend() && !canAttendEdge(); }

  function cancelLocalContact() {
    preparingContact = undefined;
    contactUntil = -Infinity;
    clearTimeout(reactionTimer);
    localAnimation.value = undefined;
    reaction.cancelTouch();
  }

  function stopLease(completed = false) {
    const active = route;
    route = undefined;
    const waiting = queued;
    queued = undefined;
    waiting?.settled?.(false);
    if (active) {
      if (!completed) cancelLifeEvent();
      void ipc.endOverlayMotion(active.space.epoch, active.route.routeId).catch(() => undefined);
    }
  }

  function pauseTransit() {
    if (!route && !starting) return;
    if (activity) return;
    generation++;
    starting = false;
    orienting = false;
    stopLease();
    cancelLifeEvent();
  }

  function cancelLifeEvent() {
    const event = lifeEvent.value;
    if (event?.phase === 'chosen' || event?.phase === 'shown') lifeEvent.value = { ...event, phase: 'cancelled' };
  }

  function cancelGrip() {
    const held = grip;
    grip = undefined;
    pointerHeld.value = false;
    carrying.value = false;
    edge.clearPreview();
    if (!held) return;
    if (held.motion && queued?.frame.routeId === held.motion.routeId) {
      queued.settled?.(false);
      queued = undefined;
    }
    if (held.holder.hasPointerCapture(held.id)) held.holder.releasePointerCapture(held.id);
    if (held.motion) void ipc.endOverlayMotion(held.motion.epoch, held.motion.routeId).catch(() => undefined);
  }

  function clearIdleTimer() {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }

  function suspend(preserveContact = true, preserveEdge = false) {
    if (!preserveEdge) void edge.cancel();
    generation++;
    starting = false;
    clearIdleTimer();
    stopLease();
    activity = undefined;
    orienting = false;
    cancelLifeEvent();
    if (!preserveContact || !contactActive()) cancelLocalContact();
    noticeAvailability();
  }

  function stop() {
    suspend(false);
    cancelGrip();
    noticeAvailability();
  }

  function idle() {
    noticeAvailability();
    const time = now();
    const active = Boolean((canInitiate() || initiativeEnabled() && (passiveActions() || menuOpen))
      && room?.interactive && idleAllowed() && !grip && !edge.active.value);
    const running = active && !route && (!activity || orienting)
      && (neutral() || orienting) && !preparingContact && (!localAnimation.value || !contactActive());
    if (idleSince !== undefined) {
      idleRemaining -= time - idleSince;
      if (orientRemaining !== Infinity) orientRemaining -= time - idleSince;
    }
    idleSince = running ? time : undefined;
    if (walkSince !== undefined) walkRemaining -= time - walkSince;
    walkSince = active && walkAvailable() ? time : undefined;

    if (passiveActions() || menuOpen) return;
    if (!running || starting || activity) { clearIdleTimer(); return; }
    if (idleTimer === undefined) scheduleIdle(Math.max(0, nextAttempt - time, Math.min(orientRemaining, idleRemaining)));
  }

  function scheduleIdle(delay: number) {
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (!readyForInterest() || !idleAllowed()) {
        nextAttempt = now() + 300;
        idle();
        return;
      }
      const elapsed = idleSince === undefined ? 0 : now() - idleSince;
      if (Math.min(orientRemaining, idleRemaining) > elapsed + 1) { idle(); return; }
      if (orientRemaining <= elapsed + 1 && idleRemaining > elapsed + 1) {
        orientRemaining = Infinity;
        orienting = true;
        const context = room!;
        const center = context.work.x + context.work.width / 2;
        const glance = neutralLifeClip(currentView.value, 'notice')
          ?? glanceClip(context.origin.x + context.size.width / 2 < center ? 'right' : 'left');
        if (glance) {
          void orient(glance);
        } else orienting = false;
        idle();
        return;
      }
      orientRemaining = Infinity;
      nextAttempt = now() + 1_000;
      void inspect();
    }, delay);
  }

  function completeInterest() {
    idleSince = undefined;
    idleRemaining = lifeDelay(random);
    refusedPaths = 0;
  }

  async function orient(clip: AtelierClip) {
    const token = generation;
    starting = true;
    lifeEvent.value = { action: 'look', phase: 'chosen' };
    try {
      if (prepareReaction && !await prepareReaction(clip)) return;
      if (token !== generation || !canInitiate() || grip) return;
      activity = { clips: [clip], start: now(), initiative: true,
        shown: () => { lifeEvent.value = { action: 'look', phase: 'shown' }; },
        finished: () => {
          orienting = false;
          if (lifeEvent.value?.phase === 'shown') lifeEvent.value = { action: 'look', phase: 'completed' };
          else cancelLifeEvent();
        },
      };
    } finally {
      if (token === generation) {
        starting = false;
        if (!activity) { orienting = false; cancelLifeEvent(); }
        idle();
      }
    }
  }

  function resetTransport(resetRhythm = false) {
    const time = now();
    if (idleSince !== undefined) {
      idleRemaining -= time - idleSince;
      if (orientRemaining !== Infinity) orientRemaining -= time - idleSince;
    }
    if (walkSince !== undefined) walkRemaining -= time - walkSince;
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
    idleSince = walkSince = undefined;
    if (resetRhythm) {
      orientRemaining = firstGlanceMs;
      idleRemaining = firstActivityMs;
      walkRemaining = walkPriorityMs;
    }
    nextAttempt = -Infinity;
    if (inOverlay()) void getRoom();
    idle();
  }

  function viewportChanged() {
    const next = { width: window.innerWidth, height: window.innerHeight, ratio: window.devicePixelRatio };
    if (viewport.width === next.width && viewport.height === next.height && viewport.ratio === next.ratio) return;
    viewport = next;
    resetTransport();
  }

  const sceneGeometry = [sceneEpoch, () => state.value?.avatar.id,
    () => state.value?.avatar.look, () => state.value?.avatar.framing, () => state.value?.scale];
  watch(sceneGeometry, () => resetTransport(true), { flush: 'sync' });
  watch(revision ? [mode, visible, revision] : [mode, visible], () => resetTransport(), { flush: 'sync' });
  watch([busy, conversationActive, () => state.value?.actions_suppressed,
    () => state.value?.walk?.reduced, () => state.value?.walk?.quiet,
    () => state.value?.walk?.walk_pinned, () => state.value?.walk?.walk_auto, () => state.value?.walk?.overlay_drag,
    () => state.value?.walk?.idle_activities, () => state.value?.walk?.idle_sleep, () => state.value?.walk?.initiative,
    () => state.value?.walk?.tone, () => state.value?.walk?.mood, () => state.value?.walk?.attention,
    () => JSON.stringify(state.value?.walk?.walk_obstacles), () => JSON.stringify(state.value?.walk?.walk_weights)],
  () => {
    const manualActionAllowed = canReactToGrip();
    const settings = state.value?.walk;
    const interest = activity?.interest;
    const activityDisabled = interest === 'walk' ? !walkAvailable() || settings?.walk_weights.walk === 0
      : Boolean(interest && (settings?.walk_weights.activity === 0
        || (interest.startsWith('sleep.') ? !settings?.idle_sleep : !settings?.idle_activities)));
    if (conversationActive()) { suspend(false, true); cancelGrip(); }
    else if (!initiativeEnabled() || activityDisabled || route && settings?.walk_weights.walk === 0) {
      suspend(true, manualActionAllowed || inDesktop() && state.value?.actions_suppressed !== true);
    } else if (passiveActions()) {
      pauseTransit();
    } else if (!canAct() || route && !canWalk()) {
      suspend(true, manualActionAllowed || inDesktop() && state.value?.actions_suppressed !== true);
    }
    if (!attentionEnabled() && !contactActive() && localAnimation.value) cancelLocalContact();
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
      idle();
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
        idle();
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

  watch(() => inDesktop() && Boolean(state.value?.walk?.initiative && state.value.walk.initiative !== 'off'), (entered) => {
    clearInterval(polling);
    if (!entered) return;
    void getRoom();
    polling = setInterval(async () => {
      if (!route && (room?.interactive || busy() || !canInitiate())) return;
      const active = route;
      const current = await getRoom();
      if (active && route === active && (
        !current?.interactive || current.epoch !== active.space.epoch || current.monitor !== active.space.monitor
        || !routeClearAhead(active.route, sceneNow(), current.work,
          state.value?.walk?.walk_obstacles.filter(({ monitor }) => monitor === current.monitor),
          current.cursor ? [current.cursor.x, current.cursor.y] : undefined)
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

  function surroundings(context: OverlaySpace, shown: Silhouette, view: AtelierView): WalkOptions {
    const { x, scale, width } = shown.layout;
    const base = windowPoint(shown.layout, shown.placementBase ?? shown.base);
    const right = Math.max(0, context.size.width - x - width * scale);
    const area = { ...context.work, x: context.work.x + x, width: context.work.width - x - right };
    const start: WalkPoint = [context.origin.x + base.x, context.origin.y + base.y];
    const cursor: WalkPoint | undefined = context.cursor ? [context.cursor.x, context.cursor.y] : undefined;
    const obstacles = state.value?.walk?.walk_obstacles.filter(({ monitor }) => monitor === context.monitor) ?? [];
    const walkingView = state.value?.avatar.look === 'storm' && context.walk_sources?.storm === 'legacy_x11'
      ? { ...view, clips: legacyStormClips ?? [] } : view;
    return { series: walkingSeries(walkingView).filter(usesNativeSupportLine), area, obstacles, cursor, start, scale,
      routeId: crypto.randomUUID(), sceneEpoch: sceneEpoch(), startedAt: now() + 120 };
  }

  async function beginWalk(plan: LocalPlan, previous: OverlaySpace, history: InterestHistory, places: InterestPlaces,
    token: number) {
    if (!plan.route || !canWalk() || grip || route || starting || activity || !silhouette || token !== generation) return;
    const prepared = plan.route;
    starting = true;
    lifeEvent.value = { action: 'walk', phase: 'chosen' };
    noticeAvailability();
    try {
      const context = await getRoom();
      const shown = silhouette;
      if (!context?.interactive || !shown || shown.view !== currentView.value
          || token !== generation || !canWalk() || grip || !matchesViewport(context)
          || context.epoch !== previous.epoch || context.monitor !== previous.monitor
          || context.origin.x !== previous.origin.x || context.origin.y !== previous.origin.y
          || placeGeometry(context) !== places.geometry) return;
      const proposal = { ...prepared, startedAt: now() + 120 };
      const cursor = context.cursor ? [context.cursor.x, context.cursor.y] as const : undefined;
      if (!routeClearAhead(proposal, proposal.startedAt, proposal.area, proposal.obstacles, cursor)
          || plan.activity && !activityCandidates(currentView.value, shown, context, proposal.end)
            .some(({ clips }) => clips[0] === plan.activity?.clips[0])) return;
      const { x } = shown.layout;
      const positions = proposal.parts.flatMap((part) => [0, part.lengthMs,
        ...(part.clip.motion?.map(([at]) => at) ?? []), ...(part.clip.geometry?.map(({ atMs }) => atMs) ?? [])]
        .filter((at) => at <= part.lengthMs)
        .flatMap((at) => [Math.max(0, at - 0.001), at])
        .map((at) => sampleWalk(proposal, proposal.startedAt + part.startsMs + at).origin[0] - x));
      const minX = Math.max(context.work.x, Math.floor(Math.min(...positions)));
      const maxX = Math.min(context.work.x + context.work.width - context.size.width, Math.ceil(Math.max(...positions)));
      await ipc.beginOverlayMotion(context.epoch, proposal.routeId, sceneEpoch(), 'walk',
        { minX, maxX }, true);
      if (token !== generation || !canWalk() || room?.epoch !== context.epoch) {
        await ipc.endOverlayMotion(context.epoch, proposal.routeId);
        return;
      }
      route = { route: { ...proposal, startedAt: now() }, sceneEpoch: sceneEpoch(), space: context, dx: x,
        y: context.origin.y, lastSample: now(), plan, history, places };
    } catch (error) { showError(error); }
    finally {
      if (token === generation) {
        if (!route) { refusedPaths++; cancelLifeEvent(); }
        starting = false;
        idle();
      }
    }
  }

  function activityCandidates(view = currentView.value, shown = silhouette, context = room, destination?: WalkPoint,
    clearance = 0) {
    const settings = state.value?.walk;
    if (!view || shown?.view !== view || !context || !settings) return [];
    if (state.value?.avatar.framing !== 'full') return settings.idle_activities ? quietActivities(view) : [];
    const base = windowPoint(shown.layout, shown.placementBase ?? shown.base);
    const cursor = context.cursor;
    const work = { ...context.work, x: context.work.x + clearance, width: context.work.width - clearance * 2 };
    const obstacles = settings.walk_obstacles.filter(({ monitor }) => monitor === context.monitor)
      .map((rect) => ({ ...rect, x: rect.x - clearance, width: rect.width + clearance * 2 }));
    return idleActivities(view, destination ?? [context.origin.x + base.x, context.origin.y + base.y],
      shown.layout.scale, work, obstacles, { activities: settings.idle_activities, sleep: settings.idle_sleep },
      cursor ? [cursor.x, cursor.y] : undefined);
  }

  async function startActivity(selected: IdleActivity, history: InterestHistory, places: InterestPlaces,
    sector: string, token: number) {
    if (!canInitiate() || grip || token !== generation) return;
    starting = true;
    noticeAvailability();
    const [enter] = selected.clips;
    lifeEvent.value = { action: selected.id, phase: 'chosen' };
    try {
      if (prepareReaction && !(await Promise.all([...new Set(selected.clips)].map(prepareReaction))).every(Boolean)) return;
      if (token !== generation || !canInitiate() || grip
          || !activityCandidates().some(({ clips }) => clips[0] === enter)) return;
      let visible = false;
      activity = { clips: selected.clips, start: now(), initiative: true, interest: selected.id,
        shown: () => {
          visible = true;
          remember(history, selected.id);
          lifeEvent.value = { action: selected.id, phase: 'shown' };
        },
        finished: () => {
          if (visible) {
            if (selected.id === 'activity.book') places.favorite = sector;
            completeInterest();
            lifeEvent.value = { action: selected.id, phase: 'completed' };
          } else cancelLifeEvent();
        },
      };
    } finally {
      if (token === generation) {
        starting = false;
        if (!activity) cancelLifeEvent();
        idle();
      }
    }
  }

  function placeGeometry(context: OverlaySpace) {
    return JSON.stringify([context.monitor, context.work, context.size, context.scale, state.value?.avatar.look]);
  }

  function placeSector(context: OverlaySpace, position: WalkPoint, width: number) {
    const last = Math.ceil(context.work.width / width) - 1;
    return String(Math.min(last, Math.max(0, Math.floor((position[0] - context.work.x) / width))));
  }

  function remember(history: InterestHistory, interest: string) {
    history.recent = [interest, ...history.recent.slice(0, 2)];
  }

  function localPlans(context: OverlaySpace, shown: Silhouette, view: AtelierView, paths: WalkOptions,
    places: InterestPlaces, here: string) {
    const plans: LocalPlan[] = [];
    const add = (interest: string, selected?: IdleActivity, route?: WalkRoute, place?: string,
      motive?: InterestPlan['motive'], revisitWeight?: number) => {
      plans.push({ summary: {
        id: String(plans.length), epoch: context.epoch, approved: true, interest,
        route: route ? 'horizontal' : 'here', place, motive, released: Boolean(route),
        sameLevel: route?.start[1] === route?.end[1], reachable: Boolean(route),
        moreRoom: motive === 'settle', revisitWeight,
      }, activity: selected, route });
    };
    for (const candidate of activityCandidates(view, shown, context)) add(candidate.id, candidate);
    if (!canWalk()) return plans;

    const ampleHere = new Set(activityCandidates(view, shown, context, paths.start, 16).map(({ id }) => id));
    const time = now();
    for (const direction of ['left', 'right'] as const) {
      const route = planWalk({ ...paths, routeId: crypto.randomUUID(), direction, cycles: idleWalkCycles, maxCycles: idleWalkCycles });
      if (!route) continue;
      const place = placeSector(context, route.end, places.sectorWidth);
      const age = time - (places.visited.get(place) ?? -Infinity);
      if (place === here || age < noReturnMs) continue;
      const revisitWeight = Math.min(1, age / revisitMs);
      add('walk', undefined, route, place, 'explore', revisitWeight);
      const ampleThere = new Set(activityCandidates(view, shown, context, route.end, 16).map(({ id }) => id));
      for (const candidate of activityCandidates(view, shown, context, route.end)) {
        if (!candidate.id.startsWith('activity.')) continue;
        if (place === places.favorite && candidate.id === 'activity.book' && state.value?.walk?.mood === 'warm') {
          add(candidate.id, candidate, route, place, 'return', revisitWeight);
        } else if (ampleThere.has(candidate.id) && !ampleHere.has(candidate.id)) {
          add(candidate.id, candidate, route, place, 'settle', revisitWeight);
        } else add(candidate.id, candidate, route, place, 'explore', revisitWeight);
      }
    }
    return plans;
  }

  function glanceClip(direction: LookDirection) {
    return neutralLook(silhouette?.view, direction);
  }

  function attend(direction: LookDirection) {
    if (canAttendEdge()) return edge.attend(direction);
    const clip = glanceClip(direction);
    if (!canAttend() || !clip) return false;
    const time = sceneNow();
    const duration = clipDuration(clip);
    if (!reaction.touch(reactionEpoch, time, 'think', duration, direction, true)) return false;
    localAnimation.value = reaction.sample(time);
    reactionTimer = setTimeout(() => {
      localAnimation.value = undefined;
      if (idleTimer === undefined) idle();
    }, duration);
    noticeAvailability();
    return true;
  }

  async function inspect() {
    if (!readyForInterest()) return;
    clearIdleTimer();
    starting = true;
    const token = ++generation;
    noticeAvailability();
    let begin: (() => void) | undefined;
    try {
      const context = await getRoom();
      const shown = silhouette;
      const current = state.value;
      const settings = current?.walk;
      const view = currentView.value;
      if (token !== generation || !context?.interactive || !matchesViewport(context)
          || !view || shown?.view !== view || !neutral() || !current || !settings || !canInitiate() || grip) return;
      const paths = surroundings(context, shown, view);
      const geometry = placeGeometry(context);
      const memory: InterestMemory = memories.get(current.avatar.id) ?? { history: { recent: [] } };
      memories.set(current.avatar.id, memory);
      if (memory.places?.geometry !== geometry) {
        const sectorWidth = walkSectorWidth(context.work.width, paths.series, paths.scale, idleWalkCycles);
        memory.places = { geometry, sectorWidth, visited: new Map() };
      }
      const { places, history } = memory;
      const here = placeSector(context, paths.start, places.sectorWidth);
      const plans = localPlans(context, shown, view, paths, places, here);
      const choice = chooseDesktopInterest({ ...settings, mode: mode.value, visible: visible.value,
        interactive: context.interactive, initiativeAllowed: canInitiate(), unlocked: context.interactive,
        busy: busy(), gameActive: settings.busy, pose: 'neutral', framing: current.avatar.framing ?? 'full',
        look: current.avatar.look ?? '', epoch: context.epoch, plans: plans.map(({ summary }) => summary),
        here, favorite: places.favorite, visited: [], recent: history.recent, lastMoved: false,
        prefer: refusedPaths >= 2 ? 'activity' : walkRemaining <= 0 ? 'walk' : undefined }, random);
      if (choice.kind === 'rest') return;
      const plan = plans.find(({ summary }) => summary.id === choice.id);
      if (!plan) return;
      if (!plan.route) {
        const selected = plan.activity;
        if (selected) begin = () => void startActivity(selected, history, places, here, token);
        return;
      }
      begin = () => void beginWalk(plan, context, history, places, token);
      const glance = glanceClip(plan.route.direction);
      if (glance) {
        const ready = !prepareReaction || await prepareReaction(glance);
        if (token !== generation || !canWalk() || grip) return;
        if (ready) {
          activity = { clips: [glance], start: now(), initiative: true, interest: 'walk', finished: begin };
          begin = undefined;
        }
      }
    } finally {
      if (token === generation) {
        starting = false;
        begin?.();
        idle();
      }
    }
  }

  function frameAtActivity(now: number): FrameDrawing | undefined {
    if (!activity) return;
    let elapsed = now - activity.start;
    for (const clip of activity.clips) {
      const length = clipDuration(clip);
      if (elapsed < length) return { frame: frameAt(clip, elapsed), clip, offsetMs: elapsed, activitySample: activity.initiative };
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

  function desktopPointer(pressed: Grip, motion: DragLease) {
    return { x: motion.origin.x + pressed.startClient.x + pressed.pointer.x - pressed.start.x,
      y: motion.origin.y + pressed.startClient.y + pressed.pointer.y - pressed.start.y };
  }

  function previewDrag(pressed: Grip, motion: DragLease, shown: Silhouette, origin: ScreenPoint) {
    const target = edgeTarget(shown, motion);
    if (target) edge.preview({ ...target, shown, dragId: motion.routeId, origin, pointer: desktopPointer(pressed, motion) });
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

  function edgeTarget(shown: Silhouette, motion: DragLease) {
    const view = currentView.value;
    const look = state.value?.avatar.look;
    if (!view || shown.view !== view || !look || state.value?.avatar.framing !== 'full'
        || !canReactToGrip() || revision?.value === undefined) return;
    return { view, look, stamp: { epoch: motion.epoch, sceneEpoch: motion.sceneEpoch, revision: revision.value } };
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
      if (frame.routeId && route?.route.routeId === frame.routeId) {
        stopLease();
        idle();
      }
      if (inDesktop() && frame.epoch === room?.epoch) {
        void getRoom();
      }
    }).finally(() => { pending = false; drain(); });
  }

  function present(shown: Silhouette) {
    if (!inOverlay()) return;
    silhouette = shown;
    if (activity?.shown && shown.frame.differentFromStill && shown.frame.clip && activity.clips.includes(shown.frame.clip)) {
      activity.shown();
      activity.shown = undefined;
    }
    idle();
    if (grip?.released) return;
    const context = room;
    if (!context || !matchesViewport(context)) return;
    if (!shown.frame.motion && !edge.active.value) void restoreHome(context, shown);
    if (!inDesktop() || !context.interactive) return;
    const moves = shown.frame.motion;
    if (moves && grip?.motion && !grip.released && grip.motion.routeId === moves.routeId) {
      previewDrag(grip, grip.motion, shown, moves.origin);
    }
    const baseOffset = windowPoint(shown.layout, shown.placementBase ?? shown.base);
    if (!moves && !edge.changedPosition(shown) && shown.mask === lastSentMask && context.epoch === lastSentEpoch
        && lastSentBase?.x === baseOffset.x && lastSentBase.y === baseOffset.y) return;
    const packet: FramePacket = {
      frame: { epoch: moves?.epoch ?? context.epoch, sceneEpoch: sceneEpoch(), frame: ++number,
        routeId: moves?.routeId, origin: moves?.origin, baseOffset },
      visible: shown.mask,
      edge: shown.frame.edge ? shown : undefined,
    };
    if (moves) packet.accepted = () => {
      const active = route;
      if (active?.route.routeId !== moves.routeId) return;
      if (Math.abs(moves.origin.x - active.space.origin.x) >= 1 && !active.moved) {
        active.moved = true;
        lifeEvent.value = { action: 'walk', phase: 'shown' };
        walkRemaining = walkPriorityMs;
        walkSince = now();
      }
      if (!moves.done) return;
      stopLease(true);
      const place = active.plan.summary.place;
      if (place) {
        const time = now();
        active.places.visited.set(placeSector(active.space, active.route.start, active.places.sectorWidth), time);
        active.places.visited.set(place, time);
      }
      remember(active.history, 'walk');
      completeInterest();
      lifeEvent.value = { action: 'walk', phase: 'completed' };
      const token = generation;
      starting = true;
      noticeAvailability();
      void getRoom().then((context) => {
        if (token !== generation) return;
        starting = false;
        if (place && context?.interactive && context.epoch === active.space.epoch && !grip
            && placeGeometry(context) === active.places.geometry && active.plan.activity) {
          void startActivity(active.plan.activity, active.history, active.places, place, token);
        }
        idle();
      });
    };
    queued = packet;
    drain();
  }

  async function startDrag(pressed: Grip) {
    if (pressed !== grip || !canGrip() || !state.value?.walk?.overlay_drag) return;
    cancelLocalContact();
    if (edge.active.value) await edge.cancel(false);
    const context = await getRoom();
    if (!context?.interactive || pressed !== grip || pressed.context !== pointerContext()
        || !canGrip() || !state.value?.walk?.overlay_drag) return;
    const routeId = crypto.randomUUID();
    const epoch = sceneEpoch();
    try {
      await ipc.beginOverlayMotion(context.epoch, routeId, epoch, 'drag');
      if (pressed !== grip || pressed.context !== pointerContext() || !canGrip() || !state.value?.walk?.overlay_drag) {
        await ipc.endOverlayMotion(context.epoch, routeId);
        return;
      }
      pressed.motion = { routeId, epoch: context.epoch, sceneEpoch: epoch, origin: context.origin, space: context };
      carrying.value = true;
      const view = currentView.value;
      const pose = pressed.frame.clip;
      if (view && state.value.avatar.framing === 'full' && canReactToGrip() && !state.value.walk?.quiet && !pressed.released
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
    if (!canGrip() || !hit || !event.isPrimary || event.button !== 0 || !state.value?.walk
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const touch = canReactToGrip() && !edge.active.value && state.value.walk.touch !== 'off';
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
      layout: hit.canvas.layout, source: hit.canvas, start: point, pointer: point,
      startClient: { x: event.clientX, y: event.clientY }, released: false, context: pointerContext(),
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
    if (pressed.motion && silhouette) {
      const origin = dragOrigin(pressed, pressed.motion, silhouette.frame);
      previewDrag(pressed, pressed.motion, silhouette, origin);
    }
  }

  async function placeGrip(pressed: Grip) {
    await pressed.dragging;
    const motion = pressed.motion;
    if (pressed !== grip || pressed.context !== pointerContext() || !motion) return;
    const shown = silhouette ?? pressed.source;
    const origin = dragOrigin(pressed, motion, shown.frame);
    const baseOffset = windowPoint(shown.layout, shown.placementBase ?? shown.base);
    const target = edgeTarget(shown, motion);
    const pointer = desktopPointer(pressed, motion);
    const selection = target && edge.confirm(target.view, target.look, shown, target.stamp, motion.routeId, origin, pointer);
    const settle = (origin: ScreenPoint) => new Promise<boolean>((settled) => {
      queued = { frame: { epoch: motion.epoch, sceneEpoch: motion.sceneEpoch, frame: ++number,
        routeId: motion.routeId, origin, baseOffset }, visible: shown.mask, settled };
      drain();
    });
    const accepted = await settle(origin);
    if (pressed !== grip) return;
    const character = state.value?.avatar.id;
    try {
      const memory = character && memories.get(character);
      if (accepted && memory) memory.places = undefined;
      if (accepted && target) {
        const candidate = await selection;
        if (pressed !== grip || pressed.context !== pointerContext()) return;
        const outcome = await edge.attach(target.view, target.look, shown, target.stamp, motion.routeId, candidate);
        if (outcome === 'placed') {
          pressed.motion = undefined;
          restoredPin = undefined;
          return;
        }
        if (outcome === 'lost' && pressed === grip) {
          await settle(motion.origin);
          await ipc.endOverlayMotion(motion.epoch, motion.routeId, false);
          pressed.motion = undefined;
          edgeNotice.value = 'Кромка окна стала недоступна.';
          clearTimeout(edgeNoticeTimer);
          edgeNoticeTimer = setTimeout(() => { edgeNotice.value = ''; }, 2600);
          return;
        }
      }
      const pinned = state.value?.walk?.walk_pinned === true;
      if (accepted && pinned) await settle(motion.origin);
      await ipc.endOverlayMotion(motion.epoch, motion.routeId, accepted && !pinned);
      pressed.motion = undefined;
      if (!accepted || pressed !== grip || pressed.context !== pointerContext() || !inDesktop() || !character) return;
      if (!pinned) {
        const home = { monitor: motion.space.monitor, x: origin.x + baseOffset.x, y: origin.y + baseOffset.y };
        await ipc.walkProfile(character, { walk_home: home });
        if (pressed === grip && inDesktop()) homed.add(`${character}/${home.monitor}`);
      }
      if (pressed !== grip || !inDesktop()) return;
      if (pressed.carry && canReactToGrip()) {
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
    if (!current || !walk || pressed.context !== pointerContext() || !canReactToGrip() || !contactPose) return;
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
      if (!ready || grip || pressed.context !== pointerContext() || !canReactToGrip() || silhouette?.view !== view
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
    menuOpen = true;
    pauseTransit();
    idle();
    try { await ipc.walkMenu(); }
    catch (error) { showError(error); }
    finally {
      menuOpen = false;
      idle();
    }
  }

  function action(command: WalkAction) {
    if (command === 'pause_actions') { pauseTransit(); idle(); return; }
    if (command === 'suspend') { suspend(); idle(); return; }
    if (command === 'stop') { stop(); idle(); }
  }

  onBeforeUnmount(() => {
    stop();
    window.removeEventListener('resize', viewportChanged);
    clearInterval(polling);
    clearIdleTimer();
    clearTimeout(restoreRetry);
    clearTimeout(edgeNoticeTimer);
  });
  window.addEventListener('resize', viewportChanged);
  return { action, sample, present, press, move, release, menu, localAnimation, attentionBlocked, attend, lifeEvent,
    edgeSeated: edge.seated, edgeSector: edge.sector, edgePreview: edge.previewPoint, edgeNotice,
    pointerBusy: () => pointerHeld.value, isCarrying: () => carrying.value };
}
