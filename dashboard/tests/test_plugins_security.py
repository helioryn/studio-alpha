import json
import unittest
from pathlib import Path

from studiodashboard.plugin_registry import BUILTIN_PLUGINS_DIR
from tests.control_base import ControlTestCase

DEMO_BACKEND = '''
from studiodashboard.core import PluginError


def register(ctx):
    def ping(ctx_, req):
        return 200, {"pong": True, "plugin": ctx.plugin_id}

    def admin(ctx_, req):
        return 200, {"admin": True}

    def needs(ctx_, req):
        ctx.require("write-studio")
        return 200, {"ok": True}

    def boom(ctx_, req):
        raise RuntimeError("secret traceback /etc/passwd")

    def teapot(ctx_, req):
        raise PluginError(422, "teapot", detail="short and stout")

    ctx.add_route("GET", "ping", ping, capability="read")
    ctx.add_route("GET", "admin", admin, capability="settings")
    ctx.add_route("GET", "needs", needs, capability="read")
    ctx.add_route("GET", "boom", boom, capability="read")
    ctx.add_route("GET", "teapot", teapot, capability="read")
'''


def make_plugin(base: Path, plugin_id: str, manifest, backend: str | None = None, static: dict[str, str] | None = None) -> Path:
    directory = base / plugin_id
    directory.mkdir(parents=True, exist_ok=True)
    text = manifest if isinstance(manifest, str) else json.dumps(manifest)
    (directory / "plugin.json").write_text(text, encoding="utf-8")
    if backend is not None:
        (directory / "backend.py").write_text(backend, encoding="utf-8")
    if static:
        static_dir = directory / "static"
        static_dir.mkdir(exist_ok=True)
        for name, content in static.items():
            (static_dir / name).write_text(content, encoding="utf-8")
    return directory


