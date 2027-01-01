export type AtelierFraming = 'head' | 'torso' | 'full';
export type AtelierPhase = 'once' | 'in' | 'hold' | 'micro' | 'ready' | 'out';
export type Point = [number, number];
export interface AtelierZone { id: string; polygon: Point[] }
export interface AtelierGeometry { anchors: Record<string, Point>; zones: AtelierZone[] }
export type AtelierSource = { type: 'frames'; frames: [string, number][] }
  | { type: 'atlas'; file: string; frames: [number, number, number, number, number, number, number][] }
  | { type: 'webp'; file: string; durationMs: number };
export interface AtelierClip {
  action: string;
  variant: string;
  phase: AtelierPhase;
  from: string;
  to: string;
  safeMs?: number[];
  direction?: 'front' | 'left' | 'right' | 'up' | 'down';
  mirrorAllowed?: boolean;
  motionSampling?: 'frame';
  motion?: [number, number, 'left' | 'right' | 'both' | 'none'][];
  geometry?: ({ atMs: number } & Partial<AtelierGeometry>)[];
  source: AtelierSource;
}
export interface AtelierView extends AtelierGeometry {
  size: Point;
  still: string;
  clips: AtelierClip[];
}
export interface AtelierEffect {
  id: string;
  source: AtelierSource;
  size: Point;
  anchor: string;
  pivot: Point;
}
export interface AtelierPack {
  schemaVersion: 1;
  characterId: string;
  lookId: string;
  views: Partial<Record<AtelierFraming, AtelierView>>;
  effects: AtelierEffect[];
  placeholder: boolean;
  url(path: string): string;
}
export interface AtelierSeries {
  variant: string;
  in: AtelierClip;
  hold: AtelierClip;
  ready: AtelierClip;
  out: AtelierClip;
}
export type AtelierClipRequirements = Partial<Pick<AtelierClip, 'from' | 'to' | 'direction'>>;
export interface AtelierFrame { path: string; rect?: number[]; offset?: number[] }
export function localPath(value: unknown): boolean;
export function packDiagnostics(): { packageId: string; reason: string }[];
export function loadPack(lookId: string, characterId?: string): Promise<AtelierPack | null>;
export function findExactClip(view: AtelierView | undefined, action: string, variant: string, phase: AtelierPhase,
  requirements?: AtelierClipRequirements): AtelierClip | null;
export function selectClip(view: AtelierView | undefined, action: string, phase: AtelierPhase, variant?: string): AtelierClip | null;
export function neutralLook(view: AtelierView | undefined, direction: string): AtelierClip | null;
export function motionSeries(view: AtelierView | undefined, action: string, variant: string,
  requirements?: AtelierClipRequirements): Omit<AtelierSeries, 'ready'> | null;
export function completeSeries(view: AtelierView | undefined, action: string, preferredVariant?: string): AtelierSeries | null;
export function clipDuration(clip: AtelierClip): number;
export function frameAt(clip: AtelierClip, elapsedMs: number): AtelierFrame;
export function poseTime(clip: AtelierClip, elapsedMs: number): number;
export function geometryAt(view: AtelierView, clip: AtelierClip | null | undefined, elapsedMs: number): AtelierGeometry;
export function zoneAt(zones: AtelierZone[], x: number, y: number): string | null;
