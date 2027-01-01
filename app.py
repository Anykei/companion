"""Loopback browser API and authenticated desktop service."""

import asyncio
import base64
import io
import json
import secrets
import sqlite3
import struct
import sys
from contextlib import aclosing, asynccontextmanager
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

import uvicorn
from fastapi import APIRouter, FastAPI, HTTPException, Request, Response
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers, MutableHeaders

import desktop_runtime
import local_chat as provider
from model_routes import BackendId, ModelRoute, ModelRoutes, RouteError
import profiles
from persona.persona_core import parse_persona
from persona_runtime import PersonaRuntime

ROOT = Path(__file__).resolve().parent
HOSTS = {"127.0.0.1:8765", "localhost:8765"}
MAX_IMAGE_BYTES = 6 * 1024**2
MAX_IMAGE_DIMENSION = 16_384
MAX_IMAGE_PIXELS = 40_000_000
MAX_REQUEST_BYTES = 20 * 1024**2
IMAGE_FORMATS = {f"data:image/{name.lower()};base64": name for name in ("PNG", "JPEG", "WEBP")}
Situation = Literal["chat", "work", "game", "rpg", "defeat"]
Scenario = Literal["compare", "try", "rescue", "choose", "improvise", "joke"]
Outcome = Literal["win", "loss"]
common_routes = APIRouter()
browser_routes = APIRouter()
desktop_routes = APIRouter()


class LocalOnly:
    def __init__(self, app, *, port, token):
        self.app = app
        self.hosts = HOSTS if token is None else {f"127.0.0.1:{port}"}
        self.auth = None if token is None else f"Bearer {token}".encode("ascii")

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        host = headers.get("host")
        origin = headers.get("origin")
        if (host not in self.hosts or headers.get("sec-fetch-site") in {"cross-site", "same-site"}
                or origin not in (None, f"http://{host}") or (self.auth is not None and origin is not None)):
            deny = JSONResponse({"detail": "Доступ разрешён только с этой страницы."}, 403)
            await deny(scope, receive, send)
            return
        if self.auth is not None:
            authorization = headers.get("authorization", "").encode("latin-1")
            if not secrets.compare_digest(authorization, self.auth):
                deny = JSONResponse({"detail": "Нет доступа к локальной службе."}, 401)
                await deny(scope, receive, send)
                return
        if scope["method"] in {"POST", "PUT"}:
            size = headers.get("content-length", "")
            if (not size.isascii() or not size.isdecimal() or len(size) > 9
                    or int(size) > MAX_REQUEST_BYTES or "transfer-encoding" in headers):
                too_large = JSONResponse({"detail": "Запрос слишком большой. Уменьши изображения."}, 413)
                await too_large(scope, receive, send)
                return

        async def send_private(message):
            if message["type"] == "http.response.start":
                output = MutableHeaders(scope=message)
                output["Cache-Control"] = "no-store"
                output["X-Frame-Options"] = "DENY"
            await send(message)

        await self.app(scope, receive, send_private)


async def invalid_request(request, _error):
    if request.url.path.startswith("/api/profiles"):
        return JSONResponse({"detail": "Проверь настройки профиля и допустимые значения."}, 422)
    if request.url.path == "/api/settings":
        return JSONResponse({"detail": "Проверь параметры приложения."}, 422)
    return JSONResponse({"detail": "Проверь модель, сообщения и формат изображений."}, 422)


async def storage_failure(_request, _error):
    return JSONResponse({"detail": "Не удалось открыть хранилище. Проверь доступ к папке данных."}, 503)


