// Local, declarative Atelier v1 packs. Renderers keep the legacy WebP adapter
// for looks that lack a full v1 motion series.
const phases = new Set(["once", "in", "hold", "micro", "ready", "out"]);
const viewNames = ["head", "torso", "full"];
const identifier = /^[a-z][a-z0-9_.-]{0,63}$/;
const pathPart = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
const releaseDiagnostics = [];

function localAssets() {
  try {
    return import.meta.glob("./packs/**/*.{json,png,webp}", { query: "?url", import: "default", eager: true });
  } catch {
    return null; // The browser serves the same files from the local FastAPI process.
  }
}

const bundled = localAssets();
const moduleUrl = import.meta.url;
const lookIndex = new Map();
const loaded = new Map();
const clipIndices = new WeakMap();
let discovery;
const sha256 = /^[\da-f]{64}$/;
const life041Path = "storm/life041.json";

function lifeClips(resources, prefix, clip) {
  const key = prefix + clipKey(clip.action, clip.variant, clip.phase);
  const entry = resources.get(key);
  if (!entry || !sha256.test(entry.clipSha256) || clip.source?.type !== "frames") return false;
  const frames = clip.source.frames;
  if (!Array.isArray(frames) || !frames.every(frame => Array.isArray(frame)
      && typeof frame[0] === "string" && Number.isInteger(frame[1]) && frame[1] > 0)) return false;
  const paths = new Set(frames.map(([path]) => path));
  if (!entry.images || Object.keys(entry.images).length !== paths.size
      || [...paths].some(path => !Object.hasOwn(entry.images, path) || !sha256.test(entry.images[path]))) return false;
  const starts = new Set();
  let end = 0;
  for (const [, duration] of frames) {
    starts.add(end);
    end += duration;
  }
  const { firstMs, apexMs, releaseMs } = entry.cue ?? {};
  return firstMs > 0 && firstMs <= 130 && firstMs <= apexMs && apexMs < releaseMs
    && [firstMs, apexMs, releaseMs].every(time => starts.has(time));
}

function admittedLife(raw, lookId, resources) {
  if (raw?.characterId !== "yoruichi") return raw;
  return { ...raw, views: Object.fromEntries(Object.entries(raw.views ?? {}).map(([framing, view]) =>
    [framing, { ...view, clips: Array.isArray(view.clips) ? view.clips.filter(clip =>
      clip?.action !== "life" || lifeClips(resources, `${lookId}/${framing}/`, clip)) : view.clips }])) };
}

async function loadLifeCues(path) {
  if (path !== life041Path) return new Map();
  try {
    const data = await json(path);
    requirePack(data?.version === 1 && data.contract === "CL-041.1", "Неподдерживаемая версия меток анимации.");
    const clips = new Map();
    for (const batch of ["L1", "L2", "L3"]) {
      for (const [key, entry] of Object.entries(data.batches?.[batch] ?? {})) {
        if (entry && typeof entry === "object") clips.set(key, entry);
      }
    }
    return clips;
  } catch (error) {
    problem(path, error);
    return new Map();
  }
}

function requirePack(condition, message) {
  if (!condition) throw new Error(message);
}

export function localPath(value) {
  return typeof value === "string" && value.length <= 240
    && value.split("/").every((part) => pathPart.test(part) && !part.endsWith("."));
}

function urlFor(path) {
  requirePack(localPath(path), "Недопустимый локальный путь.");
  if (!bundled) return new URL("./packs/" + path, moduleUrl).href;
  const resolved = bundled["./packs/" + path];
  requirePack(typeof resolved === "string", "Файл отсутствует в сборке.");
  return resolved;
}

async function json(path) {
  const response = await fetch(urlFor(path));
  if (!response.ok) throw new Error("Каталог или манифест недоступен.");
  return response.json();
}

function problem(packageId, error) {
  const entry = { packageId, reason: error instanceof Error ? error.message : String(error) };
  if (!releaseDiagnostics.some((item) => item.packageId === packageId && item.reason === entry.reason)) {
    releaseDiagnostics.push(entry);
    console.warn("Atelier", packageId, entry.reason);
  }
}

export function packDiagnostics() {
  return releaseDiagnostics.slice();
}

function dimensions(value) {
  return Array.isArray(value) && value.length === 2
    && value.every((part) => Number.isInteger(part) && part > 0 && part <= 4096);
}

function sameSize(a, b) {
  return dimensions(a) && a[0] === b[0] && a[1] === b[1];
}

function point(value, size) {
  return Array.isArray(value) && value.length === 2
    && value.every((coordinate, axis) => Number.isFinite(coordinate) && coordinate >= 0 && coordinate < size[axis]);
}

