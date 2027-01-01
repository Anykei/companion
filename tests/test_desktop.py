"""Exercise the local desktop service across real loopback connections."""

import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import errno
import json
from io import BytesIO
import os
from pathlib import Path
from queue import Queue
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from uuid import uuid4

import httpx
from PIL import Image

from tests.fixtures.mock_lm import ModelServer, describe_image


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = Path(__file__).with_name("fixtures")
MAX_IMAGE = 6 * 1024**2


def encoded_image(image, format="PNG"):
    with BytesIO() as raw:
        image.save(raw, format=format, **({"compress_level": 0} if format == "PNG" else {}))
        return f"data:image/{format.lower()};base64," + base64.b64encode(raw.getvalue()).decode()


class Sidecar:
    def __init__(self, path, model_port, *, model_token=None):
        self.token = secrets.token_urlsafe(32)
        self.data = path / "data"
        work_directory = path / "Среда запуска"
        work_directory.mkdir(exist_ok=True)
        binary = os.getenv("COMPANION_TEST_BINARY")
        command = [str(Path(binary).resolve())] if binary else [sys.executable, str(ROOT / "app.py")]
        self.process = subprocess.Popen(
            [*command, "--desktop"], cwd=work_directory,
            env=dict(os.environ, COMPANION_DATA_DIR=str(self.data), LOCAL_LLM_PORT=str(model_port),
                     LM_API_TOKEN=model_token or "", PYTHONIOENCODING="utf-8"),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        self.client = None
        self.stderr = b""
        self.stdout = b""
        try:
            self.process.stdin.write(json.dumps({"token": self.token}).encode() + b"\n")
            self.process.stdin.flush()
            ready = Queue()
            threading.Thread(target=lambda: ready.put(self.process.stdout.readline()), daemon=True).start()
            self.stdout = ready.get(timeout=12)
            self.port = json.loads(self.stdout)["port"]
            self.client = httpx.Client(
                base_url=f"http://127.0.0.1:{self.port}", trust_env=False, timeout=6,
                headers={"Authorization": f"Bearer {self.token}"},
            )
            self.client.get("/api/health").raise_for_status()
        except BaseException:
            self.stop()
            raise

    def stop(self):
        if self.client is not None:
            self.client.close()
        if self.process.stdin.closed:
            return self.process.returncode
        self.process.stdin.close()
        try:
            result = self.process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=5)
            raise
        finally:
            self.stdout += self.process.stdout.read()
            self.stderr = self.process.stderr.read()
            self.process.stdout.close()
            self.process.stderr.close()
        return result


