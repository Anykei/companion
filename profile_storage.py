"""SQLite schema and transactional relationship ledger."""

import json
import os
import sqlite3
import tempfile
from contextlib import closing, contextmanager
from datetime import date, timedelta
from pathlib import Path
from uuid import UUID, uuid4

SCHEMA_VERSION = 6
INITIAL_SCORE = 10
RULES_VERSION = 2
EPISODE_TTL = timedelta(days=30).total_seconds()
PULSE_TTL = timedelta(hours=2).total_seconds()


def _backup(path, version):
    destination = path.with_suffix(f".sqlite3.v{version}.bak")
    suffix = 0
    while destination.exists():
        suffix += 1
        destination = path.with_suffix(f".sqlite3.v{version}.{suffix}.bak")
    with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".sqlite3.tmp", delete=False) as file:
        temporary = Path(file.name)
    try:
        # A separate read connection sees the pre-migration snapshot, including WAL.
        uri = path.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=5)) as source, \
                closing(sqlite3.connect(temporary, timeout=5)) as target:
            source.backup(target)
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)


def _ensure_schema(db, path, characters):
    if db.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION:
        return
    with db:
        db.execute("BEGIN IMMEDIATE")
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if version == SCHEMA_VERSION:
            return
        if version not in (0, 1, 2, 3, 4, 5):
            raise sqlite3.DatabaseError("Unsupported Companion Lab schema version")
        existing = db.execute(
            "SELECT 1 FROM sqlite_schema WHERE name IN ('profiles', 'ratings', 'app_settings')"
        ).fetchone()
        if version or existing:
            _backup(path, version)
        if version < 2:
            _migrate_legacy(db, characters)
        if version < 3:
            _migrate_companion(db)
        if version < 4:
            _migrate_matches(db)
        if version < 5:
            _migrate_match_scope(db)
        db.execute("ALTER TABLE companion_matches ADD COLUMN game_id TEXT")
        db.execute("ALTER TABLE companion_matches ADD COLUMN automatic_start TEXT")
        db.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")


def _migrate_companion(db):
    db.execute("ALTER TABLE relationship_journal ADD COLUMN basis_answer_id TEXT")
    db.execute("ALTER TABLE relationship_journal ADD COLUMN reaction INTEGER NOT NULL DEFAULT 0")
    db.execute("""CREATE INDEX relationship_basis ON relationship_journal
        (character, epoch, basis_answer_id) WHERE basis_answer_id IS NOT NULL""")
    db.execute("""CREATE TABLE companion_settings (
        character TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0,
        preferences TEXT, memory_enabled INTEGER NOT NULL DEFAULT 0 CHECK (memory_enabled IN (0, 1)),
        last_day TEXT)""")
    db.execute("""INSERT INTO companion_settings (character, last_day)
        SELECT j.character, MAX(j.day) FROM relationship_journal AS j
        JOIN relationships AS r ON r.character=j.character AND r.epoch=j.epoch
        GROUP BY j.character""")
    db.execute("""CREATE TABLE memory_episodes (
        character TEXT NOT NULL, epoch TEXT NOT NULL, answer_id TEXT NOT NULL, task TEXT NOT NULL,
        at TEXT NOT NULL, stamp REAL NOT NULL, day TEXT NOT NULL, topic TEXT NOT NULL,
        tag TEXT NOT NULL, feeling TEXT NOT NULL, favorite INTEGER NOT NULL CHECK (favorite IN (0, 1)),
        PRIMARY KEY (character, epoch, answer_id))""")
    db.execute("""CREATE INDEX memory_scope
        ON memory_episodes (character, epoch, topic, stamp DESC)""")
    db.execute("""CREATE TABLE companion_scenes (
        character TEXT NOT NULL, epoch TEXT NOT NULL, source TEXT NOT NULL,
        PRIMARY KEY (character, epoch, source))""")
    db.execute("""CREATE TABLE memory_revocations (
        character TEXT NOT NULL, epoch TEXT NOT NULL, answer_id TEXT NOT NULL, stamp REAL NOT NULL,
        PRIMARY KEY (character, epoch, answer_id))""")


