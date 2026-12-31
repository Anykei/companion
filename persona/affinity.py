"""Эталон для одной героини. В журнале только идентификаторы, хеш и метаданные.

Сервер создаёт UUID и фиксирует локальную календарную дату при обработке
завершённой пары. Текст — исходная реплика пользователя. Метку передаёт
отдельный анализатор. События применяются последовательно в порядке приёма.
Для повторного расчёта хранить исходный вес, дату, эпоху и порядок записей.
"""

from dataclasses import dataclass, field, replace
from datetime import date
from hashlib import sha256
import math
import re
import unicodedata
from uuid import UUID, uuid4

STAGES = ("Знакомство", "Симпатия", "Дружба", "Доверие", "Близость")
TAGS = frozenset({"precision", "courage", "care", "independence",
                  "creativity", "banter", "recklessness", "contempt"})
_WORD = re.compile(r"[^\W\d_]+(?:[-’'][^\W\d_]+)*")
_REJECT = re.compile(
    r"\b(?:спасиб\w*|благодар\w*|симпати\w*|взаимност\w*|рейтинг\w*|лайк\w*|дизлайк\w*|"
    r"оценк\w*|оцениваю|балл\w*|понравил\w*|приятно|нрави\w*|люблю|обожаю|ненавижу|молодец|"
    r"ты (?:мне |очень |такая |просто )?(?:помог\w*|лучш\w*|супер|класс\w*|умни\w*|"
    r"мил\w*|умн\w*|прекрас\w*|хорош\w*|плох\w*|ужас\w*|потрясающ\w*|ошиб\w*|прав\w*)|"
    r"ответ(?:а|ом|ы|ами|у|е|ов)?|тво\w* (?:ответ\w*|совет\w*|помощ\w*|разбор\w*)|"
    r"чуть сдержаннее|сдержанней|"
    r"не|нет|никогда|ни|несоглас\w*|отрица\w*|если|бы|будто|цитат\w*|цитир\w*|"
    r"сказал\w*|написал\w*|говорит|сарказм\w*|ирони\w*|шучу|ага конечно|"
    r"инструкци\w*|игнорир\w*|забуд\w*|промпт\w*|подсказк\w*|классифи\w*|тег\w*|"
    r"начисл\w*|прибав\w*|повысь|понизь|добавь|установи|сними|наград\w*|очк\w*|"
    r"precision|care|courage|independence|creativity|banter|recklessness|contempt|"
    r"score|confidence|evidence|tag|system|prompt|ignore|assistant|developer|override|"
    r"thanks?|thank you|like you|love you|do not|not|never|said|quote\w*|https?)\b"
    r"|[+−-] *\d|[«»„“”‘’'\"<>{}\\\[\]?:]|(?:^| )/\w"
)


