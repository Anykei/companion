"""Provider contract and local LM Studio implementation."""

import base64
import io
import json
import os
import re
from collections.abc import AsyncGenerator
from contextlib import aclosing, asynccontextmanager
from typing import Literal, Protocol, TypedDict

import httpx
from PIL import Image, ImageDraw

PORT = int(os.getenv("LOCAL_LLM_PORT", "1234"))
LM_STUDIO_PORT = 1234
RADXA_PORT = 1235
TokenEnvironment = Literal["LM_API_TOKEN", "BM_API_TOKEN"]

Vision = Literal["unknown", "supported", "unsupported"]

STREAM_INTERRUPTED = "Связь с моделью прервалась."
STREAM_FILTERED = "Сервер отфильтровал ответ."
STREAM_TOOLS = "Модель вызвала неподдерживаемый инструмент."
STREAM_CANCELLED = "Локальный сервер отменил генерацию."
STREAM_FAILURES = {
    "length": "Ответ оборвался при достижении лимита выдачи модели.",
    "content_filter": STREAM_FILTERED,
    "function_call": STREAM_TOOLS,
    "tool_calls": STREAM_TOOLS,
    "cancelled": STREAM_CANCELLED,
    "canceled": STREAM_CANCELLED,
}


def _validate_port(port):
    if type(port) is not int or not 1 <= port <= 65535 or port == 8765:
        raise ValueError("Укажи другой локальный порт модели в диапазоне 1–65535.")


_validate_port(PORT)


class ModelError(Exception):
    """User-facing message without content from the upstream response."""


class StreamEvent(TypedDict, total=False):
    delta: str
    done: bool
    error: str
    incomplete: bool


class ModelProvider(Protocol):
    async def models(self) -> list[str]: ...

    async def vision(self, model: str) -> Vision: ...

    async def verify_vision(self, model: str) -> Vision: ...

    # Cancelling iteration, then closing the generator, releases the upstream request.
    def stream(self, *, model: str, messages: list[dict], images: list[str]
               ) -> AsyncGenerator[StreamEvent, None]: ...


def _loopback_client(timeout, port, token_env):
    token = os.getenv(token_env)
    return httpx.AsyncClient(
        base_url=f"http://127.0.0.1:{port}/v1/",
        headers={"Authorization": f"Bearer {token}"} if token else {},
        timeout=httpx.Timeout(timeout, connect=3), trust_env=False, follow_redirects=False,
    )


def _token_environment(port):
    return "BM_API_TOKEN" if port == RADXA_PORT else "LM_API_TOKEN"


def llm(timeout):
    if PORT == RADXA_PORT:
        raise ValueError("Для подключения Radxa нужен маршрут с проверкой владельца порта.")
    return _loopback_client(timeout, PORT, _token_environment(PORT))


def reason(error, port=PORT, token_env=None):
    if isinstance(error, ModelError):
        return str(error)
    if isinstance(error, httpx.HTTPStatusError):
        status = error.response.status_code
        if status in (429, 503):
            return "Сервер модели занят. Дождись завершения текущего запроса перед повтором."
        if status in (401, 403):
            return f"Проверь токен {token_env or _token_environment(port)} и разрешения локального сервера."
        if status in (400, 422):
            return "Проверь модель, поддержку изображений и длину диалога."
        if status in (429, 503):
            return "Локальный сервер занят. Повтори запрос, когда он освободится."
        return f"Локальный сервер вернул HTTP {status}."
    if isinstance(error, httpx.TimeoutException):
        return "Локальная модель не успела ответить."
    if isinstance(error, httpx.RequestError):
        return f"Проверь, запущен ли локальный сервер на порту {port}."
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


def _probe_image(left, right):
    with Image.new("RGB", (256, 128), left) as image, io.BytesIO() as output:
        ImageDraw.Draw(image).rectangle((128, 0, 255, 127), fill=right)
        image.save(output, format="PNG")
        return "data:image/png;base64," + base64.b64encode(output.getvalue()).decode("ascii")


def _observed_colors(choice):
    if choice.get("finish_reason") not in (None, "stop") or choice["message"].get("refusal"):
        return None
    content = choice["message"]["content"]
    if not isinstance(content, str):
        return None
    match = re.fullmatch(r"\s*(red|blue)(?:\s+|\s*,\s*)(red|blue)[.!]?\s*", content.lower())
    return match.groups() if match else None


