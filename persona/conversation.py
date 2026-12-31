"""Explicit compare action, one local clarification, no global gibberish filter."""
from dataclasses import dataclass
import re

ASK = {
    "nika": "Пришли обе карточки или напиши их характеристики. Посчитаю разницу и скажу, стоит ли менять.",
    "rin": "Покажешь оба варианта? Посмотрим, какой лучше подойдёт для твоей игры.",
    "mira": "Покажи обе карточки. Если знаешь, кому выбираем предмет, добавь и это.",
    "yoruichi": "Покажи оба варианта. Проверим, за что придётся заплатить при замене.",
    "blair": "Дай взглянуть на обе карточки. Посмотрим, нет ли подвоха в красивых цифрах."
}

@dataclass(frozen=True)
class Decision:
    kind: str  # local, model, hint
    state: str  # idle, waiting, asked
    text: str = ""

def route(person, state, text, *, compare_shortcut=False, attachments=0,
          confirmed_topic=False, cancel=False, has_values=False):
    """Per-conversation transient state. compare_shortcut means unchanged preset only.
    The host must route explicit commands, ratings and known glossary terms first.
    """
    if person not in ASK or state not in {"idle","waiting","asked"} or attachments not in (0,1,2):
        raise ValueError("Некорректный вход маршрутизатора")
    if cancel:
        return Decision("hint","idle","Сравнение отменено")
    if confirmed_topic or has_values or attachments == 2:
        return Decision("model","idle")
    if compare_shortcut:
        return Decision("local","waiting",ASK[person] if not attachments else
                        "Вижу одну карточку. Пришли вторую или опиши её характеристики.")
    s=text.strip()
    # Низкая уверенность, поэтому фраза не удаляется. Интерфейс предлагает
    # «Это обозначение — отправить как есть». Не применять ко всем сообщениям.
    ambiguous = (not attachments and state != "idle" and
                 re.fullmatch(r"[бвгджзйклмнпрстфхцчшщ]{3,5}",s) and
                 s not in {"прв","спс","пжл","кст","хмм","збс","дпс","фпс","бпл","пвп","рпг","пве"})
    if ambiguous:
        if state=="waiting":
            return Decision("local","asked","Не разобрала. Можешь повторить?")
        return Decision("hint","idle","Сравнение отложено. Можно сменить тему или отправить реплику как есть.")
    return Decision("model","idle")
