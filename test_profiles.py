"""Проверки контракта профилей в отдельной временной базе."""

import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

import app
from test_app import IMAGE

BASE = "http://127.0.0.1:8765"
URL = "/api/profiles"
NIKA = URL + "/nika"


class ProfileTests(unittest.TestCase):
    def setUp(self):
        self.home = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"COMPANION_DATA_DIR": self.home}))
        self.client = self.enterContext(TestClient(app.app, base_url=BASE))

    def put(self, **patch_data):
        r = self.client.put(NIKA, json=patch_data)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def vote(self, vote, message=None, route=NIKA):
        r = self.client.post(route + "/feedback",
                             json={"feedback": vote, "message_id": message or str(uuid4())})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["score"]

    def test_defaults(self):
        records = self.client.get(URL).json()
        ids = ["nika", "rin", "mira", "yoruichi", "blair"]
        self.assertEqual([p["id"] for p in records], ids)
        self.assertEqual([p["look"] for p in records], ids)
        self.assertEqual([p["style"] for p in records], ["classic", "casual", "fantasy", "casual", "classic"])
        self.assertEqual([p["score"] for p in records], [10] * len(ids))
        self.assertEqual([p["view"] for p in records], ["3d", "3d", "3d", "3d", "2d"])
        self.assertEqual(set(records[0]), set(
            "id name address tone detail notes hair eyes outfit style accessory motion "
            "view look score level stage auto romance".split()))

    def test_atelier_looks_belong_to_independent_profiles(self):
        roster = self.client.get("/api/characters").json()
        self.assertEqual(
            {person["id"]: {look["id"]: look["animated"] for look in person["looks"]} for person in roster},
            {
                "nika": {"nika": True}, "rin": {"rin": True}, "mira": {"mira": True},
                "yoruichi": {"yoruichi": True, "storm": True, "yoruichi_cat": False},
                "blair": {"blair": False, "blair_cat": False},
            },
        )
        yoruichi = URL + "/yoruichi"
        blair = URL + "/blair"
        reaction = str(uuid4())
        self.assertEqual(self.vote("warm", reaction, yoruichi), 15)
        battle = self.client.put(yoruichi, json={"look": "storm", "name": "Йоруичи дома"}).json()
        self.assertEqual((battle["id"], battle["look"], battle["score"]), ("yoruichi", "storm", 15))
        self.assertEqual(self.vote("warm", reaction, yoruichi), 15)
        self.assertEqual(self.client.put(yoruichi, json={"look": "blair_cat", "score": 0}).status_code, 422)
        cat = self.client.put(yoruichi, json={"look": "yoruichi_cat"}).json()
        blair_cat = self.client.put(blair, json={"look": "blair_cat", "view": "3d"}).json()
        self.assertEqual((cat["name"], cat["look"], cat["score"], cat["view"]),
                         ("Йоруичи дома", "yoruichi_cat", 15, "3d"))
        self.assertEqual((blair_cat["id"], blair_cat["look"], blair_cat["view"], blair_cat["score"]),
                         ("blair", "blair_cat", "2d", 10))
        self.assertEqual(self.vote("less", reaction, blair), 5)
        with TestClient(app.app, base_url=BASE) as fresh:
            saved = {profile["id"]: profile for profile in fresh.get(URL).json()}
            self.assertEqual((saved["yoruichi"]["look"], saved["yoruichi"]["score"]), ("yoruichi_cat", 15))
            self.assertEqual((saved["blair"]["look"], saved["blair"]["score"]), ("blair_cat", 5))
        reset = self.client.delete(yoruichi).json()
        self.assertEqual((reset["look"], reset["score"]), ("yoruichi", 10))

    def test_atelier_chat_uses_profile_ids_and_independent_instructions(self):
        self.client.put(URL + "/yoruichi", json={"look": "storm", "notes": "Мой запасной маршрут"})
        self.client.put(URL + "/blair", json={"look": "blair_cat", "notes": "Мои загадки"})
        instructions = []

        def intercept(req):
            instructions.append(json.loads(req.content)["messages"][0]["content"])
            return httpx.Response(200, text="data: [DONE]\n\n")

        with patch.object(app.provider, "llm", lambda _: httpx.AsyncClient(
                base_url="http://local.invalid/v1/", transport=httpx.MockTransport(intercept))):
            body = {"model": "demo", "messages": [{"role": "user", "content": "Подскажи следующий шаг"}]}
            for persona in ("yoruichi", "blair"):
                self.assertEqual(self.client.post("/api/chat", json=body | {"character": persona}).status_code, 200)
            self.assertEqual(self.client.post("/api/chat", json=body | {"character": "storm"}).status_code, 422)
        self.assertEqual(len(instructions), 2)
        self.assertIn("Мой запасной маршрут", instructions[0])
        self.assertNotIn("Мои загадки", instructions[0])
        self.assertIn("Мои загадки", instructions[1])
        self.assertNotIn("Мой запасной маршрут", instructions[1])

    def test_independent_persistent_profiles(self):
        original = self.client.get(URL).json()
        p = self.put(name="  Наташа  ", address="Андрей", hair="#ff0033", auto=False)
        self.assertEqual(p["name"], "Наташа")
        self.assertEqual(self.put(style="fantasy")["hair"], "#ff0033")
        with TestClient(app.app, base_url=BASE) as fresh:
            changed = fresh.get(URL).json()
            self.assertEqual(changed[0]["address"], "Андрей")
            self.assertFalse(changed[0]["auto"])
            self.assertEqual(changed[1:], original[1:])
        self.assertEqual(self.client.delete(NIKA).json(), original[0])

    def test_stages_and_server_owned_fields(self):
        for score, index in [(0, 1), (19, 1), (20, 2), (39, 2), (40, 3), (59, 3),
                             (60, 4), (79, 4), (80, 5), (100, 5)]:
            p = self.put(score=score, level=42, stage="Чужой этап", id="mira")
            self.assertEqual((p["id"], p["level"], p["stage"]),
                             ("nika", index, app.profiles.STAGES[index-1][0]))

    def test_repeat_change_and_undo(self):
        key = str(uuid4())
        self.assertEqual(self.vote("warm", key), 15)
        self.assertEqual(self.vote("warm", key), 15)
        self.assertEqual(self.vote("warm", key, URL + "/mira"), 15)
        self.assertEqual(self.vote("less", key), 5)
        self.assertEqual(self.vote("none", key), 10)
        self.assertEqual(self.vote("none", key), 10)
        self.assertEqual(self.client.get(URL).json()[2]["score"], 15)

    def test_clamping_and_manual_override(self):
        key = str(uuid4())
        self.put(score=98)
        self.assertEqual(self.vote("warm", key), 100)
        self.assertEqual(self.vote("none", key), 98)
        self.put(score=2)
        self.assertEqual(self.vote("less", key), 0)
        self.assertEqual(self.vote("none", key), 2)
        self.assertEqual(self.vote("warm", key), 7)
        self.put(auto=False)
        self.assertEqual(self.vote("less", key), 7)
        self.put(auto=True)
        self.assertEqual(self.vote("none", key), 2)
        self.vote("warm", key)
        self.put(score=64)
        self.assertEqual(self.vote("none", key), 64)
        self.vote("warm", key)
        self.client.delete(NIKA)
        self.assertEqual(self.vote("none", key), 10)

    def test_validation(self):
        for data in ({"score": 101}, {"score": -1}, {"score": True}, {"name": "  "},
                     {"name": "a"*25}, {"address": "x"*37}, {"notes": "x"*401},
                     {"auto": "False"}, {"hair": "red"}, {"eyes": "#000"},
                     {"notes": None}, {"romance": 1}, {"custom": "abc"}):
            self.assertEqual(self.client.put(NIKA, json=data).status_code, 422, data)
        self.assertEqual(self.client.put(URL + "/a", json={}).status_code, 404)
        self.assertEqual(self.client.post(NIKA+"/feedback",
                         json={"message_id": "a", "feedback": "warm"}).status_code, 422)
        self.assertEqual(self.client.delete(NIKA, headers={"Origin": "https://example.net"}).status_code, 403)

    def test_instruction_and_data_minimization(self):
        self.put(name="Алиса", address="Андрей", tone="calm", detail="long",
                 notes="Люблю головоломки", romance=True, score=59)
        person = app.characters()[0]
        self.assertIn("платонический", app.profiles.instructions(person))
        self.put(score=60, romance=False)
        self.assertIn("платонический", app.profiles.instructions(person))
        self.put(romance=True)
        out = []

        def intercept(req):
            out.append(json.loads(req.content))
            return httpx.Response(200, text="data: [DONE]\n\n")

        with patch.object(app.provider, "llm", lambda _: httpx.AsyncClient(
                base_url="http://local.invalid/v1/", transport=httpx.MockTransport(intercept))):
            r = self.client.post("/api/chat", json={"model": "demo", "character": "nika",
                "messages": [{"role": "user", "content": "private text"}],
                "images": [IMAGE]})
            self.assertEqual(r.status_code, 200)
        instruction = out[0]["messages"][0]["content"]
        for value in ("Алиса", "Андрей", "Люблю головоломки", "Доверие",
                      "романтический", "спокойно", "подробное"):
            self.assertIn(value, instruction)
        self.assertNotIn("Ты Ника", instruction)
        self.assertEqual(self.client.get(URL).json()[0]["score"], 60)
        db = (Path(self.home) / "profiles.sqlite3").read_bytes()
        for value in (b"private text", IMAGE.split(",", 1)[1].encode()):
            self.assertNotIn(value, db)


if __name__ == "__main__":
    unittest.main()
