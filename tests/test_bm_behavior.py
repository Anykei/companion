import asyncio
from time import monotonic
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch
from uuid import uuid4

from fastapi import HTTPException

import desktop_runtime
from model_scheduler import ModelScheduler


async def model_frames(*events):
    for event in events:
        yield event


class ModelSchedulerTests(IsolatedAsyncioTestCase):
    async def test_foreground_has_priority_over_unsent_appraisal(self):
        scheduler = ModelScheduler()
        order = []

        async def take(name, lease):
            async with lease:
                order.append(name)

        async with scheduler.background(deadline=monotonic() + 2):
            waiting = [asyncio.create_task(take("queued appraisal", scheduler.background(deadline=monotonic() + 2)))]
            await asyncio.sleep(0)
            waiting.append(asyncio.create_task(take("first chat", scheduler.foreground())))
            waiting.append(asyncio.create_task(take("second chat", scheduler.foreground())))
            await asyncio.sleep(0)
            self.assertEqual(order, [])
        await asyncio.wait_for(asyncio.gather(*waiting), 2)
        self.assertEqual(order, ["first chat", "second chat", "queued appraisal"])

    async def test_expired_or_cancelled_waiters_leave_the_executor_available(self):
        scheduler = ModelScheduler()

        async def use(lease):
            async with lease:
                return True

        async with scheduler.foreground():
            obsolete = asyncio.create_task(use(scheduler.background(deadline=monotonic())))
            cancelled = asyncio.create_task(use(scheduler.foreground()))
            await asyncio.sleep(0)
            cancelled.cancel()
            with self.assertRaises(TimeoutError):
                await obsolete
            with self.assertRaises(asyncio.CancelledError):
                await cancelled
        self.assertTrue(await asyncio.wait_for(use(scheduler.foreground()), 2))


class DesktopChatRetentionTests(IsolatedAsyncioTestCase):
    async def test_terminal_classification_does_not_depend_on_field_order(self):
        chats = desktop_runtime.DesktopChats()
        request = uuid4()
        session = chats.begin(request, "yoruichi")
        frames = [event async for event in chats.relay(session, model_frames(
            {"local": True, "done": True, "notice": "Тон изменён."},
            {"delta": "Поздний текст"},
        ))]
        self.assertEqual(frames, [{"local": True, "done": True, "notice": "Тон изменён."}])
        self.assertEqual(session.outcome, "done")
        self.assertTrue(chats.completed(request, "yoruichi"))
        self.assertFalse(chats.completed(request, "nika"))

        failed = chats.begin(uuid4(), "yoruichi")
        frames = [event async for event in chats.relay(failed, model_frames(
            {"delta": "Оборвано на"},
            {"done": True, "error": "Ответ был обрезан."},
        ))]
        self.assertEqual(frames, [{"delta": "Оборвано на"}, {"error": "Ответ был обрезан."}])
        self.assertEqual(failed.outcome, "error")
        self.assertFalse(chats.completed(failed.request_id, "yoruichi"))

    async def test_bounds_and_expiry_do_not_remove_live_sessions(self):
        now = 0
        chats = desktop_runtime.DesktopChats(clock=lambda: now)
        live = chats.begin(uuid4(), "yoruichi")
        with patch.object(desktop_runtime, "CHAT_HISTORY_LIMIT", 3):
            early = [uuid4() for _ in range(5)]
            finished = [uuid4() for _ in range(5)]
            for request in early:
                chats.cancel(request)
            for request in finished:
                chats.begin(request, "yoruichi").finish("done")
            self.assertEqual(list(chats._early_stops), early[-3:])
            self.assertEqual(list(chats._completed), finished[-3:])
            self.assertEqual(list(chats._sessions), [live.request_id])
            self.assertTrue(chats.completed(finished[-1], "yoruichi"))
            for duplicate in (live.request_id, finished[-1]):
                with self.assertRaises(HTTPException) as error:
                    chats.begin(duplicate, "yoruichi")
                self.assertEqual(error.exception.status_code, 409)

            cancelled = chats.begin(early[-1], "yoruichi")
            frames = [event async for event in chats.relay(cancelled, model_frames({"done": True}))]
            self.assertEqual(frames, [{"cancelled": True}])
            self.assertFalse(chats.completed(cancelled.request_id, "yoruichi"))
            chats.cancel(finished[-1])
            self.assertNotIn(finished[-1], chats._early_stops)

            now = desktop_runtime.EARLY_STOP_TTL
            self.assertFalse(chats.begin(early[-2], "yoruichi").stop.is_set())
            now = desktop_runtime.COMPLETED_CHAT_TTL
            self.assertFalse(chats.completed(finished[-1], "yoruichi"))
            self.assertEqual(len(chats._completed), 0)
            chats.cancel(live.request_id)
            self.assertTrue(live.stop.is_set())