def _migrate_matches(db):
    db.execute("""CREATE TABLE companion_matches (
        character TEXT NOT NULL, epoch TEXT NOT NULL, thread TEXT NOT NULL, id TEXT NOT NULL,
        current INTEGER NOT NULL CHECK (current IN (0, 1)),
        outcome TEXT CHECK (outcome IN ('win', 'loss')), event_id TEXT,
        CHECK ((outcome IS NULL) = (event_id IS NULL)), PRIMARY KEY (character, epoch, id))""")
    db.execute("""CREATE UNIQUE INDEX companion_current_match
        ON companion_matches (character, epoch, thread) WHERE current=1""")
    db.execute("""CREATE TABLE companion_match_operations (
        character TEXT NOT NULL, epoch TEXT NOT NULL, id TEXT NOT NULL, match TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('next', 'record')),
        PRIMARY KEY (character, epoch, id))""")


def _migrate_match_scope(db):
    db.execute("""CREATE TABLE companion_match_resolution (
        character TEXT NOT NULL, epoch TEXT NOT NULL, PRIMARY KEY (character, epoch))""")
    db.execute("""INSERT INTO companion_match_resolution
        SELECT character, epoch FROM companion_matches WHERE current=1
        GROUP BY character, epoch HAVING COUNT(*) > 1""")
    db.execute("""UPDATE companion_matches SET current=0 WHERE current=1 AND EXISTS (
        SELECT 1 FROM companion_match_resolution r
        WHERE (r.character, r.epoch)=(companion_matches.character, companion_matches.epoch))""")
    db.execute("DROP INDEX companion_current_match")
    db.execute("""CREATE UNIQUE INDEX companion_current_match
        ON companion_matches (character, epoch) WHERE current=1""")
    db.execute("CREATE INDEX companion_scene_operation ON companion_scenes (character, source)")
    db.execute("ALTER TABLE relationship_journal ADD COLUMN approval_answer_id TEXT")
    db.execute("""CREATE UNIQUE INDEX relationship_approval
        ON relationship_journal (character, epoch, approval_answer_id) WHERE approval_answer_id IS NOT NULL""")


def _migrate_legacy(db, characters):
    db.execute("""CREATE TABLE IF NOT EXISTS profiles (
            character TEXT PRIMARY KEY, settings TEXT NOT NULL)""")
    db.execute("""CREATE TABLE IF NOT EXISTS app_settings (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1), settings TEXT NOT NULL)""")
    db.execute("""CREATE TABLE personas (
            character TEXT PRIMARY KEY, revision INTEGER NOT NULL, content TEXT)""")
    db.execute("""CREATE TABLE relationships (
            character TEXT PRIMARY KEY, epoch TEXT NOT NULL, revision INTEGER NOT NULL,
            base_score INTEGER NOT NULL CHECK (base_score BETWEEN 0 AND 100),
            score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100))""")
    db.execute("""CREATE TABLE relationship_seen (
            character TEXT NOT NULL, epoch TEXT NOT NULL, event_id TEXT NOT NULL,
            answer_id TEXT NOT NULL, digest TEXT,
            PRIMARY KEY (character, epoch, event_id),
            UNIQUE (character, epoch, answer_id),
            UNIQUE (character, epoch, digest))""")
    db.execute("""CREATE TABLE relationship_journal (
            character TEXT NOT NULL, epoch TEXT NOT NULL, position INTEGER NOT NULL,
            day TEXT NOT NULL, event_id TEXT NOT NULL, answer_id TEXT NOT NULL,
            rules_version INTEGER NOT NULL, tag TEXT, weight INTEGER NOT NULL,
            applied INTEGER NOT NULL, digest TEXT,
            shadow INTEGER NOT NULL CHECK (shadow IN (0, 1)),
            invalidated INTEGER NOT NULL DEFAULT 0 CHECK (invalidated IN (0, 1)),
            PRIMARY KEY (character, epoch, position))""")
    db.execute("""CREATE INDEX relationship_day
            ON relationship_journal (character, epoch, day)""")

    scores = dict.fromkeys(characters, INITIAL_SCORE)
    for character, blob in db.execute("SELECT character, settings FROM profiles").fetchall():
        try:
            data = json.loads(blob)
            score = data.pop("score", INITIAL_SCORE)
            if type(score) is not int or not 0 <= score <= 100:
                raise ValueError
        except (TypeError, ValueError, AttributeError) as error:
            raise sqlite3.DatabaseError("Invalid legacy profile") from error
        db.execute("UPDATE profiles SET settings=? WHERE character=?",
                   (json.dumps(data, ensure_ascii=False), character))
        scores[character] = score
    db.executemany("INSERT INTO relationships VALUES (?, ?, 0, ?, ?)",
                   ((key, str(uuid4()), score, score) for key, score in scores.items()))
    # Earlier ratings are already reflected in the starting balance.
    db.execute("DROP TABLE IF EXISTS ratings")


