import type { AtelierPhase } from './packages.js';

export type Gesture = 'wave' | 'shy' | 'joy' | 'point' | 'think';
export type LookDirection = 'left' | 'right' | 'up' | 'down';
export type ContactVariant = 'stroke' | 'ear' | 'tail';
export type Clip = 'off' | 'still' | 'idle' | 'talk' | 'touch' | Gesture;
export type Cue = 'none' | 'dots' | 'sweat';
export type DirectionPhase = AtelierPhase | 'sequence';
export interface PublicTurn { first: number | null; last: number | null; pointed: boolean }
export interface AnimationFrame {
  epoch: number;
  requestId: string | null;
  serial: number;
  clip: Clip;
  cue: Cue;
  action?: string | null;
  phase?: DirectionPhase | null;
  stampMs?: number;
  variant?: string;
}
export interface Direction extends AnimationFrame {
  action: string | null;
  phase: DirectionPhase | null;
  stampMs: number;
  changed: boolean;
  nextAt?: number;
  pointed: boolean;
}
export interface SpeechTicket { epoch: number; profileId: string; utteranceId: string }
export interface SpeechPlayback extends SpeechTicket {
  state: 'started' | 'paused' | 'resumed' | 'ended' | 'failed' | 'cancelled';
  time: number;
}
export function sceneNow(): number;
export function createDirector(): {
  reset(): number;
  display(options?: { hide?: boolean; reduce?: boolean; wait?: 'still' | 'calm' | 'expressive'; quiet?: boolean; effects?: boolean }): void;
  begin(epoch: number, id: string, time: number, restored?: PublicTurn, kind?: 'compare' | 'reflect'): boolean;
  data(epoch: number, id: string, time: number, text: string): boolean;
  end(epoch: number, id: string, time?: number, outcome?: 'done' | 'cancelled' | 'error'): boolean;
  queueSpeech(ticket: SpeechTicket): boolean;
  speechPlayback(event: SpeechPlayback): boolean;
  stopSpeech(): boolean;
  touch(epoch: number, time: number, clip: Gesture | 'touch', duration: number,
    variant?: LookDirection | ContactVariant, initiative?: boolean): boolean;
  cancelTouch(): void;
  sample(time: number): Direction;
};
