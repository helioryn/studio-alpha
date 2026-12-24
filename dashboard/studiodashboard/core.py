"""Core services for the Studio Dashboard control plane (stdlib only).

Shared plumbing used by the plugin registry and the built-in plugins:

* argv-only subprocess runner with timeouts + process-group kill
* redaction helper (never echo tokens, PINs or secret env values)
* persistent settings store (``data/settings.json``)
* append-only audit log (``data/audit.jsonl``)
* per-IP write rate limiter
* bounded job manager (``data/jobs/<job_id>.json``)
* OpenCode bridge (``opencode api`` CLI, async prompt + message polling)
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import signal
import subprocess
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping
from urllib.parse import urlencode

from .config import Settings
from .models import (
    AUTO_VALUE,
    ModelCatalog,
    is_auto_value,
)

# --- capabilities -----------------------------------------------------------

CAPABILITY_INFO: dict[str, str] = {
    "read": "Read dashboard data and plugin state (no side effects).",
    "write-studio": "Append records to the Studio work folder (decisions.md, inbox records).",
    "wake-session": "Start or interrupt an OpenCode Studio session run (spends OpenCode quota).",
    "run-script": "Run a fixed Studio script via argv (node scripts/...).",
    "github-rerun": "Rerun failed CI jobs via gh run rerun --failed (reversible GitHub write).",
    "settings": "Change persisted dashboard settings (plugin enable/disable, model/agent, cache TTL).",
}
VALID_CAPABILITIES = frozenset(CAPABILITY_INFO)

# --- time helpers -----------------------------------------------------------


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def utc_plus(seconds: float) -> str:
    return datetime.fromtimestamp(time.time() + seconds, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def compact_ts() -> str:
    now = datetime.now(timezone.utc)
    return now.strftime("%Y%m%dT%H%M%S") + f"{now.microsecond // 1000:03d}Z"


def stamp_from_ms(value: Any) -> str:
    try:
        ms = int(value)
    except (TypeError, ValueError):
        return utc_now()
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# --- redaction --------------------------------------------------------------

_SECRET_ENV_NAME_RE = re.compile(
    r"(?:TOKEN|SECRET|PASS(?:WORD|WD)?|PIN|API[_-]?KEY|CREDENTIAL|PRIVATE[_-]?KEY|AUTH)", re.IGNORECASE
)
_REDACT_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"github_pat_[A-Za-z0-9_]{8,}"), "[redacted-token]"),
    (re.compile(r"gh[pousr]_[A-Za-z0-9_]{8,}"), "[redacted-token]"),
    (re.compile(r"sk-[A-Za-z0-9_-]{10,}"), "[redacted-token]"),
    (re.compile(r"(?i)\b(authorization\s*[:=]\s*)(?:bearer\s+)?\S+"), r"\1[redacted]"),
    (
        re.compile(r"(?i)\b(password|passwd|secret|token|api[_-]?key|pin)\b(\s*[:=]\s*)(\S+)"),
        r"\1\2[redacted]",
    ),
]


def _env_secret_values(extra: Iterable[str] = ()) -> list[str]:
    values: set[str] = set()
    for key, value in os.environ.items():
        if value and len(value) >= 4 and _SECRET_ENV_NAME_RE.search(key):
            values.add(value)
    for value in extra:
        if value and len(value) >= 4:
            values.add(value)
    # Longest first so overlapping secrets redact cleanly.
    return sorted(values, key=len, reverse=True)


def redact_text(text: str, extra_secrets: Iterable[str] = ()) -> str:
    """Scrub token-like strings and secret env/PIN values from text."""
    if not isinstance(text, str) or not text:
        return text
    result = text
    for secret in _env_secret_values(extra_secrets):
        result = result.replace(secret, "[redacted]")
    for pattern, replacement in _REDACT_PATTERNS:
        result = pattern.sub(replacement, result)
    return result


def redact_obj(value: Any, extra_secrets: Iterable[str] = (), *, depth: int = 0) -> Any:
    """Recursively redact strings in JSON-like structures (bounded depth)."""
    if depth > 8:
        return "[truncated]"
    if isinstance(value, str):
        return redact_text(value, extra_secrets)
    if isinstance(value, dict):
        return {str(k): redact_obj(v, extra_secrets, depth=depth + 1) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [redact_obj(v, extra_secrets, depth=depth + 1) for v in value]
    if isinstance(value, (int, float, bool)) or value is None:
        return value
    return redact_text(str(value), extra_secrets)


# --- JSON helpers -----------------------------------------------------------


def read_json(path: Path, default: Any = None) -> Any:
    try:
        if not path.is_file():
            return default
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return default


def write_json_atomic(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


# --- errors -----------------------------------------------------------------


class PluginError(Exception):
    """A handler-level error with an HTTP status and JSON payload."""

    def __init__(self, status_code: int, error: str, **extra: Any) -> None:
        super().__init__(error)
        self.status = int(status_code)
        self.payload: dict[str, Any] = {"error": error, **extra}


class CapabilityDenied(PluginError):
    def __init__(self, plugin_id: str, capability: str) -> None:
        super().__init__(
            403,
            "capability_denied",
            plugin=plugin_id,
            capability=capability,
            message=f"Plugin {plugin_id!r} does not declare capability {capability!r}",
        )
        self.capability = capability


# --- subprocess runner ------------------------------------------------------


@dataclass
class CommandResult:
    argv: list[str]
    returncode: int | None
    stdout: str
    stderr: str
    timed_out: bool
    duration_ms: int
    error: str | None = None

    @property
    def ok(self) -> bool:
        return not self.timed_out and self.returncode == 0 and self.error is None


def _kill_process_group(proc: subprocess.Popen[Any]) -> None:
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        try:
            proc.kill()
        except OSError:
            pass


def run_command(
    argv: list[str],
    *,
    cwd: Path | str | None = None,
    timeout: float = 30.0,
    max_output: int = 1_048_576,
    on_spawn: Callable[[subprocess.Popen[Any]], None] | None = None,
    on_exit: Callable[[subprocess.Popen[Any]], None] | None = None,
) -> CommandResult:
    """Run an argv list (never a shell) with a timeout and clean process-group kill."""
    started = time.monotonic()
    if not argv or not all(isinstance(part, str) and part != "" for part in argv):
        return CommandResult(argv=list(argv), returncode=None, stdout="", stderr="", timed_out=False, duration_ms=0, error="invalid argv")
    proc: subprocess.Popen[Any] | None = None
    try:
        proc = subprocess.Popen(
            argv,
            cwd=str(cwd) if cwd is not None else None,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            errors="replace",
            start_new_session=True,
        )
    except FileNotFoundError:
        return CommandResult(
            argv=list(argv),
            returncode=None,
            stdout="",
            stderr="",
            timed_out=False,
            duration_ms=int((time.monotonic() - started) * 1000),
            error=f"executable not found: {argv[0]}",
        )
    except OSError as exc:
        return CommandResult(
            argv=list(argv),
            returncode=None,
            stdout="",
            stderr="",
            timed_out=False,
            duration_ms=int((time.monotonic() - started) * 1000),
            error=f"could not start process: {exc}",
        )
    if on_spawn is not None:
        on_spawn(proc)
    timed_out = False
    stdout = ""
    stderr = ""
    try:
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            _kill_process_group(proc)
            try:
                stdout, stderr = proc.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                stdout, stderr = "", ""
                try:
                    proc.kill()
                except OSError:
                    pass
    finally:
        if on_exit is not None:
            on_exit(proc)
    stdout = (stdout or "")[:max_output]
    stderr = (stderr or "")[:max_output]
    return CommandResult(
        argv=list(argv),
        returncode=proc.returncode,
        stdout=stdout,
        stderr=stderr,
        timed_out=timed_out,
        duration_ms=int((time.monotonic() - started) * 1000),
    )


# --- persistent settings store ---------------------------------------------


class SettingsStore:
    """Validated, persisted dashboard settings (``data/settings.json``).

    Shape::

        {
          "version": 1,
          "plugins": {"ask": true, "decisions": true, "settings": true},
          "overrides": {"ask_model": null, "studio_agent": null, "cache_ttl": null},
          "updated_at": "2026-12-23T06:00:00Z"
        }
    """

    VERSION = 1

    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()
        self._plugins: dict[str, bool] = {}
        self._overrides: dict[str, Any] = {"ask_model": None, "studio_agent": None, "cache_ttl": None}
        self._updated_at: str | None = None
        self.load()

    def load(self) -> None:
        raw = read_json(self.path, None)
        self._plugins = {}
        self._overrides = {"ask_model": None, "studio_agent": None, "cache_ttl": None}
        self._updated_at = None
        if not isinstance(raw, dict):
            return
        plugins = raw.get("plugins")
        if isinstance(plugins, dict):
            for key, value in plugins.items():
                if isinstance(key, str) and isinstance(value, bool):
                    self._plugins[key] = value
        overrides = raw.get("overrides")
        if isinstance(overrides, dict):
            if isinstance(overrides.get("ask_model"), str) and overrides["ask_model"].strip():
                stored_model = overrides["ask_model"].strip()
                self._overrides["ask_model"] = AUTO_VALUE if is_auto_value(stored_model) else stored_model
            if isinstance(overrides.get("studio_agent"), str) and overrides["studio_agent"].strip():
                self._overrides["studio_agent"] = overrides["studio_agent"].strip()
            ttl = overrides.get("cache_ttl")
            if isinstance(ttl, int) and not isinstance(ttl, bool) and 5 <= ttl <= 3600:
                self._overrides["cache_ttl"] = ttl
        if isinstance(raw.get("updated_at"), str):
            self._updated_at = raw["updated_at"]

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "version": self.VERSION,
                "plugins": dict(self._plugins),
                "overrides": dict(self._overrides),
                "updated_at": self._updated_at,
            }

    def plugin_enabled(self, plugin_id: str, *, core: bool = False) -> bool:
        if core:
            return True
        with self._lock:
            return bool(self._plugins.get(plugin_id, True))

    def save(self, *, plugins: Mapping[str, bool] | None = None, overrides: Mapping[str, Any] | None = None) -> dict[str, Any]:
        with self._lock:
            if plugins is not None:
                self._plugins = {str(k): bool(v) for k, v in plugins.items()}
            if overrides is not None:
                self._overrides = {
                    "ask_model": overrides.get("ask_model"),
                    "studio_agent": overrides.get("studio_agent"),
                    "cache_ttl": overrides.get("cache_ttl"),
                }
            self._updated_at = utc_now()
            payload = {
                "version": self.VERSION,
                "plugins": dict(self._plugins),
                "overrides": dict(self._overrides),
                "updated_at": self._updated_at,
            }
        write_json_atomic(self.path, payload)
        return payload

    @property
    def ask_model(self) -> str | None:
        return self._overrides.get("ask_model")

    @property
    def studio_agent(self) -> str | None:
        return self._overrides.get("studio_agent")

    @property
    def cache_ttl(self) -> int | None:
        return self._overrides.get("cache_ttl")


# --- audit log --------------------------------------------------------------


class AuditLog:
    """Append-only JSONL audit log with bounded, redacted entries."""

    def __init__(self, path: Path, *, max_read_bytes: int = 2 * 1024 * 1024) -> None:
        self.path = path
        self.max_read_bytes = max_read_bytes
        self._lock = threading.Lock()

    def append(
        self,
        action: str,
        params: Mapping[str, Any] | None = None,
        *,
        ok: bool = True,
        result: str = "ok",
        duration_ms: int | None = None,
        extra_secrets: Iterable[str] = (),
    ) -> dict[str, Any]:
        entry = {
            "ts": utc_now(),
            "action": str(action)[:80],
            "params": self._summarize(params or {}, extra_secrets),
            "ok": bool(ok),
            "result": redact_text(str(result), extra_secrets)[:240],
            "duration_ms": int(duration_ms) if duration_ms is not None else None,
        }
        line = json.dumps(entry, ensure_ascii=False)
        with self._lock:
            try:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                with self.path.open("a", encoding="utf-8") as fh:
                    fh.write(line + "\n")
            except OSError:
                pass
        return entry

    @staticmethod
    def _summarize(params: Mapping[str, Any], extra_secrets: Iterable[str]) -> dict[str, Any]:
        summary: dict[str, Any] = {}
        for key, value in list(params.items())[:12]:
            name = str(key)[:40]
            if isinstance(value, str):
                summary[name] = redact_text(value, extra_secrets)[:120]
            elif isinstance(value, (int, float, bool)) or value is None:
                summary[name] = value
            elif isinstance(value, (list, tuple)):
                summary[name] = [redact_text(str(v), extra_secrets)[:80] for v in list(value)[:10]]
            else:
                summary[name] = redact_text(str(value), extra_secrets)[:120]
        return summary

    def recent(self, limit: int = 50, *, extra_secrets: Iterable[str] = ()) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 200))
        try:
            if not self.path.is_file():
                return []
            size = self.path.stat().st_size
            with self.path.open("rb") as fh:
                if size > self.max_read_bytes:
                    fh.seek(size - self.max_read_bytes)
                    fh.readline()  # drop partial line
                raw = fh.read().decode("utf-8", errors="replace")
        except OSError:
            return []
        entries: list[dict[str, Any]] = []
        for line in raw.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                entries.append(redact_obj(obj, extra_secrets))
        entries.reverse()
        return entries[:limit]


# --- rate limiter -----------------------------------------------------------


class RateLimiter:
    """In-memory per-key minimum-interval limiter for write endpoints."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._last: dict[str, float] = {}

    def acquire(self, key: str, min_interval: float, *, clock: Callable[[], float] = time.monotonic) -> float | None:
        """Return None when allowed (and record the hit), else retry_after seconds."""
        if min_interval <= 0:
            return None
        now = clock()
        with self._lock:
            # Prune stale keys so the map stays bounded.
            for stale in [k for k, t in self._last.items() if now - t > 300.0]:
                self._last.pop(stale, None)
            last = self._last.get(key)
            if last is not None and (now - last) < min_interval:
                return round(min_interval - (now - last), 2)
            self._last[key] = now
            return None


