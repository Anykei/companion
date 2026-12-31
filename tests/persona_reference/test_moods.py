"""Фиксированные часы. Проверки без API, сети, пауз и реальных данных."""
from datetime import datetime, timedelta, timezone
from uuid import uuid4
import unittest

from persona.affinity import Appraisal
from persona.appraisal import potential_behavior
from persona.emotions import Companion, PREFS, validated, FEELING
from .demo_cases import example, EXAMPLES, PEOPLE


class MoodTests(unittest.TestCase):
    def setUp(self):
        self.now=datetime(2027,1,1,10,tzinfo=timezone.utc)
        self.n=Companion(PEOPLE["nika"],20,memory=True,clock=lambda:self.now)

    def advance(self,**kw):
        self.now+=timedelta(**kw)

    def act(self, n=0):
        s="Я придумал, как собрать держатель из старого зажима номер "+str(n)
        x=self.n.event("done",uuid4(),text=s)
        self.n.finish(x,thread=uuid4(),appraisal=Appraisal("creativity",.97,s),topic="improvise")
        return x.answer_id

    def test_examples(self):
        for topic in EXAMPLES:
            for phrase in EXAMPLES[topic]:
                self.assertTrue(potential_behavior(phrase))

    def test_competing_signals(self):
        for scene in ("loss","win","ordinary"):
            for past in (False,True):
                for character,value in [("nika",2),("rin",0),("mira",int(past))]:
                    row=example(character,20,"compare",past,scene,0,"like")
                    self.assertEqual(row[4],value)
                self.assertEqual(example("nika",20,"compare",past,scene,0,"none")[4],1)
                self.assertEqual(example("mira",60,"compare",past,scene,0,"like")[4],2)
                self.assertEqual(example("nika",20,"improvise",past,scene,0,"like")[4],int(past))

    def test_clock_and_duplicate(self):
        src=uuid4()
        self.assertTrue(self.n.scene(src,"win"))
        self.advance(minutes=20)
        self.assertFalse(self.n.scene(src,"loss"))
        self.assertAlmostEqual(self.n.mood()[1],PREFS["nika"]["win"][0]/2)
        self.advance(minutes=100)
        self.assertEqual(self.n.mood(),("steady",0.,0.))
        self.advance(minutes=-110)
        self.assertEqual(self.n.mood(),("steady",0.,0.))
        self.assertEqual(self.n.state.score,20)

    def test_pulses_decay_with_monotonic_time_after_wall_clock_setback(self):
        elapsed = 0.0
        actor = Companion(PEOPLE["nika"], clock=lambda: self.now, pulse_clock=lambda: elapsed)
        actor.scene(uuid4(), "loss")
        self.assertEqual(actor.mood()[0], "focus")
        self.advance(hours=-4)
        elapsed += 120 * 60
        self.assertEqual(actor.mood(), ("steady", 0.0, 0.0))

    def test_restoring_sparse_episodes_never_restores_pulses_or_score(self):
        self.n.scene(uuid4(), "loss")
        self.act()
        records = self.n.episodes
        self.advance(days=1)
        actor = Companion(PEOPLE["nika"], 20, memory=True, clock=lambda: self.now)
        actor.restore_episodes(records)
        self.assertEqual(actor.episodes, records)
        self.assertTrue(actor.view(uuid4(), topic="improvise")["reference"])
        self.assertEqual(actor.mood(), ("steady", 0.0, 0.0))
        self.assertEqual(actor.state.score, 20)
        self.advance(days=29)
        actor.restore_episodes(records)
        self.assertEqual(actor.episodes, ())

    def test_memory_ttl(self):
        self.act()
        self.advance(days=30)
        self.assertEqual(self.n.episodes,())
        self.act(1)
        self.assertEqual(self.n.state.score,20)

    def test_capacity(self):
        for i in range(26):
            self.act(i)
            self.advance(days=1)
        self.assertEqual(len(self.n.episodes),24)
        self.assertEqual(self.n.state.score,45)

    def test_delete_versus_error(self):
        src=self.act()
        self.advance(days=1)
        self.act(1)
        self.assertEqual(self.n.state.score,21)
        self.n.forget(src)
        self.assertEqual(self.n.state.score,21)
        self.n.invalidate(src)
        self.assertEqual(self.n.state.score,20)

    def test_mood_colours_memory_not_score(self):
        self.n.scene(uuid4(),"loss")
        self.act()
        self.assertEqual(self.n.episodes[0].feeling,"relief")
        self.advance(days=1)
        view=self.n.view(uuid4(),topic="improvise")
        self.assertIn(FEELING["relief"],view["system"])
        self.assertEqual(view["mood"],"steady")
        self.assertEqual(self.n.state.score,20)
        self.assertFalse(self.n.view(uuid4(),topic="compare")["reference"])
        self.n.remember(False)
        self.assertFalse(self.n.view(uuid4(),topic="improvise")["reference"])

    def test_preferences_do_not_regrade(self):
        self.act()
        self.n.change_preferences(dict(PREFS["nika"],likes=["compare"]))
        self.advance(days=1)
        self.act(1)
        self.assertEqual(self.n.state.score,20)
        self.n.change_preferences(PREFS["nika"])
        self.advance(days=1)
        self.act(2)
        self.assertEqual(self.n.state.score,20)
        self.advance(days=1)
        self.act(3)
        self.assertEqual(self.n.state.score,21)

    def test_weak_evidence(self):
        self.assertFalse(potential_behavior("Я видел, как он перепроверил массу на двух весах."))
        self.assertFalse(potential_behavior("Я слышал, что напарник перепроверил вес."))

    def test_game_protection(self):
        line="Я высмеял новичка за его ошибку перед всей командой."
        for mode in ("game","rpg","defeat","chat"):
            e=self.n.event("done",uuid4(),text=line)
            self.n.finish(e,thread=uuid4(),mode=mode,appraisal=Appraisal("contempt",.93,line))
            self.assertEqual(self.n.state.score,18 if mode=="chat" else 20)
        self.assertEqual(self.n.episodes,())
        self.assertEqual(self.n.mood()[0],"low")
        self.n.invalidate(e.answer_id)
        self.assertEqual(self.n.mood()[0],"steady")

    def test_setting_bounds(self):
        for invalid in [dict(win=[0,2]),dict(loss=[0,float("nan")]),dict(likes=["joke"]),
                        dict(half_life=0),dict(taste=""),dict(unknown="x")]:
            with self.assertRaises(ValueError):
                validated(PREFS["nika"]|invalid)

    def test_no_side_effects_from_recall(self):
        self.act()
        self.advance(days=1)
        for _ in range(20):
            self.n.view(uuid4(),topic="improvise")
        self.assertEqual(len(self.n.episodes),1)
        self.assertEqual(self.n.mood(),("steady",0.,0.))
        self.assertEqual(self.n.state.score,20)


if __name__=="__main__":
    unittest.main()
