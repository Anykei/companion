import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { actionDuration, isAnimatedLook } from '../../web/atelier/assets.js';
import { avatarSettings, buildMessages, greeting, newConversation, phraseVote } from './domain';
import type { Attachment, Conversation, Exchange } from './domain';
import { checkImageFile, fromCapture } from './image';
import { errorText, ipc } from './ipc';
import type { Character, CharacterId, Diagnostics, Mode, Mood, OverlayState, Profile, Settings, Vision, Vote } from './types';

type Choice = 'accept' | 'cancel' | 'alternative';
interface Prompt { title: string; text: string; accept: string; alternative?: string }
interface ImageSource { data: Blob; label: string; character: CharacterId; replace?: number }
interface Run { id: string; character: CharacterId; stopping: boolean }

const defaultSettings = (): Settings => ({ character: 'nika', model: '', overlay_scale: 1, shortcut: '' });
const intervalSeconds = (milliseconds: number) => `${(milliseconds / 1000).toFixed(2).replace('.', ',')} с`;

export function useDesktop() {
  const cast = ref<Character[]>([]);
  const profiles = reactive<Partial<Record<CharacterId, Profile>>>({});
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
  const profileBusy = ref(false);
  const preparing = ref(false);
  const inputBusy = ref(false);
  const active = ref<Run>();
  const greetingText = ref('');
  const overlayText = ref('');
  const transientMood = ref<Mood>('idle');
  const pendingCrop = ref<ImageSource>();
  const prompt = ref<Prompt>();
  let promptAnswer: ((choice: Choice) => void) | undefined;
  let queue: ImageSource[] = [];
  let settingsVersion = 0;
  let settingsWrite = Promise.resolve();
  let modeListener: (() => void) | undefined;
  let serviceListener: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let moodTimer: ReturnType<typeof setTimeout> | undefined;
  let overlayTimer: ReturnType<typeof setTimeout> | undefined;
  let ready = false;
  let disposed = false;

  const mood = computed<Mood>(() => {
    if (active.value?.character !== settings.value.character) return transientMood.value;
    const last = chat.value.exchanges.at(-1);
    if (last?.state === 'thinking' || last?.state === 'talking') return last.state;
    return transientMood.value;
  });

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

  async function initialize(restart = false) {
    if (loading.value) return;
    loading.value = true;
    serviceError.value = '';
    try {
      if (restart) await ipc.restart();
      const [people, existing, prefs] = await Promise.all([ipc.characters(), ipc.profiles(), ipc.settings()]);
      cast.value = people;
      for (const item of existing) profiles[item.id] = item;
      settings.value = prefs;
      ready = true;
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

  function clearMood() {
    clearTimeout(moodTimer);
    transientMood.value = 'idle';
    greetingText.value = '';
    overlayText.value = '';
  }

  function showMood(next: Mood, text = '', duration = 2600) {
    clearTimeout(moodTimer);
    transientMood.value = next;
    overlayText.value = text;
    moodTimer = setTimeout(clearMood, duration);
  }

  function greet(item = profile.value) {
    if (!item || active.value?.character === item.id) return;
    greetingText.value = greeting(item);
    showMood('wave', greetingText.value, 3300);
  }

  function point() {
    if (active.value?.character !== settings.value.character) showMood('point', '', actionDuration('point'));
  }

  function choose(characterId: CharacterId) {
    clearMood();
    void updateSettings({ character: characterId });
  }

  async function saveProfile(characterId: CharacterId, patch?: Partial<Profile>): Promise<boolean> {
    if (profileBusy.value || active.value?.character === characterId) return false;
    profileBusy.value = true;
    try {
      const previous = profiles[characterId];
      const updated = patch ? await ipc.updateProfile(characterId, patch) : await ipc.resetProfile(characterId);
      if (!patch || updated.score !== previous?.score) {
        for (const item of conversations[characterId].exchanges) delete item.feedback;
      }
      profiles[characterId] = updated;
      return true;
    } catch (error) { announce(errorText(error)); return false; }
    finally { profileBusy.value = false; }
  }

  async function react(characterId: CharacterId, item: Exchange, vote: Vote) {
    if (item.state !== 'complete' || !profiles[characterId]?.auto || profileBusy.value) return;
    profileBusy.value = true;
    const feedback = item.feedback === vote ? 'none' : vote;
    try {
      profiles[characterId] = await ipc.react(characterId, item.id, feedback);
      item.feedback = feedback;
      if (characterId === settings.value.character && feedback === 'warm') showMood('warm');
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

  async function submit() {
    const characterId = settings.value.character;
    const conversation = conversations[characterId];
    const question = conversation.draft.trim();
    const modelId = model.value;
    if (!question || !modelId || active.value || preparing.value || pendingCrop.value || inputBusy.value || profileBusy.value) return;
    preparing.value = true;
    try {
      const choice = conversation.attachments.length ? await approveImages(modelId) : 'text';
      if (choice !== 'cancel') void runChat(characterId, conversation, question, modelId, choice === 'images');
    } finally { preparing.value = false; }
  }

  async function runChat(characterId: CharacterId, conversation: Conversation, question: string, modelId: string, withImages: boolean) {
    const id = crypto.randomUUID();
    const attachments = withImages ? conversation.attachments : [];
    const messages = buildMessages(conversation.exchanges, question);
    const item = reactive<Exchange>({ id, question, answer: '', attachmentCount: attachments.length, state: 'thinking' });
    const start = performance.now();
    let first = 0;
    let terminal = false;
    let done = false;
    let cancelled = false;
    let failure = '';
    let receivedTerminal: (() => void) | undefined;
    const terminalEvent = new Promise<void>((resolve) => { receivedTerminal = resolve; });
    clearMood();
    active.value = { id, character: characterId, stopping: false };
    conversation.notice = '';
    conversation.draft = '';
    if (withImages) conversation.attachments = [];
    conversation.exchanges.push(item);
    try {
      await ipc.startChat({ request_id: id, character: characterId, model: modelId, messages, images: attachments.map(({ url }) => url) }, (event) => {
        const task = active.value;
        if (terminal || task?.id !== id || event.request_id !== id) return;
        if (event.cancelled || event.error || event.done) {
          terminal = true;
          done = event.done === true && !task.stopping;
          cancelled = event.cancelled === true || task.stopping;
          failure = event.error ?? '';
          receivedTerminal?.();
        } else if (event.delta && !task.stopping) {
          if (!first) first = performance.now();
          item.state = 'talking';
          item.answer += event.delta;
          if (characterId === settings.value.character) overlayText.value = item.answer.slice(-146);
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

    const stopping = active.value?.id === id && active.value.stopping;
    if (done && item.answer.trim()) {
      item.state = 'complete';
      item.timing = `До первого фрагмента ${intervalSeconds(first - start)} · Всего ${intervalSeconds(performance.now() - start)}`;
      if (characterId === settings.value.character) showMood('happy', item.answer.slice(-146));
      const vote = phraseVote(question);
      if (vote && profiles[characterId]?.auto) await react(characterId, item, vote);
    } else {
      item.state = cancelled || stopping ? 'cancelled' : 'error';
      conversation.notice = item.state === 'cancelled' ? 'Ответ остановлен.' : failure || 'Поток оборвался. Повтори запрос.';
      conversation.draft = question;
      if (withImages) conversation.attachments = attachments;
      if (characterId === settings.value.character) clearMood();
    }
    if (active.value?.id === id) active.value = undefined;
    if (failure) void healthCheck();
  }

  async function stop() {
    const task = active.value;
    if (!task || task.stopping) return;
    task.stopping = true;
    try { await ipc.stopChat(task.id); }
    catch (error) { task.stopping = false; announce(errorText(error)); }
  }

  async function clearChat() {
    const id = settings.value.character;
    if (active.value?.character === id || pendingCrop.value) return;
    if (await ask({ title: 'Очистить этот диалог?', text: 'Сообщения, черновик и фрагменты этой героини будут удалены.',
      accept: 'Очистить' }) === 'accept') Object.assign(conversations[id], newConversation());
  }

  function nextCrop() { pendingCrop.value = queue.shift(); }

  async function addFiles(files: FileList | File[], replacement?: number) {
    const id = settings.value.character;
    if (inputBusy.value || pendingCrop.value || active.value?.character === id || captureBusy.value || preparing.value) return;
    const available = replacement === undefined ? 2 - chat.value.attachments.length : 1;
    if (available < 1) return announce('В чат можно добавить до двух фрагментов.');
    const items = Array.from(files);
    if (items.length > available) return announce('Выбери до двух изображений с учётом уже добавленных фрагментов.');
    inputBusy.value = true;
    actionError.value = '';
    try {
      for (const file of items) {
        await checkImageFile(file);
        queue.push({ data: file, label: file.name || 'Вставленный снимок', character: id, replace: replacement });
      }
      nextCrop();
    } catch (error) { queue = []; announce(errorText(error)); }
    finally { inputBusy.value = false; }
  }

  async function capture() {
    const id = settings.value.character;
    if (captureBusy.value || pendingCrop.value || inputBusy.value || active.value?.character === id || preparing.value || chat.value.attachments.length >= 2) return;
    actionError.value = '';
    captureBusy.value = true;
    try {
      await getDiagnostics();
      const needsConsent = diagnostics.value?.capture_may_save_file === true;
      if (needsConsent && await ask({ title: 'Открыть системный захват?',
        text: 'Системный портал может сохранить снимок в файл. Выбери источник в диалоге портала.', accept: 'Продолжить' }) !== 'accept') return;
      const result = await ipc.capture(needsConsent);
      const data = fromCapture(result.data_url);
      await checkImageFile(data, true);
      queue = [{ data, label: 'Снимок', character: id }];
      nextCrop();
    } catch (error) { announce(errorText(error)); }
    finally { captureBusy.value = false; }
  }

  function acceptCrop(fragment: Attachment) {
    const source = pendingCrop.value;
    if (!source) return;
    const list = conversations[source.character].attachments;
    if (source.replace !== undefined) list.splice(source.replace, 1, fragment);
    else if (list.length < 2) list.push(fragment);
    nextCrop();
  }

  function cancelCrop() { queue = []; pendingCrop.value = undefined; }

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
    const view = isAnimatedLook(avatar.look ?? avatar.id) ? current.view : '2d';
    return { avatar, name: current.name, view,
      mood: mood.value, text: overlayText.value, scale: settings.value.overlay_scale };
  });

  async function setMode(next: Mode) {
    actionError.value = '';
    try {
      if (next === 'observe' && overlayState.value) await ipc.publish(overlayState.value);
      await ipc.mode(next);
      mode.value = next;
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
  watch(overlayState, (state) => {
    clearTimeout(overlayTimer);
    if (!state) return;
    overlayTimer = setTimeout(() => { void ipc.publish(state).catch(() => undefined); }, 75);
  });

  onMounted(() => {
    void initialize();
    void ipc.onMode('main', (event) => { mode.value = event.mode; }).then((listener) => {
      if (disposed) listener();
      else modeListener = listener;
    }).catch(() => undefined);
    void ipc.onService(() => void healthCheck()).then((listener) => {
      if (disposed) listener();
      else serviceListener = listener;
    }).catch(() => undefined);
    heartbeat = setInterval(() => void healthCheck(), 3500);
  });

  onBeforeUnmount(() => {
    disposed = true;
    modeListener?.();
    serviceListener?.();
    clearInterval(heartbeat);
    clearTimeout(moodTimer);
    clearTimeout(overlayTimer);
    answerPrompt('cancel');
  });

  return {
    cast, profiles, profile, character, chat, settings, diagnostics, mode, models, model, modelError, serviceError, actionError, vision,
    active, loading, modelBusy, captureBusy, profileBusy, preparing, inputBusy, greetingText, mood, pendingCrop, prompt,
    answerPrompt, ask, announce, initialize, getDiagnostics, loadModels, choose, greet, point, submit, stop, clearChat, saveProfile, react,
    addFiles, capture, acceptCrop, cancelCrop, reorder, setMode, updateSettings, markCapability, verifyVision, configureShortcut, position, quit,
  };
}
