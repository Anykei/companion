"use strict";
const $ = id => document.getElementById(id);
const make = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
};
const chats = new Map();
const intros = {
  nika: ["Что сравним?", "Покажи две карточки или опиши варианты. Посчитаем разницу и проверим, есть ли смысл в замене."],
  rin: ["Во что играем?", "Расскажи, чего хочешь от следующей партии. Можем разобрать комплект перед игрой или обсудить прошлый матч."],
  mira: ["Кого снаряжаем?", "Расскажи, кто в отряде, и покажи находку. Разберёмся, кому она пригодится. Сюжет оставлю в тайне."],
  yoruichi: ["Какой у тебя план?", "Покажи варианты. Найдём быстрый ход и оценим, чем рискуем."],
  blair: ["О чём поговорим?", "Расскажи, что хочешь попробовать. Подберём вариант под настроение."]
};
const sharedExample = "У мага 12 ловкости, у плута 18. Перчатки устанавливают ловкость на 18. Кому их отдать?";
const comparePrompt = "Сравни две карточки. Что изменилось в цифрах и насколько это важно?";
const advicePrompts = ["Как самостоятельно перепроверить цифры?", "Как испытать новую сборку в тренировочном бою?"];
const choicePrompt = "Помоги обсудить мой выбор и сравнить риски вариантов.";
const state = () => chats.get(person.id);
let person, cast, busy = false, reading = false, running = null;
const thread = $("thread"), question = $("question"), model = $("models");
let selectedModel = "";
let modelRoute;
const newThread = () => ({
  log: [], draft: "", files: [], threadId: crypto.randomUUID(), mode: "chat", scenario: "",
  relatedAnswerId: null, coolerAnswerId: null, coolerLeft: 0, sendAsIs: false, compare: false, discussChoice: false,
  policy: null, policyRequest: 0, companionRequest: 0
});

async function jsonRequest(path, method = "GET", data, raw = false) {
  const options = {method};
  if (data !== undefined) {
    options.headers = {"Content-Type": "application/json"};
    options.body = raw ? data : JSON.stringify(data);
  }
  const response = await fetch(path, options);
  if (response.status === 204) return;
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "Проверь данные запроса.");
  return result;
}

function applyChatPolicy(id, policy) {
  if (!policy || !chats.has(id)) return;
  stateOf(id).policy = policy;
  if (person?.id === id) {
    updatePortraitInput();
    drawPortrait();
  }
}

const stateOf = id => chats.get(id);

function applyMatchState(chat, presentation) {
  if (Object.hasOwn(presentation, "match")) chat.match = presentation.match;
  if (Object.hasOwn(presentation, "match_resolution_required")) {
    chat.matchResolutionRequired = presentation.match_resolution_required === true;
  }
}

function applyChatPresentation(id, presentation) {
  const chat = stateOf(id);
  if (!chat) return;
  applyChatPolicy(id, presentation.policy);
  applyCompanionMood(id, presentation.mood);
  applyMatchState(chat, presentation);
  if (presentation.affinity_mode) chat.affinityMode = presentation.affinity_mode;
  if (Number.isInteger(presentation.cooler_left)) {
    chat.coolerLeft = presentation.cooler_left;
    if (!chat.coolerLeft && chat.coolerAnswerId) {
      const message = chat.log.find(item => item.id === chat.coolerAnswerId);
      chat.coolerAnswerId = null;
      if (message?.feedback === "cooler") {
        delete message.feedback;
        if (person?.id === id && !draft) refreshReactions(message);
      }
    }
  }
  if (person?.id === id) {
    drawPortrait();
    toggle();
  }
}

