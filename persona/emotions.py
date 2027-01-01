"""Companion Lab 0.3.3. Однопоточный эталон правил, без диска, модели и сети.

События, темы, связанные ID и часы поставляет доверенный сервер. Экземпляр
обслуживает одну героиню. Последовательность, проверка источника и транзакция
SQLite в релизном приложении остаются ответственностью интеграционного слоя.
"""
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from time import monotonic
from uuid import UUID
import json

from .affinity import Appraisal
from .appraisal import potential_behavior
from .arc import CharacterArc
from .persona_core import R, policy, _text

TOPICS = {
    "compare": ("precision", "Сравнение в равных условиях"),
    "try": ("courage", "Проба новой сборки"),
    "rescue": ("care", "Помощь напарнику"),
    "choose": ("independence", "Самостоятельный выбор"),
    "improvise": ("creativity", "Необычное решение"),
    "joke": ("banter", "Добрая шутка")
}
STYLES = {
    "steady": ("Спокойствие", "Держись обычной манеры."),
    "joy": ("Воодушевление", "Говори живо. Если уместно, предложи один новый ход."),
    "warm": ("Тепло", "Заметь конкретную удачную деталь без дежурной похвалы."),
    "focus": ("Собранность", "Без поддразниваний. Предложи один точный следующий шаг."),
    "low": ("Огорчение", "Ответь мягко и коротко, без шуток, упрёков и непрошеного разбора.")
}
FEELING = {
    "relief": "Тогда это помогло снять напряжение. Начни с одного посильного шага.",
    "joy": "Тогда это порадовало. Можно тепло отметить общий интерес.",
    "interest": "Тебе было интересно. Если уместно, предложи сравнить ещё одну идею.",
    "respect": "Ты оценила самостоятельный вклад. Оставь место для его решения."
}
PREFS = json.loads(Path(__file__).with_name("dispositions.json").read_text(encoding="utf-8"))
TTL = timedelta(days=30)
PULSE_TTL_SECONDS = 120 * 60


def validated(d):
    if not isinstance(d, dict) or set(d) != {"likes", "avoid", "half_life", "win", "loss", "taste"}:
        raise ValueError("Неверная схема предпочтений")
    likes = d["likes"]
    if (type(likes) is not list or len(likes) > 2
            or any(type(x) is not str or x not in TOPICS for x in likes)
            or len(set(likes)) != len(likes)
            or type(d["avoid"]) is not str or d["avoid"] not in ("", *TOPICS) or d["avoid"] in likes):
        raise ValueError("Проверь интересы")
    if type(d["half_life"]) is not int or not 10 <= d["half_life"] <= 45:
        raise ValueError("Неверный период")
    for key in ("win", "loss"):
        vector = d[key]
        if (type(vector) is not list or len(vector) != 2 or
                any(type(n) not in (int, float) or not -1 <= n <= 1 for n in vector)):
            raise ValueError("Неверная реакция")
    return dict(d, likes=list(likes), taste=_text(d["taste"], 240, True), win=list(d["win"]), loss=list(d["loss"]))


@dataclass(frozen=True)
class Episode:
    answer: UUID
    task: UUID
    at: datetime
    topic: str
    tag: str
    feeling: str
    favorite: bool


@dataclass(frozen=True)
class Pulse:
    source: UUID
    at: float
    v: float
    e: float


