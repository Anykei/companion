import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue';
import { actionDuration, isAnimatedLook } from '../../web/atelier/assets.js';
import { clipDuration, loadPack } from '../../web/atelier/packages.js';
import type { AtelierClip } from '../../web/atelier/packages.js';
import { createDirector, planContact, samePlayback, sceneNow } from './director';
import type { AnimationFrame, Clip, Contact, Gesture, LookDirection, PublicTurn } from './director';
import { avatarSettings, buildMessages, compareExample, greeting, newConversation, newId } from './domain';
import type { Attachment, Conversation, Exchange } from './domain';
import { checkImageFile, fromCapturePreview } from './image';
import { errorText, ipc } from './ipc';
import type { CaptureKind, CaptureSourceChoice, NativeCapture } from './ipc';
import { createUtterancePolicy, replyCaption } from './utterance';
import type {
  Character, CharacterId, ChatMode, ChatRequest, CompanionState, DesktopAction, DesktopSurface, Diagnostics, Feedback, Framing, GameId, GameSessionStatus, MatchEvent, MatchOutcome, SurfaceAction,
  Mode, ModelBackend, ModelRoute, ModeEvent, Mood, OverlaySpace, OverlayState, PersonaPolicy, Profile, ProfilePatch, Scenario, Settings, Utterance,
  UtteranceDisposition, UtteranceSource, Vision,
} from './types';

type Choice = 'accept' | 'cancel' | 'alternative';
interface Prompt { title: string; text: string; accept: string; alternative?: string; attachments?: Attachment[]; question?: string }
interface ImageSource {
  id: string;
  data: Blob;
  label: string;
  character: CharacterId;
  replace?: number;
  capture?: NativeCapture;
}
interface CaptureTask { id: string; character: CharacterId; kind: CaptureKind; picking: boolean }
interface Run { id: string; character: CharacterId; stopping: boolean; finished: boolean; started: number; publicTurn: PublicTurn; kind: 'compare' | 'reflect' }
interface MatchOperation { id: string; matchId?: string }
interface AnswerTicket { profileId: CharacterId; threadId: string; requestId: string; sceneEpoch: number }
type ConversationSurface = Exclude<DesktopSurface, 'confirm' | 'crop'>;
interface Presentation { line: Utterance; deadline: number; native: boolean; painted: boolean; answer?: AnswerTicket }
interface ModelThread { key: string; thread: string }
interface Submission {
  conversation: Conversation;
  version: number;
  question: string;
  attachments: Attachment[];
  compact: boolean;
  scope: ModelThread;
  request: Omit<ChatRequest, 'request_id' | 'images' | 'images_confirmed'>;
}

const backendLabels: Record<ModelBackend, string> = { lm_studio: 'LM Studio · этот ПК', radxa_ssh: 'Radxa · SSH' };
const modelKey = (backend: ModelBackend, model: string, route?: ModelRoute) =>
  model ? JSON.stringify([backend, route?.endpoint, route?.connection_revision, model]) : '';

const defaultSettings = (): Settings => ({ character: 'nika', model: '', overlay_scale: 1, shortcut: '' });
const intervalSeconds = (milliseconds: number) => `${(milliseconds / 1000).toFixed(2).replace('.', ',')} с`;
const moodForClip: Record<Clip, Mood> = {
  off: 'idle', still: 'idle', idle: 'idle', think: 'thinking', talk: 'talking',
  point: 'point', wave: 'wave', joy: 'happy', shy: 'warm', touch: 'idle',
};
const strictPolicy: PersonaPolicy = { initiative: 'off', touch: 'off', waiting: 'still' };
const framings: Framing[] = ['head', 'torso', 'full'];

