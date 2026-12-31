import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue';
import { actionDuration, isAnimatedLook } from '../../web/atelier/assets.js';
import { createDirector, samePlayback } from './director';
import type { AnimationFrame, Clip, Gesture, PublicTurn } from './director';
import { avatarSettings, buildMessages, compareExample, greeting, newConversation, newId } from './domain';
import type { Attachment, Conversation, Exchange } from './domain';
import { checkImageFile, fromCapturePreview } from './image';
import { errorText, ipc } from './ipc';
import type { CaptureKind, CaptureSourceChoice, NativeCapture } from './ipc';
import type {
  Character, CharacterId, ChatMode, CompanionState, Diagnostics, Feedback, MatchOutcome, Mode, ModeEvent,
  Mood, OverlayState, PersonaPolicy, Profile, ProfilePatch, Scenario, Settings, Vision,
} from './types';

type Choice = 'accept' | 'cancel' | 'alternative';
interface Prompt { title: string; text: string; accept: string; alternative?: string }
interface ImageSource {
  id: string;
  data: Blob;
  label: string;
  character: CharacterId;
  replace?: number;
  capture?: NativeCapture;
}
interface CaptureTask { id: string; character: CharacterId; kind: CaptureKind; picking: boolean }
interface Run { id: string; character: CharacterId; stopping: boolean; finished: boolean; started: number; publicTurn: PublicTurn }

const defaultSettings = (): Settings => ({ character: 'nika', model: '', overlay_scale: 1, shortcut: '' });
const intervalSeconds = (milliseconds: number) => `${(milliseconds / 1000).toFixed(2).replace('.', ',')} с`;
const moodForClip: Record<Clip, Mood> = {
  off: 'idle', still: 'idle', idle: 'idle', think: 'thinking', talk: 'talking',
  point: 'point', wave: 'wave', joy: 'happy', shy: 'warm',
};
const strictPolicy: PersonaPolicy = { initiative: 'off', touch: 'off', waiting: 'still' };