# --- job manager ------------------------------------------------------------


JOB_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{4,63}$")


class JobManager:
    """Bounded in-memory job registry with persisted result files."""

    MAX_JOBS_IN_MEMORY = 50
    MAX_JOB_FILES = 200

    def __init__(self, jobs_dir: Path) -> None:
        self.jobs_dir = jobs_dir
        self._lock = threading.Lock()
        self._jobs: dict[str, dict[str, Any]] = {}

    def _new_id(self, kind: str) -> str:
        return f"{kind}-{compact_ts().lower()}-{secrets.token_hex(2)}"

    def create(self, kind: str, *, plugin: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        job = {
            "job_id": self._new_id(kind),
            "kind": kind,
            "plugin": plugin,
            "state": "queued",
            "params": params or {},
            "created_at": utc_now(),
            "started_at": None,
            "finished_at": None,
            "error": None,
            "result": None,
        }
        with self._lock:
            self._jobs[job["job_id"]] = job
            while len(self._jobs) > self.MAX_JOBS_IN_MEMORY:
                oldest = next(iter(self._jobs))
                self._jobs.pop(oldest, None)
        self._persist(job)
        return dict(job)

    def update(self, job_id: str, **fields: Any) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            job.update(fields)
            snapshot = dict(job)
        self._persist(snapshot)
        return snapshot

    def get(self, job_id: str) -> dict[str, Any] | None:
        if not JOB_ID_RE.match(job_id or ""):
            return None
        with self._lock:
            job = self._jobs.get(job_id)
            if job is not None:
                return dict(job)
        path = self.jobs_dir / f"{job_id}.json"
        if path.is_file():
            data = read_json(path, None)
            if isinstance(data, dict) and data.get("job_id") == job_id:
                if data.get("state") in {"queued", "running"}:
                    # Stale job from a previous dashboard process: mark it honestly.
                    data["state"] = "error"
                    data["error"] = "Interrupted by dashboard restart"
                    data["finished_at"] = utc_now()
                    self._persist(data)
                return data
        return None

    def start(self, kind: str, *, plugin: str, fn: Callable[[dict[str, Any]], dict[str, Any] | None], params: dict[str, Any] | None = None) -> dict[str, Any]:
        job = self.create(kind, plugin=plugin, params=params)
        job_id = job["job_id"]

        def runner() -> None:
            self.update(job_id, state="running", started_at=utc_now())
            try:
                result = fn(dict(job))
                self.update(job_id, state="done", result=result, finished_at=utc_now())
            except Exception as exc:  # noqa: BLE001 - recorded as job error
                self.update(job_id, state="error", error=str(exc)[:500], finished_at=utc_now())

        thread = threading.Thread(target=runner, name=f"job-{job_id}", daemon=True)
        thread.start()
        return job

    def _persist(self, job: Mapping[str, Any]) -> None:
        try:
            self.jobs_dir.mkdir(parents=True, exist_ok=True)
            write_json_atomic(self.jobs_dir / f"{job['job_id']}.json", dict(job))
            self._prune_files()
        except OSError:
            pass

    def _prune_files(self) -> None:
        try:
            files = sorted(self.jobs_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
        except OSError:
            return
        for stale in files[self.MAX_JOB_FILES :]:
            try:
                stale.unlink()
            except OSError:
                pass


# --- OpenCode bridge --------------------------------------------------------


ASK_SESSION_ID = "ses_dashboard_ask"
ASK_SESSION_TITLE = "Dashboard — Ask the Master"
DECISIONS_SESSION_ID = "ses_dashboard_decisions"
DECISIONS_SESSION_TITLE = "Dashboard — Owner Decisions"

MODEL_RE = re.compile(r"^([a-z0-9][a-z0-9-]{0,40})/([A-Za-z0-9][A-Za-z0-9._:-]{0,60})(?:#([A-Za-z0-9._-]{1,20}))?$")
AGENT_RE = re.compile(r"^[a-z][a-z0-9-]{0,30}$")


def parse_model(model: str) -> tuple[str | None, dict[str, Any]]:
    """Parse ``provider/model[#variant]`` into a Model.Ref dict."""
    match = MODEL_RE.match(model or "")
    if not match:
        return None, {}
    provider_id, model_id, variant = match.group(1), match.group(2), match.group(3)
    ref: dict[str, Any] = {"id": model_id, "providerID": provider_id}
    if variant:
        ref["variant"] = variant
    return provider_id, ref


@dataclass
class ApiResult:
    ok: bool
    data: Any = None
    error: str | None = None
    raw_stdout: str = ""
    raw_stderr: str = ""
    timed_out: bool = False
    error_tag: str | None = None


class OpenCodeBridge:
    """Talks to the OpenCode background service through the ``opencode api`` CLI.

    Never touches ``~/.config/opencode/service.json`` or any secret; the CLI
    carries its own auth. Every call is an argv list with a timeout.
    """

    def __init__(self, services: "CoreServices") -> None:
        self.services = services

    def _run_api(self, method: str, path: str, *, data: Any = None, params: Mapping[str, Any] | None = None, timeout: float = 20.0) -> CommandResult:
        # Query params must be URL-encoded into the path query string: the real
        # opencode CLI v2.6.1 ignores `--param` for GET query params
        # (e.g. `.../message --param cursor=X` repeats page 1, while
        # `.../message?cursor=X` returns the next page).
        query = [(key, str(value)) for key, value in (params or {}).items() if value is not None]
        target = path
        if query:
            separator = "&" if "?" in path else "?"
            target = f"{path}{separator}{urlencode(query)}"
        argv = [str(self.services.settings.opencode_bin), "api", method, target]
        if data is not None:
            argv += ["--data", json.dumps(data, ensure_ascii=False)]
        cwd = self.services.settings.studio_dir if Path(self.services.settings.studio_dir).is_dir() else None
        return self.services.run_command(argv, cwd=cwd, timeout=timeout, max_output=2 * 1024 * 1024)

    def api(self, method: str, path: str, *, data: Any = None, params: Mapping[str, Any] | None = None, timeout: float = 20.0) -> ApiResult:
        result = self._run_api(method, path, data=data, params=params, timeout=timeout)
        secrets = self.services.secret_values()
        if result.error is not None and result.returncode is None:
            return ApiResult(ok=False, error=redact_text(result.error, secrets), timed_out=result.timed_out)
        if result.timed_out:
            return ApiResult(ok=False, error=f"opencode api {method} {path} timed out after {timeout:g}s", timed_out=True)
        if result.returncode == 0:
            stdout = (result.stdout or "").strip()
            if not stdout:
                return ApiResult(ok=True, data={}, raw_stdout=result.stdout)
            try:
                return ApiResult(ok=True, data=json.loads(stdout), raw_stdout=result.stdout)
            except json.JSONDecodeError:
                # Some endpoints (e.g. SSE) do not return JSON; surface as text data.
                return ApiResult(ok=True, data={"text": stdout}, raw_stdout=result.stdout)
        tag = None
        message = None
        try:
            err_obj = json.loads((result.stdout or "").strip() or "null")
            if isinstance(err_obj, dict):
                tag = err_obj.get("_tag")
                message = err_obj.get("message")
        except json.JSONDecodeError:
            err_obj = None
        if not message:
            first = ((result.stderr or result.stdout or "").strip().splitlines() or [""])[0]
            message = first or f"opencode api exited {result.returncode}"
        return ApiResult(
            ok=False,
            error=redact_text(f"{tag}: {message}" if tag else str(message), secrets)[:300],
            raw_stdout=result.stdout,
            raw_stderr=result.stderr,
            error_tag=tag if isinstance(tag, str) else None,
        )

    def ensure_session(self, session_id: str, title: str, agent: str, model: str | None = None, *, timeout: float = 20.0) -> tuple[bool, dict[str, Any] | None, str | None]:
        """Create-if-missing the dedicated session and sync agent/model settings.

        When *model* is None the model is left to OpenCode's own default.
        """
        model_ref: dict[str, Any] | None = None
        if model is not None:
            provider_id, parsed_ref = parse_model(model)
            if provider_id is None:
                return False, None, f"invalid model {model!r}; expected provider/model"
            model_ref = parsed_ref
        if not AGENT_RE.match(agent or ""):
            return False, None, f"invalid agent {agent!r}"
        payload: dict[str, Any] = {
            "id": session_id,
            "title": title,
            "agent": agent,
            "location": {"directory": str(self.services.settings.studio_dir)},
        }
        if model_ref is not None:
            payload["model"] = model_ref
        created = self.api("POST", "/api/session", data=payload, timeout=timeout)
        if not created.ok:
            return False, None, f"could not open Studio session: {created.error}"
        info = created.data.get("data") if isinstance(created.data, dict) else None
        if not isinstance(info, dict):
            return False, None, "unexpected session response from OpenCode"
        current_agent = info.get("agent")
        current_model = info.get("model") if isinstance(info.get("model"), dict) else {}
        if current_agent != agent:
            switched = self.api("POST", f"/api/session/{session_id}/agent", data={"agent": agent}, timeout=timeout)
            if not switched.ok:
                return False, None, f"could not switch session agent to {agent!r}: {switched.error}"
            info["agent"] = agent
        if model_ref is not None:
            want_variant = model_ref.get("variant")
            model_differs = (
                current_model.get("providerID") != model_ref.get("providerID")
                or current_model.get("id") != model_ref.get("id")
                or (want_variant is not None and current_model.get("variant") != want_variant)
            )
            if model_differs:
                switched = self.api("POST", f"/api/session/{session_id}/model", data={"model": model_ref}, timeout=timeout)
                if not switched.ok:
                    return False, None, f"could not switch session model to {model!r}: {switched.error}"
                info["model"] = model_ref
        summary = {
            "id": session_id,
            "title": info.get("title", title),
            "agent": info.get("agent", agent),
            "model": info.get("model", model_ref),
        }
        return True, summary, None

    def send_prompt(self, session_id: str, message_id: str, text: str, *, timeout: float = 20.0) -> tuple[bool, dict[str, Any] | None, str | None, str | None]:
        """Queue a user message in the session. Returns (ok, data, error, error_tag)."""
        payload = {"id": message_id, "text": text, "delivery": "queue"}
        result = self.api("POST", f"/api/session/{session_id}/prompt", data=payload, timeout=timeout)
        if not result.ok:
            return False, None, result.error, result.error_tag
        data = result.data.get("data") if isinstance(result.data, dict) else result.data
        return True, data if isinstance(data, dict) else {}, None, None

    def list_messages(
        self,
        session_id: str,
        *,
        limit: int = 50,
        timeout: float = 15.0,
        cursor: str | None = None,
    ) -> tuple[bool, list[dict[str, Any]] | None, str | None, str | None]:
        """Fetch one page of session messages (newest first).

        Returns ``(ok, messages, next_cursor, error)``. The server pages with an
        opaque ``cursor`` (do not combine it with ``order``); callers follow
        ``next_cursor`` for bounded extra pages when they need older messages.
        Query params are URL-encoded into the path query string (never ``--param``).
        """
        params: dict[str, Any] = {}
        if cursor:
            params["cursor"] = cursor
        else:
            params["limit"] = max(1, min(int(limit), 200))
            params["order"] = "desc"
        result = self.api(
            "GET",
            f"/api/session/{session_id}/message",
            params=params,
            timeout=timeout,
        )
        if not result.ok:
            return False, None, None, result.error
        if not isinstance(result.data, dict):
            return False, None, None, "unexpected message list response from OpenCode"
        data = result.data.get("data")
        if not isinstance(data, list):
            return False, None, None, "unexpected message list response from OpenCode"
        cursor_obj = result.data.get("cursor")
        next_cursor = cursor_obj.get("next") if isinstance(cursor_obj, dict) else None
        if not isinstance(next_cursor, str) or not next_cursor:
            next_cursor = None
        return True, [m for m in data if isinstance(m, dict)], next_cursor, None

    def interrupt(self, session_id: str, *, timeout: float = 15.0) -> tuple[bool, str | None]:
        result = self.api("POST", f"/api/session/{session_id}/interrupt", timeout=timeout)
        return result.ok, result.error

    def wake(self, *, session_id: str, title: str, agent: str, model: str | None, message_id: str, prompt: str, timeout: float) -> tuple[bool, dict[str, Any] | None, str | None]:
        ok, session, err = self.ensure_session(session_id, title, agent, model, timeout=timeout)
        if not ok:
            return False, None, err
        ok, _, err, _tag = self.send_prompt(session_id, message_id, prompt, timeout=timeout)
        if not ok:
            return False, session, err
        return True, session, None

    def service_info(self, *, timeout: float = 6.0) -> tuple[bool, dict[str, Any] | None, str | None]:
        result = self.api("GET", "/api/info", timeout=timeout)
        if not result.ok:
            return False, None, result.error
        data = result.data if isinstance(result.data, dict) else {}
        return True, {"version": data.get("version")}, None


# --- core services ----------------------------------------------------------


class CoreServices:
    """Shared services handed to every plugin (registry, audit, jobs, bridge)."""

    def __init__(
        self,
        settings: Settings,
        *,
        status_cache: Any = None,
        stats_cache: Any = None,
        plugin_flags: Mapping[str, bool] | None = None,
        quiet: bool = False,
    ) -> None:
        self.settings = settings
        self.status_cache = status_cache
        self.stats_cache = stats_cache
        self.quiet = quiet
        self.plugin_flags: dict[str, bool] = dict(plugin_flags or {})
        self.settings_store = SettingsStore(settings.settings_path)
        self.audit = AuditLog(settings.audit_path)
        self.jobs = JobManager(settings.jobs_dir)
        self.rate_limiter = RateLimiter()
        self.bridge = OpenCodeBridge(self)
        self.models = ModelCatalog(self)
        self.stop_event = threading.Event()
        self._procs_lock = threading.Lock()
        self._procs: set[subprocess.Popen[Any]] = set()
        self._threads_lock = threading.Lock()
        self._threads: list[threading.Thread] = []
        self._shutdown_lock = threading.Lock()
        self._shut_down = False

    # --- secrets / redaction ---------------------------------------------

    def secret_values(self) -> list[str]:
        extra = [self.settings.pin] if self.settings.pin else []
        return [v for v in extra if v]

    def redact(self, text: str) -> str:
        return redact_text(text, self.secret_values())

    def redact_obj(self, value: Any) -> Any:
        return redact_obj(value, self.secret_values())

    # --- effective settings ------------------------------------------------

    def configured_model(self) -> str:
        """Saved/env model value: ``"auto"`` (OpenCode default) or an explicit ``provider/model[#variant]``."""
        raw = self.settings_store.ask_model or self.settings.studio_model or AUTO_VALUE
        value = str(raw).strip()
        if not value or is_auto_value(value):
            return AUTO_VALUE
        return value

    def model_mode(self) -> str:
        return "auto" if self.configured_model() == AUTO_VALUE else "manual"

    def models_payload(self, *, refresh: bool = False) -> dict[str, Any]:
        return self.models.payload(refresh=refresh)

    def model_candidates(self) -> list[str]:
        """Ordered model ids to try: the resolved OpenCode default, or just the manual override.

        An empty list means "leave the model unset so OpenCode chooses its default".
        """
        configured = self.configured_model()
        if configured != AUTO_VALUE:
            return [configured]
        default = self.models.default_model()
        return [default] if default else []

    def effective_model(self) -> str | None:
        candidates = self.model_candidates()
        return candidates[0] if candidates else None

    def effective_agent(self) -> str:
        return self.settings_store.studio_agent or self.settings.studio_agent

    def effective_cache_ttl(self) -> int:
        ttl = self.settings_store.cache_ttl
        return ttl if isinstance(ttl, int) else self.settings.cache_ttl

    def apply_cache_ttl(self) -> None:
        ttl = self.effective_cache_ttl()
        for cache in (self.status_cache, self.stats_cache):
            if cache is not None:
                cache.ttl = ttl

    # --- process + thread tracking ------------------------------------------

    def _on_spawn(self, proc: subprocess.Popen[Any]) -> None:
        with self._procs_lock:
            self._procs.add(proc)

    def _on_exit(self, proc: subprocess.Popen[Any]) -> None:
        with self._procs_lock:
            self._procs.discard(proc)

    def run_command(self, argv: list[str], *, cwd: Path | str | None = None, timeout: float = 30.0, max_output: int = 1_048_576) -> CommandResult:
        return run_command(argv, cwd=cwd, timeout=timeout, max_output=max_output, on_spawn=self._on_spawn, on_exit=self._on_exit)

    def start_thread(self, target: Callable[..., Any], *, name: str, args: tuple[Any, ...] = ()) -> threading.Thread:
        thread = threading.Thread(target=target, args=args, name=name, daemon=True)
        with self._threads_lock:
            self._threads = [t for t in self._threads if t.is_alive()]
            self._threads.append(thread)
        thread.start()
        return thread

    def rate_limit(self, ip: str, scope: str) -> tuple[bool, float | None]:
        retry_after = self.rate_limiter.acquire(f"{scope}:{ip}", self.settings.write_min_interval)
        return retry_after is None, retry_after

    def audit_write(
        self,
        action: str,
        params: Mapping[str, Any] | None = None,
        *,
        ok: bool = True,
        result: str = "ok",
        duration_ms: int | None = None,
    ) -> dict[str, Any]:
        return self.audit.append(action, params, ok=ok, result=result, duration_ms=duration_ms, extra_secrets=self.secret_values())

    def audit_recent(self, limit: int = 50) -> list[dict[str, Any]]:
        return self.audit.recent(limit, extra_secrets=self.secret_values())

    # --- shutdown -----------------------------------------------------------

    def shutdown(self) -> None:
        with self._shutdown_lock:
            if self._shut_down:
                return
            self._shut_down = True
        self.stop_event.set()
        with self._procs_lock:
            procs = list(self._procs)
        for proc in procs:
            _kill_process_group(proc)
        deadline = time.monotonic() + 2.5
        with self._threads_lock:
            threads = list(self._threads)
        for thread in threads:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            thread.join(timeout=remaining)