@contextmanager
def connection(characters, *, write=False):
    directory = Path(os.getenv("COMPANION_DATA_DIR") or Path.home() / ".companion-lab")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = directory / "profiles.sqlite3"
    with closing(sqlite3.connect(path, timeout=5)) as db:
        _ensure_schema(db, path, characters)
        with db:
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db


def relationship(db, key):
    epoch, revision, base_score, score = db.execute(
        "SELECT epoch, revision, base_score, score FROM relationships WHERE character=?", (key,)
    ).fetchone()
    return UUID(epoch), revision, base_score, score


def reset_relationship(db, key):
    db.execute("""UPDATE relationships SET epoch=?, revision=revision+1, base_score=?, score=?
        WHERE character=?""", (str(uuid4()), INITIAL_SCORE, INITIAL_SCORE, key))
    db.execute("DELETE FROM memory_episodes WHERE character=?", (key,))
    # Keep only operation UUIDs from the previous epoch, so an older client
    # retrying without a match ID cannot apply the old outcome after a reset.
    db.execute("""INSERT OR IGNORE INTO companion_scenes (character, epoch, source)
        SELECT character, epoch, id FROM companion_match_operations WHERE character=?""", (key,))
    db.execute("DELETE FROM companion_match_operations WHERE character=?", (key,))
    db.execute("DELETE FROM companion_matches WHERE character=?", (key,))
    db.execute("DELETE FROM companion_match_resolution WHERE character=?", (key,))
    db.execute("DELETE FROM memory_revocations WHERE character=?", (key,))
    db.execute("UPDATE relationship_journal SET basis_answer_id=NULL WHERE character=?", (key,))
    bump_companion_revision(db, key)


def seen_answer(db, key, epoch, answer_id):
    if not isinstance(answer_id, UUID):
        raise ValueError("Неверный идентификатор ответа.")
    return db.execute("""SELECT 1 FROM relationship_seen WHERE character=? AND epoch=? AND answer_id=?""",
                      (key, str(epoch), str(answer_id))).fetchone() is not None


def companion_row(db, key):
    row = db.execute("""SELECT revision, preferences, memory_enabled, last_day
        FROM companion_settings WHERE character=?""", (key,)).fetchone()
    return row or (0, None, 0, None)


def save_companion(db, key, preferences, memory_enabled):
    db.execute("""INSERT INTO companion_settings (character, revision, preferences, memory_enabled)
        VALUES (?, 1, ?, ?) ON CONFLICT (character) DO UPDATE SET revision=revision+1,
        preferences=excluded.preferences, memory_enabled=excluded.memory_enabled""",
        (key, preferences, memory_enabled))


def bump_companion_revision(db, key):
    db.execute("""INSERT INTO companion_settings (character, revision) VALUES (?, 1)
        ON CONFLICT (character) DO UPDATE SET revision=revision+1""", (key,))


def forget(db, key, epoch, answer_id, now):
    scope = (key, str(epoch))
    if answer_id is None:
        db.execute("""INSERT OR REPLACE INTO memory_revocations
            SELECT character, epoch, answer_id, ? FROM memory_episodes WHERE character=? AND epoch=?""",
            (now.timestamp(), *scope))
        db.execute("DELETE FROM memory_episodes WHERE character=? AND epoch=?", scope)
    else:
        db.execute("INSERT OR REPLACE INTO memory_revocations VALUES (?, ?, ?, ?)",
                   (*scope, str(answer_id), now.timestamp()))
        db.execute("DELETE FROM memory_episodes WHERE character=? AND epoch=? AND answer_id=?",
                   (*scope, str(answer_id)))
    bump_companion_revision(db, key)


def prune_episodes(db, now):
    db.execute("DELETE FROM memory_episodes WHERE stamp<=?", (now.timestamp() - EPISODE_TTL,))
    db.execute("DELETE FROM memory_revocations WHERE stamp<=?", (now.timestamp() - PULSE_TTL,))


def episodes(db, key, epoch):
    return db.execute("""SELECT answer_id, task, at, topic, tag, feeling, favorite
        FROM memory_episodes WHERE character=? AND epoch=? ORDER BY stamp, rowid""",
        (key, str(epoch))).fetchall()


def episode_exists(db, key, epoch, answer_id):
    return db.execute("""SELECT 1 FROM memory_episodes WHERE character=? AND epoch=? AND answer_id=?""",
                      (key, str(epoch), str(answer_id))).fetchone() is not None


