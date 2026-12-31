import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { Attachment } from './domain';
import type { Rectangle } from './image';
import type {
  Character, CharacterId, ChatEvent, ChatMode, ChatRequest, CompanionPreferences, CompanionPreview,
  CompanionPreviewOptions, CompanionState, Diagnostics, Feedback, MatchOutcome, MemoryAction, Mode,
  ModeEvent, OverlayState, PersonaPreview, PersonaRecord, Profile, ProfilePatch, Settings, Vision,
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
  reportScene: (character: CharacterId, threadId: string, operationId: string, outcome: MatchOutcome) =>
    invoke<CompanionState>('report_companion_scene', { character, threadId, operationId, outcome }),
  previewCompanion: (character: CharacterId, options: CompanionPreviewOptions) =>
    invoke<CompanionPreview>('preview_companion', { character, options }),
  resetRelationship: (character: CharacterId) => invoke<Profile>('reset_relationship', { character }),
  clearConversation: (character: CharacterId, threadId: string) =>
    invoke<void>('clear_conversation', { character, threadId }),
  feedback: (character: CharacterId, message_id: string, feedback: Feedback, thread_id: string) =>
    invoke<Profile>('react_profile', { character, reaction: { message_id, feedback, thread_id } }),
  models: () => invoke<{ models: string[] }>('get_models'),
  capability: (model: string) => invoke<{ vision: Vision }>('get_model_capability', { model }),
  verifyCapability: (model: string) => invoke<{ vision: Vision }>('verify_model_capability', { model }),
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
  captureSources: (captureId: string, source: CaptureKind) =>
    invoke<CaptureSourceChoice[]>('capture_sources', { captureId, source }),
  capture: (captureId: string, source: CaptureKind, sourceId?: string) =>
    invoke<NativeCapture & { preview_data_url: string }>('capture_once', { captureId, source, sourceId: sourceId ?? null }),
  captureCrop: (captureId: string, rect: Rectangle) =>
    invoke<Omit<Attachment, 'label'>>('capture_crop', { captureId, rect }),
  captureCancel: (captureId: string) => invoke<void>('capture_cancel', { captureId }),
  move: (direction: 'left' | 'right' | 'up' | 'down', step: number) =>
    invoke<void>('move_overlay', { direction, step }),
  shortcut: (shortcut: string | null) => invoke<Diagnostics>('configure_shortcut', { shortcut }),
  publish: (state: OverlayState) => invoke<void>('publish_overlay', { state }),
  snapshot: () => invoke<OverlayState | null>('overlay_snapshot'),
  reopen: () => invoke<void>('overlay_open_panel'),
  dragOverlay: () => invoke<void>('overlay_drag'),
  quit: () => invoke<void>('quit_app'),
  onMode: (label: 'main' | 'overlay', callback: (event: ModeEvent) => void) =>
    listen<ModeEvent>('companion://mode', ({ payload }) => callback(payload), { target: label }),
  onOverlay: (callback: (state: OverlayState) => void) =>
    listen<OverlayState>('companion://overlay', ({ payload }) => callback(payload), { target: 'overlay' }),
  onService: (callback: () => void) => listen('companion://service', callback, { target: 'main' }),
};

export function errorText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  return 'Не удалось выполнить действие.';
}
