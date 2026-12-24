"""Usage & Optimizations collector (read-only OpenCode API + local optimizations ledger).

Two read-only data sources feed the ``usage`` plugin:

* ``GET /api/experimental/session/stats`` — authoritative platform totals (tokens,
  cost, sessions, subagents, prompts, steps, tool calls, active days, streak,
  activity series, range). Optional ``from`` bounds the stats to a window.
* ``GET /api/session`` (paged: ``limit=500&order=desc`` + ``cursor.next``, bounded)
  — per-session ``tokens``/``cost``/``agent``/``title``/``location``/``time`` for
  by-agent / by-project / by-task rollups and top sessions. Project, task and
  identity derivation reuse The Floor's helpers (same rules, honest ``null`` when
  unknown).

A third, local source is the Studio optimizations ledger
(``$STUDIO_DIR/work/metrics/optimizations.json``) — measured before/after entries,
never invented. Missing file is an honest empty state; malformed JSON degrades.

Honesty rules: cost comes from OpenCode's ``cost`` field (never invented prices);
tokens saved by cache are estimated 1:1 from cache-read tokens (no price table);
no prompt/transcript text is stored or returned; totals come from the stats
endpoint when available, otherwise they are computed from sessions and marked
``degraded`` with ``totals.basis == "sessions"`` (prompts/steps/tool calls/streak
are not derivable from sessions and stay ``0``).
"""

from __future__ import annotations

import copy
import json
import math
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping

from .core import PluginError, read_json, utc_now, write_json_atomic
from .floor import (
    MAX_SESSION_PAGES,
    MAX_TITLE_CHARS,
    SESSION_PAGE_LIMIT,
    SESSION_TIMEOUT,
    _TaskResolver,
    _compact,
    _iso_ms,
    _load_registry,
    _resolve_node_project,
    _resolve_node_task,
    _updated_ms,
)
from .identity import resolve_identity

USAGE_CACHE_TTL = 60.0  # seconds; successful payloads
UNAVAILABLE_CACHE_TTL = 10.0  # seconds; failed collections retry sooner
STATS_TIMEOUT = 8.0
USAGE_LAST_SCHEMA = 1
USAGE_LAST_MAX_BYTES = 512 * 1024  # bounded last-known snapshot file
TOP_SESSIONS_LIMIT = 15
MAX_TASK_ROLLUPS = 50
MAX_OPTIMIZATION_ENTRIES = 200
OPTIMIZATIONS_READ_BYTES = 256 * 1024
MAX_TEXT_CHARS = 200

WINDOW_IDS = ("all", "today", "7d", "30d")
WINDOW_LABELS = {
    "all": "All time",
    "today": "Today (UTC)",
    "7d": "Last 7 days",
    "30d": "Last 30 days",
}
WINDOW_DAYS = {"7d": 7, "30d": 30}
DAY_MS = 24 * 60 * 60 * 1000

EMPTY_OPTIMIZATIONS_NOTE = "no measured optimizations recorded yet"

TOKEN_KEYS = (
    "input",
    "output",
    "reasoning",
    "cache_read",
    "cache_write",
    "total_input",
    "total",
)


# --- small numeric helpers --------------------------------------------------


