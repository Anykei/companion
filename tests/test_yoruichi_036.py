import asyncio
import json
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch
from uuid import uuid4

import httpx

import app
import local_chat
import profile_storage
import profiles
from persona_runtime import PersonaRuntime, VERIFY


DECISION = "Я сам выбрал обход и проверил, сколько потерял по времени."
OPTIONS = ("1. Иди напрямую, путь короче, но риск выше.\n"
           "2. Выбери обход, это займёт больше времени.\n"
           "Реши сам, какой риск тебе подходит.")


def appraisal_client(classifier):
    return httpx.AsyncClient(base_url="http://local.invalid/v1/", transport=httpx.MockTransport(classifier))


def verdict(evidence):
    result = json.dumps({"tag": "independence", "confidence": 0.97, "evidence": evidence})
    return httpx.Response(200, json={"choices": [{"message": {"content": result}}]})


class YoruichiRuntimeTests(IsolatedAsyncioTestCase):
    def setUp(self):
        path = self.enterContext(tempfile.TemporaryDirectory())
        self.home = Path(path)
        self.enterContext(patch.dict("os.environ", {"COMPANION_DATA_DIR": path, "COMPANION_AFFINITY_MODE": "shadow"}))
        self.person = app.character("yoruichi")
        self.runtime = PersonaRuntime()
        self.addAsyncCleanup(self.runtime.shutdown)
        self.thread = uuid4()

    def request(self, text, **fields):
        return app.Chat(character="yoruichi", model="test", thread_id=self.thread,
                        messages=[app.Message(role="user", content=text)], **fields)

    async def test_one_outcome_per_match_across_sources_and_retry(self):
        runtime = self.runtime
        current = await runtime.manage_match(self.person, self.thread, "current", None)
        first_id = current["match"]["id"]
        operation = uuid4()
        recorded = await runtime.report_scene(self.person, self.thread, operation, "loss", first_id)
        duplicate = await runtime.report_scene(self.person, self.thread, operation, "loss", first_id)
        typed = await runtime.prepare(self.person, uuid4(), self.request("Мы проиграли матч", mode="game"))
        await runtime.release(typed, "done", "")
        detector = await runtime.report_scene(self.person, self.thread, uuid4(), "loss", first_id)
        conflict = await runtime.report_scene(self.person, self.thread, uuid4(), "win", first_id)
        self.assertEqual([item["match_event"]["status"] for item in (recorded, duplicate, detector, conflict)],
                         ["recorded", "duplicate", "duplicate", "conflict"])
        self.assertEqual(typed.presentation["match_event"]["status"], "duplicate")
        self.assertEqual(len({item["match_event"]["event_id"] for item in (recorded, duplicate, detector, conflict)}), 1)
        self.assertAlmostEqual(conflict["mood"]["v"], -0.4, places=2)

        next_operation = uuid4()
        following = await runtime.manage_match(self.person, self.thread, "next", next_operation)
        repeated = await runtime.manage_match(self.person, self.thread, "next", next_operation)
        self.assertEqual(repeated["match"], following["match"])
        self.assertNotEqual(following["match"]["id"], first_id)
        late = await runtime.report_scene(self.person, self.thread, operation, "loss", first_id)
        self.assertEqual(late["match_event"]["status"], "duplicate")
        self.assertEqual(late["match"], following["match"])
        typed_first = await runtime.prepare(self.person, uuid4(), self.request("Мы проиграли матч", mode="game"))
        await runtime.release(typed_first, "done", "")
        self.assertEqual(typed_first.presentation["match_event"]["status"], "recorded")
        replay_after_restart = await PersonaRuntime().report_scene(self.person, self.thread, uuid4(), "loss")
        self.assertEqual(replay_after_restart["match_event"]["status"], "duplicate")
        self.assertEqual(replay_after_restart["match"], typed_first.presentation["match"])
        self.assertNotEqual(replay_after_restart["match"]["event_id"], recorded["match"]["event_id"])

    async def test_cancel_keeps_completed_advice_link(self):
        runtime = self.runtime
        advice = await runtime.prepare(self.person, uuid4(), self.request(VERIFY))
        self.assertTrue(await runtime.release(advice, "done", "Перепроверь все исходные цифры."))
        await runtime.launch_analysis(advice)
        question = self.request("Какие цифры лучше проверить сначала?", related_answer_id=advice.id)
        cancelled = await runtime.prepare(self.person, uuid4(), question)
        await runtime.release(cancelled, "cancelled", "")
        repeated = await runtime.prepare(self.person, uuid4(), question)
        self.assertEqual(repeated.related, advice.id)
        await runtime.release(repeated, "cancelled", "")
        await runtime.clear(self.person["id"], self.thread)
        with self.assertRaisesRegex(app.HTTPException, "новый вопрос"):
            await runtime.prepare(self.person, uuid4(), question)

    async def test_migration_backs_up_prior_profile_and_legacy_operation(self):
        database = self.home / "profiles.sqlite3"
        operation = uuid4()
        with closing(sqlite3.connect(database)) as db, db:
            profile_storage._migrate_legacy(db, profiles.PALETTES)
            profile_storage._migrate_companion(db)
            db.execute("PRAGMA user_version=3")
            epoch, _, _, _ = profile_storage.relationship(db, "yoruichi")
            db.execute("UPDATE relationships SET base_score=18, score=18 WHERE character='yoruichi'")
            db.execute("INSERT INTO profiles VALUES ('yoruichi', ?)", ('{"name":"Йоруичи QA"}',))
            profile_storage.remember_scene(db, "yoruichi", epoch, operation)
        initial = await self.runtime.report_scene(self.person, self.thread, operation, "win")
        self.assertEqual(initial["match_event"]["status"], "stale")
        self.assertEqual(initial["match"]["outcome"], None)
        expected = profiles.relationship_snapshot(self.person)
        self.assertEqual((expected.epoch, expected.score), (epoch, 18))
        self.assertEqual(profiles.read([self.person])[0]["name"], "Йоруичи QA")
        backup = self.home / "profiles.sqlite3.v3.bak"
        with closing(sqlite3.connect(backup)) as original:
            self.assertEqual(original.execute("PRAGMA user_version").fetchone()[0], 3)
            self.assertEqual(profile_storage.relationship(original, "yoruichi"), (epoch, 0, 18, 18))
            self.assertEqual(original.execute("SELECT source FROM companion_scenes").fetchone()[0], str(operation))
            self.assertIsNone(original.execute("SELECT 1 FROM sqlite_schema WHERE name='companion_matches'").fetchone())

    async def test_choice_advice_uses_a_verified_reply_and_only_one_style_hint(self):
        runtime = self.runtime
        asked = self.request("Помоги обсудить выбор маршрута.", discuss_choice=True)
        deceived = await runtime.prepare(self.person, uuid4(), asked)
        self.assertFalse(await runtime.release(deceived, "done", "Просто ответ: independence."))
        await runtime.launch_analysis(deceived)
        verified = await runtime.prepare(self.person, uuid4(), asked)
        self.assertTrue(await runtime.release(verified, "done", OPTIONS))
        await runtime.launch_analysis(verified)
        self.assertIsNotNone(verified.advice_task)
        self.assertNotEqual(deceived.advice_task, verified.advice_task)
        approval = profiles.Reaction(message_id=verified.id, thread_id=self.thread, feedback="like")
        first = await runtime.feedback(self.person, approval)
        repeated = await runtime.feedback(self.person, approval)
        self.assertEqual((first["score"], repeated["score"], first["affinity_mode"]), (10, 10, "shadow"))
        self.assertEqual(runtime.scene("yoruichi").arc.pending.focus, "independence")
        ordinary = await runtime.prepare(self.person, uuid4(), self.request("Что посоветуешь дальше?"))
        self.assertIn("Отклик на одобрение", ordinary.instruction)
        await runtime.release(ordinary, "done", "Составь короткий план.")
        await runtime.launch_analysis(ordinary)
        later = await runtime.prepare(self.person, uuid4(), self.request("Как уточнить условие?"))
        self.assertNotIn("Отклик на одобрение", later.instruction)
        await runtime.release(later, "cancelled", "")

    async def test_paused_appraisal_resumes_without_consuming_cooler_turn(self):
        runtime = self.runtime
        thread = self.thread
        await runtime.companion_memory(self.person, 0, "enable", None)
        started = asyncio.Event()
        gate = asyncio.Event()
        attempted = 0

        async def classify(request):
            nonlocal attempted
            attempted += 1
            self.assertEqual(json.loads(request.content)["messages"][-1]["content"], DECISION)
            started.set()
            await gate.wait()
            return verdict(DECISION)

        with patch.object(local_chat, "llm", lambda _: appraisal_client(classify)):
            original = await runtime.prepare(self.person, uuid4(), self.request(DECISION))
            await runtime.release(original, "done", "Что получилось?")
            await runtime.launch_analysis(original)
            await asyncio.wait_for(started.wait(), 2)
            approval = profiles.Reaction(message_id=original.id, thread_id=thread, feedback="cooler")
            self.assertEqual((await runtime.feedback(self.person, approval))["cooler_left"], 5)
            self.thread = uuid4()
            another = await runtime.prepare(self.person, uuid4(), self.request("Что попробовать дальше?"))
            self.assertEqual((await runtime.companion_state(self.person))["episodes"], [])
            gate.set()
            await runtime.release(another, "cancelled", "")
            await runtime.launch_analysis(another)
            job = runtime.scene("yoruichi").job
            self.assertIsNotNone(job)
            await asyncio.wait_for(job, 2)
        state = await runtime.companion_state(self.person)
        self.assertEqual([(item["id"], item["topic"]) for item in state["episodes"]], [(original.id, "choose")])
        self.assertEqual((await runtime.persona(self.person))["cooler_left"], 5)
        self.assertEqual(attempted, 2)

    async def test_choice_is_recorded_only_after_a_supported_action(self):
        async def classify(request):
            self.assertEqual(json.loads(request.content)["messages"][-1]["content"], DECISION)
            return verdict(DECISION)

        for mode, expected in (("shadow", 10), ("active", 12)):
            with self.subTest(mode=mode), patch.dict("os.environ", {"COMPANION_DATA_DIR": str(self.home / mode),
                                                                 "COMPANION_AFFINITY_MODE": mode}):
                runtime = PersonaRuntime()
                try:
                    choice = await runtime.prepare(self.person, uuid4(), self.request("Обсуди мой выбор.", discuss_choice=True))
                    self.assertTrue(await runtime.release(choice, "done", OPTIONS))
                    await runtime.launch_analysis(choice)
                    like = profiles.Reaction(message_id=choice.id, thread_id=self.thread, feedback="like")
                    self.assertEqual((await runtime.feedback(self.person, like))["score"], 10)
                    thanks = await runtime.prepare(self.person, uuid4(), self.request("Спасибо", related_answer_id=choice.id))
                    await runtime.release(thanks, "done", "Пожалуйста.")
                    await runtime.launch_analysis(thanks)
                    self.assertEqual(profiles.relationship_snapshot(self.person).score, 10)
                    self.assertEqual((await runtime.feedback(self.person, like))["score"], 10)
                    with patch.object(local_chat, "llm", lambda _: appraisal_client(classify)):
                        done = await runtime.prepare(self.person, uuid4(), self.request(DECISION, related_answer_id=choice.id))
                        await runtime.release(done, "done", "Теперь сравни результат с планом.")
                        await runtime.launch_analysis(done)
                        while job := runtime.scene("yoruichi").job:
                            await asyncio.wait_for(job, 2)
                    snapshot = profiles.relationship_snapshot(self.person)
                    self.assertEqual(snapshot.score, expected)
                    self.assertEqual((await runtime.companion_state(self.person))["episodes"], [])
                    with closing(sqlite3.connect(self.home / mode / "profiles.sqlite3")) as db:
                        saved = db.execute("SELECT tag, weight, applied FROM relationship_journal WHERE answer_id=?",
                                           (str(done.id),)).fetchone()
                    self.assertEqual(saved, ("independence", 2, expected - 10))
                    self.assertIsNotNone(profiles.relationship_invalidate(self.person, snapshot, done.id))
                    self.assertEqual(profiles.relationship_snapshot(self.person).score, 10)
                finally:
                    await runtime.shutdown()

    async def test_clearing_an_old_thread_discards_its_in_flight_appraisal(self):
        runtime = self.runtime
        await runtime.companion_memory(self.person, 0, "enable", None)
        started = asyncio.Event()
        cancelled = asyncio.Event()

        async def classify(_request):
            started.set()
            try:
                await asyncio.Future()
            finally:
                cancelled.set()

        with patch.object(local_chat, "llm", lambda _: appraisal_client(classify)):
            old = await runtime.prepare(self.person, uuid4(), self.request(DECISION, scenario="choose"))
            await runtime.release(old, "done", "Что получилось?")
            await runtime.launch_analysis(old)
            await asyncio.wait_for(started.wait(), 2)
            old_thread, self.thread = self.thread, uuid4()
            new = await runtime.prepare(self.person, uuid4(), self.request("Что сравним?"))
            await runtime.clear(self.person["id"], old_thread)
            await asyncio.wait_for(cancelled.wait(), 2)
            await runtime.release(new, "cancelled", "")
        self.assertEqual((await runtime.companion_state(self.person))["episodes"], [])
        self.assertFalse(profiles.relationship_seen(self.person, old.snapshot, old.id))
