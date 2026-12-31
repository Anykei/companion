"""Private desktop transport and sidecar lifecycle."""

import asyncio
import json
import os
import re
import socket
import sys
import threading
from dataclasses import dataclass, field
from uuid import UUID

import anyio
import uvicorn
from fastapi import HTTPException
from fastapi.responses import StreamingResponse

from local_chat import line

TOKEN_FORMAT = re.compile(r"[A-Za-z0-9_-]{32,128}")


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
                await self.body_iterator.aclose()
                if self.on_close is not None:
                    self.on_close()


@dataclass
class ChatSession:
    character: str
    stop: asyncio.Event = field(default_factory=asyncio.Event)
    outcome: str | None = None

    def close(self):
        if self.outcome is None:
            self.outcome = "cancelled"


class DesktopChats:
    def __init__(self):
        self._sessions: dict[UUID, ChatSession] = {}
        self._early_stops: set[UUID] = set()

    def begin(self, request_id, character):
        if request_id in self._sessions:
            raise HTTPException(409, "Этот запрос уже запускался. Для повтора создай новый запрос.")
        session = ChatSession(character)
        self._sessions[request_id] = session
        if request_id in self._early_stops:
            self._early_stops.remove(request_id)
            session.stop.set()
        return session

    def cancel(self, request_id):
        session = self._sessions.get(request_id)
        if session is None:
            self._early_stops.add(request_id)
        elif session.outcome is None:
            session.stop.set()

    def completed(self, request_id, character):
        session = self._sessions.get(request_id)
        return session is not None and session.character == character and session.outcome == "done"

    async def relay(self, request_id, session, source):
        wait_for_stop = asyncio.create_task(session.stop.wait())
        next_event = None
        terminal = None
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
                    break
                if event.get("done"):
                    terminal = {"done": True}
                    break
                if "error" in event:
                    terminal = {"error": event["error"]}
                    break
                if "delta" in event:
                    yield line(request_id=str(request_id), delta=event["delta"])
        finally:
            with anyio.CancelScope(shield=True):
                tasks = [task for task in (wait_for_stop, next_event) if task is not None]
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                await source.aclose()
                session.outcome = next(iter(terminal)) if terminal else "cancelled"
        yield line(request_id=str(request_id), **(terminal or {"cancelled": True}))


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
