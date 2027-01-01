"use strict";

const portrait = $("portrait");
const canvas = $("portraitCanvas");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const legacyMoods = {think: "thinking", joy: "happy", shy: "warm", wave: "wave", point: "point"};
let atelierAssets, packages, contacts, sceneClock, director, browserAvatar;
let portraitRequest, packageState, displayed, sceneEpoch, visualTurn;
let sceneTimer, statusTimer, lastCue, greetingTimer, pointerStart;
let framingChange;
let contactRequest;

function hideGreeting() {
  clearTimeout(greetingTimer);
  $("greeting").hidden = true;
}

function canGreet() {
  return person && !running && !saving && !reading && !draft && state().mode !== "defeat" &&
    state().policy?.touch && state().policy.touch !== "off";
}

function greet(zone) {
  if (!canGreet() || !$("greeting").hidden) return;
  const gesture = !zone || zone.startsWith("hand") ? "wave" : ["head", "cheek", "hair", "forehead"].includes(zone) ?
    "shy" : zone.startsWith("shoulder") ? "joy" : null;
  if (!gesture) return;
  const p = profile();
  const reserved = state().policy.touch === "reserved";
  avatarGesture(reserved ? "think" : gesture);
  showGreeting(p, reserved);
}

function showGreeting(p, reserved) {
  $("greeting").textContent = greetings[p.id][reserved ? 0 : levelOf(p.score) - 1];
  $("greeting").hidden = false;
  greetingTimer = setTimeout(hideGreeting, 3300);
}

function contactPoint(event) {
  const hit = browserAvatar?.contactAt(event.clientX, event.clientY);
  return hit ? {...hit, id: event.pointerId, x: event.clientX, y: event.clientY, t: event.timeStamp} : null;
}

function updatePortraitInput() {
  const enabled = canGreet();
  for (const element of [portrait, canvas]) {
    element.tabIndex = enabled && !element.hidden ? 0 : -1;
    element.classList.toggle("touchable", !!enabled && element === canvas);
  }
}

$("stageBox").addEventListener("pointerdown", event => {
  if (pointerStart || !event.isPrimary || event.button !== 0 || event.target !== canvas || !canGreet()) {
    pointerStart = null;
    return;
  }
  const point = contactPoint(event);
  if (point) pointerStart = [point];
});
$("stageBox").addEventListener("pointermove", event => {
  if (pointerStart?.[0].id !== event.pointerId) return;
  const point = contactPoint(event);
  if (!point || pointerStart.length >= 512) pointerStart = null;
  else pointerStart.push(point);
});
$("stageBox").addEventListener("pointerup", event => {
  if (pointerStart?.[0].id !== event.pointerId) return;
  const trace = pointerStart;
  pointerStart = null;
  const last = contactPoint(event);
  if (!last) return;
  const kind = contacts.contactKind([...trace, last], {interactive: canGreet()});
  if (kind) void reactToContact({kind, zone: trace[0].zone, side: trace[0].side});
});
for (const event of ["pointercancel", "lostpointercapture", "pointerleave"])
  $("stageBox").addEventListener(event, () => { pointerStart = null; });
$("stageBox").addEventListener("keydown", event => {
  if ((event.target === portrait || event.target === canvas) && !event.repeat && ["Enter", " "].includes(event.key)) {
    event.preventDefault();
    greet();
  }
});

function showLegacy(wanted, still, fallback) {
  browserAvatar.stop();
  if (portraitRequest?.wanted !== wanted || portrait.hidden) {
    portraitRequest = {wanted, still, fallback};
    portrait.src = wanted;
  }
  portrait.hidden = false;
  updatePortraitInput();
}

function clearLegacy() {
  if (portrait.hidden) return;
  portraitRequest = null;
  portrait.hidden = true;
  portrait.removeAttribute("src");
}