class PluginRegistryApiTests(ControlTestCase):
    def test_plugins_listing_and_manifests(self):
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins")
        self.assertEqual(code, 200)
        self.assertEqual(payload["load_errors"], [])
        ids = [p["id"] for p in payload["plugins"]]
        self.assertEqual(
            ids, ["actions", "activity", "ask", "decisions", "floor", "monitor", "releases", "settings", "status", "usage"]
        )
        by_id = {p["id"]: p for p in payload["plugins"]}
        for plugin in payload["plugins"]:
            for key in ("id", "name", "description", "version", "core", "enabled", "capabilities", "nav", "panes", "settings_schema", "routes", "static_base", "source"):
                self.assertIn(key, plugin, plugin["id"])
            self.assertTrue(plugin["enabled"])
            self.assertEqual(plugin["source"], "builtin")
            self.assertTrue(plugin["capabilities"])
            self.assertIsInstance(plugin["panes"], list)
            self.assertIsInstance(plugin["nav"], dict)
            # Neutral naming: no themed identifiers in manifests.
            blob = json.dumps(plugin).lower()
            for forbidden in ("hearth", "lantern", "the road", "the stream"):
                self.assertNotIn(forbidden, blob)
        nav_orders = [p["nav"].get("order") for p in payload["plugins"]]
        self.assertEqual(len(nav_orders), len(set(nav_orders)), nav_orders)
        pane_orders = [pane.get("order") for p in payload["plugins"] for pane in p["panes"]]
        self.assertEqual(len(pane_orders), len(set(pane_orders)), pane_orders)
        self.assertTrue(by_id["settings"]["core"])
        for pid in ("actions", "activity", "ask", "decisions", "floor", "monitor", "releases", "status", "usage"):
            self.assertFalse(by_id[pid]["core"])
        paths = {(r["method"], r["path"]) for p in payload["plugins"] for r in p["routes"]}
        for expected in (
            ("GET", "/api/plugins/status/status"),
            ("GET", "/api/plugins/activity/activity"),
            ("GET", "/api/plugins/releases/stats"),
            ("GET", "/api/plugins/releases/markdown"),
            ("POST", "/api/plugins/ask/messages"),
            ("GET", "/api/plugins/ask/thread"),
            ("GET", "/api/plugins/ask/history"),
            ("GET", "/api/plugins/ask/status"),
            ("POST", "/api/plugins/ask/messages/<msg_id>/stop"),
            ("GET", "/api/plugins/decisions"),
            ("POST", "/api/plugins/decisions"),
            ("GET", "/api/plugins/actions/options"),
            ("POST", "/api/plugins/actions/radar-sweep"),
            ("POST", "/api/plugins/actions/sitrep"),
            ("POST", "/api/plugins/actions/retry-ci"),
            ("GET", "/api/plugins/actions/jobs/<job_id>"),
            ("GET", "/api/plugins/actions/audit"),
            ("GET", "/api/plugins/settings/overview"),
            ("GET", "/api/plugins/settings/settings"),
            ("POST", "/api/plugins/settings/settings"),
            ("GET", "/api/plugins/floor"),
            ("GET", "/api/plugins/floor/feed"),
            ("GET", "/api/plugins/monitor"),
            ("GET", "/api/plugins/usage"),
        ):
            self.assertIn(expected, paths)
        caps = {c["name"]: c for c in payload["capabilities"]}
        self.assertEqual(
            set(caps), {"read", "write-studio", "wake-session", "run-script", "github-rerun", "settings"}
        )
        self.assertIn("decisions", caps["write-studio"]["plugins"])
        self.assertIn("ask", caps["wake-session"]["plugins"])
        self.assertIn("actions", caps["github-rerun"]["plugins"])
        core_paths = {r["path"]: r for r in payload["core_routes"]}
        self.assertIn("/api/status", core_paths)
        self.assertIn("/api/releases", core_paths)
        self.assertFalse(core_paths["/api/health"]["pin_gated"])
        self.assertTrue(core_paths["/api/status"]["pin_gated"])

    def test_existing_routes_and_plugin_wrappers(self):
        _, port = self.start_server()
        code, status = self.get_json(port, "/api/status")
        self.assertEqual(code, 200)
        self.assertEqual(status["ledger"]["active_tasks"][0]["id"], "T-1")
        code, wrapper = self.get_json(port, "/api/plugins/status/status")
        self.assertEqual(code, 200)
        self.assertEqual(wrapper["status"], "ok")
        self.assertIn("cache", wrapper)

        code, stats = self.get_json(port, "/api/releases")
        self.assertEqual(code, 200)
        self.assertEqual(stats["repo"], "example/demo")
        code, wrapped_stats = self.get_json(port, "/api/plugins/releases/stats")
        self.assertEqual(code, 200)
        self.assertEqual(wrapped_stats["status"], "ok")
        code, md = self.get_json(port, "/api/plugins/releases/markdown")
        self.assertEqual(code, 200)
        self.assertIn("Release stats", md["markdown"])

        code, activity = self.get_json(port, "/api/plugins/activity/activity")
        self.assertEqual(code, 200)
        self.assertEqual(activity["sources"]["ledger"]["status"], "ok")
        self.assertEqual(activity["active_tasks"][0]["id"], "T-1")
        self.assertEqual(activity["radar"]["state_last_run"], "2026-12-23T05:00:00Z")
        self.assertTrue(activity["radar"]["sweeps_recent"])
        self.assertIsInstance(activity["audit_recent"], list)
        code, bad = self.get_json(port, "/api/plugins/activity/activity?limit=0")
        self.assertEqual(code, 400)
        self.assertEqual(bad["error"], "invalid_limit")

    def test_unknown_plugin_routes_are_json_404(self):
        _, port = self.start_server()
        for method, path in (
            ("GET", "/api/plugins/nope"),
            ("GET", "/api/plugins/ask/nope"),
            ("POST", "/api/plugins/nope"),
            ("POST", "/api/plugins/ask/nope"),
            ("GET", "/api/plugins/decisions/extra"),
        ):
            with self.subTest(method=method, path=path):
                if method == "POST":
                    code, payload = self.post_json(port, path, {})
                else:
                    code, payload = self.get_json(port, path)
                self.assertEqual(code, 404)
                self.assertEqual(payload, {"error": "not_found"})

    def test_custom_plugin_loading_validation_capabilities_static_and_disable(self):
        plugins_root = self.root / "extra-plugins"
        make_plugin(
            plugins_root,
            "demo",
            {
                "id": "demo",
                "name": "Demo plugin",
                "description": "Test plugin with one declared and one undeclared capability.",
                "version": "0.1.0",
                "capabilities": ["read"],
                "nav": {"label": "Demo", "order": 50},
                "panes": [{"id": "demo", "title": "Demo", "kind": "custom"}],
            },
            backend=DEMO_BACKEND,
            static={"panel.js": "console.log('demo panel');"},
        )
        make_plugin(plugins_root, "badjson", "{not json")
        make_plugin(plugins_root, "wrongid", {"id": "other", "name": "X", "description": "X", "version": "1"})
        make_plugin(
            plugins_root,
            "badcap",
            {"id": "badcap", "name": "X", "description": "X", "version": "1", "capabilities": ["root"]},
        )
        _, port = self.start_server(plugin_dirs=[BUILTIN_PLUGINS_DIR, plugins_root])
        code, payload = self.get_json(port, "/api/plugins")
        self.assertEqual(code, 200)
        self.assertEqual(len(payload["load_errors"]), 3)
        ids = [p["id"] for p in payload["plugins"]]
        self.assertIn("demo", ids)
        self.assertNotIn("badjson", ids)
        demo = next(p for p in payload["plugins"] if p["id"] == "demo")
        self.assertEqual(demo["static_base"], "/plugins/demo/")

        code, ping = self.get_json(port, "/api/plugins/demo/ping")
        self.assertEqual(code, 200)
        self.assertEqual(ping, {"pong": True, "plugin": "demo"})

        # Route capability not declared by the plugin -> 403.
        code, denied = self.get_json(port, "/api/plugins/demo/admin")
        self.assertEqual(code, 403)
        self.assertEqual(denied["error"], "capability_denied")
        self.assertEqual(denied["capability"], "settings")
        # Runtime ctx.require() for an undeclared capability -> 403 too.
        code, denied = self.get_json(port, "/api/plugins/demo/needs")
        self.assertEqual(code, 403)
        self.assertEqual(denied["error"], "capability_denied")
        self.assertEqual(denied["capability"], "write-studio")

        # Handler exceptions never leak tracebacks.
        code, boom = self.get_json(port, "/api/plugins/demo/boom")
        self.assertEqual(code, 500)
        self.assertEqual(boom, {"error": "internal_error"})
        code, teapot = self.get_json(port, "/api/plugins/demo/teapot")
        self.assertEqual(code, 422)
        self.assertEqual(teapot["error"], "teapot")

        # Static panel asset is served with the strict CSP; traversal is rejected.
        code, headers, raw = self.request(port, "GET", "/plugins/demo/panel.js")
        self.assertEqual(code, 200)
        self.assertEqual(headers["content-type"], "text/javascript; charset=utf-8")
        self.assertIn("script-src 'self'", headers["content-security-policy"])
        self.assertIn(b"demo panel", raw)
        for bad in ("/plugins/demo/..%2fplugin.json", "/plugins/demo/missing.js", "/plugins/nope/panel.js", "/plugins/demo/"):
            with self.subTest(path=bad):
                code, _, _ = self.request(port, "GET", bad)
                self.assertEqual(code, 404)

        # Disabling the plugin hides its API + static assets; re-enabling restores them.
        code, updated = self.post_json(
            port, "/api/plugins/settings/settings", {"plugins": {"demo": False}}
        )
        self.assertEqual(code, 200, updated)
        self.assertIn("plugins.demo", updated["changed"])
        code, payload = self.get_json(port, "/api/plugins")
        demo = next(p for p in payload["plugins"] if p["id"] == "demo")
        self.assertFalse(demo["enabled"])
        code, hidden = self.get_json(port, "/api/plugins/demo/ping")
        self.assertEqual(code, 404)
        self.assertEqual(hidden, {"error": "plugin_disabled", "plugin": "demo"})
        code, _, _ = self.request(port, "GET", "/plugins/demo/panel.js")
        self.assertEqual(code, 404)

        code, updated = self.post_json(
            port, "/api/plugins/settings/settings", {"plugins": {"demo": True}}
        )
        self.assertEqual(code, 200)
        code, ping = self.get_json(port, "/api/plugins/demo/ping")
        self.assertEqual(code, 200)


