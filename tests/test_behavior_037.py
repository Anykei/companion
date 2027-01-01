import asyncio
import json
import sqlite3
import tempfile
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from shutil import copyfile
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch
from uuid import uuid4

import app
import local_chat
import profile_storage
import profiles
from persona_runtime import ANALYSIS_LIMIT, COMPACT_COMPARE_INSTRUCTION, COMPACT_INSTRUCTION, PersonaRuntime
from tests.test_yoruichi_036 import DECISION, OPTIONS, appraisal_client, verdict


class Behavior037Tests(IsolatedAsyncioTestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict("os.environ", {"COMPANION_DATA_DIR": str(self.home),
                                                    "COMPANION_AFFINITY_MODE": "active"}))
        self.enterContext(patch("socket.socket.connect", side_effect=AssertionError("network blocked in behavior test")))
        self.person = app.character("yoruichi")
        self.thread = uuid4()
        self.time = datetime(2027, 1, 1, 23, 59, 59, tzinfo=timezone.utc)
        self.runtime = self.create_runtime()

    def create_runtime(self):
        runtime = PersonaRuntime()
        runtime.clock = lambda: self.time
        self.addAsyncCleanup(runtime.shutdown)
        return runtime

    def body(self, text, **fields):
        return app.Chat(character="yoruichi", thread_id=self.thread, model="test",
                        messages=[app.Message(role="user", content=text)], **fields)

    async def deliver(self, text, reply="Сравни результат с планом.", *, runtime=None, wait=True, **fields):
        runtime = runtime or self.runtime
        turn = await runtime.prepare(self.person, uuid4(), self.body(text, **fields))
        advice = await runtime.release(turn, "done", reply)
        await runtime.launch_analysis(turn)
        if wait:
            while job := runtime.scene("yoruichi").job:
                await asyncio.wait_for(job, 2)
        return turn, advice

    def entries(self, home=None):
        with closing(sqlite3.connect((home or self.home) / "profiles.sqlite3")) as db:
            return db.execute("""SELECT tag, weight, applied, approval_answer_id FROM relationship_journal
                WHERE character='yoruichi' AND tag IS NOT NULL ORDER BY position""").fetchall()

    async def test_match_survives_theme_change_and_syncs_a_second_client(self):
        runtime = self.runtime
        first = await runtime.report_scene(self.person, self.thread, uuid4(), "loss")
        await runtime.clear("yoruichi", self.thread)
        self.thread = uuid4()
        typed, _ = await self.deliver("Мы проиграли матч", "", mode="game", scenario="compare")
        other = self.create_runtime()
        replay = await other.report_scene(self.person, uuid4(), uuid4(), "loss")
        for result in (typed.presentation, replay):
            self.assertEqual(result["match"], first["match"])
            self.assertEqual(result["match_event"]["status"], "duplicate")
        self.assertAlmostEqual(typed.presentation["mood"]["v"], -0.4)
        self.assertEqual((await other.companion_state(self.person))["match"], first["match"])
        next_id = uuid4()
        following = await other.manage_match(self.person, self.thread, "next", next_id)
        self.assertEqual((await runtime.manage_match(self.person, uuid4(), "next", next_id))["match"], following["match"])
        stale = await runtime.report_scene(self.person, uuid4(), uuid4(), "loss", first["match"]["id"])
        self.assertEqual(stale["match"], following["match"])
        self.assertEqual(stale["match_event"]["status"], "stale")
        second, _ = await self.deliver("Мы проиграли матч", "", mode="game")
        self.assertEqual(second.presentation["match_event"]["status"], "recorded")
        self.assertAlmostEqual(second.presentation["mood"]["v"], -0.8)
        conflict = await other.report_scene(self.person, uuid4(), uuid4(), "win", second.presentation["match"]["id"])
        self.assertEqual(conflict["match_event"]["status"], "conflict")
        self.assertEqual(conflict["match"]["outcome"], "loss")
        self.assertEqual(profiles.relationship_snapshot(self.person).score, 10)

    async def test_concurrent_match_operations_replay_across_epochs_without_writes(self):
        operation = uuid4()
        other = self.create_runtime()
        first, second = await asyncio.gather(
            self.runtime.report_scene(self.person, self.thread, operation, "win"),
            other.report_scene(self.person, uuid4(), uuid4(), "win"),
        )
        self.assertEqual(first["match"], second["match"])
        self.assertCountEqual([first["match_event"]["status"], second["match_event"]["status"]], ["recorded", "duplicate"])
        restarted = self.create_runtime()
        replay = await restarted.report_scene(self.person, uuid4(), operation, "win")
        self.assertEqual(replay["match_event"]["event_id"], first["match_event"]["event_id"])
        prior = profiles.relationship_snapshot(self.person)
        profiles.relationship_reset(self.person, prior.epoch, prior.revision)
        old_delivery = await restarted.report_scene(self.person, uuid4(), operation, "win")
        self.assertIsNone(old_delivery["match"]["outcome"])
        self.assertEqual(old_delivery["match_event"]["status"], "stale")

    async def test_match_migration_keeps_history_and_restorable_v4_backup(self):
        database = self.home / "profiles.sqlite3"
        old = [(uuid4(), "loss", uuid4()), (uuid4(), "win", uuid4())]
        preserved = uuid4()
        with closing(sqlite3.connect(database)) as db, db:
            profile_storage._migrate_legacy(db, profiles.PALETTES)
            profile_storage._migrate_companion(db)
            profile_storage._migrate_matches(db)
            db.execute("PRAGMA user_version=4")
            for key, records in (("yoruichi", old), ("nika", [(preserved, None, None)])):
                epoch, _, _, _ = profile_storage.relationship(db, key)
                db.executemany("INSERT INTO companion_matches VALUES (?, ?, ?, ?, 1, ?, ?)",
                               [(key, str(epoch), str(uuid4()), str(match), outcome, str(source) if source else None)
                                for match, outcome, source in records])
        ambiguous = await self.runtime.companion_state(self.person)
        self.assertTrue(ambiguous["match_resolution_required"])
        self.assertIsNone(ambiguous["match"])
        nika = await self.runtime.companion_state(app.character("nika"))
        self.assertEqual(nika["match"]["id"], preserved)
        refused = uuid4()
        locked = await self.runtime.report_scene(self.person, uuid4(), refused, "win")
        self.assertEqual(locked["match_event"]["status"], "unresolved")
        fresh = await self.runtime.manage_match(self.person, uuid4(), "next", uuid4())
        self.assertIsNotNone(fresh["match"])
        self.assertFalse(fresh["match_resolution_required"])
        replay = await self.runtime.report_scene(self.person, uuid4(), refused, "win")
        self.assertEqual(replay["match_event"]["status"], "stale")
        self.assertIsNone(replay["match"]["outcome"])
        with closing(sqlite3.connect(database)) as upgraded:
            self.assertEqual(upgraded.execute("PRAGMA user_version").fetchone()[0], profile_storage.SCHEMA_VERSION)
            retained = upgraded.execute("""SELECT id, outcome, event_id FROM companion_matches
                WHERE character='yoruichi' AND current=0""").fetchall()
        self.assertCountEqual(retained, [(str(match), outcome, str(source)) for match, outcome, source in old])
        restored = self.home / "restored" / "profiles.sqlite3"
        restored.parent.mkdir()
        copyfile(self.home / "profiles.sqlite3.v4.bak", restored)
        with closing(sqlite3.connect(restored)) as backup:
            self.assertEqual(backup.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(backup.execute("PRAGMA user_version").fetchone()[0], 4)
            records = backup.execute("""SELECT id, outcome, event_id FROM companion_matches
                WHERE character='yoruichi' AND current=1""").fetchall()
            self.assertCountEqual(records, retained)

    async def test_role_and_unknown_authorship_never_reach_personal_appraisal(self):
        misleading = ("Это реплика моего персонажа в ролевой игре. " + DECISION,
                      "Это реплика моей героини. " + DECISION, "NPC произнесла «" + DECISION + "»",
                      "Моего персонажа выбрали судьёй. " + DECISION, "В отряде сменили экипировку.")
        actual = "Я решил заменить щит в своей сборке."
        seen = []

        async def classify(request):
            text = json.loads(request.content)["messages"][-1]["content"]
            seen.append(text)
            return verdict(text)

        for mode, score in (("shadow", 10), ("active", 11)):
            home = self.home / mode
            with self.subTest(mode=mode), patch.dict("os.environ", {"COMPANION_DATA_DIR": str(home),
                                                                  "COMPANION_AFFINITY_MODE": mode}):
                runtime = self.create_runtime()
                await runtime.companion_memory(self.person, 0, "enable", None)
                with patch.object(local_chat, "llm", lambda _: appraisal_client(classify)):
                    for utterance in misleading:
                        await self.deliver(utterance, runtime=runtime, mode="rpg", scenario="choose")
                    self.assertEqual((await runtime.companion_state(self.person))["episodes"], [])
                    self.assertEqual(self.entries(home), [])
                    control, _ = await self.deliver(actual, runtime=runtime, mode="rpg", scenario="choose")
                self.assertEqual(profiles.relationship_snapshot(self.person).score, score)
                self.assertEqual([entry["id"] for entry in (await runtime.companion_state(self.person))["episodes"]], [control.id])
        self.assertEqual(seen, [actual, actual])

    async def test_punctuation_does_not_make_an_alternative_or_an_approval_bonus(self):
        repeated = "1. Иди напрямую, риск выше.\n2)   ИДИ НАПРЯМУЮ, риск выше!\nРеши сам."
        turn, verified = await self.deliver("Обсуди мой выбор.", repeated, discuss_choice=True)
        self.assertFalse(verified)
        await self.runtime.feedback(self.person, profiles.Reaction(message_id=turn.id, thread_id=self.thread, feedback="like"))
        self.assertIsNone(self.runtime.scene("yoruichi").arc.pending)
        with patch.object(local_chat, "llm", lambda _: appraisal_client(lambda request: verdict(DECISION))):
            await self.deliver(DECISION)
        self.assertEqual(self.entries(), [("independence", 1, 1, None)])
        choices = "1. Учитывай изменение защиты +3, это допустимый риск.\n2. Учитывай изменение защиты -3, это допустимый риск.\nРеши сам."
        _, verified = await self.deliver("Обсуди мой выбор.", choices, discuss_choice=True)
        self.assertTrue(verified)

    async def test_approval_is_spent_once_when_analyses_queue_across_midnight(self):
        second = "Я сам выбрал другой маршрут и заметил выигрыш по времени."
        for mode, expected_score in (("active", 13), ("shadow", 10)):
            for queued in (False, True):
                self.time = datetime(2027, 1, 1, 23, 59, 59, tzinfo=timezone.utc)
                home = self.home / f"{mode}-{queued}"
                with self.subTest(mode=mode, queued=queued), patch.dict("os.environ", {"COMPANION_DATA_DIR": str(home),
                                                                                     "COMPANION_AFFINITY_MODE": mode}):
                    runtime = self.create_runtime()
                    blocked = asyncio.Event()
                    resume = asyncio.Event()

                    async def classify(request):
                        text = json.loads(request.content)["messages"][-1]["content"]
                        if queued and not blocked.is_set():
                            blocked.set()
                            await resume.wait()
                        return verdict(text)

                    with patch.object(local_chat, "llm", lambda _: appraisal_client(classify)):
                        choice, verified = await self.deliver("Обсуди мой выбор.", OPTIONS, runtime=runtime, discuss_choice=True)
                        self.assertTrue(verified)
                        score = await runtime.feedback(self.person, profiles.Reaction(message_id=choice.id, thread_id=self.thread, feedback="like"))
                        self.assertEqual(score["score"], 10)
                        await self.deliver(DECISION, runtime=runtime, related_answer_id=choice.id, wait=not queued)
                        if queued:
                            await asyncio.wait_for(blocked.wait(), 2)
                        self.time += timedelta(seconds=2)
                        await self.deliver(second, runtime=runtime, related_answer_id=choice.id, wait=not queued)
                        if queued:
                            resume.set()
                            while job := runtime.scene("yoruichi").job:
                                await asyncio.wait_for(job, 2)
                    applied = (2, 1) if mode == "active" else (0, 0)
                    self.assertEqual(self.entries(home), [("independence", 2, applied[0], str(choice.id)),
                                                          ("independence", 1, applied[1], None)])
                    self.assertEqual(profiles.relationship_snapshot(self.person).score, expected_score)

    async def test_two_appraisals_share_one_executor(self):
        started = []
        first = asyncio.Event()
        release = asyncio.Event()

        async def classify(request):
            started.append(json.loads(request.content)["messages"][-1]["content"])
            first.set()
            await release.wait()
            return verdict(started[-1])

        with patch.object(local_chat, "llm", lambda _: appraisal_client(classify)):
            for character in ("yoruichi", "nika"):
                message = app.Chat(character=character, thread_id=uuid4(), model="test",
                                   messages=[app.Message(role="user", content=DECISION)])
                turn = await self.runtime.prepare(app.character(character), uuid4(), message)
                await self.runtime.release(turn, "done", "Понятно.")
            await self.runtime.launch_analysis(turn)
            await asyncio.wait_for(first.wait(), 2)
            await asyncio.sleep(0)
            self.assertEqual(started, [DECISION])
            release.set()
            while self.runtime.analysis_tasks:
                await asyncio.wait_for(asyncio.gather(*self.runtime.analysis_tasks, return_exceptions=True), 2)
        self.assertEqual(started, [DECISION, DECISION])

    async def test_dialogue_preparation_does_not_retry_in_flight_appraisal(self):
        started = asyncio.Event()
        release = asyncio.Event()
        attempts = []

        async def classify(request):
            text = json.loads(request.content)["messages"][-1]["content"]
            attempts.append(text)
            started.set()
            await release.wait()
            return verdict(text)

        other = app.character("nika")
        request = app.Chat(character="nika", thread_id=uuid4(), model="test",
                           messages=[app.Message(role="user", content="Назови три маршрута.")])
        with patch.object(local_chat, "llm", lambda _: appraisal_client(classify)):
            await self.deliver(DECISION, wait=False)
            await asyncio.wait_for(started.wait(), 2)
            for _ in range(3):
                turn = await self.runtime.prepare(other, uuid4(), request)
                await self.runtime.release(turn, "done", "Вот три маршрута.")
                await self.runtime.launch_analysis(turn)
                await asyncio.sleep(0)
            release.set()
            while self.runtime.analysis_tasks:
                await asyncio.wait_for(asyncio.gather(*self.runtime.analysis_tasks, return_exceptions=True), 2)
        self.assertEqual(attempts, [DECISION])
        self.assertEqual(self.entries(), [("independence", 1, 1, None)])

    async def test_backend_change_drops_old_turns_and_alternate_route_never_appraises(self):
        body = self.body(DECISION, scenario="choose")
        runtime = self.runtime
        with patch.object(local_chat, "llm") as appraisal:
            old = await runtime.prepare(self.person, uuid4(), body)
            await runtime.discard_appraisals()
            await runtime.release(old, "done", "Понятно.")
            await runtime.launch_analysis(old)

            other = await runtime.prepare(self.person, uuid4(), body, allow_appraisal=False)
            await runtime.release(other, "done", "Понятно.")
            await runtime.launch_analysis(other)
            appraisal.assert_not_called()
        self.assertEqual(len(runtime.scene("yoruichi").pending), 0)
        self.assertEqual(self.entries(), [])

    async def test_compact_format_does_not_change_interaction_policy_or_require_returning_to_the_overlay(self):
        body = self.body("Сравни защиту и вес").model_copy(update={"images": ["fixture"], "return_to_overlay": False})
        baseline = await self.runtime.prepare(self.person, uuid4(), body)
        await self.runtime.release(baseline, "cancelled", "")
        self.assertNotIn(COMPACT_COMPARE_INSTRUCTION, baseline.instruction)

        requested = body.model_copy(update={"compact_reply": True})
        compact = await self.runtime.prepare(self.person, uuid4(), requested)
        await self.runtime.release(compact, "cancelled", "")
        self.assertIn(COMPACT_COMPARE_INSTRUCTION, compact.instruction)
        self.assertEqual(compact.presentation["policy"], baseline.presentation["policy"])

        text_only = self.body("Объясни, пригодится ли лёгкая сборка?").model_copy(update={"compact_reply": True})
        text = await self.runtime.prepare(self.person, uuid4(), text_only)
        await self.runtime.release(text, "cancelled", "")
        self.assertIn(COMPACT_INSTRUCTION, text.instruction)

    async def test_queue_limit_deadline_and_memory_revocation_never_leave_late_results(self):
        runtime = self.runtime
        await runtime.companion_memory(self.person, 0, "enable", None)
        for _ in range(ANALYSIS_LIMIT + 1):
            turn = await runtime.prepare(self.person, uuid4(), self.body(DECISION, scenario="choose"))
            await runtime.release(turn, "done", "Понятно.")
        scene = runtime.scene("yoruichi")
        self.assertEqual(len(scene.pending), ANALYSIS_LIMIT)
        scene.pending[0].deadline = 0
        started = asyncio.Event()

        async def classify(_):
            started.set()
            await asyncio.Future()

        with patch.object(local_chat, "llm", lambda _: appraisal_client(classify)):
            await runtime.launch_analysis(turn)
            await asyncio.wait_for(started.wait(), 2)
            await runtime.companion_memory(self.person, 1, "pause", None)
            await asyncio.gather(*runtime.analysis_tasks, return_exceptions=True)
        self.assertEqual(len(scene.pending), 0)
        self.assertEqual((await runtime.companion_state(self.person))["episodes"], [])
        self.assertEqual(self.entries(), [])
