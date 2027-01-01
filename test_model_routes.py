import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, patch

from model_routes import ModelRoutes, RouteError


class FixtureProvider:
    def __init__(self, *, port, token_env):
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
            routes.select("radxa_ssh", None, "old-local-choice")
            remote = routes.current()
            self.assertNotEqual(local.endpoint, remote.endpoint)
            self.assertNotEqual(local.connection_revision, remote.connection_revision)
            self.assertEqual(routes.provider(local).token_env, "LM_API_TOKEN")
            self.assertEqual(routes.provider(remote).token_env, "BM_API_TOKEN")
            self.assertEqual(routes.provider(local).invalidations, 1)
            with self.assertRaises(RouteError):
                await routes.admit(local, "shared-model")
            await routes.admit(remote, "shared-model")
            denial = {"shared-model": "unsupported"}
            self.assertEqual(routes.vision_overrides("radxa_ssh", denial), {})
            routes.select(None, None, "", radxa_vision=denial)
            self.assertEqual(routes.vision_overrides("radxa_ssh", {}), denial)
            self.assertEqual(routes.vision_overrides("lm_studio", {}), {})
            routes.select("lm_studio", None, "")
            self.assertEqual(routes.settings("")["model"], "old-local-choice")
            self.assertEqual(ModelRoutes().settings("different")["model"], "old-local-choice")
            self.assertFalse((Path(home) / "profiles.sqlite3").exists())

    async def test_catalog_update_preserves_choice_and_invalidation_changes_revision(self):
        with TemporaryDirectory() as home, patch.dict(os.environ, {"COMPANION_DATA_DIR": home}), \
                patch("model_routes.local_chat.PORT", 1235), \
                patch("model_routes.local_chat.LMStudioProvider", FixtureProvider):
            routes = ModelRoutes()
            route = routes.current()
            routes.select(None, "shared-model", "")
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
