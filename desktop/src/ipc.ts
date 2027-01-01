import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { Attachment } from './domain';
import type { Rectangle } from './image';
import type {
  Character, CharacterId, ChatEvent, ChatMode, ChatRequest, CompanionPreferences, CompanionPreview,
  CompanionPreviewOptions, CompanionState, CurrentMatch, DesktopAction, DesktopSurface, Diagnostics, Feedback, GameAutoPreview, GameCatalogEntry, SurfaceAction,
  GameDiagnostic, GameId, GamePreview, GameProfile, GameSessionStatus, GameZone, MatchOutcome, MemoryAction, Mode, ModelRoute,
  ModeEvent, OverlayFrame, OverlaySpace, OverlayState, PersonaPreview, PersonaRecord, Profile, ProfilePatch, ScreenPoint, Settings, Vision,
  Utterance, UtteranceAnchor, UtteranceDisposition, WalkAction, WalkProfilePatch,
} from './types';

export type CaptureKind = 'window' | 'display';
export interface CaptureSourceChoice { id: string; label: string }
export interface NativeCapture {
  capture_id: string;
  source: CaptureKind;
  width: number;
  height: number;
  adapter: string;
  source_scale: number | null;
}

export const ipc = {
  characters: () => invoke<Character[]>('get_characters'),
  profiles: () => invoke<Profile[]>('get_profiles'),
  updateProfile: (character: CharacterId, changes: ProfilePatch) =>
    invoke<Profile>('update_profile', { character, changes }),
  getPersona: (character: CharacterId) => invoke<PersonaRecord>('get_persona', { character }),
  savePersona: (character: CharacterId, revision: number, raw: string) =>
    invoke<PersonaRecord>('save_persona', { character, revision, raw }),
  resetPersona: (character: CharacterId, revision: number) =>
    invoke<PersonaRecord>('reset_persona', { character, revision }),
  previewPersona: (character: CharacterId, mode: ChatMode, raw: string, threadId?: string) =>
    invoke<PersonaPreview>('preview_persona', { character, mode, raw, threadId }),
  companionState: (character: CharacterId) => invoke<CompanionState>('get_companion_state', { character }),
  savePreferences: (character: CharacterId, revision: number, preferences: CompanionPreferences) =>
    invoke<CompanionState>('set_companion_preferences', { character, revision, preferences }),
  changeMemory: (character: CharacterId, revision: number, action: MemoryAction, episodeId?: string) =>
    invoke<CompanionState>('update_companion_memory', { character, revision, action, episodeId }),
  reportScene: (character: CharacterId, threadId: string, operationId: string, outcome: MatchOutcome, matchId?: string) =>
    invoke<CompanionState>('report_companion_scene', { character, threadId, operationId, outcome, matchId }),
  companionMatch: (character: CharacterId, threadId: string, action: 'current' | 'next', operationId?: string,
    expectedMatchId?: string, checkPrevious = false) =>
    invoke<CompanionState>('companion_match', { character, threadId, action, operationId, expectedMatchId, checkPrevious }),
  reportGameSession: (threadId: string, revision: number, candidateId: string, matchId: string) =>
    invoke<{ state: CompanionState; remaining_ms: number | null } | null>('report_game_session',
      { threadId, revision, candidateId, matchId }),
  gameSessionStatus: () => invoke<GameSessionStatus>('game_session_status'),
  gameAutoCatalog: () => invoke<GameCatalogEntry[]>('game_auto_catalog'),
  gameAutoAuthorize: (gameId: GameId, executablePath: string) =>
    invoke<GameCatalogEntry[]>('game_auto_authorize', { gameId, executablePath }),
  gameAutoStart: (allowedGames: GameId[]) => invoke<GameSessionStatus>('game_auto_start', { allowedGames }),
  gameAutoStop: () => invoke<GameSessionStatus>('game_auto_stop'),
  gameAutoPreview: () => invoke<GameAutoPreview>('game_auto_preview'),
  gameMatchContext: () => invoke<{ epoch: string; match?: CurrentMatch | null; match_resolution_required?: boolean }>('game_match_context'),
  gameAutoConfigure: (countResults: boolean, gameId: GameId, epoch?: string, matchId?: string | null, candidateId?: string) =>
    invoke<GameSessionStatus>('game_auto_configure', { countResults, gameId, epoch, matchId, candidateId }),
  reportAutoGame: (threadId: string, revision: number, candidateId: string) =>
    invoke<{ state: CompanionState; remaining_ms: number | null } | null>('report_auto_game', { threadId, revision, candidateId }),
  gameSessionSources: () => invoke<CaptureSourceChoice[]>('game_session_sources'),
  gameSessionSelect: (sourceId: string) => invoke<GamePreview>('game_session_select', { sourceId }),
  gameSessionProbe: (zone: GameZone, profile: GameProfile) =>
    invoke<GameDiagnostic>('game_session_probe', { zone, profile }),
  gameSessionStart: (zone: GameZone, profile: GameProfile) =>
    invoke<GameSessionStatus>('game_session_start', { zone, profile }),
  gameSessionConfigure: (countResults: boolean, matchId?: string, settled = false) =>
    invoke<GameSessionStatus>('game_session_configure', { countResults, matchId, settled }),
  gameSessionPause: () => invoke<GameSessionStatus>('game_session_pause', { paused: true }),
  gameSessionResume: () => invoke<GameSessionStatus>('game_session_pause', { paused: false }),
  gameSessionStop: () => invoke<GameSessionStatus>('game_session_stop'),
  previewCompanion: (character: CharacterId, options: CompanionPreviewOptions) =>
    invoke<CompanionPreview>('preview_companion', { character, options }),
  resetRelationship: (character: CharacterId) => invoke<Profile>('reset_relationship', { character }),
  clearConversation: (character: CharacterId, threadId: string) =>
    invoke<void>('clear_conversation', { character, threadId }),
  feedback: (character: CharacterId, message_id: string, feedback: Feedback, thread_id: string) =>
    invoke<Profile>('react_profile', { character, reaction: { message_id, feedback, thread_id } }),
  models: () => invoke<{ models: string[]; model?: string; route?: ModelRoute }>('get_models'),
  capability: (model: string, route?: ModelRoute) =>
    invoke<{ vision: Vision; declared?: Vision; route?: ModelRoute }>('get_model_capability', { model, route }),
  verifyCapability: (model: string, route?: ModelRoute) =>
    invoke<{ vision: Vision; declared?: Vision; route?: ModelRoute }>('verify_model_capability', { model, route }),
  settings: () => invoke<Settings>('get_settings'),
  updateSettings: (changes: Partial<Settings>) => invoke<Settings>('update_settings', { changes }),
  startChat: (request: ChatRequest, receive: (event: ChatEvent) => void) => {
    const onEvent = new Channel<ChatEvent>();
    onEvent.onmessage = receive;
    return invoke<void>('chat_start', { request, onEvent });
  },
  stopChat: (requestId: string) => invoke<void>('chat_cancel', { requestId }),
  restart: () => invoke<void>('service_restart'),
  diagnostics: () => invoke<Diagnostics>('desktop_diagnostics'),
  mode: (mode: Mode) => invoke<ModeEvent>('set_window_mode', { mode }),
  surface: (kind: DesktopSurface, revision: number, height?: number, activate = false) =>
    invoke<void>('desktop_surface', { kind, revision, height, activate }),
  captureSources: (captureId: string, source: CaptureKind) =>
    invoke<CaptureSourceChoice[]>('capture_sources', { captureId, source }),
  capture: (captureId: string, source: CaptureKind, sourceId?: string) =>
    invoke<NativeCapture & { preview_data_url: string }>('capture_once', { captureId, source, sourceId: sourceId ?? null }),
  captureCrop: (captureId: string, rect: Rectangle) =>
    invoke<Omit<Attachment, 'label'>>('capture_crop', { captureId, rect }),
  captureCancel: (captureId: string) => invoke<void>('capture_cancel', { captureId }),
  shortcut: (shortcut: string | null) => invoke<Diagnostics>('configure_shortcut', { shortcut }),
  questionShortcut: (shortcut: string | null) => invoke<Diagnostics>('configure_question_shortcut', { shortcut }),
  publish: (state: OverlayState) => invoke<void>('publish_overlay', { state }),
  publishUtterance: (utterance: Utterance) => invoke<boolean>('publish_utterance', { utterance }),
  clearUtterance: (utteranceId: string) => invoke<void>('clear_utterance', { utteranceId }),
  presentUtteranceAnchor: (anchor: UtteranceAnchor) => invoke<void>('present_utterance_anchor', { anchor }),
  snapshot: () => invoke<OverlayState | null>('overlay_snapshot'),
  overlaySpace: () => invoke<OverlaySpace>('get_overlay_space'),
  beginOverlayMotion: (epoch: number, routeId: string, sceneEpoch: number, kind: 'walk' | 'drag',
    limits?: { minX: number; maxX: number }, guardCursor = false) =>
    invoke<void>('begin_overlay_motion', { epoch, routeId, sceneEpoch, kind, limits, guardCursor }),
  presentOverlayFrame: (frame: OverlayFrame) => invoke<void>('present_overlay_frame', { ...frame }),
  endOverlayMotion: (epoch: number, routeId: string, commit = false) => invoke<void>('end_overlay_motion', { epoch, routeId, commit }),
  restoreOverlayHome: (epoch: number, sceneEpoch: number, origin: ScreenPoint, baseOffset: ScreenPoint) =>
    invoke<void>('restore_overlay_home', { epoch, sceneEpoch, origin, baseOffset }),
  walkAction: (action: WalkAction) => invoke<void>('walk_overlay_action', { action }),
  walkMenu: () => invoke<void>('walk_overlay_menu'),
  walkActions: (visible: boolean, immediate = false) => invoke<boolean>('walk_overlay_actions', { visible, immediate }),
  walkProfile: (characterId: CharacterId, changes: WalkProfilePatch) =>
    invoke<void>('walk_overlay_profile', { characterId, changes }),
  reopen: () => invoke<void>('overlay_open_panel'),
  dragOverlay: () => invoke<void>('overlay_drag'),
  quit: () => invoke<void>('quit_app'),
  onMode: (label: 'main' | 'overlay', callback: (event: ModeEvent) => void) =>
    listen<ModeEvent>('companion://mode', ({ payload }) => callback(payload), { target: label }),
  onOverlay: (callback: (state: OverlayState) => void) =>
    listen<OverlayState>('companion://overlay', ({ payload }) => callback(payload), { target: 'overlay' }),
  onWalk: (callback: (action: WalkAction) => void) =>
    listen<{ action: WalkAction }>('companion://walk', ({ payload }) => callback(payload.action), { target: 'overlay' }),
  onWalkProfile: (callback: (characterId: CharacterId, changes: WalkProfilePatch) => void) =>
    listen<{ characterId: CharacterId; changes: WalkProfilePatch }>('companion://walk-profile',
      ({ payload }) => callback(payload.characterId, payload.changes), { target: 'main' }),
  onService: (callback: () => void) => listen('companion://service', callback, { target: 'main' }),
  onGameSession: (callback: (status: GameSessionStatus) => void) =>
    listen<GameSessionStatus>('companion://game-session', ({ payload }) => callback(payload), { target: 'main' }),
  onDesktopAction: (callback: (action: DesktopAction) => void) =>
    listen<{ action: DesktopAction }>('companion://desktop-action', ({ payload }) => callback(payload.action), { target: 'main' }),
  onSurface: (callback: (kind: SurfaceAction) => void) =>
    listen<{ kind: SurfaceAction }>('companion://surface', ({ payload }) => callback(payload.kind), { target: 'main' }),
  onUtteranceDisposition: (callback: (disposition: UtteranceDisposition) => void) =>
    listen<UtteranceDisposition>('companion://utterance-disposition', ({ payload }) => callback(payload), { target: 'main' }),
};

export function errorText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  return 'Не удалось выполнить действие.';
}
