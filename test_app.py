"""Запуск без модели и сетевых соединений командой uv run python -m unittest."""

import asyncio
import json
import os
import tempfile
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

import app
from bm_ssh import ListenerIdentity, ListenerProbe
from model_routes import RADXA_MODEL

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


class GuardedModelTests(unittest.TestCase):
    verified = ListenerProbe("verified", ListenerIdentity(123, 456))

    def setUp(self):
        home = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {
            "COMPANION_DATA_DIR": home, "LM_API_TOKEN": "fixture-local", "BM_API_TOKEN": "fixture-radxa",
            "COMPANION_AFFINITY_MODE": "off",
        }))
        self.enterContext(patch.object(app, "characters", return_value=[
            {"id": "nika", "name": "Ника", "role": "Инженер", "prompt": "Характер A"}]))
        self.owner = self.enterContext(patch("bm_ssh.probe_radxa_listener", new_callable=AsyncMock))
        self.owner.return_value = self.verified
        self.calls = []
        self.replies = []
        client = httpx.AsyncClient

        def capture_request(request):
            self.calls.append((self.owner.await_count, request))
            if request.method == "GET":
                return httpx.Response(200, json={"data": [
                    {"id": RADXA_MODEL, "capabilities": {"vision": True}}, {"id": "demo"}, {"id": "other"},
                ]})
            return self.replies.pop(0)

        self.enterContext(patch.object(httpx, "AsyncClient", lambda **kwargs: client(
            **kwargs, transport=httpx.MockTransport(capture_request))))

    def open(self, desktop=True, port=1235):
        token = "fixture-desktop" if desktop else None
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        with patch.object(app.provider, "PORT", port):
            service = app.create_app(token=token)
        client = TestClient(service, base_url=BASE, headers=headers)
        self.addCleanup(client.close)
        return service, client

    def test_foreign_missing_and_unsupported_radxa_send_no_token_or_request(self):
        for owner in ("foreign", "missing", "unsupported", "unknown"):
            self.owner.return_value = ListenerProbe(owner)
            with self.subTest(owner=owner):
                for desktop in (False, True):
                    service, client = self.open(desktop)
                    self.assertEqual(client.get("/api/models").status_code, 503)
                    route = service.state.routes.current().model_dump()
                    if desktop:
                        self.assertEqual(client.get("/api/model-capabilities", params={
                            "model": RADXA_MODEL, "route": json.dumps(route),
                        }).status_code, 503)
                        route = service.state.routes.current().model_dump()
                        response = client.post("/api/model-capabilities/verify", json={"model": RADXA_MODEL, "route": route})
                        self.assertEqual(response.status_code, 503)
                        route = service.state.routes.current().model_dump()
                    response = client.post("/api/chat", json=CHAT | {"model": RADXA_MODEL, "route": route,
                        "request_id": str(uuid4()), "images": [], "send_as_is": True})
                    self.assertIn("error", response.text)
                    self.assertNotIn("fixture-radxa", response.text)
                self.assertEqual(self.calls, [])

    def test_cold_declaration_is_local_and_each_probe_guards_its_own_request(self):
        _, client = self.open()
        capability = client.get("/api/model-capabilities", params={"model": RADXA_MODEL})
        self.assertEqual(capability.json()["declared"], "unknown")
        self.assertEqual(self.calls, [])
        listed = client.get("/api/models").json()
        self.assertEqual(listed["model"], RADXA_MODEL)
        self.owner.side_effect = [self.verified, ListenerProbe("foreign")]
        self.replies.append(httpx.Response(200, json={"choices": [{
            "message": {"content": "red blue"}, "finish_reason": "stop",
        }]}))
        response = client.post("/api/model-capabilities/verify", json={"model": RADXA_MODEL, "route": listed["route"]})
        self.assertEqual(response.status_code, 503)
        self.assertEqual([(probe, call.url.path, call.headers["Authorization"]) for probe, call in self.calls], [
            (2, "/v1/models", "Bearer fixture-radxa"), (3, "/v1/chat/completions", "Bearer fixture-radxa"),
        ])

    def test_browser_radxa_chat_rechecks_a_warm_catalog_and_rejects_replaced_tunnel(self):
        service, client = self.open(desktop=False)
        listed = client.get("/api/models").json()
        body = CHAT | {"model": RADXA_MODEL, "route": listed["route"], "images": [], "send_as_is": True}
        self.owner.return_value = ListenerProbe("verified", ListenerIdentity(456, 789))
        rejected = client.post("/api/chat", json=body)
        self.assertIn("SSH-туннель изменился", rejected.text)
        self.assertEqual(self.owner.await_count, 2)
        self.assertEqual([call.method for _, call in self.calls], ["GET"])
        self.assertNotEqual(service.state.routes.current().model_dump(), listed["route"])
        self.assertEqual(client.post("/api/chat", json=body).status_code, 409)
        current = client.get("/api/models").json()
        self.replies.append(httpx.Response(200, text='data: {"choices":[{"delta":{"content":"Ответ"},"finish_reason":"stop"}]}\n\n'))
        success = client.post("/api/chat", json=body | {"route": current["route"]})
        self.assertTrue(json.loads(list(success.iter_lines())[-1])["done"])
        self.assertEqual([(probe, call.method) for probe, call in self.calls], [(1, "GET"), (3, "GET"), (4, "POST")])

    def test_length_allows_retry_and_keeps_partial_out_of_persona_records(self):
        service, client = self.open(port=1234)
        client.put("/api/settings", json={"model": "demo"})
        listed = client.get("/api/models").json()
        self.replies.extend([
            httpx.Response(200, text='data: {"choices":[{"delta":{"content":"Часть"},"finish_reason":"length"}]}\n\n'),
            httpx.Response(200, text='data: {"choices":[{"delta":{"content":"Ответ"},"finish_reason":"stop"}]}\n\n'),
        ])
        request_id = uuid4()
        body = CHAT | {"route": listed["route"], "request_id": str(request_id), "images": [], "send_as_is": True}
        result = client.post("/api/chat", json=body)
        events = [json.loads(line) for line in result.iter_lines()]
        self.assertEqual(events[0]["delta"], "Часть")
        self.assertTrue(events[-1]["incomplete"])
        self.assertNotIn(request_id, service.state.personas.scene("nika").answers)
        self.assertFalse(service.state.personas.scene("nika").pending)
        result = client.post("/api/chat", json=body | {"request_id": str(uuid4())})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(json.loads(list(result.iter_lines())[-1])["done"], True)
        self.assertEqual([call.method for _, call in self.calls], ["GET", "POST", "POST"])
        self.assertEqual(service.state.routes.current().model_dump(), listed["route"])


if __name__ == "__main__":
    unittest.main()