def _as_int(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    if isinstance(value, (int, float)) and math.isfinite(value):
        return max(0, int(value))
    return 0


def _as_cost(value: Any) -> float:
    if isinstance(value, bool):
        return 0.0
    if isinstance(value, (int, float)) and math.isfinite(value):
        return max(0.0, float(value))
    return 0.0


def round_cost(value: Any) -> float:
    return round(_as_cost(value), 4)


def zero_tokens() -> dict[str, int]:
    return {key: 0 for key in TOKEN_KEYS}


def normalize_tokens(raw: Any) -> dict[str, int]:
    """Normalise OpenCode ``tokens`` (nested ``cache``) or an already-normalised dict."""
    data = raw if isinstance(raw, dict) else {}
    cache = data.get("cache") if isinstance(data.get("cache"), dict) else {}
    cache_read = cache.get("read") if cache else data.get("cache_read")
    cache_write = cache.get("write") if cache else data.get("cache_write")
    tokens = {
        "input": _as_int(data.get("input")),
        "output": _as_int(data.get("output")),
        "reasoning": _as_int(data.get("reasoning")),
        "cache_read": _as_int(cache_read),
        "cache_write": _as_int(cache_write),
    }
    tokens["total_input"] = tokens["input"] + tokens["cache_read"] + tokens["cache_write"]
    tokens["total"] = tokens["total_input"] + tokens["output"] + tokens["reasoning"]
    return tokens


def add_tokens(target: dict[str, int], tokens: Mapping[str, int]) -> dict[str, int]:
    for key in TOKEN_KEYS:
        target[key] = int(target.get(key, 0)) + int(tokens.get(key, 0))
    return target


def cache_metrics(tokens: Mapping[str, int]) -> dict[str, Any]:
    """Cache efficiency ratios (ratios rounded to 4 decimals; never raises)."""
    cache_read = int(tokens.get("cache_read", 0))
    cache_write = int(tokens.get("cache_write", 0))
    input_uncached = int(tokens.get("input", 0))
    total = int(tokens.get("total", 0))
    denom = input_uncached + cache_read
    return {
        "hit_ratio": round(cache_read / denom, 4) if denom > 0 else 0.0,
        "cache_read_share": round(cache_read / total, 4) if total > 0 else 0.0,
        "cache_read": cache_read,
        "cache_write": cache_write,
        "input_uncached": input_uncached,
        # 1:1 estimate only: each cache-read token is counted as one input token
        # that did not have to be re-sent uncached. No provider price table is
        # invented, so this is tokens — not currency.
        "estimated_input_saved_tokens": cache_read,
    }


# --- window helpers ---------------------------------------------------------


def parse_window(raw: Any) -> str:
    """Validate the ``window`` query parameter (``all`` default)."""
    value = (raw if isinstance(raw, str) else "").strip().lower() or "all"
    if value in WINDOW_IDS:
        return value
    raise PluginError(
        400,
        "invalid_window",
        message="window must be one of: all, today, 7d, 30d",
    )


def window_from_ms(window_id: str, now_ms: int) -> int | None:
    """Start of *window_id* in epoch ms (``None`` for ``all``)."""
    if window_id == "all":
        return None
    if window_id == "today":
        day = datetime.fromtimestamp(now_ms / 1000.0, tz=timezone.utc).replace(
            hour=0, minute=0, second=0, microsecond=0
        )
        return int(day.timestamp() * 1000)
    days = WINDOW_DAYS.get(window_id)
    if days is None:
        return None
    return int(now_ms) - days * DAY_MS


def _ms_to_date(ms: Any) -> str | None:
    try:
        value = int(ms)
    except (TypeError, ValueError):
        return None
    if value <= 0:
        return None
    try:
        return datetime.fromtimestamp(value / 1000.0, tz=timezone.utc).strftime("%Y-%m-%d")
    except (OverflowError, OSError, ValueError):
        return None


# --- optimizations ledger ---------------------------------------------------


def _text_field(raw: Any, *, redact: Callable[[str], str], limit: int = MAX_TEXT_CHARS) -> str | None:
    if not isinstance(raw, str):
        return None
    compact = _compact(raw)
    if not compact:
        return None
    return redact(compact)[:limit]


def _value_field(raw: Any, *, redact: Callable[[str], str]) -> Any:
    """A before/after/delta value: finite number, or short redacted string."""
    if isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)) and math.isfinite(raw):
        return raw
    text = _text_field(raw, redact=redact, limit=80)
    return text


def _receipt_field(raw: Any, *, redact: Callable[[str], str]) -> str | None:
    if isinstance(raw, str):
        return _text_field(raw, redact=redact, limit=200)
    if isinstance(raw, list):
        parts = [
            _text_field(item, redact=redact, limit=80)
            for item in raw[:6]
        ]
        joined = ", ".join(part for part in parts if part)
        return joined[:200] or None
    return None


def sanitize_optimization_entry(raw: Any, *, redact: Callable[[str], str] | None = None) -> dict[str, Any] | None:
    """Normalise one ledger entry; non-dict or empty junk entries return ``None``."""
    if not isinstance(raw, dict):
        return None
    redact = redact or (lambda text: text)
    entry = {
        "id": _text_field(raw.get("id"), redact=redact, limit=64),
        "title": _text_field(raw.get("title"), redact=redact, limit=140),
        "changed": _text_field(raw.get("changed"), redact=redact, limit=200),
        "metric": _text_field(raw.get("metric"), redact=redact, limit=80),
        "before": _value_field(raw.get("before"), redact=redact),
        "after": _value_field(raw.get("after"), redact=redact),
        "delta": _value_field(raw.get("delta"), redact=redact),
        "unit": _text_field(raw.get("unit"), redact=redact, limit=40),
        "date": _text_field(raw.get("date"), redact=redact, limit=40),
        "receipt": _receipt_field(raw.get("receipt"), redact=redact),
    }
    if not any(entry[key] is not None for key in ("title", "changed", "metric")):
        return None
    return entry


