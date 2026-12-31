import json
import sqlite3
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

import app
from persona.persona_core import defaults
from persona_runtime import COMPARE, VERIFY


class Model:
    def __init__(self):
        self.requests = []

    async def stream(self, *, model, messages, images):
        self.requests.append((messages, images))
        text = "Перепроверь все исходные цифры." if messages[-1]["content"] == VERIFY else "Хорошо, обсудим."
        yield {"delta": text}
        yield {"done": True}


class PersonaRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict("os.environ", {"COMPANION_DATA_DIR": str(self.home), "COMPANION_AFFINITY_MODE": "shadow"}))
        self.model = Model()
        self.api = self.enterContext(TestClient(app.create_app(model_provider=self.model), base_url="http://127.0.0.1:8765"))
        self.thread = str(uuid4())

    def chat(self, text, *, person="nika", mode="chat", request_id=None, **extra):
        request_id = request_id or str(uuid4())
        response = self.api.post("/api/chat", json={"character": person, "model": "demo", "mode": mode,
            "request_id": request_id, "thread_id": self.thread, "messages": [{"role": "user", "content": text}], **extra})
        self.assertEqual(response.status_code, 200, response.text)
        return request_id, [json.loads(line) for line in response.iter_lines()]

    def feedback(self, answer, kind, person="nika"):
        return self.api.post(f"/api/profiles/{person}/feedback", json={"message_id": answer,
            "thread_id": self.thread, "feedback": kind})

    def test_preview_matches_chat_for_every_character_and_situation(self):
        for character, persona in defaults().items():
            for mode in persona["modes"]:
                with self.subTest(character=character, mode=mode):
                    preview = self.api.post(f"/api/personas/{character}/preview?mode={mode}",
                                            content=json.dumps(persona, ensure_ascii=False))
                    self.assertEqual(preview.status_code, 200, preview.text)
                    self.chat("Как дела?", person=character, mode=mode)
                    messages, images = self.model.requests[-1]
                    self.assertEqual(images, [])
                    self.assertEqual(messages, [{"role": "system", "content": preview.json()["system"]},
                                                {"role": "user", "content": "Как дела?"}])

    def test_comparison_repairs_do_not_use_a_model_or_accept_feedback(self):
        first, events = self.chat(COMPARE, model="")
        self.assertIn("Пришли обе карточки", events[0]["delta"])
        self.assertTrue(events[-1]["local"])
        _, events = self.chat("вцфв", model="")
        self.assertEqual(events[0]["delta"], "Не разобрала. Можешь повторить?")
        _, events = self.chat("фцв", model="")
        self.assertIn("Сравнение отложено", events[-1]["notice"])
        self.assertFalse(self.model.requests)
        self.assertEqual(self.feedback(first, "like").status_code, 409)
        self.chat("Как дела?")
        self.assertEqual(self.model.requests[-1][0][-1]["content"], "Как дела?")
        for word in ("фпс", "дпс", "Т-34", "БМП"):
            self.chat(COMPARE)
            _, events = self.chat(word)
            self.assertNotIn("local", events[-1])

    def test_approval_is_neutral_and_shadow_uses_only_original_message(self):
        appraisals = []

        def intercept(request):
            body = json.loads(request.content)
            appraisals.append(body)
            return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps({
                "tag": "precision", "confidence": 0.96, "evidence": "перепроверил исходные замеры"
            })}}]})

        with patch.object(app.provider, "llm", lambda _: httpx.AsyncClient(
                base_url="http://127.0.0.1:1234/v1/", transport=httpx.MockTransport(intercept))):
            answer, events = self.chat(VERIFY)
            self.assertTrue(events[-1]["can_reply_to_advice"])
            self.assertEqual(self.feedback(answer, "warm").json()["score"], 10)
            self.assertEqual(self.feedback(answer, "like").json()["score"], 10)
            self.assertEqual(self.feedback(answer, "like", "rin").status_code, 409)
            text = "Я перепроверил исходные замеры и нашёл ошибку в таблице."
            follow_up, _ = self.chat(text, related_answer_id=answer)
            self.assertIn("Отклик на одобрение", self.model.requests[-1][0][0]["content"])
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                with closing(sqlite3.connect(self.home / "profiles.sqlite3")) as db:
                    row = db.execute("SELECT tag, weight, applied, shadow FROM relationship_journal WHERE answer_id=?",
                                     (follow_up,)).fetchone()
                if row is not None:
                    break
                time.sleep(0.01)
            self.assertEqual(row, ("precision", 2, 0, 1))
            self.assertEqual(len(appraisals), 1)
            self.assertEqual(appraisals[0]["messages"][-1], {"role": "user", "content": text})
            self.assertEqual(len(appraisals[0]["messages"]), 2)
            self.assertNotIn(text.encode(), (self.home / "profiles.sqlite3").read_bytes())

    def test_cooler_preserves_score_and_lasts_five_substantive_answers(self):
        answer, _ = self.chat("Привет")
        cooler = self.feedback(answer, "less").json()
        self.assertEqual((cooler["score"], cooler["cooler_left"]), (10, 5))
        self.chat(COMPARE, model="")
        for _ in range(5):
            self.chat("Как дела?")
            self.assertIn("без шуток, флирта", self.model.requests[-1][0][0]["content"])
        self.chat("Как дела?")
        self.assertNotIn("без шуток, флирта", self.model.requests[-1][0][0]["content"])
