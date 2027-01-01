"""Server-owned conversation context and deferred local appraisal."""

import asyncio
import logging
import os
import re
import sqlite3
import unicodedata
from collections import OrderedDict, deque
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from time import monotonic
from typing import Literal
from uuid import UUID, uuid4

import httpx
from fastapi import HTTPException
from starlette.concurrency import run_in_threadpool

import local_chat
import profiles
from live_mood import LiveMood
from model_scheduler import ModelScheduler
from persona.affinity import Affinity, Appraisal, Event, _entry
from persona.appraisal import assessment_request, parse_assessment, potential_behavior
from persona.arc import Moment, action_weights
from persona.conversation import Decision, route
from persona.emotions import Companion, TOPICS
from persona.persona_core import parse_persona, phase_index

COMPARE = "Сравни две карточки. Что изменилось в цифрах и насколько это важно?"
VERIFY = "Как самостоятельно перепроверить цифры?"
TRY_BUILD = "Как испытать новую сборку в тренировочном бою?"
GUIDED = {VERIFY: "precision", TRY_BUILD: "creativity"}
CHOICE_INSTRUCTION = ("Помоги обсудить выбор. Дай два разных варианта отдельными строками с номерами «1.» и «2.». "
                      "Назови цену или риск каждого там, где он известен. Оставь собеседнику выбор допустимого риска.")
COMPACT_INSTRUCTION = ("Начни с вывода или важных чисел. Ответь кратко. "
                       "Оставь подробности для уточнения.")
COMPACT_COMPARE_INSTRUCTION = ("Начни с вывода и укажи все известные различия. Сохрани знаки, единицы, "
                               "неизвестные величины и существенные условия. Используй только подтверждённые "
                               "фрагменты. Оставь подробности для уточнения.")
OVERLAY_COMPARE_INSTRUCTION = ("Начни ответ с одного законченного самостоятельного предложения до 80 символов. "
                               "Сохрани в нём ключевой компромисс, знаки чисел, единицы измерения, неизвестные "
                               "значения и существенные условия. Не утверждай ничего о том, чего нет в подтверждённых "
                               "фрагментах. Затем дай полный разбор.")
CHOICE_OPTIONS = re.compile(r"^\s*([12])[.)]\s+(\S[^\r\n]{7,})", re.M)
CHOICE_OWNER = re.compile(r"\b(?:реши|выбери|определи) (?:сам[аи]?|для себя)\b"
                          r"|\b(?:тебе|вам) решать\b|\b(?:сам[аи]?|самостоятельно) (?:реши|выбери)\b", re.I)
CHOICE_COST = re.compile(r"\b(?:риск\w*|врем\w*|затрат\w*|цен\w*|теря\w*|потер\w*|безопас\w*)\b", re.I)
TOPIC_EVIDENCE = {
    "choose": (r"\b(?:выбрал\w*|решил\w*)\b", r"\b(?:сам[аи]?|ответственност\w*)\b"),
    "compare": (r"\b(?:перепроверил\w*|сравнил\w*|сверил\w*)\b", r"\b(?:цифр\w*|замер\w*|показател\w*)\b"),
    "try": (r"\b(?:испытал\w*|опробовал\w*|проверил\w*)\b", r"\b(?:тренировочн\w*|сборк\w*)\b"),
    "rescue": (r"\bпомог\w*\b", r"\b(?:нович\w*|напарник\w*)\b"),
    "improvise": (r"\b(?:собрал\w*|придумал\w*)\b", r"\b(?:из остатк\w*|из подручн\w*|пуст\w* ящик\w*)\b"),
    "joke": (r"\b(?:рассмешил\w*|пошутил\w*)\b", r"\b(?:друз\w*|шутк\w*|кубик\w*)\b"),
}
ANALYSIS_LIMIT = 8
ANALYSIS_TTL = 45
LOG = logging.getLogger(__name__)
TONES = {"чуть сдержаннее": "cooler", "верни обычный тон": "resume_tone",
         "говори без шуток": "no_jokes", "можно шутить": "allow_jokes"}
OUTCOMES = {"я выиграл матч": "win", "я выиграла матч": "win", "мы выиграли матч": "win",
            "я проиграл матч": "loss", "я проиграла матч": "loss", "мы проиграли матч": "loss"}