portrait.addEventListener("error", () => {
  if (!portraitRequest || portrait.hidden) return;
  const {wanted, still, fallback} = portraitRequest;
  if (portrait.src === wanted && wanted !== still) portrait.src = still;
  else if (portrait.src === still && still !== fallback) portrait.src = fallback;
});

function announceView(message) {
  const notice = $("avatarNotice");
  if (notice.textContent !== message) notice.textContent = message;
  notice.hidden = !message;
}

function requestPack(look) {
  if (packageState?.look === look.id && packageState.character === person.id) return;
  const pending = {look: look.id, character: person.id, pack: undefined};
  packageState = pending;
  packages.loadPack(look.id, person.id).catch(() => null).then(pack => {
    if (packageState !== pending) return;
    pending.pack = pack;
    drawPortrait();
  });
}

function choosePresentation(p, look) {
  requestPack(look);
  const pack = packageState.pack;
  if (pack === undefined && displayed?.pack) return displayed;
  const wanted = (!draft && framingChange?.owner === person.id ? framingChange.framing : p.framing) || "torso";
  const available = frame => pack ? Boolean(pack.views[frame]) : frame === "torso";
  if (draft) for (const option of $("framing").options) option.disabled = pack !== undefined && !available(option.value);
  const framing = available(wanted) ? wanted :
    displayed?.look.id === look.id && available(displayed.framing) ? displayed.framing :
    ["torso", "head", "full"].find(available);
  if (!framing) return displayed;
  announceView(pack !== undefined && framing !== wanted ? "Этот ракурс недоступен. Сохранён доступный вид облика." : "");
  if (draft && pack !== undefined && framing !== wanted) $("framing").value = draft.framing = framing;
  const stageFraming = $("stageFraming");
  stageFraming.hidden = Boolean(draft) ||
    [...stageFraming.options].filter(option => available(option.value)).length < 2;
  for (const option of stageFraming.options) option.disabled = !available(option.value);
  stageFraming.value = framing;
  if (displayed?.framing !== framing || displayed?.look.id !== look.id) pointerStart = null;
  displayed = {pack, framing, look};
  return displayed;
}

function avatarClip(view, command, now) {
  const {action, phase, stampMs} = command;
  if (!action) return {clip: null, stampMs};
  if (command.action.startsWith("think.")) {
    const series = packages.completeSeries(view, action);
    if (!series) return {clip: null, stampMs};
    if (phase === "sequence") {
      const holdAt = stampMs + packages.clipDuration(series.in);
      return now < holdAt ? {clip: series.in, stampMs, nextAt: holdAt} : {clip: series.hold, stampMs: holdAt};
    }
    if (phase === "micro") {
      const compatible = (clip, name) => clip.action === name && clip.phase === "micro" && clip.from === series.hold.to;
      const micro = view.clips.find(clip => compatible(clip, "wait_long")) ??
        view.clips.find(clip => compatible(clip, action));
      return {clip: micro ?? series.hold, stampMs};
    }
    return {clip: series[phase] ?? null, stampMs};
  }
  return {clip: packages.selectClip(view, action, phase, command.variant), stampMs};
}