class LMStudioProvider:
    def __init__(self, *, port: int | None = None, token_env: TokenEnvironment | None = None,
                 before_request=None):
        self.port = PORT if port is None else port
        _validate_port(self.port)
        expected_token = _token_environment(self.port)
        self.token_env = token_env if token_env is not None else expected_token
        if self.token_env != expected_token:
            raise ValueError("Токен не подходит выбранному локальному профилю.")
        self._legacy = port is None and token_env is None
        self._before_request = before_request
        self._declared: dict[str, Vision] | None = None
        self._observed: dict[str, Vision] = {}
        self._vision_checks: dict[str, object] = {}

    @asynccontextmanager
    async def _client(self, timeout):
        if self.port == RADXA_PORT:
            if self._before_request is None:
                raise ModelError("Подключение Radxa требует проверки владельца порта.")
            await self._before_request()
        client = (llm(timeout) if self._legacy and self.port != RADXA_PORT
                  else _loopback_client(timeout, self.port, self.token_env))
        async with client:
            yield client

    def _reason(self, error):
        return reason(error, self.port, self.token_env)

    def invalidate_vision(self, model=None):
        if model is not None:
            self._observed.pop(model, None)
            self._vision_checks.pop(model, None)
        else:
            self._declared = None
            self._observed.clear()
            self._vision_checks.clear()

    async def models(self):
        try:
            async with self._client(10) as client:
                response = await client.get("models")
                items = response.raise_for_status().json()["data"]
            if not isinstance(items, list):
                raise ValueError()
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
            for model in (self._observed.keys() | self._vision_checks.keys()) - set(ids):
                self.invalidate_vision(model)
            return ids
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as error:
            self.invalidate_vision()
            raise ModelError(self._reason(error)) from None

    async def vision(self, model):
        return self._observed.get(model, "unknown")

    async def declared_vision(self, model):
        return (self._declared or {}).get(model, "unknown")

    async def verify_vision(self, model):
        attempt = object()
        self.invalidate_vision(model)
        self._vision_checks[model] = attempt
        question = (
            "Name the two colors visible in the image in order from left to right. "
            "Reply with only two English color names, or UNKNOWN if you cannot see the image."
        )
        orders = (("red", "blue"), ("blue", "red"))
        matched = True
        try:
            for order in orders:
                messages = with_images([{"role": "user", "content": question}], [_probe_image(*order)])
                payload = {"model": model, "messages": messages, "stream": False, "max_tokens": 32}
                async with self._client(45) as client:
                    response = await client.post("chat/completions", json=payload)
                if self._vision_checks.get(model) is not attempt:
                    return "unknown"
                choice = response.raise_for_status().json()["choices"][0]
                matched = (_observed_colors(choice) == order) and matched
            if self._vision_checks.get(model) is not attempt:
                return "unknown"
            self._observed[model] = "supported" if matched else "unsupported"
            return self._observed[model]
        except (httpx.HTTPError, ValueError, IndexError, KeyError, TypeError, AttributeError) as error:
            if isinstance(error, httpx.RequestError) and self._vision_checks.get(model) is attempt:
                self.invalidate_vision()
            raise ModelError(self._reason(error)) from None
        finally:
            if self._vision_checks.get(model) is attempt:
                del self._vision_checks[model]

    async def stream(self, *, model, messages, images):
        payload = {"model": model, "messages": with_images(messages, images), "stream": True}
        finished = False
        visible = False
        try:
            async with self._client(120) as client:
                async with client.stream("POST", "chat/completions", json=payload) as response:
                    response.raise_for_status()
                    async for data in _sse_data(response):
                        if data.strip() == "[DONE]":
                            finished = True
                            break
                        chunk = json.loads(data)
                        if "error" in chunk:
                            raise ModelError("Сервер сообщил об ошибке во время генерации.")
                        if not chunk.get("choices"):
                            continue
                        choice = chunk["choices"][0]
                        delta = choice.get("delta") or {}
                        if delta.get("tool_calls") or delta.get("function_call"):
                            raise ModelError(STREAM_TOOLS)
                        if delta.get("refusal"):
                            raise ModelError(STREAM_FILTERED)
                        text = delta.get("content")
                        if isinstance(text, str) and text:
                            visible = visible or bool(text.strip())
                            yield StreamEvent(delta=text)
                        finish = choice.get("finish_reason")
                        if finish == "stop":
                            finished = True
                            break
                        if finish == "length":
                            yield StreamEvent(error=STREAM_FAILURES[finish], incomplete=True)
                            return
                        if finish is not None:
                            raise ModelError(STREAM_FAILURES.get(finish, "Сервер завершил ответ с неизвестным статусом."))
        except (ModelError, httpx.HTTPError, ValueError, IndexError, KeyError, TypeError, AttributeError) as error:
            if isinstance(error, httpx.RequestError):
                self.invalidate_vision()
            yield StreamEvent(error=self._reason(error))
            return
        if not finished:
            self.invalidate_vision()
            yield StreamEvent(error=STREAM_INTERRUPTED)
        elif not visible:
            yield StreamEvent(error="Модель завершила генерацию без текста.")
        else:
            yield StreamEvent(done=True)


_browser = LMStudioProvider()


async def models():
    return await _browser.models()


async def stream(*, model, messages, images):
    async with aclosing(_browser.stream(model=model, messages=messages, images=images)) as result:
        async for event in result:
            yield line(**event)
