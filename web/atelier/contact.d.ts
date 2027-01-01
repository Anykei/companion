import type { Gesture, LookDirection, ContactVariant } from './director.js';
import type { AtelierClip, AtelierFraming, AtelierView } from './packages.js';

export type Zone = 'head' | 'cheek' | 'hand' | 'shoulder' | 'accessory';
export type ContactKind = 'tap' | 'stroke' | 'hold';
export type TouchPolicy = 'off' | 'reserved' | 'friendly' | 'playful';
export type Side = 'left' | 'right';
export interface Contact { kind: ContactKind; zone: string; side?: Side }
export interface GesturePoint { id: number; zone: string; x: number; y: number; t: number; side?: Side }
export interface ContactReaction { gesture: Gesture; direction?: LookDirection }
export type ContactPlan = { gesture: Gesture | 'touch'; variant?: LookDirection | ContactVariant;
  clip?: AtelierClip; duration?: number };
export function touchZone(zone: string | null): Zone | undefined;
export function contactKind(trace: readonly GesturePoint[], options?: { interactive?: boolean; cancelled?: boolean }): ContactKind | null;
export function contactReaction(kind: ContactKind, zone: string | null, policy: TouchPolicy,
  mood: string, look: string, side?: Side, framing?: AtelierFraming): ContactReaction | null;
export function planContact(contact: Contact, context: { policy: TouchPolicy; mood: string; look: string;
  framing?: AtelierFraming; view?: AtelierView; resting?: boolean; specialAllowed?: boolean }): ContactPlan | null;
