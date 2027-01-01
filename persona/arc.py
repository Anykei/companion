"""Прикладной слой. Клиент передаёт оценку по ID, никогда не передаёт вес.

reply_focus — семантика предыдущего совета, которую назначил сервер.
thread — непрозрачный ключ общей задачи, не ID всей переписки.
related_answer_id — проверенная сервером связь с конкретным советом.
Если определить связь нельзя, оставь None. Не извлекай её из текста модели.
Новая тема, редакция личности, перезапуск или очистка снимают ожидание.
"""
from dataclasses import dataclass
from uuid import UUID, uuid4

from .affinity import Affinity, Appraisal, Event
from .persona_core import phase_index, validate, render


@dataclass(frozen=True)
class Moment:
    answer: UUID
    thread: UUID
    focus: str
    phase: int
    expires: int


def action_weights(p, score, confirmed=None):
    """Расчёт кандидата. Ограничения дня и защита от дублей применяются позже."""
    focus = p["arc"][phase_index(score)]["keys"]
    result = {}
    for tag, value in p["values"].items():
        if value <= 0:
            result[tag] = value
        else:
            base = int(value == 2 or tag in focus)
            result[tag] = base + int(tag == confirmed and tag in focus)
    return result


class CharacterArc:
    def __init__(self, persona, score=10, *, auto=True, epoch=None):
        self.p = validate(persona)
        self.state = Affinity(self.p["id"], score, auto=auto, epoch=epoch)
        self.clear_topic()
        self._feedback_ids = set()
        self._touched = set()

    def clear_topic(self):
        self.pending = self.previous = self.tone_hint = None
        self.turn = 0

    def reset(self, score=10):
        self.state.reset(score)
        self.clear_topic()
        self._feedback_ids.clear()
        self._touched.clear()

    def next_prompt(self, thread: UUID, mode="chat", profile=None, *, style_feedback=None):
        """Краткий отклик применим к одному ходу той же темы. Новая тема закрывает старую."""
        if not isinstance(thread, UUID):
            raise ValueError("Требуется ключ задачи")
        if self.previous and self.previous.thread != thread:
            self.clear_topic()
        u = dict(profile or {}, score=self.state.score, cooler_left=self.state.cooler_left)
        return render(self.p, mode, u, feedback=style_feedback or self.tone_hint)

    def change_persona(self, persona):
        new = validate(persona)
        if new["id"] != self.p["id"]:
            raise ValueError("Для другой героини нужен независимый журнал")
        self.p = new
        self.clear_topic()

    def set_auto(self, enabled):
        self.state.set_auto(enabled)
        self.clear_topic()

    def feedback(self, event: Event) -> str:
        """like, cooler, undo или resume_tone. Изменение симпатии здесь невозможно."""
        a = self.state
        if (event.character_id != a.character_id or event.epoch != a.epoch
                or not isinstance(event.event_id, UUID) or event.event_id in self._feedback_ids):
            return "ignored"
        self._feedback_ids.add(event.event_id)
        if event.kind in ("cooler", "resume_tone"):
            if event.kind == "cooler":
                self.pending = self.previous = self.tone_hint = None
            a.apply(event)
            return "calm" if event.kind == "cooler" else "resume"
        if event.kind == "undo":
            if self.previous and event.answer_id == self.previous.answer:
                self.tone_hint = None
            if self.pending and self.pending.answer == event.answer_id:
                self.pending = None
                return "withdrawn"
            return "style_only"
        m = self.previous
        if (event.kind != "like" or not m or event.answer_id != m.answer
                or m.answer in self._touched or a.cooler_left):
            return "style_only"
        self._touched.add(m.answer)
        self.tone_hint = "style_only"
        self.pending = None
        if not a.auto or m.phase != phase_index(a.score) or m.focus not in self.p["arc"][m.phase]["keys"]:
            return "style_only"
        self.pending = m
        self.tone_hint = "noticed"
        return "noticed"

    def _weights(self, event, appraisal, confirmed):
        return action_weights(self.p, self.state.score, confirmed), None

    def finish(self, event: Event, *, thread: UUID,
               appraisal: Appraisal | None = None, reply_focus: str = "",
               related_answer_id: UUID | None = None) -> int:
        """Единственный путь изменения балла — завершённая содержательная пара."""
        a = self.state
        if not isinstance(thread, UUID):
            raise ValueError("Требуется ключ задачи")
        if event.kind not in {"done", "failed", "cancelled"}:
            raise ValueError("Неверное событие завершения")
        if not a.can_apply(event):
            if event.kind in {"failed","cancelled"} or not event.substantive:
                a.apply(event)
            return a.score
        if self.previous and self.previous.thread != thread:
            self.clear_topic()
        self.tone_hint = None
        self.turn += 1
        phase = phase_index(a.score)
        m = self.pending
        if m and (m.thread != thread or self.turn > m.expires or m.phase != phase or a.cooler_left):
            self.pending = m = None
        confirmed = m.focus if m and related_answer_id == m.answer and m.answer != event.answer_id else None
        weights, support = self._weights(event, appraisal, confirmed)
        a.apply(event, appraisal, weights, support=support)
        if a.accepted and (a.accepted.tag == confirmed or a.accepted.weight < 0):
            self.pending = None
        self.previous = Moment(event.answer_id, thread, reply_focus, phase, self.turn + 3)
        if self.pending and (self.pending.phase != phase_index(a.score) or self.turn >= self.pending.expires):
            self.pending = None
        return a.score

    def invalidate(self, answer_id):
        """Отзыв ошибочного анализа. Не путать с отзывом оценки тона."""
        self.state.invalidate(answer_id)
        self.clear_topic()

    def event(self, kind, answer_id=None, **kw):
        """Только для новой операции. При повторах используй тот же Event."""
        a = self.state
        return Event(uuid4(), a.character_id, a.epoch, kind, answer_id, **kw)
