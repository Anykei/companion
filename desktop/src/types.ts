import type { AnimationFrame } from './director';

export type CharacterId = 'nika' | 'rin' | 'mira' | 'yoruichi' | 'blair';
export type View = '2d' | '3d';
export type Framing = 'head' | 'torso' | 'full';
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

export type Scenario = 'compare' | 'try' | 'rescue' | 'choose' | 'improvise' | 'joke';
export type MatchOutcome = 'win' | 'loss';
export type CompanionMoodName = 'steady' | 'joy' | 'warm' | 'focus' | 'low';
export type EpisodeEmotion = 'relief' | 'joy' | 'interest' | 'respect';
export type MemoryAction = 'enable' | 'pause' | 'forget' | 'clear' | 'correct';

export interface CompanionPreferences {
  taste: string;
  likes: Scenario[];
  avoid: Scenario | '';
  half_life: number;
  win: [number, number];
  loss: [number, number];
}

export interface CompanionMood {
  state: CompanionMoodName;
  v: number;
  e: number;
  intensity: number;
}

export interface Episode {
  id: string;
  occurred_at: string;
  topic: Scenario;
  tag: PositiveValue;
  emotion: EpisodeEmotion;
  favorite: boolean;
}

export interface CompanionState {
  preferences: CompanionPreferences;
  revision: number;
  memory_enabled: boolean;
  episodes: Episode[];
  mood: CompanionMood;
  policy: PersonaPolicy;
}

export interface CompanionPreviewOptions {
  mode: ChatMode;
  scenario?: Scenario;
  score: number;
  outcome?: MatchOutcome;
  minutes: number;
  preferences?: CompanionPreferences;
  persona?: string;
  history: boolean;
  action: boolean;
  like: boolean;
}

export interface CompanionPreview extends PersonaPreview {
  mood: CompanionMood;
  score: number;
}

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
  selectable?: boolean;
  looks?: CharacterLook[];
}

export interface AvatarSettings {
  id: CharacterId;
  look?: string;
  framing?: Framing;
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
  'name' | 'address' | 'tone' | 'detail' | 'notes' | 'look' | 'framing' | 'motion' | 'auto' | 'romance' | 'show_score'>>;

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
  scenario?: Scenario;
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
  mood?: CompanionMood;
  cooler_left?: number;
  can_reply_to_advice?: boolean;
}