SHORT = re.compile(r"^(?:(?:пожалуйста,? )?(?:ответь|скажи|объясни) )?(?:кратко|коротко|в двух словах)(?:[,.:!? ]|$)", re.I)
ROLE_OR_QUOTE = re.compile(r"\b(?:в\s+роли|от\s+лица|цитат\w*|цитир\w*|реплик\w*\s+(?:мо\w+\s+)?"
                           r"(?:персонаж\w*|героин\w*|npc|нпс)|(?:npc|нпс)\s+(?:сказал\w*|говорит\w*|ответил\w*))\b"
                           r"|[«»„“”\"`]|^[—–]\s*", re.I)
ROLE_OWNER = re.compile(r"\b(?:мой|моего|моему|моим|мо[её]м|моя|моей|мою)\s+(?:персонаж\w*|героин\w*)\b", re.I)
FIRST_PERSON = re.compile(r"\b(?:я|мы|i|we)\b", re.I)
Author = Literal["user", "role_or_quote", "unknown"]
EXAMPLES = {
    "compare": ("Я сравнил два варианта в одинаковых условиях.", "Я перепроверил цифры на двух одинаковых мишенях."),
    "try": ("Я испытал новый порядок покупки на тренировке.", "Я опробовал непривычную сборку в тренировочном матче."),
    "rescue": ("Я помог новичку освоить управление героем.", "Я помог напарнику с экипировкой после игры."),
    "choose": ("Я выбрал маршрут и повёл отряд.", "Я сам выбрал позицию и взял ответственность за решение."),
    "improvise": ("Я собрал фонарь из оставшихся деталей.", "Я придумал, как перекрыть проход парой пустых ящиков."),
    "joke": ("Я пошутил про кубики за игровым столом.", "Я рассмешил друзей шуткой о нашей удачливой бочке."),
}


class SessionClock:
    def __init__(self):
        self.wall = self.current = datetime.now(timezone.utc)
        self.tick = monotonic()

    def __call__(self):
        wall, tick = datetime.now(timezone.utc), monotonic()
        elapsed = max((wall - self.wall).total_seconds(), tick - self.tick)
        self.wall, self.tick = wall, tick
        self.current += timedelta(seconds=elapsed)
        return self.current.astimezone()


def action_author(text: str) -> Author:
    text = " ".join(unicodedata.normalize("NFKC", text).split())
    if ROLE_OR_QUOTE.search(text):
        return "role_or_quote"
    role, player = ROLE_OWNER.search(text), FIRST_PERSON.search(text)
    if role and (player is None or role.start() < player.start()):
        return "role_or_quote"
    return "user" if potential_behavior(text) else "unknown"


def _choice_option(text):
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split()).rstrip(".!?…").rstrip()


def _simulate_companion(draft, profile, score, preferences, options, now):
    initial = score if options.score is None else options.score
    settings = options.preferences if options.preferences is not None else preferences
    when = now - timedelta(days=1)
    arc = Companion(draft, initial, clock=lambda: when, preferences=settings, memory=options.history)
    topic, task = options.scenario, uuid4()
    tag = TOPICS[topic][0] if topic else ""
    if topic and options.history:
        past = Companion(draft, initial, clock=lambda: when, preferences=settings, memory=True)
        text = EXAMPLES[topic][0]
        past.finish(past.event("done", uuid4(), text=text), thread=uuid4(), topic=topic,
                    appraisal=Appraisal(tag, 0.96, text))
        arc.restore_episodes(past.episodes)
    when = now
    if options.outcome:
        arc.scene(uuid4(), options.outcome)
    when += timedelta(minutes=options.minutes)
    advice = uuid4()
    if options.like:
        arc.finish(arc.event("done", advice, text="Что предложишь?"), thread=task, reply_focus=tag)
        arc.feedback(arc.event("like", advice))
    view = arc.view(task, topic=topic, mode=options.mode, profile=profile, initiative_enabled=True,
                    touch_enabled=True, reduced=not profile["motion"])
    if topic and options.action:
        text = EXAMPLES[topic][1]
        arc.finish(arc.event("done", uuid4(), text=text), thread=task, topic=topic, mode=options.mode,
                   related_answer_id=advice if options.like else None, appraisal=Appraisal(tag, 0.96, text))
    return {"system": view["system"], "mood": PersonaRuntime._mood(view), "policy": view["policy"],
            "score": arc.state.score, "reference": view["reference"]}


