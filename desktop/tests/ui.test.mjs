import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve, dirname, extname, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { clipDuration } from '../../web/atelier/packages.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const dist = resolve(root, process.env.COMPANION_TEST_DESKTOP_DIST ?? 'desktop/dist');
const characters = JSON.parse(await readFile(resolve(root, 'characters.json'), 'utf8'));
const fixture = (name) => resolve(root, 'tests/fixtures', name);
const types = {
  '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp', '.html': 'text/html', '.json': 'application/json',
};

async function packagedView(look, framing) {
  const directory = resolve(root, 'web/atelier/packs/storm/looks', look);
  const { views } = JSON.parse(await readFile(resolve(directory, 'manifest.json'), 'utf8'));
  return { directory, view: views[framing] };
}

const artworkPaths = (clips) => clips.flatMap(({ source }) => source.type === 'frames'
  ? source.frames.map(([file]) => file) : [source.file]);

function tauriMock({ people, motion, capture, modelAvailable, stormFocus, overlayWalk, overlayLook, overlayFraming,
  admittedLooks, gameSupport, gameInstalled, idleRandom, desktopInitiative, savedModel, speechQuiet, speechGame, routedModels }) {
  let serial = 0;
  let current;
  const callbacks = new Map();
  const subscriptions = new Map();
  const requests = [];
  const reactions = [];
  const attention = [];
  const personaWrites = [];
  const previews = [];
  const cleared = [];
  const relationshipResets = [];
  const companionWrites = [];
  const companionPreviews = [];
  const sceneReports = [];
  const acceptedScenes = new Set();
  let sceneResponseLost = false;
  const captures = { sources: [], started: [], delivered: [], crops: [], cancelled: [] };
  const game = {
    status: { supported: gameSupport, phase: 'idle', revision: 0, count_results: false, profile: 'war_thunder', auto_enabled: false },
    starts: [], reports: [], configured: [], gestures: [], stopped: 0, authorizations: 0, previewRequests: 0, reportsAttempted: 0,
    installed: gameInstalled || sessionStorage.getItem('fixture-game-identity') === 'verified',
    epoch: crypto.randomUUID(),
  };
  let releaseCapture;
  let releaseFirst;
  let releaseLast;
  let holdCapability = false;
  let releaseCapability;
  let capabilityBackend;
  const sampleImage = (width, height, type) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const paint = canvas.getContext('2d');
    paint.fillStyle = '#146aaf';
    paint.fillRect(0, 0, width, height);
    return canvas.toDataURL(type);
  };
  const settings = { character: 'nika', model: savedModel ?? (modelAvailable ? 'fixture-vision' : ''), overlay_scale: 1, shortcut: '',
    model_backend: routedModels ? 'lm_studio' : undefined,
    speech_quiet: speechQuiet, speech_game: speechGame,
    ...JSON.parse(sessionStorage.getItem('fixture-game-settings') ?? '{}') };
  const utterances = [];
  const dismissedUtterances = [];
  const route = (backend = settings.model_backend) => routedModels ? { backend_id: backend,
    endpoint: `http://127.0.0.1:${backend === 'radxa_ssh' ? 1235 : 1234}/v1`,
    connection_revision: `fixture-${backend}` } : undefined;
  const currentMatches = new Map();
  const completedAdvances = new Set();
  let captionResult = 'painted';
  const overlay = { name: 'Мира', view: '2d', mood: 'idle', text: 'Текст только для панели', scale: 1.25, interactive: true,
    mode: 'observe', avatar: { id: 'mira', hair: '#ebcca7', eyes: '#488273', outfit: '#287465', style: 'fantasy',
      accessory: true, motion, level: 1 } };
  const walking = { origin: { x: 1080, y: 450 }, begun: [], ended: [], rendered: [], restores: [], failedRestores: 0,
    admittedLooks, roll: 0, idleDeadline: undefined };
  if (idleRandom) {
    Math.random = () => walking.rolls?.shift() ?? walking.roll;
    const setTimer = window.setTimeout.bind(window);
    window.setTimeout = (handler, delay, ...args) => {
      if (delay === 4500 || delay >= 6000 && delay <= 75_000) walking.idleDeadline = performance.now() + delay;
      return setTimer(handler, delay, ...args);
    };
  }
  if (overlayWalk) Object.assign(overlay, {
    name: 'Йоруичи', mode: 'desktop', scale: 1,
    avatar: { ...overlay.avatar, id: 'yoruichi', look: overlayLook, framing: overlayFraming, motion: true },
    animation: { epoch: 5, requestId: null, serial: 1, clip: 'idle', cue: 'none' },
    walk: { busy: false, reduced: false, quiet: false, touch: 'off', mood: 'steady', walk_auto: false,
      walk_pinned: false, walk_home: null, pinned_anchor: null, idle_activities: false, idle_sleep: false,
      walk_obstacles: [], walk_weights: { idle: 55, activity: 25, walk: 20 },
      overlay_drag: true },
  });
  const profiles = people.map((person) => ({ id: person.id, look: stormFocus && person.id === 'yoruichi' ? 'storm' : person.id, name: person.name,
    view: person.id === 'yoruichi' ? '3d' : '2d', score: 10, level: 1,
    stage: 'Знакомство', auto: true, romance: false, show_score: true, cooler_left: 0, accessory: true, motion,
    desktop_initiative: desktopInitiative, idle_activities: false, idle_sleep: false, walk_auto: false, overlay_attention: false,
    tone: 'balanced', detail: 'balanced', address: '', notes: '',
    hair: '#372f40', eyes: '#aa6129', style: 'classic', outfit: '#ded9cf' }));
  const preset = (id) => ({
    schema: 1, id, label: 'Начальный характер', persona: 'Начинай с конкретного действия.', example: 'Проверим вместе.',
    modes: { chat: '', work: '', game: '', rpg: '', defeat: '' },
    values: { precision: 2, courage: 1, care: 1, independence: 1, creativity: 1, banter: 1, recklessness: -1, contempt: -2 },
    arc: Array.from({ length: 3 }, () => ({ motive: 'Ценишь самостоятельность.', echo: 'Оставь время на решение.', keys: ['precision'] })),
    initiative: id === 'yoruichi' ? 'rare' : 'off', touch: 'reserved', waiting: id === 'yoruichi' ? 'calm' : 'expressive',
  });
  const personaRecords = new Map(people.map(({ id }) => [id, { persona: preset(id), revision: 1 }]));
  const companionRecords = new Map(people.map(({ id }) => [id, {
    revision: 1, memory_enabled: false, episodes: [],
    preferences: { taste: 'Сравниваем в равных условиях.', likes: ['compare', 'improvise'], avoid: 'joke',
      half_life: 20, win: [0.52, 0.34], loss: [-0.38, 0.42] },
    mood: { state: 'steady', v: 0, e: 0, intensity: 0 },
    policy: { initiative: 'off', touch: 'reserved', waiting: 'expressive' },
  }]));
  function companionRecord(character) {
    const record = companionRecords.get(character);
    return structuredClone({ ...record, match: currentMatches.get(character) ?? null,
      episodes: record.memory_enabled ? record.episodes : [] });
  }
  const policyFor = (persona, character, mode = 'chat') => {
    const cooled = profiles.find(({ id }) => id === character).cooler_left > 0;
    return { initiative: persona.initiative, touch: cooled || mode === 'defeat' ? 'off' : persona.touch,
      waiting: mode === 'defeat' ? 'still' : cooled && persona.waiting !== 'still' ? 'calm' : persona.waiting };
  };
  const emit = (event, payload) => {
    for (const id of subscriptions.get(event) || []) callbacks.get(id)?.({ event, payload });
  };
  function gameStatus(changes) {
    if (changes) {
      game.status = { ...game.status, ...changes };
      emit('companion://game-session', { ...game.status });
    }
    return { ...game.status };
  }
  function gameCatalog() {
    return [{
      id: 'war_thunder', name: 'War Thunder', installed: game.installed,
      allowed: settings.game_allowed?.includes('war_thunder') ?? false, available: true, scene_ready: false, recording_ready: false,
    }, {
      id: 'dota_2', name: 'Dota 2', installed: false, allowed: false, available: false, scene_ready: false, recording_ready: false,
    }];
  }
  function recordScene(args) {
    const record = companionRecords.get(args.character);
    const key = args.character;
    const match = currentMatches.get(key) ?? { id: crypto.randomUUID(), outcome: null, event_id: null };
    sceneReports.push(args);
    let status = match.outcome === args.outcome ? 'duplicate' : 'conflict';
    if (args.matchId && args.matchId !== match.id) status = 'stale';
    else if (!match.outcome) {
      status = 'recorded';
      Object.assign(match, { outcome: args.outcome, event_id: args.operationId });
      acceptedScenes.add(args.operationId);
      record.mood = args.outcome === 'loss'
        ? { state: 'focus', v: -0.38, e: 0.42, intensity: 0.42 }
        : { state: 'joy', v: 0.52, e: 0.34, intensity: 0.52 };
    }
    currentMatches.set(key, match);
    if (sceneResponseLost) {
      sceneResponseLost = false;
      throw new Error('Нет подтверждения операции');
    }
    return { ...companionRecord(args.character), match: { ...match },
      match_event: { status, match_id: match.id, outcome: match.outcome, event_id: match.event_id } };
  }
  window.__companionTest = { profiles, requests, reactions, attention, emit, overlayReady: false, overlay, captures,
    personaWrites, previews, cleared, relationshipResets, companionWrites, companionPreviews, sceneReports, acceptedScenes,
    walking, utterances, dismissedUtterances, game,
    gameStatus,
    gameFocus: (scene = 'live', outcome = null) => gameStatus({
      phase: 'watching', game_id: 'war_thunder', auto_scene: scene, reason: null, revision: game.status.revision + 1,
      diagnostic: { classification: outcome ?? 'clear', candidate: outcome, elapsed_ms: 4 },
    }),
    gameBoundary: (kind, outcome = null, matchId = game.matchId ?? null) => gameStatus({
      auto_candidate: { id: crypto.randomUUID(), game_id: 'synthetic', kind, outcome,
        epoch: game.epoch, match_id: matchId, remaining_ms: 4700 },
    }),
    captionResult: (value) => { captionResult = value; },
    savedSettings: () => ({ ...settings }),
    releaseFirst: () => releaseFirst?.(),
    releaseLast: () => releaseLast?.(),
    enableModel: () => { modelAvailable = true; },
    holdCapability: () => { holdCapability = true; },
    capabilityFrom: (backend) => { capabilityBackend = backend; },
    capabilityPending: () => Boolean(releaseCapability),
    releaseCapability: () => { releaseCapability?.(); releaseCapability = undefined; },
    loseSceneResponse: () => { sceneResponseLost = true; },
    addFixtureEpisode: (character, episode) => companionRecords.get(character).episodes.push(episode),
    finishCapture: () => releaseCapture?.() };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_, id) => callbacks.delete(id) };
  window.__TAURI_INTERNALS__ = {
    transformCallback(callback) { callbacks.set(++serial, callback); return serial; },
    unregisterCallback(id) { callbacks.delete(id); },
    async invoke(command, args) {
      switch (command) {
        case 'plugin:event|listen': {
          const ids = subscriptions.get(args.event) || [];
          subscriptions.set(args.event, [...ids, args.handler]);
          return args.handler;
        }
        case 'plugin:event|unlisten': return;
        case 'get_characters': return people;
        case 'get_profiles': return profiles;
        case 'get_companion_state': return companionRecord(args.character);
        case 'set_companion_preferences': {
          const record = companionRecords.get(args.character);
          if (record.revision !== args.revision) throw new Error('Ревизия изменилась');
          companionWrites.push({ command, ...JSON.parse(JSON.stringify(args)) });
          record.revision += 1;
          record.preferences = JSON.parse(JSON.stringify(args.preferences));
          return companionRecord(args.character);
        }
        case 'update_companion_memory': {
          const record = companionRecords.get(args.character);
          if (record.revision !== args.revision) throw new Error('Ревизия изменилась');
          companionWrites.push({ command, ...args });
          record.revision += 1;
          if (args.action === 'enable' || args.action === 'pause') record.memory_enabled = args.action === 'enable';
          else if (args.action === 'clear') record.episodes = [];
          else record.episodes = record.episodes.filter(({ id }) => id !== args.episodeId);
          return companionRecord(args.character);
        }
        case 'report_companion_scene': return recordScene(args);
        case 'companion_match': {
          const key = args.character;
          const replay = args.operationId && completedAdvances.has(args.operationId);
          if (args.operationId) completedAdvances.add(args.operationId);
          const match = ((args.action === 'current' || replay) && currentMatches.get(key))
            || { id: crypto.randomUUID(), outcome: null, event_id: null };
          currentMatches.set(key, match);
          return { ...companionRecord(args.character), match: { ...match } };
        }
        case 'preview_companion': {
          companionPreviews.push(JSON.parse(JSON.stringify(args)));
          const state = args.options.minutes === 120 ? 'steady' : 'focus';
          return { system: 'Инструкция из изолированной симуляции.', score: args.options.score + 1,
            mood: { state, v: 0, e: 0, intensity: 0 }, policy: companionRecords.get(args.character).policy };
        }
        case 'get_persona': {
          const record = personaRecords.get(args.character);
          const profile = profiles.find(({ id }) => id === args.character);
          return { ...record, policy: policyFor(record.persona, args.character), cooler_left: profile.cooler_left };
        }
        case 'preview_persona': {
          previews.push(args);
          if (args.raw.includes('"schema":1,"schema":1')) throw new Error('Повтор поля JSON');
          const persona = JSON.parse(args.raw);
          assertEquivalentCharacter(persona.id, args.character);
          return { system: `Ситуация ${args.mode}. ${persona.persona}`, policy: policyFor(persona, args.character, args.mode) };
        }
        case 'save_persona':
        case 'reset_persona': {
          const previous = personaRecords.get(args.character);
          if (args.revision !== previous.revision) throw new Error('Ревизия изменилась');
          const next = { revision: previous.revision + 1,
            persona: command === 'save_persona' ? JSON.parse(args.raw) : preset(args.character) };
          personaWrites.push({ command, ...args });
          personaRecords.set(args.character, next);
          return next;
        }
        case 'reset_relationship': {
          relationshipResets.push(args.character);
          const profile = profiles.find(({ id }) => id === args.character);
          Object.assign(profile, { score: 10, cooler_left: 0 });
          return profile;
        }
        case 'clear_conversation': cleared.push(args); return;
        case 'update_profile': {
          const index = profiles.findIndex(({ id }) => id === args.character);
          profiles[index] = { ...profiles[index], ...args.changes };
          return profiles[index];
        }
        case 'get_settings': return { ...settings };
        case 'update_settings':
          Object.assign(settings, args.changes);
          if (gameSupport) {
            const { game_allowed, game_auto_start, game_count_results } = settings;
            sessionStorage.setItem('fixture-game-settings', JSON.stringify({ game_allowed, game_auto_start, game_count_results }));
          }
          return { ...settings };
        case 'get_models': return { models: modelAvailable ? ['fixture-vision'] : [], route: route() };
        case 'get_model_capability':
          if (holdCapability) {
            holdCapability = false;
            await new Promise((resolve) => { releaseCapability = resolve; });
          }
          return { vision: 'supported', route: route(capabilityBackend) };
        case 'game_session_status': return gameStatus();
        case 'game_auto_catalog': return gameCatalog();
        case 'game_auto_authorize':
          game.authorizations += 1;
          if (args.gameId !== 'war_thunder' || args.executablePath !== 'C:/Fixture/aces.exe') {
            throw new Error('Игровой клиент не подтверждён.');
          }
          game.installed = true;
          sessionStorage.setItem('fixture-game-identity', 'verified');
          return gameCatalog();
        case 'game_auto_start':
          game.starts.push(args);
          return gameStatus({ auto_enabled: true, phase: 'idle', revision: game.status.revision + 1,
            reason: 'waiting_game', count_results: false, candidate: null });
        case 'game_auto_preview':
          game.previewRequests += 1;
          if (!game.status.auto_enabled || game.status.game_id !== 'synthetic') throw new Error('Стенд не активен.');
          return { data_url: sampleImage(300, 150, 'image/png'), width: 300, height: 150,
            bounds: { x: 0.2, y: 0.4, width: 0.4, height: 0.2 } };
        case 'game_match_context':
          return { epoch: game.epoch, match: currentMatches.get('yoruichi') ?? null };
        case 'game_auto_configure':
          game.configured.push(args);
          if (args.gameId !== 'synthetic' || args.countResults && args.epoch !== game.epoch) return gameStatus();
          game.matchId = args.countResults ? args.matchId : undefined;
          return gameStatus({ revision: game.status.revision + 1, count_results: args.countResults, auto_candidate: null });
        case 'report_auto_game': {
          game.reportsAttempted += 1;
          const candidate = game.status.auto_candidate;
          if (!candidate || candidate.id !== args.candidateId || args.revision !== game.status.revision
              || (currentMatches.get('yoruichi')?.id ?? null) !== candidate.match_id) return null;
          game.reports.push(candidate);
          if (candidate.kind === 'start') {
            const match = { id: crypto.randomUUID(), game_id: 'synthetic', outcome: null, event_id: null };
            currentMatches.set('yoruichi', match);
            return { state: { ...companionRecord('yoruichi'), transition_match_id: match.id }, remaining_ms: candidate.remaining_ms };
          }
          const state = recordScene({ character: 'yoruichi', outcome: candidate.outcome, operationId: candidate.id,
            threadId: args.threadId, matchId: candidate.match_id });
          return { state, remaining_ms: candidate.remaining_ms };
        }
        case 'game_session_configure':
          game.configured.push(args);
          game.matchId = args.countResults ? args.matchId : undefined;
          return gameStatus({ revision: game.status.revision + 1, count_results: args.countResults, candidate: null });
        case 'game_session_pause':
          return gameStatus({ phase: args.paused ? 'paused' : game.status.game_id ? 'watching' : 'idle', revision: game.status.revision + 1,
            user_paused: args.paused, reason: args.paused ? 'user_paused' : null, candidate: null });
        case 'game_session_stop':
        case 'game_auto_stop':
          game.stopped += 1;
          return gameStatus({ auto_enabled: false, phase: 'idle', revision: game.status.revision + 1, user_paused: false,
            reason: null, game_id: null, auto_scene: null, diagnostic: null, candidate: null, count_results: false });
        case 'report_game_session': {
          const candidate = game.status.candidate;
          if (!candidate || candidate.id !== args.candidateId || candidate.match_id !== args.matchId
              || args.revision !== game.status.revision) return null;
          game.reports.push(args);
          const state = recordScene({ character: 'yoruichi', outcome: candidate.outcome, operationId: candidate.id, ...args });
          return { state, remaining_ms: candidate.remaining_ms };
        }
        case 'desktop_diagnostics': return { os: 'test', session: 'browser', mode: 'panel', click_through: true,
          capture_available: Boolean(capture), capture_window: Boolean(capture), capture_display: Boolean(capture),
          capture_requires_source: capture === 'chooser', capture_may_save_file: false, shortcut: null, capture_detail: '', shortcut_detail: '',
          service_ready: true, service_error: null };
        case 'capture_sources': {
          captures.sources.push(args);
          return [{ id: 'fixture-source', label: 'Синтетический источник' }];
        }
        case 'capture_once': {
          captures.started.push(args);
          if (capture === 'chooser' && captures.started.length === 1) {
            await new Promise((resolve) => { releaseCapture = resolve; });
          }
          captures.delivered.push(args.captureId);
          return { capture_id: args.captureId, source: args.source, width: 600, height: 300, adapter: 'Имитация захвата',
            source_scale: 1.5, preview_data_url: sampleImage(150, 75, 'image/jpeg') };
        }
        case 'capture_crop': {
          captures.crops.push(args);
          const { width, height } = args.rect;
          const url = sampleImage(width, height, 'image/png');
          return { width, height, url, bytes: atob(url.split(',')[1]).length };
        }
        case 'capture_cancel': captures.cancelled.push(args.captureId); return;
        case 'set_window_mode': {
          const result = { mode: args.mode, interactive: args.mode === 'panel' || args.mode === 'desktop' };
          window.__companionTest.windowMode = args.mode;
          emit('companion://mode', result);
          return result;
        }
        case 'desktop_surface':
          window.__companionTest.surface = args.kind;
          return;
        case 'publish_overlay':
          window.__companionTest.overlay = args.state;
          if (gameSupport && args.state.animation?.clip) game.gestures.push(args.state.animation.clip);
          return;
        case 'publish_utterance': {
          const { utterance } = args;
          utterances.push(utterance);
          if (captionResult === 'error') throw new Error('Нет окна реплики');
          if (captionResult === 'refused') return false;
          if (captionResult === 'painted' || captionResult === 'rejected') {
            const event = { utteranceId: utterance.utteranceId, profileId: utterance.profileId,
              sceneEpoch: utterance.sceneEpoch, requestId: utterance.source.requestId, disposition: captionResult };
            queueMicrotask(() => emit('companion://utterance-disposition', event));
          }
          return true;
        }
        case 'clear_utterance': dismissedUtterances.push(args.utteranceId); return;
        case 'present_utterance_anchor': walking.speech = args.anchor; return;
        case 'overlay_snapshot': return overlay;
        case 'overlay_ready': window.__companionTest.overlayReady = true; return;
        case 'set_cursor_attention': attention.push(args.request); return;
        case 'get_overlay_space':
          return { epoch: 2, interactive: true, monitor: 'fixture', scale: 1,
            walk_admitted_looks: walking.admittedLooks ?? ['storm'],
            cursor: idleRandom ? { x: 100, y: 60 } : undefined,
            origin: { ...walking.origin }, size: { width: window.innerWidth, height: window.innerHeight },
            work: walking.work ?? { x: 0, y: 0, width: 1600, height: 940 } };
        case 'restore_overlay_home': {
          walking.restores.push({ origin: args.origin, baseOffset: args.baseOffset });
          if (walking.failedRestores > 0) {
            walking.failedRestores--;
            throw new Error('Временный отказ восстановления');
          }
          walking.origin = args.origin;
          return;
        }
        case 'begin_overlay_motion': walking.begun.push(args); return;
        case 'present_overlay_frame': {
          walking.rendered.push(args);
          if (args.origin) walking.origin = args.origin;
          return;
        }
        case 'end_overlay_motion': walking.ended.push(args); return;
        case 'react_profile': {
          reactions.push(args.reaction);
          const profile = profiles.find(({ id }) => id === args.character);
          if (args.reaction.feedback === 'cooler') profile.cooler_left = 5;
          if (args.reaction.feedback === 'resume_tone') profile.cooler_left = 0;
          return { ...profile, policy: policyFor(personaRecords.get(args.character).persona, args.character) };
        }
        case 'chat_start': {
          requests.push(args.request);
          const request_id = args.request.request_id;
          const callback = callbacks.get(args.onEvent.id);
          let index = 0;
          const channel = (event) => callback({ index: index++, message: { request_id, ...event } });
          const question = args.request.messages.at(-1).content;
          if (question === 'Мы выиграли матч') {
            const result = await window.__TAURI_INTERNALS__.invoke('report_companion_scene', {
              character: args.request.character, threadId: args.request.thread_id, operationId: request_id, outcome: 'win',
              matchId: args.request.match_id,
            });
            channel({ local: true, done: true, notice: 'Результат матча учтён.', match: result.match, match_event: result.match_event });
          } else if (args.request.return_to_overlay) {
            channel({ accepted: true });
            channel({ delta: ' ' });
            await new Promise((resolve) => { releaseFirst = resolve; });
            channel({ delta: 'Защита +3' });
            await new Promise((resolve) => { releaseLast = resolve; });
            channel({ delta: ', вес +2. Полный разбор остаётся в диалоге.' });
            channel({ done: true });
          } else if (question === 'говори без шуток') {
            const profile = profiles.find(({ id }) => id === args.request.character);
            profile.cooler_left = 5;
            channel({ local: true, done: true, notice: 'Буду говорить сдержаннее.',
              cooler_left: 5, policy: policyFor(personaRecords.get(profile.id).persona, profile.id, args.request.mode) });
          } else if (!args.request.send_as_is && (args.request.compare_shortcut || question === 'вцфв')) {
            channel({ delta: args.request.compare_shortcut ? 'Пришли обе карточки.' : 'Не разобрала. Можешь повторить?' });
            channel({ local: true, done: true });
          } else if (!args.request.send_as_is && question === 'фцв') {
            channel({ local: true, notice: 'Сравнение отложено.', done: true });
          } else if (question === 'Проверить смену крупности') {
            await new Promise((resolve) => { releaseFirst = resolve; });
            channel({ delta: 'Текст пришёл во время размышления.' });
            await new Promise((resolve) => { releaseLast = resolve; });
            channel({ delta: ' Продолжение.', done: true });
          } else if (question === 'Ждать и отменить' || question === 'Прервать поток') {
            if (question === 'Прервать поток') channel({ delta: 'Первый фрагмент' });
            await new Promise((resolve) => {
              current = () => { channel({ cancelled: true }); resolve(); };
            });
            channel({ delta: 'Устаревший фрагмент' });
          } else {
            channel({ delta: 'Защита +3' });
            await new Promise((resolve) => setTimeout(resolve, 40));
            channel({ delta: ', вес +2.' });
            channel({ done: true, can_reply_to_advice: question === 'Как самостоятельно перепроверить цифры?' });
          }
          callback({ index, end: true });
          return;
        }
        case 'chat_cancel': current?.(); current = undefined; return;
        default: throw new Error(`Unexpected IPC command: ${command}`);
      }
    },
  };
  function assertEquivalentCharacter(actual, expected) {
    if (actual !== expected) throw new Error('Проверь идентификатор характера');
  }
}

