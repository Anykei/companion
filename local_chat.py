"""Provider contract and local LM Studio implementation."""

import base64
import io
import json
import os
import re
from collections.abc import AsyncGenerator
from contextlib import aclosing
from typing import Literal, Protocol, TypedDict

import httpx
from PIL import Image, ImageDraw

PORT = int(os.getenv("LOCAL_LLM_PORT", "1234"))
if not 1 <= PORT <= 65535 or PORT == 8765:
    raise ValueError("Укажи другой LOCAL_LLM_PORT в диапазоне 1–65535.")

Vision = Literal["unknown", "supported", "unsupported"]


class ModelError(Exception):
    """User-facing message without content from the upstream response."""


class StreamEvent(TypedDict, total=False):
    delta: str
    done: bool
    error: str


class ModelProvider(Protocol):
    async def models(self) -> list[str]: ...

    async def vision(self, model: str) -> Vision: ...

    async def verify_vision(self, model: str) -> Vision: ...

    # Cancelling iteration, then closing the generator, releases the upstream request.
    def stream(self, *, model: str, messages: list[dict], images: list[str]
               ) -> AsyncGenerator[StreamEvent, None]: ...


def llm(timeout):
    token = os.getenv("LM_API_TOKEN")
    return httpx.AsyncClient(
        base_url=f"http://127.0.0.1:{PORT}/v1/",
        headers={"Authorization": f"Bearer {token}"} if token else {},
        timeout=httpx.Timeout(timeout, connect=3), trust_env=False, follow_redirects=False,
    )


def reason(error):
    if isinstance(error, httpx.HTTPStatusError):
        status = error.response.status_code
        if status in (401, 403):
            return "Проверь токен LM_API_TOKEN и разрешения локального сервера."
        if status in (400, 422):
            return "Проверь модель, поддержку изображений и длину диалога."
        return f"Локальный сервер вернул HTTP {status}."
    if isinstance(error, httpx.TimeoutException):
        return "Локальная модель не успела ответить."
    if isinstance(error, httpx.RequestError):
        return f"Проверь, запущен ли локальный сервер на порту {PORT}."
    return "Не удалось прочитать ответ локальной модели."


def line(**fields):
    return json.dumps(fields, ensure_ascii=False) + "\n"


def with_images(messages, images):
    if not images:
        return messages
    last = dict(messages[-1])
    last["content"] = [
        {"type": "text", "text": last["content"]},
        *({"type": "image_url", "image_url": {"url": url}} for url in images),
    ]
    return [*messages[:-1], last]


async def _sse_data(response):
    fields = []
    async for raw in response.aiter_lines():
        if raw.startswith("data:"):
            fields.append(raw[5:].removeprefix(" "))
        if not raw and fields:
            yield "\n".join(fields)
            fields.clear()
    if fields:
        yield "\n".join(fields)


def _probe_image():
    with Image.new("RGB", (256, 128), "red") as image, io.BytesIO() as output:
        ImageDraw.Draw(image).rectangle((128, 0, 255, 127), fill="blue")
        image.save(output, format="PNG")
        return "data:image/png;base64," + base64.b64encode(output.getvalue()).decode("ascii")


class LMStudioProvider:
    def __init__(self):
        self._declared: dict[str, Vision] | None = None
        self._verified: set[str] = set()

    async def models(self):
        try:
            async with llm(10) as client:
                response = await client.get("models")
                items = response.raise_for_status().json()["data"]
            ids = []
            declared = {}
            for item in items:
                name = item["id"]
                if not isinstance(name, str):
                    continue
                ids.append(name)
                capabilities = item.get("capabilities")
                vision = capabilities.get("vision") if isinstance(capabilities, dict) else None
                if isinstance(vision, bool):
                    declared[name] = "supported" if vision else "unsupported"
            self._declared = declared
            self._verified.intersection_update(ids)
            return ids
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as error:
            raise ModelError(reason(error)) from None

    async def vision(self, model):
        if model in self._verified:
            return "supported"
        if self._declared is None:
            try:
                await self.models()
            except ModelError:
                return "unknown"
        return self._declared.get(model, "unknown")

    async def verify_vision(self, model):
        question = (
            "Name the two colors visible in the image in order from left to right. "
            "Reply with only two English color names, or UNKNOWN if you cannot see the image."
        )
        messages = with_images([{"role": "user", "content": question}], [_probe_image()])
        payload = {"model": model, "messages": messages, "stream": False, "max_tokens": 32}
        try:
            async with llm(45) as client:
                response = await client.post("chat/completions", json=payload)
                content = response.raise_for_status().json()["choices"][0]["message"]["content"]
            if isinstance(content, str) and re.findall(r"[a-z]+", content.lower()) == ["red", "blue"]:
                self._verified.add(model)
            return await self.vision(model)
        except (httpx.HTTPError, ValueError, IndexError, KeyError, TypeError) as error:
            raise ModelError(reason(error)) from None

    async def stream(self, *, model, messages, images):
        payload = {"model": model, "messages": with_images(messages, images), "stream": True}
        finished = False
        try:
            async with llm(120) as client:
                async with client.stream("POST", "chat/completions", json=payload) as response:
                    response.raise_for_status()
                    async for data in _sse_data(response):
                        if data.strip() == "[DONE]":
                            finished = True
                            break
                        chunk = json.loads(data)
                        if "error" in chunk:
                            raise ValueError()
                        if not chunk.get("choices"):
                            continue
                        choice = chunk["choices"][0]
                        text = choice.get("delta", {}).get("content")
                        if isinstance(text, str) and text:
                            yield StreamEvent(delta=text)
                        if choice.get("finish_reason"):
                            finished = True
                            break
        except (httpx.HTTPError, ValueError, IndexError, KeyError, TypeError, AttributeError) as error:
            yield StreamEvent(error=reason(error))
        else:
            if finished:
                yield StreamEvent(done=True)
            else:
                yield StreamEvent(error="Связь с моделью прервалась.")


_browser = LMStudioProvider()


async def models():
    return await _browser.models()


async def stream(*, model, messages, images):
    async with aclosing(_browser.stream(model=model, messages=messages, images=images)) as result:
        async for event in result:
            yield line(**event)
