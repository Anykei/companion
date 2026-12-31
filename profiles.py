"""Настройки профилей, версии характера и состояние отношений."""

import json
import re
from copy import deepcopy
from dataclasses import dataclass
from functools import lru_cache
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StringConstraints

import profile_storage
from persona import persona_core
from persona.affinity import STAGES, TAGS, Entry

PALETTES = {
    "nika": ("#372f40", "#aa6129", "#ded9cf", "classic"),
    "rin": ("#562549", "#9f447c", "#754674", "casual"),
    "mira": ("#ebcca7", "#488273", "#287465", "fantasy"),
    "yoruichi": ("#512856", "#ffaa2e", "#bd9ae4", "casual"),
    "blair": ("#392849", "#d9a344", "#634274", "classic"),
}
# Keep the stored view preference independent of 2D clip availability.
LEGACY_3D_PROFILES = frozenset({"nika", "rin", "mira", "yoruichi"})
Color = Annotated[str, StringConstraints(pattern=r"^#[0-9a-fA-F]{6}$")]
ModelName = Annotated[str, StringConstraints(min_length=1, max_length=512)]
VisionOverride = Literal["supported", "unsupported"]


class Changes(BaseModel):
    # Все поля в запросе необязательны. Для записи берём только переданные поля.
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(default="Персонаж", min_length=1, max_length=24, pattern=r"^[^\x00-\x1f\x7f]+$")
    address: str = Field(default="", max_length=36, pattern=r"^[^\x00-\x1f\x7f]*$")
    tone: Literal["calm", "balanced", "playful"] = "balanced"
    detail: Literal["short", "balanced", "long"] = "balanced"
    notes: str = Field(default="", max_length=400)
    hair: Color = "#372f40"
    eyes: Color = "#aa6129"
    outfit: Color = "#ded9cf"
    style: Literal["classic", "casual", "fantasy"] = "classic"
    accessory: StrictBool = True
    motion: StrictBool = True
    view: Literal["2d", "3d"] = "3d"
    look: str = Field(default="nika", pattern=r"^[a-z][a-z0-9_]{0,31}$")
    auto: StrictBool = True
    romance: StrictBool = False
    show_score: StrictBool = True
    # Совместимость с прежними метаданными, которые профиль не хранит.
    id: str = Field(default="", exclude=True)
    level: int = Field(default=1, exclude=True)
    stage: str = Field(default="", exclude=True)


class Reaction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    message_id: UUID
    feedback: Literal["like", "cooler", "undo", "resume_tone", "warm", "less", "none"]
    thread_id: UUID | None = None


class WindowGeometry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    width: float = Field(ge=180, le=32_768, strict=True)
    height: float = Field(ge=210, le=32_768, strict=True)
    x: StrictInt | None = Field(default=None, ge=-131_072, le=131_072)
    y: StrictInt | None = Field(default=None, ge=-131_072, le=131_072)


class AppSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    character: Literal["nika", "rin", "mira", "yoruichi", "blair"] = "nika"
    model: str = Field(default="", max_length=512)
    overlay_scale: float = Field(default=1, ge=0.5, le=2, strict=True)
    shortcut: str = Field(default="Ctrl+Shift+Space", max_length=120)
    vision_overrides: dict[ModelName, VisionOverride] = Field(default_factory=dict, max_length=256)
    window: WindowGeometry | None = None


class InvalidLook(ValueError):
    pass


class RevisionConflict(ValueError):
    pass


@dataclass(frozen=True)
class RelationshipSnapshot:
    score: int
    base_score: int
    epoch: UUID
    revision: int
    persona_revision: int
    auto: bool
    show_score: bool


def _look_ids(person):
    return {entry["id"] for entry in person.get("looks", ())} or {person["id"]}


def _defaults(person):
    key = person["id"]
    hair, eyes, outfit, style = PALETTES[key]
    return Changes(
        name=person["name"], hair=hair, eyes=eyes, outfit=outfit, style=style,
        look=key, view="3d" if key in LEGACY_3D_PROFILES else "2d",
    ).model_dump()


