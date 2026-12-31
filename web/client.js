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
const state = () => chats.get(person.id);
let person, cast, busy = false, reading = false, running = null;
const thread = $("thread"), question = $("question"), model = $("models");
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
  const locked = Boolean(running) || reading || saving;
  $("attach").disabled = locked || state().files.length >= 2;
  $("clear").disabled = locked || !(state().log.length || state().files.length || question.value);
  $("reload").disabled = busy || locked;
  model.disabled = busy || locked || !model.value;
  question.disabled = locked;
  $("send").disabled = !running && (busy || locked || !model.value || !question.value.trim());
  $("send").replaceChildren(icon(running ? "stop" : "arrow-up"));
  $("send").title = running ? "Остановить" : "Отправить";
  $("send").setAttribute("aria-label", $("send").title);
  document.querySelectorAll("nav button,.suggestions button,.reactions button").forEach(el => el.disabled = locked || !!draft);
  for (const id of ["customize","bondButton","view2d"]) $(id).disabled = locked;
  $("view3d").disabled = locked || !lookOf(draft || profile()).animated;
  $("editor").inert = saving;
}
function displayMessage(m) {
  const row = make("div", "entry " + m.role);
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
    for (const prompt of [person.example, sharedExample]) {
      const button = make("button", null, prompt);
      button.append(icon("arrow"));
      button.onclick = () => {
        question.value = prompt;
        question.focus();
        toggle();
        mood("point", atelierAssets.actionDuration("point"));
      };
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
function choose(next) {
  if (running || reading || draft || saving) return;
  if (person) state().draft = question.value;
  person = next;
  mood("idle");
  for (const key of ["name", "tagline", "role"]) $(key).textContent = person[key];
  document.documentElement.style.setProperty("--accent", person.accent);
  [...$("characters").children].forEach((btn, i) => btn.setAttribute("aria-pressed", String(cast[i] === next)));
  paintProfile(profile());
  question.value = state().draft;
  if (model.value) notice();
  render();
}
async function loadModels() {
  busy = true;
  toggle();
  const old = model.value;
  $("status").classList.remove("ready");
  $("status").textContent = "LM Studio";
  model.replaceChildren(new Option("Поиск модели…", ""));
  try {
    const r = await fetch("/api/models");
    const data = await r.json();
    if (!r.ok) throw new Error(data.detail || "Сервер недоступен.");
    if (!data.models.length) throw new Error("Список моделей пуст. Загрузи модель в LM Studio и обнови список.");
    model.replaceChildren(...data.models.map(n => new Option(n,n)));
    if (data.models.includes(old)) model.value = old;
    $("status").classList.add("ready");
    notice();
  } catch (e) {
    model.replaceChildren(new Option("Нет моделей", ""));
    notice(e.message + " Нажми «Обновить список моделей» вверху.");
  } finally {busy = false; toggle();}
}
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
$("files").onchange = e => {add(Array.from(e.target.files));e.target.value="";};
document.addEventListener("paste", e => {
  if (e.clipboardData.files.length) {e.preventDefault(); add(Array.from(e.clipboardData.files));}
});
$("clear").onclick = () => $("dialog").showModal();
$("dialog").onclose = () => {
  if ($("dialog").returnValue !== "clear") return;
  chats.set(person.id, {log:[],files:[],draft:""});
  question.value = "";
  $("dialog").returnValue = "";
  if (model.value) notice();
  render();
};
question.oninput = toggle;
question.onkeydown = e => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!$("send").disabled && !running) $("form").requestSubmit();
  }
};
$("form").onsubmit = async e => {
  e.preventDefault();
  if (running) {running.abort();return;}
  if (!question.value.trim() || !model.value || busy || reading || draft || saving) return;
  const chat = state();
  const user = {role:"user", content:question.value.trim(), n:chat.files.length};
  const messages = chat.log.filter(m=>!m.stopped).slice(-12)
    .concat(user).map(m => ({role:m.role, content:m.content.slice(0,32000)}));
  const images = chat.files;
  const answer = {role:"assistant", content:""};
  const controller = new AbortController();
  const started = performance.now();
  let first = 0;
  const seconds = t => ((t - started) / 1000).toFixed(2).replace(".", ",") + " с";
  running = controller;
  mood("thinking");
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
      body: JSON.stringify({character:person.id,model:model.value,messages,images}),
      signal:controller.signal
    });
    if (!res.ok) throw new Error((await res.json()).detail || "Ошибка сервера.");
    const stream = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "", complete = false;
    while (true) {
      const {value,done} = await stream.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        const event = JSON.parse(line);
        if (event.error) throw new Error(event.error);
        if (event.done) complete = true;
        if (event.delta) {
          if (!first) {first = performance.now(); mood("talking");}
          const pin = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 72;
          answer.content += event.delta;
          row.querySelector("p").textContent = answer.content;
          if (pin) thread.scrollTop = thread.scrollHeight;
        }
      }
    }
    if (!complete || !answer.content.trim()) throw new Error("Модель не вернула полный текст. Повтори запрос или выбери другую модель.");
    answer.timing = "Начало ответа за " + seconds(first) + " · Всего " + seconds(performance.now());
    answer.id = crypto.randomUUID();
    row.append(make("small", "timing", answer.timing));
    addReactions(row, answer);
    if (thread.scrollHeight - thread.scrollTop - thread.clientHeight < 100) thread.scrollTop = thread.scrollHeight;
    chat.log.push(user,answer);
    mood("happy", atelierAssets.actionDuration("happy"));
    const vote = phraseVote(user.content);
    if (vote && profile().auto) await react(row, answer, vote);
    row.classList.remove("pending");
  } catch (error) {
    mood("idle");
    if (controller.signal.aborted && answer.content) {
      answer.stopped = user.stopped = true;
      chat.log.push(user,answer);
    } else {
      question.value = user.content;
      chat.files = images;
    }
    notice(controller.signal.aborted ? "Ответ остановлен." : error.message);
    render();
  } finally {
    running = null;
    toggle();
    question.focus({preventScroll:true});
  }
};
async function init() {
  cast = await (await fetch("/api/characters")).json();
  for (const p of await profileRequest("")) profiles.set(p.id, p);
  for (const c of cast) {
    const b = make("button");
    b.title = profile(c).name;
    b.append(avatar(c), make("span", null, profile(c).name));
    b.onclick = () => choose(c);
    $("characters").append(b);
    chats.set(c.id, {log:[],draft:"",files:[]});
  }
  choose(cast[0]);
  await loadModels();
}
