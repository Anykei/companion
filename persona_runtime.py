"""Server-owned conversation context and deferred local appraisal."""

import asyncio
import os
import re
import sqlite3
from collections import OrderedDict
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from time import monotonic
from uuid import UUID, uuid4

import httpx
from fastapi import HTTPException
from starlette.concurrency import run_in_threadpool

import local_chat
import profiles
from live_mood import LiveMood
from persona.affinity import Affinity, Appraisal, _entry
from persona.appraisal import assessment_request, parse_assessment
from persona.arc import action_weights
from persona.conversation import Decision, route
from persona.emotions import Companion, TOPICS
from persona.persona_core import parse_persona, phase_index

COMPARE = "Сравни две карточки. Что изменилось в цифрах и насколько это важно?"
VERIFY = "Как самостоятельно перепроверить цифры?"
TRY_BUILD = "Как испытать новую сборку в тренировочном бою?"
GUIDED = {VERIFY: "precision", TRY_BUILD: "creativity"}
TONES = {"чуть сдержаннее": "cooler", "верни обычный тон": "resume_tone",
         "говори без шуток": "no_jokes", "можно шутить": "allow_jokes"}
OUTCOMES = {"я выиграл матч": "win", "я выиграла матч": "win", "мы выиграли матч": "win",
            "я проиграл матч": "loss", "я проиграла матч": "loss", "мы проиграли матч": "loss"}
SHORT = re.compile(r"^(?:(?:пожалуйста,? )?(?:ответь|скажи|объясни) )?(?:кратко|коротко|в двух словах)(?:[,.:!? ]|$)", re.I)
FICTION = re.compile(r"\b(?:мой персонаж|моя героиня|в роли|от лица|npc|нпс)\b", re.I)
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
    fictional: bool = False
    presentation: dict = field(default_factory=dict)


@dataclass(frozen=True)
class Answer:
    thread: UUID
    theme: UUID
    focus: str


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
    pending: Turn | None = None
    job: asyncio.Task | None = None
    latest: UUID | None = None
    answers: OrderedDict = field(default_factory=OrderedDict)
    feedback: dict = field(default_factory=dict)
    queued: list = field(default_factory=list)