async function browserFixture(t, path = '/', { motion = false, reducedMotion = 'no-preference', capture,
  modelAvailable = true, stormFocus = false, overlayWalk = false, controlledClock = false, gameSupport = false,
  overlayLook = 'storm', overlayFraming = 'full', admittedLooks = ['storm'], gameInstalled = true, idleRandom = false,
  desktopInitiative = true, savedModel, speechQuiet, speechGame, routedModels = true } = {}) {
  const server = createServer(async (req, res) => {
    const path = resolve(dist, `.${req.url === '/' ? '/index.html' : req.url}`);
    if (!path.startsWith(dist + sep)) { res.writeHead(404).end(); return; }
    try {
      const body = await readFile(path);
      res.writeHead(200, { 'Content-Type': types[extname(path)] }).end(body);
    }
    catch { res.writeHead(404).end(); }
  });
  t.after(() => server.close());
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const channel = process.env.COMPANION_TEST_BROWSER;
  const browser = await chromium.launch(channel ? { channel } : {});
  t.after(() => browser.close());
  const viewport = overlayWalk ? { width: 300, height: 360 } : { width: 1120, height: 780 };
  const page = await browser.newPage({ viewport, reducedMotion, deviceScaleFactor: capture ? 1.5 : 1 });
  if (controlledClock) await page.clock.install({ time: new Date('2027-01-01T12:00:00Z') });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error));
  const people = stormFocus ? characters : characters.map((person) => ({ ...person, selectable: true }));
  await page.addInitScript(tauriMock, { people, motion, capture, modelAvailable, stormFocus, overlayWalk, overlayLook,
    overlayFraming, admittedLooks, gameSupport, gameInstalled, idleRandom, desktopInitiative, savedModel, speechQuiet, speechGame, routedModels });
  await page.goto(`http://127.0.0.1:${server.address().port}${path}`);
  if (path === '/') await page.getByRole('heading', { name: stormFocus ? 'Йоруичи' : 'Ника', exact: true }).waitFor();
  return { page, errors };
}

test('automatic game observation requires permission and separates diagnostics, recording, and comments', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', {
    gameSupport: true, modelAvailable: false, motion: true, stormFocus: true,
  });
  page.setDefaultTimeout(6000);
  await page.getByLabel('Ситуация', { exact: true }).selectOption('rpg');
  await page.getByRole('button', { name: /^Игровая сессия/ }).click();
  const start = page.getByRole('switch', { name: 'Распознавать игры', exact: true });
  const count = page.getByRole('switch', { name: /^Учитывать результаты/ });
  const comments = page.getByRole('switch', { name: 'Комментарии в игре' });
  assert.equal(await start.isChecked(), false);
  assert.equal(await start.isDisabled(), true);
  assert.equal(await count.isChecked(), false);
  await count.click();
  await page.waitForFunction(() => window.__companionTest.savedSettings().game_count_results === true);
  assert.equal(await comments.isChecked(), false);
  assert.equal(await page.getByRole('switch', { name: /^Анализ сцены локальной моделью/ }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Выбрать окно', exact: true }).count(), 0);
  assert.equal(await page.getByRole('spinbutton').count(), 0);
  await page.getByRole('switch', { name: 'Разрешить War Thunder' }).click();
  assert.equal(await page.getByRole('switch', { name: 'Разрешить Dota 2' }).isDisabled(), true);
  assert.equal(await page.evaluate(() => window.__companionTest.game.starts.length), 0);
  await start.click();
  await page.getByText('Ожидание окна разрешённой игры.', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__companionTest.game.starts[0]), { allowedGames: ['war_thunder'] });
  assert.equal(await count.isChecked(), true);
  await page.evaluate(() => window.__companionTest.gameFocus());
  await page.getByText('War Thunder · Идёт бой · Локально', { exact: true }).waitFor();
  await page.evaluate(() => window.__companionTest.gameFocus('result', 'win'));
  await page.getByText('Диагностический кандидат: победа', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__companionTest.game.status.count_results), false);
  await comments.click();
  await page.waitForFunction(() => window.__companionTest.savedSettings().speech_game === true);
  assert.equal(await page.evaluate(() => window.__companionTest.sceneReports.length), 0);

  assert.deepEqual(await page.evaluate(() => {
    const app = window.__companionTest;
    return [app.game.reportsAttempted, app.game.configured.length, app.utterances.length, app.requests.length];
  }), [0, 0, 0, 0]);

  await page.getByRole('button', { name: 'Пауза', exact: true }).click();
  await page.getByText('Распознавание на паузе', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
  await page.getByText('War Thunder · Показан итог · Локально', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Остановить', exact: true }).click();
  await page.getByText('Распознавание выключено', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Закрыть игровую сессию' }).click();
  assert.equal(await page.getByLabel('Ситуация', { exact: true }).inputValue(), 'rpg');
  assert.equal(await page.evaluate(() => window.__companionTest.game.stopped), 1);
  assert.deepEqual(errors, []);
});

test('verified client and explicit autostart persist; revocation stops capture and unsupported hosts keep manual chat', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { gameSupport: true, gameInstalled: false, stormFocus: true });
  page.setDefaultTimeout(6000);
  await page.setViewportSize({ width: 550, height: 520 });
  const gamePage = page.getByRole('button', { name: /^Игровая сессия/ });
  await gamePage.click();
  await page.getByRole('button', { name: 'Разрешить установленный клиент', exact: true }).click();
  const client = page.getByRole('textbox', { name: 'Путь к исполняемому файлу' });
  await client.fill('C:/Fixture/browser.exe');
  await page.getByRole('button', { name: 'Проверить клиент', exact: true }).click();
  await page.getByText('Игровой клиент не подтверждён.', { exact: true }).waitFor();
  const allowed = page.getByRole('switch', { name: 'Разрешить War Thunder' });
  assert.equal(await allowed.isChecked(), false);
  await client.fill('C:/Fixture/aces.exe');
  await page.getByRole('button', { name: 'Проверить клиент', exact: true }).click();
  await client.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.__companionTest.savedSettings().game_allowed?.includes('war_thunder'));
  const autoStart = page.getByRole('switch', { name: 'Распознавать при запуске Companion Lab' });
  assert.equal(await autoStart.isChecked(), false);
  await autoStart.click();
  await page.waitForFunction(() => window.__companionTest.savedSettings().game_auto_start === true);
  assert.deepEqual(await page.evaluate(() => {
    const app = window.__companionTest;
    return [app.game.authorizations, app.game.starts.length, JSON.parse(sessionStorage.getItem('fixture-game-settings'))];
  }), [2, 0, { game_allowed: ['war_thunder'], game_auto_start: true }]);

  await page.reload();
  await page.waitForFunction(() => window.__companionTest.game.starts.length === 1);
  await gamePage.click();
  await page.getByText('Ожидание окна разрешённой игры.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Проверить клиент заново', exact: true }).click();
  await client.fill('C:/Fixture/aces.exe');
  await page.getByRole('button', { name: 'Проверить клиент', exact: true }).click();
  await page.waitForFunction(() => window.__companionTest.game.starts.length === 2);
  assert.equal(await autoStart.isChecked(), true);
  await page.getByRole('button', { name: 'Остановить', exact: true }).click();
  await page.getByText('Распознавание выключено', { exact: true }).waitFor();
  await page.waitForFunction(() => window.__companionTest.savedSettings().game_auto_start === false);
  await page.reload();
  await gamePage.click();
  assert.equal(await autoStart.isChecked(), false);
  assert.equal(await page.evaluate(() => window.__companionTest.game.starts.length), 0);
  await page.getByRole('switch', { name: 'Распознавать игры', exact: true }).click();
  await page.getByText('Ожидание окна разрешённой игры.', { exact: true }).waitFor();
  await allowed.click();
  await page.getByText('Распознавание выключено', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__companionTest.game.stopped), 1);
  assert.equal(await page.getByRole('switch', { name: 'Распознавать игры', exact: true }).isDisabled(), true);
  await page.evaluate(() => window.__companionTest.gameStatus({ supported: false }));
  await gamePage.waitFor({ state: 'detached' });
  await page.getByLabel('Ситуация', { exact: true }).selectOption('game');
  await page.getByRole('button', { name: 'Победа', exact: true }).click();
  await page.getByText('Победа отмечена', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('isolated diagnostic thumbnail is requested explicitly and leaves the panel on stop', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { gameSupport: true, stormFocus: true });
  page.setDefaultTimeout(6000);
  await page.getByRole('button', { name: /^Игровая сессия/ }).click();
  await page.getByRole('switch', { name: 'Разрешить War Thunder' }).waitFor();
  await page.evaluate(() => window.__companionTest.gameStatus({
    auto_enabled: true, game_id: 'synthetic', phase: 'watching', auto_scene: 'live',
  }));
  const preview = page.getByAltText('Диагностический кадр разрешённой игры');
  const show = page.getByRole('button', { name: 'Показать найденную рамку' });
  assert.equal(await preview.count(), 0);
  assert.equal(await page.evaluate(() => window.__companionTest.game.previewRequests), 0);
  await show.click();
  await preview.waitFor();
  assert.deepEqual(await page.locator('.game-diagnostic-bounds').evaluate(({ style }) => [style.left, style.top, style.width, style.height]),
    ['20%', '40%', '40%', '20%']);
  await page.getByRole('button', { name: 'Закрыть кадр' }).click();
  await preview.waitFor({ state: 'detached' });
  await show.click();
  await preview.waitFor();
  await page.getByRole('button', { name: 'Остановить', exact: true }).click();
  await preview.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.__companionTest.game.previewRequests), 2);
  assert.deepEqual(errors, []);
});