@dataclass
class Turn:
    id: UUID
    thread: UUID
    theme: UUID
    person: dict
    model: str
    mode: str
    text: str
    related: UUID | None
    snapshot: object
    instruction: str
    decision: Decision
    topic: str | None = None
    author: Author = "unknown"
    presentation: dict = field(default_factory=dict)
    advice_task: UUID | None = None
    style_hint: tuple[UUID, str] | None = None
    approved_choice: Moment | None = None
    cooler_revision: int = 0
    appraisal_revision: int | None = None


@dataclass(frozen=True)
class Answer:
    thread: UUID
    theme: UUID
    focus: str
    topic: str | None
    alternatives: bool = False


@dataclass
class Analysis:
    turn: Turn = field(repr=False)
    event: Event
    mood: str
    completed: datetime
    payload: dict | None = field(repr=False)
    deadline: float
    result: Appraisal | None = None


@dataclass
class Scene:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    arc: Companion | None = None
    snapshot: object | None = None
    settings: dict | None = None
    thread: UUID = field(default_factory=uuid4)
    current_thread: UUID | None = None
    mode: str = "chat"
    topic: str | None = None
    comparison: str = "idle"
    no_jokes: bool = False
    active: Turn | None = None
    pending: deque[Analysis] = field(default_factory=deque)
    job: asyncio.Task | None = None
    latest: UUID | None = None
    answers: OrderedDict = field(default_factory=OrderedDict)
    feedback: dict = field(default_factory=dict)
    approved: set = field(default_factory=set)
    style_hint: tuple[UUID, str] | None = None
    cooler_revision: int = 0


