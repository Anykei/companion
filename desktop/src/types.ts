import type { AnimationFrame } from './director';

export type CharacterId = 'nika' | 'rin' | 'mira' | 'yoruichi' | 'blair';
export type View = '2d' | '3d';
export type Framing = 'head' | 'torso' | 'full';
export type Mood = 'idle' | 'thinking' | 'talking' | 'happy' | 'warm' | 'wave' | 'point';
export type Mode = 'panel' | 'desktop' | 'observe' | 'hidden';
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
export type GameProfile = 'synthetic' | 'war_thunder';
export type GameId = GameProfile | 'baldurs_gate_3' | 'divinity_original_sin' | 'dota_2' | 'league_of_legends';
export type GameAutoScene = 'menu' | 'start' | 'live' | 'result' | 'replay' | 'unknown';
export interface GameSceneAdvisor {
  describe(input: { game: GameId; scene: GameAutoScene; confirmedCrops: readonly Blob[] },
    signal: AbortSignal): Promise<{ description: string; visibleEvidence: string[]; uncertain: boolean }>;
}
export interface GameCatalogEntry {
  id: GameId; name: string; installed: boolean; allowed: boolean; scene_ready: boolean;
  recording_ready: boolean; available: boolean; reason?: string | null;
}
export interface GameZone { x: number; y: number; width: number; height: number }
export interface GameDiagnostic {
  classification: 'clear' | 'win' | 'loss' | 'unknown';
  contrast?: number | null;
  contrast_suitable?: boolean;
  elapsed_ms?: number;
  dropped?: number;
  candidate?: MatchOutcome | null;
}
export interface GamePreview { source_name: string; width: number; height: number; preview_data_url: string }
export interface GameAutoPreview { width: number; height: number; data_url: string; bounds?: GameZone | null }
export interface GameCandidate { id: string; match_id: string; outcome: MatchOutcome; remaining_ms: number }
export interface AutoGameCandidate {
  id: string; game_id: GameId; kind: 'start' | 'result'; epoch: string;
  match_id?: string | null; outcome?: MatchOutcome | null; remaining_ms: number;
}
export interface GameSessionStatus {
  supported: boolean;
  phase: 'idle' | 'configuring' | 'watching' | 'paused';
  reason?: string | null;
  source_name?: string | null;
  profile: GameProfile;
  count_results: boolean;
  user_paused?: boolean;
  desktop_blocked?: boolean;
  revision: number;
  diagnostic?: GameDiagnostic | null;
  candidate?: GameCandidate | null;
  auto_enabled?: boolean;
  game_id?: GameId | null;
  auto_scene?: GameAutoScene | null;
  auto_bounds?: GameZone | null;
  auto_candidate?: AutoGameCandidate | null;
}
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
  affinity_mode?: 'off' | 'shadow' | 'active';
  match?: CurrentMatch | null;
  match_resolution_required?: boolean;
  match_event?: MatchEvent;
  transition_status?: 'recorded' | 'duplicate' | 'stale' | 'unresolved';
  transition_match_id?: string | null;
}

export interface CurrentMatch { id: string; outcome: MatchOutcome | null; event_id: string | null; game_id?: GameId }
export interface MatchEvent {
  status: 'recorded' | 'duplicate' | 'conflict' | 'stale' | 'unresolved';
  match_id: string | null;
  outcome: MatchOutcome | null;
  event_id: string | null;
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
  desktop_initiative?: boolean | null;
  walk_auto?: boolean;
  walk_pinned?: boolean;
  walk_home?: WalkHome | null;
  pinned_anchor?: WalkHome | null;
  idle_activities?: boolean;
  idle_sleep?: boolean;
  walk_obstacles?: WalkObstacle[];
  walk_weights?: WalkWeights;
  overlay_touch?: boolean;
  overlay_drag?: boolean;
  overlay_attention?: boolean;
  cooler_left?: number;
  policy?: PersonaPolicy;
}

export type ProfilePatch = Partial<Pick<Profile,
  'name' | 'address' | 'tone' | 'detail' | 'notes' | 'look' | 'framing' | 'motion' | 'auto' | 'romance' | 'show_score'
  | 'desktop_initiative' | 'walk_auto' | 'walk_pinned' | 'walk_home' | 'pinned_anchor' | 'idle_activities' | 'idle_sleep'
  | 'walk_obstacles' | 'walk_weights' | 'overlay_touch' | 'overlay_drag' | 'overlay_attention'>>;

export interface ScreenPoint { x: number; y: number }
export interface ScreenRect extends ScreenPoint { width: number; height: number }
export interface WalkHome extends ScreenPoint { monitor: string }
export interface WalkObstacle extends ScreenRect { monitor: string }
export interface WalkWeights { idle: number; activity: number; walk: number }
export type WalkAction = 'stop' | 'suspend' | 'pause_actions' | 'pin';
export type WalkProfilePatch = Pick<ProfilePatch, 'walk_home' | 'pinned_anchor' | 'walk_pinned' | 'walk_auto'>;
export interface WalkPreferences {
  initiative?: PersonaPolicy['initiative'];
  tone?: Profile['tone'];
  attention?: boolean;
  busy: boolean;
  speech_busy?: boolean;
  reduced: boolean;
  quiet: boolean;
  touch: PersonaPolicy['touch'];
  mood: CompanionMoodName;
  walk_auto: boolean;
  walk_pinned: boolean;
  walk_home: WalkHome | null;
  pinned_anchor: WalkHome | null;
  idle_activities: boolean;
  idle_sleep: boolean;
  walk_obstacles: WalkObstacle[];
  walk_weights: WalkWeights;
  overlay_drag: boolean;
}

