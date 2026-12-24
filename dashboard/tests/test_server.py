import http.client
import json
import tempfile
import threading
import unittest
from pathlib import Path

from studiodashboard import __version__
from studiodashboard import config, status
from studiodashboard import server as dash_server


def fake_status():
    return {
        "generated_at": "2026-12-23T00:00:00Z",
        "status": "ok",
        "ledger": {
            "status": "ok",
            "error": None,
            "last_updated": "2026-12-23",
            "active_tasks": [
                {
                    "id": "T-1",
                    "task": "Sample task",
                    "projects": "demo",
                    "owner": "engineer",
                    "status": "in progress",
                    "next_step": "Do the thing",
                }
            ],
            "waiting_on_owner": [],
        },
        "radar": {"status": "ok", "last_sweep": None, "state_last_run": "2026-12-23T01:00:22Z", "error": None},
        "projects": [
            {"id": "demo", "name": "Demo", "repo": "example/demo", "status": "ok", "error": None, "open_prs": [], "latest_release": None},
            {"id": "site", "name": "Site", "repo": "example/site", "status": "ok", "error": None, "open_prs": [], "latest_release": None},
        ],
        "appcast": {"status": "not_configured", "error": None, "data": None},
        "deploy": {"status": "ok", "error": None, "run": None},
        "disk": {"status": "ok", "root": {"used_percent": 36.0}, "tmp": {"used_percent": 1.0}},
    }


def fake_stats():
    return {
        "generated_at": "2026-12-23T00:00:00Z",
        "status": "ok",
        "repo": "example/demo",
        "sources": {"git_tags": {"status": "ok", "error": None}},
        "releases": {"app": [], "packs": [], "cadence": {}},
        "initial_release": {},
        "since_first_release": {},
        "bugs": {},
        "growth": {},
        "since_latest": {},
    }


class ServerTestCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="studiodashboard-srv-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.calls = {"status": 0, "stats": 0}

    def counted(self, key, fn):
        def wrapper():
            self.calls[key] += 1
            return fn()

        return wrapper

    def start_server(
        self,
        host="127.0.0.1",
        pin=None,
        status_provider=None,
        stats_provider=None,
        cache_ttl=120,
    ):
        settings = config.Settings(
            host=host,
            port=0,
            pin=pin,
            studio_dir=self.root / "studio",
            data_dir=self.root / "data",
            cache_ttl=cache_ttl,
        )
        server = dash_server.create_server(
            host,
            0,
            settings=settings,
            pin=pin,
            quiet=True,
            status_provider=status_provider or self.counted("status", fake_status),
            stats_provider=stats_provider or self.counted("stats", fake_stats),
        )
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()

        def stop():
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)

        self.addCleanup(stop)
        return server, int(server.server_address[1])

    def request(self, port, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            hdrs = dict(headers or {})
            data = None
            if body is not None:
                data = json.dumps(body).encode("utf-8")
                hdrs.setdefault("Content-Type", "application/json")
            elif method == "POST":
                data = b""
                hdrs.setdefault("Content-Length", "0")
            conn.request(method, path, body=data, headers=hdrs)
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, {k.lower(): v for k, v in resp.getheaders()}, raw
        finally:
            conn.close()

    @staticmethod
    def json_body(raw):
        return json.loads(raw.decode("utf-8"))

    def test_health(self):
        _, port = self.start_server()
        status_code, headers, raw = self.request(port, "GET", "/api/health")
        self.assertEqual(status_code, 200)
        self.assertEqual(headers["content-type"], "application/json; charset=utf-8")
        self.assertEqual(headers["cache-control"], "no-store")
        self.assertEqual(headers["x-content-type-options"], "nosniff")
        payload = self.json_body(raw)
        self.assertEqual(
            {k: payload[k] for k in ("ok", "service", "version", "pin_required")},
            {
                "ok": True,
                "service": "studiodashboard",
                "version": __version__,
                "pin_required": False,
            },
        )
        self.assertIsInstance(payload["pid"], int)

    def test_status_and_stats_endpoints(self):
        _, port = self.start_server()
        code, headers, raw = self.request(port, "GET", "/api/status")
        self.assertEqual(code, 200)
        payload = self.json_body(raw)
        self.assertEqual(payload["ledger"]["active_tasks"][0]["id"], "T-1")
        self.assertEqual(payload["cache"]["source"], "live")
        self.assertFalse(payload["cache"]["stale"])
        self.assertEqual(payload["cache"]["ttl_seconds"], 120)

        code, _, raw = self.request(port, "GET", "/api/releases")
        self.assertEqual(code, 200)
        payload = self.json_body(raw)
        self.assertEqual(payload["repo"], "example/demo")
        self.assertEqual(payload["status"], "ok")
        # Disk snapshot written under data/.
        self.assertTrue((self.root / "data" / "release-stats.json").is_file())

        code, headers, raw = self.request(port, "GET", "/api/releases/markdown")
        self.assertEqual(code, 200)
        self.assertTrue(headers["content-type"].startswith("text/markdown"))
        self.assertIn(b"Release stats", raw)

    def test_unknown_api_routes_are_json_404(self):
        _, port = self.start_server()
        for method, path in (("GET", "/api/nope"), ("POST", "/api/nope"), ("GET", "/api"), ("GET", "/api/health/extra")):
            with self.subTest(method=method, path=path):
                code, headers, raw = self.request(port, method, path)
                self.assertEqual(code, 404)
                self.assertEqual(headers["content-type"], "application/json; charset=utf-8")
                self.assertEqual(self.json_body(raw), {"error": "not_found"})

    def test_static_files_and_spa_fallback(self):
        _, port = self.start_server()
        code, headers, raw = self.request(port, "GET", "/")
        self.assertEqual(code, 200)
        self.assertEqual(headers["content-type"], "text/html; charset=utf-8")
        self.assertIn("default-src 'self'", headers["content-security-policy"])
        page = raw.decode("utf-8")
        self.assertIn("Studio Dashboard", page)
        # No external assets (no CDN / internet needed at runtime).
        self.assertNotIn("http://", page)
        self.assertNotIn("https://", page)

        code, headers, raw = self.request(port, "GET", "/styles.css")
        self.assertEqual(code, 200)
        self.assertEqual(headers["content-type"], "text/css; charset=utf-8")
        self.assertIn(b":root", raw)

        code, headers, raw = self.request(port, "GET", "/app.js")
        self.assertEqual(code, 200)
        self.assertEqual(headers["content-type"], "text/javascript; charset=utf-8")
        self.assertIn(b"/api/status", raw)
        self.assertIn(b"/api/releases", raw)

        code, headers, raw = self.request(port, "GET", "/favicon.svg")
        self.assertEqual(code, 200)
        self.assertEqual(headers["content-type"], "image/svg+xml")

        code, headers, raw = self.request(port, "GET", "/some/deep/link")
        self.assertEqual(code, 200)
        self.assertIn(b"Studio Dashboard", raw)

        for bad in ("/missing.js", "/../README.md", "/%2e%2e/README.md", "/..%2fREADME.md"):
            with self.subTest(path=bad):
                code, _, raw = self.request(port, "GET", bad)
                self.assertEqual(code, 404)
                self.assertNotIn(b"Studio Dashboard", raw)

    def test_pin_gate_inactive_on_loopback(self):
        _, port = self.start_server(host="127.0.0.1", pin="4821")
        code, _, raw = self.request(port, "GET", "/api/status")
        self.assertEqual(code, 200)
        self.assertEqual(self.json_body(raw)["ledger"]["active_tasks"][0]["id"], "T-1")
        _, _, health_raw = self.request(port, "GET", "/api/health")
        self.assertFalse(self.json_body(health_raw)["pin_required"])
        code, _, _ = self.request(port, "POST", "/api/unlock", body={"pin": "4821"})
        self.assertEqual(code, 404)

    def test_pin_gate_enforced_beyond_loopback(self):
        _, port = self.start_server(host="0.0.0.0", pin="4821")

        # Health stays open and reports that the gate is active.
        code, _, raw = self.request(port, "GET", "/api/health")
        self.assertEqual(code, 200)
        self.assertTrue(self.json_body(raw)["pin_required"])

        # API without credentials is rejected.
        code, headers, raw = self.request(port, "GET", "/api/status")
        self.assertEqual(code, 401)
        self.assertEqual(self.json_body(raw)["error"], "pin_required")
        self.assertEqual(self.request(port, "GET", "/api/releases")[0], 401)
        self.assertEqual(self.request(port, "GET", "/api/releases/markdown")[0], 401)
        self.assertEqual(self.request(port, "POST", "/api/refresh")[0], 401)
        self.assertEqual(self.request(port, "POST", "/api/nope")[0], 401)

        # Pages and static assets are gated too.
        code, headers, raw = self.request(port, "GET", "/")
        self.assertEqual(code, 401)
        self.assertEqual(headers["content-type"], "text/html; charset=utf-8")
        self.assertIn(b'id="pin"', raw)
        self.assertEqual(self.request(port, "GET", "/app.js")[0], 401)

        # Wrong PIN header and wrong unlock PIN are rejected.
        self.assertEqual(self.request(port, "GET", "/api/status", headers={"X-DASH-PIN": "0000"})[0], 401)
        code, headers, raw = self.request(port, "POST", "/api/unlock", body={"pin": "0000"})
        self.assertEqual(code, 401)
        self.assertEqual(self.json_body(raw)["error"], "invalid_pin")
        self.assertNotIn("set-cookie", headers)
        # Absent/empty PIN body is rejected.
        code, _, raw = self.request(port, "POST", "/api/unlock", body={})
        self.assertEqual(code, 400)
        self.assertEqual(self.json_body(raw)["error"], "pin_required")

        # Correct PIN header passes.
        code, _, raw = self.request(port, "GET", "/api/status", headers={"X-DASH-PIN": "4821"})
        self.assertEqual(code, 200)

        # Unlock sets an HttpOnly cookie that authorizes API and pages.
        code, headers, raw = self.request(port, "POST", "/api/unlock", body={"pin": "4821"})
        self.assertEqual(code, 200)
        self.assertEqual(self.json_body(raw), {"ok": True})
        cookie_header = headers["set-cookie"]
        self.assertIn("dash_auth=", cookie_header)
        self.assertIn("HttpOnly", cookie_header)
        self.assertIn("SameSite=Lax", cookie_header)
        cookie = cookie_header.split(";", 1)[0]
        self.assertEqual(self.request(port, "GET", "/api/status", headers={"Cookie": cookie})[0], 200)
        code, _, raw = self.request(port, "GET", "/", headers={"Cookie": cookie})
        self.assertEqual(code, 200)
        self.assertIn(b"Studio Dashboard", raw)

        # A forged cookie does not pass.
        forged = "dash_auth=" + "0" * 64
        self.assertEqual(self.request(port, "GET", "/api/status", headers={"Cookie": forged})[0], 401)

    def test_unlock_throttle(self):
        _, port = self.start_server(host="0.0.0.0", pin="4821")
        for _ in range(10):
            code, _, _ = self.request(port, "POST", "/api/unlock", body={"pin": "0000"})
            self.assertEqual(code, 401)
        code, headers, raw = self.request(port, "POST", "/api/unlock", body={"pin": "4821"})
        self.assertEqual(code, 429)
        self.assertEqual(self.json_body(raw)["error"], "too_many_attempts")
        self.assertIn("retry-after", headers)

    def test_unlock_validates_json(self):
        _, port = self.start_server(host="0.0.0.0", pin="4821")
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            conn.request("POST", "/api/unlock", body=b"{not json", headers={"Content-Type": "application/json"})
            resp = conn.getresponse()
            raw = resp.read()
            self.assertEqual(resp.status, 400)
            self.assertEqual(json.loads(raw)["error"], "invalid_json")
        finally:
            conn.close()

    def test_cache_hits_and_refresh(self):
        _, port = self.start_server()
        self.request(port, "GET", "/api/status")
        self.request(port, "GET", "/api/status")
        self.assertEqual(self.calls["status"], 1)
        self.request(port, "GET", "/api/status?refresh=1")
        self.assertEqual(self.calls["status"], 2)

        self.request(port, "GET", "/api/releases")
        self.request(port, "GET", "/api/releases")
        self.assertEqual(self.calls["stats"], 1)

        code, _, raw = self.request(port, "POST", "/api/refresh", body={})
        self.assertEqual(code, 200)
        payload = self.json_body(raw)
        self.assertTrue(payload["ok"])
        self.assertEqual(self.calls["status"], 3)
        self.assertEqual(self.calls["stats"], 2)
        self.assertEqual(payload["stats_status"], "ok")
        self.assertIn("ledger", payload["status"])
        self.assertIn("releases", payload["release_stats"])

    def test_status_live_refresh_writes_disk_and_restart_falls_back(self):
        _, port = self.start_server()
        code, _, raw = self.request(port, "GET", "/api/status")
        self.assertEqual(code, 200)
        live = self.json_body(raw)
        self.assertEqual(live["cache"]["source"], "live")
        self.assertFalse(live["cache"]["stale"])
        cache_path = self.root / "data" / "status-last.json"
        self.assertTrue(cache_path.is_file())
        on_disk = json.loads(cache_path.read_text(encoding="utf-8"))
        self.assertEqual(on_disk["ledger"]["active_tasks"][0]["id"], "T-1")
        self.assertNotIn("cache", on_disk)

        def broken_status():
            raise RuntimeError("gh unavailable")

        # A fresh server/process (new DataCache) with a failing loader serves the disk copy.
        _, port2 = self.start_server(status_provider=broken_status)
        code, _, raw = self.request(port2, "GET", "/api/status")
        self.assertEqual(code, 200)
        payload = self.json_body(raw)
        self.assertEqual(payload["generated_at"], live["generated_at"])
        self.assertEqual(payload["ledger"]["active_tasks"][0]["id"], "T-1")
        self.assertEqual(payload["cache"]["source"], "disk")
        self.assertTrue(payload["cache"]["stale"])
        self.assertIn("gh unavailable", payload["cache"]["refresh_error"])

        # refresh=1 behaves as today: it retries, fails, and keeps serving the disk snapshot.
        code, _, raw = self.request(port2, "GET", "/api/status?refresh=1")
        self.assertEqual(code, 200)
        refreshed = self.json_body(raw)
        self.assertEqual(refreshed["cache"]["source"], "disk")
        self.assertTrue(refreshed["cache"]["stale"])
        self.assertIn("gh unavailable", refreshed["cache"]["refresh_error"])

        # The plugin status wrapper uses the same cache.
        code, _, raw = self.request(port2, "GET", "/api/plugins/status/status")
        self.assertEqual(code, 200)
        self.assertEqual(self.json_body(raw)["cache"]["source"], "disk")

    def test_status_failure_falls_back_to_disk_snapshot(self):
        data_dir = self.root / "data"
        data_dir.mkdir(parents=True)
        stale = fake_status()
        stale["generated_at"] = "2026-12-22T00:00:00Z"
        (data_dir / "status-last.json").write_text(json.dumps(stale), encoding="utf-8")

        def broken_status():
            raise RuntimeError("gh unavailable")

        _, port = self.start_server(status_provider=broken_status)
        code, _, raw = self.request(port, "GET", "/api/status")
        self.assertEqual(code, 200)
        payload = self.json_body(raw)
        self.assertEqual(payload["generated_at"], "2026-12-22T00:00:00Z")
        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["cache"]["source"], "disk")
        self.assertTrue(payload["cache"]["stale"])
        self.assertIn("gh unavailable", payload["cache"]["refresh_error"])

    def test_status_failure_without_disk_is_error_payload(self):
        def broken_status():
            raise RuntimeError("gh unavailable")

        _, port = self.start_server(status_provider=broken_status)
        code, _, raw = self.request(port, "GET", "/api/status")
        self.assertEqual(code, 200)
        payload = self.json_body(raw)
        self.assertEqual(payload["status"], "unavailable")
        self.assertEqual(payload["cache"]["source"], "error")
        self.assertFalse(payload["cache"]["stale"])

    def test_releases_disk_snapshot_replaced_by_live_and_used_after_restart(self):
        data_dir = self.root / "data"
        data_dir.mkdir(parents=True)
        old = fake_stats()
        old["generated_at"] = "2026-12-20T00:00:00Z"
        (data_dir / "release-stats.json").write_text(json.dumps(old), encoding="utf-8")

        def live_stats():
            value = fake_stats()
            value["generated_at"] = "2026-12-23T06:00:00Z"
            return value

        _, port = self.start_server(stats_provider=live_stats)
        code, _, raw = self.request(port, "GET", "/api/releases?refresh=1")
        self.assertEqual(code, 200)
        live = self.json_body(raw)
        self.assertEqual(live["generated_at"], "2026-12-23T06:00:00Z")
        self.assertEqual(live["cache"]["source"], "live")
        on_disk = json.loads((data_dir / "release-stats.json").read_text(encoding="utf-8"))
        self.assertEqual(on_disk["generated_at"], "2026-12-23T06:00:00Z")

        def broken_stats():
            raise RuntimeError("gh unavailable")

        # Fresh server/process with the loader failing uses the refreshed disk snapshot.
        _, port2 = self.start_server(stats_provider=broken_stats)
        code, _, raw = self.request(port2, "GET", "/api/plugins/releases/stats")
        self.assertEqual(code, 200)
        stale = self.json_body(raw)
        self.assertEqual(stale["generated_at"], "2026-12-23T06:00:00Z")
        self.assertEqual(stale["cache"]["source"], "disk")
        self.assertTrue(stale["cache"]["stale"])
        self.assertIn("gh unavailable", stale["cache"]["refresh_error"])

    def test_provider_failure_degrades(self):
        def broken_status():
            raise RuntimeError("ledger exploded")

        _, port = self.start_server(status_provider=broken_status)
        code, _, raw = self.request(port, "GET", "/api/status")
        self.assertEqual(code, 200)
        payload = self.json_body(raw)
        self.assertEqual(payload["status"], "unavailable")
        self.assertIn("ledger exploded", payload["error"])
        self.assertEqual(payload["cache"]["source"], "error")

    def test_stats_failure_falls_back_to_disk_snapshot(self):
        data_dir = self.root / "data"
        data_dir.mkdir(parents=True)
        stale = fake_stats()
        stale["generated_at"] = "2026-12-22T00:00:00Z"
        (data_dir / "release-stats.json").write_text(json.dumps(stale), encoding="utf-8")

        def broken_stats():
            raise RuntimeError("gh unavailable")

        _, port = self.start_server(stats_provider=broken_stats)
        code, _, raw = self.request(port, "GET", "/api/releases")
        self.assertEqual(code, 200)
        payload = self.json_body(raw)
        self.assertEqual(payload["generated_at"], "2026-12-22T00:00:00Z")
        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["cache"]["source"], "disk")
        self.assertTrue(payload["cache"]["stale"])
        self.assertIn("gh unavailable", payload["cache"]["refresh_error"])

    def test_stats_failure_without_disk_is_unavailable(self):
        def broken_stats():
            raise RuntimeError("git missing")

        _, port = self.start_server(stats_provider=broken_stats)
        code, _, raw = self.request(port, "GET", "/api/releases")
        self.assertEqual(code, 200)
        payload = self.json_body(raw)
        self.assertEqual(payload["status"], "unavailable")
        self.assertIn("git missing", payload["error"])


class DataCacheDiskTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="studiodashboard-cache-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "data" / "status-last.json"

    def test_live_success_writes_disk_atomically_and_fresh_cache_serves_disk(self):
        cache = dash_server.DataCache(
            lambda: fake_status(), ttl=120, disk_path=self.path, name="status"
        )
        live = cache.get()
        self.assertEqual(live["cache"]["source"], "live")
        self.assertFalse(live["cache"]["stale"])
        self.assertIsNone(live["cache"]["refresh_error"])
        self.assertTrue(self.path.is_file())
        # Atomic write: no temp files left beside the cache.
        self.assertEqual([p.name for p in self.path.parent.iterdir()], ["status-last.json"])
        on_disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(on_disk["ledger"]["active_tasks"][0]["id"], "T-1")

        def broken():
            raise RuntimeError("gh down")

        fresh = dash_server.DataCache(broken, ttl=120, disk_path=self.path, name="status")
        stale = fresh.get()
        self.assertEqual(stale["generated_at"], fake_status()["generated_at"])
        self.assertEqual(stale["ledger"]["active_tasks"][0]["id"], "T-1")
        self.assertEqual(stale["cache"]["source"], "disk")
        self.assertTrue(stale["cache"]["stale"])
        self.assertIn("gh down", stale["cache"]["refresh_error"])
        # Within TTL it keeps serving the disk snapshot without calling the loader again.
        again = fresh.get()
        self.assertEqual(again["cache"]["source"], "disk")
        self.assertTrue(again["cache"]["stale"])
        # refresh=1 retries the failing loader and still falls back to disk.
        refreshed = fresh.get(refresh=True)
        self.assertEqual(refreshed["cache"]["source"], "disk")
        self.assertTrue(refreshed["cache"]["stale"])
        self.assertIn("gh down", refreshed["cache"]["refresh_error"])

    def test_refresh_with_live_loader_replaces_disk_and_clears_stale(self):
        clock = [0.0]
        value = {"generated_at": "2026-12-23T00:00:00Z", "status": "ok"}
        cache = dash_server.DataCache(lambda: value, ttl=120, disk_path=self.path, name="status")
        cache._clock = lambda: clock[0]
        first = cache.get()
        self.assertEqual(first["cache"]["source"], "live")

        def broken():
            raise RuntimeError("source gone")

        cache.loader = broken
        clock[0] = 1.0
        stale = cache.get(refresh=True)
        # In-memory last good value overrides disk while the process is still alive.
        self.assertEqual(stale["cache"]["source"], "live")
        self.assertTrue(stale["cache"]["stale"])
        self.assertEqual(stale["generated_at"], "2026-12-23T00:00:00Z")

        value = {"generated_at": "2026-12-23T01:00:00Z", "status": "ok"}
        cache.loader = lambda: value
        clock[0] = 2.0
        live = cache.get(refresh=True)
        self.assertEqual(live["cache"]["source"], "live")
        self.assertFalse(live["cache"]["stale"])
        self.assertIsNone(live["cache"]["refresh_error"])
        on_disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(on_disk["generated_at"], "2026-12-23T01:00:00Z")

    def test_corrupt_or_missing_disk_is_error_payload(self):
        def broken():
            raise RuntimeError("gh down")

        missing = dash_server.DataCache(broken, ttl=120, disk_path=self.path, name="status")
        payload = missing.get()
        self.assertEqual(payload["cache"]["source"], "error")
        self.assertFalse(payload["cache"]["stale"])
        self.assertEqual(payload["status"], "unavailable")
        self.assertIn("gh down", payload["error"])

        for raw in ("{not json", "[]", '"text"', "null"):
            with self.subTest(raw=raw):
                self.path.parent.mkdir(parents=True, exist_ok=True)
                self.path.write_text(raw, encoding="utf-8")
                corrupt = dash_server.DataCache(broken, ttl=120, disk_path=self.path, name="status")
                payload = corrupt.get()
                self.assertEqual(payload["cache"]["source"], "error")
                self.assertFalse(payload["cache"]["stale"])
                self.assertEqual(payload["status"], "unavailable")


