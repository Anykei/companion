"""Share recent in-process impulses with other local clients of this data directory."""

import asyncio
import json
import os
import secrets
from contextlib import suppress
from pathlib import Path
from uuid import uuid4


class LiveMood:
    def __init__(self, snapshot):
        self.snapshot = snapshot
        self.registration = None
        self.listener = None
        self.secret = secrets.token_urlsafe(32)

    async def open(self):
        directory = Path(os.getenv("COMPANION_DATA_DIR") or Path.home() / ".companion-lab") / "live"
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.listener = await asyncio.start_server(self._reply, "127.0.0.1", 0, limit=1024)
        self.registration = directory / (uuid4().hex + ".json")
        try:
            fd = os.open(self.registration, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as file:
                json.dump({"port": self.listener.sockets[0].getsockname()[1], "secret": self.secret}, file)
        except OSError:
            await self.close()
            raise

    async def close(self):
        if self.listener is not None:
            self.listener.close()
            await self.listener.wait_closed()
        if self.registration is not None:
            self.registration.unlink(missing_ok=True)
        self.listener = self.registration = None

    async def _reply(self, reader, writer):
        try:
            async with asyncio.timeout(0.25):
                message = json.loads(await reader.readline())
                token = message.get("secret", "")
                if isinstance(token, str) and token.isascii() and secrets.compare_digest(token, self.secret):
                    result = self.snapshot(message.get("profile"), message.get("epoch"), message.get("revision"))
                    writer.write(json.dumps(result, allow_nan=False).encode("ascii") + b"\n")
                    await writer.drain()
        except (OSError, ValueError, TimeoutError, AttributeError):
            pass
        finally:
            writer.close()

    async def _poll(self, registration, profile, epoch, revision):
        writer = None
        try:
            async with asyncio.timeout(0.15):
                if registration.stat().st_size > 512:
                    return []
                peer = json.loads(registration.read_text(encoding="utf-8"))
                reader, writer = await asyncio.open_connection("127.0.0.1", int(peer["port"]), limit=2048)
                request = {"secret": peer["secret"], "profile": profile, "epoch": str(epoch), "revision": revision}
                writer.write(json.dumps(request).encode("ascii") + b"\n")
                await writer.drain()
                impulses = json.loads(await reader.readline())
                return impulses[:8] if isinstance(impulses, list) else []
        except ConnectionRefusedError:
            with suppress(OSError):
                registration.unlink(missing_ok=True)
            return []
        except (OSError, ValueError, TypeError, TimeoutError, KeyError):
            return []
        finally:
            if writer is not None:
                writer.close()
                with suppress(OSError):
                    await writer.wait_closed()

    async def collect(self, profile, epoch, revision):
        if self.registration is None:
            return []
        registrations = sorted(self.registration.parent.glob("*.json"), key=self._modified, reverse=True)
        peers = [peer for peer in registrations if peer != self.registration][:32]
        results = await asyncio.gather(*(self._poll(peer, profile, epoch, revision) for peer in peers))
        return [impulse for result in results for impulse in result]

    @staticmethod
    def _modified(path):
        try:
            return path.stat().st_mtime
        except OSError:
            return 0
