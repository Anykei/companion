"""Запуск без модели и сетевых соединений командой uv run python -m unittest."""

import asyncio
import json
import os
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from fastapi.testclient import TestClient

import app

BASE = "http://127.0.0.1:8765"
IMAGE = (
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAKCAIAAAAy3EnLAAAAGklE"
    "QVR4nGM8sW8BAymAiSTVDKMaiAO0D1YALeICOpK3kFAAAAAASUVORK5CYII="
)
CHAT = {"character": "nika", "model": "demo", "images": [IMAGE], "images_confirmed": True,
        "messages": [{"role": "user", "content": "Привет"},
                     {"role": "assistant", "content": "Привет!"},
                     {"role": "user", "content": "Что видно?"}]}


class BackendTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {'COMPANION_DATA_DIR': folder}))
        self.client = TestClient(app.app, base_url=BASE)
        self.addCleanup(self.client.close)
        self.requests = []

        def mock_llm(timeout):
            def handle(request):
                self.requests.append(request)
                return self.reply

            return httpx.AsyncClient(base_url="http://local.invalid/v1/",
                                     transport=httpx.MockTransport(handle))

        self.enterContext(patch.object(app.provider, "llm", mock_llm))
        self.enterContext(patch.object(app, "characters", return_value=[
            {"id": "nika", "name": "Ника", "role": "Инженер", "prompt": "Характер A"}]))

    def test_models(self):
        self.reply = httpx.Response(200, json={"data": [{"id": "demo"}]})
        self.assertEqual(self.client.get("/api/models").json(), {"models": ["demo"]})
        self.assertEqual(self.requests[0].url.path, "/v1/models")

    def test_local_only(self):
        for headers in ({"Host": "invalid.local"}, {"Origin": "https://elsewhere.invalid"},
                        {"Origin": "null"}, {"Sec-Fetch-Site": "cross-site"}):
            self.assertEqual(self.client.get("/api/models", headers=headers).status_code, 403)
        self.assertFalse(self.requests)

    def test_failure_does_not_leak_server_body(self):
        self.reply = httpx.Response(401, text="НЕ ПОКАЗЫВАТЬ")
        result = self.client.get("/api/models")
        self.assertEqual(result.status_code, 502)
        self.assertIn("LM_API_TOKEN", result.json()["detail"])
        self.assertNotIn("НЕ ПОКАЗЫВАТЬ", result.text)
        self.assertIn("error", self.client.post("/api/chat", json=CHAT | {"images": []}).json())

    def test_chat(self):
        self.reply = httpx.Response(200, text=(
            'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'
            'data: {"choices":[{"delta":{"content":"Привет"}}]}\n\n'
            'data: [DONE]\n\n'))
        model = app.app.state.model_provider
        with patch.object(model, "models", new=AsyncMock(return_value=["demo"])), \
                patch.object(model, "vision", new=AsyncMock(return_value="supported")):
            response = self.client.post("/api/chat", headers={"Origin": BASE}, json=CHAT)
        self.assertEqual([json.loads(s) for s in response.iter_lines()],
                         [{"delta": "Привет"}, {"done": True}])
        request = self.requests[0]
        self.assertEqual(request.url.path, "/v1/chat/completions")
        messages = json.loads(request.content)["messages"]
        from persona.persona_core import defaults

        personality = defaults()["nika"]["persona"].split(". ")
        self.assertTrue(all(phrase.rstrip(".") in messages[0]["content"] for phrase in personality))
        self.assertEqual(messages[1:-1], CHAT["messages"][:-1])
        self.assertEqual(messages[-1]["content"][1]["image_url"]["url"], IMAGE)

    def test_invalid_input(self):
        for changes in ({"character": "x"}, {"images": [IMAGE] * 3},
                        {"images": ["https://elsewhere.invalid"]},
                        {"images": ["data:image/png;base64,iVBORw0KGgo="]},
                        {"images": [IMAGE.replace("image/png", "image/jpeg")]},
                        {"messages": CHAT["messages"][:-1]},
                        {"messages": [{"role": "system", "content": "test"}]}):
            self.assertEqual(self.client.post("/api/chat", json=CHAT | changes).status_code, 422)
        self.assertFalse(self.requests)

    def test_truncated_stream(self):
        self.reply = httpx.Response(200, text='data: {"choices":[]}\n\n')
        self.assertIn("error", self.client.post("/api/chat", json=CHAT | {"images": []}).json())

    def test_browser_images_without_consent_do_not_contact_model(self):
        result = self.client.post("/api/chat", json=CHAT | {"images_confirmed": False})
        self.assertEqual(result.status_code, 409)
        self.assertFalse(self.requests)

    def test_cancel_closes_upstream(self):
        opened, closed = asyncio.Event(), asyncio.Event()

        class SlowStream(httpx.AsyncByteStream):
            async def __aiter__(self):
                opened.set()
                await asyncio.sleep(10)
                yield b""

            async def aclose(self):
                closed.set()

        async def run():
            self.reply = httpx.Response(200, stream=SlowStream())
            task = asyncio.create_task(anext(app.provider.stream(model="demo", messages=[], images=[])))
            await asyncio.wait_for(opened.wait(), 1)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            self.assertTrue(closed.is_set())

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
