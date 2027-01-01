import lines from '../../web/atelier/presets/yoruichi.replies.json' with { type: 'json' };

export type MatchResult = 'win' | 'loss';
type MatchLine = { id: string; receivedAt: number; outcome: MatchResult };
type MatchPolicy = {
  initiative: 'off' | 'rare' | 'event'; speech: boolean; game: boolean; allowGame: boolean;
  quiet: boolean; restrained: boolean; busy: boolean; bright?: boolean;
};

const sentences = new Intl.Segmenter('ru', { granularity: 'sentence' });
const characters = new Intl.Segmenter('ru', { granularity: 'grapheme' });
const emptyOpening = /^(?:да|нет|не знаю|возможно|итак|конечно|разумеется|безусловно|хорошо|ладно|вот (?:ответ|расшифровка|разбор|вывод)|кратко|коротко)(?:[.!?]+|[,:—])/iu;
const laterQualification = /(?:^|[.!?…;\n]\s*)(?:[-–—]\s*)?(?:но|однако|хотя|зато|впрочем|если|только если|при условии|кроме случая|за исключением|поправка|уточнение|на самом деле|вернее|точнее|точнее говоря)(?!\p{L})/iu;
const detachedCost = /^(?:вес|скорость|время|расход|цена|стоимость|мобильность)\s+(?:[+−-]\s*\d|увелич|уменьш|выше|ниже|больше|меньше|дороже|дешевле|хуже|лучше)/iu;

// Select from the completed answer without inventing a summary or sending another request.
export function replyCaption(answer: string): string | null {
  const text = answer.trim();
  const emphasis = /^\*\*([^*\r\n]+)\*\*(?=\s|$)/u.exec(text);
  const source = emphasis?.[1] ?? text;
  if (!source || /^(?:[-*#>`]|\d+[.)]\s)/u.test(source)) return null;
  const segment = sentences.segment(source)[Symbol.iterator]().next().value?.segment;
  const first = segment?.trim();
  if (!segment || !first || !/[.!?][»”"')]*$/u.test(first) || /[\[\]`#*\p{Cc}…]|\.\.\./u.test(first)
      || (emphasis && first !== source.trim()) || emptyOpening.test(first)
      || [...characters.segment(first)].length > 80) return null;
  const rest = text.slice(emphasis ? emphasis[0].length : segment.length).trim();
  if (laterQualification.test(rest) || detachedCost.test(rest)) return null;
  return first;
}

export function createUtterancePolicy(random = Math.random) {
  let lastAt = -Infinity;
  let previous: string | undefined;
  const delivered = new Set<string>();

  function match(event: MatchLine, now: number, policy: MatchPolicy) {
    if (delivered.has(event.id)) return null;
    delivered.add(event.id);
    // The service deduplicates durably. Limit the renderer's short-lived replay cache.
    if (delivered.size > 128) delivered.delete(delivered.values().next().value!);
    if (now - event.receivedAt > 5000 || now < event.receivedAt || policy.busy || policy.quiet
        || policy.initiative === 'off' || policy.game && !policy.allowGame
        || now - lastAt < (policy.initiative === 'rare' ? 180_000 : 45_000)) return null;
    const gesture = event.outcome === 'win' && !policy.restrained ? 'wave' : 'think';
    if (!policy.speech) return { gesture } as const;
    const tone = policy.restrained ? 'restrained' : policy.bright ? 'bright' : 'steady';
    const options = lines[event.outcome][tone].filter((line) => line !== previous);
    const caption = options[Math.min(options.length - 1, Math.floor(random() * options.length))];
    lastAt = now;
    previous = caption;
    return { caption, gesture } as const;
  }

  return { match };
}
