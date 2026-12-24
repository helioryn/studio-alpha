"""Stdlib HTTP server for Studio Dashboard: JSON API, static frontend, PIN gate."""

from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import secrets
import sys
import threading
import time
import traceback
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, unquote, urlsplit

from . import __version__, release_stats, report, status
from .config import DEFAULT_HOST, DEFAULT_PORT, Settings, is_loopback
from .core import CoreServices
from .plugin_registry import PluginRegistry

STATIC_DIR = (Path(__file__).resolve().parent / "static").resolve()
COOKIE_NAME = "dash_auth"
MAX_BODY_BYTES = 4096
MAX_PLUGIN_BODY_BYTES = 32768
UNLOCK_MAX_ATTEMPTS = 10
UNLOCK_WINDOW_SECONDS = 60

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
}
STATIC_CSP = (
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
    "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
)
LOGIN_CSP = (
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
    "script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; "
    "form-action 'self'; frame-ancestors 'none'"
)

LOGIN_PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Studio Dashboard — locked</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
         background: #0b0f14; color: #e6edf3;
         font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { width: 100%; max-width: 340px; background: #121821; border: 1px solid #243142;
         border-radius: 12px; padding: 24px; }
  h1 { margin: 0 0 6px; font-size: 20px; }
  p { margin: 0 0 16px; color: #8b9bb0; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; }
  label { display: block; margin-bottom: 6px; font-size: 13px; color: #8b9bb0; }
  input { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid #2c3c50;
          background: #0b0f14; color: #e6edf3; font: inherit; letter-spacing: 0.15em; }
  button { width: 100%; margin-top: 12px; padding: 10px 12px; border: 0; border-radius: 8px;
           background: #4f8cff; color: #07111f; font: inherit; font-weight: 600; cursor: pointer; }
  button:hover { background: #6b9dff; }
  #err { margin: 12px 0 0; color: #f85149; }
  [hidden] { display: none; }
</style>
</head>
<body>
<main>
  <h1>Studio Dashboard</h1>
  <p>This dashboard is PIN-protected because it is bound beyond loopback. Enter the PIN from <code>DASH_PIN</code>.</p>
  <form id="pin-form" method="post" action="/api/unlock">
    <label for="pin">PIN</label>
    <input id="pin" name="pin" type="password" inputmode="numeric" autocomplete="current-password" autofocus required>
    <button type="submit">Unlock</button>
    <p id="err" role="alert" hidden>Incorrect PIN. Try again.</p>
  </form>
</main>
<script>
  const form = document.getElementById('pin-form');
  const err = document.getElementById('err');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    err.hidden = true;
    const pin = document.getElementById('pin').value;
    try {
      const res = await fetch('/api/unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin }),
      });
      if (res.ok) { location.reload(); return; }
    } catch (_) { /* fall through to error */ }
    err.hidden = false;
  });
</script>
</body>
</html>
"""


def _cookie_value(header: str, name: str) -> str | None:
    for part in header.split(";"):
        key, sep, value = part.strip().partition("=")
        if sep and key == name:
            return value.strip()
    return None


def _utc_now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class DataCache:
    """TTL cache around an expensive provider, with an optional disk fallback."""

    def __init__(
        self,
        loader: Callable[[], dict[str, Any]],
        *,
        ttl: int = 120,
        disk_path: Path | None = None,
        name: str = "data",
    ) -> None:
        self.loader = loader
        self.ttl = ttl
        self.disk_path = disk_path
        self.name = name
        self._value: dict[str, Any] | None = None
        self._loaded_at: float | None = None
        self._from_disk = False
        self._stale = False
        self._last_error: str | None = None
        self._lock = threading.Lock()
        self._clock: Callable[[], float] = time.monotonic

    def _wrap(self, value: dict[str, Any], *, source: str, stale: bool, error: str | None) -> dict[str, Any]:
        payload = dict(value)
        payload["cache"] = {
            "ttl_seconds": self.ttl,
            "source": source,
            "stale": stale,
            "refresh_error": error,
        }
        return payload

    def get(self, *, refresh: bool = False) -> dict[str, Any]:
        with self._lock:
            now = self._clock()
            fresh = (
                self._value is not None
                and self._loaded_at is not None
                and (now - self._loaded_at) < self.ttl
            )
            if not refresh and fresh:
                return self._wrap(self._value, source=("disk" if self._from_disk else "live"), stale=self._stale, error=self._last_error)

            try:
                value = self.loader()
                self._value = value
                self._loaded_at = now
                self._from_disk = False
                self._stale = False
                self._last_error = None
                self._write_disk(value)
                return self._wrap(value, source="live", stale=False, error=None)
            except Exception as exc:  # noqa: BLE001 - degrade gracefully
                error = str(exc)
                self._last_error = error
                if self._value is not None:
                    self._stale = True
                    return self._wrap(self._value, source=("disk" if self._from_disk else "live"), stale=True, error=error)
                disk_value = self._read_disk()
                if disk_value is not None:
                    self._value = disk_value
                    self._from_disk = True
                    self._stale = True
                    self._loaded_at = now
                    return self._wrap(disk_value, source="disk", stale=True, error=error)
                return self._wrap(
                    {
                        "generated_at": _utc_now(),
                        "status": "unavailable",
                        "error": error,
                    },
                    source="error",
                    stale=False,
                    error=error,
                )

    def invalidate(self) -> None:
        """Force the next ``get`` to refresh from the loader."""
        with self._lock:
            self._loaded_at = None

    def _write_disk(self, value: dict[str, Any]) -> None:
        if self.disk_path is None:
            return
        try:
            self.disk_path.parent.mkdir(parents=True, exist_ok=True)
            self.disk_path.write_text(
                json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
            )
        except OSError:
            pass

    def _read_disk(self) -> dict[str, Any] | None:
        if self.disk_path is None or not self.disk_path.is_file():
            return None
        try:
            data = json.loads(self.disk_path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else None
        except (OSError, json.JSONDecodeError):
            return None


class DashHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    dash_settings: Settings
    dash_pin: str | None
    dash_pin_enforced: bool
    dash_session_token: str | None
    dash_quiet: bool
    dash_unlock_lock: threading.Lock
    dash_unlock_attempts: dict[str, list[float]]
    dash_status_cache: DataCache
    dash_stats_cache: DataCache
    dash_core: CoreServices
    dash_registry: PluginRegistry

    def server_close(self) -> None:
        core = getattr(self, "dash_core", None)
        if core is not None:
            try:
                core.shutdown()
            except Exception:  # noqa: BLE001 - never block shutdown
                pass
        super().server_close()


def create_server(
    host: str | None = None,
    port: int | None = None,
    *,
    settings: Settings | None = None,
    pin: str | None = None,
    quiet: bool = False,
    status_provider: Callable[[], dict[str, Any]] | None = None,
    stats_provider: Callable[[], dict[str, Any]] | None = None,
    status_cache: DataCache | None = None,
    stats_cache: DataCache | None = None,
    plugin_dirs: list[Path] | None = None,
) -> DashHTTPServer:
    """Return a configured (not yet serving) HTTP server."""
    cfg = settings or Settings.from_env(quiet=quiet)
    bind_host = host if host is not None else cfg.host
    bind_port = int(port if port is not None else cfg.port)
    pin_value = (pin if pin is not None else cfg.pin) or None

    server = DashHTTPServer((bind_host, bind_port), DashHandler)
    server.dash_settings = cfg
    server.dash_pin = pin_value
    server.dash_pin_enforced = bool(pin_value) and not is_loopback(bind_host)
    server.dash_quiet = quiet or cfg.quiet
    server.dash_unlock_lock = threading.Lock()
    server.dash_unlock_attempts = {}
    server.dash_session_token = None
    if pin_value:
        secret = secrets.token_bytes(32)
        server.dash_session_token = hmac.new(secret, pin_value.encode("utf-8"), hashlib.sha256).hexdigest()

    if status_cache is None:
        loader = status_provider or (lambda: status.collect_status(cfg))
        status_cache = DataCache(loader, ttl=cfg.cache_ttl, name="status")
    if stats_cache is None:
        loader = stats_provider or (lambda: release_stats.build_snapshot(cfg))
        stats_cache = DataCache(
            loader, ttl=cfg.cache_ttl, disk_path=cfg.snapshot_path, name="release-stats"
        )
    server.dash_status_cache = status_cache
    server.dash_stats_cache = stats_cache

    core = CoreServices(
        cfg,
        status_cache=status_cache,
        stats_cache=stats_cache,
        quiet=quiet or cfg.quiet,
    )
    registry = PluginRegistry(core, plugin_dirs=plugin_dirs)
    registry.load()
    core.apply_cache_ttl()
    server.dash_core = core
    server.dash_registry = registry
    return server


class DashHandler(BaseHTTPRequestHandler):
    server: DashHTTPServer

    def log_message(self, fmt: str, *args: Any) -> None:
        if not self.server.dash_quiet:
            super().log_message(fmt, *args)

    # --- GET ---------------------------------------------------------------

    def do_GET(self) -> None:  # noqa: N802
        split = urlsplit(self.path)
        path = split.path
        params = parse_qs(split.query, keep_blank_values=True)

        if path == "/api/health":
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "service": "studiodashboard",
                    "version": __version__,
                    "pin_required": bool(self.server.dash_pin_enforced),
                    "pid": os.getpid(),
                },
            )
            return

        if path == "/api" or path.startswith("/api/"):
            if self.server.dash_pin_enforced and not self._is_authenticated():
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "pin_required", "message": "PIN required"})
                return
            self._handle_api_get(path, params)
            return

        if self.server.dash_pin_enforced and not self._is_authenticated():
            self._send_html(HTTPStatus.UNAUTHORIZED, LOGIN_PAGE)
            return
        self._serve_static(path)

    def _handle_api_get(self, path: str, params: dict[str, list[str]]) -> None:
        refresh = (params.get("refresh", ["0"])[0] or "").lower() in {"1", "true", "yes"}
        if path == "/api/plugins" or path.startswith("/api/plugins/"):
            self._dispatch_plugin("GET", path, params, None)
            return
        if path == "/api/status":
            self._send_json(HTTPStatus.OK, self.server.dash_status_cache.get(refresh=refresh))
            return
        if path == "/api/releases":
            self._send_json(HTTPStatus.OK, self.server.dash_stats_cache.get(refresh=refresh))
            return
        if path == "/api/releases/markdown":
            snapshot = self.server.dash_stats_cache.get(refresh=refresh)
            body = report.render_markdown(snapshot).encode("utf-8")
            self._send_bytes(
                HTTPStatus.OK,
                body,
                "text/markdown; charset=utf-8",
                {"Cache-Control": "no-store"},
            )
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})

    # --- POST --------------------------------------------------------------

    def do_POST(self) -> None:  # noqa: N802
        split = urlsplit(self.path)
        path = split.path
        if path == "/api/unlock":
            if not self.server.dash_pin_enforced:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
                return
            self._handle_unlock()
            return
        if path == "/api" or path.startswith("/api/"):
            if self.server.dash_pin_enforced and not self._is_authenticated():
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "pin_required", "message": "PIN required"})
                return
            if path == "/api/refresh":
                self._handle_refresh()
                return
            if path == "/api/plugins" or path.startswith("/api/plugins/"):
                self._handle_plugin_post(path, split.query)
                return
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})

    # --- plugin control plane ----------------------------------------------

    def _origin_allowed(self) -> bool:
        origin = self.headers.get("Origin")
        if origin is None:
            return True
        host = (self.headers.get("Host") or "").strip().lower()
        candidate = origin.strip().lower()
        if not host or candidate == "null":
            return False
        return candidate in (f"http://{host}", f"https://{host}")

    def _handle_plugin_post(self, path: str, raw_query: str) -> None:
        if not self._origin_allowed():
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "cross_origin_rejected", "message": "Origin does not match Host"})
            return
        content_type = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if content_type != "application/json":
            self._send_json(
                HTTPStatus.UNSUPPORTED_MEDIA_TYPE,
                {"error": "unsupported_media_type", "message": "POST requires Content-Type: application/json"},
            )
            return
        raw_length = self.headers.get("Content-Length")
        try:
            length = int(raw_length) if raw_length is not None else -1
        except ValueError:
            length = -1
        if length < 0:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_content_length"})
            return
        if length > MAX_PLUGIN_BODY_BYTES:
            self.close_connection = True
            self._send_json(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                {"error": "payload_too_large", "max_bytes": MAX_PLUGIN_BODY_BYTES},
            )
            return
        if length == 0:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_json"})
            return
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_json"})
            return
        if not isinstance(payload, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_body", "message": "JSON object required"})
            return
        query = parse_qs(raw_query, keep_blank_values=True)
        self._dispatch_plugin("POST", path, query, payload)

    def _dispatch_plugin(self, method: str, path: str, params: dict[str, list[str]], body: dict[str, Any] | None) -> None:
        registry = self.server.dash_registry
        try:
            if method == "GET" and path == "/api/plugins":
                status_code, payload = 200, registry.plugins_info()
            else:
                status_code, payload = registry.dispatch(
                    method, path, query=params, body=body, ip=self._client_ip()
                )
        except Exception:  # noqa: BLE001 - never leak tracebacks over HTTP
            if not self.server.dash_quiet:
                traceback.print_exc(file=sys.stderr)
            status_code, payload = 500, {"error": "internal_error"}
        try:
            http_status = HTTPStatus(status_code)
        except ValueError:
            http_status = HTTPStatus.INTERNAL_SERVER_ERROR
        self._send_json(http_status, payload)

    def _handle_refresh(self) -> None:
        stats = self.server.dash_stats_cache.get(refresh=True)
        status_payload = self.server.dash_status_cache.get(refresh=True)
        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "as_of": _utc_now(),
                "status_generated_at": status_payload.get("generated_at"),
                "stats_generated_at": stats.get("generated_at"),
                "stats_status": stats.get("status"),
                "status": status_payload,
                "release_stats": stats,
            },
        )

    # --- PIN gate ----------------------------------------------------------

    def _is_authenticated(self) -> bool:
        pin = self.server.dash_pin
        if not pin:
            return True
        supplied = self.headers.get("X-DASH-PIN")
        if supplied is not None and hmac.compare_digest(supplied.strip().encode("utf-8"), pin.encode("utf-8")):
            return True
        token = _cookie_value(self.headers.get("Cookie", ""), COOKIE_NAME)
        expected = self.server.dash_session_token
        if token and expected and hmac.compare_digest(token.encode("utf-8"), expected.encode("utf-8")):
            return True
        return False

    def _client_ip(self) -> str:
        return str(self.client_address[0]) if self.client_address else "unknown"

    def _unlock_retry_after(self, ip: str) -> int | None:
        now = time.monotonic()
        with self.server.dash_unlock_lock:
            attempts = [
                stamp
                for stamp in self.server.dash_unlock_attempts.get(ip, [])
                if now - stamp < UNLOCK_WINDOW_SECONDS
            ]
            if attempts:
                self.server.dash_unlock_attempts[ip] = attempts
            else:
                self.server.dash_unlock_attempts.pop(ip, None)
            if len(attempts) >= UNLOCK_MAX_ATTEMPTS:
                return max(1, math.ceil(UNLOCK_WINDOW_SECONDS - (now - attempts[0])))
            return None

    def _record_unlock_failure(self, ip: str) -> None:
        now = time.monotonic()
        with self.server.dash_unlock_lock:
            attempts = [
                stamp
                for stamp in self.server.dash_unlock_attempts.get(ip, [])
                if now - stamp < UNLOCK_WINDOW_SECONDS
            ]
            attempts.append(now)
            self.server.dash_unlock_attempts[ip] = attempts

    def _clear_unlock_failures(self, ip: str) -> None:
        with self.server.dash_unlock_lock:
            self.server.dash_unlock_attempts.pop(ip, None)

    def _handle_unlock(self) -> None:
        ip = self._client_ip()
        retry_after = self._unlock_retry_after(ip)
        if retry_after is not None:
            self._send_json(
                HTTPStatus.TOO_MANY_REQUESTS,
                {
                    "error": "too_many_attempts",
                    "message": "Too many PIN attempts; try again shortly",
                    "retry_after": retry_after,
                },
                extra_headers={"Retry-After": str(retry_after)},
            )
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_content_length"})
            return
        if length <= 0 or length > MAX_BODY_BYTES:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_body"})
            return
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_json"})
            return
        supplied = payload.get("pin") if isinstance(payload, dict) else None
        if not isinstance(supplied, str) or not supplied:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "pin_required"})
            return
        expected = self.server.dash_pin
        if not expected or not hmac.compare_digest(supplied.encode("utf-8"), expected.encode("utf-8")):
            self._record_unlock_failure(ip)
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "invalid_pin"})
            return
        self._clear_unlock_failures(ip)
        secure = ""
        forwarded_proto = (self.headers.get("X-Forwarded-Proto") or "").split(",")[0].strip().lower()
        if forwarded_proto == "https":
            secure = "; Secure"
        cookie = (
            f"{COOKIE_NAME}={self.server.dash_session_token}; Path=/; HttpOnly; SameSite=Lax; "
            f"Max-Age={30 * 24 * 3600}{secure}"
        )
        self._send_json(HTTPStatus.OK, {"ok": True}, extra_headers={"Set-Cookie": cookie})

    # --- static files ------------------------------------------------------

    def _serve_static(self, raw_path: str) -> None:
        try:
            path = unquote(raw_path)
        except Exception:
            self._send_text(HTTPStatus.BAD_REQUEST, "Bad request")
            return
        if "\x00" in path or "\\" in path:
            self._send_text(HTTPStatus.NOT_FOUND, "Not found")
            return
        if path.startswith("/plugins/"):
            self._serve_plugin_static(path)
            return
        relative = path.lstrip("/")
        index_file = STATIC_DIR / "index.html"
        if not relative:
            candidate = index_file
        else:
            candidate = (STATIC_DIR / relative).resolve()
            if not candidate.is_relative_to(STATIC_DIR) or not candidate.is_file():
                if candidate.is_relative_to(STATIC_DIR) and Path(relative).suffix == "":
                    candidate = index_file
                else:
                    self._send_text(HTTPStatus.NOT_FOUND, "Not found")
                    return
        if not candidate.is_file():
            self._send_text(HTTPStatus.NOT_FOUND, "Not found")
            return
        content_type = CONTENT_TYPES.get(candidate.suffix.lower(), "application/octet-stream")
        headers = {"Cache-Control": "no-cache"}
        if candidate.suffix.lower() in {".html", ".css", ".js", ".svg"}:
            headers["Content-Security-Policy"] = STATIC_CSP
        self._send_bytes(HTTPStatus.OK, candidate.read_bytes(), content_type, headers)

    def _serve_plugin_static(self, path: str) -> None:
        remainder = path[len("/plugins/") :]
        plugin_id, _, relpath = remainder.partition("/")
        if not plugin_id or not relpath:
            self._send_text(HTTPStatus.NOT_FOUND, "Not found")
            return
        candidate = self.server.dash_registry.static_file(plugin_id, relpath)
        if candidate is None:
            self._send_text(HTTPStatus.NOT_FOUND, "Not found")
            return
        content_type = CONTENT_TYPES.get(candidate.suffix.lower(), "application/octet-stream")
        headers = {"Cache-Control": "no-cache"}
        if candidate.suffix.lower() in {".html", ".css", ".js", ".svg"}:
            headers["Content-Security-Policy"] = STATIC_CSP
        self._send_bytes(HTTPStatus.OK, candidate.read_bytes(), content_type, headers)

    # --- response helpers --------------------------------------------------

    def _send_bytes(
        self,
        status_code: HTTPStatus,
        body: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(int(status_code))
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for key, value in (extra_headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_json(
        self,
        status_code: HTTPStatus,
        payload: dict[str, Any],
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = {"Cache-Control": "no-store"}
        if extra_headers:
            headers.update(extra_headers)
        self._send_bytes(status_code, body, "application/json; charset=utf-8", headers)

    def _send_html(self, status_code: HTTPStatus, text: str) -> None:
        self._send_bytes(
            status_code,
            text.encode("utf-8"),
            "text/html; charset=utf-8",
            {"Cache-Control": "no-store", "Content-Security-Policy": LOGIN_CSP},
        )

    def _send_text(self, status_code: HTTPStatus, text: str) -> None:
        self._send_bytes(
            status_code,
            text.encode("utf-8"),
            "text/plain; charset=utf-8",
            {"Cache-Control": "no-store"},
        )


def describe_urls(host: str, port: int) -> list[str]:
    if is_loopback(host):
        url_host = "[::1]" if host == "::1" else ("127.0.0.1" if host == "localhost" else host)
        return [f"Local:   http://{url_host}:{port}/"]
    shown = host if host not in {"0.0.0.0", "::"} else "<this-host-LAN-or-Tailscale-IP>"
    return [
        f"Local:   http://127.0.0.1:{port}/",
        f"Network: http://{shown}:{port}/  (trusted LAN/Tailscale only)",
    ]


def main() -> int:
    try:
        settings = Settings.from_env()
    except ValueError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        return 2
    for message in settings.startup_messages():
        print(message, file=sys.stderr)
    try:
        server = create_server(settings=settings)
    except OSError as exc:
        print(
            f"Could not bind {settings.host}:{settings.port}: {exc}. "
            "Is the port already in use? Pick another with PORT=<port>.",
            file=sys.stderr,
        )
        return 1
    bound_host, bound_port = server.server_address[0], server.server_address[1]
    print(f"Studio Dashboard {__version__} — studio: {settings.studio_dir}")
    print(f"Plugins: {', '.join(sorted(server.dash_registry.plugins)) or '(none)'}")
    for line in describe_urls(bound_host, bound_port):
        print(line)
    if not is_loopback(bound_host):
        print("Reachable from your laptop/phone on the same trusted LAN or Tailscale tailnet; never port-forward publicly.")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Studio Dashboard.")
    finally:
        server.server_close()
    return 0