class DiskDegradationTests(unittest.TestCase):
    def test_disk_usage_shape(self):
        result = status.disk_usage()
        self.assertIn(result["status"], {"ok", "partial"})
        self.assertIsNotNone(result["root"])
        self.assertIn("used_percent", result["root"])

    def test_collect_status_degrades_with_missing_sources(self):
        with tempfile.TemporaryDirectory(prefix="studiodashboard-status-") as tmp:
            settings = config.Settings(
                studio_dir=Path(tmp) / "missing-studio",
                data_dir=Path(tmp) / "data",
            )

            def broken_repo(repo):
                raise RuntimeError("gh not logged in")

            def broken_appcast():
                raise RuntimeError("network down")

            def broken_deploy():
                raise RuntimeError("no runs")

            payload = status.collect_status(
                settings,
                repo_status_fn=broken_repo,
                appcast_fn=broken_appcast,
                deploy_fn=broken_deploy,
            )
        self.assertEqual(payload["ledger"]["status"], "unavailable")
        self.assertIn("ledger not found", payload["ledger"]["error"])
        self.assertEqual(payload["ledger"]["active_tasks"], [])
        self.assertEqual(payload["projects"], [])
        self.assertEqual(payload["projects_status"], "not_configured")
        self.assertEqual(payload["appcast"]["status"], "not_configured")
        self.assertEqual(payload["deploy"]["status"], "not_configured")
        self.assertEqual(payload["radar"]["status"], "unavailable")


if __name__ == "__main__":
    unittest.main()