test('isolated automatic boundary binds the result while comments stay off in RPG', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', {
    gameSupport: true, modelAvailable: false, motion: true, stormFocus: true,
  });
  page.setDefaultTimeout(6000);
  await enableCaptions(page);
  await page.getByLabel('Ситуация', { exact: true }).selectOption('rpg');
  await page.getByRole('button', { name: /^Игровая сессия/ }).click();
  await page.getByRole('switch', { name: /^Учитывать результаты/ }).click();
  await page.waitForFunction(() => window.__companionTest.savedSettings().game_count_results === true);
  await page.evaluate(() => window.__companionTest.gameStatus({ auto_enabled: true, game_id: 'synthetic', phase: 'watching' }));
  await page.waitForFunction(() => window.__companionTest.game.configured.at(-1)?.matchId === null);
  assert.equal(await page.evaluate(() => window.__companionTest.game.reports.length), 0);

  await page.getByRole('button', { name: 'Рабочий стол', exact: true }).click();
  await page.waitForFunction(() => window.__companionTest.windowMode === 'desktop');
  await page.evaluate(() => window.__companionTest.gameBoundary('start'));
  await page.waitForFunction(() => Boolean(window.__companionTest.game.configured.at(-1)?.matchId));
  const matchId = await page.evaluate(() => window.__companionTest.game.configured.at(-1).matchId);
  await page.evaluate(() => window.__companionTest.gameBoundary('result', 'loss', crypto.randomUUID()));
  await page.evaluate(() => window.__companionTest.gameBoundary('result', 'win'));
  await page.waitForFunction(() => window.__companionTest.acceptedScenes.size === 1);
  await page.evaluate(() => window.__companionTest.gameBoundary('result', 'win'));
  assert.deepEqual(await page.evaluate(() => {
    const app = window.__companionTest;
    return {
      reports: app.game.reports.map(({ kind, match_id, outcome }) => [kind, match_id, outcome]),
      attempts: app.game.reportsAttempted,
      captions: app.utterances.length, requests: app.requests.length, gesture: app.game.gestures.includes('wave'),
      mode: app.windowMode, score: app.profiles.find(({ id }) => id === 'yoruichi').score,
    };
  }), { reports: [['start', null, null], ['result', matchId, 'win']], attempts: 2,
    captions: 0, requests: 0, gesture: false, mode: 'desktop', score: 10 });
  assert.deepEqual(errors, []);
});

async function checkBundledPortrait(page, name, filename, contentType, dimensions = { width: 576, height: 512 }) {
  const asset = await page.waitForFunction(({ name, filename }) => {
    const portrait = [...document.querySelectorAll('img.avatar__portrait')]
      .find((element) => element.alt === name);
    if (!portrait?.complete || !portrait.naturalWidth || !portrait.currentSrc) return null;
    const { pathname, origin } = new URL(portrait.currentSrc);
    if (origin !== location.origin || !new RegExp(filename).test(pathname)) return null;
    return { url: portrait.currentSrc, width: portrait.naturalWidth, height: portrait.naturalHeight };
  }, { name, filename: filename.source });
  const { url, width, height } = await asset.jsonValue();
  assert.deepEqual({ width, height }, dimensions);
  const response = await page.request.get(url);
  assert.ok(response.ok());
  assert.equal(response.headers()['content-type'], contentType);
  return { url, width, height };
}

async function crop(page, path) {
  await page.locator('input[type="file"]').setInputFiles(path);
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Выбрать весь кадр' }).click();
  for (const [label, value] of [['Слева', 60], ['Сверху', 54], ['Ширина', 400], ['Высота', 192]]) {
    const field = dialog.getByRole('spinbutton', { name: label });
    await field.fill(String(value));
    await field.press('Tab');
  }
  await dialog.getByRole('button', { name: 'Предпросмотр фрагмента' }).click();
  await dialog.getByRole('img', { name: 'Фрагмент, который будет приложен к сообщению' }).waitFor();
  await dialog.getByRole('button', { name: 'Подтвердить фрагмент' }).click();
}

async function sendFragments(page) {
  await page.getByRole('dialog', { name: 'Отправить подтверждённые фрагменты?' })
    .getByRole('button', { name: 'С фрагментами', exact: true }).click();
}

test('new topics, local notices and explicit retries preserve the thread boundary', { timeout: 20_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { modelAvailable: false });
  const composer = page.getByRole('textbox', { name: 'Сообщение' });
  await page.getByLabel('Ситуация').selectOption('rpg');
  await page.getByRole('button', { name: 'Сравнить две карточки', exact: true }).click();
  await composer.press('Enter');
  await page.getByText('Пришли обе карточки.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Мне приятно' }).count(), 0);
  await composer.fill('вцфв');
  await composer.press('Enter');
  await page.getByText('Не разобрала. Можешь повторить?', { exact: true }).waitFor();
  await composer.fill('фцв');
  await composer.press('Enter');
  await page.getByText('Сравнение отложено.', { exact: true }).waitFor();
  assert.equal(await composer.inputValue(), 'фцв');
  assert.equal(await page.locator('.user-message').filter({ hasText: /^фцв$/ }).count(), 0);
  await page.evaluate(() => window.__companionTest.enableModel());
  await page.getByRole('button', { name: 'Обновить список моделей' }).click();
  await page.getByLabel('Локальная модель').locator('option[value="fixture-vision"]').waitFor({ state: 'attached' });
  await page.getByRole('button', { name: 'Отправить как есть' }).click();
  await page.getByText('Защита +3, вес +2.', { exact: true }).waitFor();
  const requests = await page.evaluate(() => window.__companionTest.requests);
  assert.match(requests[0].thread_id, /^[\da-f-]{36}$/);
  assert.ok(requests.every(({ thread_id }) => thread_id === requests[0].thread_id));
  assert.equal(requests[0].model, '');
  assert.equal(requests[0].mode, 'rpg');
  assert.equal(requests[0].compare_shortcut, true);
  assert.equal(requests[3].send_as_is, true);
  assert.deepEqual(requests[3].messages, [{ role: 'user', content: 'фцв' }]);
  await page.getByRole('button', { name: 'Новая тема', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Начать новую тему', exact: true }).click();
  await composer.fill('Как дела?');
  await composer.press('Enter');
  await page.getByText('Защита +3, вес +2.', { exact: true }).waitFor();
  const { cleared, next } = await page.evaluate(() => ({ cleared: window.__companionTest.cleared, next: window.__companionTest.requests.at(-1) }));
  assert.deepEqual(cleared, [{ character: 'nika', threadId: requests[0].thread_id }]);
  assert.notEqual(next.thread_id, requests[0].thread_id);
  assert.deepEqual(next.messages, [{ role: 'user', content: 'Как дела?' }]);
  assert.deepEqual(next.images, []);
  assert.deepEqual(errors, []);
});

test('feedback stays on its response and only server-confirmed advice offers a linked reply', { timeout: 20_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { motion: true });
  const composer = page.getByRole('textbox', { name: 'Сообщение' });
  await page.getByRole('button', { name: 'Как самостоятельно перепроверить цифры?', exact: true }).click();
  await composer.press('Enter');
  const like = page.getByRole('button', { name: 'Мне приятно', exact: true }).first();
  await like.click();
  assert.equal(await like.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.getByRole('progressbar', { name: 'Уровень взаимности' }).getAttribute('value'), '10');
  await like.click();
  assert.equal(await like.getAttribute('aria-pressed'), 'false');
  await page.getByRole('button', { name: 'Чуть сдержаннее', exact: true }).click();
  const touch = page.getByRole('button', { name: 'Касания', exact: true });
  assert.ok(await touch.isDisabled());
  await page.getByRole('button', { name: 'Вернуть обычный тон', exact: true }).click();
  await page.getByRole('button', { name: 'Вернуть обычный тон', exact: true }).waitFor({ state: 'detached' });
  assert.ok(await touch.isEnabled());
  await page.getByRole('button', { name: 'Ответить на совет', exact: true }).click();
  await composer.fill('Я перепроверил цифры.');
  await composer.press('Enter');
  await page.getByRole('button', { name: 'Мне приятно', exact: true }).nth(1).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Ответить на совет', exact: true }).count(), 1);
  const { requests, reactions } = await page.evaluate(() => ({
    requests: window.__companionTest.requests, reactions: window.__companionTest.reactions,
  }));
  assert.deepEqual(reactions.map(({ feedback }) => feedback), ['like', 'undo', 'cooler', 'resume_tone']);
  assert.ok(reactions.every(({ thread_id, message_id }) =>
    thread_id === requests[0].thread_id && message_id === requests[0].request_id));
  assert.equal(requests[1].related_answer_id, requests[0].request_id);
  assert.deepEqual(requests[1].images, []);
  await composer.fill('говори без шуток');
  await composer.press('Enter');
  await page.getByText('Буду говорить сдержаннее.', { exact: true }).waitFor();
  assert.ok(await touch.isDisabled());
  assert.equal(await page.getByRole('button', { name: 'Мне приятно', exact: true }).count(), 2);
  assert.equal(await page.evaluate(() => window.__companionTest.reactions.length), 4);
  assert.deepEqual(errors, []);
});

