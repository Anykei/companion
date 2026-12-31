"use strict";
// Идентификатор героини связывает диалог, образ и настройки. Имя можно менять.
const profiles = new Map();
const profile = (who = person) => profiles.get(who.id);
function lookOf(p, who = person) {
  const id = p.look ?? p.id;
  return who.looks?.find(look => look.id === id) ?? who.looks?.[0] ??
    {id, animated:atelierAssets.isAnimatedLook(id)};
}
const stages = ["Знакомство", "Симпатия", "Дружба", "Доверие", "Близость"];
const levelOf = score => Math.min(5, 1 + Math.floor(score / 20));
const fields = ["motion","alias","address","tone","detail","notes","auto","romance","show_score"];
let draft = null, saving = false, toastTimer, moodTimer;
let currentMood = "idle", atelierAssets, portraitRequest;
const portrait = $("portrait");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
function toast(text) {
  clearTimeout(toastTimer);
  $("toast").textContent = text;
  $("toast").hidden = false;
  toastTimer = setTimeout(() => $("toast").hidden = true, 2700);
}
async function profileRequest(path, method = "GET", data) {
  return jsonRequest("/api/profiles" + path, method, data);
}
function acceptProfile(p) {
  if (!p?.id) return;
  profiles.set(p.id, p);
  if (p.policy || Number.isInteger(p.cooler_left)) applyChatPresentation(p.id, p);
  if (person?.id === p.id && !draft) paintProfile(p);
}
async function refreshProfile(id) {
  try {
    const updated = (await profileRequest("")).find(p => p.id === id);
    if (!saving && !draft && updated) acceptProfile(updated);
    if (person?.id === id) toggle();
  } catch { /* Профиль обновится после следующего успешного запроса. */ }
}
// Реплики для касаний не отправляются в диалог и не меняют счёт.
const greetings = {
  nika: ["Привет! Что будем проверять?", "Рада тебя видеть. Есть новая задача?",
    "У меня есть гипотеза. Проверим вместе?", "Можешь показать даже черновик. Разберёмся.",
    "Оставим расчёты на потом? Я за чай и разговор."],
  rin: ["Привет! Во что сегодня играем?", "Я уже выбрала героя. А ты?",
    "Ну что, сыграем ещё одну?", "Прикрою тебя. Если хочешь, сделаем паузу.",
    "Даже в лобби с тобой уютно."],
  mira: ["Приветствую. Куда держим путь?", "Для тебя есть место в отряде.",
    "Карта у меня. Выбирай тропу!", "Можешь вести отряд. Я доверяю тебе.",
    "Присядем у костра? Мне хорошо с тобой."],
  yoruichi: ["Привет. Готов попробовать новый ход?", "Какая задача на сегодня?",
    "Давай разберёмся, где у нас преимущество.", "Ты задаёшь темп. Я подстроюсь.",
    "Сегодня можно просто выдохнуть. Я рядом."],
  blair: ["Привет! Чем займёмся?", "Я уже устроилась рядом. Расскажешь, что нового?",
    "Давай придумаем что-нибудь интересное.", "Мне нравится твой ход мыслей. Продолжай.",
    "Здесь уютно. Останемся ненадолго?"]
};
let greetingTimer, tapTimer, pointerStart, thinkingTimer, cueTimer, cueEndTimer, waitingSince;
function hideGreeting() {
  clearTimeout(greetingTimer);
  clearTimeout(tapTimer);
  $("greeting").hidden = true;
}
function greet() {
  if (!person || running || saving || reading || draft || state().policy?.touch === "off" || !state().policy?.touch) return;
  const p = profile();
  const reserved = state().policy.touch === "reserved";
  const line = greetings[p.id][reserved ? 0 : levelOf(p.score)-1];
  if (!reserved) mood("wave", atelierAssets.actionDuration("wave"));
  $("greeting").textContent = line;
  $("greeting").hidden = false;
  greetingTimer = setTimeout(hideGreeting, 3300);
}
function updatePortraitInput() {
  const enabled = !!person && !draft && !!state().policy?.touch && state().policy.touch !== "off";
  portrait.tabIndex = enabled ? 0 : -1;
  portrait.classList.toggle("touchable", enabled);
}
$("stageBox").addEventListener("pointerdown", e => {
  pointerStart = e.isPrimary && e.button === 0 && e.target === portrait && portrait.classList.contains("touchable") ?
    {x:e.clientX, y:e.clientY, id:e.pointerId} : null;
});
$("stageBox").addEventListener("pointerup", e => {
  if (!pointerStart || pointerStart.id !== e.pointerId) return;
  const distance = Math.hypot(e.clientX-pointerStart.x, e.clientY-pointerStart.y);
  pointerStart = null;
  if (distance < 6) {clearTimeout(tapTimer);tapTimer = setTimeout(greet,245);}
});
$("stageBox").addEventListener("dblclick", hideGreeting);
$("stageBox").addEventListener("pointercancel", () => { pointerStart = null; });
$("stageBox").addEventListener("keydown", e => {
  if (e.target !== portrait) return;
  if (["Enter"," "].includes(e.key)) {e.preventDefault();greet();}
});
function drawPortrait() {
  if (!person || document.hidden) return;
  const p = draft || profile();
  const previewLook = simulatorLook();
  const look = lookOf(previewLook ? {...p, look: previewLook} : p);
  const still = atelierAssets.stillUrl(look.id);
  const full = atelierAssets.portraitUrl(look.id);
  const resting = waitingSince !== undefined && state().policy?.waiting === "still";
  const wanted = look.animated && p.motion && !reducedMotion.matches && !resting ?
    atelierAssets.actionUrl(look.id, currentMood) : still;
  if (portraitRequest?.wanted === wanted) return;
  portraitRequest = {wanted, still, full};
  portrait.hidden = false;
  portrait.src = wanted;
}
portrait.addEventListener("error", () => {
  if (!portraitRequest || portrait.hidden) return;
  const {wanted, still, full} = portraitRequest;
  if (portrait.src === wanted && wanted !== still) portrait.src = still;
  else if (portrait.src === still && still !== full) portrait.src = full;
});
function mood(next, duration = 0) {
  hideGreeting();
  clearTimeout(moodTimer);
  currentMood = next;
  drawPortrait();
  if (duration) moodTimer = setTimeout(() => mood("idle"), duration);
}
function stopWaiting() {
  clearTimeout(thinkingTimer);
  clearTimeout(cueTimer);
  clearTimeout(cueEndTimer);
  waitingSince = undefined;
  $("waitCue").hidden = true;
}
function beginWaiting() {
  stopWaiting();
  waitingSince = performance.now();
  mood("idle");
  thinkingTimer = setTimeout(() => {
    if (running && !document.hidden && ["calm", "expressive"].includes(state().policy?.waiting)) mood("thinking");
  }, 4000);
  cueTimer = setTimeout(() => {
    if (!running || document.hidden || !lookOf(profile()).animated || !profile().motion ||
        reducedMotion.matches || state().policy?.waiting !== "expressive") return;
    $("waitCue").hidden = false;
    cueEndTimer = setTimeout(() => {$("waitCue").hidden = true;}, 1300);
  }, 12000);
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    if (waitingSince !== undefined && performance.now() - waitingSince >= 4000 &&
        ["calm", "expressive"].includes(state().policy?.waiting)) mood("thinking");
    else drawPortrait();
    return;
  }
  $("waitCue").hidden = true;
  portraitRequest = null;
  portrait.hidden = true;
  portrait.removeAttribute("src");
});
reducedMotion.addEventListener("change", drawPortrait);
function paintProfile(p) {
  hideGreeting();
  const name = p.name.trim() || person.name;
  $("name").textContent = name;
  $("name").title = name;
  portrait.alt = name;
  $("companion").style.setProperty("--tint",
    {nika:"#ffdfca",rin:"#efdbf7",mira:"#cce8df",yoruichi:"#ded1f3",blair:"#eed0ee"}[p.id] ?? "#ffdfca");
  $("stageName").textContent = p.stage ?? stages[levelOf(p.score)-1];
  $("scoreText").textContent = p.score + " / 100";
  $("scoreText").hidden = $("bar").hidden = p.show_score === false;
  const summary = p.show_score === false ? "" : ", " + p.score + " из 100";
  $("bondButton").setAttribute("aria-label", "Взаимность, " + $("stageName").textContent + summary + ". Настроить");
  [...$("bar").children].forEach((el,i) => el.firstChild.style.width = Math.max(0, Math.min(100,(p.score-i*20)*5))+"%");
  updatePortraitInput();
  drawPortrait();
}
function addReactions(row, msg) {
  row.dataset.answerId = msg.id;
  const controls = make("div","reactions");
  for (const [vote,title,symbol] of [["like","Мне приятно","heart"],["cooler","Чуть сдержаннее","minus"]]) {
    const button = make("button");
    button.append(icon(symbol), msg.feedback === vote ?
      (vote === "like" ? "Отменить оценку" : "Вернуть обычный тон") : title);
    button.dataset.feedback = vote;
    button.setAttribute("aria-pressed",String(msg.feedback === vote));
    button.onclick = () => {
      if (!running && !draft && !saving) {
        const action = msg.feedback === vote ? (vote === "like" ? "undo" : "resume_tone") : vote;
        void react(msg, action);
      }
    };
    controls.append(button);
  }
  if (msg.canReply) {
    const reply = make("button", null, "Ответить на совет");
    reply.onclick = () => {
      state().relatedAnswerId = msg.id;
      question.focus();
      toggle();
    };
    controls.append(reply);
  }
  row.append(controls);
}
function refreshReactions(msg) {
  const row = [...thread.children].find(item => item.dataset.answerId === msg.id);
  if (!row) return;
  row.querySelector(".reactions")?.remove();
  addReactions(row, msg);
}
async function react(msg, feedback) {
  if (running || draft || saving || !msg.id) return;
  const chat = state();
  chat.policyRequest++;
  saving = true;
  toggle();
  try {
    const p = await profileRequest("/" + person.id + "/feedback", "POST", {
      message_id: msg.id, feedback, thread_id: chat.threadId
    });
    acceptProfile(p);
    if (feedback === "cooler" && chat.coolerLeft > 0) {
      const previous = chat.log.find(item => item.id === chat.coolerAnswerId);
      if (previous && previous !== msg) {
        delete previous.feedback;
        refreshReactions(previous);
      }
      chat.coolerAnswerId = msg.id;
    } else if (feedback === "resume_tone") chat.coolerAnswerId = null;
    if (feedback === "like" || (feedback === "cooler" && chat.coolerLeft > 0)) msg.feedback = feedback;
    else delete msg.feedback;
    refreshReactions(msg);
    toast({like: "Реакция сохранена", undo: "Оценка отменена",
      cooler: "Включён сдержанный тон", resume_tone: "Обычный тон восстановлен"}[feedback]);
  } catch (e) { toast("Не удалось сохранить реакцию. " + e.message); }
  finally {saving = false;toggle();}
}
function setTab(tab) {
  document.querySelectorAll("[data-tab]").forEach(b=>{
    const active = b.dataset.tab === tab;
    b.setAttribute("aria-pressed", String(active));
    $(b.dataset.tab+"Page").hidden = !active;
  });
  $("fields").scrollTop = 0;
  const emotionTab = ["preferences", "memory", "simulation"].includes(tab);
  $("saveProfile").hidden = tab === "persona" || emotionTab;
  if (tab === "persona") showPersonaEditor();
  if (emotionTab) openEmotionEditor();
  if (tab === "simulation") invalidateSimulation();
  drawPortrait();
}
function edit(tab) {
  if (running || saving || reading || !person) return;
  if (!draft) {
    $("toast").hidden = true;
    draft = {...profile()};
    const looks = person.looks ?? [];
    $("lookPicker").hidden = looks.length < 2;
    $("look").replaceChildren(...looks.map(look => new Option(look.label, look.id)));
    $("look").value = lookOf(draft).id;
    for (const key of fields) {
      const input = $(key);
      if (input.type === "checkbox") input.checked = key === "show_score" ? draft[key] !== false : draft[key];
      else input.value = draft[key === "alias" ? "name" : key];
    }
    $("chatPane").hidden = $("customize").hidden = true;
    $("editor").hidden = $("previewBadge").hidden = false;
    $("formError").hidden = true;
    preview();
    toggle();
  }
  setTab(tab);
  if (matchMedia("(max-width:760px)").matches) $("editor").scrollIntoView({block:"nearest"});
}
function preview() {
  if (!draft || saving) return;
  for (const key of fields) {
    const input = $(key);
    draft[key === "alias" ? "name" : key] = input.type === "checkbox" ? input.checked : input.value;
  }
  if (!$("lookPicker").hidden) draft.look = $("look").value;
  const animated = lookOf(draft).animated;
  $("appearanceControls").hidden = !animated;
  $("staticLook").hidden = animated;
  const level = levelOf(draft.score);
  $("levelTitle").textContent = draft.stage ?? stages[level-1];
  $("levelNumber").textContent = draft.score+" / 100";
  $("levelNumber").hidden = !draft.show_score;
  $("romanceText").textContent = !draft.romance ? "Общение остаётся дружеским на всех уровнях." :
    level < 4 ? "Возможен с этапа «Доверие» в обычном разговоре." : "Возможен в обычном разговоре при взаимном интересе.";
  paintProfile(draft);
  toggle();
}
function exitEditor() {
  if (saving || personaEditor?.working || emotionEditor?.working) return;
  draft = null;
  closePersonaEditor();
  closeEmotionEditor();
  $("editor").hidden = $("previewBadge").hidden = true;
  $("chatPane").hidden = $("customize").hidden = false;
  mood("idle");
  paintProfile(profile());
  const button = $("characters").children[cast.indexOf(person)];
  button.lastChild.textContent = button.title = profile().name;
  button.querySelector(".avatar").src = atelierAssets.portraitUrl(lookOf(profile()).id);
  render();
  void refreshProfile(person.id);
  if (matchMedia("(max-width:760px)").matches) $("companion").scrollIntoView({block:"start"});
}
async function persist() {
  if (!draft || saving || personaEditor?.working) return;
  preview();
  draft.name = draft.name.trim();
  if (!draft.name) {
    setTab("voice");
    $("formError").textContent = "Укажи имя героини.";
    $("formError").hidden = false;
    $("alias").focus();
    return;
  }
  const prev = profile();
  const keys = [...fields.map(key => key === "alias" ? "name" : key), "look"];
  const patch = Object.fromEntries(keys.filter(key => prev[key] !== draft[key]).map(key => [key, draft[key]]));
  saving = true;
  toggle();
  try {
    const p = await profileRequest("/" + person.id, "PUT", patch);
    acceptProfile(p);
    if ("auto" in patch) clearAnswerLinks();
  } catch(e) {
    $("formError").hidden = false;
    $("formError").textContent = e.message;
    return;
  } finally { saving = false; toggle(); }
  exitEditor();
  void refreshPolicy(person);
  toast("Настройки сохранены");
}
async function resetRelationship() {
  if (!draft || saving || personaEditor?.working) return;
  saving = true;
  toggle();
  try {
    const updated = await profileRequest("/" + person.id + "/relationship/reset", "POST", {});
    acceptProfile(updated);
    Object.assign(draft, {score: updated.score, stage: updated.stage});
    clearAnswerLinks();
    state().coolerLeft = 0;
    void refreshPolicy(person);
    void refreshCompanion(person);
    toast("Отношения сброшены.");
  } catch (error) {
    $("formError").textContent = error.message;
    $("formError").hidden = false;
  } finally { saving = false; preview(); }
}
stages.forEach(() => {
  const span = make("span");
  span.append(make("i"));
  $("bar").append(span);
});
for (const id of fields) $(id).addEventListener("input",preview);
$("look").addEventListener("change",preview);
for (const tab of document.querySelectorAll("[data-tab]")) tab.onclick = () => setTab(tab.dataset.tab);
$("customize").onclick = () => edit("look");
$("bondButton").onclick = () => edit("bond");
$("exitEdit").onclick = $("cancelProfile").onclick = exitEditor;
$("saveProfile").onclick = () => persist();
$("resetRelationship").onclick = () => {$("resetDialog").returnValue = ""; $("resetDialog").showModal();};
$("resetDialog").onclose = () => {if ($("resetDialog").returnValue === "reset") void resetRelationship();};
document.addEventListener("keydown", e => {
  if (draft && !saving && e.key === "Escape" && !$("resetDialog").open && !$("personaConfirm").open) exitEditor();
});
import("./atelier/assets.js").then(assets => {
  atelierAssets = assets;
  return init();
}).catch(() => notice("Не удалось загрузить профили и образы. Проверь запуск локального приложения."));
