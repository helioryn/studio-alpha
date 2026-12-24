"""Model catalogue for the Studio Dashboard (stdlib only).

The default ("auto") means: use **OpenCode's configured default model**. The
dashboard asks the local OpenCode service (`opencode api GET /api/model/default`)
for that model; if it cannot be resolved, the session is created without a model
and OpenCode picks its own default. Choosing a model explicitly (provider/model)
pins it for the Ask chat and decision wakes.

Everything pure (parsing, grouping, cost metadata, failover decision) is
unit-testable without subprocesses; :class:`ModelCatalog` wraps the cached
``opencode models`` / ``/api/model/default`` calls.
"""

from __future__ import annotations

import re
import threading
import time
from datetime import datetime, timezone
from typing import Any, Iterable

AUTO_VALUE = "auto"
MODEL_CACHE_TTL_SECONDS = 300.0
DEFAULT_MODEL_TTL_SECONDS = 120.0
MAX_FAILOVER_ATTEMPTS = 4

MODEL_LINE_RE = re.compile(r"^([a-z0-9][a-z0-9-]{0,40})/([A-Za-z0-9][A-Za-z0-9._:-]{0,60})$")

# Quota / rate-limit / billing / overload errors that justify trying another model
# when an ordered chain is available.
FAILOVER_MESSAGE_RE = re.compile(
    r"(?i)(quota|usage[ _-]?limit|rate[ _-]?limit|ratelimit|too many requests|"
    r"insufficient[ _-]?(?:credit|credits|quota|balance|funds)|credit balance|out of credits|no credits|"
    r"billing|payment required|workspace limit|overloaded|overload|capacity|"
    r"resource[ _-]?exhausted|service unavailable)"
)
FAILOVER_TAG_RE = re.compile(r"(?i)(quota|rate.?limit|usage|billing|overload|capacity|exhaust)")


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def is_auto_value(value: Any) -> bool:
    return isinstance(value, str) and value.strip().lower() == AUTO_VALUE


def cost_is_free(cost: Any) -> bool | None:
    """True when rich cost metadata says every token price is zero.

    Returns ``None`` when the metadata has no usable cost list so callers fall
    back to the ``-free`` suffix check.
    """
    if not isinstance(cost, list) or not cost:
        return None
    for entry in cost:
        if not isinstance(entry, dict):
            return None
        cache = entry.get("cache") if isinstance(entry.get("cache"), dict) else {}
        for raw in (entry.get("input"), entry.get("output"), cache.get("read"), cache.get("write")):
            if raw is None:
                continue
            if isinstance(raw, bool):
                return None
            try:
                value = float(raw)
            except (TypeError, ValueError):
                return None
            if value > 0:
                return False
    return True


def model_is_free(model_name: str, meta: dict[str, Any] | None = None) -> bool:
    """Free if rich cost metadata says so, else the ``-free`` id suffix."""
    if isinstance(meta, dict) and meta.get("free") is not None:
        return bool(meta.get("free"))
    name = (model_name or "").strip().lower()
    return name.endswith("-free")


def metadata_from_model_api(raw: Any) -> dict[str, dict[str, Any]]:
    """Normalise ``opencode api GET /api/model`` data into ``{provider/model: meta}``."""
    items = raw.get("data") if isinstance(raw, dict) else raw
    if not isinstance(items, list):
        return {}
    meta: dict[str, dict[str, Any]] = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        provider = item.get("providerID")
        model_id = item.get("modelID") or item.get("id")
        if not isinstance(provider, str) or not isinstance(model_id, str):
            continue
        full = f"{provider}/{model_id}"
        if not MODEL_LINE_RE.match(full):
            continue
        label = item.get("name")
        label = label.strip()[:80] if isinstance(label, str) and label.strip() else None
        meta[full] = {"label": label, "free": cost_is_free(item.get("cost"))}
    return meta


def default_model_from_api(raw: Any) -> str | None:
    """Extract ``provider/model`` from ``opencode api GET /api/model/default``."""
    item = raw.get("data") if isinstance(raw, dict) and isinstance(raw.get("data"), dict) else raw
    if not isinstance(item, dict):
        return None
    provider = item.get("providerID")
    model_id = item.get("modelID") or item.get("id")
    if not isinstance(provider, str) or not isinstance(model_id, str):
        return None
    full = f"{provider}/{model_id}"
    return full if MODEL_LINE_RE.match(full) else None


def parse_model_lines(text: str) -> list[dict[str, str]]:
    """Parse ``opencode models`` stdout (one ``provider/model`` per line)."""
    if not isinstance(text, str):
        return []
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        token = line.split()[0]
        if not MODEL_LINE_RE.match(token) or token in seen:
            continue
        seen.add(token)
        provider, name = token.split("/", 1)
        out.append({"id": token, "provider": provider, "name": name, "label": None, "free": False})
    return out


def make_model_entry(full_id: str, meta: dict[str, Any] | None = None, *, kind: str | None = None) -> dict[str, Any]:
    provider, name = full_id.split("/", 1)
    info = meta if isinstance(meta, dict) else {}
    entry: dict[str, Any] = {
        "id": full_id,
        "provider": provider,
        "name": name,
        "label": info.get("label") if isinstance(info.get("label"), str) else None,
        "free": model_is_free(name, info),
    }
    if kind is not None:
        entry["kind"] = kind
    return entry


