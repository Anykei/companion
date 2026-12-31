"use strict";
// Идентификатор героини связывает диалог, образ и настройки. Имя можно менять.
const profiles = new Map();
const profile = (who = person) => profiles.get(who.id);
function lookOf(p, who = person) {
  const id = p.look ?? p.id;
  return who.looks?.find(look => look.id === id) ?? who.looks?.[0] ??
    {id, animated:atelierAssets.isAnimatedLook(id)};
}
const stages = [
  ["Знакомство", "Вежливый тон и немного дистанции. Героиня уточняет твои предпочтения."],
  ["Симпатия", "Общение становится теплее. Героиня чаще ободряет тебя."],
  ["Дружба", "В разговоре появляются дружеские шутки и знакомые обороты."],
  ["Доверие", "Больше личной поддержки. При желании можно добавить лёгкий флирт."],
  ["Близость", "Доверительная манера общения с тёплыми обращениями и заботой."]
];
const levelOf = score => Math.min(5, 1 + Math.floor(score / 20));
const fields = ["motion","alias","address","tone","detail","notes","score","auto","romance"];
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
  const request = {method};
  if (data) {
    request.headers = {"Content-Type":"application/json"};
    request.body = JSON.stringify(data);
  }
  const res = await fetch("/api/profiles" + path, request);
  const result = await res.json();
  if (!res.ok) throw new Error(typeof result.detail === "string" ? result.detail : "Проверь значения в профиле.");
  return result;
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
const affection = {
  nika:["Ты меня немного смущаешь. И мне это нравится.", "Отложим расчёты? Приглашаю тебя на свидание."],
  rin:["Вдвоём с тобой хочется задержаться в лобби.", "Может, сегодня дуо и свидание в одном?"],
  mira:["Прогуляемся под звёздами вдвоём?", "Останешься со мной у костра? Я сберегла для нас весь вечер."],
  yoruichi:["Заглянешь ко мне на чай после этой истории?", "Давай найдём тихое место, где можно побыть вдвоём."],
  blair:["Может, устроим вечер только для нас?", "Мне хочется остаться рядом чуть подольше."]
};
let greetingTimer, tapTimer, pointerStart;
function hideGreeting() {
  clearTimeout(greetingTimer);
  clearTimeout(tapTimer);
  $("greeting").hidden = true;
}
function greet() {
  if (!person || running || saving || reading) return;
  const p = draft || profile(), level = levelOf(p.score);
  const line = p.romance && level >= 4 ? affection[p.id][level-4] : greetings[p.id][level-1];
  mood("wave", atelierAssets.actionDuration("wave"));
  $("greeting").textContent = line;
  $("greeting").hidden = false;
  greetingTimer = setTimeout(hideGreeting, 3300);
}
$("tryBond").onclick = () => {
  if (matchMedia("(max-width:760px)").matches) $("stageBox").scrollIntoView({block:"start"});
  greet();
};
$("stageBox").addEventListener("pointerdown", e => {
  pointerStart = e.isPrimary && e.button === 0 && e.target === portrait ?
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
  const look = lookOf(p);
  const still = atelierAssets.stillUrl(look.id);
  const full = atelierAssets.portraitUrl(look.id);
  const wanted = look.animated && p.motion && !reducedMotion.matches ? atelierAssets.actionUrl(look.id, currentMood) : still;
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
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) return drawPortrait();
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
  $("stageName").textContent = stages[levelOf(p.score)-1][0];
  $("scoreText").textContent = p.score + " / 100";
  $("bondButton").setAttribute("aria-label", "Взаимность, " + $("stageName").textContent + ", " + p.score + " из 100. Настроить");
  [...$("bar").children].forEach((el,i) => el.firstChild.style.width = Math.max(0, Math.min(100,(p.score-i*20)*5))+"%");
  drawPortrait();
}
function phraseVote(text) {
  const clean = text.toLowerCase().trim().replace(/[.!?…]+$/u,"").trim();
  if (clean === "мне приятно") return "warm";
  if (clean === "чуть сдержаннее") return "less";
}
function addReactions(row, msg) {
  if (!profile().auto) return;
  const controls = make("div","reactions");
  for (const [vote,title,symbol] of [["warm","Теплее","heart"],["less","Сдержаннее","minus"]]) {
    const button = make("button");
    button.append(icon(symbol),title);
    button.dataset.feedback = vote;
    button.setAttribute("aria-pressed",String(msg.feedback === vote));
    button.title = "Взаимность " + (vote === "warm" ? "+5" : "−5") + ". Ещё раз для отмены";
    button.onclick = () => {
      if (!running && !draft && !saving) react(row, msg, msg.feedback === vote ? "none" : vote);
    };
    controls.append(button);
  }
  row.append(controls);
}
async function react(row, msg, feedback) {
  saving = true;
  toggle();
  try {
    const p = await profileRequest("/"+person.id+"/feedback","POST",{message_id:msg.id,feedback});
    profiles.set(p.id, p);
    msg.feedback = feedback;
    row.querySelectorAll("[data-feedback]").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.feedback === feedback)));
    paintProfile(p);
    if (feedback === "warm") {
      mood("warm", atelierAssets.actionDuration("warm"));
      if (lookOf(p).animated && p.motion && !reducedMotion.matches) {
        const heart = make("span","pulse-heart","♥");
        $("stageBox").append(heart);
        setTimeout(() => heart.remove(),1350);
      }
    } else mood("idle");
    toast((feedback === "none" ? "Оценка отменена" : p.stage) + " · " + p.score + " / 100");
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
      if (input.type === "checkbox") input.checked = draft[key];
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
function example(p) {
  const level = levelOf(p.score);
  const start = p.address.trim() ? p.address.trim()+", " : "";
  let line = ["давай познакомимся. Во что ты любишь играть?", "рада тебя видеть. Что сегодня попробуем?",
    "как насчёт ещё одной партии вместе?", "как ты после боя? Давай разберём его в твоём темпе.",
    "мне хорошо с тобой. Можем просто поболтать, если хочется."][level-1];
  if (p.romance && level >= 4) line = level === 5 ? "люблю наши вечера вдвоём. Устроим свидание у костра?" : "с тобой даже в подземелье уютно. Возьмёшь меня в отряд?";
  else if (p.tone === "playful") line = level >= 3 ? "снова спасаем мир или сначала разберём рюкзак?" : "какой у нас план на вечер, кроме победы?";
  else if (p.tone === "calm") line = level >= 3 ? "я рядом. Давай спокойно пройдём этот момент вместе." : "предлагаю спокойно сравнить варианты.";
  return start ? start+line : line[0].toUpperCase()+line.slice(1);
}
function preview() {
  if (!draft || saving) return;
  for (const key of fields) {
    const input = $(key);
    draft[key === "alias" ? "name" : key] = input.type === "checkbox" ? input.checked : key === "score" ? input.valueAsNumber : input.value;
  }
  if (!$("lookPicker").hidden) draft.look = $("look").value;
  const animated = lookOf(draft).animated;
  $("appearanceControls").hidden = !animated;
  $("staticLook").hidden = animated;
  const level = levelOf(draft.score);
  const [title,description] = stages[level-1];
  $("levelTitle").textContent = title;
  $("levelNumber").textContent = draft.score+" / 100";
  $("score").setAttribute("aria-valuetext",title+", "+draft.score+" из 100");
  $("description").textContent = description;
  $("autoText").textContent = draft.auto ? "Оценки под ответами меняют баллы." : "Уровень зафиксирован вручную.";
  $("romanceText").textContent = !draft.romance ? "Общение остаётся дружеским на всех уровнях." :
    level < 4 ? "Включится с уровня «Доверие» при 60 баллах." : "Разрешён. Можно отключить в любой момент.";
  $("voiceExample").textContent = (draft.name.trim() || person.name)+" · "+example(draft);
  $("bondExample").textContent = example(draft);
  [...$("marks").children].forEach((button,i) => button.classList.toggle("current",i+1 === level));
  paintProfile(draft);
  toggle();
}
function exitEditor() {
  if (saving) return;
  draft = null;
  $("editor").hidden = $("previewBadge").hidden = true;
  $("chatPane").hidden = $("customize").hidden = false;
  mood("idle");
  paintProfile(profile());
  const button = $("characters").children[cast.indexOf(person)];
  button.lastChild.textContent = button.title = profile().name;
  button.querySelector(".avatar").src = atelierAssets.portraitUrl(lookOf(profile()).id);
  render();
  if (matchMedia("(max-width:760px)").matches) $("companion").scrollIntoView({block:"start"});
}
async function persist(reset = false) {
  if (!draft || saving) return;
  preview();
  draft.name = draft.name.trim();
  if (!reset && !draft.name) {
    setTab("voice");
    $("formError").textContent = "Укажи имя героини.";
    $("formError").hidden = false;
    $("alias").focus();
    return;
  }
  const prev = profile();
  const patch = Object.fromEntries(Object.entries(draft).filter(([k,v]) => prev[k] !== v));
  saving = true;
  toggle();
  try {
    const p = await profileRequest("/"+person.id, reset?"DELETE":"PUT",reset ? undefined : patch);
    if (reset || p.score !== prev.score) state().log.forEach(m => delete m.feedback);
    profiles.set(p.id,p);
  } catch(e) {
    $("formError").hidden = false;
    $("formError").textContent = e.message;
    return;
  } finally { saving = false; toggle(); }
  exitEditor();
  toast(reset ? "Исходный профиль восстановлен" : "Настройки сохранены");
}
stages.forEach(([title],i) => {
  const button = make("button",null,title);
  button.onclick = () => {$("score").value=String(20*i); preview();};
  $("marks").append(button);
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
$("resetProfile").onclick = () => {$("resetDialog").returnValue = ""; $("resetDialog").showModal();};
$("resetDialog").onclose = () => {if ($("resetDialog").returnValue === "reset") persist(true);};
document.addEventListener("keydown", e => {
  if (draft && !saving && e.key === "Escape" && !$("resetDialog").open) exitEditor();
});
import("./atelier/assets.js").then(assets => {
  atelierAssets = assets;
  return init();
}).catch(() => notice("Не удалось загрузить профили и образы. Проверь запуск локального приложения."));