class PersonaRuntime:
    def __init__(self, *, scheduler: ModelScheduler | None = None):
        self.scenes = {}
        self.generating = set()
        self.analysis_tasks = set()
        self.closing = False
        self.scheduler = scheduler if scheduler is not None else ModelScheduler()
        self.appraisal_revision = 0
        # Calibration is neutral in the real profile. The server operator can
        # enable writing only after validating the chosen local model.
        self.apply_affinity = os.getenv("COMPANION_AFFINITY_MODE") == "active"
        self.affinity_enabled = os.getenv("COMPANION_AFFINITY_MODE") != "off"
        self.appraisal_model = os.getenv("COMPANION_APPRAISAL_MODEL", "").strip()
        self.clock = SessionClock()
        self.live = LiveMood(self._local_pulses)

    def _local_pulses(self, key, epoch, revision):
        scene = self.scenes.get(key) if isinstance(key, str) else None
        if (scene is not None and scene.snapshot is not None and str(scene.snapshot.epoch) == epoch
                and scene.settings["revision"] == revision):
            return scene.arc.local_pulses()
        return []

    def scene(self, key):
        return self.scenes.setdefault(key, Scene())

    @staticmethod
    def _clear(scene):
        if scene.arc is not None:
            scene.arc.clear_topic()
        scene.comparison = "idle"
        scene.latest = None
        scene.answers.clear()
        scene.feedback.clear()
        scene.approved.clear()
        scene.style_hint = None

    @staticmethod
    def _pause_analysis(scene):
        if scene.job is not None:
            scene.job.cancel()
            scene.job = None

    def _discard_analyses(self, scene, thread=None):
        if thread is None:
            self._pause_analysis(scene)
            scene.pending.clear()
        elif scene.pending:
            if scene.pending[0].turn.thread == thread:
                self._pause_analysis(scene)
            scene.pending = deque(job for job in scene.pending if job.turn.thread != thread)

    async def _read(self, person, scene):
        profile, persona, snapshot, settings = await run_in_threadpool(
            profiles.companion_snapshot, person, now=self.clock())
        previous = scene.snapshot
        different_epoch = previous is None or previous.epoch != snapshot.epoch
        if different_epoch or previous.persona_revision != snapshot.persona_revision:
            cooler = scene.arc.state.cooler_left if scene.arc is not None and not different_epoch else 0
            scene.arc = Companion(persona["persona"], snapshot.score, auto=snapshot.auto and self.affinity_enabled,
                                  epoch=snapshot.epoch, clock=self.clock,
                                  preferences=settings["preferences"], memory=settings["memory_enabled"])
            scene.arc.state.cooler_left = cooler
            self._clear(scene)
            self._discard_analyses(scene)
        else:
            arc = scene.arc
            if arc.pref != settings["preferences"]:
                arc.change_preferences(settings["preferences"])
                self._clear(scene)
            if scene.settings["revision"] != settings["revision"]:
                for source in settings.get("revoked", ()):
                    arc.forget(source)
                self._clear(scene)
                self._discard_analyses(scene)
            arc.remember(settings["memory_enabled"])
            if snapshot.score != previous.score or snapshot.auto != previous.auto:
                self._sync_score(arc, snapshot)
            if previous.revision != snapshot.revision:
                self._clear(scene)
                self._discard_analyses(scene)
        scene.arc.restore_episodes(settings["episodes"])
        scene.snapshot = snapshot
        scene.settings = settings
        recent = await self.live.collect(person["id"], snapshot.epoch, settings["revision"])
        scene.arc.share_pulses(recent, settings.get("revoked", ()))
        return profile, persona, snapshot

    def _sync_score(self, arc, snapshot):
        automatic = snapshot.auto and self.affinity_enabled
        if arc.state.score == snapshot.score and arc.state.auto == automatic:
            return
        old = arc.state
        arc.state = Affinity(old.character_id, snapshot.score, auto=automatic, epoch=snapshot.epoch)
        arc.state.cooler_left = old.cooler_left
        if phase_index(old.score) != phase_index(snapshot.score) or old.auto != automatic:
            arc.clear_topic()

    @staticmethod
    def _view(arc, scene, profile, mode, task=None, topic=None, short=False, style_feedback=None):
        return arc.view(task or uuid4(), topic=topic, mode=mode, profile=profile,
                        quiet=scene.no_jokes, reduced=not profile["motion"], short=short,
                        initiative_enabled=True, touch_enabled=True, style_feedback=style_feedback)

    @staticmethod
    def _mood(view):
        v, e = view["valence"], view["energy"]
        return {"state": view["mood"], "v": v, "e": e, "intensity": max(abs(v), abs(e))}

    async def persona(self, person, draft=None, mode="chat", thread=None):
        scene = self.scene(person["id"])
        async with scene.lock:
            profile, saved, snapshot = await self._read(person, scene)
            current = draft if draft is not None else saved["persona"]
            arc = deepcopy(scene.arc, {id(self.clock): self.clock})
            if draft is not None:
                arc.p = draft
            same_task = thread is not None and thread == scene.current_thread and scene.mode == mode
            if not same_task:
                arc.clear_topic()
            task = (arc.previous.thread if arc.previous and not scene.topic else thread) if same_task else None
            view = self._view(arc, scene, profile, mode, task, scene.topic if same_task else None)
            return {"persona": current, "revision": saved["revision"],
                    "system": view["system"],
                    "cooler_left": scene.arc.state.cooler_left,
                    "policy": view["policy"], "mood": self._mood(view)}

    def _companion_state(self, scene, profile):
        arc = deepcopy(scene.arc, {id(self.clock): self.clock})
        view = self._view(arc, scene, profile, scene.mode, scene.current_thread, scene.topic)
        return {
            "affinity_mode": self._affinity_mode(profile),
            "preferences": scene.settings["preferences"], "revision": scene.settings["revision"],
            "memory_enabled": scene.settings["memory_enabled"],
            "episodes": [
                {"id": episode.answer, "occurred_at": episode.at, "topic": episode.topic,
                 "tag": episode.tag, "emotion": episode.feeling, "favorite": episode.favorite}
                for episode in reversed(scene.settings["episodes"])
            ],
            "mood": self._mood(view), "policy": view["policy"],
            "match": scene.settings["match"],
            "match_resolution_required": scene.settings["match_resolution_required"],
        }

    def _affinity_mode(self, profile):
        if not profile["auto"] or not self.affinity_enabled:
            return "off"
        return "active" if self.apply_affinity else "shadow"

    async def companion_state(self, person):
        scene = self.scene(person["id"])
        async with scene.lock:
            profile, _, _ = await self._read(person, scene)
            return self._companion_state(scene, profile)

    async def companion_preferences(self, person, revision, preferences):
        scene = self.scene(person["id"])
        async with scene.lock:
            try:
                await run_in_threadpool(profiles.companion_update, person, revision,
                                        preferences=preferences, now=self.clock())
            except profiles.RevisionConflict as error:
                raise HTTPException(409, str(error)) from None
            except ValueError as error:
                raise HTTPException(422, str(error)) from None
            profile, _, _ = await self._read(person, scene)
            return self._companion_state(scene, profile)

    async def companion_memory(self, person, revision, action, episode):
        scene = self.scene(person["id"])
        async with scene.lock:
            try:
                if action in {"enable", "pause"}:
                    await run_in_threadpool(profiles.companion_update, person, revision,
                                            memory_enabled=action == "enable", now=self.clock())
                elif action == "correct":
                    await run_in_threadpool(profiles.companion_correct, person, revision, episode, now=self.clock())
                else:
                    await run_in_threadpool(profiles.companion_forget, person, revision, answer_id=episode, now=self.clock())
            except profiles.RevisionConflict as error:
                raise HTTPException(409, str(error)) from None
            except ValueError as error:
                raise HTTPException(422, str(error)) from None
            profile, _, _ = await self._read(person, scene)
            return self._companion_state(scene, profile)

    async def _match(self, person, snapshot, thread, action, operation=None, match_id=None, outcome=None, **context):
        try:
            return await run_in_threadpool(profiles.companion_match, person, snapshot, thread, action,
                                           operation, match_id, outcome, **context)
        except profiles.RevisionConflict as error:
            raise HTTPException(409, str(error)) from None

    async def _outcome(self, scene, person, snapshot, thread, operation, kind, match_id, **context):
        result = await self._match(person, snapshot, thread, "record", operation, match_id, kind, **context)
        event = result["match_event"]
        if event["status"] == "recorded":
            scene.arc.scene(event["event_id"], kind)
        return result

    async def report_scene(self, person, thread, operation, kind, match_id=None, **context):
        scene = self.scene(person["id"])
        async with scene.lock:
            profile, _, snapshot = await self._read(person, scene)
            match = await self._outcome(scene, person, snapshot, thread, operation, kind, match_id, **context)
            return self._companion_state(scene, profile) | match

    async def manage_match(self, person, thread, action, operation, match_id=None, **context):
        scene = self.scene(person["id"])
        async with scene.lock:
            profile, _, snapshot = await self._read(person, scene)
            match = await self._match(person, snapshot, thread, action, operation, match_id, **context)
            return self._companion_state(scene, profile) | match

    async def preview_companion(self, person, options):
        profile, saved, snapshot, settings = await run_in_threadpool(
            profiles.companion_snapshot, person, now=self.clock())
        try:
            draft = parse_persona(options.persona) if options.persona is not None else saved["persona"]
            if draft["id"] != person["id"]:
                raise ValueError("Идентификатор характера должен совпасть с профилем.")
            return _simulate_companion(draft, profile, snapshot.score, settings["preferences"], options, self.clock())
        except ValueError as error:
            raise HTTPException(422, str(error)) from None

    async def prepare(self, person, request_id, body, *, allow_appraisal=True):
        appraisal_revision = self.appraisal_revision if allow_appraisal else None
        key = person["id"]
        scene = self.scene(key)
        async with scene.lock:
            if scene.active is not None:
                raise HTTPException(409, "Дождись завершения текущего диалога с героиней.")
            profile, _, snapshot = await self._read(person, scene)
            thread = body.thread_id or scene.thread
            topic = body.scenario
            same_context = (scene.current_thread, scene.mode, scene.topic) == (thread, body.mode, topic)
            related = body.related_answer_id
            prior = scene.answers.get(related) if same_context else None
            if related is not None and (prior is None or prior.thread != thread or not prior.focus):
                raise HTTPException(409, "Связь с советом утрачена. Можно отправить это как новый вопрос.")
            if not same_context:
                self._clear(scene)
            scene.current_thread, scene.mode, scene.topic = thread, body.mode, topic
            text = body.messages[-1].content
            normalized = " ".join(text.strip().casefold().rstrip(".!?").split())
            boundary = TONES.get(normalized) if not body.images and not body.send_as_is else None
            outcome = OUTCOMES.get(normalized) if not body.images and not body.send_as_is else None
            match = {}
            advice_task = None
            if boundary is not None:
                if boundary in {"no_jokes", "allow_jokes"}:
                    scene.no_jokes = boundary == "no_jokes"
                else:
                    scene.arc.feedback(scene.arc.event(boundary, scene.latest))
                    scene.cooler_revision += 1
                    scene.style_hint = None
                decision = Decision("hint", scene.comparison, "Тон изменён.")
            elif outcome is not None:
                match = await self._outcome(scene, person, snapshot, thread, request_id, outcome, getattr(body, "match_id", None))
                status = match["match_event"]["status"]
                message = {"recorded": "Результат матча учтён.", "duplicate": "Результат этого матча уже учтён.",
                           "conflict": "Для этого матча уже указан другой исход. Начни следующий матч.",
                           "stale": "Этот матч уже недоступен. Состояние матча обновлено.",
                           "unresolved": "Есть несколько прежних матчей. Начни следующий матч явной командой."}[status]
                decision = Decision("hint", "idle", message)
            elif getattr(body, "discuss_choice", False) and key == "yoruichi" and not related:
                advice_task = uuid4()
                decision = Decision("model", "idle")
            elif body.send_as_is:
                decision = Decision("model", "idle")
            else:
                decision = route(key, scene.comparison, text,
                                 compare_shortcut=text.strip().casefold() == COMPARE.casefold(),
                                 attachments=len(body.images), confirmed_topic=prior is not None,
                                 has_values=bool(re.search(r"\d", text)))
            scene.comparison = decision.state
            theme = advice_task or (prior.theme if prior is not None else thread if topic is not None else uuid4())
            response_topic = "choose" if advice_task else prior.topic if prior is not None else topic
            style = scene.style_hint if decision.kind == "model" else None
            if decision.kind == "model":
                if not body.model.strip():
                    raise HTTPException(409, "Выбери локальную модель для ответа.")
                if (request_id in scene.answers or any(job.turn.id == request_id for job in scene.pending)
                        or await run_in_threadpool(profiles.relationship_seen, person, snapshot, request_id)):
                    raise HTTPException(409, "Этот ответ уже обработан. Отправь новый запрос.")
                self.generating.add(request_id)
            pending = scene.arc.pending
            approval = pending if (prior is not None and (prior.alternatives or key != "yoruichi") and pending is not None
                                   and pending.answer == related and pending.thread == theme
                                   and pending.phase == phase_index(snapshot.score) and scene.arc.turn < pending.expires
                                   and not scene.arc.state.cooler_left) else None
            arc = deepcopy(scene.arc, {id(self.clock): self.clock})
            if style is None:
                arc.tone_hint = None
            view = self._view(arc, scene, profile, body.mode, theme, response_topic, short=bool(SHORT.search(text)),
                              style_feedback=style[1] if style else None)
            presentation = {"policy": view["policy"], "cooler_left": scene.arc.state.cooler_left,
                            "mood": self._mood(view), **match}
            instruction = view["system"]
            if advice_task:
                instruction += "\n" + CHOICE_INSTRUCTION
            elif getattr(body, "compact_reply", False):
                instruction += "\n" + (COMPACT_COMPARE_INSTRUCTION if body.images else COMPACT_INSTRUCTION)
            elif getattr(body, "return_to_overlay", False) and body.images:
                instruction += "\n" + OVERLAY_COMPARE_INSTRUCTION
            turn = Turn(request_id, thread, theme, person, body.model, body.mode, text, related, snapshot,
                        instruction, decision, response_topic, action_author(text), presentation,
                        advice_task, style, approval, scene.cooler_revision, appraisal_revision)
            scene.active = turn
        return turn

    @staticmethod
    def _advice(turn, reply):
        if turn.advice_task is not None:
            options = CHOICE_OPTIONS.findall(reply)
            normalized = [_choice_option(option) for _, option in options]
            if (len(options) == 2 and [number for number, _ in options] == ["1", "2"]
                    and all(normalized) and normalized[0] != normalized[1]
                    and CHOICE_OWNER.search(reply) and CHOICE_COST.search(reply)):
                return "independence"
            return ""
        advice = GUIDED.get(turn.text.strip(), "")
        if advice == "precision" and not re.search(r"\b(?:пере)?проверь|\bсверь", reply.casefold()):
            return ""
        if advice == "creativity" and not re.search(r"\bиспытай|\bпопробуй|\bпротестируй", reply.casefold()):
            return ""
        return "courage" if advice == "creativity" and turn.topic == "try" else advice

    @staticmethod
    def _consistent_scope(first, second):
        return (first.epoch, first.persona_revision, first.memory_revision, first.auto) == (
            second.epoch, second.persona_revision, second.memory_revision, second.auto)

    async def release(self, turn, outcome, reply):
        scene = self.scene(turn.person["id"])
        async with scene.lock:
            self.generating.discard(turn.id)
            if scene.active is not turn:
                return
            scene.active = None
            advice = ""
            if (outcome == "done" and turn.decision.kind == "model" and reply.strip()
                    and self._consistent_scope(turn.snapshot, scene.snapshot)):
                advice = self._finish_turn(scene, turn, reply)
        if outcome != "done" or turn.decision.kind != "model":
            await self.launch_analysis(turn)
        return bool(advice)

    def _finish_turn(self, scene, turn, reply):
        advice = self._advice(turn, reply)
        # Keep only verified answer metadata, no retained model text.
        scene.answers[turn.id] = Answer(turn.thread, turn.theme, advice, turn.topic, bool(turn.advice_task and advice))
        if len(scene.answers) > 64:
            old_id, _ = scene.answers.popitem(last=False)
            scene.feedback.pop(old_id, None)
            scene.approved.discard(old_id)
        scene.latest = turn.id
        if scene.style_hint == turn.style_hint:
            scene.style_hint = None
        now = self.clock()
        event = scene.arc.event("done", turn.id, text=turn.text, day=now.date())
        remaining = scene.arc.state.cooler_left
        scene.arc.finish(event, thread=turn.theme, reply_focus=advice, related_answer_id=turn.related,
                         topic=turn.topic, mode=turn.mode, fictional=turn.author != "user")
        if turn.cooler_revision != scene.cooler_revision or not turn.presentation["cooler_left"]:
            scene.arc.state.cooler_left = remaining
        turn.presentation["cooler_left"] = scene.arc.state.cooler_left
        if not self.affinity_enabled or turn.appraisal_revision != self.appraisal_revision:
            return advice
        if len(scene.pending) < ANALYSIS_LIMIT:
            payload = None if not turn.snapshot.auto or turn.author != "user" else assessment_request(
                scene.arc.p, turn.text, self.appraisal_model or turn.model, score=turn.snapshot.score)
            scene.pending.append(Analysis(turn, event, scene.arc.mood()[0], now, payload,
                                          monotonic() + ANALYSIS_TTL))
        else:
            LOG.info("Companion appraisal skipped: queue full")
        return advice

    async def launch_analysis(self, turn):
        if self.generating:
            return
        for scene in tuple(self.scenes.values()):
            async with scene.lock:
                self._start_analysis(scene)

    def _start_analysis(self, scene):
        if self.closing or self.generating or scene.job is not None:
            return
        while scene.pending and scene.pending[0].deadline <= monotonic():
            scene.pending.popleft()
        if scene.pending:
            analysis = scene.pending[0]
            task = asyncio.create_task(self._analyse(scene, analysis))
            self.analysis_tasks.add(task)
            task.add_done_callback(self.analysis_tasks.discard)
            scene.job = task

    async def _analyse(self, scene, analysis):
        if analysis.payload is not None:
            try:
                async with self.scheduler.background(deadline=analysis.deadline):
                    if not self.generating:
                        analysis.result = await self._request_appraisal(analysis)
                        analysis.payload = None
            except TimeoutError:
                LOG.info("Companion appraisal skipped: queue deadline expired")

        async with scene.lock:
            if scene.job is asyncio.current_task():
                try:
                    if self.generating:
                        return
                    if analysis.payload is None or analysis.deadline <= monotonic():
                        scene.pending.popleft()
                    if analysis.payload is None and analysis.deadline > monotonic():
                        await self._settle(scene, analysis, analysis.result)
                finally:
                    scene.job = None
                self._start_analysis(scene)

    @staticmethod
    async def _request_appraisal(analysis):
        timeout = min(8, analysis.deadline - monotonic())
        try:
            async with asyncio.timeout(timeout):
                async with local_chat.llm(timeout) as client:
                    response = await client.post("chat/completions", json=analysis.payload)
                    raw = response.raise_for_status().json()["choices"][0]["message"]["content"]
                    return parse_assessment(raw, analysis.turn.text)
        except (httpx.HTTPError, TimeoutError, ValueError, IndexError, KeyError, TypeError, RecursionError):
            LOG.info("Companion appraisal skipped: unavailable result")
        return None

    @staticmethod
    def _episode_topic(turn, appraisal):
        if turn.author != "user" or appraisal is None:
            return None
        if turn.topic:
            return turn.topic
        matches = [topic for topic, cues in TOPIC_EVIDENCE.items()
                   if all(re.search(cue, turn.text, re.I) for cue in cues)]
        if len(matches) == 1 and TOPICS[matches[0]][0] == appraisal.tag:
            return matches[0]

    async def _settle(self, scene, analysis, appraisal):
        turn = analysis.turn
        current = scene.snapshot
        if not self._consistent_scope(turn.snapshot, current):
            return
        approval = turn.approved_choice
        qualified = (approval is not None and scene.arc.pending == approval and approval.phase == phase_index(current.score)
                     and scene.feedback.get(approval.answer) == "like")
        weights = action_weights(scene.arc.p, current.score)
        if (turn.mode in {"game", "rpg", "defeat"} and appraisal is not None
                and appraisal.tag in {"contempt", "recklessness"}):
            appraisal = None
        candidate = _entry(analysis.event, appraisal, weights) if self.affinity_enabled and current.auto and turn.author == "user" else None
        bonus = approval.answer if qualified and candidate is not None and candidate.tag == approval.focus else None
        topic = self._episode_topic(turn, appraisal)
        try:
            stored = await run_in_threadpool(
                profiles.record_companion, turn.person, current, event_id=analysis.event.event_id,
                answer_id=turn.id, entry=candidate, task=turn.theme, topic=topic,
                mood=analysis.mood, now=analysis.completed, apply=self.apply_affinity, approval=bonus,
            )
        except (sqlite3.Error, OSError):
            stored = None
        if stored is None:
            LOG.info("Companion appraisal skipped: stale or unavailable storage")
            return
        scene.snapshot = stored.snapshot
        if stored.approval_used and scene.arc.pending == approval:
            scene.arc.pending = None
        if stored.pulse is not None:
            scene.arc.add_pulse(turn.id, *stored.pulse)
        if stored.episode is not None:
            scene.arc.restore_episodes((*scene.arc.episodes, stored.episode))
        self._sync_score(scene.arc, stored.snapshot)

    async def feedback(self, person, reaction):
        scene = self.scene(person["id"])
        async with scene.lock:
            profile, _, _ = await self._read(person, scene)
            answer_id = reaction.message_id
            answer = scene.answers.get(answer_id)
            if answer is None or (reaction.thread_id is not None and reaction.thread_id != answer.thread):
                raise HTTPException(409, "Оценить можно только завершённый ответ этой героини в текущем разговоре.")
            previous = scene.feedback.get(answer_id)
            kind = {"warm": "like", "less": "cooler", "none": "resume_tone" if previous == "cooler" else "undo"}.get(
                reaction.feedback, reaction.feedback)
            if kind == "cooler" and answer_id != scene.latest:
                raise HTTPException(409, "Измени тон у последнего завершённого ответа.")
            if previous != kind:
                scene.feedback[answer_id] = kind
                if kind == "like" and answer_id == scene.latest and answer_id not in scene.approved:
                    scene.approved.add(answer_id)
                    style = scene.arc.feedback(scene.arc.event(kind, answer_id))
                    if not scene.arc.state.cooler_left and style in {"style_only", "noticed"}:
                        scene.style_hint = (answer_id, style)
                elif kind != "like":
                    scene.arc.feedback(scene.arc.event(kind, answer_id))
                    if kind in {"undo", "cooler"}:
                        waiting = [job.turn for job in scene.pending]
                        if scene.active is not None:
                            waiting.append(scene.active)
                        for turn in waiting:
                            if turn.approved_choice is not None and turn.approved_choice.answer == answer_id:
                                turn.approved_choice = None
                    if kind in {"cooler", "resume_tone"}:
                        scene.cooler_revision += 1
                    if kind == "cooler" or (scene.style_hint is not None and scene.style_hint[0] == answer_id):
                        scene.style_hint = None
            arc = deepcopy(scene.arc, {id(self.clock): self.clock})
            view = self._view(arc, scene, profile, scene.mode, answer.theme, scene.topic)
            return dict(profile, cooler_left=scene.arc.state.cooler_left,
                        policy=view["policy"], mood=self._mood(view), affinity_mode=self._affinity_mode(profile))

    async def clear(self, key, thread=None):
        scene = self.scene(key)
        async with scene.lock:
            self._discard_analyses(scene, thread)
            if thread is None or thread == scene.current_thread:
                active = scene.active
                if active is not None:
                    self.generating.discard(active.id)
                scene.active = None
                self._clear(scene)
                scene.current_thread = None
                scene.topic = None
            else:
                active = None
        await self.launch_analysis(active)
        return active.id if active is not None else None

    async def discard_appraisals(self):
        self.appraisal_revision += 1
        for scene in tuple(self.scenes.values()):
            async with scene.lock:
                self._discard_analyses(scene)
        tasks = tuple(self.analysis_tasks)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    async def shutdown(self):
        self.closing = True
        await self.discard_appraisals()