test('persona editor previews the server result and preserves revisioned data until save or confirmed reset', { timeout: 20_000 }, async (t) => {
  const { page, errors } = await browserFixture(t);
  const visit = async () => {
    await page.getByRole('button', { name: 'Общение', exact: true }).click();
    await page.getByRole('button', { name: 'Редактор характера', exact: true }).click();
    await page.getByRole('heading', { name: 'Характер героини', exact: true }).waitFor();
  };
  await page.getByRole('button', { name: 'Настроить', exact: true }).click();
  await visit();
  const style = page.getByLabel('Манера речи');
  await style.fill('Сначала короткий вывод. Затем уточнение.');
  await page.getByLabel('Режим предпросмотра').selectOption('defeat');
  await page.getByRole('button', { name: 'Предпросмотр инструкции' }).click();
  await page.getByText('Ситуация defeat. Сначала короткий вывод. Затем уточнение.').waitFor();
  assert.equal(await page.evaluate(() => window.__companionTest.personaWrites.length), 0);
  await page.locator('input[accept=".json,application/json"]').setInputFiles({
    name: 'duplicate.json', mimeType: 'application/json', buffer: Buffer.from('{"schema":1,"schema":1}'),
  });
  await page.getByText('Повтор поля JSON', { exact: true }).waitFor();
  assert.equal(await style.inputValue(), 'Сначала короткий вывод. Затем уточнение.');
  await page.getByRole('button', { name: 'Сохранить характер', exact: true }).click();
  await page.getByRole('heading', { name: 'Настройки героини', exact: true }).waitFor();
  await visit();
  await page.getByRole('button', { name: 'Вернуть шаблон', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Вернуть шаблон', exact: true }).click();
  await style.waitFor();
  assert.equal(await style.inputValue(), 'Начинай с конкретного действия.');
  const writes = await page.evaluate(() => window.__companionTest.personaWrites);
  assert.deepEqual(writes.map(({ command, revision }) => [command, revision]), [['save_persona', 1], ['reset_persona', 2]]);
  assert.deepEqual(errors, []);
});

test('relationship settings hide the number and require confirmation to reset', { timeout: 20_000 }, async (t) => {
  const { page, errors } = await browserFixture(t);
  await page.getByRole('button', { name: 'Настроить', exact: true }).click();
  await page.getByRole('button', { name: 'Взаимность', exact: true }).click();
  await page.getByRole('switch', { name: 'Показывать число симпатии' }).uncheck();
  assert.equal(await page.getByRole('slider').count(), 0);
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await page.getByRole('heading', { name: 'Диалог', exact: true }).waitFor();
  assert.equal(await page.getByRole('progressbar', { name: 'Уровень взаимности' }).count(), 0);
  await page.getByRole('button', { name: 'Настроить', exact: true }).click();
  await page.getByRole('button', { name: 'Взаимность', exact: true }).click();
  await page.getByRole('button', { name: 'Сбросить отношения', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Отмена', exact: true }).click();
  assert.equal(await page.evaluate(() => window.__companionTest.relationshipResets.length), 0);
  await page.getByRole('button', { name: 'Сбросить отношения', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Сбросить отношения', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.__companionTest.relationshipResets), ['nika']);
  assert.equal(await page.getByText('10 / 100', { exact: true }).count(), 0);
  assert.deepEqual(errors, []);
});

test('preferences and simulation send separate snapshots and leave the live score unchanged', { timeout: 20_000 }, async (t) => {
  const { page, errors } = await browserFixture(t);
  await page.getByRole('button', { name: 'Настроить', exact: true }).click();
  await page.getByRole('button', { name: 'Общение', exact: true }).click();
  await page.getByRole('button', { name: 'Редактор характера', exact: true }).click();
  await page.getByLabel('Манера речи').fill('Сначала спроси о цели.');
  await page.getByRole('button', { name: 'Предпочтения', exact: true }).click();
  const taste = page.getByLabel('Личный вкус');
  await taste.fill('Интересуют простые способы проверки.');
  await page.getByRole('checkbox', { name: 'Сравнение в равных условиях' }).uncheck();
  await page.getByRole('checkbox', { name: 'Самостоятельный выбор' }).check();
  await page.getByLabel('Полупериод настроения, мин').fill('31');
  await page.getByRole('button', { name: 'Симулятор', exact: true }).click();
  await page.getByLabel('Исход матча').selectOption('loss');
  await page.getByLabel('Прошло минут').fill('120');
  await page.getByRole('button', { name: 'Запустить симуляцию' }).click();
  await page.getByText('Спокойствие · Симпатия 21 / 100').waitFor();
  assert.equal(await page.getByRole('progressbar', { name: 'Уровень взаимности' }).getAttribute('value'), '10');
  assert.equal(await page.evaluate(() => window.__companionTest.companionWrites.length), 0);
  const [{ options }] = await page.evaluate(() => window.__companionTest.companionPreviews);
  assert.equal(JSON.parse(options.persona).persona, 'Сначала спроси о цели.');
  assert.equal(options.preferences.half_life, 31);
  assert.deepEqual(options.preferences.likes, ['improvise', 'choose']);
  await page.getByRole('button', { name: 'Предпочтения', exact: true }).click();
  await page.getByRole('button', { name: 'Сохранить предпочтения', exact: true }).click();
  await page.getByText('Предпочтения сохранены.', { exact: true }).waitFor();
  const [write] = await page.evaluate(() => window.__companionTest.companionWrites);
  assert.equal(write.revision, 1);
  assert.deepEqual(write.preferences, options.preferences);
  assert.deepEqual(errors, []);
});

test('memory consent is per heroine and forgetting uses a distinct command from correction', { timeout: 20_000 }, async (t) => {
  const { page, errors } = await browserFixture(t);
  const episode = { id: '508a0f4e-f4b4-4dca-af88-5a403209257e', occurred_at: '2026-12-30T12:30:00+03:00',
    topic: 'improvise', emotion: 'interest', tag: 'creativity', favorite: true };
  await page.evaluate((item) => window.__companionTest.addFixtureEpisode('nika', item), episode);
  const openMemory = async () => {
    await page.getByRole('button', { name: 'Настроить', exact: true }).click();
    await page.getByRole('button', { name: 'Общение', exact: true }).click();
    await page.getByRole('button', { name: 'Редактор характера', exact: true }).click();
    await page.getByRole('button', { name: 'Память', exact: true }).click();
  };
  await openMemory();
  await page.getByText('Память выключена.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('list', { name: 'Сохранённые эпизоды' }).count(), 0);
  await page.getByRole('button', { name: 'Включить память' }).click();
  await page.getByText('Интерес', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Исправить · Необычное решение' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Отмена' }).click();
  await page.getByRole('button', { name: 'Забыть · Необычное решение' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Забыть' }).click();
  await page.getByText('Сохранённых эпизодов пока нет.').waitFor();
  const writes = await page.evaluate(() => window.__companionTest.companionWrites);
  assert.deepEqual(writes.map(({ action, episodeId }) => [action, episodeId]), [['enable', undefined], ['forget', episode.id]]);
  await page.getByRole('button', { name: 'Рин', exact: true }).click();
  await page.getByRole('heading', { name: 'Рин', exact: true }).waitFor();
  await openMemory();
  await page.getByText('Память выключена.', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('reported match outcome retries the same operation and the next scenario opens a fresh thread', { timeout: 20_000 }, async (t) => {
  const { page, errors } = await browserFixture(t);
  await page.getByLabel('Ситуация', { exact: true }).selectOption('game');
  await page.getByLabel('Тема', { exact: true }).selectOption('compare');
  await page.evaluate(() => window.__companionTest.loseSceneResponse());
  const loss = page.getByRole('button', { name: 'Поражение', exact: true });
  await loss.click();
  await page.getByText('Нет подтверждения операции', { exact: true }).waitFor();
  await loss.click();
  await page.getByText('Поражение отмечено', { exact: true }).waitFor();
  await page.getByText('Собранность', { exact: true }).waitFor();
  assert.equal(await page.getByRole('progressbar', { name: 'Уровень взаимности' }).getAttribute('value'), '10');
  const { reports, accepted } = await page.evaluate(() => ({
    reports: window.__companionTest.sceneReports, accepted: window.__companionTest.acceptedScenes.size,
  }));
  assert.equal(accepted, 1);
  assert.equal(reports[0].operationId, reports[1].operationId);
  await page.getByRole('textbox', { name: 'Сообщение' }).fill('Сравниваем в равных условиях.');
  await page.getByRole('button', { name: 'Отправить', exact: false }).click();
  await page.getByText('Защита +3, вес +2.').waitFor();
  await page.getByLabel('Тема', { exact: true }).selectOption('improvise');
  await page.getByRole('dialog').getByRole('button', { name: 'Начать новую тему' }).click();
  await page.getByRole('textbox', { name: 'Сообщение' }).fill('Другая задача.');
  await page.getByRole('button', { name: 'Отправить', exact: false }).click();
  await page.getByText('Защита +3, вес +2.').waitFor();
  const [first, second] = await page.evaluate(() => window.__companionTest.requests);
  assert.equal(first.scenario, 'compare');
  assert.equal(first.thread_id, reports[0].threadId);
  assert.equal(first.match_id, reports[0].matchId);
  assert.equal(second.scenario, 'improvise');
  assert.notEqual(first.thread_id, second.thread_id);
  assert.equal(second.match_id, first.match_id);
  assert.equal(second.messages.length, 1);
  assert.deepEqual(errors, []);
});

test('client sends two confirmed crops with zero control-frame pixels and restores a separate draft', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t);
  await page.getByRole('button', { name: 'Мира', exact: true }).click();
  const question = page.getByRole('textbox', { name: 'Сообщение' });
  await question.fill('Кому отдать и что мы потеряем при замене?');
  await page.locator('input[type="file"]').setInputFiles(fixture('card-a.png'));
  await page.getByRole('dialog').getByRole('button', { name: 'Отмена', exact: true }).click();
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  await crop(page, fixture('card-a.png'));
  await crop(page, fixture('card-b.png'));
  await page.getByRole('button', { name: 'Рин', exact: true }).click();
  assert.equal(await question.inputValue(), '');
  await question.fill('Черновик Рин');
  await page.getByRole('button', { name: 'Мира', exact: true }).click();
  assert.equal(await question.inputValue(), 'Кому отдать и что мы потеряем при замене?');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await sendFragments(page);
  await page.getByText('Защита +3, вес +2.', { exact: true }).waitFor();
  const result = await page.evaluate(async () => {
    const requests = window.__companionTest.requests;
    return Promise.all(requests[0].images.map(async (url) => {
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let frame = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i] > 170 && rgba[i + 1] < 80 && rgba[i + 2] > 140) frame++;
      }
      return { width: canvas.width, height: canvas.height, frame };
    }));
  });
  assert.deepEqual(result, Array(2).fill({ width: 400, height: 192, frame: 0 }));
  const warm = page.getByRole('button', { name: 'Мне приятно' });
  await warm.click();
  await page.locator('.reactions button[aria-pressed="true"]').waitFor();
  await page.getByText('10 / 100', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__companionTest.reactions.length), 1);
  assert.deepEqual(errors, []);
});

test('manual game outcomes use one confirmed result and speech can be stopped without a model', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true, motion: true, modelAvailable: false });
  await page.getByLabel('Ситуация', { exact: true }).selectOption('game');
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await page.getByRole('button', { name: 'Реплики', exact: true }).click();
  await page.getByRole('button', { name: 'Реплики', exact: true, pressed: true }).waitFor();
  await page.getByRole('switch', { name: 'Комментарии в игре', exact: true }).check();
  await page.getByRole('button', { name: 'Победа', exact: true }).click();
  await page.locator('.stage-utterance').waitFor();
  await page.getByRole('button', { name: 'Остановить реплику', exact: true }).click();
  await page.locator('.stage-utterance').waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => {
    const { acceptedScenes, requests, sceneReports } = window.__companionTest;
    return [acceptedScenes.size, sceneReports.length, requests.length];
  }), [1, 1, 0]);
  await page.getByRole('button', { name: 'Следующий матч', exact: true }).click();
  await page.getByRole('button', { name: 'Победа', exact: true }).click();
  await page.waitForFunction(() => window.__companionTest.acceptedScenes.size === 2);
  assert.deepEqual(errors, []);
});

test('a typed result can be the first report and the tray does not repeat its caption', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true, motion: true, modelAvailable: false });
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await page.getByRole('button', { name: 'Реплики', exact: true }).click();
  await page.getByRole('button', { name: 'Реплики', exact: true, pressed: true }).waitFor();
  await page.getByRole('button', { name: 'Закрыть настройки приложения', exact: true }).click();
  const draft = page.getByRole('textbox', { name: 'Сообщение' });
  await draft.fill('Мы выиграли матч');
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
  await page.locator('.stage-utterance').waitFor();
  assert.equal(await draft.inputValue(), '');
  await page.evaluate(() => window.__companionTest.emit('companion://desktop-action', { action: 'stop_utterance' }));
  await page.locator('.stage-utterance').waitFor({ state: 'detached' });
  await page.evaluate(() => window.__companionTest.emit('companion://desktop-action', { action: 'victory' }));
  await page.waitForFunction(() => window.__companionTest.sceneReports.length === 2);
  assert.equal(await page.evaluate(() => window.__companionTest.acceptedScenes.size), 1);
  assert.equal(await page.locator('.stage-utterance').count(), 0);
  assert.deepEqual(errors, []);
});

test('confirmed crops return on acceptance, show one quiet thought and publish only the final short reply', { timeout: 35_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true, motion: true, controlledClock: true });
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await page.getByRole('button', { name: 'Реплики', exact: true }).click();
  await page.getByRole('button', { name: 'Реплики', exact: true, pressed: true }).waitFor();
  await page.getByRole('button', { name: 'Закрыть настройки приложения', exact: true }).click();
  await crop(page, fixture('card-a.png'));
  await crop(page, fixture('card-b.png'));
  await page.getByRole('textbox', { name: 'Сообщение' }).fill('Сравни подтверждённые фрагменты.');
  await page.getByRole('button', { name: 'Спросить и вернуться к героине' }).click();
  await sendFragments(page);
  await page.waitForFunction(() => window.__companionTest.requests.length === 1);
  assert.equal(await page.evaluate(() => window.__companionTest.utterances.length), 0);
  await page.clock.fastForward(12_100);
  await page.waitForFunction(() => window.__companionTest.utterances.some(({ kind }) => kind === 'thought'));
  await page.clock.fastForward(900);
  await page.evaluate(() => window.__companionTest.releaseFirst());
  await page.waitForFunction(() => window.__companionTest.dismissedUtterances.length === 1);
  assert.equal(await page.evaluate(() => window.__companionTest.utterances.length), 1);
  await page.clock.fastForward(6000);
  await page.evaluate(() => window.__companionTest.releaseLast());
  await page.waitForFunction(() => window.__companionTest.utterances.length === 2);
  assert.deepEqual(await page.evaluate(() => window.__companionTest.utterances.map(({ kind, caption, voice, source }) => ({ kind, caption, voice, source: source.kind }))),
    [{ kind: 'thought', caption: 'Хм…', voice: false, source: 'thought' },
      { kind: 'speech', caption: 'Защита +3, вес +2.', voice: false, source: 'reply' }]);
  const request = await page.evaluate(() => window.__companionTest.requests[0]);
  assert.equal(request.images.length, 2);
  assert.equal(request.return_to_overlay, true);
  assert.deepEqual(errors, []);
});

async function enableCaptions(page) {
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await page.getByRole('button', { name: 'Реплики', exact: true }).click();
  await page.getByRole('button', { name: 'Реплики', exact: true, pressed: true }).waitFor();
  await page.getByRole('button', { name: 'Закрыть настройки приложения', exact: true }).click();
}

async function completeProjectedReply(page, count) {
  await crop(page, fixture('card-a.png'));
  await crop(page, fixture('card-b.png'));
  await page.getByRole('textbox', { name: 'Сообщение' }).fill('Сравни подтверждённые фрагменты.');
  await page.getByRole('button', { name: 'Спросить и вернуться к героине' }).click();
  await sendFragments(page);
  await page.waitForFunction((expected) => window.__companionTest.requests.length === expected, count);
  await page.evaluate(() => window.__companionTest.releaseFirst());
  await page.evaluate(() => window.__companionTest.releaseLast());
  await page.waitForFunction((expected) => window.__companionTest.utterances.filter(({ source }) => source.kind === 'reply').length === expected, count);
}

test('a saved win leaves the requested reply and its deadline intact without a delayed gesture', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true, motion: true, controlledClock: true });
  await enableCaptions(page);
  await completeProjectedReply(page, 1);
  const before = await page.evaluate(() => ({
    id: window.__companionTest.utterances.at(-1).utteranceId,
    priorDismissals: window.__companionTest.dismissedUtterances.length,
    serial: window.__companionTest.overlay.animation.serial,
  }));
  await page.evaluate(() => window.__companionTest.emit('companion://desktop-action', { action: 'victory' }));
  await page.waitForFunction(() => window.__companionTest.acceptedScenes.size === 1);
  await page.clock.fastForward(500);
  const after = await page.evaluate(() => ({
    published: window.__companionTest.utterances.map(({ source }) => source.kind),
    dismissals: window.__companionTest.dismissedUtterances.length,
    serial: window.__companionTest.overlay.animation.serial,
    walkingSuspended: window.__companionTest.overlay.walk.busy,
  }));
  assert.deepEqual(after, { published: ['reply'], dismissals: before.priorDismissals, serial: before.serial, walkingSuspended: true });
  await page.clock.fastForward(5500);
  assert.deepEqual(await page.evaluate(() => window.__companionTest.dismissedUtterances), [before.id]);
  assert.equal(await page.evaluate(() => window.__companionTest.utterances.length), 1);
  assert.equal(await page.getByRole('button', { name: 'Ответ готов', exact: true }).count(), 0);
  assert.deepEqual(errors, []);
});

test('a refused, failed or never painted native reply leaves an answer indicator without taking focus', { timeout: 45_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true, motion: true, controlledClock: true });
  await enableCaptions(page);
  const variants = ['refused', 'error', 'rejected', 'unpainted'];
  for (const [index, result] of variants.entries()) {
    await page.evaluate((value) => window.__companionTest.captionResult(value), result);
    await completeProjectedReply(page, index + 1);
    if (result === 'unpainted') await page.clock.fastForward(5800);
    await page.getByRole('button', { name: 'Ответ готов', exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => [window.__companionTest.windowMode, window.__companionTest.overlay.reply_ready]), ['observe', true]);
    await page.evaluate(() => window.__companionTest.emit('companion://desktop-action', { action: 'open_reply' }));
    await page.waitForFunction(() => window.__companionTest.windowMode === 'panel' && !window.__companionTest.overlay.reply_ready);
    await page.getByRole('button', { name: 'Ответ готов', exact: true }).waitFor({ state: 'detached' });
  }
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), variants.length);
  assert.deepEqual(errors, []);
});

test('cancellation before the thought and 65 seconds of silence produce no repeated captions', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true, motion: true, controlledClock: true });
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await page.getByRole('button', { name: 'Реплики', exact: true }).click();
  await page.getByRole('button', { name: 'Реплики', exact: true, pressed: true }).waitFor();
  await page.getByRole('button', { name: 'Закрыть настройки приложения', exact: true }).click();
  await page.evaluate(() => {
    let visible = false;
    window.__companionTest.thoughtsSeen = 0;
    new MutationObserver(() => {
      const current = Boolean(document.querySelector('.stage-utterance--thought'));
      if (current && !visible) window.__companionTest.thoughtsSeen++;
      visible = current;
    }).observe(document.querySelector('.stage'), { childList: true, subtree: true });
  });
  const draft = page.getByRole('textbox', { name: 'Сообщение' });
  const stop = page.getByRole('button', { name: 'Остановить', exact: true });
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 100);
  await draft.fill('Ждать и отменить');
  await draft.press('Enter');
  await stop.waitFor();
  await page.clock.fastForward(11_750);
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(await page.evaluate(() => window.__companionTest.thoughtsSeen), 0);
  await stop.click({ force: true });
  await page.getByText('Ответ остановлен.').waitFor();
  await page.clock.fastForward(1000);
  assert.equal(await page.evaluate(() => window.__companionTest.thoughtsSeen), 0);

  await draft.press('Enter');
  await stop.waitFor();
  await page.clock.fastForward(12_100);
  await page.locator('.stage-utterance--thought').waitFor();
  await page.clock.fastForward(52_900);
  await page.locator('.stage-utterance').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.__companionTest.thoughtsSeen), 1);
  assert.equal(await stop.isEnabled(), true);
  await stop.click({ force: true });
  await page.getByText('Ответ остановлен.').waitFor();
  assert.deepEqual(errors, []);
});

test('client stops before the first fragment and excludes the stopped pair on retry', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t);
  const question = page.getByRole('textbox', { name: 'Сообщение' });
  await question.fill('Ждать и отменить');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await page.getByText('Ожидаю первый фрагмент…').waitFor();
  await page.getByRole('button', { name: 'Остановить' }).click();
  await page.getByText('Ответ остановлен.').waitFor();
  assert.equal(await question.inputValue(), 'Ждать и отменить');
  await question.fill('Текстовый вопрос');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await page.getByText('Защита +3, вес +2.', { exact: true }).waitFor();
  const request = await page.evaluate(() => window.__companionTest.requests.at(-1));
  assert.deepEqual(request.messages, [{ role: 'user', content: 'Текстовый вопрос' }]);
  assert.deepEqual(request.images, []);
  await question.fill('Прервать поток');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await page.getByText('Первый фрагмент', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Остановить' }).click();
  await page.getByText('Ответ прерван').waitFor();
  assert.equal(await page.getByText('Устаревший фрагмент', { exact: true }).count(), 0);
  assert.deepEqual(errors, []);
});

