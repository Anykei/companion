"""Профиль LM Studio. Транспорт жёстко ограничен loopback."""
import json
import os

import httpx

PORT = int(os.getenv("LOCAL_LLM_PORT", "1234"))
if not 1 <= PORT <= 65535 or PORT == 8765:
    raise ValueError("Укажи другой LOCAL_LLM_PORT в диапазоне 1–65535.")


class ModelError(Exception):
    """Сообщение для локального интерфейса без данных из ответа сервера."""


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


async def models():
    try:
        async with llm(10) as client:
            response = await client.get("models")
            items = response.raise_for_status().json()["data"]
            return [item["id"] for item in items if isinstance(item["id"], str)]
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as error:
        raise ModelError(reason(error)) from None


def line(**fields):
    return json.dumps(fields, ensure_ascii=False) + "\n"


async def stream(*, model, messages, images):
    messages = [dict(message) for message in messages]
    if images:
        messages[-1]["content"] = [
            {"type": "text", "text": messages[-1]["content"]},
            *({"type": "image_url", "image_url": {"url": url}} for url in images),
        ]
    payload = {"model": model, "messages": messages, "stream": True}
    # StreamingResponse прерывает генератор при отключении браузера в Uvicorn.
    # Оба контекстных менеджера закрывают соединение с моделью при отмене.
    try:
        async with llm(120) as client:
            async with client.stream("POST", "chat/completions", json=payload) as response:
                response.raise_for_status()
                finished = False
                async for raw in response.aiter_lines():
                    if not raw.startswith("data:"):
                        continue
                    data = raw[5:].strip()
                    if data == "[DONE]":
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
                        yield line(delta=text)
                    if choice.get("finish_reason"):
                        finished = True
                if finished:
                    yield line(done=True)
                else:
                    yield line(error="Связь с моделью прервалась.")
    except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as error:
        yield line(error=reason(error))
