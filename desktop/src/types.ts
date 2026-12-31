import type { AnimationFrame } from './director';

export type CharacterId = 'nika' | 'rin' | 'mira' | 'yoruichi' | 'blair';
export type View = '2d' | '3d';
export type Mood = 'idle' | 'thinking' | 'talking' | 'happy' | 'warm' | 'wave' | 'point';
export type Mode = 'panel' | 'observe' | 'hidden';
export type Feedback = 'like' | 'cooler' | 'undo' | 'resume_tone';
export type ChatMode = 'chat' | 'work' | 'game' | 'rpg' | 'defeat';
export type Vision = 'unknown' | 'supported' | 'unsupported';

export type PositiveValue = 'precision' | 'courage' | 'care' | 'independence' | 'creativity' | 'banter';
export type PersonaValue = PositiveValue | 'recklessness' | 'contempt';
export interface PersonaPolicy {
  initiative: 'off' | 'rare' | 'event';
  touch: 'off' | 'reserved' | 'friendly' | 'playful';
  waiting: 'still' | 'calm' | 'expressive';
}
export interface Persona extends PersonaPolicy {
  schema: 1;
  id: CharacterId;
  label: string;
  persona: string;
  example: string;
  modes: Record<ChatMode, string>;
  values: Record<PersonaValue, number>;
  arc: { motive: string; echo: string; keys: PositiveValue[] }[];
}
export interface PersonaRecord { persona: Persona; revision: number; policy?: PersonaPolicy; cooler_left?: number }
export interface PersonaPreview { system: string; policy: PersonaPolicy }

export interface CharacterLook {
  id: string;
  label: string;
  animated: boolean;
}

export interface Character {
  id: CharacterId;
  name: string;
  role: string;
  tagline: string;
  accent: string;
  example: string;
  looks?: CharacterLook[];
}

export interface AvatarSettings {
  id: CharacterId;
  look?: string;
  hair: string;
  eyes: string;
  outfit: string;
  style: 'classic' | 'casual' | 'fantasy';
  accessory: boolean;
  motion: boolean;
  level: number;
  score?: number;
}

export interface Profile extends AvatarSettings {
  name: string;
  address: string;
  tone: 'calm' | 'balanced' | 'playful';
  detail: 'short' | 'balanced' | 'long';
  notes: string;
  view: View;
  score: number;
  stage: string;
  auto: boolean;
  romance: boolean;
  show_score: boolean;
  cooler_left?: number;
  policy?: PersonaPolicy;
}

export type ProfilePatch = Partial<Pick<Profile,
  'name' | 'address' | 'tone' | 'detail' | 'notes' | 'look' | 'motion' | 'auto' | 'romance' | 'show_score'>>;

export interface Settings {
  character: CharacterId;
  model: string;
  overlay_scale: number;
  shortcut: string;
  vision_overrides?: Record<string, Exclude<Vision, 'unknown'>>;
}

export interface OverlayState {
  avatar: AvatarSettings;
  name: string;
  view: View;
  mood: Mood;
  animation?: AnimationFrame;
  scale: number;
  interactive?: boolean;
  mode?: Mode;
}

export interface ModeEvent { mode: Mode; interactive: boolean; detail?: string }

export type OverlaySupport = 'unverified' | 'unavailable' | 'supported' | 'configured';

export interface OverlayDiagnostics {
  transparency: OverlaySupport;
  topmost: OverlaySupport;
  click_through: OverlaySupport;
  selective_input: OverlaySupport;
  readiness: boolean;
  detail?: string;
}

export interface Diagnostics {
  os: string;
  session: string;
  mode: Mode;
  click_through: boolean;
  overlay?: OverlayDiagnostics;
  capture_available: boolean;
  capture_window: boolean;
  capture_display: boolean;
  capture_requires_source: boolean;
  capture_may_save_file: boolean;
  capture_detail: string;
  shortcut: string | null;
  shortcut_detail: string;
  service_ready: boolean;
  service_error: string | null;
}

export interface Message { role: 'user' | 'assistant'; content: string }
export interface ChatRequest {
  request_id: string;
  character: CharacterId;
  model: string;
  messages: Message[];
  images: string[];
  thread_id: string;
  mode: ChatMode;
  related_answer_id?: string;
  send_as_is?: boolean;
  compare_shortcut?: boolean;
}

export interface ChatEvent {
  request_id: string;
  delta?: string;
  done?: boolean;
  cancelled?: boolean;
  error?: string;
  local?: boolean;
  notice?: string;
  policy?: PersonaPolicy;
  cooler_left?: number;
  can_reply_to_advice?: boolean;
}
