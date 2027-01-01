"""A single model lease for chat, probes and deferred appraisals."""

import asyncio
from collections import deque
from contextlib import asynccontextmanager
from time import monotonic


class ModelScheduler:
    def __init__(self):
        self._active = False
        self._foreground = deque()
        self._background = deque()
        self._changed = asyncio.Event()

    def foreground(self):
        return self._lease(self._foreground, None)

    def background(self, *, deadline):
        return self._lease(self._background, deadline)

    def _notify(self):
        changed = self._changed
        self._changed = asyncio.Event()
        changed.set()

    @asynccontextmanager
    async def _lease(self, queue, deadline):
        ticket = object()
        queue.append(ticket)
        try:
            while self._active or (self._foreground or self._background)[0] is not ticket:
                # The event loop cannot switch tasks between checking the queue and
                # capturing the current notification.
                remaining = None if deadline is None else deadline - monotonic()
                async with asyncio.timeout(remaining):
                    await self._changed.wait()
            if deadline is not None and monotonic() >= deadline:
                raise TimeoutError
            self._active = True
        finally:
            queue.remove(ticket)
            self._notify()
        try:
            yield
        finally:
            self._active = False
            self._notify()
