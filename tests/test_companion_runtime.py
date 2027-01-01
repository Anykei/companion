import asyncio
import json
import tempfile
import time
import unittest
from datetime import datetime, timedelta
from unittest.mock import patch
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

import app
import profiles
from persona_runtime import PersonaRuntime
from tests.test_persona_runtime import Model


class CompanionRuntimeTests(unittest.TestCase):
    def setUp(self):
        data = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict("os.environ", {"COMPANION_DATA_DIR": data, "COMPANION_AFFINITY_MODE": "active"}))
        self.service = app.create_app(model_provider=Model())
        self.client = self.enterContext(TestClient(self.service, base_url="http://127.0.0.1:8765"))
        self.path = "/api/companions/nika"
        self.thread = str(uuid4())

    def state(self, client=None):
        response = (self.client if client is None else client).get(self.path)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def post(self, operation, data):
        response = self.client.post(f"{self.path}/{operation}", json=data)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_preview_isolated_and_live_mood_reaches_other_client(self):
        second = app.create_app(model_provider=Model(), port=8766, token="test-service")
        with TestClient(second, base_url="http://127.0.0.1:8766",
                        headers={"Authorization": "Bearer test-service"}) as peer:
            original = self.state()
            self.assertFalse(original["memory_enabled"])
            preview = self.post("preview", {"score": 20, "mode": "game", "scenario": "improvise",
                                            "history": True, "action": True, "outcome": "loss"})
            self.assertEqual((preview["mood"]["state"], preview["score"]), ("focus", 21))
            self.assertEqual(self.state(), original)
            operation = {"thread_id": self.thread, "operation_id": str(uuid4()), "outcome": "loss"}
            current = self.post("scene", operation)
            self.assertEqual(current["mood"]["state"], "focus")
            self.assertEqual(self.state(peer)["mood"]["state"], "focus")
            replay = peer.post(f"{self.path}/scene", json=operation)
            self.assertEqual(replay.status_code, 200, replay.text)
            self.assertAlmostEqual(replay.json()["mood"]["v"], current["mood"]["v"], places=2)
            self.assertFalse(replay.json()["episodes"])
            invalid = self.client.post(f"{self.path}/scene", json={**operation, "weight": 100})
            self.assertEqual(invalid.status_code, 422)

    def test_memory_records_only_a_new_validated_action_and_correction_replays_basis(self):
        now = datetime.now().astimezone()
        self.service.state.personas.clock = lambda: now
        initial = self.state()
        self.post("memory", {"revision": initial["revision"], "action": "enable"})

        calls = []

        def intercept(request):
            body = json.loads(request.content)
            text = body["messages"][-1]["content"]
            calls.append(text)
            appraisal = {"tag": "creativity", "confidence": 0.96, "evidence": text}
            return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps(appraisal)}}]})

        def finish(text):
            identifier = str(uuid4())
            reply = self.client.post("/api/chat", json={"character": "nika", "model": "demo", "mode": "game",
                "scenario": "improvise", "request_id": identifier, "thread_id": self.thread,
                "messages": [{"role": "user", "content": text}]})
            self.assertEqual(reply.status_code, 200, reply.text)
            return identifier

        def wait_for_episodes(count):
            for _ in range(50):
                result = self.state()
                if len(result["episodes"]) == count:
                    return result
                time.sleep(0.01)
            self.fail(f"Expected {count} episodes")

        def score():
            return next(profile for profile in self.client.get("/api/profiles").json() if profile["id"] == "nika")["score"]

        with patch.object(app.provider, "llm", lambda _: httpx.AsyncClient(
                base_url="http://127.0.0.1:1234/v1/", transport=httpx.MockTransport(intercept))):
            finish("Я видел, как он придумал необычный обход.")
            first = finish("Я собрал фонарь из оставшихся деталей.")
            state = wait_for_episodes(1)
            self.assertEqual(state["episodes"][0]["id"], first)
            self.assertEqual(score(), 10)
            self.assertNotIn("Я видел, как он придумал необычный обход.", calls)
            now += timedelta(days=1)
            self.thread = str(uuid4())
            second = finish("Я придумал, как перекрыть проход парой пустых ящиков.")
            state = wait_for_episodes(2)
            self.assertEqual(state["episodes"][0]["id"], second)
            self.assertEqual(score(), 11)
            changed = self.post("memory", {"action": "correct", "revision": state["revision"], "episode_id": first})
            self.assertEqual([row["id"] for row in changed["episodes"]], [second])
            self.assertEqual(score(), 10)
            self.assertFalse(any("evidence" in row or "text" in row for row in changed["episodes"]))


class CompanionConcurrencyTests(unittest.IsolatedAsyncioTestCase):
    async def test_reply_finishing_during_priority_sweep_remains_queued(self):
        data = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict("os.environ", {"COMPANION_DATA_DIR": data}))
        runtime = PersonaRuntime()
        self.addAsyncCleanup(runtime.shutdown)
        person = app.character("nika")
        previous = await runtime.prepare(person, uuid4(), app.Chat(
            character="nika", model="demo", thread_id=uuid4(), mode="game", scenario="compare",
            messages=[{"role": "user", "content": "Как проверить расчёт?"}]))
        target, other = runtime.scene("nika"), runtime.scene("rin")
        passed_target = asyncio.Event()
        pause = runtime._pause_analysis

        def watch(scene):
            pause(scene)
            if scene is target:
                passed_target.set()

        with patch.object(runtime, "_pause_analysis", watch):
            async with other.lock:
                switch = asyncio.create_task(runtime.prepare(app.character("mira"), uuid4(), app.Chat(
                    character="mira", model="demo", thread_id=uuid4(), mode="game", scenario="try",
                    messages=[{"role": "user", "content": "Как испытать сборку?"}])))
                await asyncio.wait_for(passed_target.wait(), 2)
                await runtime.release(previous, "done", "Сверь два показателя.")
                self.assertIs(target.pending[0].turn, previous)
            current = await switch
        await runtime.launch_analysis(previous)
        self.assertIsNone(target.job)
        self.assertIs(runtime.scene("mira").active, current)
        await runtime.release(current, "cancelled", "")
        job = target.job
        if job is not None:
            await asyncio.wait_for(job, 2)
        self.assertFalse(target.pending)
        self.assertEqual(target.topic, "compare")
        self.assertTrue(profiles.relationship_seen(person, previous.snapshot, previous.id))