def build_models(lines_text: str, metadata: dict[str, dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """Parse CLI output and attach ``free`` / ``label`` from optional metadata."""
    meta = metadata or {}
    entries: list[dict[str, Any]] = []
    for parsed in parse_model_lines(lines_text):
        entries.append(make_model_entry(parsed["id"], meta.get(parsed["id"])))
    return entries


def group_models_by_provider(models: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """Group flat model entries by provider (alphabetically)."""
    grouped: dict[str, list[dict[str, Any]]] = {}
    for model in models:
        if isinstance(model, dict) and model.get("provider") and model.get("id"):
            grouped.setdefault(str(model["provider"]), []).append(model)
    return [
        {
            "id": provider,
            "models": sorted(grouped[provider], key=lambda m: str(m.get("name", m.get("id", "")))),
        }
        for provider in sorted(grouped)
    ]


# --- failover decision ------------------------------------------------------


def is_failover_error(message: Any, tag: Any = None) -> bool:
    if isinstance(tag, str) and tag and FAILOVER_TAG_RE.search(tag):
        return True
    if isinstance(message, str) and message and FAILOVER_MESSAGE_RE.search(message):
        return True
    return False


def failover_next(
    mode: str,
    chain: Iterable[str],
    tried: Iterable[str],
    error: Any,
    tag: Any = None,
    *,
    max_attempts: int = MAX_FAILOVER_ATTEMPTS,
) -> str | None:
    """Next model in an explicit chain after a quota/rate/billing/overload failure.

    Manual mode never switches; attempts are bounded to ``max_attempts`` total.
    """
    if mode != "auto":
        return None
    tried_list = [t for t in tried if isinstance(t, str)]
    if len(tried_list) >= max_attempts:
        return None
    if not is_failover_error(error, tag):
        return None
    seen = set(tried_list)
    for candidate in chain:
        if isinstance(candidate, str) and candidate and candidate not in seen:
            return candidate
    return None


# --- cached catalogue -------------------------------------------------------


class ModelCatalog:
    """Caches ``opencode models`` output and the OpenCode default model for a short TTL.

    Failed CLI fetches are negatively cached for a short backoff so an outage
    does not spawn a subprocess on every request; ``refresh=True`` bypasses both
    caches. The state lock is never held while the CLI/API subprocesses run.
    """

    def __init__(
        self,
        services: Any,
        *,
        ttl: float = MODEL_CACHE_TTL_SECONDS,
        default_ttl: float = DEFAULT_MODEL_TTL_SECONDS,
        error_ttl: float = 30.0,
        clock=time.monotonic,
        cli_timeout: float = 15.0,
    ) -> None:
        self.services = services
        self.ttl = float(ttl)
        self.default_ttl = float(default_ttl)
        self.error_ttl = float(error_ttl)
        self.clock = clock
        self.cli_timeout = float(cli_timeout)
        self._lock = threading.RLock()
        self._fetch_lock = threading.Lock()
        self._models: list[dict[str, Any]] | None = None
        self._fetched_at: str | None = None
        self._fetched_mono: float | None = None
        self._error: str | None = None
        self._failed_mono: float | None = None
        self._default_model: str | None = None
        self._default_at: str | None = None
        self._default_mono: float | None = None
        self._default_error: str | None = None
        self._default_failed_mono: float | None = None

    def reset(self) -> None:
        with self._lock:
            self._models = None
            self._fetched_at = None
            self._fetched_mono = None
            self._error = None
            self._failed_mono = None
            self._default_model = None
            self._default_at = None
            self._default_mono = None
            self._default_error = None
            self._default_failed_mono = None

    def _error_text(self, result: Any) -> str:
        if getattr(result, "timed_out", False):
            return f"opencode models timed out after {self.cli_timeout:g}s"
        if getattr(result, "error", None):
            return str(result.error)
        raw = (getattr(result, "stderr", "") or getattr(result, "stdout", "") or "").strip()
        first = raw.splitlines()[0] if raw else ""
        if not first:
            first = f"opencode models exited {getattr(result, 'returncode', None)}"
        return first[:240]

    def _metadata(self) -> dict[str, dict[str, Any]]:
        try:
            result = self.services.bridge.api("GET", "/api/model", timeout=8.0)
        except Exception:  # noqa: BLE001 - cost metadata is best-effort only
            return {}
        if not getattr(result, "ok", False) or not isinstance(getattr(result, "data", None), dict):
            return {}
        return metadata_from_model_api(result.data)

    def _fetch_live(self) -> tuple[list[dict[str, Any]] | None, str | None]:
        settings = self.services.settings
        argv = [str(settings.opencode_bin), "models"]
        cwd = settings.studio_dir if getattr(settings, "studio_dir", None) and getattr(settings.studio_dir, "is_dir", lambda: False)() else None
        try:
            result = self.services.run_command(argv, cwd=cwd, timeout=self.cli_timeout, max_output=512 * 1024)
        except Exception as exc:  # noqa: BLE001 - report honestly, never crash the endpoint
            return None, self.services.redact(f"opencode models failed: {exc}")[:240]
        if not result.ok:
            return None, self.services.redact(self._error_text(result))[:240]
        metadata = self._metadata()
        models = build_models(result.stdout or "", metadata)
        if not models:
            return None, "opencode models returned no models"
        return models, None

    def _cached_locked(self) -> dict[str, Any] | None:
        """Fresh cache or negative-cache result (caller holds ``_lock``)."""
        now_mono = self.clock()
        have_cache = self._models is not None and self._fetched_mono is not None
        if have_cache and (now_mono - self._fetched_mono) < self.ttl:
            return self._build_payload(
                self._models or [],
                source="cache",
                stale=False,
                error=None,
                available=True,
                fetched_at=self._fetched_at or _utc_now(),
            )
        if self._failed_mono is not None and (now_mono - self._failed_mono) < self.error_ttl:
            if have_cache:
                return self._build_payload(
                    self._models or [],
                    source="cache",
                    stale=True,
                    error=self._error,
                    available=True,
                    fetched_at=self._fetched_at or _utc_now(),
                )
            return self._build_payload(
                [],
                source="static",
                stale=False,
                error=self._error,
                available=False,
                fetched_at=_utc_now(),
            )
        return None

    def payload(self, *, refresh: bool = False) -> dict[str, Any]:
        if not refresh:
            with self._lock:
                cached = self._cached_locked()
                if cached is not None:
                    return cached
        with self._fetch_lock:
            if not refresh:
                with self._lock:
                    cached = self._cached_locked()
                    if cached is not None:
                        return cached
            models, error = self._fetch_live()
            with self._lock:
                if models is not None:
                    fetched_at = _utc_now()
                    self._models = models
                    self._fetched_at = fetched_at
                    self._fetched_mono = self.clock()
                    self._error = None
                    self._failed_mono = None
                    return self._build_payload(models, source="live", stale=False, error=None, available=True, fetched_at=fetched_at)
                self._error = error
                self._failed_mono = self.clock()
                if self._models is not None and self._fetched_mono is not None:
                    return self._build_payload(
                        self._models,
                        source="cache",
                        stale=True,
                        error=error,
                        available=True,
                        fetched_at=self._fetched_at or _utc_now(),
                    )
                return self._build_payload([], source="static", stale=False, error=error, available=False, fetched_at=_utc_now())

    def _build_payload(
        self,
        models: list[dict[str, Any]],
        *,
        source: str,
        stale: bool,
        error: str | None,
        available: bool,
        fetched_at: str,
    ) -> dict[str, Any]:
        default_model, default_source, default_error = self._default_payload()
        default_entry = None
        if default_model:
            meta = next((m for m in models if m.get("id") == default_model), None)
            default_entry = dict(meta) if meta else make_model_entry(default_model, None, kind="default")
            default_entry["kind"] = "default"
        chain = [default_entry] if default_entry else []
        providers = group_models_by_provider(models)
        return {
            "ok": True,
            "generated_at": fetched_at,
            "checked_at": _utc_now(),
            "available": bool(available),
            "stale": bool(stale),
            "source": source,
            "error": error,
            "cache_ttl_seconds": int(self.ttl),
            "providers": providers,
            "models": models,
            "free_models": [m for m in models if m.get("free")],
            "default": {
                "model": default_model,
                "source": default_source,
                "error": default_error,
                "generated_at": fetched_at,
            },
            "auto": {
                "model": default_model,
                "free": bool(default_entry.get("free")) if default_entry else False,
                "kind": "default" if default_entry else None,
                "chain": chain,
                "source": default_source,
                "available": bool(default_model),
                "stale": False,
                "error": default_error,
                "generated_at": fetched_at,
            },
        }

    def _default_payload(self) -> tuple[str | None, str, str | None]:
        """Return ``(model, source, error)`` for OpenCode's default model."""
        with self._lock:
            now = self.clock()
            if self._default_mono is not None and (now - self._default_mono) < self.default_ttl:
                return self._default_model, "cache", self._default_error
            if self._default_failed_mono is not None and (now - self._default_failed_mono) < self.error_ttl:
                return None, "unavailable", self._default_error
        result = self.services.bridge.api("GET", "/api/model/default", timeout=8.0)
        model = default_model_from_api(result.data) if getattr(result, "ok", False) else None
        with self._lock:
            self._default_at = _utc_now()
            self._default_mono = self.clock()
            if model:
                self._default_model = model
                self._default_error = None
                self._default_failed_mono = None
                return model, "live", None
            self._default_model = None
            self._default_error = self.services.redact(str(getattr(result, "error", None) or "default model unavailable"))[:240]
            self._default_failed_mono = self._default_mono
            return None, "unavailable", self._default_error

    def default_model(self, *, refresh: bool = False) -> str | None:
        """OpenCode's default ``provider/model`` (None when it cannot be resolved)."""
        if refresh:
            with self._lock:
                self._default_mono = None
                self._default_failed_mono = None
        model, _source, _error = self._default_payload()
        return model
