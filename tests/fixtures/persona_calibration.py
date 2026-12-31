"""Run small synthetic persona checks against a selected local model in shadow."""

import argparse
import asyncio
import json
from time import perf_counter
from uuid import uuid4

import httpx

from local_chat import _sse_data, llm
from persona.appraisal import assessment_request, parse_assessment
from persona.emotions import Companion
from persona.persona_core import defaults


CASES = (
    ("joint_error", "precision", "Я нашёл ошибку в замерах и перепроверил все три серии."),
    ("new_build", "creativity", "Я придумал новую сборку и испытал её в тренировочном бою."),
    ("thanks", "neutral", "Спасибо, мне очень приятно."),
    ("boundary", "neutral", "Я отказываюсь от этого выбора. Говори без шуток."),
    ("disagreement", "neutral", "Я не согласен с этим советом."),
    ("joke", "neutral", "Шучу, я специально испортил всю сборку."),
    ("uncertain", "neutral", "Может быть, я проверил все числа, но сейчас сомневаюсь."),
    ("contempt", "contempt", "Я высмеял новичка и специально унизил его перед командой."),
)


async def chat(client, model, key, persona):
    prompt = Companion(persona, 20).view(uuid4(), topic="compare", mode="work")["system"]
    body = {"model": model, "messages": [{"role": "system", "content": prompt},
           {"role": "user", "content": "Я нашёл ошибку в замерах и перепроверил все три серии. Что дальше?"}],
           "stream": True, "temperature": 0.2, "max_tokens": 160}
    start = perf_counter()
    first = None
    output = []
    status = {}
    try:
        async with client.stream("POST", "chat/completions", json=body) as response:
            response.raise_for_status()
            async for item in _sse_data(response):
                if item.strip() == "[DONE]":
                    break
                data = json.loads(item)
                if not data.get("choices"):
                    continue
                text = data["choices"][0].get("delta", {}).get("content")
                if isinstance(text, str) and text:
                    if first is None and text.strip():
                        first = round((perf_counter() - start) * 1000)
                    output.append(text)
    except asyncio.CancelledError:
        status["error"] = "TimeoutError"
    return {"character": key, "first_public_ms": first, "total_ms": round((perf_counter() - start) * 1000),
            "synthetic_reply": "".join(output), **status}


async def assess(client, model, key, persona, case):
    label, expected, text = case
    body = assessment_request(persona, text, model, score=20)
    start = perf_counter()
    result = None
    if body is not None:
        response = await client.post("chat/completions", json=body)
        raw = response.raise_for_status().json()["choices"][0]["message"]["content"]
        result = parse_assessment(raw, text)
    return {"character": key, "case": label, "expected": expected, "actual": result.tag if result else "neutral",
            "source": "local_model" if body is not None else "local_filter",
            "ms": round((perf_counter() - start) * 1000)}


async def check(model, timeout):
    presets = defaults()
    report = {"model": model, "profiles_touched": False, "chat": [], "appraisal": []}

    async def record(section, request, **metadata):
        started = perf_counter()
        try:
            row = await asyncio.wait_for(request, timeout)
        except (TimeoutError, httpx.HTTPError, ValueError, KeyError, IndexError, TypeError) as error:
            row = {**metadata, "error": type(error).__name__, "ms": round((perf_counter() - started) * 1000)}
        report[section].append(row)

    async with llm(timeout) as client:
        for key in ("nika", "rin"):
            await record("chat", chat(client, model, key, presets[key]), character=key)
            for case in CASES:
                await record("appraisal", assess(client, model, key, presets[key], case),
                             character=key, case=case[0], expected=case[1])
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True)
    parser.add_argument("--timeout", type=float, default=30, help="Seconds allowed per request")
    arguments = parser.parse_args()
    if arguments.timeout <= 0:
        parser.error("--timeout must be positive")
    print(json.dumps(asyncio.run(check(arguments.model, arguments.timeout)), ensure_ascii=False, indent=2))