export function useDesktop() {
  const cast = ref<Character[]>([]);
  const profiles = reactive<Partial<Record<CharacterId, Profile>>>({});
  const personaPolicies = reactive<Partial<Record<CharacterId, PersonaPolicy>>>({});
  const policyRuns = new Map<CharacterId, number>();
  const companionStates = reactive<Partial<Record<CharacterId, CompanionState>>>({});
  const companionRuns = new Map<CharacterId, number>();
  const matchOperations = new Map<CharacterId, Partial<Record<MatchOutcome, MatchOperation>>>();
  const nextMatchOperations = new Map<CharacterId, string>();
  const conversations = reactive<Record<CharacterId, Conversation>>({
    nika: newConversation(),
    rin: newConversation(),
    mira: newConversation(),
    yoruichi: newConversation(),
    blair: newConversation(),
  });
  const settings = ref<Settings>(defaultSettings());
  const mode = ref<Mode>('panel');
  const surface = shallowRef<{ kind: ConversationSurface; activate: boolean }>();
  const selectedAnswer = shallowRef<AnswerTicket>();
  let surfaceRevision = 0;
  const character = computed(() => cast.value.find((candidate) => candidate.id === settings.value.character));
  const profile = computed(() => profiles[settings.value.character]);
  const companion = computed(() => companionStates[settings.value.character]);
  const match = computed(() => companion.value?.match);
  const matchResolutionRequired = computed(() => companion.value?.match_resolution_required === true);
  const chat = computed(() => conversations[settings.value.character]);
  const diagnostics = ref<Diagnostics>();
  const models = ref<string[]>([]);
  const modelBackend = computed<ModelBackend>(() => settings.value.model_backend ?? 'lm_studio');
  const modelRoute = shallowRef<ModelRoute>();
  const pinnedModel = ref<string>();
  const model = computed(() => pinnedModel.value ?? settings.value.model);
  const backendChanging = ref(false);
  let modelLoad = 0;
  const modelBlocked = computed(() => backendChanging.value
    || Boolean(model.value && (!models.value.includes(model.value) || modelRoute.value?.backend_id !== modelBackend.value)));
  const modelDestination = computed(() => [backendLabels[modelBackend.value], modelRoute.value?.endpoint, model.value].filter(Boolean).join(' · '));
  const currentModelKey = computed(() => modelKey(modelBackend.value, model.value, modelRoute.value));
  const modelThreads = new WeakMap<Conversation, ModelThread>();
  const exchangeThreads = new WeakMap<Exchange, ModelThread>();
  const otherModelHistory = computed(() => chat.value.exchanges.some(item => item.state === 'complete'
    && exchangeThreads.get(item)?.key !== currentModelKey.value));
  const vision = ref<Vision>('unknown');
  const modelError = ref('');
  const modelBusy = ref(false);
  const modelNotice = computed(() => {
    if (backendChanging.value || modelBusy.value) return 'Проверяю подключение…';
    if (modelBlocked.value && model.value && !models.value.includes(model.value) && !modelError.value) {
      return `Выбранная модель «${model.value}» недоступна. Выбери модель в настройках.`;
    }
    return modelError.value || (modelBlocked.value ? 'Подключение не подтверждено. Обнови список моделей.' : '');
  });
  const serviceError = ref('');
  const actionError = ref('');
  const loading = ref(false);
  const captureBusy = ref(false);
  const captureSources = shallowRef<{ kind: CaptureKind; items: CaptureSourceChoice[] }>();
  const profileBusy = ref(false);
  const sceneBusy = ref(false);
  const gameSession = shallowRef<GameSessionStatus>();
  const gameMatchNotice = ref('');
  const gameActive = computed(() => {
    const status = gameSession.value;
    return (!status?.auto_enabled || Boolean(status.game_id)) && (status?.phase === 'watching' || status?.phase === 'paused');
  });
  const clearing = ref(false);
  const preparation = shallowRef<Submission>();
  const preparing = computed(() => Boolean(preparation.value));
  const composerVersions = new Map<CharacterId, number>();
  for (const id of Object.keys(conversations) as CharacterId[]) {
    watch(() => {
      const { draft, attachments, relatedAnswerId, compareDraft, discussChoice } = conversations[id];
      return [draft, ...attachments, relatedAnswerId, compareDraft, discussChoice];
    }, () => composerVersions.set(id, (composerVersions.get(id) ?? 0) + 1), { flush: 'sync' });
  }
  const inputBusy = ref(false);
  const active = ref<Run>();
  const greetingText = ref('');
  const gesturesEnabled = ref(false);
  const previewLook = ref<string>();
  const previewMotion = ref<boolean>();
  const scenePack = shallowRef<Awaited<ReturnType<typeof loadPack>>>(null);
  const streamStatus = ref('');
  const overlaySpace = shallowRef<OverlaySpace>();
  const walkMenuOpen = ref(false);
  const utterance = shallowRef<Utterance>();
  const pendingReply = shallowRef<AnswerTicket>();
  const answerReady = shallowRef<AnswerTicket>();
  const revealConversation = ref(0);
  const utterancePolicy = createUtterancePolicy();
  let presentation: Presentation | undefined;
  let utteranceTimer: ReturnType<typeof setTimeout> | undefined;
  let thoughtTimer: ReturnType<typeof setTimeout> | undefined;
  let lastOverlayMode: 'observe' | 'desktop' = 'observe';
  const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
  const reducedMotion = ref(motionPreference.matches);
  const panelVisible = ref(!document.hidden);
  const director = createDirector();
  let epoch = director.reset();
  let timerRun = 0;
  const animation = shallowRef<AnimationFrame>({ epoch, requestId: null, serial: 0, clip: 'off', cue: 'none' });
  const pendingCrop = ref<ImageSource>();
  const prompt = ref<Prompt>();
  let promptAnswer: ((choice: Choice) => void) | undefined;
  let queue: ImageSource[] = [];
  let captureTask: CaptureTask | undefined;
  let inputGeneration = 0;
  let settingsVersion = 0;
  let settingsWrite = Promise.resolve();
  let modeListener: (() => void) | undefined;
  let serviceListener: (() => void) | undefined;
  let walkProfileListener: (() => void) | undefined;
  let desktopActionListener: (() => void) | undefined;
  let surfaceListener: (() => void) | undefined;
  let utteranceDispositionListener: (() => void) | undefined;
  let gameSessionListener: (() => void) | undefined;
  let gameRetry: ReturnType<typeof setTimeout> | undefined;
  let lastGameAttempt: { id: string; attempts: number; finished: boolean } | undefined;
  let boundGameMatch: { id?: string; settled: boolean } | undefined;
  let autoBinding: { gameId: GameId; epoch: string; matchId: string | null } | undefined;
  let consideredGameAutostart = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let greetingTimer: ReturnType<typeof setTimeout> | undefined;
  let animationTimer: ReturnType<typeof setTimeout> | undefined;
  let overlayPublish = Promise.resolve();
  let modeEventVersion = 0;
  let ready = false;
  let disposed = false;

  const mood = computed<Mood>(() => moodForClip[animation.value.clip]);
  const sceneLook = computed(() => (mode.value === 'panel' ? previewLook.value : undefined)
    ?? profile.value?.look ?? settings.value.character);
  const sceneMotion = computed(() => (mode.value === 'panel' ? previewMotion.value : undefined) ?? profile.value?.motion ?? false);
  const availableFramings = computed(() => scenePack.value ? framings.filter((framing) => scenePack.value?.views[framing]) : ['torso'] as Framing[]);
  const preferredFraming = computed(() => profile.value?.framing ?? 'torso');
  const effectiveFraming = computed(() => availableFramings.value.includes(preferredFraming.value) ? preferredFraming.value
    : availableFramings.value.includes('torso') ? 'torso' : availableFramings.value[0] ?? 'torso');
  const packageView = computed(() => scenePack.value?.views[effectiveFraming.value]);
  const sceneAnimated = computed(() => packageView.value?.clips.length
    ? true : effectiveFraming.value === 'torso' && isAnimatedLook(sceneLook.value));
  const cooler = computed(() => (profile.value?.cooler_left ?? Number(Boolean(chat.value.coolerSource))) > 0);
  const restrainedMood = computed(() => companion.value?.mood.state === 'focus' || companion.value?.mood.state === 'low');
  const policy = computed(() => personaPolicies[settings.value.character] ?? profile.value?.policy ?? strictPolicy);
  const touchPolicy = computed(() => cooler.value || chat.value.mode === 'defeat' ? 'off' : policy.value.touch);
  const waiting = computed<PersonaPolicy['waiting']>(() => {
    if (chat.value.mode === 'defeat') return 'still';
    const preference = policy.value.waiting;
    return (cooler.value || restrainedMood.value || mode.value === 'observe') && preference !== 'still' ? 'calm' : preference;
  });
  const gesturesAvailable = computed(() => mode.value === 'panel' && panelVisible.value && !reducedMotion.value
    && sceneMotion.value && sceneAnimated.value && touchPolicy.value !== 'off');
  const gameChat = () => chat.value.mode === 'game' || chat.value.mode === 'defeat';
  const playingGame = () => gameChat() || gameActive.value;
  const gameBlocksDesktop = computed(() => gameChat() || (gameSession.value?.desktop_blocked ?? gameActive.value));
  const compactSurfaceBusy = computed(() => {
    const kind = surface.value?.kind;
    return Boolean(kind && kind !== 'closed' && kind !== 'home' && kind !== 'actions');
  });
  const desktopInitiativeReason = computed(() => {
    if (gameBlocksDesktop.value) return 'Занятия приостановлены игровой сессией.';
    if (reducedMotion.value) return 'В системе включено уменьшение движения.';
    if (!profile.value?.motion) return 'Анимация героини выключена.';
    if (profile.value?.desktop_initiative === false) return 'Самостоятельность выключена.';
    if (readingReply.value || active.value) return 'Йоруичи занята текущим ответом.';
    if (mode.value !== 'desktop') return 'Для самостоятельных действий включи режим «Рабочий стол».';
    if (compactSurfaceBusy.value) return settings.value.speech_quiet
      ? 'Закрой настройки, чтобы возобновить занятия. «Тишина» отключает реплики.'
      : 'Закрой настройки, чтобы возобновить занятия.';
    return '';
  });
  const readingReply = computed(() => Boolean(pendingReply.value || utterance.value?.source.kind === 'reply'));
  const replyHint = computed(() => {
    if (settings.value.speech_quiet || settings.value.speech_mode !== 'speech') return 'Реплики выключены. Ответ будет в диалоге.';
    if (playingGame() && !settings.value.speech_game) return 'Комментарии в игре выключены. Ответ будет в диалоге.';
    if (diagnostics.value?.utterance_available === false) return 'Облачко в этом сеансе недоступно. Ответ будет в диалоге.';
    return '';
  });

  function answerBelongs(ticket: AnswerTicket) {
    return !disposed && ticket.profileId === settings.value.character && ticket.threadId === chat.value.id
      && chat.value.exchanges.some(({ id, state }) => id === ticket.requestId && (state === 'complete' || state === 'local'));
  }

  const readItem = computed(() => {
    const ticket = selectedAnswer.value;
    return ticket && answerBelongs(ticket) ? chat.value.exchanges.find(({ id }) => id === ticket.requestId) : undefined;
  });
  const currentAnswer = computed(() => answerReady.value && answerBelongs(answerReady.value) ? answerReady.value : undefined);
  let actionsTimer: ReturnType<typeof setTimeout> | undefined;
  let actionsHovered = false;

  function showSurface(kind: ConversationSurface, activate = true) {
    if (surface.value?.kind === 'compose' && kind !== 'compose') cancelPreparation();
    keepActions();
    actionsHovered = false;
    if (kind !== 'read') selectedAnswer.value = undefined;
    surface.value = { kind, activate };
  }

  function keepActions() {
    clearTimeout(actionsTimer);
    actionsTimer = undefined;
  }

  function lingerActions() {
    if (surface.value?.kind !== 'actions' || actionsHovered || actionsTimer !== undefined) return;
    actionsTimer = setTimeout(() => {
      actionsTimer = undefined;
      if (surface.value?.kind === 'actions') showSurface('closed', false);
    }, 600);
  }

  function hoverActions(inside: boolean) {
    actionsHovered = inside;
    if (inside) keepActions();
    else lingerActions();
  }

  function syncSurface(kind: DesktopSurface, height?: number, activate = false) {
    return ipc.surface(kind, ++surfaceRevision, height, activate);
  }

  function closeSurface() {
    const kind = surface.value?.kind;
    if (!kind || kind === 'closed') return;
    invalidateImages();
    answerPrompt('cancel');
    showSurface(mode.value === 'panel' ? 'home' : 'closed', false);
  }

  function markAnswerReady(ticket?: AnswerTicket) {
    if (ticket && answerBelongs(ticket)) answerReady.value = ticket;
  }

  function openAnswer() {
    const ticket = currentAnswer.value;
    if (!ticket) return;
    if (surface.value) {
      selectedAnswer.value = ticket;
      stopUtterance();
      showSurface('read');
      return;
    }
    answerReady.value = undefined;
    revealConversation.value++;
    if (mode.value !== 'panel') void setMode('panel');
  }

  function handleSurface(kind: SurfaceAction) {
    if ((kind === 'closed' || kind === 'home') && surface.value?.kind === kind) return;
    if (kind === 'actions') {
      if (surface.value?.kind === 'actions') keepActions();
      else if (mode.value === 'desktop' && surface.value?.kind === 'closed') showSurface('actions', false);
    } else if (kind === 'dismiss_actions') lingerActions();
    else if (kind === 'hide_actions') {
      if (surface.value?.kind === 'actions') showSurface('closed', false);
    } else if (kind === 'stop') void stop();
    else if (kind === 'read') openAnswer();
    else if (kind === 'closed') {
      invalidateImages();
      answerPrompt('cancel');
      showSurface('closed', false);
    } else if (kind === 'retry') showSurface('compose');
    else if (kind !== 'crop' && kind !== 'confirm') showSurface(kind, kind !== 'home');
  }

  function stopUtterance(only?: string, offerUnread = false) {
    const displayed = presentation;
    if (only && displayed?.line.utteranceId !== only) return;
    clearTimeout(utteranceTimer);
    presentation = undefined;
    utterance.value = undefined;
    if (director.stopSpeech()) sampleAnimation();
    if (displayed?.native) void ipc.clearUtterance(displayed.line.utteranceId).catch(() => undefined);
    if (offerUnread && !displayed?.painted) markAnswerReady(displayed?.answer);
  }

  function receiveDisposition(result: UtteranceDisposition) {
    const displayed = presentation;
    const line = displayed?.line;
    if (!line || !displayed.native || displayed.painted || line.utteranceId !== result.utteranceId
        || line.profileId !== result.profileId || line.sceneEpoch !== result.sceneEpoch
        || epoch !== result.sceneEpoch || settings.value.character !== result.profileId
        || ('requestId' in line.source ? line.source.requestId : undefined) !== result.requestId) return;
    if (result.disposition === 'painted' && sceneNow() < displayed.deadline) displayed.painted = true;
    else if (result.disposition === 'rejected') stopUtterance(line.utteranceId, true);
  }

  function caption(source: UtteranceSource, text: string, ttlMs: number, kind: Utterance['kind'] = 'speech', answer?: AnswerTicket) {
    const native = mode.value === 'observe' || mode.value === 'desktop';
    if (mode.value === 'hidden' || (!native && !panelVisible.value) || (answer && (!native || replyHint.value))) {
      markAnswerReady(answer);
      return;
    }
    if (source.kind !== 'reply' && readingReply.value) return;
    stopUtterance();
    const line: Utterance = { utteranceId: newId(), profileId: settings.value.character, sceneEpoch: epoch,
      source, caption: text, kind, ttlMs, voice: false };
    if (playingGame()) line.corner = settings.value.speech_corner ?? 'top_left';
    const deadline = sceneNow() + ttlMs;
    const displayed: Presentation = { line, deadline, native, painted: !native, answer };
    presentation = displayed;
    utterance.value = line;
    utteranceTimer = setTimeout(() => stopUtterance(line.utteranceId, true), ttlMs);
    if (native) {
      const state = overlayState.value;
      if (!state || diagnostics.value?.utterance_available === false) {
        stopUtterance(line.utteranceId, true);
        return;
      }
      void publishOverlay(state).then(async () => {
        const remaining = Math.floor(deadline - sceneNow());
        if (presentation !== displayed || epoch !== line.sceneEpoch) return;
        if (remaining < 3000 || !await ipc.publishUtterance({ ...line, ttlMs: remaining })) {
          stopUtterance(line.utteranceId, true);
        }
      }).catch(() => stopUtterance(line.utteranceId, true));
    }
  }

  function matchReaction(event: MatchEvent | undefined, at: number, automatic = false) {
    if (event?.status !== 'recorded' || !event.event_id || !event.outcome || settings.value.character !== 'yoruichi') return;
    const selected = utterancePolicy.match({ id: event.event_id, receivedAt: at, outcome: event.outcome }, sceneNow(), {
      initiative: policy.value.initiative, speech: settings.value.speech_mode === 'speech', game: playingGame(),
      allowGame: settings.value.speech_game === true, quiet: settings.value.speech_quiet === true,
      restrained: cooler.value || restrainedMood.value || profile.value?.tone === 'calm' || chat.value.mode === 'defeat',
      bright: companion.value?.mood.state === 'joy' || profile.value?.tone === 'playful',
      busy: Boolean(active.value || readingReply.value || preparing.value || captureBusy.value || pendingCrop.value
        || prompt.value || chat.value.draft.trim() || automatic && (inputBusy.value || mode.value === 'panel' && walkMenuOpen.value)
        || mode.value === 'hidden' || mode.value === 'panel' && !panelVisible.value),
    });
    if (!selected) return;
    if (!automatic || !reducedMotion.value && sceneMotion.value) animate(selected.gesture);
    if ('caption' in selected && selected.caption) caption({ kind: 'match', eventId: event.event_id }, selected.caption, 4500);
  }

  function previewUtterance() {
    if (!profile.value || active.value || readingReply.value || captureBusy.value || pendingCrop.value || settings.value.speech_quiet) return;
    animate('wave');
    if (settings.value.speech_mode === 'speech') {
      caption({ kind: 'preview', eventId: newId() }, 'Какой ход ты бы повторил?', 4500);
    }
  }

  function scheduleThought(task: Run) {
    clearTimeout(thoughtTimer);
    thoughtTimer = setTimeout(() => {
      if (active.value?.id !== task.id || task.stopping || task.finished || task.publicTurn.first !== null
          || task.character !== settings.value.character || settings.value.speech_mode !== 'speech' || settings.value.speech_quiet
          || settings.value.speech_thoughts === false || waiting.value === 'still' || reducedMotion.value || !sceneMotion.value
          || playingGame() && !settings.value.speech_game) return;
      caption({ kind: 'thought', requestId: task.id }, 'Хм…', 4200, 'thought');
    }, Math.max(0, task.started + 12_000 - sceneNow()));
  }

  function removeThought(requestId: string) {
    clearTimeout(thoughtTimer);
    const line = utterance.value;
    if (line?.source.kind === 'thought' && line.source.requestId === requestId) stopUtterance(line.utteranceId);
  }

  function sampleAnimation(now = sceneNow()) {
    clearTimeout(animationTimer);
    const run = ++timerRun;
    if (disposed) return;
    const { epoch, requestId, serial, clip, cue, nextAt, pointed, changed, action, phase, stampMs, variant } = director.sample(now);
    if (requestId && active.value?.id === requestId && pointed) active.value.publicTurn.pointed = true;
    if (changed || cue !== animation.value.cue) animation.value = { epoch, requestId, serial, clip, cue, action, phase, stampMs, variant };
    const task = active.value;
    let statusAt = Infinity;
    streamStatus.value = '';
    if (task?.character === settings.value.character && !task.finished && !task.stopping && mode.value === 'panel' && panelVisible.value) {
      if (task.publicTurn.first === null) {
        const elapsed = now - task.started;
        if (elapsed >= 30_000) {
          streamStatus.value = `Ожидание первого фрагмента · ${Math.floor(elapsed / 1000)} с`;
          statusAt = task.started + (Math.floor(elapsed / 1000) + 1) * 1000;
        } else statusAt = task.started + 30_000;
      } else if (task.publicTurn.last !== null) {
        statusAt = task.publicTurn.last + 4000;
        if (now >= statusAt) {
          streamStatus.value = 'Ожидаю продолжение…';
          statusAt = Infinity;
        }
      }
    }
    const deadline = Math.min(nextAt ?? Infinity, statusAt);
    if (!Number.isFinite(deadline)) return;
    const ticket = { epoch, requestId, serial, run };
    animationTimer = setTimeout(() => {
      if (samePlayback(ticket, { ...animation.value, run: timerRun })) sampleAnimation();
    }, Math.max(0, deadline - sceneNow()));
  }

  function animationDisplay() {
    const hide = mode.value === 'hidden' || (mode.value === 'panel' && !panelVisible.value);
    const quiet = mode.value === 'observe' || cooler.value || restrainedMood.value || chat.value.mode === 'defeat';
    director.display({ hide, reduce: reducedMotion.value || !sceneMotion.value || !sceneAnimated.value, wait: waiting.value, quiet, effects: !quiet });
    if (!gesturesAvailable.value && gesturesEnabled.value) {
      gesturesEnabled.value = false;
      pendingContact = undefined;
      director.cancelTouch();
    }
    sampleAnimation();
  }

  function resetAnimationScene() {
    clearTimeout(thoughtTimer);
    pendingContact = undefined;
    markAnswerReady(pendingReply.value);
    pendingReply.value = undefined;
    stopUtterance(undefined, true);
    epoch = director.reset();
    const run = active.value;
    if (run?.character === settings.value.character && !run.stopping && !run.finished) {
      director.begin(epoch, run.id, run.started, run.publicTurn, run.kind);
    }
    gesturesEnabled.value = false;
    animationDisplay();
  }

  function animate(action: Gesture, direction?: LookDirection) {
    if (readingReply.value) return;
    const directed = direction && packageView.value?.clips.find((clip) =>
      clip.action === 'look' && clip.phase === 'once' && clip.from === 'neutral' && clip.variant === direction);
    if (direction && !directed) return;
    const duration = directed ? clipDuration(directed) : actionDuration(moodForClip[action]);
    if (director.touch(epoch, sceneNow(), action, duration, direction)) sampleAnimation();
  }

  let pendingContact: object | undefined;

  async function gesture(contact: Contact, prepare?: (clip: AtelierClip) => Promise<boolean>) {
    if (!gesturesEnabled.value || !gesturesAvailable.value || readingReply.value || active.value || pendingContact) return;
    const ticket = animation.value;
    const view = packageView.value;
    const policy = touchPolicy.value;
    const mood = companion.value?.mood.state ?? 'steady';
    const contactPlan = planContact(contact, { policy, mood, look: sceneLook.value, framing: effectiveFraming.value, view });
    if (!contactPlan) return;
    if (!contactPlan.clip) {
      if (contactPlan.gesture !== 'touch' && !contactPlan.variant) animate(contactPlan.gesture);
      return;
    }
    if (prepare) {
      const request = {};
      pendingContact = request;
      const ready = await prepare(contactPlan.clip);
      if (pendingContact !== request) return;
      pendingContact = undefined;
      if (!ready || animation.value !== ticket || packageView.value !== view || policy !== touchPolicy.value
          || mood !== (companion.value?.mood.state ?? 'steady') || readingReply.value || active.value
          || !gesturesEnabled.value || !gesturesAvailable.value || disposed) return;
    }
    if (contactPlan.duration && director.touch(epoch, sceneNow(), contactPlan.gesture, contactPlan.duration, contactPlan.variant)) {
      sampleAnimation();
    }
  }

  function setGesturesEnabled(enabled: boolean) {
    if (!enabled && gesturesEnabled.value) {
      pendingContact = undefined;
      director.cancelTouch();
      sampleAnimation();
    }
    gesturesEnabled.value = enabled && gesturesAvailable.value;
  }

  function setPreviewLook(look?: string, motion?: boolean) {
    previewLook.value = look;
    previewMotion.value = motion;
  }

  function ask(data: Prompt): Promise<Choice> {
    if (promptAnswer) return Promise.resolve('cancel');
    prompt.value = data;
    return new Promise((resolve) => { promptAnswer = resolve; });
  }

  function answerPrompt(choice: Choice) {
    const resolve = promptAnswer;
    promptAnswer = undefined;
    prompt.value = undefined;
    resolve?.(choice);
  }

  function announce(message: string) { actionError.value = message; }

  async function getDiagnostics() {
    try { diagnostics.value = await ipc.diagnostics(); }
    catch (error) { announce(errorText(error)); }
  }

  async function refreshOverlaySpace() {
    try { overlaySpace.value = await ipc.overlaySpace(); }
    catch { overlaySpace.value = undefined; }
  }

  async function healthCheck() {
    const previous = diagnostics.value?.service_ready;
    await getDiagnostics();
    if (!loading.value && (!ready || serviceError.value) && diagnostics.value?.service_ready) void initialize();
    if (ready && !loading.value && previous && diagnostics.value?.service_ready === false) {
      serviceError.value = diagnostics.value.service_error || 'Локальная служба Companion Lab остановилась.';
    }
  }

  async function loadModels() {
    const backend = modelBackend.value;
    const load = ++modelLoad;
    modelBusy.value = true;
    try {
      const result = await ipc.models();
      if (load !== modelLoad || backend !== modelBackend.value) return;
      if (result.route && result.route.backend_id !== backend) throw new Error('Провайдер изменился. Обнови список моделей.');
      models.value = result.models;
      pinnedModel.value = result.model ?? (settings.value.model || result.models[0] || '');
      modelRoute.value = result.route;
      modelError.value = !models.value.length && !model.value ? 'Подключи модель и обнови список.' : '';
    } catch (error) {
      if (load !== modelLoad || backend !== modelBackend.value) return;
      modelRoute.value = undefined;
      models.value = [];
      modelError.value = errorText(error);
    } finally { if (load === modelLoad) modelBusy.value = false; }
  }

  async function changeModelSettings(changes: Pick<Partial<Settings>, 'model' | 'model_backend'>) {
    if (backendChanging.value || preparation.value || active.value) return;
    backendChanging.value = true;
    ++modelLoad;
    modelRoute.value = undefined;
    if (changes.model_backend) models.value = [];
    try {
      await updateSettings(changes);
      pinnedModel.value = settings.value.model;
      await loadModels();
    }
    finally { backendChanging.value = false; }
  }

  function chooseBackend(backend: ModelBackend) {
    if (backend !== modelBackend.value) void changeModelSettings({ model_backend: backend });
  }

  function chooseModel(id: string) {
    if (id !== model.value && models.value.includes(id)) void changeModelSettings({ model: id });
  }

  async function refreshPolicy(characterId = settings.value.character) {
    const token = (policyRuns.get(characterId) ?? 0) + 1;
    policyRuns.set(characterId, token);
    try {
      const current = await ipc.getPersona(characterId);
      if (!disposed && policyRuns.get(characterId) === token) {
        personaPolicies[characterId] = current.policy;
        const profile = profiles[characterId];
        if (profile && current.cooler_left !== undefined) {
          profiles[characterId] = { ...profile, cooler_left: current.cooler_left };
          if (current.cooler_left === 0) conversations[characterId].coolerSource = undefined;
        }
      }
    } catch { /* Missing policy keeps gestures off. */ }
  }

  async function refreshCompanion(characterId = settings.value.character) {
    const token = (companionRuns.get(characterId) ?? 0) + 1;
    companionRuns.set(characterId, token);
    try {
      const current = await ipc.companionState(characterId);
      if (!disposed && companionRuns.get(characterId) === token) companionStates[characterId] = current;
    } catch { /* The last available snapshot remains visible while the service reconnects. */ }
  }

  function applyCompanion(characterId: CharacterId, current: CompanionState, preferencesChanged = false) {
    companionRuns.set(characterId, (companionRuns.get(characterId) ?? 0) + 1);
    companionStates[characterId] = current;
    if (preferencesChanged) {
      invalidateFeedback(characterId);
      void refreshPolicy(characterId);
    }
    void refreshProfile(characterId);
  }

  function applyProfile(item: Profile) {
    if (item.policy) {
      policyRuns.set(item.id, (policyRuns.get(item.id) ?? 0) + 1);
      personaPolicies[item.id] = item.policy;
    }
    profiles[item.id] = { ...item, cooler_left: item.cooler_left ?? profiles[item.id]?.cooler_left };
    if (item.cooler_left === 0) conversations[item.id].coolerSource = undefined;
  }

  function invalidateFeedback(characterId: CharacterId) {
    const conversation = conversations[characterId];
    conversation.relatedAnswerId = conversation.coolerSource = undefined;
    for (const item of conversation.exchanges) {
      item.liked = false;
      item.feedbackClosed = true;
      item.canReplyToAdvice = false;
    }
  }

  function personaUpdated(characterId: CharacterId) {
    invalidateFeedback(characterId);
    void refreshPolicy(characterId);
    void refreshCompanion(characterId);
  }

  async function refreshProfile(characterId: CharacterId) {
    const previous = profiles[characterId];
    try {
      const updated = (await ipc.profiles()).find(({ id }) => id === characterId);
      if (updated && !disposed && profiles[characterId] === previous) applyProfile(updated);
    } catch { /* A temporary refresh failure leaves the last server snapshot visible. */ }
  }

  async function initialize(restart = false) {
    if (loading.value) return;
    loading.value = true;
    serviceError.value = '';
    try {
      if (restart) {
        cancelPreparation();
        ++modelLoad;
        modelRoute.value = undefined;
        models.value = [];
        modelBusy.value = false;
        await ipc.restart();
      }
      const [people, existing, prefs] = await Promise.all([ipc.characters(), ipc.profiles(), ipc.settings()]);
      cast.value = people.filter((person) => person.selectable !== false);
      for (const item of existing) applyProfile(item);
      settings.value = visibleSettings(prefs);
      ready = true;
      if (!consideredGameAutostart) {
        consideredGameAutostart = true;
        if (prefs.game_auto_start && prefs.game_allowed?.length && settings.value.character === 'yoruichi') {
          void ipc.gameAutoStart(prefs.game_allowed).then(acceptGameSessionStatus).catch(() => undefined);
        }
      }
      void refreshPolicy(settings.value.character);
      void refreshCompanion(settings.value.character);
    } catch (error) { serviceError.value = errorText(error); }
    finally { loading.value = false; }
    await getDiagnostics();
    if (ready && !serviceError.value) void loadModels();
  }

  function visibleSettings(prefs: Settings): Settings {
    if (!cast.value.length || cast.value.some((person) => person.id === prefs.character)) return prefs;
    const fallback = cast.value.find((person) => person.id === 'yoruichi') ?? cast.value[0];
    return { ...prefs, character: fallback.id };
  }

  function updateSettings(changes: Partial<Settings>): Promise<void> {
    const old = settings.value;
    const version = ++settingsVersion;
    settings.value = { ...old, ...changes };
    settingsWrite = settingsWrite.then(async () => {
      try {
        const saved = await ipc.updateSettings(changes);
        if (version === settingsVersion) settings.value = visibleSettings(saved);
      } catch (error) {
        if (version === settingsVersion) {
          try { settings.value = visibleSettings(await ipc.settings()); }
          catch { settings.value = old; }
        }
        announce(errorText(error));
      }
    });
    return settingsWrite;
  }

  function clearGreeting() {
    clearTimeout(greetingTimer);
    greetingText.value = '';
  }

  function greet(item = profile.value) {
    if (!item || active.value?.character === item.id) return;
    clearGreeting();
    greetingText.value = greeting(item, chat.value.mode, cooler.value || restrainedMood.value);
    greetingTimer = setTimeout(clearGreeting, 3300);
    animate('wave');
  }

  function point() {
    if (active.value?.character !== settings.value.character) animate('point');
  }

  function choose(characterId: CharacterId) {
    if (characterId === settings.value.character || !cast.value.some((person) => person.id === characterId)) return;
    clearGreeting();
    if (active.value || preparation.value) void stop();
    void updateSettings({ character: characterId });
  }

  async function saveProfile(characterId: CharacterId, patch: ProfilePatch): Promise<boolean> {
    const desktopPreferences = Object.keys(patch).every(key => [
      'desktop_initiative', 'walk_auto', 'idle_activities', 'idle_sleep', 'overlay_attention',
    ].includes(key));
    if (profileBusy.value || (!desktopPreferences && active.value?.character === characterId)) return false;
    profileBusy.value = true;
    try {
      applyProfile(await ipc.updateProfile(characterId, patch));
      void refreshPolicy(characterId);
      return true;
    } catch (error) { announce(errorText(error)); return false; }
    finally { profileBusy.value = false; }
  }

  async function setFraming(framing: Framing) {
    const current = profile.value;
    if (!current || profileBusy.value || !availableFramings.value.includes(framing) || framing === preferredFraming.value) return;
    profileBusy.value = true;
    try { applyProfile(await ipc.updateProfile(current.id, { framing })); }
    catch (error) { announce(errorText(error)); }
    finally { profileBusy.value = false; }
  }

  async function resetRelationship(characterId: CharacterId) {
    if (profileBusy.value || active.value?.character === characterId) return false;
    profileBusy.value = true;
    try {
      applyProfile(await ipc.resetRelationship(characterId));
      invalidateFeedback(characterId);
      void refreshPolicy(characterId);
      void refreshCompanion(characterId);
      return true;
    } catch (error) { announce(errorText(error)); return false; }
    finally { profileBusy.value = false; }
  }

  async function giveFeedback(item: Exchange, feedback: Feedback) {
    const characterId = settings.value.character;
    const conversation = chat.value;
    if (item.state !== 'complete' || item.feedbackClosed || !conversation.exchanges.includes(item)
        || profileBusy.value || active.value || clearing.value) return;
    profileBusy.value = true;
    try {
      const result = await ipc.feedback(characterId, item.id, feedback, exchangeThreads.get(item)?.thread ?? conversation.id);
      if (feedback === 'like' || feedback === 'undo') item.liked = feedback === 'like';
      if (feedback === 'cooler') conversation.coolerSource = item.id;
      if (feedback === 'resume_tone') conversation.coolerSource = undefined;
      applyProfile(result);
      if (!result.policy) void refreshPolicy(characterId);
    } catch (error) { announce(errorText(error)); }
    finally { profileBusy.value = false; }
  }

  function capabilityMatches(modelId: string, expected?: ModelRoute, reported?: ModelRoute) {
    const key = modelKey(modelBackend.value, modelId, expected);
    if (expected && reported && modelKey(reported.backend_id, modelId, reported) === key) return true;
    if (key === currentModelKey.value) {
      modelRoute.value = undefined;
      vision.value = 'unknown';
      modelError.value = 'Подключение изменилось. Обнови список моделей.';
    }
    return false;
  }

  async function refreshCapability(id: string, route?: ModelRoute) {
    vision.value = 'unknown';
    const key = currentModelKey.value;
    if (!id || modelBlocked.value) return;
    try {
      const result = await ipc.capability(id, route);
      if (key === currentModelKey.value && !modelBlocked.value && capabilityMatches(id, route, result.route)) vision.value = result.vision;
    } catch { /* a failed capability lookup remains unknown */ }
  }

  async function markCapability(value: 'supported' | 'unsupported') {
    const id = model.value;
    if (!id) return;
    await updateSettings({ vision_overrides: { ...settings.value.vision_overrides, [id]: value } });
    await refreshCapability(id, modelRoute.value);
  }

  async function probeCapability(id = model.value, route = modelRoute.value): Promise<Vision> {
    const key = modelKey(modelBackend.value, id, route);
    if (!id || modelBlocked.value) return 'unknown';
    try {
      const result = await ipc.verifyCapability(id, route);
      if (key !== currentModelKey.value || modelBlocked.value || !capabilityMatches(id, route, result.route)) return 'unknown';
      vision.value = result.vision;
      return vision.value;
    } catch (error) { announce(errorText(error)); return 'unknown'; }
  }

  async function verifyVision() {
    const key = currentModelKey.value;
    if (await ask({ title: 'Проверить поддержку изображений?', text: `Проверочные картинки будут отправлены по адресу ${modelDestination.value}.`,
      accept: 'Проверить' }) === 'accept' && key === currentModelKey.value) await probeCapability();
  }

  async function approveImages(pending: Submission): Promise<'images' | 'text' | 'cancel'> {
    const { request: { model: modelId, route }, attachments } = pending;
    let known: Vision = 'unknown';
    try {
      const result = await ipc.capability(modelId, route);
      if (!stillPreparing(pending) || !capabilityMatches(modelId, route, result.route)) return 'cancel';
      known = result.vision;
    }
    catch { /* unknown models still support an explicit text-only path */ }
    if (!stillPreparing(pending)) return 'cancel';
    if (known === 'unknown') {
      const choice = await ask({ title: 'Модель умеет читать изображения?',
        text: `Пока это неизвестно. Проверочные картинки будут отправлены по адресу ${modelDestination.value}.`,
        accept: 'Проверить модель', alternative: 'Только текст' });
      if (!stillPreparing(pending)) return 'cancel';
      if (choice !== 'accept') return choice === 'alternative' ? 'text' : 'cancel';
      known = await probeCapability(modelId, route);
      if (!stillPreparing(pending)) return 'cancel';
    }
    if (known === 'supported') {
      const choice = await ask({ title: 'Отправить подтверждённые фрагменты?',
        text: `Фрагменты получит ${modelDestination.value}.`, accept: 'С фрагментами', alternative: 'Только текст', attachments,
        question: pending.question });
      return choice === 'accept' ? 'images' : choice === 'alternative' ? 'text' : 'cancel';
    }
    const choice = await ask({ title: 'Отправить только текст?', text: known === 'unsupported'
      ? 'Выбранная модель принимает текст. Подтверждённые фрагменты останутся в черновике.'
      : 'Поддержку изображений подтвердить не удалось. Фрагменты останутся в черновике.', accept: 'Только текст' });
    return choice === 'accept' ? 'text' : 'cancel';
  }

  function setChatMode(next: ChatMode) {
    if (active.value || preparing.value || clearing.value || sceneBusy.value) return;
    chat.value.mode = next;
    if (playingGame()) void refreshCompanion();
  }

  async function setScenario(scenario?: Scenario) {
    if (chat.value.scenario !== scenario) await clearChat(true, scenario);
  }

  async function reportOutcome(outcome: MatchOutcome) {
    const conversation = chat.value;
    const characterId = settings.value.character;
    if (!profile.value || sceneBusy.value) return;
    const at = sceneNow();
    sceneBusy.value = true;
    try {
      const operations = matchOperations.get(characterId) ?? {};
      matchOperations.set(characterId, operations);
      let operation = operations[outcome];
      if (!operation) {
        const current = companionStates[characterId];
        const state = current?.match || current?.match_resolution_required ? current
          : await ipc.companionMatch(characterId, conversation.id, 'current');
        if (state !== current) applyCompanion(characterId, state);
        if (state.match_resolution_required) {
          if (settings.value.character === characterId) announce('Выбери «Следующий матч», чтобы отметить новый исход.');
          return;
        }
        operation = { id: newId(), matchId: state.match?.id };
        operations[outcome] = operation;
      }
      const result = await ipc.reportScene(characterId, conversation.id, operation.id, outcome, operation.matchId);
      applyCompanion(characterId, result);
      delete operations[outcome];
      if (settings.value.character !== characterId) return;
      if (result.match_event?.status === 'conflict') announce('У этого матча уже другой итог. Чтобы отметить новый исход, выбери «Следующий матч».');
      if (result.match_event?.status === 'stale') announce('Матч уже сменился. Проверь текущий матч перед отметкой.');
      if (result.match_event?.status === 'unresolved') announce('Выбери «Следующий матч», чтобы отметить новый исход.');
      matchReaction(result.match_event, at);
    } catch (error) {
      announce(errorText(error));
    } finally { sceneBusy.value = false; }
  }

  function acceptGameSessionStatus(status: GameSessionStatus) {
    if (disposed || status.revision < (gameSession.value?.revision ?? 0)) return;
    gameSession.value = status;
    if (status.phase === 'idle' || status.phase === 'configuring') {
      gameMatchNotice.value = '';
      lastGameAttempt = undefined;
      clearTimeout(gameRetry);
      gameRetry = undefined;
    }
    if (!status.count_results) boundGameMatch = undefined;
    if (!status.auto_enabled || status.game_id !== autoBinding?.gameId || !status.count_results) autoBinding = undefined;
    if (status.auto_enabled) void submitAutoCandidate();
    else void submitGameCandidate();
  }

  async function setGameCountResults(enabled: boolean) {
    if (settings.value.character !== 'yoruichi') return;
    const status = gameSession.value;
    if (status?.auto_enabled || !gameActive.value) {
      const saved = updateSettings({ game_count_results: enabled });
      if (!enabled) {
        autoBinding = undefined;
        if (status?.count_results && status.game_id) {
          acceptGameSessionStatus(await ipc.gameAutoConfigure(false, status.game_id));
        }
      }
      await saved;
      if (enabled) await syncAutoPermission();
      return;
    }
    if (!enabled) {
      acceptGameSessionStatus(await ipc.gameSessionConfigure(false));
      return;
    }
    if (sceneBusy.value) return;
    const revision = gameSession.value?.revision;
    sceneBusy.value = true;
    try {
      const current = await ipc.companionMatch('yoruichi', chat.value.id, 'current');
      if (disposed || !gameActive.value || settings.value.character !== 'yoruichi'
          || gameSession.value?.revision !== revision) return;
      applyCompanion('yoruichi', current);
      if (current.match_resolution_required || !current.match?.id) {
        gameMatchNotice.value = 'Выбери «Следующий матч», чтобы включить учёт.';
        return;
      }
      const binding = { id: current.match.id, settled: Boolean(current.match.outcome) };
      acceptGameSessionStatus(await ipc.gameSessionConfigure(true, binding.id, binding.settled));
      if (gameSession.value?.count_results) boundGameMatch = binding;
    } finally { sceneBusy.value = false; }
  }

  async function syncAutoPermission() {
    const status = gameSession.value;
    if (disposed || sceneBusy.value || !settings.value.game_count_results || settings.value.character !== 'yoruichi'
        || !status?.auto_enabled || status.phase !== 'watching' || status.game_id !== 'synthetic'
        || status.count_results && autoBinding) return;
    sceneBusy.value = true;
    try {
      const current = await ipc.gameMatchContext();
      if (disposed || !settings.value.game_count_results || gameSession.value?.revision !== status.revision
          || settings.value.character !== 'yoruichi') return;
      if (current.match_resolution_required) {
        gameMatchNotice.value = 'Разреши текущий матч перед началом автоматического учёта.';
        return;
      }
      const binding = { gameId: status.game_id, epoch: current.epoch, matchId: current.match?.id ?? null };
      const configured = await ipc.gameAutoConfigure(true, binding.gameId, binding.epoch, binding.matchId);
      if (configured.count_results && configured.game_id === binding.gameId && settings.value.game_count_results) {
        autoBinding = binding;
      }
      acceptGameSessionStatus(configured);
    } catch (error) {
      if (gameSession.value?.revision === status.revision) gameMatchNotice.value = errorText(error);
    } finally { sceneBusy.value = false; }
  }

  async function syncGameMatch() {
    if (!gameSession.value?.count_results || gameSession.value.auto_enabled
        || settings.value.character !== 'yoruichi' || !match.value?.id) return;
    const binding = { id: match.value.id, settled: Boolean(match.value.outcome) };
    if (boundGameMatch?.id === binding.id && boundGameMatch.settled === binding.settled) return;
    boundGameMatch = binding;
    try { acceptGameSessionStatus(await ipc.gameSessionConfigure(true, binding.id, binding.settled)); }
    catch {
      if (boundGameMatch === binding) boundGameMatch = undefined;
    }
  }

  async function submitGameCandidate() {
    const status = gameSession.value;
    const candidate = status?.candidate;
    if (disposed || !status?.count_results || status.phase !== 'watching' || !candidate || sceneBusy.value
        || settings.value.character !== 'yoruichi' || matchResolutionRequired.value
        || match.value?.id !== candidate.match_id || match.value.outcome || candidate.remaining_ms <= 0) return;
    if (lastGameAttempt?.id !== candidate.id) {
      clearTimeout(gameRetry);
      gameRetry = undefined;
      lastGameAttempt = { id: candidate.id, attempts: 0, finished: false };
    }
    const attempt = lastGameAttempt;
    if (attempt.finished || attempt.attempts >= 2 || gameRetry) return;
    attempt.attempts++;
    sceneBusy.value = true;
    const received = sceneNow();
    try {
      const result = await ipc.reportGameSession(chat.value.id, status.revision, candidate.id, candidate.match_id);
      attempt.finished = true;
      if (!result || disposed || settings.value.character !== 'yoruichi' || match.value?.id !== candidate.match_id) return;
      const event = result.state.match_event;
      applyCompanion('yoruichi', result.state);
      if (event?.status !== 'recorded' || event.match_id !== candidate.match_id) return;
      const latest = gameSession.value;
      if (latest?.revision !== status.revision || latest.phase !== 'watching' || !latest.count_results) return;
      gameMatchNotice.value = settings.value.speech_game ? 'Результат замечен.' : 'Результат замечен, комментарии выключены.';
      // Rust supplies the remaining budget after the write. Charge the full IPC trip as a conservative margin.
      const remaining = (result.remaining_ms ?? 0) - (sceneNow() - received);
      if (remaining > 0) matchReaction(event, sceneNow() - (5000 - Math.min(5000, remaining)), true);
    } catch {
      if (disposed || gameSession.value?.revision !== status.revision || !gameSession.value.count_results) return;
      if (attempt.attempts < 2) {
        gameRetry = setTimeout(() => {
          gameRetry = undefined;
          void submitGameCandidate();
        }, 400);
      } else {
        attempt.finished = true;
        gameMatchNotice.value = 'Не удалось подтвердить запись результата.';
      }
    } finally { sceneBusy.value = false; }
  }

  async function submitAutoCandidate() {
    const status = gameSession.value;
    const candidate = status?.auto_candidate;
    const binding = autoBinding;
    if (disposed || sceneBusy.value || !status?.auto_enabled || !status.count_results || status.phase !== 'watching'
        || !candidate || !binding || settings.value.character !== 'yoruichi' || candidate.remaining_ms <= 0
        || status.game_id !== candidate.game_id || binding.gameId !== candidate.game_id
        || binding.epoch !== candidate.epoch || binding.matchId !== (candidate.match_id ?? null)
        || candidate.kind === 'result' && match.value?.id === binding.matchId && match.value?.outcome) return;
    if (lastGameAttempt?.id !== candidate.id) {
      clearTimeout(gameRetry);
      gameRetry = undefined;
      lastGameAttempt = { id: candidate.id, attempts: 0, finished: false };
    }
    const attempt = lastGameAttempt;
    if (attempt.finished || attempt.attempts >= 2 || gameRetry) return;
    attempt.attempts++;
    sceneBusy.value = true;
    const received = sceneNow();
    try {
      const report = await ipc.reportAutoGame(chat.value.id, status.revision, candidate.id);
      attempt.finished = true;
      if (!report || disposed || settings.value.character !== 'yoruichi') return;
      if (gameSession.value?.revision !== status.revision || autoBinding !== binding) {
        void refreshCompanion('yoruichi');
        return;
      }
      applyCompanion('yoruichi', report.state);
      if (candidate.kind === 'start') {
        const started = report.state.match;
        if (started?.game_id === binding.gameId && report.state.transition_match_id === started.id
            && (report.remaining_ms ?? 0) > 0) {
          autoBinding = { ...binding, matchId: started.id };
          acceptGameSessionStatus(await ipc.gameAutoConfigure(true, binding.gameId, binding.epoch, started.id, candidate.id));
          gameMatchNotice.value = 'Начало боя подтверждено.';
        }
        return;
      }
      const event = report.state.match_event;
      if (event?.status !== 'recorded' || event.match_id !== binding.matchId) return;
      gameMatchNotice.value = settings.value.speech_game ? 'Результат замечен.' : 'Результат замечен, комментарии выключены.';
      const remaining = (report.remaining_ms ?? 0) - (sceneNow() - received);
      if (remaining > 0) matchReaction(event, sceneNow() - (5000 - Math.min(5000, remaining)), true);
    } catch {
      if (disposed || gameSession.value?.revision !== status.revision || !gameSession.value.count_results) return;
      if (attempt.attempts < 2) {
        gameRetry = setTimeout(() => {
          gameRetry = undefined;
          void submitAutoCandidate();
        }, 400);
      } else {
        attempt.finished = true;
        gameMatchNotice.value = 'Не удалось подтвердить игровое событие.';
      }
    } finally { sceneBusy.value = false; }
  }

  async function nextMatch() {
    const conversation = chat.value;
    const characterId = settings.value.character;
    if (!profile.value || sceneBusy.value) return;
    sceneBusy.value = true;
    const operationId = nextMatchOperations.get(characterId) ?? newId();
    nextMatchOperations.set(characterId, operationId);
    try {
      const state = await ipc.companionMatch(characterId, conversation.id, 'next', operationId, match.value?.id, true);
      applyCompanion(characterId, state);
      if (state.transition_status === 'stale' && settings.value.character === characterId) {
        announce('Текущий матч уже сменился.');
      }
      if (characterId === 'yoruichi') {
        gameMatchNotice.value = '';
        if (autoBinding && gameSession.value?.count_results && state.match?.game_id === autoBinding.gameId) {
          autoBinding = { ...autoBinding, matchId: state.match.id };
          acceptGameSessionStatus(await ipc.gameAutoConfigure(true, autoBinding.gameId, autoBinding.epoch, autoBinding.matchId));
        } else {
          await syncGameMatch();
        }
      }
      matchOperations.delete(characterId);
      nextMatchOperations.delete(characterId);
      if (settings.value.character === characterId && utterance.value?.source.kind === 'match') stopUtterance();
    } catch (error) { announce(errorText(error)); }
    finally { sceneBusy.value = false; }
  }

  function desktopAction(action: DesktopAction) {
    if (action === 'victory' || action === 'defeat') void reportOutcome(action === 'victory' ? 'win' : 'loss');
    else if (action === 'next_match') void nextMatch();
    else if (action === 'quiet') {
      if (utterance.value?.source.kind !== 'reply') stopUtterance();
      void updateSettings({ speech_quiet: !settings.value.speech_quiet });
    } else if (action === 'stop_utterance') {
      clearTimeout(thoughtTimer);
      stopUtterance();
    }
    else if (action === 'stop_answer') void stop();
    else if (action === 'open_reply') openAnswer();
    else if (action === 'game_auto_stopped' && settings.value.game_auto_start) void updateSettings({ game_auto_start: false });
  }

  function startCompare() {
    chat.value.draft = compareExample;
    chat.value.compareDraft = compareExample;
    chat.value.relatedAnswerId = undefined;
    chat.value.discussChoice = chat.value.missingAdvice = undefined;
  }

  function canReplyTo(item: Exchange) {
    return item.state === 'complete' && item.canReplyToAdvice && chat.value.exchanges.includes(item)
      && exchangeThreads.get(item)?.key === currentModelKey.value;
  }

  function replyTo(item: Exchange) {
    if (!canReplyTo(item)) return;
    chat.value.relatedAnswerId = item.id;
    chat.value.compareDraft = undefined;
    chat.value.discussChoice = chat.value.missingAdvice = undefined;
  }

  function discussChoice() {
    if (active.value || preparing.value || clearing.value) return;
    chat.value.discussChoice = true;
    chat.value.relatedAnswerId = chat.value.compareDraft = undefined;
    chat.value.missingAdvice = undefined;
  }

  function clearAdviceLink() {
    chat.value.relatedAnswerId = chat.value.missingAdvice = undefined;
  }

  function retryAsNew() {
    clearAdviceLink();
    void submit();
  }

  function stillPreparing(pending: Submission) {
    return !disposed && preparation.value === pending && pending.conversation === chat.value && !modelBlocked.value
      && pending.scope.key === currentModelKey.value;
  }

  function cancelPreparation(notice = 'Подготовка запроса остановлена.') {
    const pending = preparation.value;
    if (!pending) return false;
    preparation.value = undefined;
    answerPrompt('cancel');
    pending.conversation.notice = notice;
    return true;
  }

  async function submit(sendAsIs = false, returnToOverlay = false, compact = false) {
    const characterId = settings.value.character;
    const conversation = conversations[characterId];
    const question = conversation.draft.trim();
    const modelId = model.value;
    if (!question || !profiles[characterId] || serviceError.value || active.value || clearing.value || preparing.value || pendingCrop.value
        || inputBusy.value || profileBusy.value || sceneBusy.value || captureBusy.value || prompt.value || modelBlocked.value) return;
    const key = currentModelKey.value;
    const previous = modelThreads.get(conversation);
    const scope = {
      key,
      thread: previous?.key && key && previous.key !== key ? newId() : previous?.thread ?? conversation.id,
    };
    const sameScope = (item: Exchange) => {
      const owner = exchangeThreads.get(item);
      return owner?.key === scope.key && owner.thread === scope.thread;
    };
    const related = conversation.relatedAnswerId;
    const pending: Submission = {
      conversation, question, compact, scope, version: composerVersions.get(characterId) ?? 0,
      attachments: conversation.attachments.map(item => ({ ...item })),
      request: {
        character: characterId, model: modelId, route: modelRoute.value ? { ...modelRoute.value } : undefined,
        thread_id: scope.thread, messages: buildMessages(conversation.exchanges.filter(sameScope), question),
        mode: conversation.mode, scenario: conversation.scenario,
        related_answer_id: related && conversation.exchanges.some(item => item.id === related && sameScope(item)) ? related : undefined,
        match_id: companionStates[characterId]?.match?.id, discuss_choice: conversation.discussChoice,
        return_to_overlay: returnToOverlay || undefined, compact_reply: compact || returnToOverlay || undefined,
        send_as_is: sendAsIs, compare_shortcut: !sendAsIs && conversation.compareDraft === question,
      },
    };
    preparation.value = pending;
    conversation.notice = '';
    try {
      let choice: 'images' | 'text' | 'cancel' = 'text';
      if (pending.attachments.length && modelId) choice = await approveImages(pending);
      else if (pending.attachments.length) {
        const answer = await ask({ title: 'Отправить только текст?',
          text: 'Чтобы разобрать фрагменты, выбери модель. Снимки останутся в черновике.', accept: 'Только текст' });
        if (answer !== 'accept') choice = 'cancel';
      }
      if (choice !== 'cancel' && stillPreparing(pending)) {
        preparation.value = undefined;
        void runChat(pending, choice === 'images');
      }
    } finally {
      if (preparation.value === pending) {
        if (!stillPreparing(pending)) conversation.notice = 'Подключение изменилось. Проверь получателя и повтори отправку.';
        preparation.value = undefined;
      }
    }
  }

  async function runChat(pending: Submission, withImages: boolean) {
    const { conversation, question, compact, request, scope } = pending;
    const { character: characterId, return_to_overlay: returnToOverlay } = request;
    const id = newId();
    const attachments = withImages ? pending.attachments : [];
    const item = reactive<Exchange>({ id, question, answer: '', attachmentCount: attachments.length, state: 'thinking' });
    const start = sceneNow();
    const kind = !request.send_as_is && (request.scenario === 'compare' || request.compare_shortcut) ? 'compare' : 'reflect';
    const sameDraft = () => conversations[characterId] === conversation
      && (composerVersions.get(characterId) ?? 0) === pending.version;
    const clearSentDraft = () => {
      if (!sameDraft()) return;
      conversation.draft = '';
      if (withImages) conversation.attachments = [];
      conversation.relatedAnswerId = conversation.compareDraft = undefined;
      conversation.discussChoice = undefined;
    };
    let first: number | null = null;
    let terminal = false;
    let done = false;
    let cancelled = false;
    let local = false;
    let incomplete = false;
    let notice = '';
    let failure = '';
    let sceneResult: MatchEvent | undefined;
    let returned: Promise<Mode | undefined> | undefined;
    let receivedTerminal: (() => void) | undefined;
    const terminalEvent = new Promise<void>((resolve) => { receivedTerminal = resolve; });
    if (characterId === settings.value.character) {
      clearGreeting();
      answerReady.value = pendingReply.value = undefined;
      stopUtterance();
    }
    active.value = { id, character: characterId, stopping: false, finished: false, started: start, kind,
      publicTurn: { first: null, last: null, pointed: false } };
    if (characterId === settings.value.character && director.begin(epoch, id, start, undefined, kind)) sampleAnimation(start);
    scheduleThought(active.value);
    conversation.notice = '';
    conversation.missingAdvice = undefined;
    conversation.bypass = false;
    modelThreads.set(conversation, scope);
    exchangeThreads.set(item, scope);
    conversation.exchanges.push(item);
    if (compact) closeSurface();
    try {
      await ipc.startChat({
        ...request, request_id: id, images: attachments.map(({ url }) => url), images_confirmed: withImages,
      }, (event) => {
        const task = active.value;
        if (terminal || task?.id !== id || event.request_id !== id) return;
        if (event.accepted && returnToOverlay && !returned && !task.stopping && conversation === chat.value) {
          returned = setMode(lastOverlayMode);
        }
        if (event.local || event.notice !== undefined) {
          local = true;
          notice = event.notice ?? notice;
          if (director.end(epoch, id, sceneNow(), 'cancelled')) sampleAnimation();
        }
        const current = profiles[characterId];
        if (current && (event.policy || event.cooler_left !== undefined)) {
          applyProfile({ ...current, policy: request.mode === 'chat' ? event.policy : undefined,
            cooler_left: event.cooler_left ?? current.cooler_left });
        }
        const emotion = companionStates[characterId];
        if (emotion && event.mood) companionStates[characterId] = { ...emotion, mood: event.mood };
        if (typeof event.delta === 'string' && !task.stopping) {
          item.answer += event.delta;
          if (!local && event.delta.trim()) {
            const now = sceneNow();
            if (first === null) removeThought(id);
            first ??= now;
            item.state = 'talking';
            task.publicTurn.first ??= now;
            task.publicTurn.last = now;
            if (director.data(epoch, id, now, event.delta) && animation.value.clip !== 'off') sampleAnimation(now);
          }
        }
        if (event.can_reply_to_advice) item.canReplyToAdvice = true;
        if (event.match_event) sceneResult = event.match_event;
        if (event.cancelled || event.error || event.done) {
          terminal = true;
          task.finished = true;
          done = event.done === true && !task.stopping;
          cancelled = event.cancelled === true || task.stopping;
          failure = event.error ?? '';
          incomplete = event.incomplete === true;
          removeThought(id);
          if (director.end(epoch, id, sceneNow(), done ? 'done' : cancelled ? 'cancelled' : 'error')) sampleAnimation();
          streamStatus.value = '';
          receivedTerminal?.();
        }
      });
      if (!terminal) {
        // The command result and channel messages can reach the WebView in separate callbacks.
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const closed = new Promise<void>((resolve) => { timeout = setTimeout(resolve, 1200); });
        await Promise.race([terminalEvent, closed]);
        clearTimeout(timeout);
      }
    } catch (error) { failure = errorText(error); }

    terminal = true;
    removeThought(id);
    if (director.end(epoch, id, sceneNow(), 'error')) sampleAnimation();
    streamStatus.value = '';

    const stopping = active.value?.id === id && active.value.stopping;
    if (done && local) {
      if (!notice && item.answer.trim()) item.state = 'local';
      else conversation.exchanges = conversation.exchanges.filter((entry) => entry !== item);
      conversation.notice = notice;
      conversation.bypass = !sceneResult;
      if (sceneResult || compact && item.state === 'local') clearSentDraft();
    } else if (done && item.answer.trim()) {
      item.state = 'complete';
      clearSentDraft();
      item.timing = `До первого фрагмента ${intervalSeconds((first ?? start) - start)} · Всего ${intervalSeconds(sceneNow() - start)}`;
      void refreshProfile(characterId).then(() => {
        if (cooler.value && characterId === settings.value.character) return refreshPolicy(characterId);
      });
    } else {
      item.state = cancelled || stopping ? 'cancelled' : 'error';
      conversation.notice = item.state === 'cancelled' ? 'Ответ остановлен.' : failure || 'Поток оборвался. Повтори запрос.';
      if (sameDraft() && request.related_answer_id && /совет.{0,90}(?:разговор|новый вопрос)/iu.test(failure)) conversation.missingAdvice = true;
    }
    const ticket = (returnToOverlay || compact) && done && (item.state === 'complete' || compact && item.state === 'local')
      ? { requestId: id, profileId: characterId, threadId: conversation.id, sceneEpoch: epoch } : undefined;
    if (ticket && answerBelongs(ticket)) {
      pendingReply.value = ticket;
      if (compact) markAnswerReady(ticket);
    }
    if (active.value?.id === id) active.value = undefined;
    if (returnToOverlay && returned) {
      const destination = await returned;
      if (conversation === chat.value && !active.value && (!done || local)
          && destination && mode.value === destination && destination !== 'panel') {
        await setMode('panel');
      }
    }
    if (conversation === chat.value && !active.value && done) {
      if (ticket && pendingReply.value === ticket) {
        pendingReply.value = undefined;
        const line = !replyHint.value && epoch === ticket.sceneEpoch ? replyCaption(item.answer) : null;
        if (line) caption({ kind: 'reply', requestId: id }, line, 5700, 'speech', ticket);
        else markAnswerReady(ticket);
      } else if (!ticket && !compact) matchReaction(sceneResult, start);
      if (sceneResult?.status === 'conflict') announce('У этого матча уже другой итог. Для нового исхода выбери «Следующий матч».');
      if (sceneResult?.status === 'unresolved') announce('Выбери «Следующий матч», чтобы отметить новый исход.');
    }
    void refreshCompanion(characterId);
    if (failure && !incomplete) void healthCheck();
  }

  async function stop() {
    if (cancelPreparation()) return;
    const task = active.value;
    if (!task || task.stopping || task.finished) return;
    task.stopping = true;
    removeThought(task.id);
    if (director.end(epoch, task.id, sceneNow(), 'cancelled')) sampleAnimation();
    try { await ipc.stopChat(task.id); }
    catch (error) {
      task.stopping = false;
      if (active.value?.id === task.id && !task.finished && settings.value.character === task.character
          && director.begin(epoch, task.id, task.started, task.publicTurn, task.kind)) sampleAnimation();
      announce(errorText(error));
    }
  }

  async function clearChat(newTopic = false, scenario?: Scenario) {
    const id = settings.value.character;
    const conversation = conversations[id];
    if (active.value?.character === id || pendingCrop.value || profileBusy.value || sceneBusy.value || clearing.value || preparing.value) return false;
    const accept = newTopic ? 'Начать новую тему' : 'Очистить';
    const hasContent = Boolean(conversation.exchanges.length || conversation.draft || conversation.attachments.length);
    if (hasContent && await ask({ title: newTopic ? 'Начать новую тему?' : 'Очистить этот диалог?',
      text: newTopic ? 'Текущие сообщения, черновик и фрагменты этой героини будут удалены.'
        : 'Сообщения, черновик и фрагменты будут удалены. Эпизоды можно удалить отдельно во вкладке «Память».',
      accept }) !== 'accept') return false;
    if (conversation !== chat.value) return false;
    clearing.value = true;
    try {
      await ipc.clearConversation(id, modelThreads.get(conversation)?.thread ?? conversation.id);
      if (conversations[id] === conversation) conversations[id] = newConversation(conversation.mode, scenario);
      void refreshCompanion(id);
      return true;
    } catch (error) { announce(errorText(error)); return false; }
    finally { clearing.value = false; }
  }

  function nextCrop() { pendingCrop.value = queue.shift(); }

  async function addFiles(files: FileList | File[], replacement?: number, kind: 'import' | 'paste' = 'import') {
    const id = settings.value.character;
    if (inputBusy.value || pendingCrop.value || active.value?.character === id || captureBusy.value || preparing.value) return;
    const available = replacement === undefined ? 2 - chat.value.attachments.length : 1;
    if (available < 1) return announce('В чат можно добавить до двух фрагментов.');
    const items = Array.from(files);
    if (items.length > available) return announce('Выбери до двух изображений с учётом уже добавленных фрагментов.');
    const generation = ++inputGeneration;
    inputBusy.value = true;
    actionError.value = '';
    try {
      const validated: ImageSource[] = [];
      for (const file of items) {
        await checkImageFile(file);
        if (generation !== inputGeneration) return;
        const label = kind === 'paste' ? 'Из буфера обмена' : file.name || 'Импортированный файл';
        validated.push({ id: newId(), data: file, label, character: id, replace: replacement });
      }
      queue = validated;
      nextCrop();
    } catch (error) {
      if (generation === inputGeneration) announce(errorText(error));
    } finally {
      if (generation === inputGeneration) inputBusy.value = false;
    }
  }

  async function capture(kind: CaptureKind) {
    const character = settings.value.character;
    if ((mode.value !== 'panel' && surface.value?.kind !== 'compose') || captureBusy.value || pendingCrop.value || inputBusy.value ||
        active.value?.character === character || preparing.value || chat.value.attachments.length >= 2) return;
    const task = { id: newId(), character, kind, picking: false };
    captureTask = task;
    actionError.value = '';
    captureBusy.value = true;
    try {
      await getDiagnostics();
      if (captureTask !== task) return;
      const supported = kind === 'window' ? diagnostics.value?.capture_window : diagnostics.value?.capture_display;
      if (!supported) throw new Error(diagnostics.value?.capture_detail || 'Захват недоступен. Можно импортировать файл или вставить изображение.');
      if (!diagnostics.value?.capture_requires_source) {
        await takeCapture(task);
        return;
      }
      const items = await ipc.captureSources(task.id, kind);
      if (captureTask !== task) return;
      if (!items.length) throw new Error(kind === 'window' ? 'Нет доступных видимых окон.' : 'Нет доступных дисплеев.');
      task.picking = true;
      captureSources.value = { kind, items };
    } catch (error) {
      if (captureTask === task) {
        cancelCapture();
        announce(errorText(error));
      }
    }
  }

  function selectCaptureSource(id: string) {
    const task = captureTask;
    if (!task?.picking || !captureSources.value?.items.some((item) => item.id === id)) return;
    task.picking = false;
    captureSources.value = undefined;
    void takeCapture(task, id);
  }

  async function takeCapture(task: CaptureTask, sourceId?: string) {
    try {
      const { preview_data_url, ...native } = await ipc.capture(task.id, task.kind, sourceId);
      if (captureTask !== task) return;
      if (native.capture_id !== task.id || native.source !== task.kind) throw new Error('Получен кадр другого источника.');
      const data = fromCapturePreview(preview_data_url);
      const label = task.kind === 'window' ? 'Снимок окна' : 'Снимок дисплея';
      queue = [{ id: task.id, data, label, character: task.character, capture: native }];
      nextCrop();
    } catch (error) {
      if (captureTask !== task) return;
      cancelCapture();
      const message = errorText(error);
      if (message !== 'Захват отменён.') announce(message);
    } finally {
      if (captureTask === task) {
        captureTask = undefined;
        captureBusy.value = false;
      }
    }
  }

  function releaseCapture(id: string) {
    void ipc.captureCancel(id).catch(() => undefined);
  }

  function cancelCapture() {
    if (captureTask) releaseCapture(captureTask.id);
    captureTask = undefined;
    captureSources.value = undefined;
    captureBusy.value = false;
  }

  function acceptCrop(fragment: Attachment) {
    const source = pendingCrop.value;
    if (!source || source.character !== settings.value.character) return;
    const list = conversations[source.character].attachments;
    if (source.replace !== undefined) list.splice(source.replace, 1, fragment);
    else if (list.length < 2) list.push(fragment);
    if (source.capture) releaseCapture(source.id);
    nextCrop();
  }

  function cancelCrop() {
    if (pendingCrop.value?.capture) releaseCapture(pendingCrop.value.id);
    queue = [];
    pendingCrop.value = undefined;
  }

  function invalidateImages() {
    inputGeneration++;
    inputBusy.value = false;
    cancelCapture();
    cancelCrop();
  }

  function reorder(index: number, offset: number) {
    const list = chat.value.attachments;
    const target = index + offset;
    if (target < 0 || target >= list.length) return;
    const item = list[index];
    list[index] = list[target];
    list[target] = item;
  }

  const overlayState = computed<OverlayState | undefined>(() => {
    const current = profile.value;
    if (!current) return;
    const avatar = avatarSettings(current);
    const surfaceKind = surface.value?.kind;
    const speechBusy = Boolean(active.value || readingReply.value || preparing.value || captureBusy.value || pendingCrop.value
      || prompt.value || compactSurfaceBusy.value);
    const initiative = current.desktop_initiative === true ? (current.tone === 'calm' ? 'rare' : 'event') : 'off';
    return { avatar, name: current.name, view: '2d', mood: mood.value, animation: animation.value,
      scale: settings.value.overlay_scale, reply_ready: Boolean(currentAnswer.value), question_busy: Boolean(active.value || preparing.value),
      question_retry: Boolean(!active.value && !preparing.value && chat.value.draft.trim() && chat.value.notice),
      actions_suppressed: gameBlocksDesktop.value || playingGame(),
      walk: {
        busy: speechBusy || surfaceKind === 'actions' || mode.value === 'panel' && walkMenuOpen.value || gameBlocksDesktop.value,
        speech_busy: speechBusy,
        reduced: reducedMotion.value || !current.motion,
        quiet: chat.value.mode === 'defeat',
        touch: current.overlay_touch ? touchPolicy.value : 'off',
        attention: current.overlay_attention === true && initiative !== 'off',
        initiative,
        tone: current.tone,
        mood: companion.value?.mood.state ?? 'steady',
        walk_auto: current.walk_auto === true,
        walk_pinned: current.walk_pinned === true,
        walk_home: current.walk_home ?? null,
        pinned_anchor: current.pinned_anchor ?? null,
        idle_activities: current.idle_activities === true,
        idle_sleep: current.idle_sleep === true,
        walk_obstacles: current.walk_obstacles ?? [],
        walk_weights: current.walk_weights ?? { idle: 55, activity: 25, walk: 20 },
        overlay_drag: current.overlay_drag !== false,
      },
    };
  });

  function publishOverlay(state: OverlayState) {
    overlayPublish = overlayPublish.catch(() => undefined).then(() => {
      if (!disposed) return ipc.publish(state);
    });
    return overlayPublish;
  }

  function handleMode(event: ModeEvent) {
    modeEventVersion++;
    if (event.mode !== mode.value) {
      if (event.mode === 'hidden') {
        cancelPreparation();
        clearTimeout(thoughtTimer);
        markAnswerReady(pendingReply.value);
        pendingReply.value = undefined;
      }
      stopUtterance(undefined, true);
    }
    mode.value = event.mode;
    if (event.mode === 'observe' || event.mode === 'desktop') lastOverlayMode = event.mode;
    if (event.detail) announce(event.detail);
  }

  async function setMode(next: Mode) {
    actionError.value = '';
    try {
      if ((next === 'observe' || next === 'desktop') && overlayState.value) await publishOverlay(overlayState.value);
      const version = modeEventVersion;
      const result = await ipc.mode(next);
      if (modeEventVersion === version) handleMode(result);
      await getDiagnostics();
      return result.mode;
    } catch (error) { announce(errorText(error)); }
  }

  async function togglePin() {
    if (!profile.value) return;
    try {
      await ipc.walkAction('pin');
    } catch (error) { announce(errorText(error)); }
  }

  async function configureShortcut(value: string) {
    try {
      diagnostics.value = await ipc.shortcut(value.trim() || null);
      await updateSettings({ shortcut: value.trim() });
    } catch (error) { announce(errorText(error)); }
  }

  async function configureQuestionShortcut(value: string) {
    try { diagnostics.value = await ipc.questionShortcut(value.trim() || null); }
    catch (error) { announce(errorText(error)); }
  }

  async function quit() {
    try { await ipc.quit(); }
    catch (error) { announce(errorText(error)); }
  }

  watch([model, modelRoute, modelBlocked], ([id, route, blocked]) => {
    if (preparation.value && !stillPreparing(preparation.value)) {
      cancelPreparation('Подключение изменилось. Проверь получателя и повтори отправку.');
    }
    const related = chat.value.exchanges.find(item => item.id === chat.value.relatedAnswerId);
    if (!blocked && related && exchangeThreads.get(related)?.key !== currentModelKey.value) clearAdviceLink();
    void refreshCapability(id, route);
  });
  watch(() => settings.value.character, (id) => {
    if (id !== 'yoruichi' && gameActive.value) void ipc.gameSessionStop().then(acceptGameSessionStatus).catch(() => undefined);
    if (ready) {
      void refreshPolicy(id);
      void refreshCompanion(id);
    }
  });
  watch([() => match.value?.id, () => match.value?.outcome], () => void syncGameMatch());
  watch([() => gameSession.value?.auto_enabled, () => gameSession.value?.phase, () => gameSession.value?.game_id,
    () => gameSession.value?.count_results, () => settings.value.game_count_results, () => match.value?.id],
  () => void syncAutoPermission());
  watch(sceneBusy, (busy) => {
    if (busy) return;
    if (gameSession.value?.auto_enabled) void submitAutoCandidate();
    else void submitGameCandidate();
  });
  watch([() => chat.value.id, mode], invalidateImages, { flush: 'sync' });
  watch([() => chat.value.id, () => settings.value.character], () => { answerReady.value = undefined; }, { flush: 'sync' });
  watch([sceneLook, () => settings.value.character], async ([look, owner], _, onCleanup) => {
    let current = true;
    onCleanup(() => { current = false; });
    if (scenePack.value?.lookId !== look) scenePack.value = null;
    const pack = await loadPack(look, owner);
    if (current) scenePack.value = pack;
  }, { immediate: true });
  watch([() => chat.value.id, sceneLook, effectiveFraming], resetAnimationScene, { flush: 'sync' });
  watch([mode, sceneMotion, reducedMotion, panelVisible, waiting, gesturesAvailable, sceneAnimated, cooler, restrainedMood, () => chat.value.mode],
    animationDisplay, { immediate: true, flush: 'sync' });
  watch(overlayState, (state) => {
    if (state) void publishOverlay(state).catch(() => undefined);
  });
  watch([() => settings.value.speech_quiet, () => settings.value.speech_mode, captureBusy, panelVisible,
    playingGame, () => settings.value.speech_game],
    ([quiet, display, capturing, panelShown, game, allowGame]) => {
      if (capturing) clearTimeout(thoughtTimer);
      if (quiet || display !== 'speech' || capturing || mode.value === 'panel' && !panelShown || game && !allowGame) {
        stopUtterance(undefined, true);
      }
    }, { flush: 'sync' });

  function updateVisibility() { panelVisible.value = !document.hidden; }
  function updateMotionPreference(event: MediaQueryListEvent) { reducedMotion.value = event.matches; }

  onMounted(() => {
    void initialize();
    document.addEventListener('visibilitychange', updateVisibility);
    motionPreference.addEventListener('change', updateMotionPreference);
    void ipc.onMode('main', handleMode).then((listener) => {
      if (disposed) listener();
      else modeListener = listener;
    }).catch(() => undefined);
    void ipc.onSurface(handleSurface).then((listener) => {
      if (disposed) { listener(); return; }
      surfaceListener = listener;
      return syncSurface('closed');
    }).catch(() => undefined);
    void ipc.onService(() => void healthCheck()).then((listener) => {
      if (disposed) listener();
      else serviceListener = listener;
    }).catch(() => undefined);
    void ipc.onGameSession(acceptGameSessionStatus).then((listener) => {
      if (disposed) { listener(); return; }
      gameSessionListener = listener;
      return ipc.gameSessionStatus().then(acceptGameSessionStatus);
    }).catch(() => undefined);
    void ipc.onDesktopAction(desktopAction).then((listener) => {
      if (disposed) listener();
      else desktopActionListener = listener;
    }).catch(() => undefined);
    void ipc.onUtteranceDisposition(receiveDisposition).then((listener) => {
      if (disposed) listener();
      else utteranceDispositionListener = listener;
    }).catch(() => undefined);
    void ipc.onWalkProfile((characterId, changes) => {
      if (disposed || characterId !== settings.value.character || !profiles[characterId]) return;
      void ipc.updateProfile(characterId, changes).then((profile) => {
        if (!disposed) applyProfile(profile);
      }).catch((error) => announce(errorText(error)));
    }).then((listener) => {
      if (disposed) listener();
      else walkProfileListener = listener;
    }).catch(() => undefined);
    heartbeat = setInterval(() => {
      void healthCheck();
      if (ready && !active.value && !profileBusy.value && !serviceError.value) {
        void refreshProfile(settings.value.character);
        if (!sceneBusy.value) void refreshCompanion(settings.value.character);
      }
    }, 3500);
  });

  onBeforeUnmount(() => {
    disposed = true;
    keepActions();
    invalidateImages();
    modeListener?.();
    surfaceListener?.();
    serviceListener?.();
    gameSessionListener?.();
    clearTimeout(gameRetry);
    desktopActionListener?.();
    utteranceDispositionListener?.();
    walkProfileListener?.();
    document.removeEventListener('visibilitychange', updateVisibility);
    motionPreference.removeEventListener('change', updateMotionPreference);
    clearInterval(heartbeat);
    clearGreeting();
    clearTimeout(animationTimer);
    clearTimeout(thoughtTimer);
    stopUtterance();
    answerPrompt('cancel');
  });

  return {
    cast, profiles, profile, companion, match, matchResolutionRequired, character, chat, settings, diagnostics, mode, models, model,
    backendLabels, modelBackend, backendChanging, chooseBackend, chooseModel, modelNotice, modelBlocked, modelDestination, otherModelHistory,
    serviceError, actionError, vision,
    surface, showSurface, syncSurface, closeSurface, readItem, currentAnswer,
    active, loading, modelBusy, captureBusy, profileBusy, sceneBusy, preparing, inputBusy, clearing, greetingText, mood, animation, pendingCrop, prompt,
    gameSession, gameMatchNotice, setGameCountResults, acceptGameSessionStatus,
    cooler, gesturesAvailable, gesturesEnabled, setGesturesEnabled, gesture, setPreviewLook, streamStatus, utterance,
    previewUtterance, stopUtterance, nextMatch, discussChoice, retryAsNew, answerReady, revealConversation, openAnswer, replyHint,
    scenePack, packageView, sceneAnimated, availableFramings, effectiveFraming, preferredFraming, setFraming,
    answerPrompt, ask, announce, initialize, getDiagnostics, loadModels, choose, greet, point, submit, stop, clearChat, saveProfile,
    setChatMode, setScenario, reportOutcome, startCompare, canReplyTo, replyTo, giveFeedback, resetRelationship, personaUpdated,
    applyCompanion, refreshCompanion,
    addFiles, capture, captureSources, selectCaptureSource, cancelCapture, acceptCrop, cancelCrop, reorder, setMode,
    updateSettings, markCapability, verifyVision, configureShortcut, configureQuestionShortcut, quit,
    togglePin, walkMenuOpen, overlaySpace, refreshOverlaySpace, desktopInitiativeReason, hoverActions,
  };
}
