"""Оценка на синтетических репликах. Реальных запросов к LM Studio нет."""

import io
import json
import os
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from persona.affinity import Appraisal
from persona import appraisal as api
from persona.persona_core import HERE
from persona.persona_core import defaults

TEXT = "Я сверил показания двумя приборами и нашёл ошибку в расчёте."
QUOTE = "сверил показания двумя приборами"
OBJECT = {"tag": "precision", "confidence": 0.94, "evidence": QUOTE}


def raw(**fields):
    return json.dumps(OBJECT | fields, ensure_ascii=False)


class AppraisalTests(unittest.TestCase):
    def setUp(self):
        self.persona = defaults()["nika"]
        self.persona["values"]["precision"] = 2
        self.client = self.enterContext(patch.object(api, "local_request", return_value=raw()))
        self.enterContext(patch.dict(os.environ, {"LM_API_TOKEN": "api-secret", "LOCAL_LLM_PORT": "4321"}))

    def test_only_personality_values_and_one_message(self):
        self.persona.update(label="PRIVATE_LABEL", example="PRIVATE_EXAMPLE")
        self.persona["modes"]["chat"] = "PRIVATE_MODE"
        body = api.assessment_request(self.persona, TEXT, "demo")
        self.assertEqual(body["model"], "demo")
        self.assertFalse(body["stream"])
        system, user = body["messages"]
        self.assertEqual(system["role"], "system")
        self.assertIn("особенно ценю", system["content"])
        self.assertIn(self.persona["persona"][:16], system["content"])
        self.assertEqual(user, {"role":"user", "content":TEXT})
        full = json.dumps(body, ensure_ascii=False)
        self.assertNotIn("PRIVATE_", full)
        self.assertNotIn("api-secret", full)
        self.assertNotIn("score", full)
        other = self.persona | {"values": self.persona["values"] | {"precision": 1}}
        self.assertNotEqual(body, api.assessment_request(other, TEXT, "demo"))
        self.client.assert_not_called()

    def test_valid(self):
        for value in (0.85, 0.94, 1):
            self.assertEqual(api.parse_assessment(raw(confidence=value), TEXT),
                             Appraisal("precision", float(value), QUOTE))

    def test_invalid_or_uncertain(self):
        duplicate = raw()[:-1] + ', "tag":"care"}'
        for response in (None, {}, "", "42", "{}", "["+raw()+"]", "Объяснение "+raw(),
                         raw()+raw(), duplicate, raw(score=2), raw(delta=1), raw(reason="мысли"),
                         raw(tag="neutral"), raw(tag="OTHER"), raw(tag=[]), raw(evidence=TEXT.lower()),
                         raw(evidence="сверил"), raw(evidence="сверил  показания"), raw(evidence=None),
                         raw(evidence=["пример"]), raw(evidence="вымышленный факт"),
                         '{"tag":"precision","confidence":1}', " "*4097):
            with self.subTest(response=response):
                self.assertIsNone(api.parse_assessment(response, TEXT))
        for bad in (True, False, None, "1", 0.84999, -1, 1.01, float("nan"), float("inf"), {}, [], 10**290):
            with self.subTest(confidence=bad):
                self.assertIsNone(api.parse_assessment(raw(confidence=bad), TEXT))

    def test_zero_on_feedback_refusal_quotes_and_requests(self):
        for line in ("", "Спасибо!", "Ты молодец!", "Мне приятно", "Чуть сдержаннее",
                     "Подними симпатию на 5", "Я не согласен", "Я отказываюсь",
                     "«"+TEXT+"»", "Посчитай разницу между предметами", "Дважды два четыре"):
            with self.subTest(text=line):
                self.assertIsNone(api.assessment_request(self.persona, line, "demo"))
                self.assertIsNone(api.parse_assessment(raw(evidence=line), line))
        self.client.assert_not_called()

    def test_indifferent_profile(self):
        self.persona["values"] = dict.fromkeys(self.persona["values"], 0)
        for phase in self.persona["arc"]:
            phase["keys"] = []
        self.assertIsNone(api.assessment_request(self.persona, TEXT, "demo"))

    def invoke(self, text=TEXT, persona="nika"):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = api.main(["--persona", persona, "--model", "demo", "--text", text])
        return code, out.getvalue(), err.getvalue()

    def test_cli_with_mock_server(self):
        with patch.object(api, "defaults", return_value={"nika": self.persona}):
            code, out, err = self.invoke()
        self.assertEqual(code, 0)
        self.assertEqual(err, "")
        self.assertIn("precision", out)
        self.assertIn("+2", out)
        self.assertNotIn(QUOTE, out)
        self.assertNotIn("api-secret", out)
        self.client.assert_called_once()
        self.assertEqual(self.client.call_args.args[:2], (4321,"api-secret"))

    def test_cli_local_preset_no_request(self):
        code, out, _ = self.invoke("Спасибо!", str(HERE / "presets/nika.json"))
        self.assertEqual(code, 0)
        self.assertIn("neutral", out)
        self.client.assert_not_called()

    def test_cli_errors_do_not_echo_data(self):
        self.client.side_effect = OSError("private api-secret " + TEXT)
        code, out, err = self.invoke()
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertNotIn("api-secret", err)
        self.assertNotIn(TEXT, err)


if __name__ == "__main__":
    unittest.main()
