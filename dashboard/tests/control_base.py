"""Shared fixtures for control-plane tests (not a test module)."""

from __future__ import annotations

import http.client
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any, Callable

from studiodashboard import config, server as dash_server
from tests.fakes import FakeEnv, install_studio_fixture


def fake_status() -> dict[str, Any]:
    return {
        "generated_at": "2026-12-23T00:00:00Z",
        "status": "ok",
        "ledger": {
            "status": "ok",
            "error": None,
            "last_updated": "2026-12-23",
            "active_tasks": [{"id": "T-1", "task": "Sample task"}],
            "waiting_on_owner": [],
        },
        "radar": {"status": "ok", "last_sweep": None, "state_last_run": "2026-12-23T01:00:00Z", "error": None},
        "projects": [
            {"id": "demo", "name": "Demo App", "repo": "example/demo", "status": "ok", "error": None, "open_prs": [], "latest_release": None},
            {"id": "site", "name": "Example Site", "repo": "example/site", "status": "ok", "error": None, "open_prs": [], "latest_release": None},
        ],
        "appcast": {"status": "not_configured", "error": None, "data": None},
        "deploy": {"status": "not_configured", "error": None, "run": None},
        "disk": {"status": "ok", "root": {"used_percent": 36.0}, "tmp": {"used_percent": 1.0}},
    }


def fake_stats() -> dict[str, Any]:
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


class ControlTestCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="sd-ctrl-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.fakes = FakeEnv(self.root)
        self.studio = self.root / "studio"
        install_studio_fixture(self.studio)
        self.data_dir = self.root / "data"
        self.status_calls = {"n": 0}
        self.stats_calls = {"n": 0}

    def counted_status(self) -> dict[str, Any]:
        self.status_calls["n"] += 1
        return fake_status()

    def counted_stats(self) -> dict[str, Any]:
        self.stats_calls["n"] += 1
        return fake_stats()

    def make_settings(self, **overrides: Any) -> config.Settings:
        defaults: dict[str, Any] = {
            "host": "127.0.0.1",
            "port": 0,
            "pin": None,
            "studio_dir": self.studio,
            "data_dir": self.data_dir,
            "cache_ttl": 120,
            "quiet": True,
            "opencode_bin": self.fakes.opencode,
            "gh_bin": str(self.fakes.gh),
            "node_bin": str(self.fakes.node),
            "ask_timeout": 10,
            "wake_timeout": 5,
            "action_timeout": 5,
            "ask_poll_interval": 0.02,
            "write_min_interval": 0.0,
            "snooze_hours": 24,
        }
        defaults.update(overrides)
        return config.Settings(**defaults)

    def start_server(self, *, plugin_dirs: list[Path] | None = None, **overrides: Any) -> tuple[Any, int]:
        settings = self.make_settings(**overrides)
        server = dash_server.create_server(
            settings.host,
            0,
            settings=settings,
            pin=settings.pin,
            quiet=True,
            status_provider=self.counted_status,
            stats_provider=self.counted_stats,
            plugin_dirs=plugin_dirs,
        )
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        server._test_thread = thread  # type: ignore[attr-defined]

        def stop() -> None:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)

        self.addCleanup(stop)
        return server, int(server.server_address[1])

    def stop_server(self, server: Any) -> None:
        server.shutdown()
        server.server_close()
        thread = getattr(server, "_test_thread", None)
        if thread is not None:
            thread.join(timeout=5)

    def request(
        self,
        port: int,
        method: str,
        path: str,
        body: Any = None,
        headers: dict[str, str] | None = None,
        *,
        raw_body: bytes | None = None,
        content_type: str | None = "application/json",
    ) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
        try:
            hdrs = dict(headers or {})
            data: bytes | None = None
            if raw_body is not None:
                data = raw_body
                if content_type is not None:
                    hdrs.setdefault("Content-Type", content_type)
            elif body is not None:
                data = json.dumps(body).encode("utf-8")
                if content_type is not None:
                    hdrs.setdefault("Content-Type", content_type)
            elif method == "POST":
                data = b""
                hdrs.setdefault("Content-Length", "0")
            conn.request(method, path, body=data, headers=hdrs)
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, {k.lower(): v for k, v in resp.getheaders()}, raw
        finally:
            conn.close()

    def raw_request(self, port: int, request_bytes: bytes, timeout: float = 10.0) -> tuple[int, bytes]:
        import socket

        with socket.create_connection(("127.0.0.1", port), timeout=timeout) as sock:
            sock.sendall(request_bytes)
            chunks = []
            while True:
                try:
                    chunk = sock.recv(65536)
                except OSError:
                    break
                if not chunk:
                    break
                chunks.append(chunk)
        raw = b"".join(chunks)
        first = raw.split(b"\r\n", 1)[0].decode("latin-1")
        parts = first.split(" ")
        status = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
        return status, raw

    @staticmethod
    def json_body(raw: bytes) -> Any:
        return json.loads(raw.decode("utf-8"))

    def wait_for(self, predicate: Callable[[], Any], *, timeout: float = 8.0, interval: float = 0.02) -> Any:
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            last = predicate()
            if last:
                return last
            time.sleep(interval)
        self.fail(f"condition not met within {timeout}s (last={last!r})")

    def get_json(self, port: int, path: str, headers: dict[str, str] | None = None) -> tuple[int, dict[str, Any]]:
        status, _hdrs, raw = self.request(port, "GET", path, headers=headers)
        return status, self.json_body(raw)

    def post_json(self, port: int, path: str, body: Any, headers: dict[str, str] | None = None) -> tuple[int, dict[str, Any]]:
        status, _hdrs, raw = self.request(port, "POST", path, body=body, headers=headers)
        return status, self.json_body(raw)

    def ask_send(self, port: int, message: str) -> dict[str, Any]:
        status, payload = self.post_json(port, "/api/plugins/ask/messages", {"message": message})
        self.assertEqual(status, 200, payload)
        return payload

    def wait_reply(self, port: int, reply_id: str, *, states: tuple[str, ...] = ("done", "error", "stopped"), timeout: float = 8.0) -> dict[str, Any]:
        def check():
            code, thread = self.get_json(port, "/api/plugins/ask/thread")
            if code != 200:
                return None
            for msg in thread.get("messages", []):
                if msg.get("id") == reply_id and msg.get("status") in states:
                    return msg
            return None

        return self.wait_for(check, timeout=timeout)

    def item_ids(self) -> list[str]:
        code, decisions = self.get_json(self._port, "/api/plugins/decisions")
        self.assertEqual(code, 200)
        return [item["item_id"] for item in decisions["items"]]

    def set_port(self, port: int) -> None:
        self._port = port