test('observation shows only the transparent avatar and unmounts it when hidden', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/overlay.html');
  const avatar = page.locator('.avatar__portrait[alt="Мира"]');
  await avatar.waitFor();
  await checkBundledPortrait(page, 'Мира', /\/mira(?:-[^/]+)?\.png$/, 'image/png');
  await page.waitForFunction(() => window.__companionTest.overlayReady);
  assert.equal(await page.locator('.overlay-stage').evaluate((node) => getComputedStyle(node).transform), 'none');
  assert.equal(await page.locator('header, button, [role=status], canvas').count(), 0);
  assert.equal(await page.getByText('Текст только для панели').count(), 0);
  assert.deepEqual(await page.locator('html, body, #app, .overlay, .overlay-stage').evaluateAll(
    (elements) => elements.map((element) => getComputedStyle(element).backgroundColor)),
  Array(5).fill('rgba(0, 0, 0, 0)'));
  assert.equal(await page.locator('.overlay').evaluate((element) => element.inert), true);
  await page.evaluate(() => window.__companionTest.emit('companion://mode', { mode: 'hidden', interactive: false }));
  await avatar.waitFor({ state: 'detached' });
  await page.evaluate(() => window.__companionTest.emit('companion://mode', { mode: 'observe', interactive: true }));
  await avatar.waitFor();
  assert.deepEqual(errors, []);
});

async function idleFixture(t, settings = {}) {
  const app = await browserFixture(t, '/overlay.html', {
    overlayWalk: true, controlledClock: true, idleRandom: true, modelAvailable: false, ...settings,
  });
  const { page } = app;
  await page.waitForFunction(() => window.__companionTest.overlayReady
    && window.__companionTest.walking.rendered.some(({ mask }) => mask?.length));
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 100);
  await page.evaluate(() => {
    const { walking } = window.__companionTest;
    const base = walking.rendered.findLast(({ baseOffset }) => baseOffset).baseOffset;
    // Leave room for a short leftward trip into the next sector.
    walking.origin.x = 1070 - base.x;
  });
  return app;
}

async function publishInterest(page, changes) {
  await page.evaluate((changes) => {
    const app = window.__companionTest;
    const next = structuredClone(app.overlay);
    Object.assign(next.walk, changes);
    app.overlay = next;
    app.emit('companion://overlay', next);
  }, changes);
}

async function chooseAtIdle(page, roll, followingRolls = []) {
  const untilIdle = await page.evaluate(({ roll, followingRolls }) => {
    const { walking } = window.__companionTest;
    walking.roll = roll;
    walking.rolls = followingRolls.length ? [roll, ...followingRolls] : [];
    return walking.idleDeadline - performance.now();
  }, { roll, followingRolls });
  assert.ok(untilIdle >= 0, 'No quiet interval was scheduled.');
  if (untilIdle > 100) await page.clock.fastForward(untilIdle - 100);
  await page.clock.runFor(250);
}

const currentMotion = (page) => page.evaluate(() => {
  const clip = document.querySelector('.avatar canvas')?.dataset;
  const { walking } = window.__companionTest;
  return { action: clip?.action, variant: clip?.variant, route: walking.begun[0], x: walking.origin.x };
});

async function advanceMotion(page, condition, budget = 2200) {
  let value = await currentMotion(page);
  for (let elapsed = 0; elapsed < budget && !condition(value); elapsed += 50) {
    await page.clock.runFor(50);
    // The animation clock advances independently of asset reads and decoding.
    await sleep(10);
    value = await currentMotion(page);
  }
  return value;
}

async function observeIdleMotion(page, condition) {
  let value = await currentMotion(page);
  for (let attempt = 0; attempt < 4 && !condition(value); attempt++) {
    if (!await page.evaluate(() => window.__companionTest.walking.idleDeadline >= performance.now())) break;
    await chooseAtIdle(page, 0.99);
    value = await advanceMotion(page, condition);
  }
  return value;
}

test('R3 duplicate overlay state and position-only resize keep an autonomous route', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await idleFixture(t);
  await publishInterest(page, { initiative: 'event', tone: 'balanced', walk_auto: true });
  const started = await observeIdleMotion(page, ({ action, route }) => Boolean(route && action === 'walk'));
  assert.ok(started.route, 'Autonomous route did not start.');
  assert.equal(started.route.guardCursor, true);
  assert.equal(started.action, 'walk');
  await page.evaluate(() => {
    const app = window.__companionTest;
    for (let count = 0; count < 3; count++) app.emit('companion://overlay', structuredClone(app.overlay));
    window.dispatchEvent(new Event('resize'));
  });
  const moved = await advanceMotion(page, ({ x }) => x < started.x - 12);
  assert.ok(moved.x < started.x - 12);
  assert.equal(await page.evaluate(() => window.__companionTest.walking.ended.length), 0);
  await page.clock.runFor(3800);
  const { position, ...result } = await page.evaluate(() => {
    const { walking, overlay, requests } = window.__companionTest;
    return { position: walking.origin.x, started: walking.begun.length, ended: walking.ended.length,
      home: overlay.walk.walk_home, requested: requests.length };
  });
  assert.ok(position < started.x);
  assert.deepEqual(result, { started: 1, ended: 1, home: null, requested: 0 });
  assert.deepEqual(errors, []);
});

test('R3 idle plans respect permissions and ignore legacy movement commands', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await idleFixture(t);
  const initial = (await currentMotion(page)).x;
  const assertResting = async () => {
    const { action, route, x } = await currentMotion(page);
    assert.deepEqual({ action, route, x }, { action: 'idle', route: undefined, x: initial });
  };
  await publishInterest(page, { initiative: 'event', tone: 'balanced', busy: true, walk_auto: true, idle_activities: true });
  await page.clock.fastForward(60_000);
  await assertResting();
  await publishInterest(page, { busy: false });
  await page.evaluate(() => {
    const app = window.__companionTest;
    for (const action of ['walk', 'home', 'inspect', 'corner']) app.emit('companion://walk', { action });
  });
  await page.clock.runFor(250);
  await assertResting();
  await page.clock.runFor(1000);
  await assertResting();

  const routeDrawn = await observeIdleMotion(page, ({ action, route }) => Boolean(route && action === 'walk'));
  assert.ok(routeDrawn.route, 'Autonomous route did not start.');
  await page.evaluate(() => { window.__companionTest.walking.roll = 0; });
  await publishInterest(page, { walk_auto: false });
  await page.clock.runFor(100);
  const stopped = await currentMotion(page);
  assert.equal(await page.evaluate((id) =>
    window.__companionTest.walking.ended.some(({ routeId }) => routeId === id), routeDrawn.route.routeId), true);
  assert.equal(stopped.action, 'idle');
  await publishInterest(page, { walk_auto: true });
  await page.clock.runFor(1000);
  assert.equal(await page.evaluate(() => window.__companionTest.walking.begun.length), 1);
  assert.equal((await currentMotion(page)).x, stopped.x);
  assert.deepEqual(errors, []);
});

test('an autonomous glance precedes a short route and a stationary activity', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await idleFixture(t);
  await publishInterest(page, { initiative: 'event', tone: 'calm', walk_auto: true, idle_activities: true });
  const glance = await observeIdleMotion(page, ({ action }) => action === 'look');
  assert.equal(glance.action, 'look');
  assert.equal(glance.route, undefined);
  await advanceMotion(page, ({ action }) => action === 'idle');
  const routeDrawn = await observeIdleMotion(page, ({ action, route }) => Boolean(route && action === 'walk'));
  assert.ok(routeDrawn.route);
  assert.equal(routeDrawn.route.guardCursor, true);
  const interest = await advanceMotion(page, ({ action }) => action === 'activity', 4500);
  assert.equal(interest.variant, 'book');
  const settled = await page.evaluate(() => {
    const app = window.__companionTest;
    return { position: app.walking.origin, home: app.overlay.walk.walk_home,
      ended: app.walking.ended.length, requested: app.requests.length };
  });
  assert.equal(settled.ended, 1);
  assert.equal(settled.home, null);
  assert.equal(settled.requested, 0);
  await publishInterest(page, { busy: true });
  await page.clock.runFor(200);
  assert.equal((await currentMotion(page)).action, 'idle');
  assert.deepEqual(await page.evaluate(() => window.__companionTest.walking.origin), settled.position);
  assert.deepEqual(errors, []);
});