class Companion(CharacterArc):
    def __init__(self, persona, score=10, *, clock=None, pulse_clock=None, preferences=None, memory=False, **kwargs):
        super().__init__(persona, score, **kwargs)
        self.clock = clock or (lambda: datetime.now().astimezone())
        self.pulse_clock = pulse_clock if clock is not None else (pulse_clock or monotonic)
        self.horizon = None
        self._pulse_time = 0.0
        self._last_wall = None
        self._last_tick = None
        self.pref = validated(PREFS[self.p["id"]] if preferences is None else preferences)
        self.remember(memory)
        self._episodes = deque(maxlen=24)
        self._pulses = deque(maxlen=8)
        self._peers = ()
        self._scenes = set()
        self._reactions = set()
        self._current = None

    def event(self, kind, answer_id=None, **kw):
        kw.setdefault("day", self._now().date())
        return super().event(kind, answer_id, **kw)

    def _now(self):
        now = self.clock()
        if now.tzinfo is None or now.utcoffset() is None:
            raise ValueError("Нужны часы с часовым поясом")
        # Wall time covers suspended systems. Monotonic time keeps the live clock
        # moving when the wall clock is set back.
        tick = self.pulse_clock() if self.pulse_clock is not None else None
        if self._last_wall is not None:
            wall_elapsed = now.timestamp() - self._last_wall
            tick_elapsed = tick - self._last_tick if tick is not None else 0
            self._pulse_time += max(0, wall_elapsed, tick_elapsed)
        self._last_wall, self._last_tick = now.timestamp(), tick
        self.horizon = max(now, self.horizon or now)
        return self.horizon

    def _clean(self, now):
        while self._episodes and now - self._episodes[0].at >= TTL:
            self._episodes.popleft()
        while self._pulses and self._pulse_time - self._pulses[0].at >= PULSE_TTL_SECONDS:
            self._pulses.popleft()

    @property
    def episodes(self):
        self._clean(self._now())
        return tuple(self._episodes) if self.memory_on else ()

    def restore_episodes(self, episodes):
        """Load a trusted sparse snapshot without reacting to old episodes."""
        if not self.memory_on:
            return
        records = list(episodes)
        if any(
            not isinstance(episode, Episode)
            or not isinstance(episode.answer, UUID)
            or not isinstance(episode.task, UUID)
            or not isinstance(episode.at, datetime)
            or episode.at.utcoffset() is None
            or not isinstance(episode.topic, str)
            or episode.topic not in TOPICS
            or TOPICS[episode.topic][0] != episode.tag
            or not isinstance(episode.feeling, str)
            or episode.feeling not in FEELING
            or type(episode.favorite) is not bool
            for episode in records
        ):
            raise ValueError("Неверная запись памяти")
        now = self._now()
        usable = (episode for episode in records if timedelta(0) <= now - episode.at < TTL)
        self._episodes = deque(sorted(usable, key=lambda episode: episode.at), maxlen=24)
        self._clean(now)

    def remember(self, enabled):
        """Переключатель приостанавливает запись и чтение. Очистка выполняется отдельно."""
        if type(enabled) is not bool:
            raise ValueError("Нужен переключатель")
        self.memory_on = enabled

    def forget(self, answer=None):
        """Прекратить использование эпизода и его импульса, сохранив начисленные баллы."""
        remove = {e.answer for e in self._episodes if answer is None or e.answer == answer}
        if answer is not None:
            remove.add(answer)
        self._episodes = deque((e for e in self._episodes if e.answer not in remove), maxlen=24)
        self._pulses = deque((p for p in self._pulses if p.source not in remove), maxlen=8)
        self._peers = tuple(p for p in self._peers if p.source not in remove)
        self.clear_topic()

    def invalidate(self, answer_id):
        self.forget(answer_id)
        super().invalidate(answer_id)

    def reset(self, score=10):
        super().reset(score)
        self._episodes.clear()
        self._pulses.clear()
        self._peers = ()
        self._reactions.clear()
        self._scenes.clear()

    def change_preferences(self, settings):
        self.pref = validated(settings)
        self.clear_topic()
        self._pulses.clear()
        self._peers = ()

    def scene(self, source, kind):
        """Только подтверждённый новый исход матча, без любых изменений баллов."""
        if kind not in ("win", "loss") or not isinstance(source, UUID):
            raise ValueError("Неверное событие")
        if source in self._scenes:
            return False
        self._scenes.add(source)
        self.add_pulse(source, *self.pref[kind])
        return True

    def add_pulse(self, source, valence, energy):
        self._clean(self._now())
        self._pulses.append(Pulse(source, self._pulse_time, valence, energy))

    def local_pulses(self):
        self._clean(self._now())
        return [(str(p.source), self._pulse_time - p.at, p.v, p.e) for p in self._pulses]

    def share_pulses(self, records, revoked=()):
        self._now()
        pulses = []
        for record in records:
            try:
                source, age, v, e = record
                source = UUID(source)
                if source not in revoked and 0 <= age < PULSE_TTL_SECONDS and -1 <= v <= 1 and -1 <= e <= 1:
                    pulses.append(Pulse(source, self._pulse_time - age, v, e))
            except (TypeError, ValueError, AttributeError):
                continue
        self._peers = tuple(pulses)

    def mood(self):
        now = self._now()
        self._clean(now)
        valence = energy = 0.0
        unique = {p.source: p for p in (*self._peers, *self._pulses)
                  if self._pulse_time - p.at < PULSE_TTL_SECONDS}
        for p in sorted(unique.values(), key=lambda pulse: pulse.at)[-8:]:
            factor = 2 ** (-(self._pulse_time - p.at) / (60 * self.pref["half_life"]))
            valence += p.v * factor
            energy += p.e * factor
        valence, energy = (min(1.0, max(-1.0, value)) for value in (valence, energy))
        if valence <= -.22:
            name = "focus" if energy >= .22 else "low"
        elif valence >= .22:
            name = "joy" if energy >= .32 else "warm"
        else:
            name = "steady"
        return name, valence, energy

    def _history(self, topic, thread, now):
        self._clean(now)
        if self.memory_on:
            return next((episode for episode in reversed(self._episodes)
                         if episode.topic == topic and episode.task != thread and episode.at.date() < now.date()), None)

    def _weights(self, event, appraisal, confirmed):
        weights, _ = super()._weights(event, appraisal, confirmed)
        topic, thread, now = self._current
        if not isinstance(appraisal, Appraisal) or topic not in TOPICS:
            return weights, None
        tag = TOPICS[topic][0]
        if (tag != appraisal.tag or self.p["values"][tag] != 1 or weights[tag] != 0
                or topic not in self.pref["likes"]):
            return weights, None
        prev = self._history(topic, thread, now)
        if prev and prev.favorite and prev.tag == tag:
            weights[tag] = 1
            return weights, prev.answer
        return weights, None

    def finish(self, event, *, thread, appraisal=None, reply_focus="", related_answer_id=None,
               topic=None, mode="chat", fictional=False):
        if mode not in R["modes"] or (topic is not None and topic not in TOPICS):
            raise ValueError("Проверь тему или режим")
        now = self._now()
        fresh = self.state.can_apply(event)
        negative_game_action = (mode in ("game", "rpg", "defeat") and isinstance(appraisal, Appraisal)
                                and appraisal.tag in ("contempt", "recklessness"))
        if fictional or not potential_behavior(event.text) or negative_game_action:
            appraisal = None
        if fresh and event.day != now.date():
            raise ValueError("Дата завершения должна быть локальной датой сервера")
        self._current = topic, thread, now
        try:
            score = super().finish(event, thread=thread, appraisal=appraisal, reply_focus=reply_focus,
                                   related_answer_id=related_answer_id)
        finally:
            self._current = None
        accepted = self.state.accepted if fresh else None
        if accepted and accepted.applied < 0:
            self._clean(now)
            self._pulses.append(Pulse(event.answer_id, self._pulse_time, -.35, -.28))
        if accepted is None or self.p["values"][accepted.tag] <= 0 or topic not in TOPICS:
            return score
        if TOPICS[topic][0] != accepted.tag or (event.day, accepted.tag) in self._reactions:
            return score
        self._reactions.add((event.day, accepted.tag))
        liked = topic in self.pref["likes"]
        mood = self.mood()[0]
        emotion = ("relief" if mood in ("focus", "low") else "joy" if mood == "joy" else
                   "interest" if liked else "respect")
        self._clean(now)
        self._pulses.append(Pulse(event.answer_id, self._pulse_time, .45 if liked else .24, .24 if liked else .07))
        if self.memory_on:
            self._episodes.append(Episode(event.answer_id, thread, now, topic, accepted.tag, emotion, liked))
        return score

    def view(self, thread, *, topic=None, mode="chat", profile=None, quiet=False, reduced=False,
             initiative_enabled=False, touch_enabled=False, short=False, style_feedback=None):
        """Снимок для реального следующего ответа. Для предпросмотра возьми копию объекта."""
        if topic is not None and topic not in TOPICS:
            raise ValueError("Неизвестная тема")
        mood, v, energy = self.mood()
        old = self._history(topic,thread,self._now())
        limited = bool(quiet or self.state.cooler_left or (profile or {}).get("tone") == "calm"
                       or mode == "defeat" or short)
        sober = limited or mood in ("focus", "low")
        u = dict(profile or {})
        if sober:
            u.update(tone="calm", romance=False)
        if short or (mood == "low" and u.get("detail") != "long"):
            u["detail"] = "short"
        system = self.next_prompt(thread, mode, u, style_feedback=style_feedback)
        policy_out = policy(self.p, initiative_enabled=initiative_enabled and not sober,
                            touch_enabled=touch_enabled, quiet=quiet, reduced=reduced,
                            cooler_left=self.state.cooler_left)
        if sober:
            if policy_out["touch"] != "off":
                policy_out["touch"] = "reserved"
            if policy_out["waiting"] != "still":
                policy_out["waiting"] = "calm"
        extra = []
        if not limited:
            extra.append(STYLES[mood][1])
            if not sober:
                extra.append("Твой вкус " + json.dumps(self.pref["taste"], ensure_ascii=False) +
                             " Применяй только при равных условиях. Уважай выбор собеседника.")
                if topic == self.pref["avoid"]:
                    extra.append("Не предлагай эту тему первой. По запросу помогай в полном объёме.")
                if old:
                    extra.append("В похожей задаче собеседник уже проявил качество «" +
                                 R["signals"][old.tag].lower() + "». " +
                                 FEELING[old.feeling] + " " +
                                 "Учти это в подаче. Не пересказывай прошлое и не добавляй деталей.")
        if topic and topic == self.pref["avoid"]:
            policy_out["initiative"] = "off"
        if extra:
            system += "\n" + "\n".join(extra)
        return {"mood": mood, "valence": v, "energy": energy, "policy": policy_out,
                "reference": bool(old and not sober), "system": system}