def _public(db, key, data, *, score=None):
    if score is None:
        _, _, _, score = profile_storage.relationship(db, key)
    index = min(score // 20, len(STAGES) - 1)
    return dict(data, id=key, score=score, level=index + 1, stage=STAGES[index])


def _connection(*, write=False):
    return profile_storage.connection(PALETTES, write=write)


def _app_settings(db):
    row = db.execute("SELECT settings FROM app_settings WHERE singleton=1").fetchone()
    return AppSettings.model_validate_json(row[0]) if row else AppSettings()


def read_app_settings():
    with _connection() as db:
        return _app_settings(db)


def update_app_settings(changes):
    with _connection(write=True) as db:
        saved = _app_settings(db)
        patch = changes.model_dump(exclude_unset=True)
        updated = AppSettings.model_validate(saved.model_dump() | patch)
        db.execute("INSERT OR REPLACE INTO app_settings VALUES (1, ?)", (updated.model_dump_json(),))
        return updated


def _settings(db, person):
    row = db.execute("SELECT settings FROM profiles WHERE character=?", (person["id"],)).fetchone()
    data = _defaults(person)
    if not row:
        return data
    data.update(Changes.model_validate_json(row[0]).model_dump(exclude_unset=True))
    if data["look"] not in _look_ids(person):
        data["look"] = person["id"]
    if person["id"] not in LEGACY_3D_PROFILES:
        data["view"] = "2d"
    return data


def read(people):
    with _connection() as db:
        return [_public(db, person["id"], _settings(db, person)) for person in people]


def get(person):
    return read([person])[0]


def update(person, changes):
    key = person["id"]
    patch = changes.model_dump(exclude_unset=True)
    if "look" in patch and patch["look"] not in _look_ids(person):
        raise InvalidLook("Этот облик недоступен для выбранной героини.")
    if "view" in patch and key not in LEGACY_3D_PROFILES:
        patch["view"] = "2d"
    with _connection(write=True) as db:
        data = _settings(db, person)
        if "auto" in patch and patch["auto"] != data["auto"]:
            db.execute("UPDATE relationships SET revision=revision+1 WHERE character=?", (key,))
        data.update(patch)
        db.execute("INSERT OR REPLACE INTO profiles VALUES (?, ?)", (key, json.dumps(data, ensure_ascii=False)))
        return _public(db, key, data)


def reset(person):
    key = person["id"]
    with _connection(write=True) as db:
        existing = _settings(db, person)
        data = _defaults(person)
        data.update(auto=existing["auto"], show_score=existing["show_score"])
        db.execute("INSERT OR REPLACE INTO profiles VALUES (?, ?)", (key, json.dumps(data, ensure_ascii=False)))
        db.execute("UPDATE relationships SET revision=revision+1 WHERE character=?", (key,))
        return _public(db, key, data)


@lru_cache(maxsize=1)
def _persona_defaults():
    return persona_core.defaults()


def _persona_row(db, key):
    row = db.execute("SELECT revision, content FROM personas WHERE character=?", (key,)).fetchone()
    return row if row else (0, None)


def _persona_get(db, key):
    revision, content = _persona_row(db, key)
    value = persona_core.parse_persona(content) if content else deepcopy(_persona_defaults()[key])
    return {"persona": value, "revision": revision}


def persona_get(person):
    with _connection() as db:
        return _persona_get(db, person["id"])


def _persona_change(person, content, expected_revision):
    key = person["id"]
    with _connection(write=True) as db:
        revision, _ = _persona_row(db, key)
        if type(expected_revision) is not int or expected_revision != revision:
            raise RevisionConflict("Характер уже изменился. Открой новую версию.")
        db.execute("INSERT OR REPLACE INTO personas VALUES (?, ?, ?)", (key, revision + 1, content))
        return _persona_get(db, key)


def persona_save(person, raw, expected_revision):
    value = persona_core.parse_persona(raw)
    if value["id"] != person["id"]:
        raise ValueError("Идентификатор характера не совпадает с выбранной героиней.")
    return _persona_change(person, json.dumps(value, ensure_ascii=False, separators=(",", ":")), expected_revision)


def persona_reset(person, expected_revision):
    return _persona_change(person, None, expected_revision)


def _relationship_snapshot(db, person, *, data=None, persona_revision=None):
    key = person["id"]
    epoch, revision, base_score, score = profile_storage.relationship(db, key)
    if persona_revision is None:
        persona_revision, _ = _persona_row(db, key)
    if data is None:
        data = _settings(db, person)
    return RelationshipSnapshot(score, base_score, epoch, revision, persona_revision, data["auto"], data["show_score"])


def relationship_snapshot(person):
    with _connection() as db:
        return _relationship_snapshot(db, person)


def conversation_snapshot(person):
    key = person["id"]
    with _connection() as db:
        data = _settings(db, person)
        persona = _persona_get(db, key)
        relationship = _relationship_snapshot(db, person, data=data, persona_revision=persona["revision"])
        return _public(db, key, data, score=relationship.score), persona, relationship


def relationship_seen(person, snapshot, answer_id):
    with _connection() as db:
        return profile_storage.seen_answer(db, person["id"], snapshot.epoch, answer_id)


def relationship_reset(person, expected_epoch, expected_revision):
    with _connection(write=True) as db:
        current = _relationship_snapshot(db, person)
        if current.epoch != expected_epoch or type(expected_revision) is not int or current.revision != expected_revision:
            raise RevisionConflict("Отношения уже изменились. Подтверди сброс повторно.")
        profile_storage.reset_relationship(db, person["id"])
        return _relationship_snapshot(db, person)


def _current_version(current, expected):
    return (current.epoch, current.revision, current.persona_revision) == (
        expected.epoch, expected.revision, expected.persona_revision
    )


def record_relationship(person, expected, *, event_id, answer_id, day, entry, apply=False):
    if entry is not None and (
        not isinstance(entry, Entry) or entry.answer_id != answer_id or entry.day != day
        or not isinstance(entry.tag, str) or entry.tag not in TAGS
        or type(entry.weight) is not int or not -2 <= entry.weight <= 2
        or not isinstance(entry.digest, str) or not re.fullmatch(r"[a-f0-9]{64}", entry.digest)
    ):
        raise ValueError("Недопустимые метаданные оценки.")
    with _connection(write=True) as db:
        current = _relationship_snapshot(db, person)
        if not _current_version(current, expected):
            return None
        recorded = profile_storage.record(
            db, person["id"], current.epoch, current.score, event_id=event_id, answer_id=answer_id,
            day=day, entry=entry if current.auto else None, apply=apply is True and current.auto,
        )
        return _relationship_snapshot(db, person) if recorded else None


def relationship_invalidate(person, expected, answer_id):
    with _connection(write=True) as db:
        current = _relationship_snapshot(db, person)
        if not _current_version(current, expected):
            return None
        changed = profile_storage.invalidate(db, person["id"], current.epoch, current.base_score, answer_id)
        return _relationship_snapshot(db, person) if changed else None