test('W02 and W03 require native admission for the displayed full view before starting a walk', { timeout: 35_000 }, async (t) => {
  for (const [overlayLook, overlayFraming, admittedLooks, allowed] of [
    ['yoruichi', 'full', ['storm'], false],
    ['yoruichi', 'full', ['yoruichi'], true],
    ['yoruichi', 'torso', ['yoruichi'], false],
  ]) {
    const { page, errors } = await idleFixture(t, { overlayLook, overlayFraming, admittedLooks });
    await publishInterest(page, { initiative: 'event', tone: 'balanced', walk_auto: true });
    if (allowed) await observeIdleMotion(page, ({ route }) => Boolean(route));
    else {
      await page.clock.fastForward(25_000);
      await page.clock.runFor(2500);
    }
    const begun = await page.evaluate(() => window.__companionTest.walking.begun);
    assert.equal(begun.length, allowed ? 1 : 0, [overlayLook, overlayFraming, admittedLooks].join('/'));
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('Summer can walk from the lower right on a wide work area after settings close', { timeout: 25_000 }, async (t) => {
  const { page, errors } = await idleFixture(t, { overlayLook: 'yoruichi', admittedLooks: ['yoruichi'] });
  await page.evaluate(() => {
    const app = window.__companionTest;
    app.walking.work = { x: 0, y: 0, width: 5120, height: 1440 };
    app.walking.origin = { x: 5120 - innerWidth - 20, y: 1440 - innerHeight - 64 };
  });
  await publishInterest(page, { initiative: 'rare', tone: 'balanced', walk_auto: true, busy: true });
  await publishInterest(page, { busy: false });
  await page.evaluate(() => window.__companionTest.emit('companion://walk', { action: 'suspend' }));
  await page.clock.runFor(1000);
  await publishInterest(page, { busy: true, speech_busy: false });
  await page.evaluate(() => window.__companionTest.emit('companion://walk', { action: 'pause_actions' }));
  await page.clock.runFor(3500);
  assert.equal((await currentMotion(page)).route, undefined);
  await publishInterest(page, { busy: false });
  // The due glance can start on a retry shorter than the idle timer probe.
  await advanceMotion(page, ({ action }) => action === 'look');
  await advanceMotion(page, ({ action }) => action === 'idle');
  const walk = await observeIdleMotion(page, ({ action, route }) => Boolean(route && action === 'walk'));
  assert.equal(walk.action, 'walk');
  assert.equal(walk.route?.guardCursor, true);
  assert.ok(walk.route.limits.minX < walk.x);
  assert.deepEqual(errors, []);
});

test('all nine Yoruichi views show a local activity without requesting a model', { timeout: 70_000 }, async (t) => {
  for (const overlayLook of ['storm', 'yoruichi', 'yoruichi_cat']) {
    for (const overlayFraming of ['head', 'torso', 'full']) {
      const { page, errors } = await idleFixture(t, { overlayLook, overlayFraming });
      await page.evaluate(() => {
        const app = window.__companionTest;
        app.life = [];
        const overlay = document.querySelector('.overlay');
        new MutationObserver(() => {
          if (overlay.dataset.lifeState === 'shown') app.life.push(overlay.dataset.lifeAction);
        }).observe(overlay, { attributes: true, attributeFilter: ['data-life-state'] });
      });
      await publishInterest(page, { initiative: 'event', tone: 'balanced', idle_activities: true, mood: 'low' });
      const action = overlayFraming === 'full' ? /^(activity|sit|life)$/ : /^(think\.(compare|reflect)|life)$/;
      const shown = await observeIdleMotion(page, ({ action: visible }) => action.test(visible));
      assert.match(shown.action, action, `${overlayLook}/${overlayFraming}`);
      for (let elapsed = 0; elapsed < 400; elapsed += 25) {
        if (await page.evaluate(() => window.__companionTest.life.length >= 2)) break;
        await page.clock.runFor(25);
        await sleep(10);
      }
      const result = await page.evaluate(() => {
        const { life, requests, walking } = window.__companionTest;
        return { life, requests: requests.length, moves: walking.begun.length };
      });
      assert.equal(result.life[0], 'look');
      assert.match(result.life[1] ?? '', overlayFraming === 'full' ? /^(activity|sit|life)\./ : /^(think\.|life\.solo$)/,
        `${overlayLook}/${overlayFraming} needs an exposure visibly different from the still frame`);
      assert.equal(result.requests, 0);
      assert.equal(result.moves, 0);
      assert.deepEqual(errors, []);
      await page.close();
    }
  }
});

test('a passive actions strip preserves a pose until an activity permission is revoked', { timeout: 22_000 }, async (t) => {
  for (const patch of [{ initiative: 'off' }, { idle_activities: false }, { reduced: true }]) {
    const { page, errors } = await idleFixture(t, { overlayFraming: 'torso' });
    await publishInterest(page, { initiative: 'event', tone: 'balanced', idle_activities: true });
    const activity = await observeIdleMotion(page, ({ action }) => action?.startsWith('think.'));
    assert.match(activity.action, /^think\./);
    await publishInterest(page, { busy: true, speech_busy: false });
    await page.evaluate(() => window.__companionTest.emit('companion://walk', { action: 'pause_actions' }));
    await page.clock.runFor(64);
    assert.equal((await currentMotion(page)).action, activity.action);
    await publishInterest(page, patch);
    await page.clock.runFor(64);
    assert.equal((await currentMotion(page)).action, 'idle');
    assert.equal(await page.locator('.overlay').getAttribute('data-life-state'), 'cancelled');
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('a new obstacle cancels the visible route in the desktop life diagnostics', { timeout: 25_000 }, async (t) => {
  const { page, errors } = await idleFixture(t);
  await publishInterest(page, { initiative: 'event', tone: 'balanced', walk_auto: true });
  const walk = await observeIdleMotion(page, ({ action, route }) => Boolean(route && action === 'walk'));
  await advanceMotion(page, ({ x }) => x < walk.x - 12);
  assert.equal(await page.locator('.overlay').getAttribute('data-life-state'), 'shown');
  await publishInterest(page, { walk_obstacles: [{ monitor: 'fixture', x: 0, y: 0, width: 1600, height: 940 }] });
  await page.clock.runFor(250);
  assert.equal(await page.locator('.overlay').getAttribute('data-life-action'), 'walk');
  assert.equal(await page.locator('.overlay').getAttribute('data-life-state'), 'cancelled');
  assert.equal(await page.evaluate(() => window.__companionTest.walking.ended.length), 1);
  assert.deepEqual(errors, []);
});

test('I05 and I06 a pinned or unapproved look chooses an activity without moving', { timeout: 35_000 }, async (t) => {
  for (const [overlayLook, pinned, variant] of [
    ['storm', true, 'book'],
    ['yoruichi', false, 'book'],
    ['yoruichi_cat', false, 'yarn'],
  ]) {
    const { page, errors } = await idleFixture(t, { overlayLook });
    const origin = (await currentMotion(page)).x;
    await publishInterest(page, { initiative: 'event', tone: 'balanced', walk_auto: true,
      walk_pinned: pinned, idle_activities: true });
    const interest = await observeIdleMotion(page, ({ action }) => action === 'activity');
    assert.equal(interest.variant, variant, overlayLook);
    assert.equal(interest.x, origin);
    assert.deepEqual(await page.evaluate(() => window.__companionTest.walking.begun), []);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('pinned activities use the weighted choice on the first eligible idle tick', { timeout: 20_000 }, async (t) => {
  const { page, errors } = await idleFixture(t);
  const initial = await currentMotion(page);
  await publishInterest(page, { initiative: 'rare', tone: 'balanced', walk_auto: true,
    walk_pinned: true, idle_activities: true, idle_sleep: true });
  const motion = await observeIdleMotion(page, ({ action }) => action === 'activity' || action === 'sleep');
  assert.ok(['activity', 'sleep'].includes(motion.action));
  assert.equal(motion.x, initial.x);
  assert.deepEqual(await page.evaluate(() => window.__companionTest.walking.begun), []);
  assert.deepEqual(errors, []);
});

test('Storm uses the native client size for face, base and speech in both overlay modes', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/overlay.html', { overlayWalk: true });
  await page.waitForFunction(() => window.__companionTest.overlayReady && window.__companionTest.walking.speech,
    null, { timeout: 5000 });
  for (const mode of ['desktop', 'observe']) {
    for (const scale of [0.5, 1, 1.5, 2]) {
      const height = 360 * scale;
      await page.setViewportSize({ width: 300 * scale, height });
      await page.evaluate(({ mode, scale }) => {
        const app = window.__companionTest;
        app.emit('companion://mode', { mode, interactive: mode === 'desktop' });
        app.emit('companion://overlay', { ...structuredClone(app.overlay), mode, scale });
      }, { mode, scale });
      await page.waitForFunction(({ mode, height }) => {
        const overlay = document.querySelector('.overlay');
        const { speech: anchor, rendered } = window.__companionTest.walking;
        const canvas = overlay?.querySelector('canvas');
        const base = rendered.at(-1)?.baseOffset;
        return overlay?.classList.contains('overlay--desktop') === (mode === 'desktop')
          && canvas?.getBoundingClientRect().height === height
          && Math.abs(anchor?.face?.y - height * 191 / 960) < height * 0.03
          && (mode !== 'desktop' || (base?.y > height * 0.95 && base.y <= height));
      }, { mode, height }, { timeout: 5000 });
      const { bottom, base, face, faceBounds } = await page.evaluate(() => {
        const app = window.__companionTest;
        return { bottom: document.querySelector('.avatar canvas').getBoundingClientRect().bottom,
          base: app.walking.rendered.at(-1)?.baseOffset, face: app.walking.speech.face, faceBounds: app.walking.speech.faceBounds };
      });
      assert.equal(bottom, height);
      assert.ok(face.x >= 0 && face.x <= 300 * scale);
      assert.ok(faceBounds?.width > 0 && faceBounds.height > 0);
      assert.ok(face.x >= faceBounds.x && face.x <= faceBounds.x + faceBounds.width);
      assert.ok(face.y >= faceBounds.y && face.y <= faceBounds.y + faceBounds.height);
      if (mode === 'desktop') assert.ok(base.y <= height && base.y > height * 0.95);
    }
  }
  assert.deepEqual(errors, []);
});

test('a static overlay resends geometry after native invalidation and retries a pinned restore', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/overlay.html', { overlayWalk: true, reducedMotion: 'reduce' });
  await page.waitForFunction(() => window.__companionTest.walking.rendered.some(({ mask }) => mask?.length)
    && window.__companionTest.walking.speech?.faceBounds);
  const versions = await page.evaluate(() => {
    const app = window.__companionTest;
    const next = structuredClone(app.overlay);
    next.scale = 2;
    next.revision = 8;
    next.walk.walk_pinned = true;
    next.walk.walk_home = { x: 900, y: 700, monitor: 'fixture' };
    next.walk.pinned_anchor = { x: 750, y: 750, monitor: 'fixture' };
    app.walking.failedRestores = 1;
    app.emit('companion://overlay', next);
    return app.walking.rendered.length;
  });
  await page.waitForFunction((previous) => {
    const { walking } = window.__companionTest;
    return walking.speech?.revision === 8 && walking.rendered.length > previous && walking.restores.length === 2;
  }, versions);
  const { origin, restores } = await page.evaluate(() => window.__companionTest.walking);
  assert.deepEqual(restores[0], restores[1]);
  assert.equal(origin.x + restores[1].baseOffset.x, 750);
  assert.equal(origin.y + restores[1].baseOffset.y, 750);
  await page.evaluate(() => window.__companionTest.emit('companion://mode', {
    mode: 'desktop', interactive: true, revision: 8,
  }));
  const updated = await page.evaluate(() => window.__companionTest.walking);
  assert.deepEqual(updated.restores, restores);
  assert.ok(updated.rendered.at(-1).mask.length);
  assert.deepEqual(errors, []);
});

test('all 72 look, framing, size and overlay mode combinations publish bounded geometry', { timeout: 60_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/overlay.html', { overlayWalk: true, reducedMotion: 'reduce' });
  await page.waitForFunction(() => window.__companionTest.walking.speech);
  let revision = 0;
  for (const mode of ['desktop', 'observe']) {
    for (const look of ['storm', 'yoruichi', 'yoruichi_cat']) {
      for (const framing of ['head', 'torso', 'full']) {
        for (const scale of [0.5, 1, 1.5, 2]) {
          const sample = { mode, look, framing, scale, revision: ++revision };
          await page.setViewportSize({ width: 300 * scale, height: 360 * scale });
          const previous = await page.evaluate(({ mode, look, framing, scale, revision }) => {
            const app = window.__companionTest;
            const next = structuredClone(app.overlay);
            Object.assign(next, { mode, scale, revision });
            Object.assign(next.avatar, { look, framing });
            app.emit('companion://mode', { mode, interactive: mode === 'desktop', revision });
            app.emit('companion://overlay', next);
            return app.walking.rendered.length;
          }, sample);
          await page.waitForFunction(({ previous, mode, framing, revision }) => {
            const { walking } = window.__companionTest;
            const anchor = walking.speech;
            const rect = anchor?.faceBounds;
            const portrait = document.querySelector('.avatar__portrait');
            const matches = portrait instanceof HTMLImageElement && portrait.complete && portrait.naturalWidth > 0
              && portrait.closest('.avatar')?.dataset.framing === framing
              && Boolean(portrait.closest('.overlay[inert]')) === (mode === 'observe');
            if (!matches || anchor?.revision !== revision || !rect || rect.width <= 0 || rect.height <= 0) return false;
            if (rect.x < 0 || rect.y < 0 || rect.x + rect.width > innerWidth + 1 || rect.y + rect.height > innerHeight + 1) return false;
            if (mode === 'observe') return true;
            const frame = walking.rendered.at(-1);
            return walking.rendered.length > previous && frame?.mask?.length && frame.baseOffset.y <= innerHeight + 1;
          }, { ...sample, previous }, { timeout: 3000 }).catch((error) => {
            throw new Error(`Overlay geometry for ${JSON.stringify(sample)}`, { cause: error });
          });
        }
      }
    }
  }
  assert.equal(revision, 72);
  assert.deepEqual(errors, []);
});

test('the overlay clears a painted talk pose when the neutral PNG is still decoding', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/overlay.html', { overlayWalk: true });
  await page.waitForFunction(() => window.__companionTest.overlayReady);
  const { promise: decoded, resolve: release } = Promise.withResolvers();
  const { view } = await packagedView('yoruichi_cat', 'full');
  const delayed = [...new Set([view.still, ...artworkPaths(view.clips.filter(({ action }) => action === 'idle'))])].map((path) => {
    const file = path.split('/').at(-1);
    return { file, prefix: file.slice(0, -extname(file).length), extension: extname(file) };
  });
  await page.route((url) => {
    const name = decodeURIComponent(url.pathname.split('/').at(-1));
    return delayed.some(({ file, prefix, extension }) => name === file || name.startsWith(`${prefix}-`) && name.endsWith(extension));
  }, async (route) => {
    await decoded;
    await route.continue();
  });
  const draw = (action, serial) => page.evaluate(async ({ action, serial }) => {
    const app = window.__companionTest;
    const animation = { epoch: 5, serial, clip: action, action, phase: 'hold', cue: 'none',
      requestId: action === 'talk' ? 'simulated-audio' : null, stampMs: performance.timeOrigin + performance.now() };
    app.emit('companion://overlay', { ...app.overlay, avatar: { ...app.overlay.avatar, look: 'yoruichi_cat' }, animation });
    if (action !== 'idle') return;
    await new Promise(requestAnimationFrame);
    const canvas = document.querySelector('.avatar canvas');
    return { action: canvas.dataset.action, visiblePixels: canvas.getContext('2d')
      .getImageData(0, 0, canvas.width, canvas.height).data.some((value, index) => index % 4 === 3 && value >= 16) };
  }, { action, serial });
  try {
    await draw('talk', 2);
    await page.waitForFunction(() => {
      const canvas = document.querySelector('.avatar canvas[data-action="talk"]');
      if (canvas?.height !== 736) return false;
      return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some(
        (value, index) => index % 4 === 3 && value >= 16);
    });
    assert.deepEqual(await draw('idle', 3), { action: 'still', visiblePixels: false });
  } finally { release(); }
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.avatar canvas[data-action="idle"]');
    return canvas?.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some(
      (value, index) => index % 4 === 3 && value >= 16);
  });
  assert.deepEqual(errors, []);
});

test('2D Atelier avatar loads real animated assets for greetings and chat', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { motion: true });
  const idle = /\/idle(?:-[^/]+)?\.webp$/;
  await checkBundledPortrait(page, 'Ника', idle, 'image/webp');
  await page.getByRole('button', { name: 'Поздороваться', exact: true }).click();
  await checkBundledPortrait(page, 'Ника', /\/wave(?:-[^/]+)?\.webp$/, 'image/webp');
  await checkBundledPortrait(page, 'Ника', idle, 'image/webp');
  await page.getByRole('textbox', { name: 'Сообщение' }).fill('Ждать и отменить');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await checkBundledPortrait(page, 'Ника', /\/think(?:-[^/]+)?\.webp$/, 'image/webp');
  assert.equal(await page.locator('.avatar__cue').count(), 0);
  await page.getByRole('button', { name: 'Остановить' }).click();
  await checkBundledPortrait(page, 'Ника', idle, 'image/webp');
  assert.deepEqual(errors, []);
});

test('2D Atelier avatar follows the system motion preference', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { motion: true, reducedMotion: 'reduce' });
  await checkBundledPortrait(page, 'Ника', /\/nika(?:-[^/]+)?\.png$/, 'image/png');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await checkBundledPortrait(page, 'Ника', /\/idle(?:-[^/]+)?\.webp$/, 'image/webp');
  assert.deepEqual(errors, []);
});

test('Atelier looks keep their profile identity, chat and legacy settings while rendering 2D', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t);
  const cast = page.getByRole('navigation', { name: 'Выбор героини' });
  const castNames = await cast.getByRole('button').allTextContents();
  assert.deepEqual(castNames.map((name) => name.trim()), ['Ника', 'Рин', 'Мира', 'Йоруичи', 'Блэр']);

  const openLook = async (value) => {
    await page.getByRole('button', { name: 'Настроить', exact: true }).click();
    await page.getByRole('combobox', { name: 'Облик' }).selectOption(value);
  };
  const save = async () => {
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await page.getByRole('heading', { name: 'Настройки героини' }).waitFor({ state: 'hidden' });
  };
  const send = async (question) => {
    await page.getByRole('textbox', { name: 'Сообщение' }).fill(question);
    await page.getByRole('button', { name: 'Отправить' }).click();
    await page.getByText('Защита +3, вес +2.', { exact: true }).waitFor();
  };
  await cast.getByRole('button', { name: 'Йоруичи', exact: true }).click();
  await checkBundledPortrait(page, 'Йоруичи', /\/still(?:-[^/]+)?\.png$/, 'image/png');
  await openLook('storm');
  await checkBundledPortrait(page, 'Йоруичи', /\/still(?:-[^/]+)?\.png$/, 'image/png');
  assert.equal(await page.getByRole('button', { name: '3D', exact: true }).count(), 0);
  assert.equal(await page.locator('.stage canvas').count(), 0);
  await save();

  await openLook('yoruichi_cat');
  await save();
  await checkBundledPortrait(page, 'Йоруичи', /\/still(?:-[^/]+)?\.png$/, 'image/png');
  await page.waitForFunction(() => {
    const snapshot = window.__companionTest.overlay;
    return snapshot.avatar.id === 'yoruichi' && snapshot.avatar.look === 'yoruichi_cat';
  });
  await send('Тактический вопрос Йоруичи');

  await cast.getByRole('button', { name: 'Блэр', exact: true }).click();
  await checkBundledPortrait(page, 'Блэр', /\/blair(?:-[^/]+)?\.png$/, 'image/png');
  assert.equal(await page.getByText('Тактический вопрос Йоруичи').count(), 0);
  await openLook('blair_cat');
  await save();
  await checkBundledPortrait(page, 'Блэр', /\/blair_cat(?:-[^/]+)?\.png$/, 'image/png');
  await send('Вопрос Блэр');

  await cast.getByRole('button', { name: 'Йоруичи', exact: true }).click();
  await page.getByText('Тактический вопрос Йоруичи', { exact: true }).waitFor();
  assert.equal(await page.getByText('Вопрос Блэр', { exact: true }).count(), 0);
  await openLook('yoruichi');
  await save();

  const observed = await page.evaluate(() => {
    const { profiles, requests } = window.__companionTest;
    return {
      characters: requests.map(({ character }) => character),
      looks: profiles.filter(({ id }) => id === 'yoruichi' || id === 'blair').map(({ look, view }) => ({ look, view })),
    };
  });
  assert.deepEqual(observed, {
    characters: ['yoruichi', 'blair'],
    looks: [{ look: 'yoruichi', view: '3d' }, { look: 'blair_cat', view: '2d' }],
  });
  assert.deepEqual(errors, []);
});

test('Storm focus shows one heroine and changes framing in an active silent stream', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { motion: true, stormFocus: true });
  page.setDefaultTimeout(8_000);
  const cast = page.getByRole('navigation', { name: 'Выбор героини' });
  assert.deepEqual((await cast.getByRole('button').allTextContents()).map((value) => value.trim()), ['Йоруичи']);
  const framing = page.getByLabel('Крупность персонажа', { exact: true });
  const canvas = page.locator('.stage canvas[aria-label="Йоруичи"]');
  const publishFirst = async () => page.evaluate(() => new Promise((resolve) => {
    const started = performance.now();
    const observer = new MutationObserver(() => {
      const current = document.querySelector('.exchange:last-child .assistant-message p');
      if (current?.textContent !== 'Текст пришёл во время размышления.') return;
      observer.disconnect();
      resolve(performance.now() - started);
    });
    observer.observe(document.querySelector('.thread'), { subtree: true, childList: true, characterData: true });
    window.__companionTest.releaseFirst();
  }));
  await canvas.waitFor();
  await framing.selectOption('head');
  await page.waitForFunction(() => {
    const surface = document.querySelector('.stage canvas');
    const paint = surface?.getContext('2d');
    return surface?.width === 448 && paint?.getImageData(224, 224, 1, 1).data[3] >= 16;
  });
  await page.getByLabel('Тема', { exact: true }).selectOption('compare');
  const question = page.getByRole('textbox', { name: 'Сообщение' });
  await question.fill('Проверить смену крупности');
  await question.press('Enter');
  await page.waitForFunction(() => document.querySelector('.stage canvas')?.dataset.action === 'think.compare', null, { timeout: 10_000 });
  await framing.selectOption('full');
  await page.waitForFunction(() => {
    const surface = document.querySelector('.stage canvas');
    const paint = surface?.getContext('2d');
    return surface?.width === 512 && surface.height === 960 && surface.dataset.action === 'think.compare'
      && paint?.getImageData(256, 480, 1, 1).data[3] >= 16;
  });
  const animatedLatency = await publishFirst();
  await page.getByText('Текст пришёл во время размышления.', { exact: true }).waitFor();
  assert.notEqual(await canvas.getAttribute('data-action'), 'talk');
  await page.evaluate(() => window.__companionTest.releaseLast());
  await page.getByText('Текст пришёл во время размышления. Продолжение.', { exact: true }).waitFor();
  await page.waitForFunction(() => {
    const app = window.__companionTest;
    const profile = app.profiles.find(({ id }) => id === 'yoruichi');
    return profile.framing === 'full' && app.overlay.avatar.framing === 'full';
  });
  assert.deepEqual(await page.evaluate(() => {
    const app = window.__companionTest;
    const profile = app.profiles.find(({ id }) => id === 'yoruichi');
    return { selected: app.savedSettings().character, preserved: app.profiles.length, legacy: profile.view,
      requests: app.requests.map(({ character }) => character) };
  }), { selected: 'nika', preserved: 5, legacy: '3d', requests: ['yoruichi'] });

  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await page.getByRole('button', { name: 'Реплики', exact: true }).click();
  await page.getByRole('button', { name: 'Реплики', exact: true, pressed: true }).waitFor();
  await page.getByRole('button', { name: 'Закрыть настройки приложения', exact: true }).click();
  await question.fill('Проверить смену крупности');
  await question.press('Enter');
  await page.waitForFunction(() => window.__companionTest.requests.length === 2);
  const captionLatency = await publishFirst();
  await page.evaluate(() => window.__companionTest.releaseLast());
  await page.waitForFunction(() => document.querySelector('.exchange:last-child .assistant-message p')?.textContent
    === 'Текст пришёл во время размышления. Продолжение.');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await checkBundledPortrait(page, 'Йоруичи', /\/still(?:-[^/]+)?\.png$/, 'image/png', { width: 512, height: 960 });
  await canvas.waitFor({ state: 'detached' });
  await question.fill('Проверить смену крупности');
  await question.press('Enter');
  await page.waitForFunction(() => window.__companionTest.requests.length === 3);
  const stillLatency = await publishFirst();
  await page.evaluate(() => window.__companionTest.releaseLast());
  await page.waitForFunction(() => document.querySelector('.exchange:last-child .assistant-message p')?.textContent
    === 'Текст пришёл во время размышления. Продолжение.');
  t.diagnostic(`Mocked event to visible text: captions off ${animatedLatency.toFixed(1)} ms, on ${captionLatency.toFixed(1)} ms, reduced motion ${stillLatency.toFixed(1)} ms.`);
  assert.equal(await page.locator('.avatar__cue').count(), 0);
  assert.deepEqual(errors, []);
});