export function useDesktop() {
  const cast = ref<Character[]>([]);
  const profiles = reactive<Partial<Record<CharacterId, Profile>>>({});
  const personaPolicies = reactive<Partial<Record<CharacterId, PersonaPolicy>>>({});
  const policyRuns = new Map<CharacterId, number>();
  const companionStates = reactive<Partial<Record<CharacterId, CompanionState>>>({});
  const companionRuns = new Map<CharacterId, number>();
  const conversations = reactive<Record<CharacterId, Conversation>>({
    nika: newConversation(),
    rin: newConversation(),
    mira: newConversation(),
    yoruichi: newConversation(),
    blair: newConversation(),
  });
  const settings = ref<Settings>(defaultSettings());
  const mode = ref<Mode>('panel');
  const character = computed(() => cast.value.find((candidate) => candidate.id === settings.value.character));
  const profile = computed(() => profiles[settings.value.character]);
  const companion = computed(() => companionStates[settings.value.character]);
  const chat = computed(() => conversations[settings.value.character]);
  const diagnostics = ref<Diagnostics>();
  const models = ref<string[]>([]);
  const model = computed(() => models.value.includes(settings.value.model) ? settings.value.model : models.value[0] ?? '');
  const vision = ref<Vision>('unknown');
  const modelError = ref('');
  const serviceError = ref('');
  const actionError = ref('');
  const modelBusy = ref(false);
  const loading = ref(false);
  const captureBusy = ref(false);
  const captureSources = shallowRef<{ kind: CaptureKind; items: CaptureSourceChoice[] }>();
  const profileBusy = ref(false);
  const sceneBusy = ref(false);
  const clearing = ref(false);
  const preparing = ref(false);
  const inputBusy = ref(false);
  const active = ref<Run>();
  const greetingText = ref('');
  const gesturesEnabled = ref(false);
  const previewLook = ref<string>();
  const previewMotion = ref<boolean>();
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
  const cooler = computed(() => (profile.value?.cooler_left ?? Number(Boolean(chat.value.coolerSource))) > 0);
  const restrainedMood = computed(() => companion.value?.mood.state === 'focus' || companion.value?.mood.state === 'low');
  const policy = computed(() => personaPolicies[settings.value.character] ?? profile.value?.policy ?? strictPolicy);
  const waiting = computed<PersonaPolicy['waiting']>(() => {
    if (chat.value.mode === 'defeat') return 'still';
    const preference = policy.value.waiting;
    return (cooler.value || restrainedMood.value) && preference !== 'still' ? 'calm' : preference;
  });
  const gesturesAvailable = computed(() => mode.value === 'panel' && panelVisible.value && !reducedMotion.value
    && sceneMotion.value && isAnimatedLook(sceneLook.value) && policy.value.touch !== 'off'
    && !cooler.value && chat.value.mode !== 'defeat');

  function sampleAnimation(now = performance.now()) {
    clearTimeout(animationTimer);
    const run = ++timerRun;
    if (disposed) return;
    const { epoch, requestId, serial, clip, cue, nextAt, pointed, changed } = director.sample(now);
    if (requestId && active.value?.id === requestId && pointed) active.value.publicTurn.pointed = true;
    if (changed || cue !== animation.value.cue) animation.value = { epoch, requestId, serial, clip, cue };
    if (nextAt === undefined) return;
    const ticket = { epoch, requestId, serial, run };
    animationTimer = setTimeout(() => {
      if (samePlayback(ticket, { ...animation.value, run: timerRun })) sampleAnimation();
    }, Math.max(0, nextAt - performance.now()));
  }

  function animationDisplay() {
    const hide = mode.value === 'hidden' || (mode.value === 'panel' && !panelVisible.value);
    director.display({ hide, reduce: reducedMotion.value || !sceneMotion.value || !isAnimatedLook(sceneLook.value), wait: waiting.value });
    if (!gesturesAvailable.value && gesturesEnabled.value) {
      gesturesEnabled.value = false;
      director.cancelTouch();
    }
    sampleAnimation();
  }

  function resetAnimationScene() {
    epoch = director.reset();
    const run = active.value;
    if (run?.character === settings.value.character && !run.stopping && !run.finished) {
      director.begin(epoch, run.id, run.started, run.publicTurn);
    }
    gesturesEnabled.value = false;
    animationDisplay();
  }

  function animate(action: Gesture) {
    if (director.touch(epoch, performance.now(), action, actionDuration(moodForClip[action]))) sampleAnimation();
  }

  function gesture(action: Gesture) {
    if (!gesturesEnabled.value || !gesturesAvailable.value) return;
    if (restrainedMood.value || (policy.value.touch === 'reserved' && (action === 'joy' || action === 'shy'))) animate('think');
    else if (policy.value.touch === 'friendly' && action === 'joy') animate('wave');
    else animate(action);
  }

  function setGesturesEnabled(enabled: boolean) {
    if (!enabled && gesturesEnabled.value) {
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

  async function healthCheck() {
    const previous = diagnostics.value?.service_ready;
    await getDiagnostics();
    if (!loading.value && (!ready || serviceError.value) && diagnostics.value?.service_ready) void initialize();
    if (ready && !loading.value && previous && diagnostics.value?.service_ready === false) {
      serviceError.value = diagnostics.value.service_error || 'Локальная служба Companion Lab остановилась.';
    }
  }

  async function loadModels() {
    if (modelBusy.value) return;
    modelBusy.value = true;
    try {
      models.value = (await ipc.models()).models;
      modelError.value = models.value.length ? '' : 'Загрузи модель в LM Studio и обнови список.';
    } catch (error) {
      models.value = [];
      modelError.value = errorText(error);
    } finally { modelBusy.value = false; }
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
      if (restart) await ipc.restart();
      const [people, existing, prefs] = await Promise.all([ipc.characters(), ipc.profiles(), ipc.settings()]);
      cast.value = people;
      for (const item of existing) applyProfile(item);
      settings.value = prefs;
      ready = true;
      void refreshPolicy(prefs.character);
      void refreshCompanion(prefs.character);
    } catch (error) { serviceError.value = errorText(error); }
    finally { loading.value = false; }
    await getDiagnostics();
    if (ready && !serviceError.value) void loadModels();
  }

  function updateSettings(changes: Partial<Settings>): Promise<void> {
    const old = settings.value;
    const version = ++settingsVersion;
    settings.value = { ...old, ...changes };
    settingsWrite = settingsWrite.then(async () => {
      try {
        const saved = await ipc.updateSettings(changes);
        if (version === settingsVersion) settings.value = saved;
      } catch (error) {
        if (version === settingsVersion) {
          try { settings.value = await ipc.settings(); }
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
    if (characterId === settings.value.character) return;
    clearGreeting();
    if (active.value) void stop();
    void updateSettings({ character: characterId });
  }

  async function saveProfile(characterId: CharacterId, patch: ProfilePatch): Promise<boolean> {
    if (profileBusy.value || active.value?.character === characterId) return false;
    profileBusy.value = true;
    try {
      applyProfile(await ipc.updateProfile(characterId, patch));
      void refreshPolicy(characterId);
      return true;
    } catch (error) { announce(errorText(error)); return false; }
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
      const result = await ipc.feedback(characterId, item.id, feedback, conversation.id);
      if (feedback === 'like' || feedback === 'undo') item.liked = feedback === 'like';
      if (feedback === 'cooler') conversation.coolerSource = item.id;
      if (feedback === 'resume_tone') conversation.coolerSource = undefined;
      applyProfile(result);
      if (!result.policy) void refreshPolicy(characterId);
    } catch (error) { announce(errorText(error)); }
    finally { profileBusy.value = false; }
  }

  async function refreshCapability(id: string) {
    vision.value = 'unknown';
    if (!id) return;
    try {
      const result = await ipc.capability(id);
      if (id === model.value) vision.value = result.vision;
    } catch { /* a failed capability lookup remains unknown */ }
  }

  async function markCapability(value: 'supported' | 'unsupported') {
    const id = model.value;
    if (!id) return;
    await updateSettings({ vision_overrides: { ...settings.value.vision_overrides, [id]: value } });
    await refreshCapability(id);
  }

  async function probeCapability(id = model.value): Promise<Vision> {
    if (!id) return 'unknown';
    try {
      const result = await ipc.verifyCapability(id);
      if (id === model.value) vision.value = result.vision;
      return result.vision;
    } catch (error) { announce(errorText(error)); return 'unknown'; }
  }

  async function verifyVision() {
    if (await ask({ title: 'Проверить поддержку изображений?', text: 'В LM Studio будет отправлена встроенная тестовая картинка.',
      accept: 'Проверить' }) === 'accept') await probeCapability();
  }

  async function approveImages(modelId: string): Promise<'images' | 'text' | 'cancel'> {
    let known: Vision = 'unknown';
    try { known = (await ipc.capability(modelId)).vision; }
    catch { /* unknown models still support an explicit text-only path */ }
    if (known === 'supported') return 'images';
    if (known === 'unknown') {
      const choice = await ask({ title: 'Модель умеет читать изображения?',
        text: 'Пока это неизвестно. Для проверки в LM Studio отправится встроенная тестовая картинка.',
        accept: 'Проверить модель', alternative: 'Только текст' });
      if (choice !== 'accept') return choice === 'alternative' ? 'text' : 'cancel';
      known = await probeCapability(modelId);
      if (known === 'supported') return 'images';
    }
    const choice = await ask({ title: 'Отправить только текст?', text: known === 'unsupported'
      ? 'Выбранная модель принимает текст. Подтверждённые фрагменты останутся в черновике.'
      : 'Поддержку изображений подтвердить не удалось. Фрагменты останутся в черновике.', accept: 'Отправить текст' });
    return choice === 'accept' ? 'text' : 'cancel';
  }

  function setChatMode(next: ChatMode) {
    if (!active.value && !preparing.value && !clearing.value && !sceneBusy.value) chat.value.mode = next;
  }

  async function setScenario(scenario?: Scenario) {
    if (chat.value.scenario !== scenario) await clearChat(true, scenario);
  }

  async function reportOutcome(outcome: MatchOutcome) {
    const conversation = chat.value;
    const characterId = settings.value.character;
    if (sceneBusy.value || active.value || clearing.value || preparing.value || conversation.match?.confirmed ||
        (conversation.match && conversation.match.outcome !== outcome)) return;
    const match = conversation.match ?? { id: newId(), outcome, confirmed: false };
    conversation.match = match;
    sceneBusy.value = true;
    try {
      applyCompanion(characterId, await ipc.reportScene(characterId, conversation.id, match.id, outcome));
      conversation.match = { ...match, confirmed: true };
    } catch (error) {
      announce(errorText(error));
    } finally { sceneBusy.value = false; }
  }

  function startCompare() {
    chat.value.draft = compareExample;
    chat.value.compareDraft = compareExample;
    chat.value.relatedAnswerId = undefined;
  }

  function replyTo(item: Exchange) {
    if (item.state === 'complete' && item.canReplyToAdvice && chat.value.exchanges.includes(item)) {
      chat.value.relatedAnswerId = item.id;
      chat.value.compareDraft = undefined;
    }
  }

  async function submit(sendAsIs = false) {
    const characterId = settings.value.character;
    const conversation = conversations[characterId];
    const question = conversation.draft.trim();
    const modelId = model.value;
    if (!question || !profiles[characterId] || serviceError.value || active.value || clearing.value || preparing.value || pendingCrop.value
        || inputBusy.value || profileBusy.value || sceneBusy.value || captureBusy.value) return;
    preparing.value = true;
    try {
      let choice: 'images' | 'text' | 'cancel' = 'text';
      if (conversation.attachments.length && modelId) choice = await approveImages(modelId);
      else if (conversation.attachments.length) {
        const answer = await ask({ title: 'Отправить только текст?',
          text: 'Чтобы разобрать фрагменты, выбери модель. Снимки останутся в черновике.', accept: 'Отправить текст' });
        if (answer !== 'accept') choice = 'cancel';
      }
      if (choice !== 'cancel' && conversation === chat.value) {
        void runChat(characterId, conversation, question, modelId, choice === 'images', sendAsIs);
      }
    } finally { preparing.value = false; }
  }

  async function runChat(characterId: CharacterId, conversation: Conversation, question: string, modelId: string, withImages: boolean, sendAsIs: boolean) {
    const id = newId();
    const attachments = withImages ? conversation.attachments : [];
    const messages = buildMessages(conversation.exchanges, question);
    const item = reactive<Exchange>({ id, question, answer: '', attachmentCount: attachments.length, state: 'thinking' });
    const start = performance.now();
    let first: number | null = null;
    let terminal = false;
    let done = false;
    let cancelled = false;
    let local = false;
    let notice = '';
    let failure = '';
    let receivedTerminal: (() => void) | undefined;
    const terminalEvent = new Promise<void>((resolve) => { receivedTerminal = resolve; });
    if (characterId === settings.value.character) clearGreeting();
    active.value = { id, character: characterId, stopping: false, finished: false, started: start,
      publicTurn: { first: null, last: null, pointed: false } };
    if (characterId === settings.value.character && director.begin(epoch, id, start)) sampleAnimation(start);
    conversation.notice = '';
    conversation.draft = '';
    conversation.bypass = false;
    if (withImages) conversation.attachments = [];
    conversation.exchanges.push(item);
    try {
      await ipc.startChat({
        request_id: id, character: characterId, model: modelId, messages,
        images: attachments.map(({ url }) => url), thread_id: conversation.id, mode: conversation.mode,
        scenario: conversation.scenario,
        related_answer_id: conversation.relatedAnswerId,
        send_as_is: sendAsIs,
        compare_shortcut: !sendAsIs && conversation.compareDraft === question,
      }, (event) => {
        const task = active.value;
        if (terminal || task?.id !== id || event.request_id !== id) return;
        if (event.local || event.notice !== undefined) {
          local = true;
          notice = event.notice ?? notice;
          if (director.end(epoch, id)) sampleAnimation();
        }
        const current = profiles[characterId];
        if (current && (event.policy || event.cooler_left !== undefined)) {
          applyProfile({ ...current, policy: conversation.mode === 'chat' ? event.policy : undefined,
            cooler_left: event.cooler_left ?? current.cooler_left });
        }
        const emotion = companionStates[characterId];
        if (emotion && event.mood) companionStates[characterId] = { ...emotion, mood: event.mood };
        if (typeof event.delta === 'string' && !task.stopping) {
          item.answer += event.delta;
          if (!local && event.delta.trim()) {
            const now = performance.now();
            first ??= now;
            item.state = 'talking';
            task.publicTurn.first ??= now;
            task.publicTurn.last = now;
            if (director.data(epoch, id, now, event.delta) && animation.value.clip !== 'off') sampleAnimation(now);
          }
        }
        if (event.can_reply_to_advice) item.canReplyToAdvice = true;
        if (event.cancelled || event.error || event.done) {
          terminal = true;
          task.finished = true;
          done = event.done === true && !task.stopping;
          cancelled = event.cancelled === true || task.stopping;
          failure = event.error ?? '';
          if (director.end(epoch, id)) sampleAnimation();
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
    if (director.end(epoch, id)) sampleAnimation();

    const stopping = active.value?.id === id && active.value.stopping;
    if (done && local) {
      if (!notice && item.answer.trim()) item.state = 'local';
      else conversation.exchanges = conversation.exchanges.filter((entry) => entry !== item);
      conversation.notice = notice;
      conversation.bypass = true;
      conversation.draft = question;
      if (withImages) conversation.attachments = attachments;
    } else if (done && item.answer.trim()) {
      item.state = 'complete';
      item.timing = `До первого фрагмента ${intervalSeconds((first ?? start) - start)} · Всего ${intervalSeconds(performance.now() - start)}`;
      conversation.relatedAnswerId = conversation.compareDraft = undefined;
      void refreshProfile(characterId).then(() => {
        if (cooler.value && characterId === settings.value.character) return refreshPolicy(characterId);
      });
    } else {
      item.state = cancelled || stopping ? 'cancelled' : 'error';
      conversation.notice = item.state === 'cancelled' ? 'Ответ остановлен.' : failure || 'Поток оборвался. Повтори запрос.';
      conversation.draft = question;
      if (withImages) conversation.attachments = attachments;
    }
    if (active.value?.id === id) active.value = undefined;
    void refreshCompanion(characterId);
    if (failure) void healthCheck();
  }

  async function stop() {
    const task = active.value;
    if (!task || task.stopping || task.finished) return;
    task.stopping = true;
    if (director.end(epoch, task.id)) sampleAnimation();
    try { await ipc.stopChat(task.id); }
    catch (error) {
      task.stopping = false;
      if (active.value?.id === task.id && !task.finished && settings.value.character === task.character
          && director.begin(epoch, task.id, task.started, task.publicTurn)) sampleAnimation();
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
      await ipc.clearConversation(id, conversation.id);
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
    if (mode.value !== 'panel' || captureBusy.value || pendingCrop.value || inputBusy.value ||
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
    return { avatar, name: current.name, view: '2d', mood: mood.value, animation: animation.value,
      scale: settings.value.overlay_scale };
  });

  function publishOverlay(state: OverlayState) {
    overlayPublish = overlayPublish.catch(() => undefined).then(() => {
      if (!disposed) return ipc.publish(state);
    });
    return overlayPublish;
  }

  function handleMode(event: ModeEvent) {
    modeEventVersion++;
    mode.value = event.mode;
    if (event.detail) announce(event.detail);
  }

  async function setMode(next: Mode) {
    actionError.value = '';
    try {
      if (next === 'observe' && overlayState.value) await publishOverlay(overlayState.value);
      const version = modeEventVersion;
      const result = await ipc.mode(next);
      if (modeEventVersion === version) handleMode(result);
      await getDiagnostics();
    } catch (error) { announce(errorText(error)); }
  }

  async function configureShortcut(value: string) {
    try {
      diagnostics.value = await ipc.shortcut(value.trim() || null);
      await updateSettings({ shortcut: value.trim() });
    } catch (error) { announce(errorText(error)); }
  }

  async function position(direction: Parameters<typeof ipc.move>[0]) {
    try { await ipc.move(direction, 32); }
    catch (error) { announce(errorText(error)); }
  }

  async function quit() {
    try { await ipc.quit(); }
    catch (error) { announce(errorText(error)); }
  }

  watch(model, (id) => void refreshCapability(id));
  watch(() => settings.value.character, (id) => {
    if (ready) {
      void refreshPolicy(id);
      void refreshCompanion(id);
    }
  });
  watch([() => chat.value.id, mode], invalidateImages, { flush: 'sync' });
  watch([() => chat.value.id, sceneLook], resetAnimationScene, { flush: 'sync' });
  watch([mode, sceneMotion, reducedMotion, panelVisible, waiting, gesturesAvailable],
    animationDisplay, { immediate: true, flush: 'sync' });
  watch(overlayState, (state) => {
    if (state) void publishOverlay(state).catch(() => undefined);
  });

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
    void ipc.onService(() => void healthCheck()).then((listener) => {
      if (disposed) listener();
      else serviceListener = listener;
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
    invalidateImages();
    modeListener?.();
    serviceListener?.();
    document.removeEventListener('visibilitychange', updateVisibility);
    motionPreference.removeEventListener('change', updateMotionPreference);
    clearInterval(heartbeat);
    clearGreeting();
    clearTimeout(animationTimer);
    answerPrompt('cancel');
  });

  return {
    cast, profiles, profile, companion, character, chat, settings, diagnostics, mode, models, model, modelError, serviceError, actionError, vision,
    active, loading, modelBusy, captureBusy, profileBusy, sceneBusy, preparing, inputBusy, clearing, greetingText, mood, animation, pendingCrop, prompt,
    cooler, gesturesAvailable, gesturesEnabled, setGesturesEnabled, gesture, setPreviewLook,
    answerPrompt, ask, announce, initialize, getDiagnostics, loadModels, choose, greet, point, submit, stop, clearChat, saveProfile,
    setChatMode, setScenario, reportOutcome, startCompare, replyTo, giveFeedback, resetRelationship, personaUpdated,
    applyCompanion, refreshCompanion,
    addFiles, capture, captureSources, selectCaptureSource, cancelCapture, acceptCrop, cancelCrop, reorder, setMode,
    updateSettings, markCapability, verifyVision, configureShortcut, position, quit,
  };
}