def _validate_image(url):
    header, _, data = url.partition(",")
    expected_format = IMAGE_FORMATS.get(header)
    if expected_format is None:
        raise ValueError("Неподдерживаемый тип изображения.")
    if not data or len(data) > 4 * ((MAX_IMAGE_BYTES + 2) // 3):
        raise ValueError("Недопустимый размер файла.")
    raw = base64.b64decode(data, validate=True)
    if len(raw) > MAX_IMAGE_BYTES:
        raise ValueError("Недопустимый размер файла.")
    try:
        with Image.open(io.BytesIO(raw), formats=[expected_format]) as image:
            width, height = image.size
            if (not 0 < width <= MAX_IMAGE_DIMENSION or not 0 < height <= MAX_IMAGE_DIMENSION
                    or width * height > MAX_IMAGE_PIXELS or getattr(image, "is_animated", False)):
                raise ValueError("Недопустимые параметры изображения.")
            image.verify()
        with Image.open(io.BytesIO(raw), formats=[expected_format]) as image:
            image.load()
    except (OSError, EOFError, SyntaxError, struct.error, Image.DecompressionBombError) as error:
        raise ValueError("Повреждённое изображение.") from error


class Message(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=32_768)


class Chat(BaseModel):
    character: str = Field(min_length=1, max_length=128)
    model: str = Field(default="", max_length=512)
    messages: list[Message] = Field(min_length=1, max_length=100)
    images: list[str] = Field(default_factory=list, max_length=2)
    images_confirmed: bool = Field(default=False, strict=True)
    request_id: UUID | None = None
    thread_id: UUID | None = None
    match_id: UUID | None = None
    mode: Situation = "chat"
    scenario: Scenario | None = None
    related_answer_id: UUID | None = None
    discuss_choice: bool = False
    send_as_is: bool = False
    compare_shortcut: bool = False
    route: ModelRoute | None = None

    @field_validator("images")
    @classmethod
    def validate_images(cls, images):
        for url in images:
            _validate_image(url)
        return images


class DesktopChat(Chat):
    model_config = ConfigDict(extra="forbid")
    request_id: UUID
    return_to_overlay: bool = False
    compact_reply: bool = Field(default=False, strict=True)
    messages: list[Message] = Field(min_length=1, max_length=13)

    @field_validator("messages")
    @classmethod
    def validate_history(cls, messages):
        expected = ("user", "assistant")
        if len(messages) % 2 == 0 or any(m.role != expected[i % 2] for i, m in enumerate(messages)):
            raise ValueError("Ожидаются завершённые пары реплик и текущий вопрос.")
        return messages


class VisionProbe(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model: profiles.ModelName
    route: ModelRoute | None = None


class DesktopSettingsPatch(profiles.AppSettings):
    model_backend: BackendId | None = None


class BrowserModelSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model: profiles.ModelName
    route: ModelRoute


class ClearConversation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    thread_id: UUID


class RevokeAppraisal(BaseModel):
    model_config = ConfigDict(extra="forbid")
    answer_id: UUID


class CompanionPreferences(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(strict=True, ge=0)
    preferences: dict


class CompanionMemory(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(strict=True, ge=0)
    action: Literal["enable", "pause", "forget", "clear", "correct"]
    episode_id: UUID | None = None


class CompanionScene(BaseModel):
    model_config = ConfigDict(extra="forbid")
    thread_id: UUID
    operation_id: UUID
    match_id: UUID | None = None
    outcome: Outcome
    source: Literal["manual", "window", "auto_window"] = "manual"
    game_id: profiles.GameProfileId | None = None
    expected_epoch: UUID | None = None


class CompanionMatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    thread_id: UUID
    action: Literal["current", "next", "auto_next"]
    operation_id: UUID | None = None
    match_id: UUID | None = None
    expected_epoch: UUID | None = None
    game_id: profiles.GameProfileId | None = None
    check_previous: bool = Field(default=False, strict=True)


class CompanionPreview(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: Situation = "chat"
    scenario: Scenario | None = None
    score: int | None = Field(default=None, strict=True, ge=0, le=100)
    outcome: Outcome | None = None
    minutes: int = Field(default=0, strict=True, ge=0, le=120)
    preferences: dict | None = None
    persona: str | None = Field(default=None, max_length=16_384)
    history: bool = False
    action: bool = False
    like: bool = False


def characters():
    return json.loads((ROOT / "characters.json").read_text(encoding="utf-8"))


@common_routes.get("/api/characters")
def list_characters():
    return characters()


def _find_character(key):
    return next((person for person in characters() if person["id"] == key), None)


def character(key):
    person = _find_character(key)
    if person is None:
        raise HTTPException(404, "Такого профиля нет.")
    return person


@common_routes.get("/api/profiles")
def all_profiles():
    return profiles.read(characters())


@common_routes.put("/api/profiles/{key}")
async def change_profile(request: Request, key: str, changes: profiles.Changes):
    person = character(key)
    try:
        value = await run_in_threadpool(profiles.update, person, changes)
    except profiles.InvalidLook as error:
        raise HTTPException(422, str(error)) from None
    if "auto" in changes.model_fields_set:
        await _clear_persona_context(request, key)
    return value


@common_routes.delete("/api/profiles/{key}")
async def reset_profile(request: Request, key: str):
    value = await run_in_threadpool(profiles.reset, character(key))
    await _clear_persona_context(request, key)
    return value


@common_routes.post("/api/profiles/{key}/feedback")
async def feedback(request: Request, key: str, reaction: profiles.Reaction):
    return await request.app.state.personas.feedback(character(key), reaction)


async def _raw_persona(request):
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > 16_384:
            raise HTTPException(413, "Профиль характера ограничен 16 КиБ.")
        data.extend(chunk)
    try:
        return data.decode("utf-8-sig")
    except UnicodeError:
        raise HTTPException(422, "Выбери JSON в UTF-8.") from None


async def _clear_persona_context(request, key, thread=None):
    active = await request.app.state.personas.clear(key, thread)
    if active is not None:
        request.app.state.chats.cancel(active)


@common_routes.get("/api/personas/{key}")
async def get_persona(request: Request, key: str, mode: Situation = "chat", thread_id: UUID | None = None):
    return await request.app.state.personas.persona(character(key), mode=mode, thread=thread_id)


@common_routes.get("/api/companions/{key}")
async def companion_state(request: Request, key: str):
    return await request.app.state.personas.companion_state(character(key))


@common_routes.put("/api/companions/{key}/preferences")
async def set_companion_preferences(request: Request, key: str, data: CompanionPreferences):
    return await request.app.state.personas.companion_preferences(character(key), data.revision, data.preferences)


@common_routes.post("/api/companions/{key}/memory")
async def update_companion_memory(request: Request, key: str, data: CompanionMemory):
    if (data.action in {"forget", "correct"}) != (data.episode_id is not None):
        raise HTTPException(422, "Выбери эпизод для этого действия.")
    return await request.app.state.personas.companion_memory(character(key), data.revision, data.action, data.episode_id)


@common_routes.post("/api/companions/{key}/scene")
async def report_companion_scene(request: Request, key: str, data: CompanionScene):
    if data.source != "manual" and (key != "yoruichi" or data.match_id is None):
        raise HTTPException(422, "Для наблюдения нужен подтверждённый матч Йоруичи.")
    if data.source == "auto_window" and (data.game_id is None or data.expected_epoch is None):
        raise HTTPException(422, "Автоматическому исходу нужны игра и эпоха матча.")
    return await request.app.state.personas.report_scene(
        character(key), data.thread_id, data.operation_id, data.outcome, data.match_id,
        game_id=data.game_id if data.source == "auto_window" else None,
        expected_epoch=data.expected_epoch if data.source == "auto_window" else None)


@common_routes.get("/api/companions/{key}/game-context")
def game_match_context(key: str):
    return profiles.game_match_context(character(key))


@common_routes.post("/api/companions/{key}/match")
async def manage_companion_match(request: Request, key: str, data: CompanionMatch):
    if data.action in {"next", "auto_next"} and data.operation_id is None:
        raise HTTPException(422, "Требуется идентификатор перехода к следующему матчу.")
    if data.action == "auto_next" and (key != "yoruichi" or data.game_id is None or data.expected_epoch is None):
        raise HTTPException(422, "Автоматическому началу нужны игра и эпоха Йоруичи.")
    return await request.app.state.personas.manage_match(
        character(key), data.thread_id, data.action, data.operation_id, data.match_id,
        game_id=data.game_id if data.action == "auto_next" else None,
        expected_epoch=data.expected_epoch, check_previous=data.check_previous)


@common_routes.post("/api/companions/{key}/preview")
async def preview_companion(request: Request, key: str, data: CompanionPreview):
    return await request.app.state.personas.preview_companion(character(key), data)


@common_routes.post("/api/personas/{key}/preview")
async def preview_persona(request: Request, key: str, mode: Situation = "chat", thread_id: UUID | None = None):
    person = character(key)
    try:
        draft = parse_persona(await _raw_persona(request))
        if draft["id"] != key:
            raise ValueError("Идентификатор характера должен совпасть с профилем.")
    except ValueError as error:
        raise HTTPException(422, str(error)) from None
    return await request.app.state.personas.persona(person, draft, mode, thread_id)


@common_routes.put("/api/personas/{key}")
async def save_persona(request: Request, key: str, revision: int):
    person = character(key)
    try:
        await run_in_threadpool(profiles.persona_save, person, await _raw_persona(request), revision)
    except profiles.RevisionConflict:
        raise HTTPException(409, "Характер уже обновился. Открой актуальную версию.") from None
    except ValueError as error:
        raise HTTPException(422, str(error)) from None
    await _clear_persona_context(request, key)
    return await request.app.state.personas.persona(person)


@common_routes.delete("/api/personas/{key}")
async def reset_persona(request: Request, key: str, revision: int):
    person = character(key)
    try:
        await run_in_threadpool(profiles.persona_reset, person, revision)
    except profiles.RevisionConflict:
        raise HTTPException(409, "Характер уже обновился. Открой актуальную версию.") from None
    await _clear_persona_context(request, key)
    return await request.app.state.personas.persona(person)


@common_routes.post("/api/profiles/{key}/conversation/clear", status_code=204)
async def clear_conversation(request: Request, key: str, body: ClearConversation):
    character(key)
    await _clear_persona_context(request, key, body.thread_id)
    return Response(status_code=204)


@common_routes.post("/api/profiles/{key}/relationship/reset")
async def reset_relationship(request: Request, key: str):
    person = character(key)
    state = await run_in_threadpool(profiles.relationship_snapshot, person)
    try:
        await run_in_threadpool(profiles.relationship_reset, person, state.epoch, state.revision)
    except profiles.RevisionConflict:
        raise HTTPException(409, "Настройки отношений изменились. Подтверди сброс ещё раз.") from None
    await _clear_persona_context(request, key)
    return (await run_in_threadpool(profiles.read, [person]))[0]


@common_routes.post("/api/profiles/{key}/relationship/invalidate")
async def invalidate_appraisal(request: Request, key: str, data: RevokeAppraisal):
    person = character(key)
    state = await run_in_threadpool(profiles.relationship_snapshot, person)
    result = await run_in_threadpool(profiles.relationship_invalidate, person, state, data.answer_id)
    if result is None:
        raise HTTPException(409, "Событие отсутствует или настройки отношений изменились.")
    await _clear_persona_context(request, key)
    return (await run_in_threadpool(profiles.read, [person]))[0]


@common_routes.get("/api/models")
async def models(request: Request):
    state = request.app.state
    try:
        if state.routes is None:
            return {"models": await state.model_provider.models()}
        legacy_model = "" if state.routes.browser else (await run_in_threadpool(profiles.read_app_settings)).model
        route = state.routes.current()
        catalog = await state.routes.models(route, refresh=True, legacy_model=legacy_model)
        return {"models": catalog, "route": route, "model": state.routes.selected_model(legacy_model)}
    except provider.ModelError as error:
        raise HTTPException(502, str(error)) from None
    except RouteError as error:
        raise HTTPException(error.status, str(error)) from None


async def _local_response(decision, presentation=None):
    if decision.kind == "local":
        yield {"delta": decision.text}
    terminal = {"done": True, "local": True}
    if decision.kind == "hint":
        terminal["notice"] = decision.text
    if presentation is not None:
        terminal.update(jsonable_encoder(presentation))
    yield terminal


async def _chat_response(request, body, *, desktop=False):
    person = _find_character(body.character)
    if not person or body.messages[-1].role != "user":
        raise HTTPException(422, "Выбери персонажа и заверши диалог вопросом.")
    state = request.app.state
    routes = state.routes
    route = None
    legacy_model = ""
    try:
        if desktop:
            legacy_model = (await run_in_threadpool(profiles.read_app_settings)).model
            route = routes.resolve(body.route, explicit=bool(body.images) or routes.requires_revision())
        elif routes is not None:
            route = routes.resolve(body.route, explicit=True)
        if route is not None:
            routes.assert_model(route, body.model, legacy_model)
        model_provider = routes.provider(route) if route is not None else state.model_provider
        if body.images:
            if not body.images_confirmed or not body.model.strip():
                raise RouteError("Подтверди отправку этих фрагментов выбранной модели или выбери только текст.")
            if route is not None:
                if routes.browser:
                    raise RouteError("В браузере для Radxa доступен текст. Для снимков проверь зрение в настольном приложении.")
                if await _vision(body.model, model_provider, routes, route) != "supported":
                    raise RouteError("Сначала проверь поддержку изображений или отправь только текст.")
    except RouteError as error:
        raise HTTPException(error.status, str(error)) from None
    request_id = body.request_id or uuid4()
    session = state.chats.begin(request_id, body.character)
    try:
        appraisal = provider.PORT != 1235 and (
            route is None or (route.backend_id == "lm_studio" and routes.lm_port == provider.PORT)
        )
        turn = await state.personas.prepare(person, request_id, body, allow_appraisal=appraisal)
    except BaseException:
        session.close()
        raise
    meta = {"request_id": str(request_id)} if body.request_id is not None else {}
    if turn.decision.kind == "model":
        messages = [{"role": "system", "content": turn.instruction}, *(m.model_dump() for m in body.messages)]
        source = _model_events(state, body, route, model_provider, messages, legacy_model)
    else:
        source = _local_response(turn.decision, turn.presentation)

    async def stream():
        reply = ""
        async with aclosing(state.chats.relay(session, source)) as events:
            if desktop and body.return_to_overlay and turn.decision.kind == "model":
                yield provider.line(**meta, accepted=True)
            async for event in events:
                if "delta" in event:
                    reply = (reply + event["delta"])[:4096]
                else:
                    if await state.personas.release(turn, session.outcome, reply):
                        event["can_reply_to_advice"] = True
                        if turn.advice_task is not None:
                            event["advice_task_id"] = str(turn.advice_task)
                    if body.thread_id is not None and event.get("done") and turn.decision.kind == "model":
                        event.update(turn.presentation)
                yield provider.line(**meta, **event)

    async def close():
        session.close()
        await state.personas.release(turn, "cancelled", "")
        if session.outcome == "done" and turn.decision.kind == "model":
            await state.personas.launch_analysis(turn)

    return desktop_runtime.ChatResponse(stream(), close)


async def _model_events(state, body, route, model_provider, messages, legacy_model):
    try:
        async with state.personas.scheduler.foreground():
            if route is not None:
                await state.routes.admit(route, body.model, legacy_model)
                if body.images:
                    if await _vision(body.model, model_provider, state.routes, route) != "supported":
                        raise RouteError("Проверка зрения устарела. Проверь модель или выбери только текст.")
                    state.routes.resolve(route, explicit=True)
            elif body.images:
                if body.model not in await model_provider.models():
                    raise RouteError("Выбранная модель исчезла. Обнови список моделей.")
                if (await model_provider.vision(body.model) != "supported"
                        and await model_provider.verify_vision(body.model) != "supported"):
                    raise RouteError("Модель не прошла проверку зрения. Отправь только текст.")
            async with aclosing(model_provider.stream(model=body.model, messages=messages, images=body.images)) as stream:
                async for event in stream:
                    if route is not None:
                        state.routes.resolve(route, explicit=True)
                        if "error" in event and not event.get("incomplete"):
                            state.routes.invalidate(route)
                    yield event
    except (RouteError, provider.ModelError) as error:
        yield {"error": str(error)}


@browser_routes.post("/api/chat")
async def chat(request: Request, body: Chat):
    return await _chat_response(request, body)


@browser_routes.put("/api/models/selection")
async def select_browser_model(request: Request, body: BrowserModelSelection):
    routes = request.app.state.routes
    if routes is None:
        raise HTTPException(404)
    try:
        route = routes.resolve(body.route, explicit=True)
        if body.model not in await routes.models(route):
            raise RouteError("Выбранная модель отсутствует на этом сервере.")
        routes.select(None, body.model, "")
        return {"model": routes.selected_model(), "route": routes.current()}
    except provider.ModelError as error:
        raise HTTPException(502, str(error)) from None
    except RouteError as error:
        raise HTTPException(error.status, str(error)) from None


@desktop_routes.get("/api/health")
def health():
    return {"status": "ok"}


@desktop_routes.get("/api/settings")
async def app_settings(request: Request):
    saved = await run_in_threadpool(profiles.read_app_settings)
    routes = request.app.state.routes
    return _desktop_settings(saved, routes, routes.settings(saved.model))


def _desktop_settings(saved, routes, selection):
    vision = routes.vision_overrides(selection["model_backend"], saved.vision_overrides)
    return {**saved.model_dump(), **selection, "vision_overrides": vision, "route": routes.current()}


@desktop_routes.put("/api/settings")
async def change_app_settings(request: Request, changes: DesktopSettingsPatch):
    routes = request.app.state.routes
    before = routes.current()
    legacy = await run_in_threadpool(profiles.read_app_settings)
    patch = changes.model_dump(exclude_unset=True, exclude={"model_backend"})
    model = patch.pop("model", None)
    backend = changes.model_backend or before.backend_id
    radxa_vision = patch.pop("vision_overrides", None) if backend == "radxa_ssh" else None
    selection = routes.select(changes.model_backend, model, legacy.model, radxa_vision=radxa_vision)
    if model is not None and selection["model_backend"] == "lm_studio":
        patch["model"] = model
    if before != routes.current():
        await request.app.state.personas.discard_appraisals()
    saved = await run_in_threadpool(profiles.update_app_settings, profiles.AppSettings(**patch)) if patch else legacy
    return _desktop_settings(saved, routes, routes.settings(saved.model))


async def _vision(model, model_provider, routes, route):
    settings = await run_in_threadpool(profiles.read_app_settings)
    if routes.vision_overrides(route.backend_id, settings.vision_overrides).get(model) == "unsupported":
        return "unsupported"
    return await model_provider.vision(model)


@desktop_routes.get("/api/model-capabilities")
async def model_capabilities(request: Request, model: profiles.ModelName, route: str | None = None):
    routes = request.app.state.routes
    try:
        chosen = routes.resolve(ModelRoute.model_validate_json(route) if route else None)
        await routes.verify_listener(chosen)
        return await _capability(routes, chosen, model)
    except ValidationError:
        raise HTTPException(422, "Проверь адресат вопроса.") from None
    except RouteError as error:
        raise HTTPException(error.status, str(error)) from None


async def _capability(routes, chosen, model):
    routes.assert_model(chosen, model)
    current = routes.provider(chosen)
    vision = await _vision(model, current, routes, chosen)
    declared = await current.declared_vision(model) if hasattr(current, "declared_vision") else "unknown"
    routes.resolve(chosen, explicit=True)
    return {"vision": vision, "declared": declared, "route": chosen}


@desktop_routes.post("/api/model-capabilities/verify")
async def verify_model_capabilities(request: Request, body: VisionProbe):
    state = request.app.state
    routes = state.routes
    chosen = None
    try:
        chosen = routes.resolve(body.route)
        async with asyncio.timeout(50):
            async with state.personas.scheduler.foreground():
                legacy = await run_in_threadpool(profiles.read_app_settings)
                await routes.admit(chosen, body.model, legacy.model)
                await routes.provider(chosen).verify_vision(body.model)
                return await _capability(routes, chosen, body.model)
    except provider.ModelError as error:
        if chosen is not None:
            routes.invalidate(chosen)
        raise HTTPException(502, str(error)) from None
    except RouteError as error:
        raise HTTPException(error.status, str(error)) from None
    except TimeoutError:
        if chosen is not None:
            routes.invalidate(chosen)
        raise HTTPException(504, "Проверка зрения не завершилась. Доступна отправка только текста.") from None


@desktop_routes.post("/api/chat")
async def desktop_chat(request: Request, body: DesktopChat):
    return await _chat_response(request, body, desktop=True)


@desktop_routes.delete("/api/chat/{request_id}", status_code=204)
async def cancel_chat(request: Request, request_id: UUID):
    request.app.state.chats.cancel(request_id)
    return Response(status_code=204)


def create_app(*, port=8765, token=None, model_provider=None):
    @asynccontextmanager
    async def lifespan(service):
        runtime = service.state.personas
        await run_in_threadpool(profiles.prune_episodes)
        await runtime.live.open()
        try:
            yield
        finally:
            await runtime.shutdown()
            await runtime.live.close()

    service = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    service.add_middleware(LocalOnly, port=port, token=token)
    service.add_exception_handler(RequestValidationError, invalid_request)
    service.add_exception_handler(sqlite3.Error, storage_failure)
    service.add_exception_handler(OSError, storage_failure)
    service.state.personas = PersonaRuntime()
    service.state.chats = desktop_runtime.DesktopChats()
    routes = None
    if token is not None or provider.PORT == provider.RADXA_PORT:
        routes = ModelRoutes(provider_override=model_provider, browser=token is None)
    service.state.routes = routes
    service.state.model_provider = model_provider or (provider.LMStudioProvider() if routes is None else None)
    service.include_router(common_routes)
    if token is None:
        service.include_router(browser_routes)
        service.mount("/", StaticFiles(directory=ROOT / "web", html=True, check_dir=False))
    else:
        service.include_router(desktop_routes)
    return service


app = create_app()


if __name__ == "__main__":
    if sys.argv[1:] == ["--desktop"]:
        sys.exit(desktop_runtime.run(create_app))
    uvicorn.run(app, host="127.0.0.1", port=8765, access_log=False, proxy_headers=False)
