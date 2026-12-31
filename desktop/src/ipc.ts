import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  Character, CharacterId, ChatEvent, ChatRequest, Diagnostics, Mode, ModeEvent, OverlayState,
  Profile, Settings, Vision, Vote,
} from './types';

export const ipc = {
  characters: () => invoke<Character[]>('get_characters'),
  profiles: () => invoke<Profile[]>('get_profiles'),
  updateProfile: (character: CharacterId, changes: Partial<Profile>) =>
    invoke<Profile>('update_profile', { character, changes }),
  resetProfile: (character: CharacterId) => invoke<Profile>('reset_profile', { character }),
  react: (character: CharacterId, message_id: string, feedback: Vote) =>
    invoke<Profile>('react_profile', { character, reaction: { message_id, feedback } }),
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
  mode: (mode: Mode) => invoke<void>('set_window_mode', { mode }),
  capture: (allowPortalFile: boolean) => invoke<{ data_url: string }>('capture_once', { allowPortalFile }),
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