test('legacy 2D looks animate with their own clips and keep unverified touch zones disabled', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { motion: true });
  const cast = page.getByRole('navigation', { name: 'Выбор героини' });
  const idle = /\/idle(?:-[^/]+)?\.webp$/;
  const wave = /\/wave(?:-[^/]+)?\.webp$/;
  const urls = new Set();
  for (const [name, look] of [['Блэр', null], ['Блэр', 'blair_cat']]) {
    await cast.getByRole('button', { name, exact: true }).click();
    if (look) {
      await page.getByRole('button', { name: 'Настроить', exact: true }).click();
      await page.getByRole('combobox', { name: 'Облик' }).selectOption(look);
      await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await page.getByRole('heading', { name: 'Настройки героини' }).waitFor({ state: 'hidden' });
    }
    await checkBundledPortrait(page, name, idle, 'image/webp');
    await page.getByRole('button', { name: 'Поздороваться', exact: true }).click();
    await checkBundledPortrait(page, name, wave, 'image/webp');
    urls.add(await page.getByRole('img', { name, exact: true }).getAttribute('src'));
    assert.equal(await page.getByRole('button', { name: 'Касания', exact: true }).count(), 0);
  }
  assert.equal(urls.size, 2);
  assert.deepEqual(errors, []);
});

test('Summer and Cat render animated and static frames in every framing on the same Yoruichi profile', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { motion: true, stormFocus: true });
  const framing = page.getByLabel('Крупность персонажа', { exact: true });
  const painted = (width, height, action) => page.waitForFunction(({ width, height, action }) => {
    const canvas = document.querySelector('.stage canvas[aria-label="Йоруичи"]');
    if (canvas?.width !== width || canvas.height !== height || canvas.dataset.action !== action) return false;
    const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
    for (let index = 3; index < pixels.length; index += 132) if (pixels[index] >= 16) return true;
    return false;
  }, { width, height, action });
  const stills = new Set();
  for (const [look, fullHeight] of [['yoruichi', 960], ['yoruichi_cat', 736]]) {
    await page.getByRole('button', { name: 'Настроить', exact: true }).click();
    await page.getByRole('combobox', { name: 'Облик' }).selectOption(look);
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await page.waitForFunction((id) => window.__companionTest.overlay.avatar.look === id, look);
    for (const [value, width, height] of [['head', 448, 448], ['torso', 576, 512], ['full', 512, fullHeight]]) {
      await framing.selectOption(value);
      await painted(width, height, 'idle');
      if (value === 'full') {
        await page.getByRole('button', { name: 'Поздороваться', exact: true }).click();
        await painted(width, height, 'wave');
      }
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const { url } = await checkBundledPortrait(page, 'Йоруичи', /\/still(?:-[^/]+)?\.png$/, 'image/png', { width, height });
      stills.add(url);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    }
  }
  assert.equal(stills.size, 6);
  assert.deepEqual(await page.evaluate(() => {
    const { profiles, requests } = window.__companionTest;
    const { id, view, score } = profiles.find(({ id }) => id === 'yoruichi');
    return { id, view, score, generations: requests.length };
  }), { id: 'yoruichi', view: '3d', score: 10, generations: 0 });
  assert.deepEqual(errors, []);
});

test('capture ignores a late selected window after hiding and allows a different source next', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { capture: 'chooser' });
  const dialog = page.getByRole('dialog');
  const select = async (label, heading) => {
    await page.getByRole('button', { name: label, exact: true }).click();
    await dialog.getByRole('heading', { name: heading }).waitFor();
    await dialog.getByRole('combobox', { name: 'Источник захвата' }).selectOption('fixture-source');
    await dialog.getByRole('button', { name: 'Снять кадр' }).click();
  };
  await select('Снять окно', 'Выбери окно');
  await page.waitForFunction(() => window.__companionTest.captures.started.length === 1);
  await page.evaluate(() => window.__companionTest.emit('companion://mode', { mode: 'hidden', interactive: false }));
  await page.waitForFunction(() => window.__companionTest.captures.cancelled.length === 1);
  await page.evaluate(() => window.__companionTest.finishCapture());
  await page.waitForFunction(() => window.__companionTest.captures.delivered.length === 1);
  assert.equal(await dialog.count(), 0);
  await page.evaluate(() => window.__companionTest.emit('companion://mode', { mode: 'panel', interactive: false }));
  await select('Снять дисплей', 'Выбери дисплей');
  await dialog.getByRole('heading', { name: 'Выдели фрагмент' }).waitFor();
  await page.getByRole('dialog').getByRole('button', { name: 'Отмена', exact: true }).click();
  const observed = await page.evaluate(() => window.__companionTest.captures);
  assert.deepEqual(observed.sources.map((call) => call.source), ['window', 'display']);
  assert.deepEqual(observed.started.map((call) => call.sourceId), ['fixture-source', 'fixture-source']);
  assert.notEqual(observed.started[0].captureId, observed.started[1].captureId);
  assert.deepEqual(observed.cancelled, observed.started.map((call) => call.captureId));
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  assert.deepEqual(errors, []);
});

test('native preview selects original pixels at fractional DPI and sends only the confirmed crop', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { capture: 'portal' });
  await page.getByRole('button', { name: 'Снять окно', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const image = dialog.getByRole('img', { name: 'Исходное изображение для обрезки' });
  await page.waitForFunction(() => document.querySelector('.crop-image img')?.naturalWidth === 150);
  const area = await image.boundingBox();
  await page.mouse.move(area.x + area.width / 4, area.y + area.height / 3);
  await page.mouse.down();
  await page.mouse.move(area.x + area.width / 2, area.y + 2 * area.height / 3);
  await page.mouse.up();
  await dialog.getByRole('button', { name: 'Предпросмотр фрагмента' }).click();
  const preview = dialog.getByRole('img', { name: 'Фрагмент, который будет приложен к сообщению' });
  await preview.waitFor();
  const cropUrl = await preview.getAttribute('src');
  const rect = await page.evaluate(() => window.__companionTest.captures.crops[0].rect);
  assert.deepEqual(rect, { x: 150, y: 100, width: 150, height: 100 });
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  await dialog.getByRole('button', { name: 'Подтвердить фрагмент' }).click();
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  await page.getByRole('textbox', { name: 'Сообщение' }).fill('Опиши подтверждённую область');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await sendFragments(page);
  await page.getByText('Защита +3, вес +2.', { exact: true }).waitFor();
  const { captures, requests } = await page.evaluate(() => window.__companionTest);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].images, [cropUrl]);
  assert.deepEqual(captures.cancelled, [captures.started[0].captureId]);
  assert.deepEqual(errors, []);
});

test('BM P2 allows an explicit tap through passive strip state and blocks it when the editor opens', { timeout: 25_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/overlay.html', { overlayWalk: true });
  const head = await page.waitForFunction(() => window.__companionTest.walking.speech?.face, null, { timeout: 4000 })
    .then(value => value.jsonValue());
  const portrait = page.locator('.avatar__portrait');
  await page.evaluate(() => {
    const app = window.__companionTest;
    const state = { ...app.overlay, actions_suppressed: false,
      walk: { ...app.overlay.walk, busy: true, speech_busy: false, touch: 'reserved' } };
    app.emit('companion://overlay', state);
  });
  await page.mouse.click(head.x, head.y);
  await page.locator('.avatar__portrait[data-action="look"]').waitFor({ timeout: 4000 });
  await page.evaluate(() => {
    const app = window.__companionTest;
    app.emit('companion://overlay', { ...app.overlay,
      walk: { ...app.overlay.walk, busy: true, speech_busy: true, touch: 'reserved' } });
  });
  await page.locator('.avatar__portrait[data-action="idle"]').waitFor({ timeout: 4000 });
  await page.mouse.click(head.x, head.y);
  await page.mouse.move(head.x, head.y);
  await page.mouse.down();
  await page.mouse.move(head.x + 26, head.y + 21, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(100);
  assert.equal(await portrait.getAttribute('data-action'), 'idle');
  assert.equal(await page.evaluate(() => window.__companionTest.walking.begun.length), 0);

  await page.evaluate(() => {
    const app = window.__companionTest;
    app.emit('companion://overlay', { ...app.overlay, actions_suppressed: false,
      walk: { ...app.overlay.walk, busy: true, speech_busy: false, touch: 'reserved' } });
  });
  await page.mouse.move(head.x, head.y);
  await page.mouse.down();
  await page.mouse.move(head.x + 26, head.y + 21);
  await page.mouse.up();
  await page.waitForFunction(() => window.__companionTest.walking.begun.some(({ kind }) => kind === 'drag'),
    null, { timeout: 4000 });
  assert.deepEqual(errors, []);
});

test('BM P2 turning initiative off revokes cursor attention and discards a late look', { timeout: 20_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/overlay.html', { overlayWalk: true });
  await page.waitForFunction(() => window.__companionTest.walking.speech);
  await page.evaluate(() => {
    const app = window.__companionTest;
    app.emit('companion://overlay', { ...app.overlay, revision: 6,
      walk: { ...app.overlay.walk, attention: true, initiative: 'rare' } });
  });
  const lease = await page.waitForFunction(() => {
    const lease = window.__companionTest.attention.at(-1);
    return lease?.face && !lease.suspended && lease;
  }).then(value => value.jsonValue());
  await page.evaluate((stale) => {
    const app = window.__companionTest;
    app.emit('companion://overlay', { ...app.overlay, revision: 6,
      walk: { ...app.overlay.walk, attention: true, initiative: 'off' } });
    app.emit('companion://cursor-attention', { ...stale, direction: 'right' });
  }, lease);
  await page.waitForFunction((previous) => {
    const current = window.__companionTest.attention.at(-1);
    return current.generation > previous && !current.face;
  }, lease.generation, { timeout: 4000 });
  await page.waitForTimeout(150);
  assert.equal(await page.locator('.avatar__portrait[data-action="look"]').count(), 0);
  assert.deepEqual(errors, []);
});

test('overlay attention paints the exact directed glance and revokes stale events without a walk', { timeout: 45_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/overlay.html', { overlayWalk: true });
  await page.waitForFunction(() => window.__companionTest.overlayReady && window.__companionTest.walking.speech);
  assert.deepEqual(await page.evaluate(() => window.__companionTest.attention), []);
  await page.evaluate(() => {
    const app = window.__companionTest;
    app.glanceImages = [];
    const hashes = new Map();
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (source, ...geometry) {
      if (this.canvas.classList.contains('avatar__portrait') && source instanceof HTMLImageElement) {
        const image = { path: new URL(source.src).pathname };
        app.glanceImages.push(image);
        queueMicrotask(() => {
          image.action = this.canvas.dataset.action;
          image.variant = this.canvas.dataset.variant;
        });
        if (!hashes.has(source.src)) {
          hashes.set(source.src, fetch(source.src).then((response) => response.arrayBuffer())
            .then((bytes) => crypto.subtle.digest('SHA-256', bytes))
            .then((digest) => Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''))
            .catch(() => undefined));
        }
        void hashes.get(source.src).then((hash) => { image.hash = hash; });
      }
      return draw.call(this, source, ...geometry);
    };
  });
  const cases = [
    { look: 'storm', framing: 'full', direction: 'right' },
    { look: 'yoruichi', framing: 'torso', direction: 'up' },
    { look: 'yoruichi_cat', framing: 'head', direction: 'down' },
  ];
  let revision = 5;
  for (const sample of cases) {
    const { directory, view: { clips, still } } = await packagedView(sample.look, sample.framing);
    const glances = clips.filter(({ action, phase, from, to }) => action === 'look' && phase === 'once'
      && from === 'neutral' && to === 'neutral');
    const directed = glances.find(({ variant }) => variant === sample.direction);
    assert.ok(directed, JSON.stringify(sample));
    const hashesFor = async (files) => new Set(await Promise.all([...new Set(files)].map(async (file) =>
      createHash('sha256').update(await readFile(resolve(directory, file))).digest('hex'))));
    const [intended, otherDirections, resting] = await Promise.all([
      hashesFor(artworkPaths([directed])), hashesFor(artworkPaths(glances.filter((clip) => clip !== directed))),
      hashesFor([still, ...artworkPaths(clips.filter(({ action }) => action === 'idle'))]),
    ]);
    const expected = [...intended].filter((hash) => !otherDirections.has(hash) && !resting.has(hash));
    const unrelated = [...otherDirections].filter((hash) => !intended.has(hash) && !resting.has(hash));
    assert.ok(expected.length && unrelated.length, JSON.stringify(sample));
    revision++;
    await page.evaluate(({ look, framing, revision }) => {
      const app = window.__companionTest;
      const state = structuredClone(app.overlay);
      Object.assign(state.avatar, { look, framing });
      Object.assign(state.walk, { attention: true, initiative: 'rare' });
      state.revision = revision;
      app.emit('companion://mode', { mode: 'desktop', interactive: true, revision });
      app.emit('companion://overlay', state);
    }, { ...sample, revision });
    const lease = await page.waitForFunction((wanted) => {
      const app = window.__companionTest;
      const current = app.attention.at(-1);
      return current?.revision === wanted && current.face && !current.suspended && current;
    }, revision).then((value) => value.jsonValue());
    await page.evaluate((lease) => {
      window.__companionTest.emit('companion://cursor-attention', {
        ...lease, revision: lease.revision - 1, direction: 'left',
      });
    }, lease);
    await page.waitForTimeout(100);
    assert.equal(await page.locator('.avatar__portrait[data-action="look"]').count(), 0);
    const active = await page.evaluate((direction) => {
      const app = window.__companionTest;
      app.glanceImages = [];
      const current = app.attention.at(-1);
      app.emit('companion://cursor-attention', { ...current, direction });
      return current;
    }, sample.direction);
    await page.waitForFunction(({ direction, expected }) => window.__companionTest.glanceImages.some(({ hash, action, variant }) =>
      action === 'look' && variant === direction && expected.includes(hash)),
    { direction: sample.direction, expected }, { timeout: 6000 }).catch(async (error) => {
      const evidence = await page.evaluate(() => ({
        paintedLooks: window.__companionTest.glanceImages.filter(({ action }) => action === 'look').slice(-14),
        images: window.__companionTest.glanceImages.slice(-14),
        last: window.__companionTest.attention.slice(-3),
      }));
      throw new Error(`Glance ${JSON.stringify(sample)} used ${JSON.stringify(evidence)}`, { cause: error });
    });
    assert.equal(await page.evaluate((unrelated) =>
      window.__companionTest.glanceImages.some(({ hash }) => unrelated.includes(hash)), unrelated), false);
    assert.equal(await page.evaluate(() => window.__companionTest.walking.begun.length), 0);
    await page.evaluate((lease) => {
      const app = window.__companionTest;
      app.emit('companion://mode', { mode: 'hidden', interactive: false, revision: lease.revision + 1 });
      app.emit('companion://cursor-attention', { ...lease, direction: 'left' });
    }, active);
    await page.locator('.avatar__portrait').waitFor({ state: 'detached' });
    await page.waitForFunction(() => !window.__companionTest.attention.at(-1)?.face);
    revision++;
    // Test events bypass the native four-second cooldown. Wait out the renderer's contact cooldown.
    await page.waitForTimeout(clipDuration(directed) + 500);
  }
  assert.deepEqual(errors, []);
});

