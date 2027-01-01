"""Настройки профилей, версии характера и состояние отношений."""

import json
import re
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime
from functools import lru_cache
from typing import TYPE_CHECKING, Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StringConstraints

import profile_storage
from persona import persona_core
from persona.affinity import STAGES, TAGS, Entry

if TYPE_CHECKING:
    from persona.emotions import Episode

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
MonitorId = Annotated[str, StringConstraints(min_length=1, max_length=256, pattern=r"^[^\x00-\x1f\x7f]+$")]
DesktopOffset = Annotated[float, Field(strict=True, ge=0, le=65_536)]
DesktopExtent = Annotated[float, Field(strict=True, gt=0, le=65_536)]
WALK_FIELDS = frozenset({
    "walk_auto", "walk_pinned", "walk_home", "walk_obstacles", "walk_weights", "overlay_touch", "overlay_drag",
    "pinned_anchor", "idle_activities", "idle_sleep", "overlay_attention", "desktop_initiative",
})


class WalkHome(BaseModel):
    model_config = ConfigDict(extra="forbid")
    monitor: MonitorId
    x: DesktopOffset
    y: DesktopOffset


class WalkObstacle(WalkHome):
    width: DesktopExtent
    height: DesktopExtent


class WalkWeights(BaseModel):
    model_config = ConfigDict(extra="forbid")
    idle: int = Field(default=55, strict=True, ge=1, le=100)
    activity: int = Field(default=25, strict=True, ge=0, le=100)
    walk: int = Field(default=20, strict=True, ge=0, le=100)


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
    framing: Literal["head", "torso", "full"] = "torso"
    desktop_initiative: StrictBool | None = None
    walk_auto: StrictBool = False
    walk_pinned: StrictBool = False
    walk_home: WalkHome | None = None
    pinned_anchor: WalkHome | None = None
    idle_activities: StrictBool = False
    idle_sleep: StrictBool = False
    walk_obstacles: list[WalkObstacle] = Field(default_factory=list, max_length=16)
    walk_weights: WalkWeights = Field(default_factory=WalkWeights)
    overlay_touch: StrictBool = False
    overlay_drag: StrictBool = True
    overlay_attention: StrictBool = False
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


GameId = Literal["war_thunder", "baldurs_gate_3", "divinity_original_sin", "dota_2", "league_of_legends"]
GameProfileId = GameId | Literal["synthetic"]


class AppSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    character: Literal["nika", "rin", "mira", "yoruichi", "blair"] = "yoruichi"
    model: str = Field(default="", max_length=512)
    overlay_scale: float = Field(default=1, ge=0.5, le=2, strict=True)
    shortcut: str = Field(default="Ctrl+Shift+Space", max_length=120)
    speech_mode: Literal["gesture", "speech"] = "gesture"
    speech_game: StrictBool = False
    speech_quiet: StrictBool = False
    speech_thoughts: StrictBool = True
    speech_corner: Literal["top_left", "top_right", "bottom_left", "bottom_right"] = "top_left"
    game_allowed: list[GameId] = Field(default_factory=list, max_length=5)
    game_auto_start: StrictBool = False
    game_count_results: StrictBool = False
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
    memory_revision: int = 0


@dataclass(frozen=True)
class CompanionSettlement:
    snapshot: RelationshipSnapshot
    episode: "Episode | None"
    pulse: tuple[float, float] | None
    approval_used: bool = False


def _look_ids(person):
    return {entry["id"] for entry in person.get("looks", ())} or {person["id"]}