function drawPortrait() {
  if (!person || !browserAvatar) return;
  clearTimeout(sceneTimer);
  const p = draft || profile();
  const chat = state();
  const reduced = reducedMotion.matches || !p.motion;
  const quiet = chat.mode === "defeat" || chat.coolerLeft > 0 || ["focus", "low"].includes(chat.semanticMood?.state);
  director.display({hide: document.hidden, reduce: reduced, wait: chat.policy?.waiting ?? "calm", quiet,
    effects: chat.policy?.waiting === "expressive" && !quiet});
  if (document.hidden) {
    browserAvatar.stop();
    clearLegacy();
    updateCue(null);
    return;
  }
  const previewLook = simulatorLook();
  const look = lookOf(previewLook ? {...p, look: previewLook} : p);
  const presentation = choosePresentation(p, look);
  const now = sceneClock();
  const command = director.sample(now);
  if (!presentation) return;
  const {pack, framing, look: shownLook} = presentation;
  const view = pack?.views[framing];
  const still = atelierAssets.stillUrl(shownLook.id);
  const fallback = atelierAssets.portraitUrl(shownLook.id);
  const motion = shownLook.animated && !reduced && command.clip !== "still";
  let nextAt = command.nextAt ?? Infinity;
  if (!view || pack.legacy || (pack.placeholder && framing === "torso" && motion)) {
    const backup = view ? pack.url(view.still) : still;
    showLegacy(motion ? atelierAssets.actionUrl(shownLook.id, legacyMoods[command.clip] ?? "idle") : backup, backup, fallback);
  } else {
    const selected = reduced ? {clip: null, stampMs: command.stampMs} : avatarClip(view, command, now);
    let {clip, stampMs} = selected;
    nextAt = Math.min(nextAt, selected.nextAt ?? Infinity);
    if (!clip && !reduced && command.clip !== "still") clip = packages.selectClip(view, "idle", "hold");
    if (clip?.action === "idle" && clip.phase === "hold") stampMs = 0;
    if (clip?.source.type === "webp") {
      const backup = pack.url(view.still);
      const end = clip.phase === "hold" ? Infinity : stampMs + packages.clipDuration(clip);
      if (end > now) nextAt = Math.min(nextAt, end);
      showLegacy(now < end ? pack.url(clip.source.file) : backup, backup, fallback);
    } else {
      clearLegacy();
      if (!browserAvatar.show(pack, framing, clip, stampMs, clip?.phase === "hold")) showLegacy(still, still, fallback);
      updatePortraitInput();
    }
  }
  if (Number.isFinite(nextAt)) sceneTimer = setTimeout(drawPortrait, Math.max(12, nextAt - now));
  updateCue(!reduced && command.cue !== "none" ? command : null, pack);
}

function updateCue(command, pack) {
  const cue = $("waitCue");
  const key = command ? [command.epoch, command.requestId, command.cue].join("/") : null;
  if (!key) {
    lastCue = null;
    if (!cue.hidden) cue.removeAttribute("src");
    cue.hidden = true;
    return;
  }
  const declared = pack?.effects?.find(effect => effect.id === command.cue);
  if (key !== lastCue) {
    lastCue = key;
    cue.src = declared?.source?.file ? pack.url(declared.source.file) : atelierAssets.effectUrl(command.cue);
  }
  const layout = declared && browserAvatar.effectLayout(declared);
  for (const property of ["left", "top", "width", "height"])
    cue.style[property] = layout ? layout[property] + "px" : "";
  cue.hidden = false;
}

function avatarGesture(gesture) {
  if (!director) return;
  const view = displayed?.pack?.views[displayed.framing];
  const clip = view && packages.selectClip(view, gesture === "think" ? "look" : gesture, "once");
  const duration = clip ? packages.clipDuration(clip) : atelierAssets.actionDuration(legacyMoods[gesture] ?? gesture);
  director.touch(sceneEpoch, sceneClock(), gesture, duration);
  drawPortrait();
}

async function reactToContact(contact) {
  if (!canGreet() || contactRequest || !$("greeting").hidden) return;
  if (reducedMotion.matches || !profile().motion) {
    if (contact.kind === "tap") greet(contact.zone);
    return;
  }
  const {pack, framing, look} = displayed ?? {};
  const view = pack?.views[framing];
  const chat = state();
  const policy = chat.policy.touch;
  const mood = chat.coolerLeft > 0 ? "cooler" : chat.semanticMood?.state ?? "steady";
  const plan = contacts.planContact(contact, {policy, mood, look: look?.id, framing, view});
  if (!plan?.clip) return;
  const request = {version: sceneEpoch, serial: director.sample(sceneClock()).serial};
  contactRequest = request;
  const ready = await browserAvatar.prepareClip(plan.clip);
  if (contactRequest !== request) return;
  contactRequest = null;
  if (!ready || !canGreet() || reducedMotion.matches || !profile().motion || document.hidden
      || sceneEpoch !== request.version || pack !== displayed?.pack || framing !== displayed.framing
      || state().policy.touch !== policy || (state().coolerLeft > 0 ? "cooler" : state().semanticMood?.state ?? "steady") !== mood
      || director.sample(sceneClock()).serial !== request.serial) return;
  if (!director.touch(sceneEpoch, sceneClock(), plan.gesture, plan.duration, plan.variant)) return;
  drawPortrait();
  showGreeting(profile(), policy === "reserved");
}

