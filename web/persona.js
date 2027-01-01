"use strict";

const personaModes = {
  chat: "Разговор", work: "Работа", game: "Игра", rpg: "Ролевая игра", defeat: "После поражения"
};
const personaSignals = {
  precision: "Тщательная проверка", courage: "Смелость в деле", care: "Забота о другом",
  independence: "Самостоятельность", creativity: "Изобретательность", banter: "Добрая ирония",
  recklessness: "Безответственный риск", contempt: "Унижение человека"
};
const personaBehavior = {
  initiative: {off: "Только по запросу", rare: "Изредка по событию", event: "По разрешённым событиям"},
  touch: {off: "Без реакции", reserved: "Сдержанные", friendly: "Дружеские", playful: "Игривые"},
  waiting: {still: "Без движения", calm: "Спокойная пауза", expressive: "Эмоциональная пауза"}
};
const personaWeights = {
  "-2": "Резко против", "-1": "Не одобряет", 0: "Нейтрально", 1: "Ценит", 2: "Особенно ценит"
};
const personaPhases = ["Знакомство", "Сближение", "Доверие"];
const positiveSignals = Object.keys(personaSignals).slice(0, 6);
const personaLimit = 16_384;
const personaInputIds = {label: "personaLabel", persona: "personaStyle", example: "personaExample"};
const personaBehaviorIds = {initiative: "personaInitiative", touch: "personaTouch", waiting: "personaWaiting"};
let personaEditor, personaPreviewVersion = 0;

function selectOptions(element, choices) {
  element.replaceChildren(...Object.entries(choices).map(([id, label]) => new Option(label, id)));
}

async function personaRequest(id, action = "", method = "GET", raw) {
  return jsonRequest("/api/personas/" + encodeURIComponent(id) + action, method, raw, true);
}

function setPersonaStatus(message = "", error = false) {
  const status = $("personaStatus");
  status.textContent = message;
  status.classList.toggle("persona-error", error);
}

function setPersonaTab(name) {
  for (const button of document.querySelectorAll("[data-persona-tab]")) {
    const active = name === button.dataset.personaTab;
    button.setAttribute("aria-pressed", String(active));
    const suffix = button.dataset.personaTab;
    $("persona" + suffix[0].toUpperCase() + suffix.slice(1)).hidden = !active;
  }
}

function showPersonaEditor() {
  if (personaEditor?.id === person.id) return;
  const context = {id: person.id, threadId: state().threadId, mode: state().mode, phase: 0, working: false};
  personaEditor = context;
  $("personaForm").hidden = true;
  const templates = cast.filter(item => item.id !== person.id);
  $("personaTemplateBox").hidden = !templates.length;
  $("personaTemplate").replaceChildren(...templates.map(item => new Option(profile(item).name, item.id)));
  $("personaSituation").value = $("personaPreviewMode").value = context.mode;
  $("personaPhase").value = "0";
  setPersonaTab("base");
  void openPersonaDraft(context);
}

async function openPersonaDraft(context) {
  setPersonaStatus("Загружаю характер…");
  try {
    const saved = await personaRequest(context.id, "?mode=" + context.mode + "&thread_id=" + context.threadId);
    if (personaEditor !== context) return;
    applyPersonaDraft(context, saved.persona, saved.revision);
    applyChatPresentation(context.id, saved);
    $("personaForm").hidden = false;
    setPersonaStatus();
    void updatePersonaPreview();
  } catch (error) {
    if (personaEditor !== context) return;
    closePersonaEditor();
    setPersonaStatus(error.message + " Открой вкладку ещё раз.", true);
  }
}

function closePersonaEditor() {
  personaEditor = undefined;
  personaPreviewVersion++;
  $("personaForm").inert = false;
}

function applyPersonaDraft(context, value, revision = context.revision) {
  context.draft = structuredClone(value);
  context.revision = revision;
  fillPersonaForm();
}

function fillPersonaForm() {
  const data = personaEditor.draft;
  for (const [field, id] of Object.entries(personaInputIds)) $(id).value = data[field];
  for (const [field, id] of Object.entries(personaBehaviorIds)) $(id).value = data[field];
  for (const select of $("personaWeights").querySelectorAll("select")) select.value = String(data.values[select.name]);
  $("personaDirection").value = data.modes[personaEditor.mode];
  fillPersonaPhase();
  invalidatePersonaPreview();
}

