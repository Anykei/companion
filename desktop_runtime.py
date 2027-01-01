"""Private desktop transport and sidecar lifecycle."""

import asyncio
import json
import os
import re
import socket
import sys
import threading
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass, field
from time import monotonic
from uuid import UUID

import anyio
import uvicorn
from fastapi import HTTPException
from fastapi.responses import StreamingResponse

from local_chat import line

TOKEN_FORMAT = re.compile(r"[A-Za-z0-9_-]{32,128}")
CHAT_HISTORY_LIMIT = 1024
COMPLETED_CHAT_TTL = 30 * 60
EARLY_STOP_TTL = 60


class ChatResponse(StreamingResponse):
    def __init__(self, source, on_close=None):
        super().__init__(source, media_type="application/x-ndjson")
        self.on_close = on_close

    async def __call__(self, _scope, receive, send):
        try:
            async with anyio.create_task_group() as tasks:
                async def stream():
                    try:
                        await self.stream_response(send)
                    except OSError:
                        pass
                    finally:
                        tasks.cancel_scope.cancel()

                # Waiting for a send error alone leaves an idle upstream stream open.
                tasks.start_soon(stream)
                await self.listen_for_disconnect(receive)
                tasks.cancel_scope.cancel()
        finally:
            with anyio.CancelScope(shield=True):
                try:
                    await self.body_iterator.aclose()
                finally:
                    if self.on_close is not None:
                        await self.on_close()


@dataclass
class ChatSession:
    request_id: UUID
    character: str
    on_finish: Callable = field(repr=False)
    stop: asyncio.Event = field(default_factory=asyncio.Event)
    outcome: str | None = None

    def finish(self, outcome):
        if self.outcome is None:
            self.outcome = outcome
            self.on_finish(self)

    def close(self):
        self.finish("cancelled")


class DesktopChats:
    def __init__(self, *, clock=monotonic):
        self._clock = clock
        self._sessions: dict[UUID, ChatSession] = {}
        self._completed: OrderedDict[UUID, tuple[float, str, str]] = OrderedDict()
        self._early_stops: OrderedDict[UUID, float] = OrderedDict()

    def _prune(self, now):
        while self._completed and next(iter(self._completed.values()))[0] <= now:
            self._completed.popitem(last=False)
        while self._early_stops and next(iter(self._early_stops.values())) <= now:
            self._early_stops.popitem(last=False)

    def _remember_completed(self, session):
        del self._sessions[session.request_id]
        now = self._clock()
        self._prune(now)
        self._completed[session.request_id] = (
            now + COMPLETED_CHAT_TTL, session.character, session.outcome,
        )
        if len(self._completed) > CHAT_HISTORY_LIMIT:
            self._completed.popitem(last=False)

    def begin(self, request_id, character):
        self._prune(self._clock())
        if request_id in self._sessions or request_id in self._completed:
            raise HTTPException(409, "Этот запрос уже запускался. Для повтора создай новый запрос.")
        session = ChatSession(request_id, character, self._remember_completed)
        self._sessions[request_id] = session
        if self._early_stops.pop(request_id, None) is not None:
            session.stop.set()
        return session

    def cancel(self, request_id):
        now = self._clock()
        self._prune(now)
        session = self._sessions.get(request_id)
        if session is not None:
            session.stop.set()
        elif request_id not in self._completed:
            self._early_stops.setdefault(request_id, now + EARLY_STOP_TTL)
            if len(self._early_stops) > CHAT_HISTORY_LIMIT:
                self._early_stops.popitem(last=False)

    def completed(self, request_id, character):
        self._prune(self._clock())
        entry = self._completed.get(request_id)
        return entry is not None and entry[1:] == (character, "done")

    async def relay(self, session, source):
        wait_for_stop = asyncio.create_task(session.stop.wait())
        next_event = None
        terminal = None
        outcome = "cancelled"
        try:
            while not session.stop.is_set():
                next_event = asyncio.create_task(anext(source, None))
                await asyncio.wait((wait_for_stop, next_event), return_when=asyncio.FIRST_COMPLETED)
                if session.stop.is_set():
                    break
                event = next_event.result()
                next_event = None
                if event is None:
                    terminal = {"error": "Связь с моделью прервалась."}
                    outcome = "error"
                    break
                if "error" in event:
                    terminal = {"error": event["error"]}
                    if event.get("incomplete"):
                        terminal["incomplete"] = True
                    outcome = "error"
                    break
                if event.get("cancelled"):
                    terminal = {"cancelled": True}
                    break
                if event.get("done"):
                    terminal = event
                    outcome = "done"
                    break
                if "delta" in event:
                    yield {"delta": event["delta"]}
        finally:
            with anyio.CancelScope(shield=True):
                tasks = [task for task in (wait_for_stop, next_event) if task is not None]
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                try:
                    await source.aclose()
                finally:
                    session.finish(outcome)
        yield terminal or {"cancelled": True}


class DesktopServer(uvicorn.Server):
    async def startup(self, sockets=None):
        await super().startup(sockets=sockets)
        if not self.started:
            return
        loop = asyncio.get_running_loop()

        def watch_parent():
            try:
                os.read(sys.stdin.fileno(), 1)
            except OSError:
                pass
            try:
                loop.call_soon_threadsafe(setattr, self, "should_exit", True)
            except RuntimeError:
                pass

        threading.Thread(target=watch_parent, daemon=True, name="desktop-parent").start()
        print(line(port=self.config.port), end="", flush=True)


def run(create_app):
    try:
        handshake = json.loads(sys.stdin.buffer.readline(4097))
        token = handshake["token"]
        if not isinstance(token, str) or not TOKEN_FORMAT.fullmatch(token):
            raise ValueError()
    except (AttributeError, OSError, TypeError, KeyError, ValueError):
        print("Не удалось установить локальный канал настольного клиента.", file=sys.stderr)
        return 2
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        config = uvicorn.Config(
            create_app(port=port, token=token), host="127.0.0.1", port=port,
            access_log=False, proxy_headers=False, ws="none", workers=1, timeout_graceful_shutdown=1,
            loop="asyncio", http="h11",
        )
        server = DesktopServer(config)
        server.run(sockets=[listener])
        return 0 if server.started else 1