def revoked_pulses(db, key, epoch):
    return tuple(UUID(answer) for answer, in db.execute("""SELECT answer_id FROM memory_revocations
        WHERE character=? AND epoch=? ORDER BY stamp""", (key, str(epoch))))


def remember_scene(db, key, epoch, source):
    return db.execute("""INSERT OR IGNORE INTO companion_scenes (character, epoch, source)
        VALUES (?, ?, ?)""", (key, str(epoch), str(source))).rowcount == 1


def _match_state(current, unresolved):
    match = None
    if current is not None:
        identifier, outcome, event_id, game_id = current
        match = {"id": UUID(identifier), "outcome": outcome, "event_id": UUID(event_id) if event_id else None}
        if game_id is not None:
            match["game_id"] = game_id
    return {"match": match, "match_resolution_required": unresolved}


def _current_match(db, scope):
    return db.execute("""SELECT id, outcome, event_id, game_id FROM companion_matches
        WHERE character=? AND epoch=? AND current=1""", scope).fetchone()


def _match_unresolved(db, scope):
    return db.execute("SELECT 1 FROM companion_match_resolution WHERE character=? AND epoch=?", scope).fetchone() is not None


def match_state(db, key, epoch):
    scope = key, str(epoch)
    return _match_state(_current_match(db, scope), _match_unresolved(db, scope))


def match_action(db, key, epoch, thread, action, operation, match_id, outcome, *,
                 game_id=None, check_previous=False):
    scope = (key, str(epoch))
    thread, operation, match_id = (str(value) if value is not None else None
                                   for value in (thread, operation, match_id))

    def create_match(game=None, automatic_start=None):
        identifier = str(uuid4())
        db.execute("""INSERT INTO companion_matches
            (character, epoch, thread, id, current, outcome, event_id, game_id, automatic_start)
            VALUES (?, ?, ?, ?, 1, NULL, NULL, ?, ?)""",
                   (*scope, thread, identifier, game, automatic_start))
        return identifier, None, None, game

    current = _current_match(db, scope)
    unresolved = _match_unresolved(db, scope)
    if current is None and not unresolved and (action == "current" or action == "record" and game_id is None):
        current = create_match()

    def result(event=None, status=None):
        value = _match_state(current, unresolved)
        if status is not None:
            identifier, deciding, source = (event or (match_id, None, None))[:3]
            value["match_event"] = {"status": status, "match_id": UUID(identifier) if identifier else None, "outcome": deciding,
                                    "event_id": UUID(source) if source else None}
        return value

    if action == "current":
        return result()
    delivered = db.execute("""SELECT o.action, m.id, m.outcome, m.event_id, m.game_id, m.automatic_start
        FROM companion_match_operations o JOIN companion_matches m
        ON (o.character, o.epoch, o.match)=(m.character, m.epoch, m.id)
        WHERE o.character=? AND o.epoch=? AND o.id=?""", (*scope, operation)).fetchone()
    old_operation = db.execute("""SELECT 1 FROM companion_scenes
          WHERE character=? AND source=?""", (key, operation)).fetchone()
    if action == "auto_next":
        if delivered is not None:
            valid = delivered[0] == "next" and delivered[4] == game_id and delivered[5] == operation
            return result() | {"transition_status": "duplicate" if valid else "stale",
                               "transition_match_id": UUID(delivered[1]) if valid else None}
        if unresolved or old_operation is not None or match_id != (current[0] if current else None):
            return result() | {"transition_status": "unresolved" if unresolved else "stale"}
        if current and current[3] == game_id and current[1] is None:
            claimed = db.execute("""UPDATE companion_matches SET automatic_start=?
                WHERE (character, epoch, id)=(?, ?, ?) AND automatic_start IS NULL""",
                                 (operation, *scope, current[0])).rowcount
            if not claimed:
                return result() | {"transition_status": "stale"}
        else:
            db.execute("UPDATE companion_matches SET current=0 WHERE character=? AND epoch=? AND current=1", scope)
            current = create_match(game_id, operation)
        db.execute("INSERT INTO companion_match_operations VALUES (?, ?, ?, ?, 'next')", (*scope, operation, current[0]))
        return result() | {"transition_status": "recorded", "transition_match_id": UUID(current[0])}

    if action == "next":
        if delivered is None and old_operation is None:
            if check_previous and match_id != (current[0] if current else None):
                return result() | {"transition_status": "stale"}
            db.execute("UPDATE companion_matches SET current=0 WHERE character=? AND epoch=? AND current=1", scope)
            db.execute("DELETE FROM companion_match_resolution WHERE character=? AND epoch=?", scope)
            current = create_match(current[3] if current else None)
            unresolved = False
            db.execute("INSERT INTO companion_match_operations VALUES (?, ?, ?, ?, 'next')",
                       (*scope, operation, current[0]))
        return result()

    if delivered is not None:
        previous_action, *previous = delivered
        if previous_action != "record" or game_id is not None and (game_id != previous[3] or match_id != previous[0]):
            return result(current, "stale")
        status = "duplicate" if previous[1] == outcome else "conflict" if previous[1] else "stale"
        return result(previous, status)
    if unresolved:
        remember_scene(db, key, epoch, operation)
        return result(status="unresolved")
    if game_id is not None and (current is None or game_id != current[3] or match_id != current[0]):
        return result(current, "stale")
    if old_operation is not None or match_id not in (None, current[0]):
        remember_scene(db, key, epoch, operation)
        return result(current, "stale")
    db.execute("INSERT INTO companion_match_operations VALUES (?, ?, ?, ?, 'record')",
               (*scope, operation, current[0]))
    if current[1] is not None:
        return result(current, "duplicate" if current[1] == outcome else "conflict")
    source = str(uuid4())
    db.execute("UPDATE companion_matches SET outcome=?, event_id=? WHERE character=? AND epoch=? AND id=?",
               (outcome, source, *scope, current[0]))
    current = current[0], outcome, source, current[3]
    return result(current, "recorded")