class DesktopServiceTests(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.mock = ModelServer().start()
        self.addCleanup(self.mock.stop)
        self.sidecar = None

    def start_service(self, **options):
        self.sidecar = Sidecar(self.path, self.mock.server_port, **options)
        self.addCleanup(self.sidecar.stop)
        return self.sidecar.client

    def chat(self, question="Учебный вопрос", *, model="fixture-vision", images=(), character="mira",
             history=()):
        return {"request_id": str(uuid4()), "character": character, "model": model, "images": list(images),
                "messages": [*history, {"role": "user", "content": question}]}

    def events(self, response):
        response.raise_for_status()
        return [json.loads(line) for line in response.iter_lines()]

    def verified_images(self, api, model, expected="supported"):
        api.put("/api/settings", json={"model": model}).raise_for_status()
        route = api.get("/api/models").json()["route"]
        response = api.post("/api/model-capabilities/verify", json={"model": model, "route": route})
        response.raise_for_status()
        self.assertEqual(response.json()["vision"], expected)
        for _ in range(2):
            probe = self.mock.generations.get(timeout=2)
            self.assertFalse(probe["stream"])
        return route

    def assert_terminal(self, events, request, field):
        self.assertTrue(events)
        self.assertTrue(all(event["request_id"] == request["request_id"] for event in events), events)
        terminals = [event for event in events if set(event) & {"done", "error", "cancelled"}]
        self.assertEqual(len(terminals), 1, events)
        self.assertEqual(events[-1], terminals[0])
        self.assertTrue(events[-1][field])

    def test_authentication_listener_and_shutdown(self):
        self.mock.token = "fixture-upstream-token"
        with socket.socket() as browser_port:
            try:
                browser_port.bind(("127.0.0.1", 8765))
                browser_port.listen()
            except OSError as error:
                if error.errno != errno.EADDRINUSE and getattr(error, "winerror", None) != 10048:
                    raise
            api = self.start_service(model_token=self.mock.token)
        self.assertNotEqual(self.sidecar.port, 8765)
        self.assertEqual(api.get("/api/health").json(), {"status": "ok"})
        self.assertEqual(api.get("/api/models").json()["models"],
                         ["fixture-vision", "fixture-text", "fixture-unknown"])
        for path in ("/", "/api/characters", "/api/profiles", "/api/settings", "/api/health", "/api/models"):
            with self.subTest(path=path):
                for headers in ({"Authorization": ""}, {"Authorization": "Bearer another-token"},
                                {"Origin": str(api.base_url)}, {"Host": "not-loopback.invalid"}):
                    self.assertIn(api.get(path, headers=headers).status_code, {401, 403})
        self.assertIn(api.post("/api/chat", json=self.chat(), headers={"Authorization": ""}).status_code,
                      {401, 403})
        self.assertTrue(self.mock.generations.empty())
        self.assertEqual(self.sidecar.stop(), 0)
        for token in (self.sidecar.token, self.mock.token):
            self.assertNotIn(token.encode(), self.sidecar.stdout + self.sidecar.stderr)
        with self.assertRaises((httpx.ConnectError, httpx.ConnectTimeout)):
            httpx.get(api.base_url.join("/api/health"), trust_env=False, timeout=1)

    def test_window_outcome_requires_the_original_match_and_shares_manual_deduplication(self):
        api = self.start_service()
        match_route = "/api/companions/yoruichi/match"
        scene_route = "/api/companions/yoruichi/scene"

        def score():
            return next(profile["score"] for profile in api.get("/api/profiles").json() if profile["id"] == "yoruichi")

        initial_score = score()
        thread = str(uuid4())
        first = api.post(match_route, json={"thread_id": thread, "action": "current"}).json()["match"]["id"]
        operation = {"thread_id": thread, "operation_id": str(uuid4()), "outcome": "win", "source": "window"}
        self.assertEqual(api.post(scene_route, json=operation).status_code, 422)
        operation["match_id"] = first
        self.assertEqual(api.post("/api/companions/mira/scene", json=operation).status_code, 422)

        manual = dict(operation, operation_id=str(uuid4()), source="manual")
        with ThreadPoolExecutor(max_workers=2) as workers:
            results = list(workers.map(lambda data: api.post(scene_route, json=data).json(), [operation, manual]))
        self.assertCountEqual([state["match_event"]["status"] for state in results], ["recorded", "duplicate"])
        self.assertEqual(len({state["match"]["event_id"] for state in results}), 1)
        snapshot = api.get("/api/companions/yoruichi").json()
        self.assertEqual(score(), initial_score)
        self.assertFalse(snapshot["episodes"])
        self.assertTrue(self.mock.generations.empty())
        text_repeat = dict(self.chat("Мы выиграли матч", character="yoruichi"),
                           thread_id=str(uuid4()), mode="game")
        self.assert_terminal(self.events(api.post("/api/chat", json=text_repeat)), text_repeat, "done")
        after_text = api.get("/api/companions/yoruichi").json()
        self.assertEqual(after_text["match"], snapshot["match"])
        self.assertAlmostEqual(after_text["mood"]["v"], snapshot["mood"]["v"], delta=0.01)

        second = api.post(match_route, json={
            "thread_id": str(uuid4()), "action": "next", "operation_id": str(uuid4()),
        }).json()["match"]
        for data, status in ((operation, "duplicate"), (dict(operation, operation_id=str(uuid4())), "stale")):
            stale = api.post(scene_route, json=data).json()
            self.assertEqual(stale["match_event"]["status"], status)
            self.assertEqual(stale["match"], second)

    def test_auto_round_binds_its_game_and_epoch_with_atomic_expected_match(self):
        api = self.start_service()
        root = "/api/companions/yoruichi"
        context = api.get(root + "/game-context").json()
        self.assertIsNone(context["match"])
        self.assertIsNone(api.get(root + "/game-context").json()["match"])
        thread = str(uuid4())
        first = {"thread_id": thread, "operation_id": str(uuid4()), "action": "auto_next",
                 "game_id": "synthetic", "expected_epoch": context["epoch"], "match_id": None}
        opened = api.post(root + "/match", json=first).json()
        self.assertEqual(opened["transition_status"], "recorded")
        self.assertEqual(opened["match"]["game_id"], "synthetic")
        replay = api.post(root + "/match", json=first).json()
        self.assertEqual(replay["transition_status"], "duplicate")
        self.assertEqual(replay["transition_match_id"], opened["match"]["id"])

        outcome = {"thread_id": thread, "operation_id": str(uuid4()), "outcome": "win",
                   "source": "auto_window", "expected_epoch": context["epoch"], "match_id": opened["match"]["id"]}
        self.assertEqual(api.post(root + "/scene", json=outcome).status_code, 422)
        wrong = api.post(root + "/scene", json=dict(outcome, game_id="war_thunder")).json()
        self.assertEqual(wrong["match_event"]["status"], "stale")
        self.assertIsNone(wrong["match"]["outcome"])
        self.assertEqual(api.post(root + "/scene", json=dict(outcome, game_id="synthetic", expected_epoch=str(uuid4()))).status_code, 409)
        recorded = api.post(root + "/scene", json=dict(outcome, game_id="synthetic")).json()
        self.assertEqual(recorded["match_event"]["status"], "recorded")
        manual = {"thread_id": thread, "operation_id": str(uuid4()), "action": "next",
                  "match_id": opened["match"]["id"], "check_previous": True}
        following = dict(first, operation_id=str(uuid4()), match_id=opened["match"]["id"])
        with ThreadPoolExecutor(max_workers=2) as workers:
            results = list(workers.map(lambda data: api.post(root + "/match", json=data).json(), [manual, following]))
        self.assertEqual(len({result["match"]["id"] for result in results}), 1)
        self.assertEqual([result.get("transition_status") for result in results].count("stale"), 1)
        self.assertIsNone(results[0]["match"]["outcome"])
        self.assertTrue(self.mock.generations.empty())

    def test_auto_migration_keeps_an_unclassified_match_in_the_version_five_backup(self):
        api = self.start_service()
        match = api.post("/api/companions/yoruichi/match", json={
            "thread_id": str(uuid4()), "action": "current",
        }).json()["match"]
        path = self.sidecar.data / "profiles.sqlite3"
        self.assertEqual(self.sidecar.stop(), 0)
        with closing(sqlite3.connect(path)) as old, old:
            old.execute("ALTER TABLE companion_matches DROP COLUMN automatic_start")
            old.execute("ALTER TABLE companion_matches DROP COLUMN game_id")
            old.execute("PRAGMA user_version=5")
        restored = self.start_service().get("/api/companions/yoruichi/game-context").json()
        self.assertEqual(restored["match"], match)
        with closing(sqlite3.connect(path.with_suffix(".sqlite3.v5.bak"))) as backup:
            self.assertEqual(backup.execute("PRAGMA user_version").fetchone()[0], 5)
            self.assertEqual(backup.execute("SELECT id FROM companion_matches WHERE current=1").fetchone()[0], match["id"])

    def test_completed_chat_feedback_retry_and_private_data(self):
        api = self.start_service()
        chat = self.chat("Текст для проверки приватности")
        url = "/api/profiles/mira/feedback"
        reaction = {"message_id": chat["request_id"], "feedback": "warm"}
        self.assertEqual(api.post(url, json=reaction).status_code, 409)
        self.assertTrue(self.mock.generations.empty())
        first = self.events(api.post("/api/chat", json=chat))
        self.assert_terminal(first, chat, "done")
        self.assertEqual(first[0]["delta"], "Пример ответа. ")
        self.assertEqual(api.post(url, json=reaction).json()["score"], 10)
        self.assertEqual(api.post(url, json=reaction).json()["score"], 10)
        self.assertEqual(api.post("/api/profiles/nika/feedback", json=reaction).status_code, 409)
        self.assertEqual(api.post(url, json=reaction | {"feedback": "none"}).json()["score"], 10)
        retry = chat | {"request_id": str(uuid4())}
        self.assert_terminal(self.events(api.post("/api/chat", json=retry)), retry, "done")
        first_receipt = self.mock.generations.get(timeout=2)
        second_receipt = self.mock.generations.get(timeout=2)
        self.assertEqual(first_receipt, second_receipt)
        self.assertEqual(first_receipt["messages"][-1]["content"], chat["messages"][-1]["content"])
        self.assertTrue(self.mock.generations.empty())
        self.assertEqual(self.sidecar.stop(), 0)
        storage = (self.sidecar.data / "profiles.sqlite3").read_bytes()
        for private in (chat["messages"][-1]["content"].encode(), self.sidecar.token.encode()):
            self.assertNotIn(private, storage + self.sidecar.stdout + self.sidecar.stderr)

    def test_cancel_pending_and_in_progress_and_retry(self):
        api = self.start_service()
        early = self.chat()
        self.assertEqual(api.delete(f"/api/chat/{early['request_id']}").status_code, 204)
        self.assert_terminal(self.events(api.post("/api/chat", json=early)), early, "cancelled")
        self.assertTrue(self.mock.generations.empty())
        for question in ("[wait-before]", "[wait-middle]"):
            with self.subTest(question=question):
                chat = self.chat(question)
                fragments = Queue()

                def read_stream():
                    with api.stream("POST", "/api/chat", json=chat) as response:
                        response.raise_for_status()
                        events = []
                        for line in response.iter_lines():
                            event = json.loads(line)
                            fragments.put(event)
                            events.append(event)
                        return events

                with ThreadPoolExecutor(max_workers=1) as worker:
                    previous = worker.submit(read_stream)
                    self.mock.generations.get(timeout=3)
                    if question == "[wait-middle]":
                        self.assertEqual(fragments.get(timeout=3)["delta"], "Пример ответа. ")
                    cancelled = f"/api/chat/{chat['request_id']}"
                    self.assertEqual(api.delete(cancelled).status_code, 204)
                    self.assertEqual(self.mock.disconnections.get(timeout=3), question)
                    self.assert_terminal(previous.result(timeout=3), chat, "cancelled")
                    self.assertEqual(api.delete(cancelled).status_code, 204)
                reaction = {"message_id": chat["request_id"], "feedback": "warm"}
                self.assertEqual(api.post("/api/profiles/mira/feedback", json=reaction).status_code, 409)
                retry = self.chat()
                self.assert_terminal(self.events(api.post("/api/chat", json=retry)), retry, "done")
                self.mock.generations.get(timeout=2)

    def test_closed_client_cancels_upstream(self):
        api = self.start_service()
        chat = self.chat("[wait-middle]")
        with api.stream("POST", "/api/chat", json=chat) as response:
            response.raise_for_status()
            self.assertIn("Пример ответа.", next(response.iter_lines()))
        self.assertEqual(self.mock.disconnections.get(timeout=3), "[wait-middle]")

    def test_truncated_and_unauthorized_upstream(self):
        self.mock.models = (*self.mock.models, {"id": "fixture-denied"})
        api = self.start_service()
        chat = self.chat("[drop]")
        self.assert_terminal(self.events(api.post("/api/chat", json=chat)), chat, "error")
        selected = api.put("/api/settings", json={"model": "fixture-denied"}).json()
        chat = self.chat(model="fixture-denied") | {"route": selected["route"]}
        events = self.events(api.post("/api/chat", json=chat))
        self.assert_terminal(events, chat, "error")
        self.assertIn("LM_API_TOKEN", events[-1]["error"])
        self.assertNotIn("mock-private-error", events[-1]["error"])

    def test_two_confirmed_fragments_and_supported_file_formats(self):
        api = self.start_service()
        images = []
        for filename, image_format in (("card-a.png", "PNG"), ("card-b.png", "WEBP")):
            with Image.open(FIXTURES / filename) as original:
                self.assertTrue(describe_image(encoded_image(original))["control_frame"])
                images.append(encoded_image(original.crop((60, 54, 460, 246)), image_format))
        report = [{"width": 400, "height": 192, "control_frame": False}] * 2
        self.assertTrue(self.mock.generations.empty())
        route = self.verified_images(api, "fixture-vision")
        consent = {"route": route, "images_confirmed": True}
        chat = self.chat("Сравни защиту и вес", images=images) | consent
        chat["return_to_overlay"] = True
        events = self.events(api.post("/api/chat", json=chat))
        self.assert_terminal(events, chat, "done")
        self.assertEqual(events[0], {"request_id": chat["request_id"], "accepted": True})
        self.assertEqual(sum(event.get("accepted") is True for event in events), 1)
        messages = self.mock.generations.get(timeout=2)["messages"]
        delivered = [entry["image_url"]["url"] for entry in messages[-1]["content"][1:]]
        self.assertEqual(delivered, images)
        self.assertEqual([describe_image(uri) for uri in delivered], report)
        self.assertTrue(self.mock.generations.empty())
        jpeg = encoded_image(Image.new("RGB", (6, 8)), "JPEG")
        chat = self.chat(images=[jpeg]) | consent
        self.assert_terminal(self.events(api.post("/api/chat", json=chat)), chat, "done")

    def test_model_capabilities_and_image_rejection(self):
        self.mock.models = (*self.mock.models, {"id": "fixture-unknown-no-vision",
                                             "capabilities": {"vision": True}})
        api = self.start_service()
        image = encoded_image(Image.new("RGB", (6, 8)))
        for model, declared in (("fixture-vision", "supported"), ("fixture-text", "unsupported"),
                                ("fixture-unknown", "unknown")):
            api.put("/api/settings", json={"model": model}).raise_for_status()
            route = api.get("/api/models").json()["route"]
            capability = api.get("/api/model-capabilities", params={"model": model, "route": json.dumps(route)}).json()
            self.assertEqual(capability, {"vision": "unknown", "declared": declared, "route": route})
            request = self.chat(model=model, images=[image]) | {"route": route, "images_confirmed": True}
            response = api.post("/api/chat", json=request)
            self.assertGreaterEqual(response.status_code, 400)
        api.put("/api/settings", json={"model": "fixture-vision",
                                       "vision_overrides": {"fixture-vision": "supported"}}).raise_for_status()
        self.assertEqual(api.get("/api/model-capabilities", params={"model": "fixture-vision"}).json()["vision"], "unknown")
        self.assertTrue(self.mock.generations.empty())
        self.verified_images(api, "fixture-unknown-no-vision", expected="unsupported")
        route = self.verified_images(api, "fixture-unknown")
        unconfirmed = self.chat(model="fixture-unknown", images=[image]) | {"route": route}
        self.assertEqual(api.post("/api/chat", json=unconfirmed).status_code, 409)
        self.assertTrue(self.mock.generations.empty())
        chat = self.chat(model="fixture-unknown", images=[image]) | {"route": route, "images_confirmed": True}
        self.assert_terminal(self.events(api.post("/api/chat", json=chat)), chat, "done")

    def test_image_byte_dimension_and_request_limits(self):
        api = self.start_service()
        image = encoded_image(Image.new("RGB", (6, 8)))
        over_limit = encoded_image(Image.new("RGB", (1800, 1200)))
        self.assertGreater(len(base64.b64decode(over_limit.split(",", 1)[1])), MAX_IMAGE)
        for images in ((image, image, image), (over_limit,), (image.replace("image/png", "image/jpeg"),),
                       (encoded_image(Image.new("RGB", (16385, 1))),), ("data:image/png;base64,abc!",)):
            self.assertEqual(api.post("/api/chat", json=self.chat(images=images)).status_code, 422)
        self.assertEqual(api.post("/api/chat", content=b"x" * (20 * 1024**2 + 1)).status_code, 413)
        self.assertTrue(self.mock.generations.empty())

    def test_history_bound_and_role_order(self):
        api = self.start_service()
        history = [{"role": role, "content": f"Реплика {index}"}
                   for index, role in enumerate(["user", "assistant"] * 6)]
        chat = self.chat(history=history)
        self.assert_terminal(self.events(api.post("/api/chat", json=chat)), chat, "done")
        self.assertEqual(self.mock.generations.get(timeout=2)["messages"][1:], chat["messages"])
        self.assertEqual(api.post("/api/chat", json=self.chat(history=history + history)).status_code, 422)
        self.assertEqual(api.post("/api/chat", json=self.chat(history=history[1:])).status_code, 422)
        self.assertTrue(self.mock.generations.empty())

    def test_migration_backup_and_restart(self):
        data = self.path / "data"
        data.mkdir()
        database = data / "profiles.sqlite3"
        original = json.dumps({"name": "Мира 0.2", "score": 65, "style": "fantasy"})
        with sqlite3.connect(database) as legacy:
            legacy.executescript("""
                CREATE TABLE profiles (character TEXT PRIMARY KEY, settings TEXT NOT NULL);
                CREATE TABLE ratings (character TEXT NOT NULL, message TEXT NOT NULL,
                    vote TEXT NOT NULL, applied INTEGER NOT NULL, PRIMARY KEY(character,message));
            """)
            legacy.execute("INSERT INTO profiles VALUES (?,?)", ("mira", original))
            legacy.execute("INSERT INTO ratings VALUES (?,?,?,?)", ("mira", str(uuid4()), "warm", 5))
        legacy.close()
        first = self.start_service()
        self.assertEqual(first.get("/api/settings").json()["character"], "yoruichi")
        window = {"width": 219.5, "height": 320.25, "x": -1280, "y": 45}
        self.assertEqual(first.put("/api/settings", json={"character": "storm"}).status_code, 422)
        saved = first.put("/api/settings", json={"character": "blair", "model": "fixture-vision",
                                                "overlay_scale": 1.25, "window": window}).json()
        self.assertEqual(saved["character"], "blair")
        self.assertEqual(saved["window"], window)
        self.assertEqual(self.sidecar.stop(), 0)
        backup = data / "profiles.sqlite3.v0.bak"
        snapshot = backup.read_bytes()
        with sqlite3.connect(backup) as old:
            self.assertEqual(old.execute("PRAGMA user_version").fetchone()[0], 0)
            self.assertEqual(old.execute("SELECT settings FROM profiles").fetchone()[0], original)
            self.assertEqual(old.execute("SELECT applied FROM ratings").fetchone()[0], 5)
        old.close()
        second = self.start_service()
        restored = second.get("/api/settings").json()
        old_route, restored_route = saved.pop("route"), restored.pop("route")
        self.assertEqual(restored, saved)
        self.assertNotEqual(restored_route.pop("connection_revision"), old_route.pop("connection_revision"))
        self.assertEqual(restored_route, old_route)
        profiles = second.get("/api/profiles").json()
        self.assertEqual([(p["id"], p["score"]) for p in profiles],
                         [("nika", 10), ("rin", 10), ("mira", 65), ("yoruichi", 10), ("blair", 10)])
        self.assertEqual(profiles[2]["name"], "Мира 0.2")
        self.assertEqual(profiles[2]["look"], "mira")
        self.assertEqual(backup.read_bytes(), snapshot)
        with sqlite3.connect(database) as upgraded:
            self.assertEqual(upgraded.execute("PRAGMA user_version").fetchone()[0], 6)
            self.assertEqual(upgraded.execute(
                "SELECT score, base_score FROM relationships WHERE character='mira'"
            ).fetchone(), (65, 65))
        upgraded.close()
