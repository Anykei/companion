"use strict";

const topicLabels = {
  compare: "Сравнение в равных условиях",
  try: "Проба новой сборки",
  rescue: "Помощь напарнику",
  choose: "Самостоятельный выбор",
  improvise: "Необычное решение",
  joke: "Добрая шутка",
};
const moodLabels = {
  steady: "Спокойствие", joy: "Воодушевление", warm: "Тепло", focus: "Собранность", low: "Огорчение",
};
const memoryLabels = {relief: "Облегчение", joy: "Радость", interest: "Интерес", respect: "Уважение"};
const memoryDate = new Intl.DateTimeFormat("ru", {dateStyle: "long"});
let emotionEditor;
let simulationVersion = 0;

function companionRequest(id, path = "", method = "GET", data) {
  return jsonRequest("/api/companions/" + encodeURIComponent(id) + path, method, data);
}

function emotionStatus(section, message = "", error = false) {
  const output = $(section + "Status");
  output.textContent = message;
  output.classList.toggle("persona-error", error);
}

function showCompanionMood() {
  const output = $("companionMood");
  const name = moodLabels[state().semanticMood?.state];
  const text = name ? "Настроение · " + name : "";
  if (output.textContent !== text) output.textContent = text;
  output.hidden = !name;
}

function applyCompanionMood(id, mood) {
  const chat = stateOf(id);
  if (!chat || !moodLabels[mood?.state]) return;
  chat.semanticMood = mood;
  if (person?.id === id) showCompanionMood();
}

function receiveCompanionState(id, next) {
  const chat = stateOf(id);
  if (!chat) return;
  const previous = chat.companion;
  const moodChanged = chat.semanticMood?.state !== next.mood.state;
  chat.companion = next;
  if (next.match?.id) chat.match = next.match;
  if (next.affinity_mode) chat.affinityMode = next.affinity_mode;
  if (person?.id === id) {
    updateAffinityStatus();
    toggle();
  }
  applyCompanionMood(id, next.mood);
  if (person?.id === id && moodChanged && !running) void refreshPolicy(person);
  if (person?.id === id && previous && (previous.revision !== next.revision ||
      previous.episodes.map(item => item.id).join() !== next.episodes.map(item => item.id).join())) {
    void refreshProfile(id);
  }
  if (emotionEditor?.id === id) syncEmotionEditor(emotionEditor, next);
}

async function refreshCompanion(who = person) {
  if (!who) return;
  const chat = stateOf(who.id);
  const version = ++chat.companionRequest;
  try {
    const result = await companionRequest(who.id);
    if (chat === stateOf(who.id) && version === chat.companionRequest) receiveCompanionState(who.id, result);
  } catch (error) {
    if (emotionEditor?.id === who.id && !emotionEditor.current) {
      emotionStatus("preferences", error.message, true);
      emotionStatus("memory", error.message, true);
    }
  }
}

function samePreferences(first, second) {
  const keys = ["taste", "avoid", "half_life"];
  return keys.every(key => first[key] === second[key]) &&
    first.likes.length === second.likes.length && first.likes.every(topic => second.likes.includes(topic)) &&
    first.win.every((value, index) => value === second.win[index]) &&
    first.loss.every((value, index) => value === second.loss[index]);
}

function openEmotionEditor() {
  if (emotionEditor?.id === person.id) {
    void refreshCompanion();
    return;
  }
  const context = {id: person.id, dirty: false, working: false, memoryKey: undefined};
  emotionEditor = context;
  $("preferencesForm").hidden = $("memorySettings").hidden = true;
  emotionStatus("preferences");
  emotionStatus("memory");
  $("simulationMode").value = state().mode;
  $("simulationScenario").value = state().scenario || "";
  $("simulationOutcome").value = "";
  $("simulationScore").value = "20";
  $("simulationMinutes").value = "0";
  for (const id of ["simulationHistory", "simulationAction", "simulationLike"]) $(id).checked = false;
  $("simulationLook").replaceChildren(...person.looks.map(item => new Option(item.label, item.id)));
  $("simulationLook").value = lookOf(draft || profile()).id;
  invalidateSimulation();
  if (state().companion) syncEmotionEditor(context, state().companion);
  void refreshCompanion();
}

function closeEmotionEditor() {
  emotionEditor = undefined;
  invalidateSimulation();
}