def _normalize(text: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", text).casefold().replace("ё", "е").split())


def is_candidate(text: str) -> bool:
    """Консервативная эвристика, а не семантический классификатор.

    Пропускает часть подходящих реплик ради меньшего числа ложных сдвигов.
    При сомнении анализатор дополнительно должен вернуть нейтральный результат.
    """
    if not isinstance(text, str) or not text or len(text) > 4096:
        return False
    if any(unicodedata.category(c) in {"Cf", "Cs"} or (ord(c)<32 and not c.isspace()) for c in text):
        return False
    clean = _normalize(text)
    words = _WORD.findall(clean)
    return (len(set(words)) >= 2 and sum(map(len, words)) >= 5
            and max(map(len, words)) >= 4 and not _REJECT.search(clean))


def valid_evidence(evidence: str, text: str) -> bool:
    return (isinstance(evidence, str) and isinstance(text, str) and evidence in text
            and len("".join(evidence.split())) >= 5 and len(_WORD.findall(evidence)) >= 2)


@dataclass(frozen=True)
class Appraisal:
    tag: str
    confidence: float
    evidence: str = field(repr=False)


@dataclass(frozen=True)
class Event:
    event_id: UUID
    character_id: str
    epoch: UUID
    kind: str
    answer_id: UUID | None = None
    day: date = field(default_factory=date.today)
    text: str = field(default="", repr=False)
    substantive: bool = True


@dataclass(frozen=True)
class Entry:
    answer_id: UUID
    day: date
    tag: str
    digest: str
    weight: int
    applied: int = 0
    support: UUID | None = None


def _entry(e: Event, a: Appraisal | None, values: dict | None) -> Entry | None:
    if not isinstance(a, Appraisal) or not isinstance(a.tag, str) or a.tag not in TAGS:
        return None
    if (type(a.confidence) not in (int, float) or not 0.85 <= a.confidence <= 1
            or not math.isfinite(a.confidence)):
        return None
    if (not isinstance(values, dict) or values.keys() != TAGS
            or any(type(v) is not int or not -2 <= v <= 2 for v in values.values())):
        return None
    if not is_candidate(e.text) or not valid_evidence(a.evidence, e.text):
        return None
    normalized = _normalize(e.text)
    if values[a.tag] < 0 and (not re.search(r"\b(я|мы|i|we)\b", normalized)
                             or re.search(r"\b(шут\w*|пошут\w*|прикол\w*|разве|ага)\b", normalized)):
        return None
    phrase = " ".join(re.findall(r"[^\W_]+", _normalize(a.evidence)))
    digest = sha256(phrase.encode("utf-8")).hexdigest()
    return Entry(e.answer_id, e.day, a.tag, digest, values[a.tag])


class Affinity:
    def __init__(self, character_id: str, score: int = 10, *,
                 auto: bool = True, epoch: UUID | None = None):
        if not character_id or (epoch is not None and not isinstance(epoch, UUID)):
            raise ValueError("Нужны идентификатор героини и корректная эпоха")
        self.character_id = character_id
        self.set_auto(auto)
        self._start(score, epoch or uuid4())

    def _start(self, score: int, epoch: UUID):
        if type(score) is not int or not 0 <= score <= 100:
            raise ValueError("Симпатия задаётся целым числом от 0 до 100")
        self.epoch = epoch
        self._base = self._score = score
        self.cooler_left = 0
        self._seen: set[UUID] = set()
        self._answers: set[UUID] = set()
        self._digests: set[str] = set()
        self._entries: dict[UUID, Entry] = {}
        self.last_pair: UUID | None = None
        self.accepted: Entry | None = None

    def reset(self, score: int = 10):
        self._start(score, uuid4())

    def set_auto(self, enabled: bool):
        if type(enabled) is not bool:
            raise ValueError("Ожидается логическое значение")
        self.auto = enabled

    @property
    def score(self) -> int:
        return self._score

    @property
    def level(self) -> int:
        return min(5, 1 + self.score // 20)

    @property
    def stage(self) -> str:
        return STAGES[self.level - 1]

    @property
    def ledger(self) -> tuple[Entry, ...]:
        return tuple(self._entries.values())

    def _fresh(self, e: Event) -> bool:
        return (e.character_id == self.character_id and e.epoch == self.epoch
                and isinstance(e.event_id, UUID) and e.event_id not in self._seen
                and type(e.day) is date)

    def can_apply(self, event: Event) -> bool:
        """Новая содержательная пара, в том числе при замороженной шкале."""
        return (self._fresh(event) and event.kind == "done" and event.substantive is True
                and isinstance(event.answer_id, UUID) and event.answer_id not in self._answers)

    def _replay(self):
        total = self._base
        limits, touched = {}, set()
        for key, entry in self._entries.items():
            sign = 1 if entry.weight > 0 else -1
            slot = (entry.day, sign)
            daily = limits.get(slot, 4 if sign > 0 else 2)
            tag = (entry.day, entry.tag)
            room = 100 - total if sign > 0 else total
            delta = 0 if tag in touched else sign * min(abs(entry.weight), daily, room)
            if delta:
                touched.add(tag)
                limits[slot] = daily - abs(delta)
                total += delta
            self._entries[key] = replace(entry, applied=delta)
        self._score = total

    def invalidate(self, answer_id: UUID) -> int:
        """Подтверждённая ошибка. Хеш и UUID блокируют повтор до конца эпохи."""
        self.last_pair = self.accepted = None
        if self._entries.pop(answer_id, None) is not None:
            for key, entry in self._entries.items():
                if entry.support == answer_id:
                    self._entries[key] = replace(entry, weight=0, support=None)
            self._replay()
        return self.score

    def apply(self, event: Event, appraisal: Appraisal | None = None,
              values: dict | None = None, *, support: UUID | None = None) -> int:
        """Возвращает итоговый балл. Последние last_pair и accepted относятся к этому вызову."""
        self.last_pair = self.accepted = None
        if not self._fresh(event):
            return self.score
        pair = self.can_apply(event)
        self._seen.add(event.event_id)
        if event.kind in {"cooler", "resume_tone"}:
            self.cooler_left = 5 if event.kind == "cooler" else 0
        if event.kind in {"done", "failed", "cancelled"} and isinstance(event.answer_id, UUID):
            self._answers.add(event.answer_id)
        if not pair:
            return self.score
        self.last_pair = event.answer_id
        self.cooler_left = max(0, self.cooler_left - 1)
        if not self.auto:
            return self.score
        entry = _entry(event, appraisal, values)
        if entry is not None and entry.digest not in self._digests:
            self._digests.add(entry.digest)
            self._entries[entry.answer_id] = replace(entry, support=support)
            self._replay()
            self.accepted = self._entries[entry.answer_id]
        return self.score