function refreshPolicy(who) {
  const chat = stateOf(who.id);
  const request = ++chat.policyRequest;
  const query = "?mode=" + chat.mode + "&thread_id=" + chat.threadId;
  return personaRequest(who.id, query).then(result => {
    if (chat === stateOf(who.id) && chat.policyRequest === request) applyChatPresentation(who.id, result);
  }).catch(() => undefined);
}
function notice(text = "") {
  $("notice").textContent = text;
  $("notice").hidden = !text;
}
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", "#" + name);
  svg.append(use);
  return svg;
}
function avatar(item) {
  const a = make("img", "avatar");
  a.alt = "";
  a.src = atelierAssets.portraitUrl(lookOf(profile(item), item).id);
  return a;
}
function toggle() {
  const editorBusy = Boolean(personaEditor?.working || emotionEditor?.working);
  const locked = Boolean(running) || reading || saving || editorBusy;
  $("attach").disabled = locked || modelRoute?.backend_id === "radxa_ssh" || state().files.length >= 2;
  $("clear").disabled = locked || !(state().log.length || state().files.length || question.value);
  $("reload").disabled = busy || locked;
  model.disabled = busy || locked || !Array.from(model.options).some(option => option.value && !option.disabled);
  question.disabled = locked;
  $("send").disabled = !running && (busy || locked || !question.value.trim());
  $("send").replaceChildren(icon(running ? "stop" : "arrow-up"));
  $("send").title = running ? "Остановить" : "Отправить";
  $("send").setAttribute("aria-label", $("send").title);
  for (const id of ["chatMode", "chatScenario", "matchOutcome"]) $(id).disabled = locked || !!draft;
  $("sendAsIs").hidden = !state().sendAsIs;
  $("sendAsIs").disabled = locked || !question.value.trim();
  $("compareCards").disabled = locked;
  $("discussChoice").hidden = person.id !== "yoruichi";
  $("discussChoice").disabled = locked || Boolean(state().relatedAnswerId);
  $("discussChoice").setAttribute("aria-pressed", String(state().discussChoice));
  $("matchOutcome").options[0].textContent = state().matchResolutionRequired ? "Начни следующий матч"
    : {win: "Победа учтена", loss: "Поражение учтено"}[state().match?.outcome] || "Исход матча";
  for (const option of $("matchOutcome").options) {
    if (option.value === "win" || option.value === "loss") option.disabled = Boolean(state().matchResolutionRequired);
  }
  $("relatedAnswer").hidden = !state().relatedAnswerId;
  $("unlinkAnswer").disabled = locked;
  $("toneStatus").hidden = state().coolerLeft === 0;
  $("resumeTone").hidden = !state().coolerAnswerId;
  $("resumeTone").disabled = locked;
  document.querySelectorAll("nav button,.suggestions button,.reactions button").forEach(el => el.disabled = locked || !!draft);
  for (const id of ["customize","bondButton"]) $(id).disabled = locked;
  $("editor").inert = saving || editorBusy;
}
function displayMessage(m) {
  const row = make("div", "entry " + m.role + (m.local ? " local-entry" : ""));
  if (m.role === "assistant") {
    const who = make("div", "who");
    who.append(avatar(person), profile().name);
    row.append(who);
  }
  if (m.n) row.append(make("small", "", "Снимков в запросе · " + m.n));
  row.append(make("p", null, m.content));
  if (m.stopped && m.role === "assistant") row.append(make("small", "", "Остановлено"));
  if (m.timing) row.append(make("small", "timing", m.timing));
  if (m.id) addReactions(row, m);
  thread.append(row);
  return row;
}
function render() {
  thread.replaceChildren();
  if (!state().log.length) {
    const box = make("div", "intro"), suggestions = make("div", "suggestions");
    const [title, text] = intros[person.id] || intros.nika;
    box.append(icon("star"), make("h2", null, title), make("p", null, text));
    for (const prompt of new Set([person.example, ...advicePrompts, sharedExample])) {
      const button = make("button", null, prompt);
      button.append(icon("arrow"));
      button.onclick = () => selectPrompt(prompt);
      suggestions.append(button);
    }
    box.append(suggestions);
    thread.append(box);
  } else {
    for (const m of state().log) displayMessage(m);
    thread.scrollTop = thread.scrollHeight;
  }
  previews();
}
function clearAnswerLinks(chat = state()) {
  for (const message of chat.log) {
    delete message.id;
    delete message.feedback;
  }
  chat.relatedAnswerId = chat.coolerAnswerId = null;
}
function selectPrompt(prompt) {
  question.value = prompt;
  state().compare = prompt === comparePrompt;
  state().discussChoice = false;
  state().relatedAnswerId = null;
  state().sendAsIs = false;
  question.focus();
  toggle();
  avatarGesture("point");
}
function choose(next) {
  if (running || reading || draft || saving) return;
  if (person) state().draft = question.value;
  person = next;
  resetAvatar();
  for (const key of ["name", "tagline", "role"]) $(key).textContent = person[key];
  document.documentElement.style.setProperty("--accent", person.accent);
  [...$("characters").children].forEach((btn, i) => btn.setAttribute("aria-pressed", String(cast[i] === next)));
  paintProfile(profile());
  question.value = state().draft;
  $("chatMode").value = state().mode;
  $("chatScenario").value = state().scenario;
  $("matchOutcome").value = "";
  showCompanionMood();
  if (model.value) notice();
  render();
  void refreshPolicy(next);
  void refreshCompanion(next);
}
async function loadModels() {
  busy = true;
  toggle();
  $("status").classList.remove("ready");
  $("status").textContent = "LM Studio";
  model.replaceChildren(new Option("Поиск модели…", ""));
  try {
    const r = await fetch("/api/models");
    const data = await r.json();
    if (!r.ok) throw new Error(data.detail || "Сервер недоступен.");
    modelRoute = data.route;
    if (modelRoute) selectedModel = data.model;
    if (modelRoute?.backend_id === "radxa_ssh") $("status").textContent = "Radxa";
    if (!data.models.length) throw new Error("Список моделей пуст. Загрузи модель в LM Studio и обнови список.");
    model.replaceChildren(...data.models.map(n => new Option(n,n)));
    if (selectedModel && !data.models.includes(selectedModel)) {
      model.prepend(new Option("Выбранная модель недоступна", "", true, true));
      notice("Выбранная модель недоступна. Выбери модель в списке или восстанови подключение.");
      return;
    }
    selectedModel ||= data.models[0];
    model.value = selectedModel;
    $("status").classList.add("ready");
    notice();
  } catch (e) {
    model.replaceChildren(new Option("Нет моделей", ""));
    notice(e.message + " Нажми «Обновить список моделей» вверху.");
  } finally {busy = false; toggle();}
}
model.addEventListener("change", async () => {
  if (!model.value) return;
  if (!modelRoute) {
    selectedModel = model.value;
  } else {
    busy = true;
    toggle();
    try {
      const selected = await jsonRequest("/api/models/selection", "PUT", {model: model.value, route: modelRoute});
      selectedModel = selected.model;
      modelRoute = selected.route;
    } catch (error) {
      model.value = selectedModel;
      notice(error.message);
      return;
    } finally {busy = false; toggle();}
  }
  notice();
});
function previews() {
  const list = state().files;
  $("preview").replaceChildren();
  list.forEach((url, i) => {
    const btn = make("button"), img = new Image();
    img.src = url;
    img.alt = "Снимок " + (i + 1);
    btn.type = "button";
    btn.title = "Удалить снимок " + (i + 1);
    btn.setAttribute("aria-label", btn.title);
    btn.onclick = () => {if (!reading && !running) {list.splice(i,1);previews();}};
    btn.append(img);
    $("preview").append(btn);
  });
  $("count").textContent = list.length ? "Снимки · " + list.length + "/2" : "Добавить снимок";
  toggle();
}
async function add(files) {
  if (running || reading || draft || saving || !files.length) return;
  if (modelRoute?.backend_id === "radxa_ssh") return notice("Для Radxa снимки можно проверить и отправить в настольном приложении.");
  if (files.length + state().files.length > 2) return notice("В один запрос можно вложить два снимка.");
  if (files.some(f => !["image/png","image/jpeg","image/webp"].includes(f.type) || f.size > 6 * 1024**2))
    return notice("Подходят PNG, JPEG и WebP до 6 МиБ каждый.");
  reading = true;
  toggle();
  try {
    const urls = await Promise.all(files.map(f => new Promise((ok,fail) => {
      const reader = new FileReader();
      reader.onload = () => ok(reader.result);
      reader.onerror = fail;
      reader.readAsDataURL(f);
    })));
    state().files.push(...urls);
    if (model.value) notice();
  } catch {notice("Не удалось прочитать снимок.");}
  finally {reading = false;previews();}
}
$("reload").onclick = loadModels;
$("attach").onclick = () => $("files").click();
$("compareCards").onclick = () => selectPrompt(comparePrompt);
$("discussChoice").onclick = () => {
  const chat = state();
  chat.discussChoice = !chat.discussChoice;
  chat.compare = false;
  if (chat.discussChoice && !question.value.trim()) question.value = choicePrompt;
  question.focus();
  toggle();
};
$("files").onchange = e => {add(Array.from(e.target.files));e.target.value="";};
document.addEventListener("paste", e => {
  if (!draft && e.clipboardData.files.length) {e.preventDefault(); add(Array.from(e.clipboardData.files));}
});
$("clear").onclick = () => {
  $("clearChatMemory").checked = false;
  $("dialog").returnValue = "";
  $("dialog").showModal();
};
$("dialog").onclose = () => {
  if ($("dialog").returnValue === "clear") void clearConversation("", $("clearChatMemory").checked);
};
async function clearConversation(scenario, forgetMemory = false) {
  const who = person;
  const previous = state();
  saving = true;
  toggle();
  try {
    await profileRequest("/" + who.id + "/conversation/clear", "POST", {thread_id: previous.threadId});
    clearTimeout(previous.profileTimer);
    chats.set(who.id, {
      ...newThread(), mode: previous.mode, scenario, companion: previous.companion, semanticMood: previous.semanticMood,
      match: previous.match, matchResolutionRequired: previous.matchResolutionRequired, sceneAttempt: previous.sceneAttempt,
    });
    question.value = "";
    $("chatScenario").value = scenario;
    if (model.value) notice();
    render();
    void refreshPolicy(who);
    if (!forgetMemory) void refreshCompanion(who);
    if (forgetMemory) {
      const current = await companionRequest(who.id);
      receiveCompanionState(who.id, await companionRequest(who.id, "/memory", "POST",
        {action: "clear", revision: current.revision}));
      toast("Диалог и память очищены.");
    }
  } catch (error) { notice(error.message); }
  finally { saving = false; toggle(); }
}
$("chatMode").onchange = () => {
  state().mode = $("chatMode").value;
  clearAnswerLinks();
  void refreshPolicy(person);
  render();
};
$("chatScenario").onchange = async event => {
  const chat = state();
  const scenario = event.target.value;
  event.target.value = chat.scenario;
  if (scenario === chat.scenario) return;
  if ((chat.log.length || chat.files.length || question.value) &&
      !await confirmPersona("Начать другую задачу?", "Для новой темы откроется чистый диалог. Прикреплённые снимки и черновик не перенесутся.")) return;
  if (state() === chat) await clearConversation(scenario);
};
$("matchOutcome").onchange = async event => {
  const action = event.target.value;
  event.target.value = "";
  if (!action || saving || running) return;
  const nextMatch = action === "next";
  if (!nextMatch && state().matchResolutionRequired) return;
  if (!nextMatch && !await confirmPersona(action === "win" ? "Отметить победу?" : "Отметить поражение?",
    "Исход твоего матча на время изменит настроение героини.")) return;
  const chat = state();
  const who = person;
  if (chat.sceneAttempt?.action !== action) chat.sceneAttempt = {action, id: crypto.randomUUID(), match: chat.match?.id};
  saving = true;
  chat.companionRequest++;
  toggle();
  try {
    const operation = {thread_id: chat.threadId, operation_id: chat.sceneAttempt.id};
    const next = await companionRequest(who.id, nextMatch ? "/match" : "/scene", "POST", {
      ...operation, ...(nextMatch ? {action: "next"} : {outcome: action, match_id: chat.sceneAttempt.match}),
    });
    chat.sceneAttempt = undefined;
    receiveCompanionState(who.id, next);
    void refreshPolicy(who);
    const messages = {recorded: "Исход матча отмечен.", duplicate: "Результат этого матча уже учтён.",
      conflict: "Для этого матча уже указан другой исход. Начни следующий матч.",
      stale: "Этот матч уже недоступен. Состояние матча обновлено.",
      unresolved: "Есть несколько прежних матчей. Начни следующий матч явной командой."};
    toast(nextMatch ? "Начат следующий матч." : messages[next.match_event?.status]);
  } catch (error) {
    notice(error.message);
  } finally {
    saving = false;
    toggle();
  }
};
$("unlinkAnswer").onclick = () => { state().relatedAnswerId = null; toggle(); };
$("resumeTone").onclick = () => {
  const answer = state().log.find(message => message.id === state().coolerAnswerId);
  if (answer) void react(answer, "resume_tone");
};
$("sendAsIs").onclick = () => void submitMessage(true);
question.oninput = () => {
  if (question.value.trim() !== comparePrompt) state().compare = false;
  toggle();
};
question.onkeydown = e => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!$("send").disabled && !running) $("form").requestSubmit();
  }
};
$("form").onsubmit = e => {
  e.preventDefault();
  if (running) {running.abort(); return;}
  void submitMessage();
};

