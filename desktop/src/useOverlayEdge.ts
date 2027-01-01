import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { onBeforeUnmount, onMounted, shallowRef } from 'vue';
import { clipDuration, geometryAt } from '../../web/atelier/packages.js';
import type { AtelierClip, AtelierView } from '../../web/atelier/packages.js';
import { createSeatedLook, edgeClips, edgeDrawing, edgeTransition, fitsNativeEdgeHandoff } from './edge-attachment';
import type { EdgeDrawing } from './edge-attachment';
import { sceneNow } from './director';
import type { LookDirection } from './director';
import { windowPoint } from './silhouette';
import type { FrameDrawing, Silhouette } from './silhouette';
import type { ScreenPoint } from './types';

type Stamp = { epoch: number; sceneEpoch: number; revision: number };
type Attachment = { id: string; grip: ScreenPoint; contact: ScreenPoint };
type Lost = { id: string; stamp: Stamp };
type PendingAttachment = { stamp: Stamp; lost?: string };
type Playback = { id: string; stamp: Stamp; render(time: number): EdgeDrawing | undefined; look: ReturnType<typeof createSeatedLook> };
export type EdgeConfirmation = { status: 'candidate'; id: string; point: ScreenPoint } | { status: 'none' | 'lost' };
type EdgePlan = NonNullable<ReturnType<typeof edgeClips>>;
type Envelope = { left: number; right: number; above: number; below: number };
type PreviewRequest = {
  view: AtelierView; look: string; shown: Silhouette; stamp: Stamp;
  dragId: string; origin: ScreenPoint; pointer: ScreenPoint;
};

function extendEnvelope(envelope: Envelope, view: AtelierView, clip: AtelierClip, scale: number,
  handoff?: { time: number; offset: [number, number] }) {
  let time = 0;
  if (clip.source.type === 'webp') return false;
  for (const frame of clip.source.frames) {
    const grip = handoff && time < handoff.time;
    const point = geometryAt(view, clip, time).anchors[grip ? 'grip' : 'seat'];
    if (!point) return false;
    const [dx, dy] = grip ? handoff.offset : [0, 0];
    const [left, top, width, height] = frame.length === 7 ? [frame[4], frame[5], frame[2], frame[3]] : [0, 0, ...view.size];
    envelope.left = Math.max(envelope.left, (point[0] - left - dx) * scale + 2);
    envelope.right = Math.max(envelope.right, (left + width - point[0] + dx) * scale + 2);
    envelope.above = Math.max(envelope.above, (point[1] - top - dy) * scale + 2);
    envelope.below = Math.max(envelope.below, (top + height - point[1] + dy) * scale + 2);
    time += Number(frame.at(-1));
  }
  return true;
}

function attachmentGeometry(view: AtelierView, clips: EdgePlan, shown: Silhouette) {
  const { clip, offsetMs } = shown.frame;
  const anchors = geometryAt(view, clip, offsetMs).anchors;
  const hold = geometryAt(view, clips.seat.hold, 0).anchors.seat;
  if (!hold) return;
  const point = (anchor: [number, number]) => windowPoint(shown.layout, anchor);
  const seatFrames = [clips.seat.in, clips.seat.hold, clips.seat.out];
  for (const direction of ['left', 'right', 'up', 'down'] as const) {
    const micro = clips.micro(direction);
    if (micro) seatFrames.push(micro);
  }
  const envelope = { left: 12, right: 12, above: 12, below: 12 };
  if (!seatFrames.every((clip) => extendEnvelope(envelope, view, clip, shown.layout.scale))) return;
  const transfer = clips.directPair?.down;
  if (transfer?.handoff) {
    const { anchors } = geometryAt(view, transfer.clip, transfer.handoff);
    const { grip, seat } = anchors;
    if (!grip || !seat || !extendEnvelope(envelope, view, transfer.clip, shown.layout.scale,
      { time: transfer.handoff, offset: [grip[0] - seat[0], grip[1] - seat[1]] })) return;
  }
  if (Object.values(envelope).some((extent) => !Number.isFinite(extent) || extent > 1200)) return;
  return { seat: point(anchors.seat ?? hold), grip: point(anchors.grip ?? shown.base), hold: point(hold), envelope };
}