function fillPersonaPhase() {
  const data = personaEditor.draft;
  const phase = data.arc[personaEditor.phase];
  $("personaMotive").value = phase.motive;
  $("personaEcho").value = phase.echo;
  for (const input of $("personaKeys").querySelectorAll("input")) {
    input.checked = phase.keys.includes(input.name);
    input.disabled = data.values[input.name] === 0 || (phase.keys.length === 2 && !input.checked);
  }
}

function invalidatePersonaPreview() {
  personaPreviewVersion++;
  $("personaPrompt").hidden = $("personaPolicy").hidden = true;
  $("personaPreview").disabled = false;
}

function formPersonaRaw() {
  return JSON.stringify(personaEditor.draft, null, 2);
}
function personaPreviewPath(context) {
  return "/preview?mode=" + $("personaPreviewMode").value + "&thread_id=" + context.threadId;
}

async function updatePersonaPreview() {
  const context = personaEditor;
  if (!context?.draft || context.working) return;
  const version = ++personaPreviewVersion;
  $("personaPreview").disabled = true;
  setPersonaStatus();
  try {
    const check = await personaRequest(context.id, personaPreviewPath(context), "POST", formPersonaRaw());
    if (personaEditor !== context || version !== personaPreviewVersion) return;
    showPersonaPreview(check);
  } catch (error) {
    if (personaEditor === context && version === personaPreviewVersion) setPersonaStatus(error.message, true);
  } finally {
    if (personaEditor === context && version === personaPreviewVersion) $("personaPreview").disabled = false;
  }
}

function showPersonaPreview({system, policy}) {
  $("personaPrompt").textContent = system;
  $("personaPrompt").hidden = false;
  $("personaPolicy").hidden = !policy;
  if (policy) {
    $("personaPolicy").textContent = [
      personaBehavior.initiative[policy.initiative],
      personaBehavior.touch[policy.touch],
      personaBehavior.waiting[policy.waiting]
    ].filter(Boolean).join(" · ");
  }
}

function confirmPersona(title, detail) {
  const dialog = $("personaConfirm");
  dialog.returnValue = "";
  $("personaConfirmTitle").textContent = title;
  $("personaConfirmText").textContent = detail;
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener("close", () => resolve(dialog.returnValue === "accept"), {once: true}));
}

async function changePersona(operation) {
  const context = personaEditor;
  if (!context?.draft || context.working) return;
  context.working = true;
  toggle();
  invalidatePersonaPreview();
  setPersonaStatus();
  try {
    await operation(context);
  } catch (error) {
    if (personaEditor === context) setPersonaStatus(error.message, true);
  } finally {
    if (personaEditor === context) {
      context.working = false;
      toggle();
    }
  }
}

function updatePersonaField(write) {
  if (!personaEditor?.draft) return;
  write(personaEditor.draft);
  invalidatePersonaPreview();
}

