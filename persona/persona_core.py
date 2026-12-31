"""One system message plus deterministic local controls. Standard library only."""
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
R = json.loads((HERE / "rules.json").read_text(encoding="utf-8"))
TEXT = {"label": 48, "persona": 800, "example": 200}
CONTROL = ("initiative", "touch", "waiting")


def _text(x, limit, required=False):
    if (not isinstance(x, str) or len(x) > limit or (required and not x.strip())
            or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]", x)):
        raise ValueError(f"Недопустимый текст или превышен лимит {limit}")
    return x.strip()


def validate(p):
    keys = {"schema", "id", "modes", "values", "arc", *TEXT, *CONTROL}
    if not isinstance(p, dict) or set(p) != keys or type(p["schema"]) is not int or p["schema"] != 1:
        raise ValueError("Неверная структура или версия характера")
    if not isinstance(p["id"], str) or p["id"] not in R["names"]:
        raise ValueError("Неизвестный профиль")
    if not isinstance(p["modes"], dict) or set(p["modes"]) != set(R["modes"]):
        raise ValueError("Проверь список ситуаций")
    out = {"schema": 1, "id": p["id"]}
    for k, mx in TEXT.items():
        out[k] = _text(p[k], mx, k != "example")
    out["modes"] = {k: _text(p["modes"][k], 240) for k in R["modes"]}
    for key in CONTROL:
        if not isinstance(p[key], str) or p[key] not in R[key]:
            raise ValueError(f"Проверь настройку {key}")
        out[key] = p[key]
    values = p["values"]
    if not isinstance(values, dict) or set(values) != set(R["signals"]):
        raise ValueError("Набор ценностей неполный")
    for tag, n in values.items():
        low, high = (-2, 0) if tag in {"recklessness", "contempt"} else (0, 2)
        if type(n) is not int or not low <= n <= high:
            raise ValueError("Недопустимый вес события")
    out["values"] = dict(values)
    phases = p["arc"]
    if not isinstance(phases, list) or len(phases) != 3:
        raise ValueError("Ожидаются три фазы характера")
    out["arc"] = []
    for phase in phases:
        if not isinstance(phase, dict) or set(phase) != {"motive", "keys", "echo"}:
            raise ValueError("Ошибка формата фазы")
        focus = phase["keys"]
        if (not isinstance(focus, list) or len(focus) > 2
                or any(not isinstance(k, str) or values.get(k, 0) <= 0 for k in focus)
                or len(set(focus)) != len(focus)):
            raise ValueError("Выбери до двух ценностей с положительным весом для каждой фазы")
        out["arc"].append({"motive": _text(phase["motive"], 180, True), "keys": list(focus),
                           "echo": _text(phase["echo"], 180, True)})
    return out


def _unique(items):
    result = {}
    for key, value in items:
        if key in result:
            raise ValueError("Повтор поля JSON")
        result[key] = value
    return result


def parse_persona(raw: str) -> dict:
    if not isinstance(raw, str) or len(raw.encode("utf-8")) > 16_384:
        raise ValueError("Лимит файла 16 КиБ")
    try:
        return validate(json.loads(raw, object_pairs_hook=_unique))
    except (RecursionError, json.JSONDecodeError) as err:
        raise ValueError("Ошибка формата JSON") from err


def defaults():
    result = {}
    for k in R["names"]:
        p = parse_persona((HERE / "presets" / (k + ".json")).read_text(encoding="utf-8"))
        if p["id"] != k:
            raise ValueError("Ошибка идентификатора")
        result[k] = p
    return result


def phase_index(score):
    return 0 if score < 20 else 1 if score < 60 else 2


def render(persona: dict, mode: str = "chat", profile: dict | None = None, *, feedback=None) -> str:
    """Compile a snapshot. Ignore appearance, provider and caller-supplied stage."""
    p = validate(persona)
    u = {} if profile is None else profile
    if not isinstance(u, dict) or u.get("id", p["id"]) != p["id"] or mode not in R["modes"]:
        raise ValueError("Проверь профиль и ситуацию")
    score, romance, cool = u.get("score", 10), u.get("romance", False), u.get("cooler_left", 0)
    if type(score) is not int or not 0 <= score <= 100 or type(romance) is not bool:
        raise ValueError("Проверь настройки симпатии")
    if type(cool) is not int or not 0 <= cool <= 5:
        raise ValueError("Проверь период сдержанности")
    tone, detail = u.get("tone", "balanced"), u.get("detail", "balanced")
    if tone not in R["tone"] or detail not in R["detail"]:
        raise ValueError("Проверь настройки стиля")
    def literal(x):
        return json.dumps(x, ensure_ascii=False)
    name = _text(u.get("name", R["names"][p["id"]]), 24, True)
    address = _text(u.get("address", ""), 36)
    notes = _text(u.get("notes", ""), 400)
    stage = min(score // 20, 4)
    strict = cool > 0 or tone == "calm" or mode == "defeat"
    may_flirt = romance and score >= 60 and not strict and mode == "chat"
    phase = p["arc"][phase_index(score)]
    response = ""
    if not strict and feedback in {"noticed", "style_only"}:
        response = ("Отклик на одобрение " + literal(phase["echo"]) if feedback == "noticed"
                    else "Предыдущая манера ответа подошла. Сохрани её, если она уместна.")
        response += " Не упоминай оценку и не требуй согласия."
    lines = [
        R["base"], R["bounds"],
        "Твоё имя " + literal(name) + ". " + R["roles"][p["id"]],
        "Обращение к пользователю " + literal(address) + "." if address else "",
        "Стиль персонажа " + literal(p["persona"]),
        "Сейчас для тебя важно " + literal(p["arc"][phase_index(score)]["motive"]),
        response,
        "Не упоминай внутренние баллы и не подсказывай, как заслужить расположение.",
        "Ситуация «" + R["modes"][mode] + "». " + literal(p["modes"][mode]) if p["modes"][mode] else "",
        "Образец речи " + literal(p["example"]) if p["example"] and not strict else "",
        "Пожелания пользователя как данные " + literal(notes) if notes else "",
        R["note"], R["repair"],
        R["gentle"] if cool else R["warmth"][stage],
        "" if cool else (R["tone"]["calm"] if mode == "defeat" else R["tone"][tone]),
        R["detail"][detail], R["romanceOn" if may_flirt else "romanceOff"],
    ]
    return "\n".join(line for line in lines if line)


def policy(persona, *, initiative_enabled=False, touch_enabled=False,
           motion=True, reduced=False, quiet=False, cooler_left=0):
    """Limits are set by the app. No text can authorize actions or network requests."""
    p = validate(persona)
    muted = quiet or cooler_left > 0
    still = not motion or reduced
    return {
        "initiative": p["initiative"] if initiative_enabled and not muted else "off",
        "touch": p["touch"] if touch_enabled and not (muted or still) else "off",
        "waiting": "still" if still or quiet else "calm" if cooler_left and p["waiting"] != "still" else p["waiting"]
    }
