"""Desktop model selection and same-connection admission."""

import asyncio
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from time import monotonic
from typing import Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field

import local_chat


BackendId = Literal["lm_studio", "radxa_ssh"]
RADXA_PORT = 1235
RADXA_MODEL = "qwen3-vl-8b-instruct"


class ModelRoute(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    backend_id: BackendId
    endpoint: str = Field(max_length=80)
    connection_revision: str = Field(min_length=1, max_length=64)


class Selection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    backend: BackendId
    lm_studio: str | None = Field(default=None, max_length=512)
    radxa_ssh: str = Field(default=RADXA_MODEL, max_length=512)
    radxa_vision_overrides: dict[str, Literal["supported", "unsupported"]] = Field(
        default_factory=dict, max_length=256,
    )


class RouteError(Exception):
    def __init__(self, message, status=409):
        super().__init__(message)
        self.status = status


class ModelRoutes:
    def __init__(self, *, provider_override=None):
        self.lm_port = local_chat.PORT if local_chat.PORT != RADXA_PORT else 1234
        self.ports = {"lm_studio": self.lm_port, "radxa_ssh": RADXA_PORT}
        self.default_backend = "radxa_ssh" if local_chat.PORT == RADXA_PORT else "lm_studio"
        self.providers = {}
        self.provider_override = provider_override
        self.selection = None
        self.revision = uuid4().hex
        self.catalog = None
        self.catalog_until = 0.0
        self.listener_identity = None
        self.listener_observed = False
        self.listing = asyncio.Lock()

    @property
    def path(self):
        directory = Path(os.getenv("COMPANION_DATA_DIR") or Path.home() / ".companion-lab")
        return directory / "model-provider.json"

    def preferences(self):
        if self.selection is None:
            path = self.path
            try:
                self.selection = Selection.model_validate_json(path.read_bytes())
            except FileNotFoundError:
                self.selection = Selection(backend=self.default_backend)
        return self.selection

    def settings(self, legacy_model):
        choice = self.preferences()
        model = getattr(choice, choice.backend)
        return {"model_backend": choice.backend, "model": legacy_model if model is None else model}

    def select(self, backend, model, legacy_model, *, radxa_vision=None):
        if backend is None and model is None and radxa_vision is None:
            return self.settings(legacy_model)
        before = self.preferences()
        choice = before.model_copy()
        if choice.lm_studio is None:
            choice.lm_studio = legacy_model
        if backend is not None:
            choice.backend = backend
        if model is not None:
            setattr(choice, choice.backend, model)
        if radxa_vision is not None:
            choice.radxa_vision_overrides = radxa_vision
        if choice != before:
            path = self.path
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            temporary = None
            try:
                with NamedTemporaryFile(dir=path.parent, delete=False) as file:
                    temporary = Path(file.name)
                    file.write(choice.model_dump_json().encode("utf-8"))
                temporary.replace(path)
            finally:
                if temporary is not None:
                    temporary.unlink(missing_ok=True)
            if choice.backend != before.backend:
                self.invalidate(self.current())
            self.selection = choice
        return self.settings(legacy_model)

    def vision_overrides(self, backend, legacy):
        return self.preferences().radxa_vision_overrides if backend == "radxa_ssh" else legacy

    def current(self):
        backend = self.preferences().backend
        return ModelRoute(
            backend_id=backend, endpoint=f"http://127.0.0.1:{self.ports[backend]}/v1",
            connection_revision=self.revision,
        )

    def provider(self, route):
        if self.provider_override is not None:
            return self.provider_override
        if route.backend_id not in self.providers:
            port = self.ports[route.backend_id]
            token = "BM_API_TOKEN" if route.backend_id == "radxa_ssh" else "LM_API_TOKEN"
            self.providers[route.backend_id] = local_chat.LMStudioProvider(port=port, token_env=token)
        return self.providers[route.backend_id]

    def resolve(self, requested, *, explicit=False):
        current = self.current()
        if requested != current and (requested is not None or explicit):
            raise RouteError("Подключение к модели изменилось. Обнови список и проверь адресата.")
        return current

    def invalidate(self, route):
        if route != self.current():
            return
        self.revision = uuid4().hex
        self.catalog = None
        current_provider = self.providers.get(route.backend_id)
        if current_provider is not None:
            current_provider.invalidate_vision()

    async def verify_listener(self, route, *, images=False):
        if route.backend_id != "radxa_ssh" or self.provider_override is not None:
            return
        from bm_ssh import probe_radxa_listener

        observed = await probe_radxa_listener()
        self.resolve(route, explicit=True)
        if observed.state == "unsupported":
            if images:
                raise RouteError("На этой платформе проверка SSH-подключения доступна только для текста.")
            return
        if observed.state != "verified":
            self.listener_observed = True
            self.listener_identity = None
            self.invalidate(route)
            if observed.state == "missing":
                raise RouteError("Туннель Radxa недоступен. Проверь локальный порт 1235.", status=503)
            raise RouteError("Владелец порта Radxa не подтверждён как системный OpenSSH.", status=503)
        if self.listener_observed and self.listener_identity != observed.identity:
            self.listener_identity = observed.identity
            self.invalidate(route)
            raise RouteError("SSH-туннель изменился. Обнови список моделей и повтори проверку зрения.")
        self.listener_observed = True
        self.listener_identity = observed.identity

    async def models(self, route, *, refresh=False):
        async with self.listing:
            self.resolve(route, explicit=True)
            await self.verify_listener(route)
            if refresh or self.catalog is None or self.catalog_until <= monotonic():
                try:
                    models = await self.provider(route).models()
                except local_chat.ModelError:
                    self.invalidate(route)
                    raise
                self.resolve(route, explicit=True)
                self.catalog = tuple(models)
                self.catalog_until = monotonic() + 30
            return list(self.catalog)

    async def admit(self, route, model):
        self.resolve(route, explicit=True)
        if model not in await self.models(route):
            raise RouteError("Выбранная модель отсутствует на этом сервере.")
        self.resolve(route, explicit=True)
