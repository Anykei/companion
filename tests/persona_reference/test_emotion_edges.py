"""Эпизоды в разные дни, границы общения и входные данные. Только локальные вызовы."""
from dataclasses import replace
from datetime import datetime, timedelta, timezone
import json
import unittest
from uuid import uuid4

from persona.affinity import Appraisal
from persona.appraisal import parse_assessment
from persona.emotions import Companion
from persona.persona_core import R, defaults


FIRST = "Я придумал, как собрать держатель из старого зажима."
SECOND = "Я придумал, как сделать фонарь из запасных деталей."
THIRD = "Я смастерил крепление из двух полосок картона."
PRECISION = "Я перепроверил итоговую массу на двух весах."


class EmotionEdgeTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2027, 1, 1, 23, 58, tzinfo=timezone(timedelta(hours=3)))
        self.people = defaults()
        self.c = self.new()
        self.t1, self.t2 = uuid4(), uuid4()

    def new(self, name="nika", score=20):
        return Companion(self.people[name], score, memory=True, clock=lambda: self.now)

    def send(self, text, thread, *, actor=None, topic="improvise", tag="creativity", **kw):
        actor = actor or self.c
        event = actor.event("done", uuid4(), text=text, day=self.now.date())
        raw = json.dumps(dict(tag=tag, confidence=.95, evidence=text))
        assessment = parse_assessment(raw, text)
        self.assertIsNotNone(assessment)
        actor.finish(event, thread=thread, appraisal=assessment, topic=topic, **kw)
        return event

    def snapshot(self):
        c = self.c
        return (c.state.score, c.state.ledger, c.mood(), c.episodes, c.turn, c.previous,
                c.pending, c.state.cooler_left)

    def test_bad_envelope_cannot_duplicate_recent_reaction(self):
        good = self.send(PRECISION, self.t1, topic="compare", tag="precision")
        self.assertEqual(self.c.state.score, 21)
        before = self.snapshot()
        event = self.c.event("done", uuid4(), text=FIRST, day=self.now.date())
        for wrong in (replace(event, character_id="rin"), replace(event, epoch=uuid4()),
                      replace(event, event_id=good.event_id), replace(event, answer_id=good.answer_id),
                      replace(event, answer_id=None), replace(event, kind="failed"),
                      replace(event, event_id=uuid4(), kind="cancelled"),
                      replace(event, event_id=uuid4(), substantive=False)):
            self.c.finish(wrong, thread=self.t2, topic="improvise", appraisal=Appraisal("creativity", 1, FIRST))
            self.assertEqual(self.snapshot(), before)
        foreign = replace(self.c.event("cooler", good.answer_id, day=self.now.date()), character_id="rin")
        self.assertEqual(self.c.feedback(foreign), "ignored")
        self.assertEqual(self.snapshot(), before)

    def test_invalid_date_does_not_consume_answer(self):
        event = self.c.event("done", uuid4(), text=FIRST, day=self.now.date())
        before = self.snapshot()
        with self.assertRaises(ValueError):
            self.c.finish(replace(event, day=event.day - timedelta(days=1)),
                          thread=self.t1, topic="improvise", appraisal=Appraisal("creativity", 1, FIRST))
        self.assertEqual(self.snapshot(), before)
        self.c.finish(event, thread=self.t1, topic="improvise", appraisal=Appraisal("creativity", 1, FIRST))
        self.assertEqual(self.c.episodes[0].answer, event.answer_id)

    def test_rejected_evidence_never_creates_episode(self):
        for assessed in (None, Appraisal("precision", .84, PRECISION),
                         Appraisal("precision", .99, "это придумала модель"),
                         Appraisal("other", 1, PRECISION)):
            event = self.c.event("done", uuid4(), text=PRECISION, day=self.now.date())
            self.c.finish(event, thread=self.t1, topic="compare", appraisal=assessed)
        self.assertEqual(self.c.state.score, 20)
        self.assertEqual(self.c.state.ledger, ())
        self.assertFalse(self.c.episodes)
        self.assertEqual(self.c.mood()[0], "steady")

    def test_use_only_own_action_and_skip_fiction(self):
        for text in ("Напарник перепроверил итоговую массу на двух весах.",
                     "«Я перепроверил итоговую массу на двух весах.»",
                     "Я планирую проверить итоговую массу на двух весах."):
            raw = json.dumps(dict(tag="precision", confidence=1, evidence=text))
            self.assertIsNone(parse_assessment(raw, text), text)
            event = self.c.event("done", uuid4(), day=self.now.date(), text=text)
            self.c.finish(event, thread=self.t1, topic="compare", appraisal=Appraisal("precision", 1, text))
        self.send(PRECISION, self.t1, topic="compare", tag="precision", mode="rpg", fictional=True)
        self.assertEqual(self.c.state.score, 20)
        self.assertEqual(self.c.state.ledger, ())
        self.assertFalse(self.c.episodes)
        self.send(PRECISION, self.t2, topic="compare", tag="precision")
        self.assertEqual(self.c.state.score, 21)

    def test_day_and_thread_both_required_for_memory(self):
        first = self.send(FIRST, self.t1)
        self.assertFalse(self.c.view(self.t2, topic="improvise")["reference"])
        self.assertEqual(self.c.state.score, 20)
        self.now += timedelta(minutes=3)
        self.assertFalse(self.c.view(self.t1, topic="improvise")["reference"])
        self.assertFalse(self.c.view(self.t2, topic="compare")["reference"])
        view = self.c.view(self.t2, topic="improvise")
        self.assertTrue(view["reference"])
        self.assertNotIn(FIRST, view["system"])
        self.assertEqual(self.c.state.score, 20)
        self.send(SECOND, self.t2)
        self.assertEqual(self.c.state.score, 21)
        self.assertEqual(self.c.state.ledger[-1].support, first.answer_id)
        self.send(THIRD, uuid4())
        self.assertEqual(self.c.state.score, 21)
        self.assertEqual(len(self.c.episodes), 2)

    def test_forget_before_next_day_removes_pulse_and_future_support(self):
        first = self.send(FIRST, self.t1)
        self.assertNotEqual(self.c.mood()[0], "steady")
        self.c.forget(first.answer_id)
        self.assertEqual(self.c.mood(), ("steady", 0., 0.))
        self.now += timedelta(days=1)
        self.send(SECOND, self.t2)
        self.assertEqual(self.c.state.score, 20)
        self.assertIsNone(self.c.state.ledger[-1].support)

    def test_forget_and_retract_have_different_effects(self):
        first = self.send(FIRST, self.t1)
        self.now += timedelta(days=1)
        second = self.send(SECOND, self.t2)
        self.c.forget(first.answer_id)
        self.assertEqual(self.c.state.score, 21)
        self.c.invalidate(first.answer_id)
        self.assertEqual(self.c.state.score, 20)
        self.assertEqual([x.answer for x in self.c.episodes], [second.answer_id])
        self.assertIsNone(self.c.state.ledger[-1].support)
        self.c.invalidate(second.answer_id)
        self.assertEqual(self.c.state.score, 20)
        self.assertFalse(self.c.episodes)
        self.assertEqual(self.c.mood()[0], "steady")

    def test_memory_needs_a_boolean(self):
        for bad in ("false", 1, None):
            with self.assertRaises(ValueError):
                Companion(self.people["nika"], memory=bad, clock=lambda: self.now)

    def test_disabled_memory_and_old_epoch(self):
        first = self.send(FIRST, self.t1)
        self.now += timedelta(days=1)
        self.c.remember(False)
        self.assertFalse(self.c.view(self.t2, topic="improvise")["reference"])
        self.send(SECOND, self.t2)
        self.assertEqual(self.c.state.score, 20)
        self.c.remember(True)
        self.assertEqual([x.answer for x in self.c.episodes], [first.answer_id])
        late = self.c.event("done", uuid4(), text=THIRD, day=self.now.date())
        self.c.reset(20)
        clean = self.snapshot()
        self.c.finish(late, thread=self.t2, topic="improvise", appraisal=Appraisal("creativity", 1, THIRD))
        self.assertEqual(self.snapshot(), clean)
        self.assertFalse(self.c.view(uuid4(), topic="improvise")["reference"])

    def test_user_boundaries_win_over_joy_and_recall(self):
        c = self.new("rin", 70)
        self.send("Я помог напарнику восстановить экипировку.", self.t1,
                  actor=c, topic="rescue", tag="care")
        self.now += timedelta(days=1)
        c.scene(uuid4(), "win")
        params = dict(topic="rescue", profile={"romance": True}, initiative_enabled=True,
                      touch_enabled=True)
        open_view = c.view(self.t2, **params)
        self.assertTrue(open_view["reference"])
        self.assertEqual(open_view["mood"], "joy")
        score = c.state.score
        c.feedback(c.event("cooler", day=self.now.date()))
        limited = c.view(self.t2, **params)
        self.assertEqual(limited["mood"], "joy")
        self.assertFalse(limited["reference"])
        self.assertEqual(limited["policy"]["initiative"], "off")
        self.assertIn(R["gentle"], limited["system"])
        self.assertNotIn(c.pref["taste"], limited["system"])
        self.assertEqual(c.state.score, score)
        self.assertEqual(c.state.cooler_left, 5)
        self.assertEqual(c.view(self.t2, quiet=True, **params)["policy"],
                         {"touch": "off", "waiting": "still", "initiative": "off"})


if __name__ == "__main__":
    unittest.main()