def _defaults(person):
    key = person["id"]
    hair, eyes, outfit, style = PALETTES[key]
    looks = person.get("looks", ())
    return Changes(
        name=person["name"], hair=hair, eyes=eyes, outfit=outfit, style=style,
        look=looks[0]["id"] if looks else key, view="3d" if key in LEGACY_3D_PROFILES else "2d",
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
    saved = Changes.model_validate_json(row[0]).model_dump(exclude_unset=True) if row else {}
    walking = None
    if _has_walk_settings(db):
        walking = db.execute("SELECT settings FROM walk_settings WHERE character=?", (person["id"],)).fetchone()
        if walking:
            saved.update(Changes.model_validate_json(walking[0]).model_dump(exclude_unset=True, include=WALK_FIELDS))
    if person["id"] == "yoruichi" and row is None and walking is None:
        saved.update(desktop_initiative=True, idle_activities=True)
    elif "desktop_initiative" not in saved and any(saved.get(field) is True for field in (
        "walk_auto", "idle_activities", "idle_sleep", "overlay_attention",
    )):
        saved["desktop_initiative"] = True
    if "walk_weights" in saved:
        saved["walk_weights"] = data["walk_weights"] | saved["walk_weights"]
    data.update(saved)
    if data["look"] not in _look_ids(person):
        data["look"] = person["id"]
    if person["id"] not in LEGACY_3D_PROFILES:
        data["view"] = "2d"
    return data


def _has_walk_settings(db):
    return db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='walk_settings'").fetchone() is not None


def _save_profile(db, key, data, *, save_walk=False):
    # Older clients still read the original JSON row. Keep new walking settings in a separate table.
    base = {field: value for field, value in data.items() if field not in WALK_FIELDS}
    db.execute("INSERT OR REPLACE INTO profiles VALUES (?, ?)", (key, json.dumps(base, ensure_ascii=False)))
    if save_walk:
        db.execute("""CREATE TABLE IF NOT EXISTS walk_settings (
            character TEXT PRIMARY KEY, settings TEXT NOT NULL
        )""")
        walking = {field: value for field, value in data.items() if field in WALK_FIELDS}
        db.execute("INSERT OR REPLACE INTO walk_settings VALUES (?, ?)", (key, json.dumps(walking, ensure_ascii=False)))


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
        if "walk_weights" in patch:
            patch["walk_weights"] = data["walk_weights"] | patch["walk_weights"]
        data.update(patch)
        # Preserve the resolved choice as soon as the profile acquires a row.
        _save_profile(db, key, data, save_walk=key == "yoruichi" or bool(WALK_FIELDS & patch.keys()))
        return _public(db, key, data)


def reset(person):
    key = person["id"]
    with _connection(write=True) as db:
        existing = _settings(db, person)
        data = _defaults(person)
        data.update(auto=existing["auto"], show_score=existing["show_score"])
        if key == "yoruichi":
            data.update(desktop_initiative=existing["desktop_initiative"], idle_activities=existing["idle_activities"])
        _save_profile(db, key, data, save_walk=key == "yoruichi")
        if key != "yoruichi" and _has_walk_settings(db):
            db.execute("DELETE FROM walk_settings WHERE character=?", (key,))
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
    memory_revision, _, _, _ = profile_storage.companion_row(db, key)
    return RelationshipSnapshot(score, base_score, epoch, revision, persona_revision,
                                data["auto"], data["show_score"], memory_revision)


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


def _time(now):
    if now is None:
        return datetime.now().astimezone()
    if not isinstance(now, datetime) or now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("Нужно местное время с часовым поясом.")
    return now


def _episode(row):
    from persona.emotions import Episode

    answer, task, at, topic, tag, feeling, favorite = row
    return Episode(UUID(answer), UUID(task), datetime.fromisoformat(at), topic, tag, feeling, bool(favorite))


def _disposition(key, content):
    from persona.emotions import PREFS, validated

    return validated(json.loads(content) if content is not None else PREFS[key])


def _companion_state(db, key, epoch):
    revision, preferences, enabled, _ = profile_storage.companion_row(db, key)
    episodes = tuple(map(_episode, profile_storage.episodes(db, key, epoch))) if enabled else ()
    return {"preferences": _disposition(key, preferences), "memory_enabled": bool(enabled),
            "revision": revision, "episodes": episodes,
            "revoked": profile_storage.revoked_pulses(db, key, epoch)}


def prune_episodes(now=None):
    with _connection(write=True) as db:
        profile_storage.prune_episodes(db, _time(now))


def companion_snapshot(person, *, now=None):
    key = person["id"]
    with _connection(write=True) as db:
        profile_storage.prune_episodes(db, _time(now))
        data = _settings(db, person)
        persona = _persona_get(db, key)
        relationship = _relationship_snapshot(db, person, data=data, persona_revision=persona["revision"])
        return (_public(db, key, data, score=relationship.score), persona, relationship,
                _companion_state(db, key, relationship.epoch) | profile_storage.match_state(db, key, relationship.epoch))


def companion_settings(person, *, now=None):
    key = person["id"]
    with _connection(write=True) as db:
        profile_storage.prune_episodes(db, _time(now))
        epoch, _, _, _ = profile_storage.relationship(db, key)
        return _companion_state(db, key, epoch)


def _require_memory_revision(db, key, expected_revision):
    current = profile_storage.companion_row(db, key)
    if type(expected_revision) is not int or expected_revision != current[0]:
        raise RevisionConflict("Настройки памяти уже изменились. Открой новую версию.")
    return current


def companion_update(person, expected_revision, *, preferences=None, memory_enabled=None, now=None):
    from persona.emotions import validated

    if memory_enabled is not None and type(memory_enabled) is not bool:
        raise ValueError("Нужно указать состояние памяти.")
    key = person["id"]
    with _connection(write=True) as db:
        profile_storage.prune_episodes(db, _time(now))
        _, content, enabled, _ = _require_memory_revision(db, key, expected_revision)
        next_content = content
        if preferences is not None:
            data = validated(preferences)
            if data != _disposition(key, content):
                next_content = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        next_enabled = bool(enabled) if memory_enabled is None else memory_enabled
        if next_content != content or next_enabled != bool(enabled):
            profile_storage.save_companion(db, key, next_content, next_enabled)
        epoch, _, _, _ = profile_storage.relationship(db, key)
        return _companion_state(db, key, epoch)


def companion_forget(person, expected_revision, *, answer_id=None, now=None):
    if answer_id is not None and not isinstance(answer_id, UUID):
        raise ValueError("Неверный идентификатор эпизода.")
    key = person["id"]
    now = _time(now)
    with _connection(write=True) as db:
        _require_memory_revision(db, key, expected_revision)
        epoch, _, _, _ = profile_storage.relationship(db, key)
        profile_storage.prune_episodes(db, now)
        if answer_id is not None and not profile_storage.episode_exists(db, key, epoch, answer_id):
            raise RevisionConflict("Эпизод уже недоступен.")
        profile_storage.forget(db, key, epoch, answer_id, now)
        return _companion_state(db, key, epoch)


def companion_correct(person, expected_revision, answer_id, *, now=None):
    if not isinstance(answer_id, UUID):
        raise ValueError("Неверный идентификатор эпизода.")
    key = person["id"]
    now = _time(now)
    with _connection(write=True) as db:
        _require_memory_revision(db, key, expected_revision)
        epoch, _, base_score, _ = profile_storage.relationship(db, key)
        profile_storage.prune_episodes(db, now)
        if not profile_storage.episode_exists(db, key, epoch, answer_id):
            raise RevisionConflict("Эпизод уже недоступен.")
        if not profile_storage.invalidate(db, key, epoch, base_score, answer_id, now):
            raise RevisionConflict("Классификация эпизода уже изменилась.")
        return _companion_state(db, key, epoch)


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
    return (current.epoch, current.revision, current.persona_revision, current.memory_revision) == (
        expected.epoch, expected.revision, expected.persona_revision, expected.memory_revision
    )


def _check_entry(entry, answer_id, day):
    if entry is not None and (
        not isinstance(entry, Entry) or entry.answer_id != answer_id or entry.day != day
        or not isinstance(entry.tag, str) or entry.tag not in TAGS
        or type(entry.weight) is not int or not -2 <= entry.weight <= 2
        or not isinstance(entry.digest, str) or not re.fullmatch(r"[a-f0-9]{64}", entry.digest)
    ):
        raise ValueError("Недопустимые метаданные оценки.")


def record_relationship(person, expected, *, event_id, answer_id, day, entry, apply=False):
    _check_entry(entry, answer_id, day)
    with _connection(write=True) as db:
        current = _relationship_snapshot(db, person)
        if not _current_version(current, expected):
            return None
        recorded = profile_storage.record(
            db, person["id"], current.epoch, current.score, event_id=event_id, answer_id=answer_id,
            day=day, entry=entry if current.auto else None, apply=apply is True and current.auto,
        )
        return _relationship_snapshot(db, person) if recorded else None


def record_companion(person, expected, *, event_id, answer_id, entry, task, topic, mood, now=None, apply=False,
                     approval=None):
    from persona.emotions import STYLES, TOPICS

    if (not isinstance(task, UUID) or mood not in STYLES or (topic is not None and topic not in TOPICS)
            or approval is not None and not isinstance(approval, UUID)):
        raise ValueError("Недопустимая тема, задача или настроение.")
    now = _time(now)
    day, key = now.date(), person["id"]
    _check_entry(entry, answer_id, day)
    with _connection(write=True) as db:
        current = _relationship_snapshot(db, person)
        if not _current_version(current, expected):
            return None
        persona = _persona_get(db, key)["persona"]
        _, content, _, _ = profile_storage.companion_row(db, key)
        preferences = _disposition(key, content)
        favorite = topic in preferences["likes"]
        preferred_tag = TOPICS[topic][0] if topic else None
        eligible = (entry is not None and preferred_tag == entry.tag and persona["values"][preferred_tag] > 0)
        keys = persona["arc"][persona_core.phase_index(current.score)]["keys"]
        confirmed = (current.auto and entry is not None and entry.tag in keys and entry.weight == 1
                     and persona["values"][entry.tag] > 0)
        weak = eligible and persona["values"][preferred_tag] == 1 and preferred_tag not in keys
        feeling = ("relief" if mood in {"focus", "low"} else "joy" if mood == "joy"
                   else "interest" if favorite else "respect")
        interaction = {"now": now, "task": task, "topic": topic, "eligible": eligible,
                       "weak": weak, "favorite": favorite, "feeling": feeling,
                       "approval": approval if confirmed else None}
        recorded = profile_storage.record(
            db, key, current.epoch, current.score, event_id=event_id, answer_id=answer_id,
            day=day, entry=entry if current.auto else None, apply=apply is True and current.auto,
            interaction=interaction,
        )
        if recorded is None:
            return None
        episode, pulse, approval_used = recorded
        return CompanionSettlement(_relationship_snapshot(db, person), _episode(episode) if episode else None,
                                   pulse, approval_used)


def companion_scene(person, expected, source):
    if not isinstance(source, UUID):
        raise ValueError("Неверный идентификатор исхода матча.")
    key = person["id"]
    with _connection(write=True) as db:
        current = _relationship_snapshot(db, person)
        return _current_version(current, expected) and profile_storage.remember_scene(db, key, current.epoch, source)


def game_match_context(person):
    with _connection() as db:
        snapshot = _relationship_snapshot(db, person)
        return {"epoch": snapshot.epoch, **profile_storage.match_state(db, person["id"], snapshot.epoch)}


def companion_match(person, expected, thread, action, operation=None, match_id=None, outcome=None, *,
                    game_id=None, expected_epoch=None, check_previous=False):
    if not isinstance(thread, UUID) or action not in {"current", "next", "auto_next", "record"}:
        raise ValueError("Неверный разговор или действие с матчем.")
    if (action != "current" and not isinstance(operation, UUID)
            or match_id is not None and not isinstance(match_id, UUID)
            or action == "record" and outcome not in {"win", "loss"}):
        raise ValueError("Неверный идентификатор операции или исход матча.")
    key = person["id"]
    with _connection(write=True) as db:
        current = _relationship_snapshot(db, person)
        if current.epoch != expected.epoch or expected_epoch is not None and current.epoch != expected_epoch:
            raise RevisionConflict("Отношения уже изменились. Обнови состояние матча.")
        return profile_storage.match_action(db, key, current.epoch, thread, action, operation, match_id, outcome,
                                            game_id=game_id, check_previous=check_previous)


def relationship_invalidate(person, expected, answer_id, *, now=None):
    with _connection(write=True) as db:
        current = _relationship_snapshot(db, person)
        if not _current_version(current, expected):
            return None
        changed = profile_storage.invalidate(db, person["id"], current.epoch, current.base_score, answer_id, _time(now))
        return _relationship_snapshot(db, person) if changed else None