function refreshStreamStatus() {
  clearTimeout(statusTimer);
  const status = $("streamStatus");
  let text = "";
  if (visualTurn && !document.hidden) {
    const now = sceneClock();
    const elapsed = now - visualTurn.started;
    if (visualTurn.last !== null) {
      const gap = now - visualTurn.last;
      if (gap >= 4000) text = "Ожидаю продолжение";
      else statusTimer = setTimeout(refreshStreamStatus, 4000 - gap);
    } else if (elapsed >= 30000) {
      text = "Ожидание ответа · " + Math.floor(elapsed / 1000) + " с";
      statusTimer = setTimeout(refreshStreamStatus, 1000);
    } else statusTimer = setTimeout(refreshStreamStatus, 30000 - elapsed);
  }
  if (status.textContent !== text) status.textContent = text;
  status.hidden = !text;
}

function beginAvatarTurn(requestId, comparison) {
  hideGreeting();
  contactRequest = null;
  pointerStart = null;
  sceneEpoch = director.reset();
  visualTurn = {requestId, started: sceneClock(), last: null};
  director.begin(sceneEpoch, requestId, visualTurn.started, undefined, comparison ? "compare" : "reflect");
  drawPortrait();
  refreshStreamStatus();
}

function avatarText(requestId, text) {
  if (!text.trim() || visualTurn?.requestId !== requestId) return;
  visualTurn.last = sceneClock();
  director.data(sceneEpoch, requestId, visualTurn.last, text);
  drawPortrait();
  refreshStreamStatus();
}

function endAvatarTurn(requestId, outcome) {
  if (visualTurn?.requestId !== requestId) return;
  visualTurn = null;
  director.end(sceneEpoch, requestId, sceneClock(), outcome);
  drawPortrait();
  refreshStreamStatus();
}

function resetAvatar() {
  hideGreeting();
  contactRequest = null;
  visualTurn = null;
  pointerStart = null;
  sceneEpoch = director.reset();
  drawPortrait();
  refreshStreamStatus();
}

$("stageFraming").addEventListener("change", async event => {
  const control = event.target;
  const owner = person?.id;
  const framing = control.value;
  if (!owner || draft || framingChange || !displayed?.pack?.views[framing]) return;
  framingChange = {owner, framing};
  control.disabled = true;
  drawPortrait();
  try {
    const updated = await profileRequest("/" + owner, "PUT", {framing});
    acceptProfile(updated);
  } catch (error) {
    toast("Не удалось сохранить крупность. " + error.message);
  } finally {
    framingChange = null;
    control.disabled = false;
    drawPortrait();
  }
});

document.addEventListener("visibilitychange", () => {
  hideGreeting();
  pointerStart = null;
  drawPortrait();
  refreshStreamStatus();
});
reducedMotion.addEventListener("change", drawPortrait);
window.addEventListener("resize", drawPortrait);

Promise.all([import("./atelier/assets.js"), import("./atelier/packages.js"), import("./atelier/director.js"),
  import("./avatar-scene.js"), import("./atelier/contact.js")]).then(([assets, packApi, timing, painter, contactApi]) => {
  atelierAssets = assets;
  packages = packApi;
  sceneClock = timing.sceneNow;
  director = timing.createDirector();
  contacts = contactApi;
  browserAvatar = new painter.AvatarScene(canvas);
  return init();
}).catch(error => {
  console.error(error);
  notice("Не удалось загрузить профили и образы. Проверь запуск локального приложения.");
});
