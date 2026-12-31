import json
import unittest
from persona.persona_core import defaults, R, render, validate, parse_persona, policy
from persona.conversation import route


class CoreTests(unittest.TestCase):
    def setUp(self):
        self.p=defaults()["nika"]

    def test_full_personality_and_single_mode(self):
        for k,p in defaults().items():
            for mode in R["modes"]:
                full=render(p,mode,dict(id=k,score=20))
                self.assertIn(p["persona"],full)
                self.assertIn(p["modes"][mode],full)
                self.assertEqual(full.count("Ситуация «"),1)
                self.assertIn(p["arc"][1]["motive"],full)
                self.assertNotIn("20/100",full)

    def test_editing(self):
        p=self.p
        p["persona"]="Первая фраза. Вторая фраза. Третья фраза."
        self.assertIn(p["persona"],render(p))
        self.assertEqual(p,parse_persona(json.dumps(p,ensure_ascii=False)))
        with self.assertRaises(ValueError):
            render(p,"chat",dict(id="rin"))
        for raw in ('{"id":"nika","id":"rin"}','a'*16385,'null','[]'):
            with self.assertRaises(ValueError):
                parse_persona(raw)

    def test_contract(self):
        for change in (dict(schema=True),dict(score=100),dict(id='other'),dict(example='a'*201),
                       dict(arc=[]),dict(touch='exec'),dict(persona=''),dict(persona='\x00')):
            with self.assertRaises(ValueError):
                validate(self.p|change)
        p=self.p
        p["arc"][0]["keys"]=["contempt"]
        with self.assertRaises(ValueError):
            validate(p)

    def test_romance_requires_opt_in_and_context(self):
        for score in [0,19,20,39,40,59,60,79,80,100]:
            for enabled in (False,True):
                for mode in R["modes"]:
                    out=render(self.p,mode,dict(score=score,romance=enabled))
                    self.assertIn(R["warmth"][min(4,score//20)],out)
                    self.assertEqual(R["romanceOn"] in out,enabled and score>=60 and mode=='chat')
        for change in (dict(tone="calm"),dict(cooler_left=1)):
            out=render(self.p,"chat",dict(score=100,romance=True)|change)
            self.assertNotIn(self.p["example"],out)
            self.assertIn(R["romanceOff"],out)

    def test_reaction_controls(self):
        p=defaults()['rin']
        self.assertEqual(policy(p)['touch'],'off')
        self.assertEqual(policy(p,initiative_enabled=True,touch_enabled=True,quiet=True),
                         dict(initiative='off',touch='off',waiting='still'))
        self.assertEqual(policy(p,reduced=True,touch_enabled=True)['waiting'],'still')
        self.assertEqual(policy(p,initiative_enabled=True,touch_enabled=True)['touch'],p['touch'])

    def test_screenshot(self):
        first=route('nika','idle','Сравни две карточки. Что изменилось в цифрах и насколько это важно?',
                    compare_shortcut=True)
        self.assertEqual((first.kind,first.state),('local','waiting'))
        self.assertLess(len(first.text),120)
        second=route('nika',first.state,'вцфв')
        self.assertEqual((second.kind,second.state),('local','asked'))
        self.assertNotIn('карточ',second.text)
        third=route('nika',second.state,'фцв')
        self.assertEqual((third.kind,third.state),('hint','idle'))
        self.assertEqual(route('nika',third.state,'Чем сегодня займёмся?').kind,'model')

    def test_legitimate_short_input(self):
        for word in ('фпс','дпс','рпг','Т-34','БМП','M4','ок','да','нет','привет','спс'):
            self.assertEqual(route('nika','waiting',word).kind,"model")
        self.assertEqual(route('nika','idle','вцфв').kind,'model')
        self.assertEqual(route('nika','waiting','вцфв',confirmed_topic=True).kind,'model')
        for opts in (dict(attachments=2),dict(has_values=True)):
            self.assertEqual(route('nika','idle','Два варианта',compare_shortcut=True,**opts).kind,'model')


if __name__=='__main__':
    unittest.main()
