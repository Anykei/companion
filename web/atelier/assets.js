const animatedLooks = new Set(["nika", "rin", "mira", "yoruichi", "storm"]);
const portraits = new Map([
  ["nika", "nika_human"],
  ["rin", "rin_human"],
  ["mira", "mira_human"],
  ["yoruichi", "yoruichi_human"],
  ["storm", "storm_human"],
  ["yoruichi_cat", "yoruichi_cat"],
  ["blair", "blair_human"],
  ["blair_cat", "blair_cat"],
]);
const actions = new Map([
  ["idle", "idle"],
  ["thinking", "think"],
  ["talking", "talk"],
  ["happy", "joy"],
  ["warm", "shy"],
  ["wave", "wave"],
  ["point", "point"],
]);
const durations = {
  idle: 10958,
  wave: 1655,
  think: 2510,
  talk: 2115,
  point: 2120,
  joy: 1820,
  shy: 2430,
};

function characterId(id) {
  return portraits.has(id) ? id : "nika";
}

export function isAnimatedLook(id) {
  return animatedLooks.has(id);
}

export function portraitUrl(id) {
  const portrait = portraits.get(characterId(id));
  return new URL(`./art/${portrait}.png`, import.meta.url).href;
}

export function stillUrl(id) {
  const character = characterId(id);
  if (!isAnimatedLook(character)) return portraitUrl(character);
  return new URL(`./stills/${character}.png`, import.meta.url).href;
}

export function actionForMood(mood) {
  return actions.get(mood) ?? "idle";
}

export function actionDuration(mood) {
  return durations[actionForMood(mood)];
}

export function actionUrl(id, mood) {
  const character = characterId(id);
  if (!isAnimatedLook(character)) return portraitUrl(character);
  const action = actionForMood(mood);
  return new URL(`./actions/${character}/${action}.webp`, import.meta.url).href;
}