def load_optimizations(
    path: Path,
    *,
    redact: Callable[[str], str] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Read the local optimizations ledger. Returns ``(payload, source)``.

    * missing file -> ``entries: []`` + honest note, source ok, ``present: False``
    * malformed JSON / wrong shape / too large -> ``entries: []`` + note, source
      ``ok: False`` with the error (caller marks the panel degraded)
    """
    redact = redact or (lambda text: text)
    source: dict[str, Any] = {"ok": True, "present": False, "error": None}
    payload: dict[str, Any] = {
        "updated_at": None,
        "entries": [],
        "note": EMPTY_OPTIMIZATIONS_NOTE,
    }
    try:
        exists = path.is_file()
    except OSError:
        exists = False
    if not exists:
        return payload, source
    source["present"] = True
    try:
        size = path.stat().st_size
    except OSError:
        size = 0
    if size > OPTIMIZATIONS_READ_BYTES:
        source["ok"] = False
        source["error"] = "optimizations ledger too large"
        payload["note"] = source["error"]
        return payload, source
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError):
        source["ok"] = False
        source["error"] = "cannot read optimizations ledger"
        payload["note"] = source["error"]
        return payload, source
    except json.JSONDecodeError:
        source["ok"] = False
        source["error"] = "optimizations ledger is not valid JSON"
        payload["note"] = source["error"]
        return payload, source
    if not isinstance(raw, dict):
        source["ok"] = False
        source["error"] = "optimizations ledger must be a JSON object"
        payload["note"] = source["error"]
        return payload, source
    updated_at = _text_field(raw.get("updated_at"), redact=redact, limit=40)
    entries: list[dict[str, Any]] = []
    raw_entries = raw.get("entries")
    if raw_entries is not None and not isinstance(raw_entries, list):
        source["ok"] = False
        source["error"] = "optimizations ledger entries must be a list"
        payload["note"] = source["error"]
        return payload, source
    for item in raw_entries or []:
        entry = sanitize_optimization_entry(item, redact=redact)
        if entry is not None:
            entries.append(entry)
        if len(entries) >= MAX_OPTIMIZATION_ENTRIES:
            break
    payload["updated_at"] = updated_at
    payload["entries"] = entries
    payload["note"] = None if entries else EMPTY_OPTIMIZATIONS_NOTE
    return payload, source


# --- session rollups --------------------------------------------------------


def _empty_rollups() -> dict[str, Any]:
    return {
        "by_agent": [],
        "by_project": [],
        "by_task": [],
        "top_sessions": [],
        "tokens": zero_tokens(),
        "cost": 0.0,
        "sessions": 0,
        "sessions_top_level": 0,
        "subagents": 0,
        "active_days": 0,
    }


def aggregate_sessions(
    sessions: list[dict[str, Any]],
    task_memo: Mapping[str, dict[str, Any] | None],
    project_memo: Mapping[str, dict[str, Any] | None],
    *,
    from_ms: int | None = None,
    redact: Callable[[str], str] | None = None,
    top_limit: int = TOP_SESSIONS_LIMIT,
    max_tasks: int = MAX_TASK_ROLLUPS,
) -> dict[str, Any]:
    """Aggregate per-session usage into by-agent/by-project/by-task rollups + top sessions.

    Sessions are included whole when their updated (or created) time falls inside
    the window (``from_ms``) — usage is recorded per session, not per turn here.
    """
    redact = redact or (lambda text: text)
    agents: dict[str, dict[str, Any]] = {}
    projects: dict[str, dict[str, Any]] = {}
    tasks: dict[str, dict[str, Any]] = {}
    tops: list[dict[str, Any]] = []
    sum_tokens = zero_tokens()
    sum_cost = 0.0
    counted = 0
    top_level = 0
    subagents = 0
    dates: set[str] = set()

    for session in sessions:
        if not isinstance(session, dict):
            continue
        sid = session.get("id")
        if not isinstance(sid, str) or not sid:
            continue
        updated_ms = _updated_ms(session)
        if from_ms is not None and (updated_ms is None or updated_ms < from_ms):
            continue
        counted += 1
        tokens = normalize_tokens(session.get("tokens"))
        cost_raw = _as_cost(session.get("cost"))
        add_tokens(sum_tokens, tokens)
        sum_cost += cost_raw
        parent_id = session.get("parentID")
        if isinstance(parent_id, str) and parent_id.strip():
            subagents += 1
        else:
            top_level += 1
        date = _ms_to_date(updated_ms)
        if date:
            dates.add(date)

        raw_agent = session.get("agent")
        agent_id = raw_agent.strip() if isinstance(raw_agent, str) and raw_agent.strip() else None
        av = agents.setdefault(
            agent_id or "",
            {"agent": agent_id, "sessions": 0, "cost": 0.0, "tokens": zero_tokens()},
        )
        av["sessions"] += 1
        av["cost"] += cost_raw
        add_tokens(av["tokens"], tokens)

        project_ref = project_memo.get(sid)
        if not isinstance(project_ref, dict):
            project_ref = None
        project_id = project_ref.get("id") if project_ref else None
        project_label = (project_ref.get("label") if project_ref else None) or "Unassigned"
        pv = projects.setdefault(
            project_id or "",
            {
                "project": project_id,
                "label": project_label,
                "matched": bool(project_ref.get("matched")) if project_ref else False,
                "sessions": 0,
                "cost": 0.0,
                "tokens": zero_tokens(),
            },
        )
        pv["sessions"] += 1
        pv["cost"] += cost_raw
        add_tokens(pv["tokens"], tokens)

        task_ref = task_memo.get(sid)
        if not isinstance(task_ref, dict) or not task_ref.get("id"):
            task_ref = None
        if task_ref is not None:
            task_id = str(task_ref["id"])
            tv = tasks.setdefault(
                task_id,
                {
                    "task_id": task_id,
                    "title": task_ref.get("title"),
                    "sessions": 0,
                    "cost": 0.0,
                    "tokens": zero_tokens(),
                    "projects": {},
                },
            )
            if tv["title"] is None and task_ref.get("title"):
                tv["title"] = task_ref.get("title")
            tv["sessions"] += 1
            tv["cost"] += cost_raw
            add_tokens(tv["tokens"], tokens)
            pk = project_id or ""
            tproj = tv["projects"].setdefault(
                pk, {"sessions": 0, "cost": 0.0, "label": project_label, "matched": bool(project_ref)}
            )
            tproj["sessions"] += 1
            tproj["cost"] += cost_raw

        raw_title = session.get("title") if isinstance(session.get("title"), str) else None
        identity = resolve_identity(agent_id, title=raw_title)
        title = redact(_compact(raw_title))[:MAX_TITLE_CHARS] if raw_title else None
        times = session.get("time") if isinstance(session.get("time"), dict) else {}
        tops.append(
            {
                "id": sid,
                "title": title or None,
                "agent": agent_id,
                "name": identity["name"],
                "role": identity["role"],
                "icon": identity["icon"],
                "colour": identity["colour"],
                "project": project_id,
                "project_label": project_label,
                "task_id": task_ref["id"] if task_ref else None,
                "cost": round_cost(cost_raw),
                "tokens": tokens,
                "created_at": _iso_ms(times.get("created")),
                "updated_at": _iso_ms(updated_ms),
            }
        )

    by_agent: list[dict[str, Any]] = []
    for av in agents.values():
        identity = resolve_identity(av["agent"])
        by_agent.append(
            {
                "agent": av["agent"],
                "name": identity["name"],
                "role": identity["role"],
                "icon": identity["icon"],
                "colour": identity["colour"],
                "sessions": av["sessions"],
                "cost": round_cost(av["cost"]),
                "tokens": av["tokens"],
            }
        )
    by_agent.sort(key=lambda item: (-item["cost"], -item["tokens"]["total"], item["agent"] or ""))

    by_project: list[dict[str, Any]] = []
    for pv in projects.values():
        by_project.append(
            {
                "project": pv["project"],
                "label": pv["label"],
                "matched": pv["matched"],
                "sessions": pv["sessions"],
                "cost": round_cost(pv["cost"]),
                "tokens": pv["tokens"],
            }
        )
    by_project.sort(
        key=lambda item: (
            item["project"] is None,
            -item["cost"],
            -item["tokens"]["total"],
            item["project"] or "",
        )
    )

    by_task: list[dict[str, Any]] = []
    for tv in tasks.values():
        proj_choices = tv["projects"]
        if proj_choices:
            best_key = min(
                proj_choices,
                key=lambda key: (
                    -proj_choices[key]["sessions"],
                    -proj_choices[key]["cost"],
                    key,
                ),
            )
            best = proj_choices[best_key]
            task_project = best_key or None
            task_project_label = best["label"]
        else:
            task_project = None
            task_project_label = "Unassigned"
        by_task.append(
            {
                "task_id": tv["task_id"],
                "title": tv["title"],
                "project": task_project,
                "project_label": task_project_label,
                "sessions": tv["sessions"],
                "cost": round_cost(tv["cost"]),
                "tokens": tv["tokens"],
            }
        )
    by_task.sort(key=lambda item: (-item["cost"], -item["tokens"]["total"], item["task_id"]))
    if max_tasks > 0:
        by_task = by_task[:max_tasks]

    tops.sort(key=lambda item: (-item["cost"], -item["tokens"]["total"], item["id"]))
    if top_limit > 0:
        tops = tops[:top_limit]

    return {
        "by_agent": by_agent,
        "by_project": by_project,
        "by_task": by_task,
        "top_sessions": tops,
        "tokens": sum_tokens,
        "cost": round_cost(sum_cost),
        "sessions": counted,
        "sessions_top_level": top_level,
        "subagents": subagents,
        "active_days": len(dates),
    }


# --- totals -----------------------------------------------------------------


def zero_totals() -> dict[str, Any]:
    return {
        "tokens": zero_tokens(),
        "cost": 0.0,
        "sessions": 0,
        "subagents": 0,
        "prompts": 0,
        "steps": 0,
        "tool_calls": {"total": 0, "succeeded": 0, "failed": 0, "unfinished": 0},
        "active_days": 0,
        "streak": 0,
        "basis": "none",
    }


def totals_from_stats(stats: Mapping[str, Any]) -> dict[str, Any]:
    tools = stats.get("tools") if isinstance(stats.get("tools"), dict) else {}
    tool_totals = tools.get("totals") if isinstance(tools.get("totals"), dict) else {}
    return {
        "tokens": normalize_tokens(stats.get("tokens")),
        "cost": round_cost(stats.get("cost")),
        "sessions": _as_int(stats.get("sessions")),
        "subagents": _as_int(stats.get("subagents")),
        "prompts": _as_int(stats.get("prompts")),
        "steps": _as_int(stats.get("steps")),
        "tool_calls": {
            "total": _as_int(tool_totals.get("calls")),
            "succeeded": _as_int(tool_totals.get("succeeded")),
            "failed": _as_int(tool_totals.get("failed")),
            "unfinished": _as_int(tool_totals.get("unfinished")),
        },
        "active_days": _as_int(stats.get("activeDays", stats.get("active_days"))),
        "streak": _as_int(stats.get("streak")),
        "basis": "stats",
    }


def totals_from_rollups(rollups: Mapping[str, Any]) -> dict[str, Any]:
    """Totals derived from per-session records (degraded: stats endpoint unavailable)."""
    totals = zero_totals()
    totals["tokens"] = copy.deepcopy(rollups["tokens"])
    totals["cost"] = round_cost(rollups["cost"])
    totals["sessions"] = int(rollups.get("sessions_top_level", 0))
    totals["subagents"] = int(rollups.get("subagents", 0))
    totals["active_days"] = int(rollups.get("active_days", 0))
    totals["basis"] = "sessions"
    return totals


def _series_from_stats(stats: Mapping[str, Any]) -> list[dict[str, Any]]:
    raw = stats.get("activity")
    if not isinstance(raw, list):
        return []
    series: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        date = item.get("date")
        if not isinstance(date, str) or not date.strip():
            continue
        series.append({"date": date.strip()[:20], "steps": _as_int(item.get("steps"))})
    series.sort(key=lambda item: item["date"])
    return series


def _stats_range_ms(stats: Mapping[str, Any]) -> tuple[int | None, int | None]:
    raw = stats.get("range")
    if not isinstance(raw, dict):
        return None, None
    from_ms = raw.get("from")
    to_ms = raw.get("to")
    from_ms = int(from_ms) if isinstance(from_ms, (int, float)) and not isinstance(from_ms, bool) and from_ms > 0 else None
    to_ms = int(to_ms) if isinstance(to_ms, (int, float)) and not isinstance(to_ms, bool) and to_ms > 0 else None
    return from_ms, to_ms


# --- service ----------------------------------------------------------------


class UsageService:
    """Cached collector for the Usage & Optimizations panel (read-only)."""

    def __init__(self, services: Any, *, clock: Callable[[], float] = time.monotonic) -> None:
        self.services = services
        self._clock = clock
        self._lock = threading.Lock()
        self._collect_lock = threading.Lock()
        self._cache: dict[str, dict[str, Any]] = {}
        self._last_ok: dict[str, Any] | None = None

    # --- settings / paths ---------------------------------------------------

    @property
    def _settings(self) -> Any:
        return getattr(self.services, "settings", None)

    @property
    def _redact(self) -> Callable[[str], str]:
        redact = getattr(self.services, "redact", None)
        return redact if callable(redact) else (lambda text: text)

    @property
    def _studio_dir(self) -> Path:
        studio_dir = getattr(self._settings, "studio_dir", None)
        return Path(studio_dir) if studio_dir else Path("/nonexistent")

    def _last_ok_path(self) -> Path | None:
        settings = self._settings
        if settings is None:
            return None
        path = getattr(settings, "usage_last_path", None)
        if isinstance(path, (str, Path)) and str(path):
            return Path(path)
        data_dir = getattr(settings, "data_dir", None)
        if isinstance(data_dir, (str, Path)) and str(data_dir):
            return Path(data_dir) / "usage-last.json"
        return None

    def _optimizations_path(self) -> Path:
        settings = self._settings
        path = getattr(settings, "optimizations_path", None) if settings is not None else None
        if isinstance(path, (str, Path)) and str(path):
            return Path(path)
        return self._studio_dir / "work" / "metrics" / "optimizations.json"

    # --- persisted last-known snapshot --------------------------------------

    def _record_fields(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        return {
            "window": copy.deepcopy(payload.get("window")),
            "totals": copy.deepcopy(payload.get("totals")),
            "cache": copy.deepcopy(payload.get("cache")),
            "by_agent": copy.deepcopy(payload.get("by_agent")),
            "by_project": copy.deepcopy(payload.get("by_project")),
            "by_task": copy.deepcopy(payload.get("by_task")),
            "top_sessions": copy.deepcopy(payload.get("top_sessions")),
            "series": copy.deepcopy(payload.get("series")),
        }

    def _write_last_ok(self, window_id: str, payload: Mapping[str, Any]) -> None:
        path = self._last_ok_path()
        if path is None:
            return
        existing = self._read_last_ok() or {}
        windows = existing.get("windows") if isinstance(existing.get("windows"), dict) else {}
        windows = dict(windows)
        windows[window_id] = self._record_fields(payload)
        record = {
            "schema": USAGE_LAST_SCHEMA,
            "generated_at": payload.get("generated_at") or utc_now(),
            "windows": windows,
        }
        with self._lock:
            self._last_ok = copy.deepcopy(record)
        try:
            encoded = json.dumps(record, indent=2, ensure_ascii=False) + "\n"
            if len(encoded.encode("utf-8")) > USAGE_LAST_MAX_BYTES:
                return  # bounded: skip the write rather than grow the cache unboundedly
            write_json_atomic(path, record)
        except (OSError, TypeError, ValueError):
            return

    def _read_last_ok(self) -> dict[str, Any] | None:
        with self._lock:
            if isinstance(self._last_ok, dict):
                return copy.deepcopy(self._last_ok)
        path = self._last_ok_path()
        if path is None:
            return None
        try:
            if not path.is_file() or path.stat().st_size > USAGE_LAST_MAX_BYTES:
                return None
        except OSError:
            return None
        data = read_json(path, None)
        if not isinstance(data, dict) or data.get("schema") != USAGE_LAST_SCHEMA:
            return None
        if not isinstance(data.get("generated_at"), str) or not data.get("generated_at"):
            return None
        if not isinstance(data.get("windows"), dict):
            return None
        with self._lock:
            if self._last_ok is None:
                self._last_ok = copy.deepcopy(data)
        return copy.deepcopy(data)

    # --- public API ---------------------------------------------------------

    def snapshot(self, *, window: str = "all", refresh: bool = False) -> dict[str, Any]:
        window_id = parse_window(window)
        with self._lock:
            cached = self._cache.get(window_id)
            if cached is not None and not refresh:
                payload = cached["payload"]
                ttl = USAGE_CACHE_TTL if payload.get("available") else UNAVAILABLE_CACHE_TTL
                if (self._clock() - cached["at"]) < ttl:
                    return copy.deepcopy(payload)
        with self._collect_lock:
            with self._lock:
                cached = self._cache.get(window_id)
                if cached is not None and not refresh:
                    payload = cached["payload"]
                    ttl = USAGE_CACHE_TTL if payload.get("available") else UNAVAILABLE_CACHE_TTL
                    if (self._clock() - cached["at"]) < ttl:
                        return copy.deepcopy(payload)
            payload = self._collect(window_id)
            with self._lock:
                self._cache[window_id] = {"payload": payload, "at": self._clock()}
            return copy.deepcopy(payload)

    # --- collection ---------------------------------------------------------

    def _fetch_stats(
        self, bridge: Any, *, from_ms: int | None
    ) -> tuple[bool, dict[str, Any] | None, str | None]:
        params: dict[str, Any] | None = {"from": int(from_ms)} if from_ms is not None else None
        result = bridge.api(
            "GET",
            "/api/experimental/session/stats",
            params=params,
            timeout=STATS_TIMEOUT,
        )
        if not result.ok:
            return False, None, self._redact(result.error or "session stats unavailable")[:300]
        data = result.data
        if isinstance(data, dict) and isinstance(data.get("data"), dict):
            data = data["data"]
        if not isinstance(data, dict):
            return False, None, "unexpected session stats response from OpenCode"
        return True, data, None

    def _fetch_sessions(self, bridge: Any) -> tuple[bool, list[dict[str, Any]], dict[str, Any]]:
        sessions: list[dict[str, Any]] = []
        seen: set[str] = set()
        cursor: str | None = None
        pages = 0
        partial_error: str | None = None
        error: str | None = None
        while pages < MAX_SESSION_PAGES:
            params: dict[str, Any] = {"limit": SESSION_PAGE_LIMIT, "order": "desc"}
            if cursor:
                params["cursor"] = cursor
            result = bridge.api("GET", "/api/session", params=params, timeout=SESSION_TIMEOUT)
            if not result.ok:
                if pages == 0:
                    error = self._redact(result.error or "session list unavailable")[:300]
                    return False, [], {
                        "ok": False,
                        "error": error,
                        "pages": 0,
                        "returned": 0,
                        "partial": False,
                    }
                partial_error = self._redact(result.error or "session list page unavailable")[:300]
                break
            payload = result.data if isinstance(result.data, dict) else None
            data = payload.get("data") if isinstance(payload, dict) else None
            if not isinstance(data, list):
                if pages == 0:
                    error = "unexpected session list response from OpenCode"
                    return False, [], {
                        "ok": False,
                        "error": error,
                        "pages": 0,
                        "returned": 0,
                        "partial": False,
                    }
                partial_error = "unexpected session list page from OpenCode"
                break
            pages += 1
            added = 0
            for session in data:
                if not isinstance(session, dict):
                    continue
                sid = session.get("id")
                if not isinstance(sid, str) or not sid or sid in seen:
                    continue
                seen.add(sid)
                sessions.append(session)
                added += 1
            cursor_obj = payload.get("cursor") if isinstance(payload, dict) else None
            next_cursor = cursor_obj.get("next") if isinstance(cursor_obj, dict) else None
            if not isinstance(next_cursor, str) or not next_cursor or added == 0:
                break
            cursor = next_cursor
        source = {
            "ok": pages > 0 and not partial_error,
            "error": partial_error,
            "pages": pages,
            "returned": len(sessions),
            "partial": bool(partial_error),
        }
        return True, sessions, source

    def _derive(
        self, sessions: list[dict[str, Any]]
    ) -> tuple[dict[str, dict[str, Any] | None], dict[str, dict[str, Any] | None]]:
        studio_dir = self._studio_dir
        registry = _load_registry(studio_dir)
        resolver = _TaskResolver(studio_dir)
        redact = self._redact
        meta: dict[str, dict[str, Any]] = {}
        for session in sessions:
            sid = session.get("id")
            if not isinstance(sid, str) or not sid:
                continue
            raw_title = session.get("title")
            parent_id = session.get("parentID")
            location = session.get("location")
            raw_dir = location.get("directory") if isinstance(location, dict) else None
            meta[sid] = {
                "title": raw_title if isinstance(raw_title, str) else None,
                "parent_id": parent_id if isinstance(parent_id, str) and parent_id else None,
                "directory": raw_dir if isinstance(raw_dir, str) and raw_dir else None,
                "activity_text": "",
                "entry": None,
            }
        task_memo: dict[str, dict[str, Any] | None] = {}
        task_projects_memo: dict[str, list[dict[str, Any]]] = {}
        for sid in meta:
            _resolve_node_task(
                sid,
                meta,
                resolver,
                registry,
                redact,
                task_memo,
                task_projects_memo,
                set(),
            )
        project_memo: dict[str, dict[str, Any] | None] = {}
        for sid in meta:
            _resolve_node_project(
                sid,
                meta,
                task_projects_memo,
                registry,
                project_memo,
                set(),
            )
        return task_memo, project_memo

    def _window_payload(
        self,
        window_id: str,
        *,
        stats_ok: bool,
        stats: Mapping[str, Any] | None,
        from_ms: int | None,
        now_ms: int,
        sessions: list[dict[str, Any]],
    ) -> dict[str, Any]:
        eff_from: int | None = from_ms
        eff_to: int | None = now_ms
        if stats_ok and isinstance(stats, dict):
            s_from, s_to = _stats_range_ms(stats)
            if window_id == "all" and s_from is not None:
                eff_from = s_from
            if s_to is not None:
                eff_to = s_to
        elif window_id == "all" and sessions:
            stamps = [stamp for stamp in (_updated_ms(s) for s in sessions) if isinstance(stamp, int) and stamp > 0]
            if stamps:
                eff_from = min(stamps)
                eff_to = max(stamps)
        if window_id == "all" and eff_to is None:
            eff_to = now_ms
        return {
            "id": window_id,
            "label": WINDOW_LABELS[window_id],
            "is_all": window_id == "all",
            "from": _iso_ms(eff_from),
            "to": _iso_ms(eff_to),
            "from_ms": eff_from,
            "to_ms": eff_to,
        }

    def _unavailable_payload(
        self,
        window_id: str,
        *,
        from_ms: int | None,
        now_ms: int,
        error: str,
        sources: dict[str, Any],
        optimizations: dict[str, Any],
    ) -> dict[str, Any]:
        last_ok = self._read_last_ok()
        saved: dict[str, Any] | None = None
        last_success_at: str | None = None
        if isinstance(last_ok, dict):
            windows = last_ok.get("windows")
            if isinstance(windows, dict) and isinstance(windows.get(window_id), dict):
                saved = windows[window_id]
                last_success_at = last_ok.get("generated_at")
        if saved is not None:
            payload = {
                "ok": True,
                "available": False,
                "status": "unavailable",
                "error": error,
                "generated_at": utc_now(),
                "stale": True,
                "last_success_at": last_success_at,
                "ttl_seconds": USAGE_CACHE_TTL,
                "window": saved.get("window") or self._window_payload(
                    window_id, stats_ok=False, stats=None, from_ms=from_ms, now_ms=now_ms, sessions=[]
                ),
                "sources": sources,
                "totals": saved.get("totals") or zero_totals(),
                "cache": saved.get("cache") or cache_metrics(zero_tokens()),
                "by_agent": saved.get("by_agent") or [],
                "by_project": saved.get("by_project") or [],
                "by_task": saved.get("by_task") or [],
                "top_sessions": saved.get("top_sessions") or [],
                "series": saved.get("series") or [],
                "optimizations": optimizations,
            }
            return payload
        return {
            "ok": True,
            "available": False,
            "status": "unavailable",
            "error": error,
            "generated_at": utc_now(),
            "stale": False,
            "last_success_at": None,
            "ttl_seconds": USAGE_CACHE_TTL,
            "window": self._window_payload(
                window_id, stats_ok=False, stats=None, from_ms=from_ms, now_ms=now_ms, sessions=[]
            ),
            "sources": sources,
            "totals": zero_totals(),
            "cache": cache_metrics(zero_tokens()),
            "by_agent": [],
            "by_project": [],
            "by_task": [],
            "top_sessions": [],
            "series": [],
            "optimizations": optimizations,
        }

    def _collect(self, window_id: str) -> dict[str, Any]:
        bridge = getattr(self.services, "bridge", None)
        now_ms = int(time.time() * 1000)
        from_ms = window_from_ms(window_id, now_ms)
        optimizations, optimizations_source = load_optimizations(
            self._optimizations_path(), redact=self._redact
        )

        stats_ok = False
        stats: dict[str, Any] | None = None
        stats_error: str | None = None
        sessions_fetched = False
        sessions: list[dict[str, Any]] = []
        sessions_source: dict[str, Any] = {
            "ok": False,
            "error": None,
            "pages": 0,
            "returned": 0,
            "partial": False,
        }
        if bridge is not None:
            stats_ok, stats, stats_error = self._fetch_stats(bridge, from_ms=from_ms)
            sessions_fetched, sessions, sessions_source = self._fetch_sessions(bridge)
        else:
            stats_error = "OpenCode bridge unavailable"
            sessions_source["error"] = "OpenCode bridge unavailable"

        sessions_ok = sessions_fetched and int(sessions_source.get("pages", 0)) > 0
        if not stats_ok and not sessions_ok:
            reason = sessions_source.get("error") or stats_error or "OpenCode API unavailable"
            if not str(reason).startswith("OpenCode API unavailable"):
                reason = f"OpenCode API unavailable: {reason}"
            sources = {
                "stats": {"ok": False, "error": stats_error},
                "sessions": sessions_source,
                "optimizations": optimizations_source,
            }
            return self._unavailable_payload(
                window_id,
                from_ms=from_ms,
                now_ms=now_ms,
                error=str(reason)[:300],
                sources=sources,
                optimizations=optimizations,
            )

        task_memo: dict[str, dict[str, Any] | None] = {}
        project_memo: dict[str, dict[str, Any] | None] = {}
        if sessions_ok and sessions:
            task_memo, project_memo = self._derive(sessions)
        rollups = (
            aggregate_sessions(
                sessions,
                task_memo,
                project_memo,
                from_ms=from_ms,
                redact=self._redact,
            )
            if sessions_ok
            else _empty_rollups()
        )

        if stats_ok and stats is not None:
            totals = totals_from_stats(stats)
            series = _series_from_stats(stats)
        else:
            totals = totals_from_rollups(rollups)
            series = []

        if not sessions_ok:
            rollups = _empty_rollups()

        status = "ok"
        error: str | None = None
        if not stats_ok:
            status = "degraded"
            error = stats_error or "session stats unavailable"
        elif not sessions_source.get("ok"):
            status = "degraded"
            error = sessions_source.get("error") or "session list unavailable"
        if not optimizations_source.get("ok"):
            if status == "ok":
                status = "degraded"
            if error is None:
                error = optimizations_source.get("error")
        if isinstance(error, str) and len(error) > 300:
            error = error[:300]

        generated_at = utc_now()
        payload = {
            "ok": True,
            "available": True,
            "status": status,
            "error": error,
            "generated_at": generated_at,
            "stale": False,
            "last_success_at": generated_at,
            "ttl_seconds": USAGE_CACHE_TTL,
            "window": self._window_payload(
                window_id,
                stats_ok=stats_ok,
                stats=stats,
                from_ms=from_ms,
                now_ms=now_ms,
                sessions=sessions if sessions_ok else [],
            ),
            "sources": {
                "stats": {"ok": stats_ok, "error": stats_error},
                "sessions": sessions_source,
                "optimizations": optimizations_source,
            },
            "totals": totals,
            "cache": cache_metrics(totals["tokens"]),
            "by_agent": rollups["by_agent"],
            "by_project": rollups["by_project"],
            "by_task": rollups["by_task"],
            "top_sessions": rollups["top_sessions"],
            "series": series,
            "optimizations": optimizations,
        }
        if payload["available"]:
            self._write_last_ok(window_id, payload)
        return payload
