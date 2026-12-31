import type { AvatarSettings, CharacterId, Message, Profile, Vote } from './types.ts';

export interface Attachment {
  url: string;
  width: number;
  height: number;
  bytes: number;
  label: string;
}

export interface Exchange {
  id: string;
  question: string;
  answer: string;
  attachmentCount: number;
  state: 'thinking' | 'talking' | 'complete' | 'cancelled' | 'error';
  feedback?: Vote;
  timing?: string;
}

export interface Conversation {
  exchanges: Exchange[];
  draft: string;
  attachments: Attachment[];
  notice: string;
}

export function newConversation(): Conversation {
  return { exchanges: [], draft: '', attachments: [], notice: '' };
}

export function buildMessages(exchanges: Exchange[], question: string): Message[] {
  const messages = exchanges.filter(({ state }) => state === 'complete').slice(-6).flatMap<Message>(
    ({ question: content, answer }) => [
      { role: 'user', content: content.slice(0, 32000) },
      { role: 'assistant', content: answer.slice(0, 32000) },
    ],
  );
  return [...messages, { role: 'user', content: question }];
}

export function phraseVote(text: string): Vote | undefined {
  const clean = text.toLowerCase().trim().replace(/[.!?…]+$/u, '').trim();
  if (clean === 'мне приятно') return 'warm';
  if (clean === 'чуть сдержаннее') return 'less';
}

export const levels = ['Знакомство', 'Симпатия', 'Дружба', 'Доверие', 'Близость'];
export const previewLevel = (score: number) => Math.min(levels.length, 1 + Math.floor(score / 20));

export function avatarSettings(profile: Profile): AvatarSettings {
  const { id, look, hair, eyes, outfit, style, accessory, motion, level, score } = profile;
  return { id, look: look || id, hair, eyes, outfit, style, accessory, motion, level, score };
}

const greetings: Record<CharacterId, readonly string[]> = {
  nika: ['Привет! Что будем проверять?', 'Рада тебя видеть. Есть новая задача?',
    'У меня есть гипотеза. Проверим вместе?', 'Можешь показать даже черновик. Разберёмся.',
    'Оставим расчёты на потом? Я за чай и разговор.'],
  rin: ['Привет! Во что сегодня играем?', 'Я уже выбрала героя. А ты?',
    'Ну что, сыграем ещё одну?', 'Прикрою тебя. Если хочешь, сделаем паузу.',
    'Даже в лобби с тобой уютно.'],
  mira: ['Приветствую. Куда держим путь?', 'Для тебя есть место в отряде.',
    'Карта у меня. Выбирай тропу!', 'Можешь вести отряд. Я доверяю тебе.',
    'Присядем у костра? Мне хорошо с тобой.'],
  yoruichi: ['Привет. Ну что, проверим твою реакцию?', 'Снова на связи? Покажи, что придумал.',
    'Сегодня выбирай маршрут сам. Я пойду рядом.', 'Можешь говорить прямо. Я тебя выслушаю.',
    'С тобой даже я готова немного сбавить шаг.'],
  blair: ['Привет! Что интересного ты принёс?', 'Рада тебя видеть. Снова затеял что-то любопытное?',
    'Располагайся. Я уже нашла самое уютное место.', 'Если хочешь, побуду рядом, пока ты отдыхаешь.',
    'Я оставила тебе место рядом со мной. Устраивайся.'],
};

const affection: Record<CharacterId, readonly string[]> = {
  nika: ['Ты меня немного смущаешь. И мне это нравится.', 'Отложим расчёты? Приглашаю тебя на свидание.'],
  rin: ['Вдвоём с тобой хочется задержаться в лобби.', 'Может, сегодня дуо и свидание в одном?'],
  mira: ['Прогуляемся под звёздами вдвоём?', 'Останешься со мной у костра? Я сберегла для нас весь вечер.'],
  yoruichi: ['Прогуляемся вдвоём? Обещаю никуда не спешить.', 'Я освободила вечер для нас. Куда пойдём?'],
  blair: ['Мне нравится, когда мы остаёмся вдвоём.', 'Проведём вечер вместе? Я хочу побыть с тобой.'],
};

export function greeting(profile: Profile): string {
  if (profile.romance && profile.level >= 4) return affection[profile.id][profile.level - 4];
  return greetings[profile.id][profile.level - 1];
}