function validateAnchors(anchors, size, base = false) {
  requirePack(anchors && typeof anchors === "object" && !Array.isArray(anchors), "Неверные точки привязки.");
  if (base) requirePack(["base", "grip", "fx"].every((key) => Object.hasOwn(anchors, key)), "Нет базовых точек.");
  requirePack(Object.entries(anchors).every(([key, p]) => identifier.test(key) && point(p, size)), "Точка вне холста.");
}

function validateZones(zones, size) {
  requirePack(Array.isArray(zones) && zones.length <= 80 && zones.every((zone) =>
    zone && typeof zone.id === "string" && identifier.test(zone.id) && Array.isArray(zone.polygon)
      && zone.polygon.length >= 3 && zone.polygon.length <= 100 && zone.polygon.every((p) => point(p, size))),
  "Неверная зона касания.");
}

const ms = (value) => Number.isInteger(value) && value > 0 && value <= 120_000;

function duration(source) {
  return source.type === "webp" ? source.durationMs
    : source.frames.reduce((total, frame) => total + frame.at(-1), 0);
}

function validateSource(source, size, assetSize) {
  requirePack(source && ["frames", "atlas", "webp"].includes(source.type), "Источник 2D не поддерживается.");
  if (source.type === "webp") {
    requirePack(ms(source.durationMs) && source.file?.endsWith(".webp") && sameSize(assetSize(source.file), size),
      "Неверный WebP или размер анимации.");
    return;
  }
  requirePack(Array.isArray(source.frames) && source.frames.length > 0 && source.frames.length <= 2000, "Нет кадров.");
  if (source.type === "frames") {
    requirePack(source.frames.every((f) => Array.isArray(f) && f.length === 2
      && typeof f[0] === "string" && f[0].endsWith(".png") && sameSize(assetSize(f[0]), size) && ms(f[1])),
    "Неверный PNG, размер или длительность кадра.");
    return;
  }
  const atlas = source.file?.endsWith(".png") && assetSize(source.file);
  requirePack(dimensions(atlas), "Атлас не найден.");
  requirePack(source.frames.every((f) => {
    if (!Array.isArray(f) || f.length !== 7 || !f.every(Number.isInteger)) return false;
    const [x, y, w, h, ox, oy, value] = f;
    return x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= atlas[0] && y + h <= atlas[1]
      && ox >= 0 && oy >= 0 && ox + w <= size[0] && oy + h <= size[1] && ms(value);
  }), "Кадр выходит за границы атласа или холста.");
}

function axisList(values, length, firstZero, inclusiveEnd) {
  return Array.isArray(values) && (!firstZero || values[0] === 0)
    && values.every((value, i) => Number.isInteger(value) && value >= 0
      && (inclusiveEnd ? value <= length : value < length) && (i === 0 || values[i - 1] < value));
}

function validateClip(clip, size, assetSize) {
  requirePack(clip && [clip.action, clip.phase, clip.variant, clip.from, clip.to]
    .every((key) => typeof key === "string" && identifier.test(key)) && phases.has(clip.phase), "Неверный ключ клипа.");
  requirePack(!(clip.phase === "hold" || clip.phase === "micro") || clip.from === clip.to, "Цикл меняет опорную позу.");
  requirePack(clip.direction === undefined || ["front", "left", "right", "up", "down"].includes(clip.direction), "Неверное направление.");
  requirePack(clip.mirrorAllowed === undefined || typeof clip.mirrorAllowed === "boolean", "Неверное отражение.");
  validateSource(clip.source, size, assetSize);
  const length = duration(clip.source);
  requirePack(clip.safeMs === undefined || axisList(clip.safeMs, length, false, false), "Неверные безопасные метки.");
  if (clip.geometry !== undefined) {
    requirePack(Array.isArray(clip.geometry) && axisList(clip.geometry.map((key) => key?.atMs), length, true, false),
      "Неверные метки геометрии.");
    for (const key of clip.geometry) {
      if (key.anchors !== undefined) validateAnchors(key.anchors, size);
      if (key.zones !== undefined) validateZones(key.zones, size);
    }
  }
  if (clip.motion !== undefined) {
    requirePack(Array.isArray(clip.motion) && axisList(clip.motion.map((key) => key?.[0]), length, true, true)
      && clip.motion.every((key) => Array.isArray(key) && key.length === 3 && Number.isFinite(key[1])
        && Math.abs(key[1]) <= size[0] * 4 && ["left", "right", "both", "none"].includes(key[2])),
    "Неверные ключи перемещения.");
  }
  requirePack(clip.motionSampling === undefined
    || (clip.motionSampling === "frame" && clip.motion && clip.source.type !== "webp"),
  "Покадровое перемещение требует доступных ключей и кадров.");
}