class PlaneSecurityTests(ControlTestCase):
    def test_pin_gate_covers_every_new_route(self):
        _, port = self.start_server(host="0.0.0.0", pin="4821")
        get_paths = [
            "/api/plugins",
            "/api/plugins/ask/thread",
            "/api/plugins/ask/history",
            "/api/plugins/ask/status",
            "/api/plugins/decisions",
            "/api/plugins/actions/audit",
            "/api/plugins/settings/overview",
            "/api/plugins/settings/settings",
            "/api/plugins/settings/models",
            "/api/plugins/status/status",
            "/api/plugins/activity/activity",
            "/api/plugins/releases/stats",
            "/api/plugins/floor",
            "/api/plugins/floor/feed",
            "/api/plugins/monitor",
            "/api/plugins/usage",
        ]
        for path in get_paths:
            with self.subTest(method="GET", path=path):
                code, headers, raw = self.request(port, "GET", path)
                self.assertEqual(code, 401)
                self.assertEqual(self.json_body(raw)["error"], "pin_required")

        post_paths = [
            ("/api/plugins/ask/messages", {"message": "hi"}),
            ("/api/plugins/ask/messages/msg_abc/stop", {}),
            ("/api/plugins/decisions", {"item_id": "dec-1234567890ab", "action": "approve"}),
            ("/api/plugins/actions/radar-sweep", {}),
            ("/api/plugins/actions/sitrep", {}),
            ("/api/plugins/actions/retry-ci", {"repo": "example/demo", "run_id": 1}),
            ("/api/plugins/settings/settings", {"cache_ttl": 30}),
        ]
        for path, body in post_paths:
            with self.subTest(method="POST", path=path):
                code, headers, raw = self.request(port, "POST", path, body=body)
                self.assertEqual(code, 401)
                self.assertEqual(self.json_body(raw)["error"], "pin_required")
        # Wrong PIN is rejected; the correct PIN header passes the gate.
        code, _, raw = self.request(port, "GET", "/api/plugins", headers={"X-DASH-PIN": "0000"})
        self.assertEqual(code, 401)
        code, payload = self.get_json(port, "/api/plugins", headers={"X-DASH-PIN": "4821"})
        self.assertEqual(code, 200)
        self.assertIn("plugins", payload)
        # Past the gate, validation errors are reachable (404 unknown item, not 401).
        code, payload = self.post_json(
            port,
            "/api/plugins/decisions",
            {"item_id": "dec-000000000000", "action": "approve"},
            headers={"X-DASH-PIN": "4821"},
        )
        self.assertEqual(code, 404)
        self.assertEqual(payload["error"], "unknown_item")

    def test_post_requires_json_content_type_and_same_origin(self):
        _, port = self.start_server()
        url = "/api/plugins/ask/messages"

        code, headers, raw = self.request(port, "POST", url, raw_body=b'{"message":"hi"}', content_type="text/plain")
        self.assertEqual(code, 415)
        self.assertEqual(self.json_body(raw)["error"], "unsupported_media_type")

        code, headers, raw = self.request(port, "POST", url, raw_body=b'{"message":"hi"}', content_type=None)
        self.assertEqual(code, 415)

        code, headers, raw = self.request(
            port, "POST", url, body={"message": "hi"}, headers={"Origin": "http://evil.example"}
        )
        self.assertEqual(code, 403)
        self.assertEqual(self.json_body(raw)["error"], "cross_origin_rejected")

        code, headers, raw = self.request(
            port, "POST", url, body={"message": "hi"}, headers={"Origin": "null"}
        )
        self.assertEqual(code, 403)

        code, headers, raw = self.request(port, "POST", url, raw_body=b"{not json")
        self.assertEqual(code, 400)
        self.assertEqual(self.json_body(raw)["error"], "invalid_json")

        code, headers, raw = self.request(port, "POST", url, raw_body=b"[1,2,3]")
        self.assertEqual(code, 400)
        self.assertEqual(self.json_body(raw)["error"], "invalid_body")

        code, headers, raw = self.request(port, "POST", url, raw_body=b"", content_type="application/json")
        self.assertEqual(code, 400)
        self.assertEqual(self.json_body(raw)["error"], "invalid_json")

        # Matching Origin passes; content-type with charset passes.
        self.fakes.write_config("opencode", {"echo": True})
        code, headers, raw = self.request(
            port,
            "POST",
            url,
            body={"message": "same origin"},
            headers={"Origin": f"http://127.0.0.1:{port}"},
            content_type="application/json; charset=utf-8",
        )
        self.assertEqual(code, 200, raw)
        payload = self.json_body(raw)
        self.assertTrue(payload["ok"])
        reply = self.wait_reply(port, payload["reply"]["id"])
        self.assertEqual(reply["status"], "done")

        # Oversized body is rejected before reading it.
        raw_req = (
            f"POST {url} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\n"
            "Content-Length: 999999\r\nConnection: close\r\n\r\n{}"
        ).encode("ascii")
        status, raw = self.raw_request(port, raw_req)
        self.assertEqual(status, 413)
        self.assertIn(b"payload_too_large", raw)

        # Invalid Content-Length rejected.
        raw_req = (
            f"POST {url} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\n"
            "Content-Length: abc\r\nConnection: close\r\n\r\n"
        ).encode("ascii")
        status, raw = self.raw_request(port, raw_req)
        self.assertEqual(status, 400)
        self.assertIn(b"invalid_content_length", raw)

    def test_get_routes_reject_cross_origin_nothing_required(self):
        # GETs are read-only and simply PIN-gated; unknown methods under /api/plugins stay JSON 404.
        _, port = self.start_server()
        code, _, raw = self.request(port, "POST", "/api/plugins", body={})
        self.assertEqual(code, 404)
        self.assertEqual(self.json_body(raw), {"error": "not_found"})


if __name__ == "__main__":
    unittest.main()