class PersonaRuntime:
    def __init__(self):
        self.scenes = {}
        self.generating = set()
        # Calibration is neutral in the real profile. The server operator can
        # enable writing only after validating the chosen local model.
        self.apply_affinity = os.getenv("COMPANION_AFFINITY_MODE") == "active"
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
        scene.queued.clear()

    async def _read(self, person, scene):
        profile, persona, snapshot, settings = await run_in_threadpool(
            profiles.companion_snapshot, person, now=self.clock())
        previous = scene.snapshot
        different_epoch = previous is None or previous.epoch != snapshot.epoch
        if different_epoch or previous.persona_revision != snapshot.persona_revision:
            cooler = scene.arc.state.cooler_left if scene.arc is not None and not different_epoch else 0
            scene.arc = Companion(persona["persona"], snapshot.score, auto=snapshot.auto,
                                  epoch=snapshot.epoch, clock=self.clock,
                                  preferences=settings["preferences"], memory=settings["memory_enabled"])
            scene.arc.state.cooler_left = cooler
            self._clear(scene)
        else:
            arc = scene.arc
            if arc.pref != settings["preferences"]:
                arc.change_preferences(settings["preferences"])
                self._clear(scene)
            if scene.settings["revision"] != settings["revision"]:
                for source in settings.get("revoked", ()):
                    arc.forget(source)
                self._clear(scene)
            arc.remember(settings["memory_enabled"])
            if snapshot.score != previous.score or snapshot.auto != previous.auto:
                self._sync_score(arc, snapshot)
            if previous.revision != snapshot.revision:
                self._clear(scene)
        scene.arc.restore_episodes(settings["episodes"])
        scene.snapshot = snapshot
        scene.settings = settings
        recent = await self.live.collect(person["id"], snapshot.epoch, settings["revision"])
        scene.arc.share_pulses(recent, settings.get("revoked", ()))
        return profile, persona, snapshot

    @staticmethod
    def _sync_score(arc, snapshot):
        if arc.state.score == snapshot.score and arc.state.auto == snapshot.auto:
            return
        old = arc.state
        arc.state = Affinity(old.character_id, snapshot.score, auto=snapshot.auto, epoch=snapshot.epoch)
        arc.state.cooler_left = old.cooler_left
        if phase_index(old.score) != phase_index(snapshot.score) or old.auto != snapshot.auto:
            arc.clear_topic()

    @staticmethod
    def _view(arc, scene, profile, mode, task=None, topic=None, short=False):
        return arc.view(task or uuid4(), topic=topic, mode=mode, profile=profile,
                        quiet=scene.no_jokes, reduced=not profile["motion"], short=short,
                        initiative_enabled=True, touch_enabled=True)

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
            "preferences": scene.settings["preferences"], "revision": scene.settings["revision"],
            "memory_enabled": scene.settings["memory_enabled"],
            "episodes": [
                {"id": episode.answer, "occurred_at": episode.at, "topic": episode.topic,
                 "tag": episode.tag, "emotion": episode.feeling, "favorite": episode.favorite}
                for episode in reversed(scene.settings["episodes"])
            ],
            "mood": self._mood(view), "policy": view["policy"],
        }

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

    async def _outcome(self, scene, person, snapshot, source, kind):
        if await run_in_threadpool(profiles.companion_scene, person, snapshot, source):
            scene.arc.scene(source, kind)

    async def report_scene(self, person, thread, source, kind):
        scene = self.scene(person["id"])
        async with scene.lock:
            profile, _, snapshot = await self._read(person, scene)
            if scene.active is not None and scene.active.thread != thread:
                raise HTTPException(409, "Дождись завершения ответа в другом разговоре.")
            await self._outcome(scene, person, snapshot, source, kind)
            return self._companion_state(scene, profile)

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

    async def _interrupt_analyses(self):
        for scene in tuple(self.scenes.values()):
            async with scene.lock:
                await self._drain(scene)

    async def _drain(self, scene):
        if scene.job is not None:
            scene.job.cancel()
            scene.job = None
        if scene.pending is not None:
            await self._settle(scene, None)

    async def prepare(self, person, request_id, body):
        await self._interrupt_analyses()
        key = person["id"]
        scene = self.scene(key)
        async with scene.lock:
            if scene.active is not None:
                raise HTTPException(409, "Дождись завершения текущего диалога с героиней.")
            # An answer can finish after the shared sweep and before this lock.
            await self._drain(scene)
            profile, _, snapshot = await self._read(person, scene)
            thread = body.thread_id or scene.thread
            topic = body.scenario
            if scene.current_thread != thread or scene.mode != body.mode or scene.topic != topic:
                self._clear(scene)
            scene.current_thread, scene.mode, scene.topic = thread, body.mode, topic
            related = body.related_answer_id
            prior = scene.answers.get(related)
            if related is not None and (prior is None or prior.thread != thread or not prior.focus):
                raise HTTPException(409, "Этот совет больше не относится к текущему разговору.")
            text = body.messages[-1].content
            normalized = " ".join(text.strip().casefold().rstrip(".!?").split())
            boundary = TONES.get(normalized) if not body.images and not body.send_as_is else None
            outcome = OUTCOMES.get(normalized) if not body.images and not body.send_as_is else None
            if boundary is not None:
                if boundary in {"no_jokes", "allow_jokes"}:
                    scene.no_jokes = boundary == "no_jokes"
                else:
                    scene.arc.feedback(scene.arc.event(boundary, scene.latest))
                decision = Decision("hint", scene.comparison, "Тон изменён.")
            elif outcome is not None:
                await self._outcome(scene, person, snapshot, request_id, outcome)
                decision = Decision("hint", "idle", "Результат матча учтён.")
            elif body.send_as_is:
                decision = Decision("model", "idle")
            else:
                decision = route(key, scene.comparison, text,
                                 compare_shortcut=text.strip().casefold() == COMPARE.casefold(),
                                 attachments=len(body.images), confirmed_topic=prior is not None,
                                 has_values=bool(re.search(r"\d", text)))
            scene.comparison = decision.state
            theme = thread if topic is not None else prior.theme if prior is not None else uuid4()
            arc = scene.arc
            if decision.kind == "model":
                if not body.model.strip():
                    raise HTTPException(409, "Выбери локальную модель для ответа.")
                if await run_in_threadpool(profiles.relationship_seen, person, snapshot, request_id):
                    raise HTTPException(409, "Этот ответ уже обработан. Отправь новый запрос.")
                self.generating.add(request_id)
            else:
                arc = deepcopy(arc, {id(self.clock): self.clock})
            view = self._view(arc, scene, profile, body.mode, theme, topic, short=bool(SHORT.search(text)))
            presentation = {"policy": view["policy"], "cooler_left": scene.arc.state.cooler_left,
                            "mood": self._mood(view)}
            turn = Turn(request_id, thread, theme, person, body.model, body.mode, text, related, snapshot,
                        view["system"], decision, topic, bool(FICTION.search(text)), presentation)
            scene.active = turn
            return turn

    async def release(self, turn, outcome, reply):
        scene = self.scene(turn.person["id"])
        async with scene.lock:
            self.generating.discard(turn.id)
            if scene.active is not turn:
                return
            scene.active = None
            if outcome != "done":
                scene.arc.finish(scene.arc.event("cancelled", turn.id), thread=turn.theme)
                self._clear(scene)
                return
            if turn.decision.kind != "model" or not reply.strip():
                return
            advice = GUIDED.get(turn.text.strip(), "")
            if advice == "precision" and not re.search(r"\b(?:пере)?проверь|\bсверь", reply.casefold()):
                advice = ""
            if advice == "creativity" and not re.search(r"\bиспыта[й]|\bпопробуй|\bпротестируй", reply.casefold()):
                advice = ""
            if advice == "creativity" and turn.topic == "try":
                advice = "courage"
            # Keep only verified answer metadata, no retained text of either side.
            scene.answers[turn.id] = Answer(turn.thread, turn.theme, advice)
            if len(scene.answers) > 64:
                old_id, _ = scene.answers.popitem(last=False)
                scene.feedback.pop(old_id, None)
            scene.latest = turn.id
            scene.pending = turn
            return bool(advice)

    async def launch_analysis(self, turn):
        scene = self.scene(turn.person["id"])
        async with scene.lock:
            if scene.pending is not turn:
                return
            payload = None if self.generating or not turn.snapshot.auto or turn.fictional else assessment_request(
                scene.arc.p, turn.text, self.appraisal_model or turn.model, score=turn.snapshot.score)
            if payload is None:
                await self._settle(scene, None)
            else:
                scene.job = asyncio.create_task(self._analyse(scene, turn, payload))

    async def _analyse(self, scene, turn, payload):
        result = None
        try:
            async with asyncio.timeout(8):
                async with local_chat.llm(8) as client:
                    response = await client.post("chat/completions", json=payload)
                    raw = response.raise_for_status().json()["choices"][0]["message"]["content"]
                    result = parse_assessment(raw, turn.text)
        except (httpx.HTTPError, TimeoutError, ValueError, IndexError, KeyError, TypeError, RecursionError):
            pass
        async with scene.lock:
            if scene.pending is turn:
                scene.job = None
                await self._settle(scene, result)

    async def _settle(self, scene, appraisal):
        turn = scene.pending
        scene.pending = None
        queued, scene.queued = scene.queued, []
        answer = scene.answers.get(turn.id)
        if answer is None:
            return
        now = self.clock()
        event = scene.arc.event("done", turn.id, text=turn.text, day=now.date())
        memory = scene.arc.pending
        qualified = (memory is not None and memory.thread == turn.theme and memory.answer == turn.related
                     and memory.phase == phase_index(turn.snapshot.score) and scene.arc.turn < memory.expires
                     and not scene.arc.state.cooler_left)
        weights = action_weights(scene.arc.p, turn.snapshot.score, memory.focus if qualified else None)
        if turn.mode in {"game", "rpg", "defeat"}:
            if appraisal is not None and appraisal.tag in {"contempt", "recklessness"}:
                appraisal = None
        candidate = _entry(event, appraisal, weights) if turn.snapshot.auto and not turn.fictional else None
        try:
            stored = await run_in_threadpool(
                profiles.record_companion, turn.person, turn.snapshot, event_id=event.event_id,
                answer_id=turn.id, entry=candidate, task=turn.theme, topic=turn.topic,
                mood=scene.arc.mood()[0], now=now, apply=self.apply_affinity,
            )
        except (sqlite3.Error, OSError):
            stored = None
        if stored is None:
            self._clear(scene)
            return
        scene.snapshot = stored.snapshot
        scene.arc.finish(event, thread=turn.theme, reply_focus=answer.focus,
                         related_answer_id=turn.related, topic=turn.topic, mode=turn.mode, fictional=turn.fictional)
        if candidate is not None and qualified and candidate.tag == memory.focus:
            scene.arc.pending = None
        if stored.pulse is not None:
            scene.arc.add_pulse(turn.id, *stored.pulse)
        if stored.episode is not None:
            scene.arc.restore_episodes((*scene.arc.episodes, stored.episode))
        self._sync_score(scene.arc, stored.snapshot)
        for action, answer_id in queued:
            scene.arc.feedback(scene.arc.event(action, answer_id))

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
                if scene.pending is not None and scene.pending.id == answer_id and kind in {"like", "undo"}:
                    scene.queued.append((kind, answer_id))
                elif kind != "like" or answer_id == scene.latest:
                    scene.arc.feedback(scene.arc.event(kind, answer_id))
            arc = deepcopy(scene.arc, {id(self.clock): self.clock})
            view = self._view(arc, scene, profile, scene.mode, answer.theme, scene.topic)
            return dict(profile, cooler_left=scene.arc.state.cooler_left,
                        policy=view["policy"], mood=self._mood(view))

    async def clear(self, key, thread=None):
        scene = self.scene(key)
        async with scene.lock:
            if thread is not None and thread != scene.current_thread:
                return
            active = scene.active
            if active is not None:
                self.generating.discard(active.id)
            scene.active = None
            scene.pending = None
            if scene.job is not None:
                scene.job.cancel()
                scene.job = None
            self._clear(scene)
            scene.current_thread = None
            scene.topic = None
            return active.id if active is not None else None
