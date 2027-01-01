"""Проверки контракта профилей в отдельной временной базе."""

import json
import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

import app
import profile_storage
import profiles
from persona.affinity import Entry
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

    def test_defaults(self):
        records = self.client.get(URL).json()
        ids = ["nika", "rin", "mira", "yoruichi", "blair"]
        self.assertEqual([p["id"] for p in records], ids)
        self.assertEqual([p["look"] for p in records], ["nika", "rin", "mira", "storm", "blair"])
        self.assertEqual([p["framing"] for p in records], ["torso"] * len(ids))
        self.assertEqual([p["style"] for p in records], ["classic", "casual", "fantasy", "casual", "classic"])
        self.assertEqual([p["score"] for p in records], [10] * len(ids))
        self.assertEqual([p["view"] for p in records], ["3d", "3d", "3d", "3d", "2d"])
        self.assertEqual(set(records[0]), set(
            "id name address tone detail notes hair eyes outfit style accessory motion "
            "view framing look score level stage auto romance show_score "
            "walk_auto walk_pinned walk_home walk_obstacles walk_weights overlay_touch overlay_drag "
            "pinned_anchor idle_activities idle_sleep overlay_attention desktop_initiative".split()))

    def test_walking_preferences_are_opt_in_and_partial_profile_updates_preserve_the_anchor(self):
        yoruichi = URL + "/yoruichi"
        initial = next(profile for profile in self.client.get(URL).json() if profile["id"] == "yoruichi")
        self.assertTrue(initial["desktop_initiative"])
        self.assertFalse(initial["walk_auto"])
        self.assertFalse(initial["walk_pinned"])
        self.assertIsNone(initial["walk_home"])
        self.assertIsNone(initial["pinned_anchor"])
        self.assertTrue(initial["idle_activities"])
        self.assertFalse(initial["idle_sleep"])
        self.assertFalse(initial["overlay_touch"])
        self.assertFalse(initial["overlay_attention"])
        self.assertTrue(initial["overlay_drag"])
        anchor = {"monitor": "DISPLAY2", "x": 241.5, "y": 625.0}
        pin = anchor | {"x": 361.5}
        obstacle = {"monitor": "DISPLAY2", "x": 380, "y": 340, "width": 190, "height": 210}
        changes = {"walk_auto": True, "walk_pinned": True, "walk_home": anchor,
                   "pinned_anchor": pin, "idle_activities": True, "overlay_attention": True,
                   "walk_obstacles": [obstacle], "overlay_touch": True, "walk_weights": {"walk": 35}}
        changed = self.client.put(yoruichi, json=changes)
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertEqual(changed.json()["walk_weights"], {"idle": 55, "activity": 25, "walk": 35})
        updated = self.client.put(yoruichi, json={"walk_weights": {"activity": 10}, "look": "yoruichi_cat"})
        self.assertEqual(updated.json()["walk_home"], anchor)
        self.assertEqual(updated.json()["pinned_anchor"], pin)
        self.assertTrue(updated.json()["idle_activities"])
        self.assertTrue(updated.json()["overlay_attention"])
        self.assertFalse(updated.json()["idle_sleep"])
        self.assertEqual(updated.json()["walk_obstacles"], [obstacle])
        self.assertEqual(updated.json()["walk_weights"], {"idle": 55, "activity": 10, "walk": 35})
        self.assertEqual(updated.json()["score"], initial["score"])
        for invalid in (
            {"walk_weights": {"idle": 0}}, {"walk_auto": "yes"}, {"overlay_attention": "yes"},
            {"desktop_initiative": "yes"},
            {"walk_home": anchor | {"y": -10}}, {"walk_obstacles": [obstacle | {"width": 0}]},
        ):
            self.assertEqual(self.client.put(yoruichi, json=invalid).status_code, 422)
        with closing(sqlite3.connect(Path(self.home) / "profiles.sqlite3")) as db:
            old_json, = db.execute("SELECT settings FROM profiles WHERE character='yoruichi'").fetchone()
            self.assertFalse(set(json.loads(old_json)) & profiles.WALK_FIELDS)
        with TestClient(app.app, base_url=BASE) as fresh:
            profiles_by_id = {profile["id"]: profile for profile in fresh.get(URL).json()}
            self.assertEqual(profiles_by_id["yoruichi"]["walk_home"], anchor)
            self.assertEqual(profiles_by_id["yoruichi"]["pinned_anchor"], pin)
            self.assertTrue(profiles_by_id["yoruichi"]["overlay_attention"])
            self.assertFalse(profiles_by_id["nika"]["overlay_attention"])
            self.assertIsNone(profiles_by_id["nika"]["walk_home"])

    def test_self_direction_pauses_existing_permissions_and_preserves_legacy_choices(self):
        yoruichi = URL + "/yoruichi"
        saved = self.client.put(yoruichi, json={
            "idle_activities": True, "walk_auto": False, "walk_weights": {"walk": 0},
        })
        self.assertEqual(saved.status_code, 200, saved.text)
        with closing(sqlite3.connect(Path(self.home) / "profiles.sqlite3")) as db, db:
            row, = db.execute("SELECT settings FROM walk_settings WHERE character='yoruichi'").fetchone()
            legacy = json.loads(row)
            del legacy["desktop_initiative"]
            db.execute("UPDATE walk_settings SET settings=? WHERE character='yoruichi'", (json.dumps(legacy),))

        profile = next(person for person in self.client.get(URL).json() if person["id"] == "yoruichi")
        self.assertTrue(profile["desktop_initiative"])
        self.assertTrue(profile["idle_activities"])
        self.assertFalse(profile["walk_auto"])
        self.assertEqual(profile["walk_weights"]["walk"], 0)
        for enabled in (False, True):
            update = self.client.put(yoruichi, json={"desktop_initiative": enabled})
            self.assertEqual(update.status_code, 200, update.text)
            profile = next(person for person in self.client.get(URL).json() if person["id"] == "yoruichi")
            self.assertIs(profile["desktop_initiative"], enabled)
            self.assertTrue(profile["idle_activities"])
            self.assertFalse(profile["walk_auto"])
            self.assertEqual(profile["walk_weights"]["walk"], 0)

    def test_self_direction_survives_first_look_change_and_legacy_drag_remains_ambiguous(self):
        yoruichi = URL + "/yoruichi"
        changed = self.client.put(yoruichi, json={"look": "storm"})
        self.assertTrue(changed.json()["desktop_initiative"])
        self.assertTrue(changed.json()["idle_activities"])
        with TestClient(app.app, base_url=BASE) as fresh:
            profile = next(person for person in fresh.get(URL).json() if person["id"] == "yoruichi")
            self.assertTrue(profile["desktop_initiative"])
            self.assertTrue(profile["idle_activities"])
        with closing(sqlite3.connect(Path(self.home) / "profiles.sqlite3")) as db, db:
            db.execute("UPDATE walk_settings SET settings=? WHERE character='yoruichi'",
                       (json.dumps({"overlay_drag": True}),))
        profile = next(person for person in self.client.get(URL).json() if person["id"] == "yoruichi")
        self.assertIsNone(profile["desktop_initiative"])
        self.assertFalse(profile["idle_activities"])
        self.assertTrue(profile["overlay_drag"])
        self.client.put(yoruichi, json={"desktop_initiative": False})
        with TestClient(app.app, base_url=BASE) as fresh:
            profile = next(person for person in fresh.get(URL).json() if person["id"] == "yoruichi")
            self.assertIs(profile["desktop_initiative"], False)
            self.assertFalse(profile["idle_activities"])

    def test_atelier_looks_belong_to_independent_profiles(self):
        roster = self.client.get("/api/characters").json()
        self.assertEqual([person["id"] for person in roster if person.get("selectable", True)], ["yoruichi"])
        self.assertEqual(
            {person["id"]: {look["id"]: look["animated"] for look in person["looks"]} for person in roster},
            {
                "nika": {"nika": True}, "rin": {"rin": True}, "mira": {"mira": True},
                "yoruichi": {"yoruichi": True, "storm": True, "yoruichi_cat": True},
                "blair": {"blair": True, "blair_cat": True},
            },
        )
        yoruichi = URL + "/yoruichi"
        blair = URL + "/blair"
        battle = self.client.put(yoruichi, json={"look": "storm", "name": "Йоруичи дома"}).json()
        self.assertEqual((battle["id"], battle["look"], battle["score"]), ("yoruichi", "storm", 10))
        self.assertEqual(self.client.put(yoruichi, json={"look": "blair_cat"}).status_code, 422)
        cat = self.client.put(yoruichi, json={"look": "yoruichi_cat", "framing": "full"}).json()
        self.assertEqual(self.client.put(yoruichi, json={"framing": "unknown"}).status_code, 422)
        blair_cat = self.client.put(blair, json={"look": "blair_cat", "view": "3d"}).json()
        self.assertEqual((cat["name"], cat["look"], cat["score"], cat["view"]),
                         ("Йоруичи дома", "yoruichi_cat", 10, "3d"))
        self.assertEqual((blair_cat["id"], blair_cat["look"], blair_cat["view"], blair_cat["score"]),
                         ("blair", "blair_cat", "2d", 10))
        with TestClient(app.app, base_url=BASE) as fresh:
            saved = {profile["id"]: profile for profile in fresh.get(URL).json()}
            self.assertEqual((saved["yoruichi"]["look"], saved["yoruichi"]["score"]), ("yoruichi_cat", 10))
            self.assertEqual(saved["yoruichi"]["framing"], "full")
            self.assertEqual((saved["blair"]["look"], saved["blair"]["score"]), ("blair_cat", 10))
        reset = self.client.delete(yoruichi).json()
        self.assertEqual((reset["look"], reset["score"]), ("storm", 10))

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
        p = self.put(name="  Наташа  ", address="Андрей", hair="#ff0033", auto=False, show_score=False)
        self.assertEqual(p["name"], "Наташа")
        self.assertEqual(self.put(style="fantasy")["hair"], "#ff0033")
        with TestClient(app.app, base_url=BASE) as fresh:
            changed = fresh.get(URL).json()
            self.assertEqual(changed[0]["address"], "Андрей")
            self.assertFalse(changed[0]["auto"])
            self.assertFalse(changed[0]["show_score"])
            self.assertEqual(changed[1:], original[1:])
        self.assertEqual(self.client.delete(NIKA).json(), original[0] | {"auto": False, "show_score": False})

    def test_stages_and_server_owned_fields(self):
        self.client.get(URL)
        path = Path(self.home) / "profiles.sqlite3"
        for score, index in [(0, 1), (19, 1), (20, 2), (39, 2), (40, 3), (59, 3),
                             (60, 4), (79, 4), (80, 5), (100, 5)]:
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("UPDATE relationships SET score=?, base_score=? WHERE character='nika'", (score, score))
            p = self.put(level=42, stage="Чужой этап", id="mira")
            self.assertEqual((p["id"], p["level"], p["stage"]),
                             ("nika", index, profiles.STAGES[index - 1]))
            self.assertEqual(p["score"], score)
        self.assertEqual(self.client.put(NIKA, json={"score": 100}).status_code, 422)

    def test_validation(self):
        for data in ({"score": 20}, {"name": "  "}, {"show_score": "false"},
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
                 notes="Люблю головоломки", romance=True)
        person = app.characters()[0]
        persona = profiles.persona_get(person)["persona"]
        persona["persona"] = "Первая фраза. Вторая фраза. Последняя фраза."
        profiles.persona_save(person, json.dumps(persona), 0)
        out = []

        def intercept(req):
            out.append(json.loads(req.content))
            return httpx.Response(200, text="data: [DONE]\n\n")

        model = app.app.state.model_provider
        with patch.object(app.provider, "llm", lambda _: httpx.AsyncClient(
                base_url="http://local.invalid/v1/", transport=httpx.MockTransport(intercept))), \
                patch.object(model, "models", new=AsyncMock(return_value=["demo"])), \
                patch.object(model, "vision", new=AsyncMock(return_value="supported")):
            r = self.client.post("/api/chat", json={"model": "demo", "character": "nika",
                "messages": [{"role": "user", "content": "private text"}],
                "images": [IMAGE], "images_confirmed": True})
            self.assertEqual(r.status_code, 200)
        instruction = out[0]["messages"][0]["content"]
        for value in ("Алиса", "Андрей", "Люблю головоломки", "спокойно",
                      "Первая фраза", "Вторая фраза", "Последняя фраза"):
            self.assertIn(value, instruction)
        self.assertNotIn("Ты Ника", instruction)
        self.assertEqual(self.client.get(URL).json()[0]["score"], 10)
        db = (Path(self.home) / "profiles.sqlite3").read_bytes()
        for value in (b"private text", IMAGE.split(",", 1)[1].encode()):
            self.assertNotIn(value, db)


class StorageTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {"COMPANION_DATA_DIR": str(self.home)}))
        self.database = self.home / "profiles.sqlite3"
        self.nika, _, self.mira, self.yoruichi, self.blair = app.characters()

    def seed_v1(self, score):
        with closing(sqlite3.connect(self.database)) as db, db:
            db.executescript("""
                CREATE TABLE profiles (character TEXT PRIMARY KEY, settings TEXT NOT NULL);
                CREATE TABLE ratings (character TEXT NOT NULL, message TEXT NOT NULL,
                    vote TEXT NOT NULL, applied INTEGER NOT NULL, PRIMARY KEY(character, message));
                CREATE TABLE app_settings (singleton INTEGER PRIMARY KEY, settings TEXT NOT NULL);
                PRAGMA user_version=1;
            """)
            db.execute("INSERT INTO profiles VALUES (?, ?)", ("nika", json.dumps({
                "name": "Свой профиль", "view": "2d", "score": score, "notes": "Локальные настройки",
            })))
            db.execute("INSERT INTO ratings VALUES ('nika', ?, 'warm', 5)", (str(uuid4()),))
            db.execute("INSERT INTO app_settings VALUES (1, ?)", (json.dumps({"character": "mira"}),))

    def record(self, snapshot, *, tag="precision", value=2, evidence="точный замер", apply=False,
               day=date(2027, 1, 1), answer_id=None, event_id=None):
        answer_id = answer_id or uuid4()
        entry = Entry(answer_id, day, tag, sha256(evidence.encode()).hexdigest(), value)
        return profiles.record_relationship(
            self.nika, snapshot, event_id=event_id or uuid4(), answer_id=answer_id,
            day=day, entry=entry, apply=apply,
        )

    def test_concurrent_v1_migration_keeps_balance_settings_and_a_backup(self):
        self.seed_v1(20)
        with ThreadPoolExecutor(max_workers=4) as threads:
            states = list(threads.map(profiles.relationship_snapshot, [self.nika] * 4))
        self.assertEqual(states, [states[0]] * 4)
        self.assertEqual((states[0].base_score, states[0].score), (20, 20))
        self.assertEqual(profiles.read_app_settings().character, "mira")
        nika = profiles.get(self.nika)
        self.assertEqual((nika["name"], nika["view"], nika["score"], nika["show_score"]),
                         ("Свой профиль", "2d", 20, True))
        self.assertEqual(profiles.get(self.mira)["score"], 10)
        backup, = self.home.glob("*.bak")
        self.assertEqual(backup.name, "profiles.sqlite3.v1.bak")
        with closing(sqlite3.connect(backup)) as old:
            self.assertEqual(old.execute("PRAGMA user_version").fetchone()[0], 1)
            self.assertEqual(old.execute("SELECT applied FROM ratings").fetchone()[0], 5)
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 6)
            self.assertNotIn("score", json.loads(db.execute("SELECT settings FROM profiles").fetchone()[0]))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM relationship_journal").fetchone()[0], 0)

    def test_invalid_legacy_balance_leaves_the_original_schema_intact(self):
        self.seed_v1("not a score")
        with self.assertRaises(sqlite3.DatabaseError):
            profiles.relationship_snapshot(self.nika)
        backup = self.home / "profiles.sqlite3.v1.bak"
        for path in (self.database, backup):
            with closing(sqlite3.connect(path)) as db:
                self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 1)
                self.assertEqual(db.execute("SELECT applied FROM ratings").fetchone()[0], 5)
                self.assertIsNone(db.execute(
                    "SELECT 1 FROM sqlite_schema WHERE name='relationships'"
                ).fetchone())

    def test_persona_validates_original_json_and_uses_compare_and_set(self):
        initial = profiles.persona_get(self.nika)
        value = initial["persona"] | {"persona": "Первая. Вторая. Последняя."}
        raw = json.dumps(value, ensure_ascii=False)
        for invalid in (raw.replace('{"schema": 1,', '{"schema": 1, "schema": 1,', 1),
                        json.dumps(value | {"id": "mira"}), " " * 16385):
            with self.assertRaises(ValueError):
                profiles.persona_save(self.nika, invalid, 0)
        self.assertEqual(profiles.persona_get(self.nika), initial)
        old_state = profiles.relationship_snapshot(self.nika)
        with ThreadPoolExecutor(max_workers=2) as threads:
            saves = [threads.submit(profiles.persona_save, self.nika, raw, 0) for _ in range(2)]
        results, conflicts = [], []
        for save in saves:
            try:
                results.append(save.result())
            except profiles.RevisionConflict as error:
                conflicts.append(error)
        self.assertEqual(results, [{"persona": value, "revision": 1}])
        self.assertEqual(len(conflicts), 1)
        self.assertIsNone(self.record(old_state))
        profile, persona, relationship = profiles.conversation_snapshot(self.nika)
        self.assertEqual((profile["score"], relationship.score), (10, 10))
        self.assertEqual(persona["revision"], relationship.persona_revision)
        self.assertEqual(persona["persona"], value)
        self.assertEqual(profiles.persona_reset(self.nika, 1), initial | {"revision": 2})

    def test_shadow_is_atomic_and_deduplicates_without_storing_evidence(self):
        snapshot = profiles.relationship_snapshot(self.nika)
        event, answer = uuid4(), uuid4()
        evidence = "проверил исходное измерение перед выводом"
        with ThreadPoolExecutor(max_workers=2) as threads:
            results = list(threads.map(lambda _: self.record(
                snapshot, event_id=event, answer_id=answer, evidence=evidence), range(2)))
        self.assertCountEqual(results, [snapshot, None])
        self.assertIsNone(self.record(snapshot, answer_id=answer))
        self.assertEqual(self.record(snapshot, evidence=evidence), snapshot)
        self.assertEqual(profiles.relationship_snapshot(self.nika), snapshot)
        self.assertTrue(profiles.relationship_seen(self.nika, snapshot, answer))
        self.assertFalse(profiles.relationship_seen(self.mira, snapshot, answer))
        with closing(sqlite3.connect(self.database)) as db:
            entries = db.execute("SELECT tag, weight, applied, shadow, digest FROM relationship_journal ORDER BY position")
            self.assertEqual(entries.fetchall(), [
                ("precision", 2, 0, 1, sha256(evidence.encode()).hexdigest()), (None, 0, 0, 1, None),
            ])
        self.assertNotIn(evidence.encode(), self.database.read_bytes())
        reset = profiles.relationship_reset(self.nika, snapshot.epoch, snapshot.revision)
        self.assertFalse(profiles.relationship_seen(self.nika, reset, answer))

    def test_active_limits_replay_and_reset_are_independent(self):
        first = uuid4()
        snapshot = profiles.relationship_snapshot(self.nika)
        snapshot = self.record(snapshot, answer_id=first, apply=True)
        self.assertEqual(snapshot.score, 12)
        snapshot = self.record(snapshot, evidence="повторила замер другим прибором", apply=True)
        self.assertEqual(snapshot.score, 12)
        snapshot = self.record(snapshot, tag="courage", evidence="приняла решение", apply=True)
        self.assertEqual(snapshot.score, 14)
        snapshot = self.record(snapshot, tag="care", evidence="защитила команду", apply=True)
        self.assertEqual(snapshot.score, 14)
        snapshot = self.record(snapshot, tag="contempt", value=-2, evidence="скрыла замечание", apply=True)
        self.assertEqual(snapshot.score, 12)
        snapshot = self.record(snapshot, tag="recklessness", value=-1, evidence="рискнула без проверки", apply=True)
        self.assertEqual(snapshot.score, 12)
        snapshot = self.record(snapshot, day=date(2027, 1, 1) + timedelta(days=1), tag="courage",
                               value=1, evidence="проверила новую гипотезу", apply=True)
        self.assertEqual(snapshot.score, 13)

        persona = profiles.persona_get(self.nika)["persona"]
        persona["persona"] = "Используй новый стиль."
        persona["values"]["precision"] = 1
        profiles.persona_save(self.nika, json.dumps(persona), 0)
        self.assertIsNone(profiles.relationship_invalidate(self.nika, snapshot, first))
        current = profiles.relationship_snapshot(self.nika)
        invalidated = profiles.relationship_invalidate(self.nika, current, first)
        self.assertEqual(invalidated.score, current.score)
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute(
                "SELECT weight, applied, invalidated FROM relationship_journal ORDER BY position LIMIT 2"
            ).fetchall(), [(2, 0, 1), (2, 2, 0)])
        self.assertEqual(self.record(invalidated, apply=True).score, invalidated.score)
        self.assertEqual(profiles.reset(self.nika)["score"], 13)
        current = profiles.relationship_snapshot(self.nika)
        self.assertEqual(current.epoch, snapshot.epoch)
        reset = profiles.relationship_reset(self.nika, current.epoch, current.revision)
        self.assertEqual((reset.base_score, reset.score), (10, 10))
        self.assertNotEqual(reset.epoch, current.epoch)
        self.assertEqual(reset.persona_revision, 1)
        self.assertIsNone(self.record(current, apply=True))
        with self.assertRaises(profiles.RevisionConflict):
            profiles.relationship_reset(self.nika, current.epoch, current.revision)

    def test_active_cas_and_automation_gate(self):
        self.seed_v1(99)
        snapshot = profiles.relationship_snapshot(self.nika)
        profiles.update(self.nika, profiles.Changes(auto=False))
        self.assertIsNone(self.record(snapshot, apply=True))
        paused = profiles.relationship_snapshot(self.nika)
        self.assertEqual(self.record(paused, apply=True).score, 99)
        profiles.update(self.nika, profiles.Changes(auto=True))
        snapshot = profiles.relationship_snapshot(self.nika)
        with ThreadPoolExecutor(max_workers=2) as threads:
            results = list(threads.map(lambda tag: self.record(
                snapshot, tag=tag, evidence=tag, apply=True), ["precision", "courage"]))
        self.assertEqual(sum(result is None for result in results), 1)
        self.assertEqual(profiles.relationship_snapshot(self.nika).score, 100)

    def test_v2_upgrade_retains_relationship_epoch_revisions_and_deduplication(self):
        prior = uuid4()
        with closing(sqlite3.connect(self.database)) as db, db:
            profile_storage._migrate_legacy(db, profiles.PALETTES)
            epoch, _, _, _ = profile_storage.relationship(db, "nika")
            db.execute("UPDATE relationships SET score=22, base_score=20, revision=7 WHERE character='nika'")
            db.execute("INSERT INTO personas VALUES ('nika', 5, NULL)")
            event = str(uuid4())
            db.execute("INSERT INTO relationship_seen VALUES ('nika', ?, ?, ?, NULL)",
                       (str(epoch), event, str(prior)))
            db.execute("""INSERT INTO relationship_journal
                (character, epoch, position, day, event_id, answer_id, rules_version,
                 tag, weight, applied, shadow) VALUES ('nika', ?, 1, '2027-01-03', ?, ?, 1, 'precision', 2, 2, 0)""",
                (str(epoch), event, str(prior)))
            db.execute("PRAGMA user_version=2")

        with ThreadPoolExecutor(max_workers=4) as threads:
            states = list(threads.map(profiles.relationship_snapshot, [self.nika] * 4))
        existing = states[0]
        self.assertEqual(states, [existing] * 4)
        self.assertEqual((existing.epoch, existing.base_score, existing.score,
                          existing.revision, existing.persona_revision), (epoch, 20, 22, 7, 5))
        self.assertTrue(profiles.relationship_seen(self.nika, existing, prior))
        memory = profiles.companion_settings(self.nika)
        self.assertEqual((memory["memory_enabled"], memory["revision"], memory["episodes"]), (False, 0, ()))
        backup, = self.home.glob("*.bak")
        self.assertEqual(backup.name, "profiles.sqlite3.v2.bak")
        with closing(sqlite3.connect(backup)) as old:
            self.assertEqual(old.execute("PRAGMA user_version").fetchone()[0], 2)
            self.assertEqual(profile_storage.relationship(old, "nika"), (epoch, 7, 20, 22))
        with closing(sqlite3.connect(self.database)) as current:
            journal = current.execute("SELECT rules_version, weight, applied FROM relationship_journal").fetchone()
            self.assertEqual(journal, (1, 2, 2))
        self.assertIsNone(self.complete(datetime(2027, 1, 2, 13, tzinfo=timezone.utc)))

    def complete(self, now, task=None, *, snapshot=None, evidence=None, apply=False, person=None,
                 mood="steady", tag="creativity", topic="improvise", weight=0):
        person = person or self.nika
        snapshot = snapshot or profiles.relationship_snapshot(person)
        answer = uuid4()
        entry = Entry(answer, now.date(), tag, sha256((evidence or str(answer)).encode()).hexdigest(), weight)
        return profiles.record_companion(person, snapshot, event_id=uuid4(), answer_id=answer, entry=entry,
                                         task=task or uuid4(), topic=topic, mood=mood, now=now, apply=apply)

    def test_memory_bonus_has_a_basis_and_correcting_it_keeps_the_later_episode(self):
        self.seed_v1(20)
        now = datetime(2027, 1, 1, 13, tzinfo=timezone.utc)
        profiles.companion_update(self.nika, 0, memory_enabled=True, now=now)
        first = self.complete(now, mood="focus", apply=True)
        self.assertEqual((first.snapshot.score, first.episode.feeling, first.pulse), (20, "relief", (0.45, 0.24)))
        repeat = self.complete(now + timedelta(minutes=5), apply=True)
        self.assertEqual((repeat.snapshot.score, repeat.episode, repeat.pulse), (20, None, None))
        tomorrow = now + timedelta(days=1)
        second = self.complete(tomorrow, apply=True)
        self.assertEqual(second.snapshot.score, 21)
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("""SELECT basis_answer_id, weight, applied FROM relationship_journal
                WHERE answer_id=?""", (str(second.episode.answer),)).fetchone(), (str(first.episode.answer), 1, 1))
        correct = profiles.companion_correct(self.nika, 1, first.episode.answer, now=tomorrow)
        self.assertEqual(profiles.relationship_snapshot(self.nika).score, 20)
        self.assertEqual(correct["episodes"], (second.episode,))
        self.assertEqual(correct["revoked"], (first.episode.answer,))
        self.assertIsNone(self.complete(tomorrow, snapshot=second.snapshot, apply=True))
        with self.assertRaises(profiles.RevisionConflict):
            profiles.companion_correct(self.nika, 1, first.episode.answer, now=tomorrow)

    def test_forget_preserves_score_and_daily_guard_after_restart(self):
        now = datetime(2027, 1, 1, 13, tzinfo=timezone.utc)
        profiles.companion_update(self.nika, 0, memory_enabled=True, now=now)
        first = self.complete(now, apply=True)
        tomorrow = now + timedelta(days=1)
        second = self.complete(tomorrow, apply=True)
        forgotten = profiles.companion_forget(self.nika, 1, answer_id=first.episode.answer, now=tomorrow)
        self.assertEqual(profiles.relationship_snapshot(self.nika).score, 11)
        self.assertEqual(forgotten["episodes"], (second.episode,))
        cleared = profiles.companion_forget(self.nika, 2, now=tomorrow)
        self.assertCountEqual(cleared["revoked"], [first.episode.answer, second.episode.answer])
        next_answer = self.complete(tomorrow, apply=True)
        self.assertEqual((next_answer.snapshot.score, next_answer.episode, next_answer.pulse), (11, None, None))
        self.assertEqual(profiles.companion_settings(self.nika, now=tomorrow)["episodes"], ())

    def test_paused_memory_invalidates_runs_but_match_outcome_only_counts_once_per_epoch(self):
        now = datetime(2027, 1, 1, 13, tzinfo=timezone.utc)
        enabled = profiles.companion_update(self.nika, 0, memory_enabled=True, now=now)
        original = profiles.relationship_snapshot(self.nika)
        paused = profiles.companion_update(self.nika, enabled["revision"], memory_enabled=False, now=now)
        self.assertIsNone(self.complete(now, snapshot=original))
        self.assertIsNone(self.complete(now).episode)
        unseen = uuid4()
        closed = profiles.relationship_snapshot(self.nika)
        with ThreadPoolExecutor(max_workers=3) as threads:
            results = list(threads.map(lambda _: profiles.companion_scene(self.nika, closed, unseen), range(3)))
        self.assertCountEqual(results, [True, False, False])
        other = profiles.relationship_snapshot(self.mira)
        self.assertTrue(profiles.companion_scene(self.mira, other, unseen))
        self.assertEqual(profiles.companion_settings(self.mira, now=now)["revision"], 0)
        reset = profiles.relationship_reset(self.nika, closed.epoch, closed.revision)
        self.assertGreater(reset.memory_revision, paused["revision"])
        self.assertFalse(profiles.companion_scene(self.nika, closed, unseen))
        self.assertTrue(profiles.companion_scene(self.nika, reset, unseen))

    def test_episode_retention_has_absolute_boundary_and_keeps_most_recent_24(self):
        start = datetime(2027, 1, 1, 13, tzinfo=timezone(timedelta(hours=3)))
        profiles.companion_update(self.nika, 0, memory_enabled=True, now=start)
        for day in range(25):
            self.complete(start + timedelta(days=day))
        last = start + timedelta(days=24)
        state = profiles.companion_settings(self.nika, now=last)
        self.assertEqual(len(state["episodes"]), 24)
        self.assertEqual(state["episodes"][0].at, start + timedelta(days=1))
        expired = profiles.companion_settings(self.nika, now=last + timedelta(days=30))
        self.assertEqual(expired["episodes"], ())
        self.assertEqual(profiles.relationship_snapshot(self.nika).score, 10)

    def test_same_task_and_newest_unfavored_episode_do_not_supply_a_bonus(self):
        now = datetime(2027, 1, 1, 13, tzinfo=timezone.utc)
        task = uuid4()
        state = profiles.companion_update(self.nika, 0, memory_enabled=True, now=now)
        first = self.complete(now, task, apply=True)
        self.assertTrue(first.episode.favorite)
        same = self.complete(now + timedelta(days=1), task, apply=True)
        self.assertEqual(same.snapshot.score, 10)
        later = now + timedelta(days=2)
        edited = dict(state["preferences"], likes=["compare"])
        saved = profiles.companion_update(self.nika, 1, preferences=edited, now=later)
        unfavored = self.complete(later, apply=True)
        self.assertFalse(unfavored.episode.favorite)
        later += timedelta(days=1)
        profiles.companion_update(self.nika, saved["revision"], preferences=state["preferences"], now=later)
        next_answer = self.complete(later, apply=True)
        self.assertEqual(next_answer.snapshot.score, 10)

    def test_shadow_creates_only_opted_in_confirmed_positive_episodes_and_preserves_score(self):
        now = datetime(2027, 1, 1, 13, tzinfo=timezone.utc)
        profiles.companion_update(self.nika, 0, memory_enabled=True, now=now)
        mismatched = self.complete(now, topic="choose")
        self.assertEqual((mismatched.episode, mismatched.pulse), (None, None))
        penalty = self.complete(now, tag="contempt", topic=None, weight=-2)
        self.assertEqual((penalty.episode, penalty.pulse, penalty.snapshot.score), (None, None, 10))
        first = self.complete(now, evidence="unique example")
        self.assertNotIn(b"unique example", self.database.read_bytes())
        tomorrow = now + timedelta(days=1)
        replay = self.complete(tomorrow, evidence="unique example")
        self.assertEqual((replay.episode, replay.pulse), (None, None))
        second = self.complete(tomorrow)
        self.assertEqual(second.snapshot.score, 10)
        with closing(sqlite3.connect(self.database)) as db:
            saved = db.execute("""SELECT weight, applied, shadow, basis_answer_id
                FROM relationship_journal WHERE answer_id=?""", (str(second.episode.answer),)).fetchone()
            self.assertEqual(saved, (1, 0, 1, str(first.episode.answer)))
        self.assertEqual(profiles.companion_settings(self.mira, now=tomorrow)["episodes"], ())


if __name__ == "__main__":
    unittest.main()
