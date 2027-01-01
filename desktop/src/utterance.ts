export type MatchResult = 'win' | 'loss';
type MatchLine = { id: string; receivedAt: number; outcome: MatchResult };
type MatchPolicy = {
  initiative: 'off' | 'rare' | 'event'; speech: boolean; game: boolean; allowGame: boolean;
  quiet: boolean; restrained: boolean; busy: boolean;
};

const sentences = new Intl.Segmenter('ru', { granularity: 'sentence' });
const characters = new Intl.Segmenter('ru', { granularity: 'grapheme' });

// Select from the completed answer without inventing a summary or sending another request.
export function replyCaption(answer: string): string | null {
  const text = answer.trim().replace(/\*\*([^*\r\n]+)\*\*/gu, '$1');
  if (!text || /^(?:[-*#>`]|\d+[.)]\s)/u.test(text)) return null;
  const normalized = text.replace(/\s+/gu, ' ');
  const first = sentences.segment(normalized)[Symbol.iterator]().next().value?.segment.trim();
  if (!first || !/[.!?…][»”"')]*$/u.test(first) || /[\[\]`#]/u.test(first)
      || /^(?:да|нет|не знаю|возможно|итак)[.!?…]$/iu.test(first)
      || [...characters.segment(first)].length > 80) return null;
  return first;
}

const lines = {
  win: ['Какой ход ты бы повторил?', 'Какой выбор тебе помог?', 'Какой момент сработал лучше всего?'],
  loss: ['Хочешь, разберём один момент?', 'К какому моменту стоит вернуться?', 'Что ты хотел бы попробовать иначе?'],
};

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
    const options = lines[event.outcome].filter((line) => line !== previous);
    const caption = options[Math.min(options.length - 1, Math.floor(random() * options.length))];
    lastAt = now;
    previous = caption;
    return { caption, gesture } as const;
  }

  return { match };
}
