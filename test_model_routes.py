import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, patch

from model_routes import ModelRoutes, RouteError


class FixtureProvider:
    def __init__(self, *, port, token_env, before_request=None):
        self.port = port
        self.token_env = token_env
        self.ids = ["shared-model"]
        self.invalidations = 0

    async def models(self):
        return list(self.ids)

    def invalidate_vision(self):
        self.invalidations += 1


class DesktopRoutesTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.enterContext(patch.object(ModelRoutes, "verify_listener", new=AsyncMock()))

    async def test_same_id_on_different_endpoints_remains_bound_to_origin(self):
        with TemporaryDirectory() as home, patch.dict(os.environ, {"COMPANION_DATA_DIR": home}), \
                patch("model_routes.local_chat.PORT", 1234), \
                patch("model_routes.local_chat.LMStudioProvider", FixtureProvider):
            routes = ModelRoutes()
            local = routes.current()
            await routes.admit(local, "shared-model")
            local_provider = routes.provider(local)
            routes.select("radxa_ssh", "shared-model", "old-local-choice")
            remote = routes.current()
            self.assertNotEqual(local.endpoint, remote.endpoint)
            self.assertNotEqual(local.connection_revision, remote.connection_revision)
            self.assertEqual(local_provider.token_env, "LM_API_TOKEN")
            self.assertEqual(routes.provider(remote).token_env, "BM_API_TOKEN")
            self.assertEqual(local_provider.invalidations, 1)
            with self.assertRaises(RouteError):
                await routes.admit(local, "shared-model")
            await routes.admit(remote, "shared-model")
            denial = {"shared-model": "unsupported"}
            self.assertEqual(routes.vision_overrides("radxa_ssh", denial), {})
            routes.select(None, None, "", radxa_vision=denial)
            self.assertEqual(routes.vision_overrides("radxa_ssh", {}), denial)
            self.assertEqual(routes.vision_overrides("lm_studio", {}), {})
            routes.select("lm_studio", None, "")
            self.assertEqual(routes.settings("")["model"], "shared-model")
            self.assertEqual(ModelRoutes().settings("different")["model"], "shared-model")
            self.assertFalse((Path(home) / "profiles.sqlite3").exists())

    async def test_catalog_update_preserves_choice_and_invalidation_changes_revision(self):
        with TemporaryDirectory() as home, patch.dict(os.environ, {"COMPANION_DATA_DIR": home}), \
                patch("model_routes.local_chat.PORT", 1235), \
                patch("model_routes.local_chat.LMStudioProvider", FixtureProvider):
            routes = ModelRoutes()
            routes.select(None, "shared-model", "")
            route = routes.current()
            self.assertEqual(route.backend_id, "radxa_ssh")
            provider = routes.provider(route)
            provider.ids = ["other-model"]
            await routes.models(route, refresh=True)
            with self.assertRaises(RouteError):
                await routes.admit(route, "shared-model")
            self.assertEqual(routes.settings("")["model"], "shared-model")
            routes.invalidate(route)
            self.assertEqual(provider.invalidations, 1)
            self.assertNotEqual(routes.current().connection_revision, route.connection_revision)
            self.assertEqual(routes.ports["lm_studio"], 1234)

    async def test_empty_setting_pins_first_catalog_model_and_by_id_rejects_stale_requests(self):
        with TemporaryDirectory() as home, patch.dict(os.environ, {"COMPANION_DATA_DIR": home}), \
                patch("model_routes.local_chat.PORT", 1234), \
                patch("model_routes.local_chat.LMStudioProvider", FixtureProvider):
            routes = ModelRoutes()
            original_route = routes.current()
            original_provider = routes.provider(original_route)
            self.assertEqual(await routes.models(original_route, refresh=True), ["shared-model"])
            self.assertEqual(ModelRoutes().settings("")["model"], "shared-model")
            self.assertFalse(ModelRoutes().requires_revision())
            original_provider.ids = ["new-model"]
            self.assertEqual(await routes.models(original_route, refresh=True), ["new-model"])
            for model in ("shared-model", "new-model"):
                with self.assertRaises(RouteError):
                    await routes.admit(original_route, model)
            routes.select(None, "new-model", "")
            self.assertTrue(ModelRoutes().requires_revision())
            updated_route = routes.current()
            self.assertNotEqual(original_route.connection_revision, updated_route.connection_revision)
            self.assertEqual(original_route.endpoint, updated_route.endpoint)
            routes.provider(updated_route).ids = ["shared-model", "new-model"]
            await routes.admit(updated_route, "new-model")
            with self.assertRaises(RouteError):
                await routes.admit(original_route, "shared-model")
            with self.assertRaises(RouteError):
                await routes.admit(updated_route, "shared-model")

    def test_existing_selection_file_requires_explicit_revision(self):
        with TemporaryDirectory() as home, patch.dict(os.environ, {"COMPANION_DATA_DIR": home}):
            routes = ModelRoutes()
            routes.path.write_text('{"backend":"lm_studio","lm_studio":"shared-model"}', encoding="utf-8")
            self.assertTrue(routes.requires_revision())
