"""Полный путь от рейтинга до следующей независимой пары. Без модели и сети."""
from uuid import uuid4
import json
import unittest

from persona.affinity import Appraisal
from persona.appraisal import assessment_request, parse_assessment
from persona.arc import CharacterArc
from persona.persona_core import defaults, R


class ArcTests(unittest.TestCase):
    def setUp(self):
        self.people=defaults()
        self.thread=uuid4()
        self.begin()

    def begin(self, name="nika", score=20, focus="precision", like=True):
        self.arc=CharacterArc(self.people[name], score)
        self.subject=uuid4()
        self.arc.finish(self.arc.event("done",self.subject,text="Как это проверить?"),
                        thread=self.thread, reply_focus=focus)
        if like:
            self.notice=self.arc.feedback(self.arc.event("like",self.subject))
        self.assertEqual(self.arc.state.score,score)
        self.assertEqual(self.arc.state.ledger,())

    def act(self, tag="precision", linked=True, thread=None):
        a=self.arc
        text=R["situations"][tag]
        body=assessment_request(a.p,text,"local",score=a.state.score)
        self.assertIsNotNone(body)
        self.assertIn(a.p["arc"][0 if a.state.score<20 else 1 if a.state.score<60 else 2]["motive"],
                      body['messages'][0]['content'])
        raw=json.dumps(dict(tag=tag,evidence=text,confidence=.93))
        found=parse_assessment(raw,text)
        self.assertIsNotNone(found)
        self.last=a.event("done",uuid4(),text=text)
        return a.finish(self.last,thread=thread or self.thread,appraisal=found,
                        related_answer_id=self.subject if linked else None)

    def test_vote_does_not_change_score_but_informs_next_prompt(self):
        self.assertEqual(self.notice,"noticed")
        echo=self.arc.p["arc"][1]["echo"]
        self.assertIn(echo,self.arc.next_prompt(self.thread))
        self.assertNotIn(echo,self.arc.next_prompt(self.thread,"defeat"))
        self.assertEqual(self.act(),22)
        self.assertNotIn(echo,self.arc.next_prompt(self.thread))
        self.assertIsNone(self.arc.pending)

    def test_contrasts(self):
        self.begin(like=False)
        self.assertEqual(self.act(),21)
        for k in ("rin","mira","blair","yoruichi"):
            self.begin(k)
            self.assertEqual(self.notice,"style_only")
            self.assertEqual(self.act(),20)
        self.begin("mira",60)
        self.assertEqual(self.act(),62)
        self.begin("rin",20,"courage")
        self.assertEqual(self.act("courage"),22)
        self.begin("nika",20,"courage")
        self.assertEqual(self.act("courage"),20)

    def test_only_one_weight_per_match(self):
        for _ in range(25):
            self.arc.feedback(self.arc.event("like",self.subject))
        self.assertEqual(self.arc.state.score,20)
        self.assertEqual(self.act(),22)
        self.assertEqual(self.arc.finish(self.last,thread=self.thread),22)
        self.assertEqual(self.act(),22)
        self.assertEqual(len(self.arc.state.ledger),1)

    def test_undo(self):
        self.assertEqual(self.arc.feedback(self.arc.event("undo",self.subject)),"withdrawn")
        self.assertNotIn(self.arc.p["arc"][1]["echo"],self.arc.next_prompt(self.thread))
        self.arc.feedback(self.arc.event("like",self.subject))
        self.assertEqual(self.act(),21)
        self.arc.invalidate(self.last.answer_id)
        self.assertEqual(self.arc.state.score,20)

    def test_expiry_after_three_not_two(self):
        for count,score in [(2,22),(3,21)]:
            self.begin()
            for _ in range(count):
                self.arc.finish(self.arc.event("done",uuid4(),text="Уточни формулу"),thread=self.thread)
            self.assertEqual(self.act(),score)

    def test_unrelated_or_changed_topic(self):
        self.assertEqual(self.act(linked=False),21)
        self.begin()
        self.assertEqual(self.act(thread=uuid4()),21)
        self.begin()
        self.arc.next_prompt(uuid4())
        self.assertIsNone(self.arc.pending)
        self.assertEqual(self.act(),21)

    def test_reset_and_draft(self):
        old=self.arc.event("like",self.subject)
        self.arc.reset(20)
        self.assertEqual(self.arc.feedback(old),"ignored")
        self.assertEqual(self.act(),21)
        self.begin()
        self.arc.change_persona(self.people["nika"])
        self.assertEqual(self.act(),21)
        with self.assertRaises(ValueError):
            self.arc.change_persona(self.people["mira"])

    def test_crossed_phase(self):
        a=CharacterArc(self.people["nika"],19)
        key=uuid4()
        line=R["situations"]["precision"]
        a.finish(a.event("done",key,text=line),thread=self.thread,
                 appraisal=Appraisal("precision",.95,line),reply_focus="independence")
        self.assertEqual(a.state.score,20)
        self.assertEqual(a.feedback(a.event("like",key)),"style_only")
        self.assertIsNone(a.pending)

    def test_cooler(self):
        a=self.arc
        a.feedback(a.event("cooler",self.subject))
        self.assertEqual(a.state.score,20)
        self.assertIn(R['gentle'],a.next_prompt(self.thread))
        self.assertEqual(self.act(),21)
        self.assertEqual(a.state.cooler_left,4)
        a.feedback(a.event("resume_tone"))
        self.assertEqual(a.state.cooler_left,0)

    def test_incomplete_or_neutral(self):
        a=self.arc
        for kind in ("failed","cancelled"):
            key=uuid4()
            a.finish(a.event(kind,key),thread=self.thread)
            a.finish(a.event("done",key),thread=self.thread)
        for text in ("вцфв","фцв","Спасибо!","Мне приятно","Чуть сдержаннее"):
            self.assertIsNone(assessment_request(a.p,text,"local"))
            a.finish(a.event("done",uuid4(),text=text,substantive=False),thread=self.thread)
        self.assertEqual(a.state.score,20)
        self.assertEqual(a.turn,1)

    def test_freeze_and_negative(self):
        self.arc.set_auto(False)
        self.assertEqual(self.act(),20)
        self.arc.set_auto(True)
        self.assertEqual(self.act("contempt"),18)
        self.assertIsNone(self.arc.pending)

    def test_limit(self):
        self.begin(score=99)
        self.assertEqual(self.act(),100)
        self.begin(score=0)
        self.assertEqual(self.act("contempt"),0)


if __name__=="__main__":
    unittest.main()
