"""Server-owned conversation context and deferred local appraisal."""

import asyncio
import os
import re
import sqlite3
from collections import OrderedDict
from dataclasses import dataclass, field
from uuid import UUID, uuid4

import httpx
from fastapi import HTTPException
from starlette.concurrency import run_in_threadpool

import local_chat
import profiles
from persona.affinity import _entry
from persona.appraisal import assessment_request, parse_assessment
from persona.arc import CharacterArc, action_weights
from persona.conversation import Decision, route
from persona.persona_core import phase_index, policy, render

COMPARE = "Сравни две карточки. Что изменилось в цифрах и насколько это важно?"
VERIFY = "Как самостоятельно перепроверить цифры?"
TRY_BUILD = "Как испытать новую сборку в тренировочном бою?"
GUIDED = {VERIFY: "precision", TRY_BUILD: "creativity"}
TONES = {"чуть сдержаннее": "cooler", "верни обычный тон": "resume_tone",
         "говори без шуток": "no_jokes", "можно шутить": "allow_jokes"}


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
    boundary: str | None = None


@dataclass(frozen=True)
class Answer:
    thread: UUID
    theme: UUID
    focus: str


@dataclass
class Scene:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    arc: CharacterArc | None = None
    snapshot: object | None = None
    thread: UUID = field(default_factory=uuid4)
    current_thread: UUID | None = None
    mode: str = "chat"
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

    @staticmethod
    def _read(person):
        return profiles.conversation_snapshot(person)

    def _sync(self, scene, persona, snapshot):
        previous = scene.snapshot
        if (previous is None or previous.epoch != snapshot.epoch
                or previous.persona_revision != snapshot.persona_revision
                or previous.auto != snapshot.auto or previous.score != snapshot.score
                or previous.revision != snapshot.revision):
            scene.arc = CharacterArc(persona["persona"], snapshot.score, auto=snapshot.auto, epoch=snapshot.epoch)
            self._clear(scene)
        scene.snapshot = snapshot

    @staticmethod
    def _policy(scene, persona, profile, mode):
        return policy(persona, touch_enabled=True, motion=profile["motion"],
                      quiet=mode == "defeat", cooler_left=scene.arc.state.cooler_left)

    async def persona(self, person, draft=None, mode="chat", thread=None):
        scene = self.scene(person["id"])
        async with scene.lock:
            profile, saved, snapshot = await run_in_threadpool(self._read, person)
            self._sync(scene, saved, snapshot)
            current = draft if draft is not None else saved["persona"]
            settings = dict(profile, cooler_left=scene.arc.state.cooler_left)
            if scene.no_jokes:
                settings.update(tone="calm", romance=False)
            hint = scene.arc.tone_hint if thread is not None and thread == scene.current_thread and scene.mode == mode else None
            return {"persona": current, "revision": saved["revision"],
                    "system": render(current, mode, settings, feedback=hint),
                    "cooler_left": scene.arc.state.cooler_left,
                    "policy": self._policy(scene, current, profile, mode)}

    async def _interrupt_analyses(self):
        for scene in tuple(self.scenes.values()):
            async with scene.lock:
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
            profile, persona, snapshot = await run_in_threadpool(self._read, person)
            self._sync(scene, persona, snapshot)
            thread = body.thread_id or scene.thread
            if scene.current_thread != thread or scene.mode != body.mode:
                self._clear(scene)
            scene.current_thread, scene.mode = thread, body.mode
            related = body.related_answer_id
            prior = scene.answers.get(related)
            if related is not None and (prior is None or prior.thread != thread or not prior.focus):
                raise HTTPException(409, "Этот совет больше не относится к текущему разговору.")
            text = body.messages[-1].content
            normalized = " ".join(text.strip().casefold().rstrip(".!?").split())
            boundary = TONES.get(normalized) if not body.images and not body.send_as_is else None
            if boundary is not None:
                if boundary in {"no_jokes", "allow_jokes"}:
                    scene.no_jokes = boundary == "no_jokes"
                else:
                    scene.arc.feedback(scene.arc.event(boundary, scene.latest))
                decision = Decision("hint", scene.comparison, "Тон изменён.")
            elif body.send_as_is:
                decision = Decision("model", "idle")
            else:
                decision = route(key, scene.comparison, text,
                                 compare_shortcut=text.strip().casefold() == COMPARE.casefold(),
                                 attachments=len(body.images), confirmed_topic=prior is not None,
                                 has_values=bool(re.search(r"\d", text)))
            scene.comparison = decision.state
            theme = prior.theme if prior is not None else uuid4()
            settings = dict(profile)
            if scene.no_jokes:
                settings.update(tone="calm", romance=False)
            instruction = ""
            if decision.kind == "model":
                if not body.model.strip():
                    raise HTTPException(409, "Выбери локальную модель для ответа.")
                if await run_in_threadpool(profiles.relationship_seen, person, snapshot, request_id):
                    raise HTTPException(409, "Этот ответ уже обработан. Отправь новый запрос.")
                instruction = scene.arc.next_prompt(theme, body.mode, settings)
                self.generating.add(request_id)
            turn = Turn(request_id, thread, theme, person, body.model, body.mode, text,
                        related, snapshot, instruction, decision, boundary)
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
            payload = None if self.generating or not turn.snapshot.auto else assessment_request(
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
        event = scene.arc.event("done", turn.id, text=turn.text)
        memory = scene.arc.pending
        qualified = (memory is not None and memory.thread == turn.theme and memory.answer == turn.related
                     and memory.phase == phase_index(turn.snapshot.score) and scene.arc.turn < memory.expires
                     and not scene.arc.state.cooler_left)
        weights = action_weights(scene.arc.p, turn.snapshot.score, memory.focus if qualified else None)
        if turn.mode in {"game", "rpg", "defeat"}:
            weights = {tag: max(0, weight) for tag, weight in weights.items()}
        candidate = _entry(event, appraisal, weights) if turn.snapshot.auto else None
        try:
            stored = await run_in_threadpool(
                profiles.record_relationship, turn.person, turn.snapshot, event_id=event.event_id,
                answer_id=turn.id, day=event.day, entry=candidate, apply=self.apply_affinity,
            )
        except (sqlite3.Error, OSError):
            stored = None
        if stored is None:
            self._clear(scene)
            return
        scene.snapshot = stored
        scene.arc.finish(event, thread=turn.theme, reply_focus=scene.answers[turn.id].focus,
                         related_answer_id=turn.related)
        if candidate is not None and qualified and candidate.tag == memory.focus:
            scene.arc.pending = None
        if scene.arc.state.score != stored.score:
            cooler = scene.arc.state.cooler_left
            scene.arc = CharacterArc(scene.arc.p, stored.score, auto=stored.auto, epoch=stored.epoch)
            scene.arc.state.cooler_left = cooler
        for action, answer_id in queued:
            scene.arc.feedback(scene.arc.event(action, answer_id))

    async def feedback(self, person, reaction):
        scene = self.scene(person["id"])
        async with scene.lock:
            profile, persona, snapshot = await run_in_threadpool(self._read, person)
            self._sync(scene, persona, snapshot)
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
            return dict(profile, cooler_left=scene.arc.state.cooler_left,
                        policy=self._policy(scene, persona["persona"], profile, scene.mode))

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
            return active.id if active is not None else None
