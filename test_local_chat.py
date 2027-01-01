import asyncio
import base64
import io
import json
import os
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from PIL import Image

import local_chat


MODEL = "fixture"


def sse(*frames):
    return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, text="".join(
        "data: " + (frame if isinstance(frame, str) else json.dumps(frame)) + "\n\n"
        for frame in frames
    ))


def choice(text=None, *, finish=None, **extra):
    payload = {"content": text} if text is not None else {}
    return {"choices": [{"delta": payload | extra, "finish_reason": finish}]}


def mock_client(handler):
    return httpx.AsyncClient(base_url="http://127.0.0.1:1234/v1/",
                             transport=httpx.MockTransport(handler))


def colors_from_request(request):
    parts = json.loads(request.content)["messages"][0]["content"]
    uri = parts[1]["image_url"]["url"]
    with Image.open(io.BytesIO(base64.b64decode(uri.split(",", 1)[1]))) as image:
        palette = {(255, 0, 0): "red", (0, 0, 255): "blue"}
        return tuple(palette[image.getpixel((x, 64))] for x in (64, 192))


def vision_response(text, finish="stop"):
    return httpx.Response(200, json={"choices": [{"message": {"content": text}, "finish_reason": finish}]})


class LocalChatTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_successful_terminal_with_visible_content_completes(self):
        examples = (
            ("stop", (choice("Привет", finish="stop"),), True),
            ("done", (choice("Привет"), "[DONE]"), True),
            ("length", (choice("Оборвано на", finish="length"), "[DONE]"), False),
            ("filter", (choice("Часть", finish="content_filter"), "[DONE]"), False),
            ("tool", (choice("Часть"), choice(tool_calls=[{"index": 0}]), "[DONE]"), False),
            ("cancelled", (choice("Часть", finish="cancelled"), "[DONE]"), False),
            ("unexpected", (choice("Часть", finish="bogus"), "[DONE]"), False),
            ("error", (choice("Часть"), {"error": {"message": "secret upstream body"}}, "[DONE]"), False),
            ("EOF", (choice("Часть"),), False),
            ("empty", (choice(" \n\t "), "[DONE]"), False),
        )
        errors = set()
        for label, frames, completed in examples:
            with self.subTest(label=label), patch.object(local_chat, "llm", lambda _: mock_client(lambda _: sse(*frames))):
                provider = local_chat.LMStudioProvider()
                events = [event async for event in provider.stream(model=MODEL, messages=[], images=[])]
                terminal = [event for event in events if "done" in event or "error" in event]
                self.assertEqual(terminal, events[-1:])
                if completed:
                    self.assertEqual(events, [{"delta": "Привет"}, {"done": True}])
                else:
                    self.assertFalse(any(event.get("done") for event in events))
                    self.assertNotIn("secret upstream body", terminal[0]["error"])
                    self.assertEqual(terminal[0].get("incomplete", False), label == "length")
                    errors.add(terminal[0]["error"])
                    if label == "length":
                        self.assertEqual(events[0], {"delta": "Оборвано на"})
        self.assertEqual(len(errors), 8)

    async def test_declared_vision_cannot_override_a_negative_observation(self):
        def handle(request):
            if request.method == "GET":
                return httpx.Response(200, json={"data": [{"id": MODEL, "capabilities": {"vision": True}}]})
            return vision_response("UNKNOWN")

        with patch.object(local_chat, "llm", lambda _: mock_client(handle)):
            provider = local_chat.LMStudioProvider()
            with patch.object(provider, "models", new=AsyncMock()) as load:
                self.assertEqual(await provider.declared_vision(MODEL), "unknown")
                load.assert_not_awaited()
            self.assertEqual(await provider.models(), [MODEL])
            self.assertEqual(await provider.vision(MODEL), "unknown")
            self.assertEqual(await provider.declared_vision(MODEL), "supported")
            self.assertEqual(await provider.verify_vision(MODEL), "unsupported")
            self.assertEqual(await provider.vision(MODEL), "unsupported")

    async def test_two_distinct_images_confirm_only_one_provider_and_can_be_invalidated(self):
        seen = []
        blinded = False

        def handle(request):
            colors = colors_from_request(request)
            seen.append(colors)
            return vision_response("red blue" if blinded else " ".join(colors))

        with patch.object(local_chat, "llm", lambda _: mock_client(handle)):
            provider = local_chat.LMStudioProvider()
            other = local_chat.LMStudioProvider()
            self.assertEqual(await provider.verify_vision(MODEL), "supported")
            self.assertCountEqual(seen, [("red", "blue"), ("blue", "red")])
            self.assertEqual(await other.vision(MODEL), "unknown")
            provider.invalidate_vision()
            self.assertEqual(await provider.vision(MODEL), "unknown")
            blinded = True
            self.assertEqual(await provider.verify_vision(MODEL), "unsupported")

    async def test_reconnecting_discards_a_late_successful_probe(self):
        paused = asyncio.Event()
        release = asyncio.Event()

        async def handle(request):
            paused.set()
            await release.wait()
            return vision_response(" ".join(colors_from_request(request)))

        with patch.object(local_chat, "llm", lambda _: mock_client(handle)):
            provider = local_chat.LMStudioProvider()
            pending = asyncio.create_task(provider.verify_vision(MODEL))
            await asyncio.wait_for(paused.wait(), 1)
            try:
                provider.invalidate_vision()
            finally:
                release.set()
                self.assertEqual(await pending, "unknown")
            self.assertEqual(await provider.vision(MODEL), "unknown")

    async def test_explicit_profiles_use_only_their_own_loopback_and_token(self):
        captured = []
        client = httpx.AsyncClient

        def make_client(**options):
            captured.append(options)
            return client(**options, transport=httpx.MockTransport(
                lambda _: httpx.Response(200, json={"data": [{"id": MODEL}]})))

        with patch.dict(os.environ, {"LM_API_TOKEN": "fixture-local", "BM_API_TOKEN": "fixture-bm"}), \
                patch.object(local_chat.httpx, "AsyncClient", make_client):
            self.assertEqual(await local_chat.LMStudioProvider(port=1234).models(), [MODEL])
            guard = AsyncMock()
            remote = local_chat.LMStudioProvider(port=1235, token_env="BM_API_TOKEN", before_request=guard)
            self.assertEqual(await remote.models(), [MODEL])
            guard.assert_awaited_once()
            with patch.object(local_chat, "PORT", 1235):
                with self.assertRaises(local_chat.ModelError):
                    await local_chat.LMStudioProvider().models()
            with self.assertRaises(ValueError):
                local_chat.LMStudioProvider(port=1234, token_env="BM_API_TOKEN")
            with self.assertRaises(ValueError):
                local_chat.LMStudioProvider(port=1235, token_env="LM_API_TOKEN")
        self.assertEqual([(entry["base_url"], entry["headers"]) for entry in captured], [
            ("http://127.0.0.1:1234/v1/", {"Authorization": "Bearer fixture-local"}),
            ("http://127.0.0.1:1235/v1/", {"Authorization": "Bearer fixture-bm"}),
        ])
        self.assertTrue(all(not entry["trust_env"] and not entry["follow_redirects"] for entry in captured))


if __name__ == "__main__":
    unittest.main()
