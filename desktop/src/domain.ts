import type {
  AvatarSettings, CharacterId, ChatMode, CompanionMoodName, CurrentMatch, EpisodeEmotion, MatchOutcome, Message, Profile, Scenario,
} from './types.ts';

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
  state: 'thinking' | 'talking' | 'complete' | 'local' | 'cancelled' | 'error';
  canReplyToAdvice?: boolean;
  liked?: boolean;
  feedbackClosed?: boolean;
  timing?: string;
}

export interface Conversation {
  id: string;
  mode: ChatMode;
  exchanges: Exchange[];
  draft: string;
  attachments: Attachment[];
  notice: string;
  scenario?: Scenario;
  match?: CurrentMatch;
  matchOperation?: { id: string; outcome: MatchOutcome };
  nextMatchOperation?: string;
  relatedAnswerId?: string;
  discussChoice?: boolean;
  missingAdvice?: boolean;
  compareDraft?: string;
  bypass?: boolean;
  coolerSource?: string;
}

export function newId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function newConversation(mode: ChatMode = 'chat', scenario?: Scenario): Conversation {
  const conversation: Conversation = { id: newId(), mode, exchanges: [], draft: '', attachments: [], notice: '' };
  if (scenario) conversation.scenario = scenario;
  return conversation;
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

export const chatModes: Record<ChatMode, string> = {
  chat: 'Разговор', work: 'Работа', game: 'Игра', rpg: 'Ролевая игра', defeat: 'После поражения',
};
export const scenarioLabels: Record<Scenario, string> = {
  compare: 'Сравнение в равных условиях', try: 'Проба новой сборки', rescue: 'Помощь напарнику',
  choose: 'Самостоятельный выбор', improvise: 'Необычное решение', joke: 'Добрая шутка',
};
export const moodLabels: Record<CompanionMoodName, string> = {
  steady: 'Спокойствие', joy: 'Воодушевление', warm: 'Тепло', focus: 'Собранность', low: 'Огорчение',
};
export const emotionLabels: Record<EpisodeEmotion, string> = {
  relief: 'Облегчение', joy: 'Радость', interest: 'Интерес', respect: 'Уважение',
};
export const compareExample = 'Сравни две карточки. Что изменилось в цифрах и насколько это важно?';

export function avatarSettings(profile: Profile): AvatarSettings {
  const { id, look, framing, hair, eyes, outfit, style, accessory, motion, level } = profile;
  return { id, look: look || id, framing, hair, eyes, outfit, style, accessory, motion, level };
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

export function greeting(profile: Profile, mode: ChatMode, cooler: boolean): string {
  if (profile.romance && profile.level >= 4 && mode === 'chat' && profile.tone !== 'calm' && !cooler) {
    return affection[profile.id][profile.level - 4];
  }
  if (mode === 'defeat' || cooler || profile.tone === 'calm') return 'Привет. Чем помочь?';
  return greetings[profile.id][profile.level - 1];
}