export function useOverlayEdge(changed: () => void) {
  const active = shallowRef(false);
  const seated = shallowRef(false);
  const glancing = shallowRef(false);
  const previewPoint = shallowRef<ScreenPoint>();
  let allowed = false;
  let playback: Playback | undefined;
  let pending: PendingAttachment | undefined;
  let off: (() => void) | undefined;
  let closed = false;
  let command = 0;
  let sector: LookDirection | undefined;
  let frameKey = '';
  let previewSerial = 0;
  let lastPreview = -Infinity;
  let previewBusy = false;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let queuedPreview: PreviewRequest | undefined;
  let previewDragId: string | undefined;

  onMounted(() => {
    void capability();
    void listen<Lost>('companion://edge-lost', ({ payload }) => {
      if (playback?.id === payload.id && sameStamp(playback.stamp, payload.stamp)) clear();
      else if (pending && sameStamp(pending.stamp, payload.stamp)) pending.lost = payload.id;
    }, { target: 'overlay' }).then((stop) => { if (closed) stop(); else off = stop; }).catch(() => undefined);
  });

  async function capability() {
    try {
      const capable = await invoke<boolean>('edge_fixture_available');
      allowed = !closed && capable;
    }
    catch { allowed = false; }
    return allowed;
  }

  function clearPreview(dismiss = true) {
    const dragId = previewDragId;
    previewSerial++;
    previewDragId = undefined;
    queuedPreview = undefined;
    clearTimeout(previewTimer);
    previewTimer = undefined;
    previewPoint.value = undefined;
    lastPreview = -Infinity;
    if (dismiss && dragId) void invoke('dismiss_overlay_edge_preview', { dragId }).catch(() => undefined);
  }

  function sameStamp(a: Stamp, b: Stamp) {
    return a.epoch === b.epoch && a.sceneEpoch === b.sceneEpoch && a.revision === b.revision;
  }

  function clear() {
    clearPreview();
    command++;
    const previous = playback;
    playback = undefined;
    pending = undefined;
    active.value = false;
    seated.value = false;
    glancing.value = false;
    frameKey = '';
    sector = undefined;
    if (previous) changed();
    return previous;
  }

  function cancel(restore = true) {
    const previous = clear();
    return previous ? invoke<void>('detach_overlay_edge', { id: previous.id, restore }).catch(() => undefined) : Promise.resolve();
  }

  onBeforeUnmount(() => { closed = true; off?.(); void cancel(); });

  async function resolve(view: AtelierView, look: string, shown: Silhouette, stamp: Stamp,
    dragId: string, origin: ScreenPoint | undefined, confirm: boolean, pointer?: ScreenPoint): Promise<EdgeConfirmation> {
    const hadPreview = Boolean(previewPoint.value);
    const unavailable = { status: hadPreview ? 'lost' : 'none' } as const;
    if (active.value || pending || closed || (!allowed && !(confirm && await capability()))) return unavailable;
    const clips = edgeClips(view, look);
    const geometry = clips && attachmentGeometry(view, clips, shown);
    if (!geometry) return unavailable;
    const { seat, hold, envelope } = geometry;
    return invoke<EdgeConfirmation>('preview_overlay_edge', { stamp, dragId, seat, hold, envelope, origin, confirm, pointer })
      .catch(() => unavailable);
  }

  function flushPreview() {
    if (!queuedPreview || previewBusy || previewTimer !== undefined || closed) return;
    const delay = 60 - (sceneNow() - lastPreview);
    if (delay > 0) {
      previewTimer = setTimeout(() => {
        previewTimer = undefined;
        flushPreview();
      }, Math.ceil(delay));
      return;
    }
    const request = queuedPreview;
    queuedPreview = undefined;
    const serial = previewSerial;
    previewBusy = true;
    lastPreview = sceneNow();
    const { view, look, shown, stamp, dragId, origin, pointer } = request;
    void resolve(view, look, shown, stamp, dragId, origin, false, pointer).then(selected => {
      if (previewSerial === serial) previewPoint.value = selected.status === 'candidate' ? selected.point : undefined;
    }).finally(() => {
      previewBusy = false;
      flushPreview();
    });
  }

  function preview(request: PreviewRequest) {
    if (previewDragId && previewDragId !== request.dragId) clearPreview();
    previewDragId = request.dragId;
    queuedPreview = request;
    flushPreview();
  }

  function confirm(view: AtelierView, look: string, shown: Silhouette, stamp: Stamp, dragId: string, origin: ScreenPoint,
    pointer?: ScreenPoint) {
    const selection = resolve(view, look, shown, stamp, dragId, origin, true, pointer);
    clearPreview(false);
    return selection;
  }

  async function attach(view: AtelierView, look: string, shown: Silhouette, stamp: Stamp, dragId: string,
    selection?: EdgeConfirmation): Promise<'placed' | 'lost' | 'none'> {
    if (selection?.status !== 'candidate') return selection?.status ?? 'none';
    if (!allowed || active.value || pending || closed) return 'lost';
    const clips = edgeClips(view, look);
    const geometry = clips && attachmentGeometry(view, clips, shown);
    if (!clips || !geometry) return 'lost';
    const clip = shown.frame.clip;
    const direct = clip === clips.carry.hold && shown.frame.offsetMs < 1 ? edgeTransition(view, clips, 'carry_to_edge') : undefined;
    const staticSeat = edgeDrawing(view, clips.seat.hold, 0, 'seat');
    if (!staticSeat) return 'lost';
    const token = ++command;
    const request: PendingAttachment = { stamp };
    pending = request;
    const { grip, hold, envelope } = geometry;
    const accepted = await invoke<Attachment | null>('attach_overlay_edge', {
      stamp, dragId, grip, hold, envelope, candidateId: selection.id,
    }).catch(() => null);
    if (pending === request) pending = undefined;
    if (!accepted) return 'lost';
    if (request.lost === accepted.id) return 'placed';
    if (token !== command || closed) {
      await invoke<void>('detach_overlay_edge', { id: accepted.id, restore: true }).catch(() => undefined);
      return 'placed';
    }
    const plan = direct && fitsNativeEdgeHandoff(view, direct, shown.layout,
      [accepted.grip.x, accepted.grip.y], [accepted.contact.x, accepted.contact.y]) ? direct : undefined;
    const start = sceneNow();
    const finish = start + (plan?.duration ?? clipDuration(clips.seat.in));
    const seatedLook = createSeatedLook(view, clips, finish);
    playback = { id: accepted.id, stamp, look: seatedLook, render: (time) => {
      if (time < finish) return plan?.sample(time - start)
        ?? edgeDrawing(view, clips.seat.in, time - start, 'seat') ?? staticSeat;
      if (!seated.value) { seated.value = true; changed(); }
      return seatedLook.sample(time, sector, true, true);
    } };
    active.value = true;
    changed();
    return 'placed';
  }

  function sample(time: number): FrameDrawing | undefined {
    const shown = playback?.render(time);
    const looking = shown?.clip.action === 'look';
    if (glancing.value !== looking) { glancing.value = looking; changed(); }
    return shown && playback ? { ...shown, edge: { id: playback.id, support: shown.support, anchor: shown.anchor } } : undefined;
  }

  function positionKey(shown: Silhouette) {
    const edge = shown.frame.edge;
    if (!edge || edge.id !== playback?.id) return '';
    const { x, y } = windowPoint(shown.layout, edge.anchor);
    return `${edge.id}/${edge.support}/${x}/${y}`;
  }

  async function presented(shown: Silhouette, frame: number) {
    const edge = shown.frame.edge;
    if (!edge || edge.id !== playback?.id) return;
    const offset = windowPoint(shown.layout, edge.anchor);
    const key = positionKey(shown);
    if (frameKey === key) return;
    frameKey = key;
    try { await invoke('present_overlay_edge', { id: edge.id, support: edge.support, offset, frame }); }
    catch { if (edge.id === playback?.id) await cancel(); }
  }

  function attend(direction: LookDirection) {
    return Boolean(seated.value && playback?.look.request(direction, sceneNow()));
  }

  return { active, seated, glancing, previewPoint, preview, confirm, clearPreview, attach, cancel, sample, presented, attend,
    changedPosition: (shown: Silhouette) => Boolean(shown.frame.edge && positionKey(shown) !== frameKey),
    interrupt: () => { playback?.look.cancel(); }, sector: (next?: LookDirection) => { sector = next; } };
}