export function validateManifest(raw, owner, assetSize, warn = () => {}) {
  requirePack(raw?.schemaVersion === 1, "Неподдерживаемая версия манифеста.");
  requirePack(raw.characterId === owner.characterId && raw.lookId === owner.lookId, "Персонаж или облик не совпадает.");
  const views = {};
  for (const name of viewNames) {
    const view = raw.views?.[name];
    if (!view) continue;
    try {
      requirePack(dimensions(view.size) && typeof view.still === "string" && view.still.endsWith(".png")
        && sameSize(assetSize(view.still), view.size), "Неверный размер или неподвижный кадр.");
      validateAnchors(view.anchors, view.size, true);
      validateZones(view.zones, view.size);
      requirePack(Array.isArray(view.clips), "Нет списка клипов.");
      const clips = new Map();
      const seen = new Set();
      for (const clip of view.clips) {
        try {
          const key = clipKey(clip?.action, clip?.variant, clip?.phase);
          if (seen.has(key)) {
            clips.delete(key);
            warn(name + ": дублирующийся клип " + key);
            continue;
          }
          seen.add(key);
          validateClip(clip, view.size, assetSize);
          clips.set(key, clip);
        } catch (error) {
          warn(name + ": " + (clip?.action ?? "?") + ": " + error.message);
        }
      }
      views[name] = { ...view, clips: [...clips.values()] };
      clipIndices.set(views[name], clips);
    } catch (error) {
      warn(name + ": " + error.message);
    }
  }
  requirePack(Object.keys(views).length > 0, "Нет доступных видов.");
  const effects = [];
  for (const effect of Array.isArray(raw.effects) ? raw.effects : []) {
    try {
      requirePack(typeof effect?.id === "string" && identifier.test(effect.id) && typeof effect.anchor === "string"
        && identifier.test(effect.anchor) && dimensions(effect.size) && point(effect.pivot, effect.size)
        && !effects.some((other) => other.id === effect.id), "Неверный или повторяющийся эффект.");
      validateSource(effect.source, effect.size, assetSize);
      effects.push(effect);
    } catch (error) { warn(error.message); }
  }
  return { schemaVersion: 1, characterId: raw.characterId, lookId: raw.lookId, views, effects };
}

async function discover() {
  const inventory = await json("catalogs.json");
  requirePack(inventory?.schemaVersion === 1 && Array.isArray(inventory.catalogs)
    && inventory.assets && typeof inventory.assets === "object", "Неподдерживаемый каталог.");
  const duplicates = new Set();
  for (const path of inventory.catalogs) {
    try {
      requirePack(localPath(path) && /^[a-z][a-z0-9_-]*\/catalog\.json$/.test(path), "Недопустимый каталог пакета.");
      const catalog = await json(path);
      requirePack(catalog?.schemaVersion === 1 && Array.isArray(catalog.looks), "Неподдерживаемый каталог пакета.");
      const directory = path.slice(0, path.lastIndexOf("/") + 1);
      for (const look of catalog.looks) {
        if (!(typeof look?.characterId === "string" && identifier.test(look.characterId)
          && typeof look.lookId === "string" && identifier.test(look.lookId) && localPath(look.manifest)
          && look.manifest.endsWith("/manifest.json"))) {
          problem(path, "Недопустимая запись облика.");
          continue;
        }
        if (lookIndex.has(look.lookId) || duplicates.has(look.lookId)) {
          duplicates.add(look.lookId);
          lookIndex.delete(look.lookId);
          problem(path, "Дублирующийся облик " + look.lookId);
          continue;
        }
        lookIndex.set(look.lookId, { ...look, manifest: directory + look.manifest });
      }
    } catch (error) { problem(String(path), error); }
  }
  return { assets: inventory.assets, life: loadLifeCues(inventory.life041) };
}

export async function loadPack(lookId, characterId) {
  discovery ??= discover().catch((error) => {
    problem("catalogs", error);
    return { assets: {}, life: new Map() };
  });
  const { assets, life } = await discovery;
  const owner = lookIndex.get(lookId);
  if (!owner || (characterId !== undefined && owner.characterId !== characterId)) return null;
  if (!loaded.has(lookId)) {
    const base = owner.manifest.slice(0, owner.manifest.lastIndexOf("/") + 1);
    const assetSize = (path) => {
      if (!localPath(path) || (bundled && !Object.hasOwn(bundled, "./packs/" + base + path))) return null;
      return assets[base + path];
    };
    loaded.set(lookId, Promise.all([json(owner.manifest), life]).then(([raw, cues]) => ({
      ...validateManifest(admittedLife(raw, lookId, cues), owner, assetSize, (reason) => problem(lookId, reason)),
      placeholder: owner.placeholder === true,
      url(path) {
        requirePack(dimensions(assetSize(path)), "Ресурс отсутствует в каталоге облика.");
        return urlFor(base + path);
      },
    })).catch((error) => { problem(lookId, error); return null; }));
  }
  return loaded.get(lookId);
}