async function submitMessage(sendAsIs = false) {
  if (!question.value.trim() || busy || running || reading || draft || saving) return;
  const chat = state();
  const destination = model.value;
  const route = modelRoute;
  if (!destination && (selectedModel || chat.files.length)) {
    notice("Выбранная модель недоступна. Черновик и вложения сохранены.");
    return;
  }
  const who = person;
  const requestId = crypto.randomUUID();
  const modelKey = route ? JSON.stringify([route.endpoint, destination, route.connection_revision]) : destination;
  const user = {role:"user", content:question.value.trim(), n:chat.files.length, model:destination, modelKey};
  const messages = chat.log.filter(m => !m.stopped && !m.local && m.modelKey === modelKey).slice(-12)
    .concat(user).map(m => ({role:m.role, content:m.content.slice(0,32000)}));
  const images = [...chat.files];
  const answer = {role:"assistant", content:"", model:destination, modelKey};
  const controller = new AbortController();
  const started = performance.now();
  let first = 0;
  let local = false, complete = false, incomplete = false, localNotice = "", matchReported = false;
  const seconds = t => ((t - started) / 1000).toFixed(2).replace(".", ",") + " с";
  running = controller;
  beginAvatarTurn(requestId, chat.compare || chat.scenario === "compare");
  notice();
  if (!chat.log.length) thread.replaceChildren();
  displayMessage(user);
  const row = displayMessage(answer);
  row.classList.add("pending");
  thread.scrollTop = thread.scrollHeight;
  question.value = "";
  chat.files = [];
  previews();
  try {
    const res = await fetch("/api/chat", {
      method:"POST", headers:{"Content-Type":"application/json"},
      body: JSON.stringify({
        character: who.id, model: destination, route, messages, images, images_confirmed: images.length > 0, request_id: requestId,
        thread_id: chat.threadId, mode: chat.mode, scenario: chat.scenario || undefined, related_answer_id: chat.relatedAnswerId,
        match_id: chat.match?.id, discuss_choice: !sendAsIs && chat.discussChoice,
        send_as_is: sendAsIs, compare_shortcut: !sendAsIs && chat.compare && user.content === comparePrompt
      }),
      signal:controller.signal
    });
    if (!res.ok) throw new Error((await res.json()).detail || "Ошибка сервера.");
    const stream = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    const accept = line => {
      if (!line.trim() || controller.signal.aborted) return;
      const event = JSON.parse(line);
      if (event.request_id && event.request_id !== requestId) return;
      if (event.error) {
        incomplete = event.incomplete === true;
        throw new Error(event.error);
      }
      if (event.policy || event.mood || Object.hasOwn(event, "match") || Number.isInteger(event.cooler_left)) {
        chat.policyRequest++;
        applyChatPresentation(who.id, event);
      }
      if (event.profile) acceptProfile(event.profile);
      if (event.local || event.notice) {
        local = true;
        if (typeof event.notice === "string") localNotice = event.notice;
      }
      if (event.can_reply_to_advice) answer.canReply = true;
      if (event.match_event) matchReported = true;
      if (event.done) complete = true;
      if (typeof event.delta === "string" && event.delta) {
        if (!first && event.delta.trim()) first = performance.now();
        const pin = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 72;
        answer.content += event.delta;
        row.querySelector("p").textContent = answer.content;
        if (pin) thread.scrollTop = thread.scrollHeight;
        if (!local) avatarText(requestId, event.delta);
      }
    };
    while (true) {
      const {value,done} = await stream.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      lines.forEach(accept);
    }
    accept(buffer);
    if (!complete) throw new Error("Ответ прервался. Повтори запрос или выбери другую модель.");
    if (local) {
      if (answer.content.trim()) chat.log.push({...user, local: true}, {...answer, local: true});
      question.value = matchReported ? "" : user.content;
      chat.files = images;
      chat.sendAsIs = !matchReported;
      endAvatarTurn(requestId, "cancelled");
      notice(localNotice);
      render();
      question.select();
      return;
    }
    if (!answer.content.trim()) throw new Error("Модель не вернула текст. Повтори запрос или выбери другую модель.");
    answer.timing = "Начало ответа за " + seconds(first) + " · Всего " + seconds(performance.now());
    answer.id = requestId;
    row.append(make("small", "timing", answer.timing));
    addReactions(row, answer);
    if (thread.scrollHeight - thread.scrollTop - thread.clientHeight < 100) thread.scrollTop = thread.scrollHeight;
    chat.log.push(user,answer);
    chat.relatedAnswerId = null;
    chat.sendAsIs = chat.compare = chat.discussChoice = false;
    endAvatarTurn(requestId, "done");
    void refreshProfile(who.id);
    void refreshCompanion(who);
    if (profile(who).auto) {
      clearTimeout(chat.profileTimer);
      chat.profileTimer = setTimeout(() => {
        if (stateOf(who.id) === chat) void refreshProfile(who.id);
      }, 8500);
    }
    void refreshPolicy(who);
    row.classList.remove("pending");
  } catch (error) {
    endAvatarTurn(requestId, controller.signal.aborted ? "cancelled" : "error");
    if (controller.signal.aborted && answer.content) {
      answer.stopped = user.stopped = true;
      chat.log.push(user,answer);
    }
    question.value = user.content;
    chat.files = images;
    notice(controller.signal.aborted ? "Ответ остановлен." : error.message);
    render();
    if (incomplete && answer.content) {
      displayMessage(user);
      displayMessage(answer);
    }
  } finally {
    endAvatarTurn(requestId, "cancelled");
    running = null;
    updatePortraitInput();
    toggle();
    question.focus({preventScroll:true});
  }
}
async function init() {
  const catalog = await jsonRequest("/api/characters");
  cast = catalog.filter(character => character.selectable !== false);
  for (const p of await profileRequest("")) profiles.set(p.id, p);
  $("characters").hidden = cast.length < 2;
  if (!cast.length) {
    notice("Нет доступных героинь.");
    return;
  }
  for (const c of cast) {
    const b = make("button");
    b.title = profile(c).name;
    b.append(avatar(c), make("span", null, profile(c).name));
    b.onclick = () => choose(c);
    $("characters").append(b);
    chats.set(c.id, newThread());
  }
  choose(cast[0]);
  await loadModels();
}
