import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { onBeforeUnmount, onMounted, shallowRef } from 'vue';
import { clipDuration, geometryAt } from '../../web/atelier/packages.js';
import type { AtelierView } from '../../web/atelier/packages.js';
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

export function useOverlayEdge(changed: () => void) {
  const active = shallowRef(false);
  const seated = shallowRef(false);
  const glancing = shallowRef(false);
  let allowed = false;
  let playback: Playback | undefined;
  let pending: PendingAttachment | undefined;
  let off: (() => void) | undefined;
  let closed = false;
  let command = 0;
  let sector: LookDirection | undefined;
  let frameKey = '';

  onMounted(() => {
    if (!import.meta.env?.DEV) return;
    void invoke<boolean>('edge_fixture_available').then((canAttach) => { allowed = !closed && canAttach; }).catch(() => undefined);
    void listen<Lost>('companion://edge-lost', ({ payload }) => {
      if (playback?.id === payload.id && sameStamp(playback.stamp, payload.stamp)) clear();
      else if (pending && sameStamp(pending.stamp, payload.stamp)) pending.lost = payload.id;
    }, { target: 'overlay' }).then((stop) => { if (closed) stop(); else off = stop; }).catch(() => undefined);
  });

  function sameStamp(a: Stamp, b: Stamp) {
    return a.epoch === b.epoch && a.sceneEpoch === b.sceneEpoch && a.revision === b.revision;
  }

  function clear() {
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

  async function attach(view: AtelierView, look: string, shown: Silhouette, stamp: Stamp, dragId: string): Promise<boolean> {
    if (!allowed || active.value || pending || closed) return false;
    const clips = edgeClips(view, look);
    if (!clips) return false;
    const clip = shown.frame.clip;
    if (clip !== clips.carry.in && clip !== clips.carry.hold) return false;
    const fallback = edgeTransition(view, clips, 'carry_to_edge', false);
    const direct = clip === clips.carry.hold && shown.frame.offsetMs < 1 ? edgeTransition(view, clips, 'carry_to_edge') : undefined;
    const anchors = geometryAt(view, clip, shown.frame.offsetMs).anchors;
    const hold = geometryAt(view, clips.seat.hold, 0).anchors.seat;
    if (!anchors.seat || !anchors.grip || !hold || !fallback) return false;
    const token = ++command;
    const request: PendingAttachment = { stamp };
    pending = request;
    const accepted = await invoke<Attachment | null>('attach_overlay_edge', {
      stamp, dragId, seat: windowPoint(shown.layout, anchors.seat), grip: windowPoint(shown.layout, anchors.grip),
      hold: windowPoint(shown.layout, hold),
    }).catch(() => null);
    if (pending === request) pending = undefined;
    if (!accepted) return false;
    if (request.lost === accepted.id) return true;
    if (token !== command || closed) {
      await invoke<void>('detach_overlay_edge', { id: accepted.id, restore: true }).catch(() => undefined);
      return true;
    }
    const plan = direct && fitsNativeEdgeHandoff(view, direct, shown.layout,
      [accepted.grip.x, accepted.grip.y], [accepted.contact.x, accepted.contact.y]) ? direct : fallback;
    const start = sceneNow();
    const intro = clip === clips.carry.in ? clipDuration(clip) - shown.frame.offsetMs : 0;
    const finish = start + intro + plan.duration;
    const seatedLook = createSeatedLook(view, clips, finish);
    playback = { id: accepted.id, stamp, look: seatedLook, render: (time) => {
      if (time < start + intro) return edgeDrawing(view, clip, shown.frame.offsetMs + time - start, 'grip');
      if (time < finish) return plan.sample(time - start - intro);
      if (!seated.value) { seated.value = true; changed(); }
      return seatedLook.sample(time, sector, true, true);
    } };
    active.value = true;
    changed();
    return true;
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

  return { active, seated, glancing, attach, cancel, sample, presented, attend,
    changedPosition: (shown: Silhouette) => Boolean(shown.frame.edge && positionKey(shown) !== frameKey),
    interrupt: () => { playback?.look.cancel(); }, sector: (next?: LookDirection) => { sector = next; } };
}