function syncEmotionEditor(context, next) {
  if (!context.current) {
    emotionStatus("preferences");
    emotionStatus("memory");
  }
  context.current = next;
  if (!context.dirty) {
    if (context.revision !== next.revision) fillEmotionPreferences(context, next);
  } else if (samePreferences(context.base, next.preferences)) {
    context.revision = next.revision;
  } else if (context.revision !== next.revision) {
    emotionStatus("preferences", "Другое окно сохранило предпочтения. Твои правки остаются в черновике.", true);
  }
  $("preferencesForm").hidden = $("memorySettings").hidden = false;
  drawEmotionMemory(context);
}

function fillEmotionPreferences(context, next) {
  context.revision = next.revision;
  context.base = structuredClone(next.preferences);
  context.preferences = structuredClone(next.preferences);
  context.dirty = false;
  $("preferenceTaste").value = context.preferences.taste;
  $("moodHalfLife").value = context.preferences.half_life;
  $("avoidTopic").value = context.preferences.avoid;
  for (const checkbox of $("favoriteTopics").querySelectorAll("input")) {
    checkbox.checked = context.preferences.likes.includes(checkbox.value);
  }
  updatePreferenceOptions(context.preferences);
  $("savePreferences").disabled = true;
}

function updatePreferenceOptions(preferences) {
  for (const checkbox of $("favoriteTopics").querySelectorAll("input")) {
    checkbox.disabled = checkbox.value === preferences.avoid || (!checkbox.checked && preferences.likes.length === 2);
  }
  for (const option of $("avoidTopic").options) option.disabled = preferences.likes.includes(option.value);
}

function readEmotionPreferences() {
  const context = emotionEditor;
  if (!context?.preferences) return;
  const preferences = {
    ...context.preferences,
    taste: $("preferenceTaste").value,
    half_life: $("moodHalfLife").valueAsNumber,
    avoid: $("avoidTopic").value,
    likes: Array.from($("favoriteTopics").querySelectorAll("input:checked"), input => input.value),
  };
  context.preferences = preferences;
  context.dirty = !samePreferences(context.base, preferences);
  $("savePreferences").disabled = !context.dirty;
  updatePreferenceOptions(preferences);
  if (context.revision === context.current.revision) emotionStatus("preferences");
  invalidateSimulation();
}

function drawEmotionMemory(context) {
  const {memory_enabled: active, episodes} = context.current;
  const key = JSON.stringify([active, episodes]);
  if (key === context.memoryKey) return;
  context.memoryKey = key;
  $("memorySummary").textContent = active
    ? (episodes.length ? "Эпизоды в памяти · " + episodes.length + " из 24" : "Память включена. Эпизодов пока нет.")
    : "Память выключена. Включи её, чтобы героиня могла вспоминать подтверждённые эпизоды.";
  $("memoryToggle").textContent = active ? "Приостановить память" : "Включить память";
  $("memoryClear").disabled = active && !episodes.length;
  $("memoryEpisodes").replaceChildren(...(active ? episodes.map(memoryEpisode) : []));
}

function memoryEpisode(episode) {
  const row = make("li", "memory-episode");
  const time = make("time", null, memoryDate.format(new Date(episode.occurred_at)));
  time.dateTime = episode.occurred_at;
  const forget = make("button", null, "Забыть");
  const correct = make("button", null, "Исправить оценку");
  forget.type = correct.type = "button";
  forget.onclick = () => void changeMemory("forget", episode.id);
  correct.onclick = () => void changeMemory("correct", episode.id);
  const tools = make("div", "persona-tools");
  tools.append(forget, correct);
  row.append(make("strong", null, topicLabels[episode.topic]), time,
    make("span", null, memoryLabels[episode.emotion]), tools);
  return row;
}

async function changeEmotionSettings(section, operation) {
  const context = emotionEditor;
  if (!context?.current || context.working) return;
  context.working = true;
  const chat = stateOf(context.id);
  chat.companionRequest++;
  toggle();
  try {
    await operation(context);
  } catch (error) {
    await refreshCompanion(person);
    emotionStatus(section, error.message, true);
  } finally {
    context.working = false;
    toggle();
  }
}