def _last_day(db, key, day):
    db.execute("""INSERT INTO companion_settings (character, last_day) VALUES (?, ?)
        ON CONFLICT (character) DO UPDATE SET last_day=excluded.last_day""", (key, day))


def _memory_basis(db, scope, task, day, topic, tag, stamp):
    basis = db.execute("""SELECT answer_id, tag, favorite FROM memory_episodes
        WHERE character=? AND epoch=? AND topic=? AND task<>? AND day<? AND stamp<?
        ORDER BY stamp DESC, rowid DESC LIMIT 1""", (*scope, topic, task, day, stamp)).fetchone()
    return basis[0] if basis and basis[1] == tag and basis[2] else None


def _insert_episode(db, scope, answer, task, now, day, topic, tag, feeling, favorite):
    db.execute("""INSERT INTO memory_episodes
        (character, epoch, answer_id, task, at, stamp, day, topic, tag, feeling, favorite)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (*scope, answer, task, now.isoformat(), now.timestamp(), day, topic, tag, feeling, favorite))
    db.execute("""DELETE FROM memory_episodes WHERE rowid IN (
        SELECT rowid FROM memory_episodes WHERE character=? AND epoch=?
        ORDER BY stamp DESC, rowid DESC LIMIT -1 OFFSET 24)""", scope)


def _limited_delta(score, weight, used, touched):
    if not weight or touched:
        return 0
    if weight > 0:
        return min(weight, max(0, 4 - used), 100 - score)
    return -min(-weight, max(0, 2 - used), score)


def record(db, key, epoch, score, *, event_id, answer_id, day, entry, apply, interaction=None):
    if not isinstance(event_id, UUID) or not isinstance(answer_id, UUID) or type(day) is not date:
        raise ValueError("Неверные идентификаторы или дата события.")
    epoch, event_id, answer_id, day = str(epoch), str(event_id), str(answer_id), day.isoformat()
    scope = (key, epoch)
    if db.execute("""SELECT 1 FROM relationship_seen WHERE character=? AND epoch=?
        AND (event_id=? OR answer_id=?)""", (*scope, event_id, answer_id)).fetchone():
        return None
    if interaction is not None:
        _, _, memory_enabled, last_day = companion_row(db, key)
        if last_day is not None and day < last_day:
            return None
        _last_day(db, key, day)
        prune_episodes(db, interaction["now"])
    digest = entry.digest if entry else None
    if digest and db.execute("""SELECT 1 FROM relationship_seen
        WHERE character=? AND epoch=? AND digest=?""", (*scope, digest)).fetchone():
        entry = digest = None

    tag, weight = (entry.tag, entry.weight) if entry else (None, 0)
    basis = None
    react = False
    episode = None
    if entry and interaction is not None and interaction["eligible"]:
        now, topic, task = (interaction["now"], interaction["topic"], str(interaction["task"]))
        if memory_enabled and interaction["favorite"] and interaction["weak"] and weight == 0:
            basis = _memory_basis(db, scope, task, day, topic, tag, now.timestamp())
            if basis:
                weight = 1
        react = not db.execute("""SELECT 1 FROM relationship_journal
            WHERE character=? AND epoch=? AND day=? AND tag=? AND reaction=1 LIMIT 1""",
            (*scope, day, tag)).fetchone()
        if react and memory_enabled:
            feeling, favorite = interaction["feeling"], interaction["favorite"]
            _insert_episode(db, scope, answer_id, task, now, day, topic, tag, feeling, favorite)
            episode = answer_id, task, now.isoformat(), topic, tag, feeling, favorite
    delta = 0
    approval = interaction.get("approval") if entry and interaction is not None else None
    if approval and db.execute("""SELECT 1 FROM relationship_journal
        WHERE character=? AND epoch=? AND approval_answer_id=?""", (*scope, str(approval))).fetchone():
        approval = None
    if apply and weight:
        used, touched = db.execute("""SELECT
            COALESCE(SUM(CASE WHEN applied * ? > 0 THEN ABS(applied) ELSE 0 END), 0),
            COALESCE(MAX(CASE WHEN tag=? AND applied<>0 THEN 1 ELSE 0 END), 0)
            FROM relationship_journal WHERE character=? AND epoch=? AND day=?
            AND invalidated=0 AND shadow=0""", (weight, tag, *scope, day)).fetchone()
        delta = _limited_delta(score, weight, used, touched)
        if approval:
            boosted = _limited_delta(score, weight + 1, used, touched)
            if boosted > delta:
                delta = boosted
            else:
                approval = None
    if approval:
        weight += 1
    position = db.execute("""SELECT COALESCE(MAX(position), 0) + 1
        FROM relationship_journal WHERE character=? AND epoch=?""", scope).fetchone()[0]
    db.execute("INSERT INTO relationship_seen VALUES (?, ?, ?, ?, ?)",
               (*scope, event_id, answer_id, digest))
    db.execute("""INSERT INTO relationship_journal
        (character, epoch, position, day, event_id, answer_id, rules_version,
         tag, weight, applied, digest, shadow, basis_answer_id, reaction, approval_answer_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (*scope, position, day, event_id, answer_id, RULES_VERSION,
         tag, weight, delta, digest, not apply, basis, react, str(approval) if approval else None))
    if delta:
        db.execute("UPDATE relationships SET score=score+?, revision=revision+1 WHERE character=?", (delta, key))
    pulse = None
    if react:
        pulse = (0.45, 0.24) if interaction["favorite"] else (0.24, 0.07)
    elif delta < 0 and interaction is not None:
        pulse = (-0.35, -0.28)
    return episode, pulse, approval is not None


def invalidate(db, key, epoch, base_score, answer_id, now):
    if not isinstance(answer_id, UUID):
        raise ValueError("Неверный идентификатор ответа.")
    scope = (key, str(epoch))
    entry = db.execute("""UPDATE relationship_journal SET invalidated=1, applied=0
        WHERE character=? AND epoch=? AND answer_id=? AND invalidated=0 AND tag IS NOT NULL""",
        (*scope, str(answer_id)))
    if not entry.rowcount:
        return False
    forget(db, key, epoch, answer_id, now)
    shadow, = db.execute("""SELECT shadow FROM relationship_journal
        WHERE character=? AND epoch=? AND answer_id=?""", (*scope, str(answer_id))).fetchone()
    dependents = db.execute("""UPDATE relationship_journal SET weight=0
        WHERE character=? AND epoch=? AND basis_answer_id=? AND weight<>0""",
        (*scope, str(answer_id))).rowcount
    if shadow and not dependents:
        return True
    score = base_score
    limits, touched = {}, set()
    entries = db.execute("""SELECT position, day, tag, weight, applied FROM relationship_journal
        WHERE character=? AND epoch=? AND shadow=0 AND invalidated=0 ORDER BY position""", scope).fetchall()
    for position, day, tag, weight, applied in entries:
        sign = (day, weight > 0)
        delta = _limited_delta(score, weight, limits.get(sign, 0), (day, tag) in touched)
        if delta:
            score += delta
            limits[sign] = limits.get(sign, 0) + abs(delta)
            touched.add((day, tag))
        if delta != applied:
            db.execute("""UPDATE relationship_journal SET applied=?
                WHERE character=? AND epoch=? AND position=?""", (delta, *scope, position))
    db.execute("UPDATE relationships SET score=?, revision=revision+1 WHERE character=?", (score, key))
    return True