test('R3 desktop settings ask for individual consent and pause existing choices', { timeout: 20_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true, desktopInitiative: null });
  await page.evaluate(() => window.__companionTest.emit('companion://surface', { kind: 'settings' }));
  const settings = page.getByRole('region', { name: 'Рабочий стол', exact: true });
  const initiative = settings.getByRole('switch', { name: 'Самостоятельность', exact: true });
  const activity = settings.getByRole('switch', { name: 'Занятия на месте', exact: true });
  const undecided = settings.getByRole('button', { name: 'Оставить как есть', exact: true });
  await undecided.waitFor();
  assert.equal(await initiative.isChecked(), false);
  assert.equal(await activity.isChecked(), false);
  assert.equal(await page.getByRole('button', { name: /Осмотреться|Прогуляться|Стой|Домой|Вернуть в угол|Переместить/ }).count(), 0);
  assert.equal(await settings.getByText('Привычки в покое', { exact: true }).count(), 0);

  await settings.getByRole('button', { name: 'Включить занятия на месте', exact: true }).click();
  await undecided.waitFor({ state: 'detached' });
  assert.equal(await initiative.isChecked(), true);
  assert.equal(await activity.isChecked(), true);
  for (const name of ['Самостоятельные перемещения', 'Дремать в покое', 'Замечать курсор']) {
    assert.equal(await settings.getByRole('switch', { name, exact: true }).isChecked(), false);
  }
  await initiative.click();
  await settings.getByRole('switch', { name: 'Самостоятельность', exact: true, checked: false }).waitFor();
  assert.equal(await activity.isChecked(), true);
  await initiative.click();
  await settings.getByRole('switch', { name: 'Самостоятельность', exact: true, checked: true }).waitFor();
  assert.equal(await activity.isChecked(), true);
  assert.deepEqual(errors, []);
});

test('desktop settings report the pin and pause while speech quiet leaves autonomous activities enabled', { timeout: 20_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true, motion: true, speechQuiet: true });
  await page.evaluate(() => {
    const app = window.__companionTest;
    app.emit('companion://mode', { mode: 'desktop', interactive: true });
    app.emit('companion://surface', { kind: 'settings' });
    app.emit('companion://walk-profile', { characterId: 'yoruichi', changes: { walk_pinned: true } });
  });
  const settings = page.getByRole('region', { name: 'Рабочий стол', exact: true });
  await settings.getByRole('switch', { name: 'Самостоятельные перемещения' }).click();
  await settings.getByRole('switch', { name: 'Занятия на месте' }).click();
  await settings.getByText('Закрой настройки, чтобы возобновить занятия. «Тишина» отключает реплики.').waitFor();
  await settings.getByText('Чтобы Йоруичи могла ходить сама, выключи «Закрепить здесь».').waitFor();
  const activities = settings.getByText('Йоруичи может заняться чем-нибудь на месте, даже если закреплена.');
  await activities.waitFor();
  await page.getByLabel('Крупность персонажа').selectOption('full');
  await activities.waitFor();
  await page.waitForFunction(() => window.__companionTest.overlay.walk.speech_busy === true);
  await page.evaluate(() => window.__companionTest.emit('companion://surface', { kind: 'closed' }));
  await page.waitForFunction(() => {
    const walk = window.__companionTest.overlay.walk;
    return !walk.busy && !walk.quiet && walk.walk_pinned && walk.idle_activities && walk.initiative === 'event';
  });
  assert.deepEqual(errors, []);
});

async function openCompact(page, mode = 'desktop') {
  await page.evaluate((next) => {
    const app = window.__companionTest;
    app.emit('companion://mode', { mode: next, interactive: next === 'desktop' });
    app.emit('companion://surface', { kind: 'compose' });
  }, mode);
  const field = page.getByRole('textbox', { name: 'Вопрос', exact: true });
  await field.waitFor();
  return field;
}

test('R3 violet actions strip keeps the crossing grace period and asks without opening history', { timeout: 25_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true });
  const surface = (kind) => page.evaluate((kind) => window.__companionTest.emit('companion://surface', { kind }), kind);
  await page.evaluate(() => window.__companionTest.emit('companion://mode', { mode: 'desktop', interactive: true }));
  await surface('closed');
  await surface('actions');
  const strip = page.getByRole('group', { name: 'Разговор с героиней', exact: true });
  const ask = strip.getByRole('button', { name: 'Спросить', exact: true });
  await ask.waitFor();
  assert.equal(await strip.evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(40, 35, 55)');
  const contour = await strip.evaluate(node => ({
    height: node.getBoundingClientRect().height,
    hostHeight: node.parentElement.getBoundingClientRect().height,
    background: getComputedStyle(document.documentElement).backgroundColor,
  }));
  assert.deepEqual(contour, { height: 46, hostHeight: 48, background: 'rgba(0, 0, 0, 0)' });
  assert.equal(await strip.getByRole('button', { name: 'Читать', exact: true }).count(), 0);
  await page.clock.install();
  await surface('dismiss_actions');
  await page.clock.fastForward(400);
  assert.equal(await ask.isVisible(), true);
  await strip.dispatchEvent('pointerenter');
  await page.clock.fastForward(650);
  assert.equal(await ask.isVisible(), true);
  await strip.dispatchEvent('pointerleave');
  await page.clock.fastForward(650);
  await ask.waitFor({ state: 'detached' });
  await surface('actions');
  await ask.click();
  await page.getByRole('textbox', { name: 'Вопрос', exact: true }).waitFor();
  await surface('hide_actions');
  assert.equal(await page.locator('.near-avatar textarea').count(), 1);
  assert.equal(await page.locator('.main-grid').count(), 0);
  assert.deepEqual(errors, []);
});

test('R3 compact text question accepts IME and repeat safely, reads the answer and follows up in the same topic', { timeout: 25_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true });
  await enableCaptions(page);
  const field = await openCompact(page);
  assert.equal(await page.locator('.main-grid').count(), 0);
  await field.fill('Что выбрать?');
  await field.press('End');
  await field.press('Shift+Enter');
  await field.press('End');
  await page.keyboard.insertText('Коротко, пожалуйста.');
  await field.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await field.dispatchEvent('keydown', { key: 'Enter', repeat: true });
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  await field.press('Enter');
  await field.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.__companionTest.overlay.reply_ready);
  const first = await page.evaluate(() => window.__companionTest.requests[0]);
  assert.deepEqual(first.images, []);
  assert.equal(first.messages.at(-1).content, 'Что выбрать?\nКоротко, пожалуйста.');
  assert.equal(await page.evaluate(() => window.__companionTest.captures.started.length), 0);
  assert.equal(await page.locator('.main-grid').count(), 0);
  await page.evaluate(() => window.__companionTest.emit('companion://surface', { kind: 'read' }));
  await page.getByLabel('Полный ответ', { exact: true }).getByText('Защита +3, вес +2.').waitFor();
  await page.getByRole('button', { name: 'Уточнить', exact: true }).click();
  await field.fill('А что с весом?');
  await field.press('Enter');
  await page.waitForFunction(() => window.__companionTest.requests.length === 2);
  const second = await page.evaluate(() => window.__companionTest.requests[1]);
  assert.equal(second.thread_id, first.thread_id);
  assert.deepEqual(second.messages.map(({ role }) => role), ['user', 'assistant', 'user']);
  assert.equal(await page.locator('.main-grid').count(), 0);
  assert.deepEqual(errors, []);
});

test('R3 closing, cancellation and repeated opening preserve the draft without holding the avatar', { timeout: 25_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true });
  const field = await openCompact(page, 'observe');
  await field.fill('Ждать и отменить');
  await field.press('Escape');
  await field.waitFor({ state: 'detached' });
  await page.waitForFunction(() => !window.__companionTest.overlay.walk.speech_busy);
  await page.evaluate(() => window.__companionTest.emit('companion://surface', { kind: 'compose' }));
  await field.waitFor();
  assert.equal(await field.inputValue(), 'Ждать и отменить');
  await field.press('Enter');
  await page.waitForFunction(() => window.__companionTest.overlay.question_busy);
  await page.evaluate(() => window.__companionTest.emit('companion://surface', { kind: 'stop' }));
  await page.waitForFunction(() => window.__companionTest.overlay.question_retry);
  assert.equal(await page.evaluate(() => window.__companionTest.overlay.reply_ready), false);
  await page.evaluate(() => window.__companionTest.emit('companion://surface', { kind: 'retry' }));
  await field.waitFor();
  assert.equal(await field.inputValue(), 'Ждать и отменить');
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 1);
  assert.equal(await page.locator('.main-grid').count(), 0);
  assert.deepEqual(errors, []);
});

test('R3 a local answer without an acceptance message remains readable without a model', { timeout: 25_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true, modelAvailable: false });
  const field = await openCompact(page);
  await field.fill('вцфв');
  await field.press('Enter');
  await page.waitForFunction(() => window.__companionTest.overlay.reply_ready);
  await page.evaluate(() => window.__companionTest.emit('companion://surface', { kind: 'read' }));
  await page.getByText('Не разобрала. Можешь повторить?', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__companionTest.requests[0].model), '');
  assert.equal(await page.locator('.main-grid').count(), 0);
  assert.deepEqual(errors, []);
});

test('BM keeps a missing selected model and sends neither the draft nor its crop to the other model', { timeout: 25_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true, savedModel: 'BM-Expected' });
  page.setDefaultTimeout(4500);
  const field = await openCompact(page);
  await field.fill('Что видно на карточке?');
  await crop(page, fixture('card-a.png'));
  await field.press('Enter');
  await page.getByText('Выбранная модель «BM-Expected» недоступна. Выбери модель в настройках.', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), 'Что видно на карточке?');
  assert.equal(await page.getByRole('list', { name: 'Подтверждённые фрагменты' }).locator('img').count(), 1);
  assert.equal(await page.getByRole('button', { name: 'Отправить', exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => window.__companionTest.savedSettings().model), 'BM-Expected');
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  assert.deepEqual(errors, []);
});

test('BM sends one immutable Enter snapshot after consent and preserves a newer draft', { timeout: 25_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true });
  page.setDefaultTimeout(4500);
  const field = await openCompact(page);
  await crop(page, fixture('card-a.png'));
  await field.fill('Первый вопрос');
  await page.evaluate(() => window.__companionTest.holdCapability());
  await field.press('Enter');
  await page.waitForFunction(() => window.__companionTest.capabilityPending());
  await field.fill('Новый черновик');
  await field.press('Enter');
  await page.evaluate(() => window.__companionTest.releaseCapability());
  const consent = page.getByRole('dialog', { name: 'Отправить подтверждённые фрагменты?' });
  await consent.getByText('Первый вопрос', { exact: true }).waitFor();
  assert.equal(await consent.getByRole('list', { name: 'Фрагменты к запросу' }).locator('img').count(), 1);
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  await sendFragments(page);
  await field.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.__companionTest.overlay.reply_ready);
  const requests = await page.evaluate(() => window.__companionTest.requests);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].messages.at(-1).content, 'Первый вопрос');
  assert.equal(requests[0].images.length, 1);
  assert.equal(requests[0].images_confirmed, true);
  assert.equal(requests[0].compact_reply, true);
  assert.equal(await (await openCompact(page)).inputValue(), 'Новый черновик');
  assert.equal(await page.getByRole('list', { name: 'Подтверждённые фрагменты' }).locator('img').count(), 1);
  assert.deepEqual(errors, []);
});

test('BM stops preparing or collapses the editor before late capability can send the draft', { timeout: 25_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true });
  page.setDefaultTimeout(4500);
  const field = await openCompact(page);
  await crop(page, fixture('card-a.png'));
  await field.fill('Вопрос, который я отменю');
  await page.evaluate(() => window.__companionTest.holdCapability());
  await field.press('Enter');
  await page.waitForFunction(() => window.__companionTest.capabilityPending());
  await page.evaluate(() => {
    const app = window.__companionTest;
    app.emit('companion://surface', { kind: 'stop' });
    app.releaseCapability();
  });
  await page.getByText('Подготовка запроса остановлена.', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), 'Вопрос, который я отменю');
  assert.equal(await page.getByRole('list', { name: 'Подтверждённые фрагменты' }).locator('img').count(), 1);
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  await page.evaluate(() => window.__companionTest.holdCapability());
  await field.press('Enter');
  await page.waitForFunction(() => window.__companionTest.capabilityPending());
  await field.fill('Новая редакция');
  await field.press('Escape');
  await field.waitFor({ state: 'detached' });
  await page.evaluate(() => window.__companionTest.releaseCapability());
  assert.equal(await (await openCompact(page)).inputValue(), 'Новая редакция');
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  assert.deepEqual(errors, []);
});

test('BM keeps an advice draft and its crop when the connection changes', { timeout: 25_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true, routedModels: true });
  page.setDefaultTimeout(4500);
  const composer = page.getByRole('textbox', { name: 'Сообщение' });
  await composer.fill('Как самостоятельно перепроверить цифры?');
  await composer.press('Enter');
  await page.getByRole('button', { name: 'Ответить на совет', exact: true }).click();
  await crop(page, fixture('card-a.png'));
  await composer.fill('Новый независимый вопрос');
  await page.evaluate(() => window.__companionTest.emit('companion://surface', { kind: 'settings' }));
  await page.getByRole('combobox', { name: 'Подключение модели' }).selectOption('radxa_ssh');
  await page.waitForFunction(() => window.__companionTest.savedSettings().model_backend === 'radxa_ssh');
  const field = await openCompact(page);
  await page.getByText(/http:\/\/127\.0\.0\.1:1235\/v1/).waitFor();
  await page.getByText('История другого подключения не будет отправлена.', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), 'Новый независимый вопрос');
  assert.equal(await page.getByRole('list', { name: 'Подтверждённые фрагменты' }).locator('img').count(), 1);
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 1);
  await field.press('Enter');
  const consent = page.getByRole('dialog', { name: 'Отправить подтверждённые фрагменты?' });
  await consent.getByText(/Radxa · SSH · http:\/\/127\.0\.0\.1:1235\/v1 · fixture-vision/).waitFor();
  await consent.getByRole('button', { name: 'Только текст', exact: true }).click();
  await page.waitForFunction(() => window.__companionTest.overlay.reply_ready);
  const [first, second] = await page.evaluate(() => window.__companionTest.requests);
  assert.equal(first.model, second.model);
  assert.equal(first.route.backend_id, 'lm_studio');
  assert.equal(second.route.backend_id, 'radxa_ssh');
  assert.notEqual(first.thread_id, second.thread_id);
  assert.equal(second.related_answer_id, undefined);
  assert.deepEqual(second.messages, [{ role: 'user', content: 'Новый независимый вопрос' }]);
  assert.deepEqual(second.images, []);
  assert.equal(second.images_confirmed, false);
  await openCompact(page);
  assert.equal(await page.getByRole('list', { name: 'Подтверждённые фрагменты' }).locator('img').count(), 1);
  assert.deepEqual(errors, []);
});

test('BM rejects a vision status from the wrong endpoint even when the displayed model ID matches', { timeout: 25_000 }, async (t) => {
  const { page, errors } = await browserFixture(t, '/', { stormFocus: true, routedModels: true });
  page.setDefaultTimeout(4500);
  const field = await openCompact(page);
  await page.getByText(/http:\/\/127\.0\.0\.1:1234\/v1/).waitFor();
  await crop(page, fixture('card-a.png'));
  await field.fill('Опиши подтверждённый фрагмент');
  await page.evaluate(() => window.__companionTest.capabilityFrom('radxa_ssh'));
  await field.press('Enter');
  await page.getByText('Подключение изменилось. Проверь получателя и повтори отправку.', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), 'Опиши подтверждённый фрагмент');
  assert.equal(await page.getByRole('list', { name: 'Подтверждённые фрагменты' }).locator('img').count(), 1);
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await page.evaluate(() => window.__companionTest.requests.length), 0);
  assert.deepEqual(errors, []);
});

test('BM retains compact answers without an overlay caption in quiet mode or an active game with comments off', { timeout: 25_000 }, async (t) => {
  for (const [options, startGame] of [[{ speechQuiet: true }, false], [{ speechGame: false, gameSupport: true }, true]]) {
    await t.test(startGame ? 'active game' : 'quiet mode', async (t) => {
      const { page, errors } = await browserFixture(t, '/', { stormFocus: true, ...options });
      page.setDefaultTimeout(4500);
      await enableCaptions(page);
      if (startGame) await page.evaluate(() => window.__companionTest.gameFocus());
      const field = await openCompact(page);
      await field.fill('Какой вариант лучше?');
      await field.press('Enter');
      await page.waitForFunction(() => window.__companionTest.overlay.reply_ready);
      await page.evaluate(() => window.__companionTest.emit('companion://surface', { kind: 'read' }));
      await page.getByLabel('Полный ответ', { exact: true }).getByText('Защита +3, вес +2.').waitFor();
      assert.equal(await page.evaluate(() => window.__companionTest.utterances.filter(({ source }) => source.kind === 'reply').length), 0);
      assert.deepEqual(errors, []);
    });
  }
});