async function changeMemory(action, episodeId) {
  const confirmations = {
    enable: ["Включить память?", "Героиня сможет сохранять тему, дату и реакцию на подтверждённые поступки до 30 дней. Текст и снимки не сохраняются."],
    clear: ["Очистить память?", "Сохранённые эпизоды этой героини будут удалены. Симпатия сохранится."],
    forget: ["Забыть эпизод?", "Героиня перестанет учитывать этот эпизод в новых разговорах. Симпатия сохранится."],
    correct: ["Исправить оценку эпизода?", "Ошибочный эпизод будет удалён. Симпатия пересчитается с учётом зависимых начислений."],
  };
  const context = emotionEditor;
  if (!context?.current || context.working || $("personaConfirm").open) return;
  if (confirmations[action] && !await confirmPersona(...confirmations[action])) return;
  if (emotionEditor !== context) return;
  void changeEmotionSettings("memory", async current => {
    const body = {action, revision: current.current.revision};
    if (episodeId) body.episode_id = episodeId;
    const next = await companionRequest(current.id, "/memory", "POST", body);
    receiveCompanionState(current.id, next);
    clearAnswerLinks();
    void refreshPolicy(person);
    emotionStatus("memory", {
      enable: "Память включена.", pause: "Память приостановлена.", clear: "Память очищена.",
      forget: "Эпизод удалён.", correct: "Оценка исправлена.",
    }[action]);
  });
}

function invalidateSimulation() {
  simulationVersion++;
  $("simulationResult").hidden = true;
  $("runSimulation").disabled = false;
  emotionStatus("simulation");
}

function simulatorLook() {
  return emotionEditor && !$("simulationPage").hidden ? $("simulationLook").value : "";
}

async function runSimulation() {
  const context = emotionEditor;
  if (!context || context.working) return;
  const version = ++simulationVersion;
  const initial = $("simulationScore").valueAsNumber;
  const body = {
    mode: $("simulationMode").value,
    scenario: $("simulationScenario").value || null,
    outcome: $("simulationOutcome").value || null,
    score: initial,
    minutes: $("simulationMinutes").valueAsNumber,
    preferences: context.preferences,
    history: $("simulationHistory").checked,
    action: $("simulationAction").checked,
    like: $("simulationLike").checked,
  };
  if (personaEditor?.draft) body.persona = formPersonaRaw();
  $("runSimulation").disabled = true;
  emotionStatus("simulation", "Рассчитываю…");
  try {
    const result = await companionRequest(context.id, "/preview", "POST", body);
    if (version !== simulationVersion || context !== emotionEditor) return;
    $("simulationSummary").textContent = moodLabels[result.mood.state] + " · Симпатия " + initial + " → " + result.score;
    $("simulationPolicy").textContent = [
      result.reference ? "Вспомнит похожий эпизод" : "Без обращения к памяти",
      personaBehavior.touch[result.policy.touch],
      personaBehavior.waiting[result.policy.waiting],
    ].join(" · ");
    $("simulationSystem").textContent = result.system;
    $("simulationResult").hidden = false;
    emotionStatus("simulation");
  } catch (error) {
    if (version === simulationVersion) emotionStatus("simulation", error.message, true);
  } finally {
    if (version === simulationVersion) $("runSimulation").disabled = false;
  }
}

selectOptions($("chatScenario"), {"": "Без темы", ...topicLabels});
selectOptions($("avoidTopic"), {"": "Нет", ...topicLabels});
selectOptions($("simulationScenario"), {"": "Без темы", ...topicLabels});
selectOptions($("simulationMode"), personaModes);
for (const [topic, label] of Object.entries(topicLabels)) {
  const wrapper = make("label");
  const input = make("input");
  input.type = "checkbox";
  input.value = topic;
  wrapper.append(input, label);
  $("favoriteTopics").append(wrapper);
}
$("preferencesForm").oninput = readEmotionPreferences;
$("discardPreferences").onclick = () => {
  fillEmotionPreferences(emotionEditor, emotionEditor.current);
  emotionStatus("preferences", "Открыты сохранённые предпочтения.");
  invalidateSimulation();
};
$("preferencesForm").onsubmit = event => {
  event.preventDefault();
  void changeEmotionSettings("preferences", async context => {
    const next = await companionRequest(context.id, "/preferences", "PUT",
      {revision: context.revision, preferences: context.preferences});
    fillEmotionPreferences(context, next);
    receiveCompanionState(context.id, next);
    clearAnswerLinks();
    void refreshPolicy(person);
    emotionStatus("preferences", "Предпочтения сохранены.");
  });
};
$("memoryToggle").onclick = () => void changeMemory(emotionEditor.current.memory_enabled ? "pause" : "enable");
$("memoryClear").onclick = () => void changeMemory("clear");
$("simulationForm").oninput = () => {
  invalidateSimulation();
  drawPortrait();
};
$("simulationForm").onsubmit = event => {
  event.preventDefault();
  void runSimulation();
};
setInterval(() => {
  if (person && !document.hidden && !running && !saving && !emotionEditor?.working) void refreshCompanion();
}, 4000);
window.addEventListener("focus", () => {
  if (person && !running && !saving && !emotionEditor?.working) void refreshCompanion();
});
