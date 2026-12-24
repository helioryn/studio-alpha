import unittest
from pathlib import Path

from studiodashboard import config, models
from studiodashboard.core import ApiResult
from tests.control_base import ControlTestCase


class ModelParsingTests(unittest.TestCase):
    def test_parse_lines_metadata_and_grouping(self):
        lines = "opencode/demo-free\nexample/other\nopencode/demo-free\n# comment\nbad line\n"
        parsed = models.parse_model_lines(lines)
        self.assertEqual([p["id"] for p in parsed], ["opencode/demo-free", "example/other"])
        meta = models.metadata_from_model_api(
            {"data": [{"providerID": "opencode", "modelID": "demo-free", "cost": [{"input": 0, "output": 0}]}]}
        )
        self.assertTrue(meta["opencode/demo-free"]["free"])
        built = models.build_models(lines, meta)
        self.assertTrue(next(m for m in built if m["id"] == "opencode/demo-free")["free"])
        groups = models.group_models_by_provider(built)
        self.assertEqual([g["id"] for g in groups], ["example", "opencode"])

    def test_default_model_from_api(self):
        self.assertEqual(
            models.default_model_from_api({"data": {"providerID": "example", "modelID": "chat"}}),
            "example/chat",
        )
        self.assertIsNone(models.default_model_from_api({"data": None}))
        self.assertIsNone(models.default_model_from_api("nope"))

    def test_failover_classification_and_next(self):
        self.assertTrue(models.is_failover_error("usage limit reached"))
        self.assertTrue(models.is_failover_error("nope", "RateLimit"))
        self.assertFalse(models.is_failover_error("syntax error"))
        chain = ["a/one", "b/two"]
        self.assertEqual(models.failover_next("auto", chain, ["a/one"], "quota exceeded"), "b/two")
        self.assertIsNone(models.failover_next("manual", chain, ["a/one"], "quota exceeded"))
        self.assertIsNone(models.failover_next("auto", chain, ["a/one"], "syntax error"))


class _Services:
    def __init__(self, *, default="example/chat", default_fail=False, models_fail=False):
        self.settings = config.Settings(studio_dir=Path("/nonexistent"))
        self._default = default
        self._default_fail = default_fail
        self._models_fail = models_fail
        self.bridge = self

    def api(self, method, path, *, data=None, params=None, timeout=20.0):
        if path == "/api/model/default":
            if self._default_fail:
                return ApiResult(ok=False, error="default unavailable")
            if not self._default:
                return ApiResult(ok=True, data={"data": None})
            provider, model = self._default.split("/", 1)
            return ApiResult(ok=True, data={"data": {"providerID": provider, "modelID": model}})
        if path == "/api/model":
            return ApiResult(ok=True, data={"data": []})
        return ApiResult(ok=False, error="unexpected")

    def run_command(self, argv, *, cwd=None, timeout=30.0, max_output=1048576):
        from studiodashboard.core import CommandResult

        if self._models_fail:
            return CommandResult(argv=list(argv), returncode=1, stdout="", stderr="models down", timed_out=False, duration_ms=1)
        return CommandResult(argv=list(argv), returncode=0, stdout="opencode/demo-free\nexample/chat\n", stderr="", timed_out=False, duration_ms=1)

    def redact(self, text):
        return text


class ModelCatalogTests(unittest.TestCase):
    def test_payload_default_model_and_cache(self):
        services = _Services()
        catalog = models.ModelCatalog(services)
        payload = catalog.payload()
        self.assertTrue(payload["available"])
        self.assertEqual(payload["auto"]["model"], "example/chat")
        self.assertEqual(payload["auto"]["kind"], "default")
        self.assertEqual(payload["default"]["model"], "example/chat")
        self.assertEqual(len(payload["models"]), 2)
        self.assertEqual(catalog.default_model(), "example/chat")
        services._default = "example/other"
        self.assertEqual(catalog.default_model(), "example/chat")  # cached
        self.assertEqual(catalog.default_model(refresh=True), "example/other")

    def test_default_model_unavailable_returns_none(self):
        catalog = models.ModelCatalog(_Services(default_fail=True))
        self.assertIsNone(catalog.default_model())
        payload = catalog.payload()
        self.assertTrue(payload["ok"])
        self.assertIsNone(payload["auto"]["model"])
        self.assertEqual(payload["auto"]["chain"], [])

    def test_models_failure_is_honest(self):
        catalog = models.ModelCatalog(_Services(models_fail=True))
        payload = catalog.payload()
        self.assertFalse(payload["available"])
        self.assertIn("models down", payload["error"])
        self.assertEqual(payload["models"], [])


class ModelsRouteTests(ControlTestCase):
    def test_models_route_and_settings_default(self):
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins/settings/models")
        self.assertEqual(code, 200)
        self.assertEqual(payload["auto"]["model"], "opencode/default-chat")
        self.assertEqual(payload["default"]["model"], "opencode/default-chat")
        self.assertTrue(payload["models"])
        code, settings = self.get_json(port, "/api/plugins/settings/settings")
        self.assertEqual(code, 200)
        self.assertEqual(settings["values"]["ask_model"], "auto")
        self.assertEqual(settings["values"]["ask_model_effective"], "opencode/default-chat")

    def test_manual_model_override_and_env_override(self):
        _, port = self.start_server()
        code, payload = self.post_json(port, "/api/plugins/settings/settings", {"ask_model": "example/pinned"})
        self.assertEqual(code, 200, payload)
        self.assertEqual(payload["values"]["ask_model"], "example/pinned")
        self.assertEqual(payload["values"]["ask_model_effective"], "example/pinned")
        _, port2 = self.start_server(studio_model="example/from-env", data_dir=self.root / "data2")
        code, view = self.get_json(port2, "/api/plugins/settings/settings")
        self.assertEqual(code, 200)
        self.assertEqual(view["defaults"]["ask_model"], "example/from-env")
        self.assertEqual(view["values"]["ask_model_effective"], "example/from-env")


if __name__ == "__main__":
    unittest.main()