selectOptions($("chatMode"), personaModes);
selectOptions($("personaSituation"), personaModes);
selectOptions($("personaPreviewMode"), personaModes);
selectOptions($("personaPhase"), personaPhases);
for (const button of document.querySelectorAll("[data-persona-tab]")) {
  button.onclick = () => setPersonaTab(button.dataset.personaTab);
}
for (const [field, id] of Object.entries(personaInputIds)) {
  $(id).oninput = event => updatePersonaField(data => {data[field] = event.target.value;});
}
for (const [field, id] of Object.entries(personaBehaviorIds)) {
  selectOptions($(id), personaBehavior[field]);
  $(id).onchange = event => updatePersonaField(data => {data[field] = event.target.value;});
}
for (const [key, title] of Object.entries(personaSignals)) {
  const label = make("label", null, title);
  const select = make("select");
  const weights = positiveSignals.includes(key) ? [0, 1, 2] : [-2, -1, 0];
  select.name = key;
  select.replaceChildren(...weights.map(value => new Option(personaWeights[value], value)));
  select.onchange = () => updatePersonaField(data => {
    data.values[key] = Number(select.value);
    if (!data.values[key]) {
      for (const phase of data.arc) phase.keys = phase.keys.filter(item => item !== key);
    }
    fillPersonaPhase();
  });
  label.append(select);
  $("personaWeights").append(label);
}
for (const key of positiveSignals) {
  const label = make("label");
  const input = make("input");
  input.type = "checkbox";
  input.name = key;
  input.onchange = () => updatePersonaField(data => {
    const phase = data.arc[personaEditor.phase];
    if (input.checked && phase.keys.length < 2) phase.keys.push(key);
    if (!input.checked) phase.keys = phase.keys.filter(value => value !== key);
    fillPersonaPhase();
  });
  label.append(input, personaSignals[key]);
  $("personaKeys").append(label);
}
$("personaSituation").onchange = event => {
  personaEditor.mode = event.target.value;
  $("personaDirection").value = personaEditor.draft.modes[personaEditor.mode];
};
$("personaDirection").oninput = event => updatePersonaField(data => {data.modes[personaEditor.mode] = event.target.value;});
$("personaPhase").onchange = event => {
  personaEditor.phase = Number(event.target.value);
  fillPersonaPhase();
};
$("personaMotive").oninput = event => updatePersonaField(data => {data.arc[personaEditor.phase].motive = event.target.value;});
$("personaEcho").oninput = event => updatePersonaField(data => {data.arc[personaEditor.phase].echo = event.target.value;});
$("personaPreviewMode").onchange = updatePersonaPreview;
$("personaPreview").onclick = updatePersonaPreview;
$("personaCopy").onclick = () => changePersona(async context => {
  const source = $("personaTemplate").value;
  if (!source) return;
  const template = await personaRequest(source);
  if (personaEditor !== context) return;
  applyPersonaDraft(context, {...template.persona, id: context.id});
  setPersonaStatus("Параметры скопированы в черновик.");
});
$("personaImport").onclick = () => $("personaFile").click();
$("personaFile").onchange = event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  void changePersona(async context => {
    if (file.size > personaLimit) throw new Error("Лимит файла 16 КиБ.");
    if (!await confirmPersona("Импортировать характер?", "Параметры из файла заменят текущий черновик. Для записи нажми «Сохранить характер».")) return;
    const check = await personaRequest(context.id, personaPreviewPath(context), "POST", await file.arrayBuffer());
    if (personaEditor !== context) return;
    const data = JSON.parse(await file.text());
    if (personaEditor !== context) return;
    applyPersonaDraft(context, data);
    showPersonaPreview(check);
    setPersonaStatus("Характер импортирован в черновик.");
  });
};
$("personaExport").onclick = () => changePersona(async context => {
  const raw = formPersonaRaw();
  const check = await personaRequest(context.id, personaPreviewPath(context), "POST", raw);
  if (personaEditor !== context) return;
  showPersonaPreview(check);
  const url = URL.createObjectURL(new Blob([raw], {type: "application/json"}));
  const link = make("a");
  link.href = url;
  link.download = context.id + "-persona.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$("personaDiscard").onclick = () => changePersona(async context => {
  const saved = await personaRequest(context.id);
  if (personaEditor !== context) return;
  applyPersonaDraft(context, saved.persona, saved.revision);
  setPersonaStatus("Открыта сохранённая версия характера.");
});
$("personaSave").onclick = () => changePersona(async context => {
  const saved = await personaRequest(context.id, "?revision=" + context.revision, "PUT", formPersonaRaw());
  if (personaEditor !== context) return;
  applyPersonaDraft(context, saved.persona, saved.revision);
  clearAnswerLinks();
  applyChatPresentation(context.id, saved);
  setPersonaStatus("Характер сохранён.");
});
$("personaReset").onclick = () => changePersona(async context => {
  if (!await confirmPersona("Вернуть исходный характер?", "Текущий характер будет заменён шаблоном этой героини.")) return;
  const saved = await personaRequest(context.id, "?revision=" + context.revision, "DELETE");
  if (personaEditor !== context) return;
  applyPersonaDraft(context, saved.persona, saved.revision);
  clearAnswerLinks();
  applyChatPresentation(context.id, saved);
  setPersonaStatus("Исходный характер восстановлен.");
});