export interface OverlaySpace {
  monitor: string;
  monitors?: string[];
  scale: number;
  work: ScreenRect;
  work_origin?: ScreenPoint;
  origin: ScreenPoint;
  size: { width: number; height: number };
  cursor?: ScreenPoint | null;
  epoch: number;
  interactive: boolean;
  walk_admitted_looks: string[];
  walk_sources?: Record<string, 'manifest' | 'legacy_x11'>;
}

export type SilhouetteRect = [number, number, number, number];
export interface OverlayFrame {
  epoch: number;
  sceneEpoch: number;
  frame: number;
  routeId?: string;
  origin?: ScreenPoint;
  baseOffset?: ScreenPoint;
  mask?: SilhouetteRect[];
}

export type ModelBackend = 'lm_studio' | 'radxa_ssh';
export interface ModelRoute {
  backend_id: ModelBackend;
  endpoint: string;
  connection_revision: string;
}

export interface Settings {
  character: CharacterId;
  model: string;
  model_backend?: ModelBackend;
  route?: ModelRoute;
  overlay_scale: number;
  shortcut: string;
  speech_mode?: 'gesture' | 'speech';
  speech_game?: boolean;
  game_allowed?: GameId[];
  game_auto_start?: boolean;
  game_count_results?: boolean;
  speech_quiet?: boolean;
  speech_thoughts?: boolean;
  speech_corner?: SpeechCorner;
  vision_overrides?: Record<string, Exclude<Vision, 'unknown'>>;
}

export type SpeechCorner = 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right';
export type DesktopAction = 'victory' | 'defeat' | 'next_match' | 'quiet' | 'stop_utterance' | 'stop_answer' | 'open_reply' | 'game_auto_stopped';
export type DesktopSurface = 'actions' | 'home' | 'compose' | 'read' | 'settings' | 'history' | 'closed' | 'confirm' | 'crop';
export type SurfaceAction = DesktopSurface | 'stop' | 'retry' | 'hide_actions' | 'dismiss_actions';
export type UtteranceSource = { kind: 'match' | 'preview'; eventId: string } | { kind: 'reply' | 'thought'; requestId: string };
export interface Utterance {
  utteranceId: string;
  profileId: CharacterId;
  sceneEpoch: number;
  source: UtteranceSource;
  kind: 'speech' | 'thought';
  caption: string;
  ttlMs: number;
  voice: false;
  corner?: SpeechCorner;
}
export interface UtteranceDisposition {
  utteranceId: string;
  profileId: CharacterId;
  sceneEpoch: number;
  requestId?: string;
  disposition: 'painted' | 'rejected';
}
export interface UtteranceAnchor {
  profileId: CharacterId;
  sceneEpoch: number;
  speech: ScreenPoint;
  face?: ScreenPoint;
  faceBounds?: ScreenRect;
  revision?: number;
  carrying?: boolean;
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
  revision?: number;
  walk?: WalkPreferences;
  reply_ready?: boolean;
  question_busy?: boolean;
  question_retry?: boolean;
  actions_suppressed?: boolean;
}

export interface ModeEvent { mode: Mode; interactive: boolean; detail?: string; revision?: number }

export type OverlaySupport = 'unverified' | 'unavailable' | 'supported' | 'configured';

export interface OverlayDiagnostics {
  transparency: OverlaySupport;
  topmost: OverlaySupport;
  click_through: OverlaySupport;
  selective_input: OverlaySupport;
  readiness: boolean;
  can_pin?: boolean;
  scale_limit?: number;
  detail?: string;
}

export interface Diagnostics {
  version?: string;
  build_sha?: string | null;
  build_channel?: 'debug' | 'release';
  asset_revision?: string | null;
  edge_attached?: boolean;
  life_events?: { action: string; phase: 'chosen' | 'shown' | 'completed' | 'cancelled'; elapsed_ms: number }[];
  question_shortcut?: string;
  question_shortcut_detail?: string;
  os: string;
  session: string;
  mode: Mode;
  click_through: boolean;
  overlay?: OverlayDiagnostics;
  cursor_attention?: { supported: boolean; active: boolean; polls: number; looks: number };
  utterance_available?: boolean;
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
  route?: ModelRoute;
  images_confirmed?: boolean;
  compact_reply?: boolean;
  thread_id: string;
  mode: ChatMode;
  scenario?: Scenario;
  related_answer_id?: string;
  send_as_is?: boolean;
  compare_shortcut?: boolean;
  discuss_choice?: boolean;
  match_id?: string;
  return_to_overlay?: boolean;
}

export interface ChatEvent {
  request_id: string;
  delta?: string;
  done?: boolean;
  cancelled?: boolean;
  error?: string;
  incomplete?: boolean;
  local?: boolean;
  notice?: string;
  policy?: PersonaPolicy;
  mood?: CompanionMood;
  cooler_left?: number;
  can_reply_to_advice?: boolean;
  advice_task_id?: string;
  match?: CurrentMatch | null;
  match_resolution_required?: boolean;
  match_event?: MatchEvent;
  accepted?: boolean;
}