function clipKey(action, variant, phase) {
  return `${action}/${variant}/${phase}`;
}

export function findExactClip(view, action, variant, phase, requirements = {}) {
  if (!view) return null;
  const index = clipIndices.get(view);
  let clip;
  if (index) clip = index.get(clipKey(action, variant, phase));
  else {
    // Test descriptions and tools may query a candidate prior to loading its manifest.
    const matches = view.clips.filter((entry) => entry.action === action && entry.variant === variant && entry.phase === phase);
    if (matches.length === 1) clip = matches[0];
  }
  if (!clip || (requirements.from !== undefined && clip.from !== requirements.from)
      || (requirements.to !== undefined && clip.to !== requirements.to)
      || (requirements.direction !== undefined && clip.direction !== requirements.direction)) return null;
  return clip;
}

export function selectClip(view, action, phase, variant) {
  if (variant !== undefined) return findExactClip(view, action, variant, phase);
  return view?.clips.find((clip) => clip.action === action && clip.phase === phase) ?? null;
}

export function neutralLook(view, direction) {
  const clip = findExactClip(view, "look", direction, "once", { from: "neutral", to: "neutral" });
  if (!clip) return null;
  // Several v1 authors use front for a vertical glance because the body still faces forward.
  const frontFacing = clip.direction === "front" && (direction === "up" || direction === "down");
  return clip.direction === undefined || clip.direction === direction || frontFacing ? clip : null;
}

export function motionSeries(view, action, variant, requirements = {}) {
  const rest = requirements.from ?? "neutral";
  const enter = findExactClip(view, action, variant, "in", { ...requirements, from: rest });
  if (!enter || enter.to === rest) return null;
  const hold = findExactClip(view, action, variant, "hold", { from: enter.to, to: enter.to, direction: requirements.direction });
  const out = findExactClip(view, action, variant, "out", { from: enter.to, to: rest, direction: requirements.direction });
  return hold && out ? { variant, in: enter, hold, out } : null;
}

export function completeSeries(view, action, preferredVariant) {
  const entries = view?.clips.filter((clip) => clip.action === action && clip.phase === "in"
    && clip.from === "neutral" && (preferredVariant === undefined || clip.variant === preferredVariant)) ?? [];
  for (const enter of entries) {
    const matching = (phase) => {
      const clip = findExactClip(view, action, enter.variant, phase);
      return clip?.from === enter.to ? clip : null;
    };
    const hold = matching("hold"), ready = matching("ready"), out = matching("out");
    if (hold && out?.to === "neutral" && (ready?.to === "neutral" || (ready && view.clips.some(
      (clip) => clip.phase === "out" && clip.from === ready.to && clip.to === "neutral")))) {
      return { variant: enter.variant, in: enter, hold, ready, out };
    }
  }
  return null;
}

export function clipDuration(clip) {
  return duration(clip.source);
}

function clockAt(clip, elapsedMs) {
  const length = clipDuration(clip);
  const age = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  return clip.phase === "hold" ? age % length : Math.min(age, length - 0.001);
}

function locateFrame(clip, elapsedMs) {
  const source = clip.source;
  let time = clockAt(clip, elapsedMs);
  let start = 0;
  for (const frame of source.frames) {
    const length = frame.at(-1);
    if (time < length) return { frame, start };
    time -= length;
    start += length;
  }
  throw new Error("Клип не содержит кадра.");
}

export function frameAt(clip, elapsedMs) {
  const source = clip.source;
  if (source.type === "webp") return { path: source.file };
  const { frame } = locateFrame(clip, elapsedMs);
  if (source.type === "frames") return { path: frame[0] };
  return { path: source.file, rect: frame.slice(0, 4), offset: frame.slice(4, 6) };
}

export function poseTime(clip, elapsedMs) {
  return clip.motionSampling === "frame" ? locateFrame(clip, elapsedMs).start : elapsedMs;
}

export function geometryAt(view, clip, elapsedMs) {
  let anchors = view.anchors;
  let zones = view.zones;
  if (clip?.geometry?.length) {
    const at = clockAt(clip, elapsedMs);
    for (const key of clip.geometry) {
      if (key.atMs > at) break;
      anchors = key.anchors ? { ...view.anchors, ...key.anchors } : view.anchors;
      zones = key.zones ?? view.zones;
    }
  }
  return { anchors, zones };
}

export function zoneAt(zones, x, y) {
  for (const { id, polygon } of zones) {
    let contained = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const [a, b] = polygon[i], [c, d] = polygon[j];
      if ((b > y) !== (d > y) && x < (c - a) * (y - b) / (d - b) + a) contained = !contained;
    }
    if (contained) return id;
  }
  return null;
}
