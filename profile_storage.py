"""SQLite schema and transactional relationship ledger."""

import json
import os
import sqlite3
import tempfile
from contextlib import closing, contextmanager
from datetime import date
from pathlib import Path
from uuid import UUID, uuid4

SCHEMA_VERSION = 2
INITIAL_SCORE = 10
RULES_VERSION = 1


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
        if version not in (0, 1):
            raise sqlite3.DatabaseError("Unsupported Companion Lab schema version")
        existing = db.execute(
            "SELECT 1 FROM sqlite_schema WHERE name IN ('profiles', 'ratings', 'app_settings')"
        ).fetchone()
        if version == 1 or existing:
            _backup(path, version)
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
        db.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")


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


def seen_answer(db, key, epoch, answer_id):
    if not isinstance(answer_id, UUID):
        raise ValueError("Неверный идентификатор ответа.")
    return db.execute("""SELECT 1 FROM relationship_seen WHERE character=? AND epoch=? AND answer_id=?""",
                      (key, str(epoch), str(answer_id))).fetchone() is not None


def _limited_delta(score, weight, used, touched):
    if not weight or touched:
        return 0
    if weight > 0:
        return min(weight, max(0, 4 - used), 100 - score)
    return -min(-weight, max(0, 2 - used), score)


def record(db, key, epoch, score, *, event_id, answer_id, day, entry, apply):
    if not isinstance(event_id, UUID) or not isinstance(answer_id, UUID) or type(day) is not date:
        raise ValueError("Неверные идентификаторы или дата события.")
    epoch, event_id, answer_id, day = str(epoch), str(event_id), str(answer_id), day.isoformat()
    scope = (key, epoch)
    if db.execute("""SELECT 1 FROM relationship_seen WHERE character=? AND epoch=?
        AND (event_id=? OR answer_id=?)""", (*scope, event_id, answer_id)).fetchone():
        return False
    digest = entry.digest if entry else None
    if digest and db.execute("""SELECT 1 FROM relationship_seen
        WHERE character=? AND epoch=? AND digest=?""", (*scope, digest)).fetchone():
        entry = digest = None

    tag, weight = (entry.tag, entry.weight) if entry else (None, 0)
    delta = 0
    if apply and weight:
        used, touched = db.execute("""SELECT
            COALESCE(SUM(CASE WHEN applied * ? > 0 THEN ABS(applied) ELSE 0 END), 0),
            COALESCE(MAX(CASE WHEN tag=? AND applied<>0 THEN 1 ELSE 0 END), 0)
            FROM relationship_journal WHERE character=? AND epoch=? AND day=?
            AND invalidated=0 AND shadow=0""", (weight, tag, *scope, day)).fetchone()
        delta = _limited_delta(score, weight, used, touched)
    position = db.execute("""SELECT COALESCE(MAX(position), 0) + 1
        FROM relationship_journal WHERE character=? AND epoch=?""", scope).fetchone()[0]
    db.execute("INSERT INTO relationship_seen VALUES (?, ?, ?, ?, ?)",
               (*scope, event_id, answer_id, digest))
    db.execute("""INSERT INTO relationship_journal
        (character, epoch, position, day, event_id, answer_id, rules_version,
         tag, weight, applied, digest, shadow) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (*scope, position, day, event_id, answer_id, RULES_VERSION, tag, weight, delta, digest, not apply))
    if delta:
        db.execute("UPDATE relationships SET score=score+?, revision=revision+1 WHERE character=?", (delta, key))
    return True


def invalidate(db, key, epoch, base_score, answer_id):
    if not isinstance(answer_id, UUID):
        raise ValueError("Неверный идентификатор ответа.")
    scope = (key, str(epoch))
    entry = db.execute("""UPDATE relationship_journal SET invalidated=1, applied=0
        WHERE character=? AND epoch=? AND answer_id=? AND invalidated=0 AND tag IS NOT NULL""",
        (*scope, str(answer_id)))
    if not entry.rowcount:
        return False
    shadow, = db.execute("""SELECT shadow FROM relationship_journal
        WHERE character=? AND epoch=? AND answer_id=?""", (*scope, str(answer_id))).fetchone()
    if shadow:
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
