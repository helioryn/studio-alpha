"""The Floor — live agent/session feed collected from read-only OpenCode API calls.

Everything here is derived from real OpenCode data only:

* ``GET /api/session`` — sessions (id, title, agent, parentID, location, times, outcome)
* ``GET /api/session/active`` — ``{"data": {sessionID: {"type": "running"}}}``
* ``GET /api/session/{id}/message?limit=N&order=desc`` — latest message parts (for activity)

Transport choice: **incremental short-poll**. The dashboard's plugin routes return
JSON dicts from stdlib ``http.server`` handlers (no streaming response hook), so the
feed exposes a revision-based poll endpoint instead of SSE: a snapshot gives
``revision`` + each node's current activity; ``/feed?since=<revision>`` returns only
nodes whose state/activity changed, with the *real* appended text suffix
(``delta.appended``) computed from the newest OpenCode text. Nothing is invented or
replayed: if OpenCode is unavailable the payload says ``available: false`` with a
reason, and never falls back to green/empty.
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping

from .core import PluginError, read_json, write_json_atomic
from .identity import IDENTITY_VERSION, project_label_from_title, resolve_identity
from .ledger import parse_table, section_lines

MAX_ACTIVITY_CHARS = 160
TOOL_LABEL_CHARS = 120
MAX_TITLE_CHARS = 120
MAX_SESSION_CHARS = 72
MAX_PATH_CHARS = 56
MAX_TASK_TITLE_CHARS = 140
MAX_TASK_STATUS_CHARS = 120
MAX_TASK_PROJECTS = 8
MAX_PARENT_DEPTH = 16
TASK_CACHE_TTL = 5.0
TASK_CACHE_MAX = 200
TASK_INDEX_TTL = 10.0
TASK_READ_BYTES = 65536
TASKS_CACHE_TTL = 5.0  # seconds; ledger task list (running/waiting/backlog)
MAX_TASKS_PER_GROUP = 50
MAX_TASK_ID_CHARS = 64
MAX_TASK_OWNER_CHARS = 80
LEDGER_READ_BYTES = 1024 * 1024  # 1 MiB read cap; an oversized ledger degrades honestly

STUDIO_PROJECT_ID = "studio"
STUDIO_PROJECT_LABEL = "Studio"

# Core Studio agents that always keep one representative node on the Floor:
# their latest non-archived session is included even when it is older than the
# requested ``window_hours`` or would be cut by ``limit`` (marked ``roster: true``).
CORE_AGENT_IDS = (
    "studio",
    "chief",
    "engineer",
    "webmaster",
    "uiux",
    "viz",
    "reviewer",
    "radar",
)
CORE_AGENT_ID_SET = frozenset(CORE_AGENT_IDS)

FULL_TASK_ID_RE = re.compile(r"(?<![A-Za-z0-9])T-(\d{8})-(\d{3})(?![A-Za-z0-9])", re.IGNORECASE)
SHORT_TASK_ID_RE = re.compile(r"(?<![A-Za-z0-9])T-(\d{2,4})(?:[A-Za-z])?(?![A-Za-z0-9])", re.IGNORECASE)
TASK_FILE_RE = re.compile(r"^(T-\d{8}-\d{3})(?:-[A-Za-z0-9][A-Za-z0-9_-]*)?\.md$")
TASK_ID_HEADING_RE = re.compile(r"^T-\d{8}-\d{3}\s*[—–:-]?\s*")
_WORKTREE_PATH_RE = re.compile(r"\.worktrees/([A-Za-z0-9][A-Za-z0-9._-]*)", re.IGNORECASE)
_PROJECT_PATH_RE = re.compile(r"(?<![A-Za-z0-9])Projects/([A-Za-z0-9][A-Za-z0-9._-]*)", re.IGNORECASE)
_STUDIO_PSEUDO_ALIASES = ("studio", "ember")
_HINT_WORD_RE = re.compile(r"[A-Za-z][A-Za-z0-9]{2,}")
_HINT_STOPWORDS = frozenset(
    {
        "and", "or", "the", "for", "with", "plus", "later", "read", "only",
        "use", "new", "small", "likely", "context", "from", "into", "not",
    }
)

FLOOR_CACHE_TTL = 1.0  # seconds; live feed freshness (also the suggested poll interval)
SESSION_TIMEOUT = 6.0
ACTIVE_TIMEOUT = 4.0
MESSAGES_TIMEOUT = 3.0
MESSAGES_LIMIT = 3
MAX_ACTIVITY_FETCH = 12
MESSAGE_FETCH_WORKERS = 6
SESSION_PAGE_LIMIT = 500
MAX_SESSION_PAGES = 10
RECENT_ACTIVITY_WINDOW_MS = 15 * 60 * 1000
DEFAULT_WINDOW_HOURS = 24
MAX_WINDOW_HOURS = 720
DEFAULT_LIMIT = 60
MAX_LIMIT = 200
MAX_CHANGE_HISTORY = 500
FLOOR_LAST_SCHEMA = 1
FLOOR_LAST_MAX_BYTES = 2 * 1024 * 1024  # ~2 MB cap for the last-known cache file

ACTIVITY_KINDS = frozenset({"text", "tool", "thinking"})
_TEXT_PART_TYPES = frozenset({"text"})
_THINKING_PART_TYPES = frozenset({"reasoning", "reasoning_text", "thinking"})
_TOOL_PART_TYPES = frozenset({"tool", "tool_use", "tool_call"})

_RunningType = Callable[[str], str]


# --- small text helpers -----------------------------------------------------


def _compact(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return " ".join(value.split())


def _strip_home(text: str) -> str:
    """Replace *this server's* home-directory prefix with ``~`` (other homes untouched)."""
    if not text:
        return text
    try:
        home = str(Path.home()).rstrip("/")
    except (RuntimeError, OSError):
        home = ""
    if not home:
        return text
    # Only shorten paths that actually sit under the server home, not /home/other/...
    return re.sub(re.escape(home) + r"(?=/|$)", "~", text)


def _iso_ms(value: Any) -> str | None:
    try:
        ms = int(value)
    except (TypeError, ValueError):
        return None
    if ms <= 0:
        return None
    try:
        return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, OSError, ValueError):
        return None


def tail_text(text: str, max_chars: int = MAX_ACTIVITY_CHARS) -> tuple[str, bool]:
    """Return the tail of *text* (<= max_chars, word-boundary when easy) + truncated flag."""
    compact = _compact(text)
    if len(compact) <= max_chars:
        return compact, False
    cut = compact[-max_chars:]
    space = cut.find(" ")
    if 0 <= space < max_chars // 4:
        cut = cut[space + 1 :]
    return cut, True


def short_path(value: Any, *, base: Any = None, max_parts: int = 3, max_chars: int = MAX_PATH_CHARS) -> str:
    """Shorten a filesystem path for a readable label (keeps the last few segments)."""
    raw = _compact(value)
    if not raw:
        return ""
    normalised = raw.replace("\\", "/")
    if base:
        base_str = str(base).replace("\\", "/").rstrip("/")
        if base_str and normalised.startswith(base_str + "/"):
            normalised = normalised[len(base_str) + 1 :]
    parts = [part for part in normalised.split("/") if part and part not in {".", ".."}]
    if len(parts) > max_parts:
        parts = parts[-max_parts:]
    result = "/".join(parts)
    if not result:
        result = raw
    if len(result) > max_chars:
        result = result[-max_chars:]
    return result


def _first_value(mapping: Mapping[str, Any], keys: Iterable[str]) -> str:
    for key in keys:
        value = mapping.get(key)
        if isinstance(value, str) and value.strip():
            return value
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return str(value)
    return ""


# --- activity extraction ----------------------------------------------------


def _message_parts(message: Mapping[str, Any]) -> list[dict[str, Any]]:
    for key in ("content", "parts"):
        parts = message.get(key)
        if isinstance(parts, list):
            return [part for part in parts if isinstance(part, dict)]
    return []


def _part_kind(part: Mapping[str, Any]) -> str | None:
    ptype = str(part.get("type") or "").strip().lower()
    if ptype in _TEXT_PART_TYPES:
        return "text"
    if ptype in _THINKING_PART_TYPES:
        return "thinking"
    if ptype in _TOOL_PART_TYPES:
        return "tool"
    return None


def _part_time_ms(part: Mapping[str, Any], message: Mapping[str, Any]) -> Any:
    for container in (part.get("time"), part.get("state", {}).get("time") if isinstance(part.get("state"), dict) else None, message.get("time")):
        if isinstance(container, dict):
            for key in ("completed", "streamed", "updated", "ran", "created"):
                value = container.get(key)
                if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
                    return value
    return None


def tool_label(name: Any, tool_input: Any, *, base: Any = None) -> str:
    """Readable action label for a tool part, e.g. ``read work/ledger.md`` / ``bash: ...``."""
    raw_name = _compact(name) if isinstance(name, str) else ""
    tool = raw_name.lower() or "tool"
    args = tool_input if isinstance(tool_input, dict) else {}

    if tool in {"shell", "bash", "sh", "terminal", "exec", "command"}:
        command = _compact(_first_value(args, ("command", "cmd", "script")))
        if command:
            label = f"{raw_name or 'shell'}: {command}"
        else:
            label = raw_name or "shell"
    elif tool in {"read", "view", "cat", "open"}:
        path = short_path(_first_value(args, ("filePath", "file_path", "path", "file")), base=base)
        label = f"read {path}".strip()
    elif tool in {"write", "create"}:
        path = short_path(_first_value(args, ("filePath", "file_path", "path", "file")), base=base)
        label = f"write {path}".strip()
    elif tool in {"edit", "patch", "apply_patch", "replace", "multiedit"}:
        path = short_path(_first_value(args, ("filePath", "file_path", "path", "file")), base=base)
        label = f"edit {path}".strip()
    elif tool in {"glob", "find"}:
        pattern = short_path(_first_value(args, ("pattern", "glob", "path")), base=base, max_parts=3)
        label = f"find {pattern}".strip()
    elif tool in {"grep", "search"}:
        pattern = _compact(_first_value(args, ("pattern", "query", "regex")))
        label = f"search {pattern[:48]}".strip()
    elif tool in {"list", "ls", "dir"}:
        path = short_path(_first_value(args, ("path", "filePath", "file")) or ".", base=base)
        label = f"list {path}".strip()
    elif tool in {"webfetch", "fetch"}:
        url = _compact(_first_value(args, ("url", "href")))
        url = url.split("://", 1)[-1]
        label = f"fetch {url[:48]}".strip()
    elif tool in {"websearch", "web_search"}:
        query = _compact(_first_value(args, ("query", "q", "search")))
        label = f"web search: {query[:48]}".strip()
    elif tool in {"task", "subagent", "agent"}:
        detail = _compact(_first_value(args, ("description", "agent", "subagent_type", "prompt")))
        label = f"subagent: {detail[:56]}" if detail else "subagent"
    else:
        detail = _compact(_first_value(args, ("description", "path", "filePath", "command", "query", "prompt")))
        label = f"{raw_name or 'tool'}: {detail[:56]}" if detail else (raw_name or "tool")
    label = _strip_home(label)
    if len(label) > TOOL_LABEL_CHARS:
        label = label[: TOOL_LABEL_CHARS - 1] + "…"
    return label


def _activity_from_message(
    message: Mapping[str, Any],
    *,
    active: bool,
    redact: _RunningType,
    base: Any = None,
) -> dict[str, Any] | None:
    parts = _message_parts(message)
    for part in reversed(parts):
        kind = _part_kind(part)
        if kind is None:
            continue
        at = _iso_ms(_part_time_ms(part, message))
        if kind == "tool":
            state = part.get("state") if isinstance(part.get("state"), dict) else {}
            tool_input = state.get("input") if isinstance(state.get("input"), dict) else None
            if tool_input is None:
                tool_input = part.get("input") if isinstance(part.get("input"), dict) else {}
            raw_name = part.get("name") or part.get("tool") or ""
            label = tool_label(raw_name, tool_input, base=base)
            text = redact(label)[:MAX_ACTIVITY_CHARS]
            status = state.get("status") if isinstance(state.get("status"), str) else (
                part.get("status") if isinstance(part.get("status"), str) else None
            )
            return {
                "kind": "tool",
                "text": text,
                "tool": _compact(raw_name) if isinstance(raw_name, str) else None,
                "tool_status": status[:24] if status else None,
                "streaming": False,
                "starting": False,
                "truncated": label.endswith("…"),
                "at": at,
            }
        text_value = _first_value(part, ("text", "content", "thinking"))
        if not text_value:
            continue
        cleaned = redact(text_value)
        tail, truncated = tail_text(cleaned, MAX_ACTIVITY_CHARS)
        return {
            "kind": kind,
            "text": tail,
            "tool": None,
            "tool_status": None,
            "streaming": bool(active and kind in {"text", "thinking"}),
            "starting": False,
            "truncated": truncated,
            "at": at,
        }
    return None


def extract_activity(
    messages: Any,
    *,
    active: bool,
    redact: _RunningType = lambda value: value,
    base: Any = None,
) -> dict[str, Any] | None:
    """Derive the current/last activity from newest-first OpenCode messages.

    Returns ``{"kind": text|tool|thinking, "text": ..., ...}``, or a ``starting…``
    placeholder for an active session with no assistant activity yet, or ``None``
    when the session is idle with no readable activity.
    """
    if not isinstance(messages, list):
        messages = []
    for message in messages:
        if not isinstance(message, dict):
            continue
        if message.get("type") != "assistant":
            continue
        activity = _activity_from_message(message, active=active, redact=redact, base=base)
        if activity is not None:
            return activity
    if active:
        return {
            "kind": "text",
            "text": "starting…",
            "tool": None,
            "tool_status": None,
            "streaming": True,
            "starting": True,
            "truncated": False,
            "at": None,
        }
    return None


# --- revision / delta helpers -----------------------------------------------


def _overlap(previous: str, current: str) -> int:
    """Longest suffix of *previous* that is a prefix of *current*."""
    limit = min(len(previous), len(current))
    for size in range(limit, 0, -1):
        if previous[-size:] == current[:size]:
            return size
    return 0


def activity_delta(prev: dict[str, Any] | None, cur: dict[str, Any] | None) -> dict[str, Any]:
    """Describe how the activity text changed (real appended suffix vs replacement)."""
    cur_text = (cur or {}).get("text") or ""
    if not cur:
        if not prev:
            return {"appended": "", "replaced": True, "reason": "new"}
        return {"appended": "", "replaced": True, "reason": "cleared"}
    if not prev:
        return {"appended": cur_text, "replaced": True, "reason": "new"}
    if prev.get("kind") != cur.get("kind"):
        return {"appended": cur_text, "replaced": True, "reason": "kind_changed"}
    prev_text = prev.get("text") or ""
    if cur_text.startswith(prev_text):
        return {"appended": cur_text[len(prev_text) :], "replaced": False, "reason": "appended"}
    overlap = _overlap(prev_text, cur_text)
    if overlap > 0 and overlap >= min(len(prev_text), 8):
        return {"appended": cur_text[overlap:], "replaced": False, "reason": "appended"}
    return {"appended": cur_text, "replaced": True, "reason": "changed"}


# --- collection -------------------------------------------------------------


def _session_time(session: Mapping[str, Any]) -> dict[str, Any]:
    raw = session.get("time")
    return raw if isinstance(raw, dict) else {}


def _updated_ms(session: Mapping[str, Any]) -> int | None:
    times = _session_time(session)
    for key in ("updated", "created"):
        value = times.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            return int(value)
    return None


def _archived(session: Mapping[str, Any]) -> bool:
    value = _session_time(session).get("archived")
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0


def _display_dir(directory: Any) -> str | None:
    if not isinstance(directory, str) or not directory.strip():
        return None
    text = directory.strip()
    try:
        home = str(Path.home())
    except (RuntimeError, OSError):
        home = ""
    if home and text.startswith(home):
        text = "~" + text[len(home) :]
    return text[:200]


# --- project + task derivation ---------------------------------------------
#
# Every node carries a derived top-level ``project`` and ``task`` (honest: unknown
# stays ``None``). Project derivation order, deterministic:
#   1. ``<Project> — project session`` title -> registry project (source: title-session)
#   2. resolved task's ``Project(s):`` header line (source: task; multi-project
#      tasks are narrowed by title alias / worktree path, then first listed)
#   3. registry id/alias/label in the session title, word-boundary, longest wins
#      (source: title-alias; "Studio"/"Ember" -> studio fallback, matched:false)
#   4. worktree/project path in the activity text, then location directory
#      (source: worktree-path; ``.worktrees/<project>/...`` or ``.../Projects/<name>/...``)
#   5. inherit the parent_id chain's resolved project (source: parent)
#   6. the Studio folder (``~/studio-alpha/studio`` or ``.../Projects/studio``)
#      -> id ``studio``, label "Studio", matched:false (source: path-fallback)
# Unknown stays ``None``; arbitrary directory basenames never become project labels.
#
# Task derivation: ``T-YYYYMMDD-NNN`` (or a unique short ``T-146`` / ``T-157a``) in
# the session title -> ``$STUDIO_DIR/work/tasks/<id>.md`` header (H1 title,
# ``Status:``, ``Project(s):``); otherwise a child inherits the parent's task unless
# its own title names a task id. ``Review PR #N`` is NOT mapped (ambiguous across
# repos); missing/malformed task files degrade to None/partial, never crash.


def _tag(ref: Mapping[str, Any], source: str) -> dict[str, Any]:
    return {
        "id": ref.get("id"),
        "label": str(ref.get("label") or ref.get("id") or "")[:80] or None,
        "matched": bool(ref.get("matched")),
        "source": source,
    }


def _studio_ref() -> dict[str, Any]:
    return {"id": STUDIO_PROJECT_ID, "label": STUDIO_PROJECT_LABEL, "matched": False}


def _word_pattern(phrase: str) -> re.Pattern[str] | None:
    words = [re.escape(word) for word in phrase.split()]
    if not words:
        return None
    return re.compile(
        r"(?<![A-Za-z0-9])" + r"\s+".join(words) + r"(?![A-Za-z0-9])", re.IGNORECASE
    )


def _projects_rel_parts(raw: Any) -> list[str]:
    """Path segments under ``Projects/`` (Mac ``/Users/<u>/Projects`` or Linux ``/home/<u>/Projects``)."""
    text = _compact(raw) if isinstance(raw, str) else ""
    if not text:
        return []
    text = text.replace("\\", "/")
    lower = text.lower()
    marker = "/projects/"
    idx = lower.find(marker)
    if idx >= 0:
        tail = text[idx + len(marker) :]
    elif lower.startswith("projects/"):
        tail = text[len("projects/") :]
    else:
        # Generic layout: <home>/studio-alpha/.worktrees/<project>/... and <home>/studio-alpha/studio
        alpha_marker = "/.worktrees/"
        alpha_idx = lower.find(alpha_marker)
        if alpha_idx >= 0:
            tail = ".worktrees/" + text[alpha_idx + len(alpha_marker) :]
        elif lower.endswith("/studio-alpha/studio") or lower.rstrip("/").endswith("/studio"):
            return ["studio"]
        else:
            return []
    return [part for part in tail.split("/") if part and part not in {".", ".."}]


class _ProjectRegistry:
    """Registry lookup by exact key, alias phrase, slug, or path."""

    def __init__(self, entries: list[dict[str, Any]] | None = None) -> None:
        self.entries = entries or []
        self._keys: dict[str, dict[str, Any]] = {}
        self._patterns: list[tuple[str, dict[str, Any], re.Pattern[str]]] = []
        for entry in self.entries:
            keys = [entry.get("id"), entry.get("label"), *(entry.get("aliases") or [])]
            if entry.get("rel"):
                keys.append(entry["rel"])
            seen_keys: set[str] = set()
            for key in keys:
                if not isinstance(key, str):
                    continue
                phrase = _compact(key)
                if not phrase:
                    continue
                low = phrase.lower()
                if low in seen_keys:
                    continue
                seen_keys.add(low)
                self._keys.setdefault(low, entry)
                pattern = _word_pattern(phrase)
                if pattern is not None:
                    self._patterns.append((phrase, entry, pattern))
        self._pseudo_patterns: list[tuple[str, re.Pattern[str]]] = []
        for phrase in _STUDIO_PSEUDO_ALIASES:
            pattern = _word_pattern(phrase)
            if pattern is not None:
                self._pseudo_patterns.append((phrase, pattern))

    @staticmethod
    def _entry_ref(entry: Mapping[str, Any]) -> dict[str, Any]:
        return {
            "id": entry["id"],
            "label": str(entry.get("label") or entry["id"])[:80],
            "matched": True,
        }

    def exact(self, text: Any) -> dict[str, Any] | None:
        if not isinstance(text, str):
            return None
        key = _compact(text).lower()
        if not key:
            return None
        entry = self._keys.get(key)
        if entry is not None:
            return self._entry_ref(entry)
        if key in _STUDIO_PSEUDO_ALIASES:
            return _studio_ref()
        return None

    def from_slug(self, slug: Any) -> dict[str, Any] | None:
        if not isinstance(slug, str):
            return None
        key = slug.strip().strip("/").lower()
        if not key:
            return None
        entry = self._keys.get(key)
        if entry is not None:
            return self._entry_ref(entry)
        if key in _STUDIO_PSEUDO_ALIASES:
            return _studio_ref()
        return None

    def from_path(self, raw: Any) -> dict[str, Any] | None:
        parts = _projects_rel_parts(raw)
        if not parts:
            return None
        if parts[0].lower() == ".worktrees":
            if len(parts) < 2:
                return None
            return self.from_slug(parts[1])
        return self.from_slug(parts[0])

    def from_activity(self, text: Any) -> dict[str, Any] | None:
        """Registry project (matched only) from worktree/project paths in activity text."""
        if not isinstance(text, str) or not text:
            return None
        normalised = text.replace("\\", "/")
        for pattern in (_WORKTREE_PATH_RE, _PROJECT_PATH_RE):
            for match in pattern.finditer(normalised):
                ref = self.from_slug(match.group(1))
                if ref is not None and ref["matched"]:
                    return ref
        return None

    def from_title_alias(self, title: Any) -> dict[str, Any] | None:
        if not isinstance(title, str) or not title.strip():
            return None
        text = title[:300]
        best: dict[str, Any] | None = None
        best_len = -1
        for phrase, entry, pattern in self._patterns:
            if pattern.search(text):
                size = len(phrase)
                if size > best_len:
                    best = self._entry_ref(entry)
                    best_len = size
        for phrase, pattern in self._pseudo_patterns:
            if pattern.search(text):
                size = len(phrase)
                if size > best_len:  # registry wins ties (evaluated first)
                    best = _studio_ref()
                    best_len = size
        return best

    def from_label(self, label: Any) -> dict[str, Any] | None:
        ref = self.exact(label)
        if ref is not None:
            return ref
        return self.from_title_alias(label)


def _load_registry(studio_dir: Path) -> _ProjectRegistry:
    raw = read_json(studio_dir / "registry" / "projects.json", None)
    entries: list[dict[str, Any]] = []
    if isinstance(raw, dict):
        for item in raw.get("projects") or []:
            if not isinstance(item, dict):
                continue
            pid = item.get("id")
            if not isinstance(pid, str) or not pid.strip():
                continue
            aliases = [alias for alias in (item.get("aliases") or []) if isinstance(alias, str)]
            parts = _projects_rel_parts(item.get("path"))
            entries.append(
                {
                    "id": pid.strip(),
                    "label": str(item.get("name") or pid).strip()[:80],
                    "aliases": aliases,
                    "rel": parts[0] if parts else None,
                }
            )
    return _ProjectRegistry(entries)


def parse_task_text(text: Any) -> dict[str, Any]:
    """Parse the header of a Studio task file (tolerant: missing pieces -> None)."""
    result: dict[str, Any] = {"title": None, "status": None, "projects_raw": None}
    if not isinstance(text, str) or not text.strip():
        return result
    lines = text.lstrip("\ufeff").splitlines()[:80]
    for line in lines:
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("## "):
            break  # header ends at the first section
        if stripped.startswith("#"):
            if result["title"] is None:
                heading = stripped.lstrip("#").strip()
                heading = TASK_ID_HEADING_RE.sub("", heading).strip()
                compact = _compact(heading)
                if compact:
                    result["title"] = compact[:MAX_TASK_TITLE_CHARS]
            continue
        if stripped[0] not in {"-", "*"}:
            continue
        body = stripped[1:].strip()
        body = body.replace("**", "").replace("__", "")
        if ":" not in body:
            continue
        key, value = body.split(":", 1)
        key_norm = _compact(key).lower()
        value_compact = _compact(value)
        if not value_compact:
            continue
        if key_norm == "status" and result["status"] is None:
            result["status"] = value_compact[:MAX_TASK_STATUS_CHARS]
        elif key_norm in {"project(s)", "projects", "project"} and result["projects_raw"] is None:
            result["projects_raw"] = value_compact
    return result


def _split_top_level(text: str) -> list[str]:
    """Split on ``,;&`` outside parentheses/brackets."""
    chunks: list[str] = []
    depth = 0
    current: list[str] = []
    for char in text:
        if char in "([":
            depth += 1
        elif char in ")]":
            depth = max(0, depth - 1)
        if depth == 0 and char in ",;&":
            chunks.append("".join(current))
            current = []
        else:
            current.append(char)
    if current:
        chunks.append("".join(current))
    return chunks


def _hint_words(annotation: str) -> frozenset[str]:
    words = {match.group(0).lower() for match in _HINT_WORD_RE.finditer(annotation)}
    return frozenset(word for word in words if word not in _HINT_STOPWORDS)


def _parse_task_projects(raw: Any, registry: _ProjectRegistry) -> list[dict[str, Any]]:
    """Map a task's ``Project(s):`` header line to registry projects (+ annotation hints)."""
    if not isinstance(raw, str) or not raw.strip():
        return []
    cleaned = _compact(raw).replace("`", " ")
    projects: list[dict[str, Any]] = []
    seen: set[str] = set()
    for chunk in _split_top_level(cleaned):
        annotations = [m.group(1) for m in re.finditer(r"\(([^()]*)\)", chunk)]
        annotations += [m.group(1) for m in re.finditer(r"\[([^\[\]]*)\]", chunk)]
        hints = _hint_words(" ".join(annotations))
        main = re.sub(r"\([^()]*\)", " ", chunk)
        main = re.sub(r"\[[^\[\]]*\]", " ", main)
        for part in re.split(r"/", main):
            part = part.strip(" .:-")
            if not part:
                continue
            ref = registry.exact(part)
            if ref is None:
                ref = registry.from_title_alias(part)
            if ref is None:
                continue
            if ref["id"] in seen:
                for existing in projects:
                    if existing["id"] == ref["id"] and hints:
                        existing["hints"] = existing.get("hints", frozenset()) | hints
                continue
            seen.add(ref["id"])
            projects.append({**ref, "hints": hints})
            if len(projects) >= MAX_TASK_PROJECTS:
                return projects
    return projects


def _narrow_task_project(
    title: Any,
    projects: list[dict[str, Any]],
    registry: _ProjectRegistry,
    info: Mapping[str, Any],
) -> dict[str, Any] | None:
    """Pick one project from a multi-project task line (deterministic, evidence only)."""
    allowed = {item["id"] for item in projects}
    alias_ref = registry.from_title_alias(title)
    if alias_ref is not None and alias_ref["id"] in allowed:
        return alias_ref
    # Annotations in the task's own Project(s) line (e.g. "alpha (app + ...)") can
    # name the area the session title is about ("Phase 2 app security audit").
    if isinstance(title, str) and title.strip():
        text = title[:300]
        best: dict[str, Any] | None = None
        best_score = 0
        tied = False
        for item in projects:
            score = 0
            for word in item.get("hints") or ():
                if re.search(
                    r"(?<![A-Za-z0-9])" + re.escape(word) + r"(?![A-Za-z0-9])",
                    text,
                    re.IGNORECASE,
                ):
                    score += len(word)
            if score > best_score:
                best = item
                best_score = score
                tied = False
            elif score and score == best_score:
                tied = True
        if best is not None and not tied:
            return best
    path_ref = registry.from_activity(info.get("activity_text"))
    if path_ref is not None and path_ref["id"] in allowed:
        return path_ref
    loc_ref = registry.from_path(info.get("directory"))
    if loc_ref is not None and loc_ref["matched"] and loc_ref["id"] in allowed:
        return loc_ref
    return projects[0] if projects else None


class _TaskResolver:
    """Bounded, cached reader for ``$STUDIO_DIR/work/tasks/<id>.md`` headers."""

    def __init__(self, studio_dir: Any, *, clock: Callable[[], float] = time.monotonic) -> None:
        self.tasks_dir = Path(studio_dir) / "work" / "tasks" if studio_dir else Path("/nonexistent")
        self._clock = clock
        self._cache: dict[str, dict[str, Any]] = {}
        self._index: dict[str, list[str]] | None = None
        self._index_at: float = -1e18

    def _list_ids(self, *, force: bool = False) -> dict[str, list[str]]:
        now = self._clock()
        if not force and self._index is not None and (now - self._index_at) < TASK_INDEX_TTL:
            return self._index
        index: dict[str, list[str]] = {}
        try:
            names = sorted(path.name for path in self.tasks_dir.iterdir())
        except OSError:
            names = []
        seen_ids: set[str] = set()
        for name in names:
            match = TASK_FILE_RE.match(name)
            if not match:
                continue
            task_id = match.group(1)
            if task_id in seen_ids:
                continue
            seen_ids.add(task_id)
            suffix = task_id.rsplit("-", 1)[-1]
            index.setdefault(suffix, []).append(task_id)
        for ids in index.values():
            ids.sort()
        self._index = index
        self._index_at = now
        return index

    def resolve_title(self, title: Any) -> tuple[str | None, bool]:
        """Return ``(task_id, title_names_a_task_id)`` for a session title."""
        if not isinstance(title, str) or not title.strip():
            return None, False
        text = title[:300]
        full = FULL_TASK_ID_RE.search(text)
        if full:
            return full.group(0).upper(), True
        short = SHORT_TASK_ID_RE.search(text)
        if not short:
            return None, False
        return self._resolve_short(short.group(1)), True

    def _resolve_short(self, digits: str) -> str | None:
        ids = self._list_ids().get(digits) or []
        if len(ids) == 1:
            return ids[0]
        if not ids:
            ids = self._list_ids(force=True).get(digits) or []
            if len(ids) == 1:
                return ids[0]
        return None  # missing or ambiguous -> null, never guess

    def lookup(self, task_id: Any) -> dict[str, Any] | None:
        if not isinstance(task_id, str) or not re.fullmatch(r"T-\d{8}-\d{3}", task_id):
            return None
        path = self.tasks_dir / f"{task_id}.md"
        try:
            stat = path.stat()
        except OSError:
            self._cache.pop(task_id, None)
            return None
        if not path.is_file():
            return None
        mtime_ns = getattr(stat, "st_mtime_ns", int(stat.st_mtime * 1_000_000_000))
        size = int(stat.st_size)
        now = self._clock()
        cached = self._cache.get(task_id)
        if (
            cached is not None
            and cached["mtime_ns"] == mtime_ns
            and cached["size"] == size
            and (now - cached["at"]) < TASK_CACHE_TTL
        ):
            return dict(cached["data"])
        try:
            with path.open("r", encoding="utf-8", errors="replace") as handle:
                text = handle.read(TASK_READ_BYTES)
        except OSError:
            return None
        parsed = parse_task_text(text)
        parsed["id"] = task_id
        if len(self._cache) >= TASK_CACHE_MAX and task_id not in self._cache:
            oldest = min(self._cache, key=lambda key: self._cache[key]["at"])
            self._cache.pop(oldest, None)
        self._cache[task_id] = {"mtime_ns": mtime_ns, "size": size, "at": now, "data": parsed}
        return dict(parsed)


def _resolve_node_task(
    sid: str,
    meta: Mapping[str, Mapping[str, Any]],
    resolver: _TaskResolver,
    registry: _ProjectRegistry,
    redact: _RunningType,
    memo: dict[str, dict[str, Any] | None],
    projects_memo: dict[str, list[dict[str, Any]]],
    visiting: set[str],
    depth: int = 0,
) -> dict[str, Any] | None:
    if sid in memo:
        return memo[sid]
    info = meta.get(sid)
    if info is None or sid in visiting or depth > MAX_PARENT_DEPTH:
        return None
    visiting.add(sid)
    task_obj: dict[str, Any] | None = None
    task_projects: list[dict[str, Any]] = []
    try:
        task_id, names_task = resolver.resolve_title(info.get("title"))
        if names_task:
            parsed = resolver.lookup(task_id) if task_id else None
            if parsed is not None:
                raw_title = parsed.get("title")
                raw_status = parsed.get("status")
                title_clean = redact(raw_title)[:MAX_TASK_TITLE_CHARS] if isinstance(raw_title, str) and raw_title else None
                status_clean = redact(raw_status)[:MAX_TASK_STATUS_CHARS] if isinstance(raw_status, str) and raw_status else None
                task_obj = {
                    "id": parsed["id"],
                    "title": title_clean or None,
                    "status": status_clean or None,
                    "source": "title",
                }
                task_projects = _parse_task_projects(parsed.get("projects_raw"), registry)
        else:
            parent_id = info.get("parent_id")
            parent_task = (
                _resolve_node_task(
                    parent_id, meta, resolver, registry, redact, memo, projects_memo, visiting, depth + 1
                )
                if isinstance(parent_id, str) and parent_id
                else None
            )
            if parent_task is not None:
                task_obj = {
                    "id": parent_task["id"],
                    "title": parent_task.get("title"),
                    "status": parent_task.get("status"),
                    "source": "parent",
                }
                task_projects = list(projects_memo.get(parent_id) or [])
    finally:
        visiting.discard(sid)
    memo[sid] = task_obj
    projects_memo[sid] = task_projects
    return task_obj


def _derive_project_evidence(
    info: Mapping[str, Any],
    task_projects: list[dict[str, Any]],
    registry: _ProjectRegistry,
) -> dict[str, Any] | None:
    title = info.get("title")
    # 1. Explicit "<Project> — project session" title.
    label = project_label_from_title(title)
    if label:
        ref = registry.from_label(label)
        if ref is not None:
            return _tag(ref, "title-session")
    # 2. Task file Project(s) header (multi-project tasks narrowed by evidence).
    if task_projects:
        if len(task_projects) == 1:
            candidate = task_projects[0]
            # A task whose Project(s) line only says the studio fallback is less
            # specific than a registry alias in the session title (e.g. "Studio Dashboard").
            if not candidate.get("matched"):
                alias_ref = registry.from_title_alias(title)
                if alias_ref is not None and alias_ref["matched"]:
                    return _tag(alias_ref, "title-alias")
        else:
            candidate = _narrow_task_project(title, task_projects, registry, info)
        if candidate is not None:
            return _tag(candidate, "task")
    # 3. Registry id/alias/label in the title (longest word-boundary match).
    ref = registry.from_title_alias(title)
    if ref is not None:
        return _tag(ref, "title-alias")
    # 4a. Worktree/project path in the activity text.
    ref = registry.from_activity(info.get("activity_text"))
    if ref is not None:
        return _tag(ref, "worktree-path")
    # 4b. Project path in the session's location directory (registry match only).
    loc_ref = registry.from_path(info.get("directory"))
    if loc_ref is not None and loc_ref["matched"]:
        return _tag(loc_ref, "worktree-path")
    return None


def _resolve_node_project(
    sid: str,
    meta: Mapping[str, Mapping[str, Any]],
    task_projects_memo: Mapping[str, list[dict[str, Any]]],
    registry: _ProjectRegistry,
    memo: dict[str, dict[str, Any] | None],
    visiting: set[str],
    depth: int = 0,
) -> dict[str, Any] | None:
    if sid in memo:
        return memo[sid]
    info = meta.get(sid)
    if info is None or sid in visiting or depth > MAX_PARENT_DEPTH:
        return None
    visiting.add(sid)
    project: dict[str, Any] | None = None
    try:
        project = _derive_project_evidence(
            info, task_projects_memo.get(sid) or [], registry
        )
        if project is None:
            parent_id = info.get("parent_id")
            if isinstance(parent_id, str) and parent_id:
                parent_project = _resolve_node_project(
                    parent_id, meta, task_projects_memo, registry, memo, visiting, depth + 1
                )
                if parent_project is not None:
                    project = {
                        "id": parent_project.get("id"),
                        "label": parent_project.get("label"),
                        "matched": bool(parent_project.get("matched")),
                        "source": "parent",
                    }
        if project is None:
            loc_ref = registry.from_path(info.get("directory"))
            if loc_ref is not None and not loc_ref["matched"]:
                project = _tag(loc_ref, "path-fallback")
    finally:
        visiting.discard(sid)
    memo[sid] = project
    return project


def _location(session: Mapping[str, Any], registry: _ProjectRegistry) -> dict[str, Any]:
    location_raw = session.get("location")
    raw_dir = location_raw.get("directory") if isinstance(location_raw, dict) else None
    ref: dict[str, Any] | None = None
    if isinstance(raw_dir, str) and raw_dir.strip():
        ref = registry.from_path(raw_dir)
    return {
        "directory": _display_dir(raw_dir),
        "project": {
            "id": ref["id"] if ref else None,
            "label": ref["label"] if ref else None,
            "matched": bool(ref and ref["matched"]),
        },
    }


def derive_state(active_type: Any, *, active_source_ok: bool, outcome: Any) -> str:
    """Honest session state from the real sources (never guesses 'idle')."""
    if not active_source_ok:
        return "unknown"
    if active_type is not None:
        kind = str(active_type).lower() if isinstance(active_type, str) else "running"
        if kind in {"running", "busy", "working", "active"}:
            return "working"
        if kind in {"blocked", "waiting", "awaiting", "permission"}:
            return "blocked"
        if kind in {"error", "failed"}:
            return "error"
        return "working"
    if outcome in {"failed", "interrupted", "cancelled", "canceled", "aborted"}:
        return "error"
    return "idle"


# --- Floor task list (ledger tasks: running / waiting / backlog) ------------
#
# Derived read-only from ``$STUDIO_DIR/work/ledger.md``:
#   * Active table (| ID | Task | Projects | Owner | Status | Next step |):
#     classified from the Status cell. The leading status phrase (up to the first
#     em/en dash, ";", ":" or "(") is checked first, then the whole cell:
#       - running: in progress / in review / review / building / dispatched /
#         investigating
#       - waiting: waiting / blocked / on hold / awaiting / paused
#       - backlog: queued / backlog / planned / proposal / idea(s) /
#         discuss(ing|ion|ed) / not approved
#       - ignored (not listed): done / merged / dropped / verified / closed /
#         rejected
#     Anything matching several groups (or none) is skipped as ambiguous; the
#     status is never guessed.
#   * Waiting on owner table -> waiting group (section "waiting", owner "owner",
#     status = risk cell; rows without an ID get a stable ``waiting-<n>`` key).
#   * Blocked table -> waiting group (section "blocked", status ``blocked by: …``;
#     rows without an ID get a stable ``blocked-<n>`` key).
# Titles/status/owner are flattened to single-line plain text (HTML tags,
# markdown links/images, bare URLs, inline code and emphasis stripped, redacted,
# capped). Deterministic sort: id descending within each group (then source);
# generated ids (``waiting-N`` / ``blocked-N``) sort by numeric suffix, so
# ``waiting-10`` comes before ``waiting-9``. At most MAX_TASKS_PER_GROUP items
# are listed per group while ``counts`` keep the true totals. The ledger is read
# with a bounded cap (LEDGER_READ_BYTES, UTF-8 with replacement) and a larger
# file degrades honestly (``ledger too large``). Missing/unreadable ledger ->
# ok:false, available:false, empty groups; empty ledger -> available:true, empty
# groups.

_RUNNING_STATUS_RE = re.compile(
    r"\b(?:in\s+progress|in\s+review|review|building|dispatched|investigating)\b"
)
_WAITING_STATUS_RE = re.compile(r"\b(?:waiting|blocked|on\s+hold|awaiting|paused)\b")
_BACKLOG_STATUS_RE = re.compile(
    r"\b(?:queued|backlog|planned|proposal|ideas?|discuss(?:ing|ion|ed)?|not\s+approved)\b"
)
_DONE_STATUS_RE = re.compile(r"\b(?:done|merged|dropped|verified|closed|rejected)\b")
_STATUS_LEAD_SPLIT_RE = re.compile(r"\s+[—–-]\s+|[;:(]")

_HTML_TAG_RE = re.compile(r"</?[A-Za-z][^>]*>")
_MD_IMAGE_RE = re.compile(r"!\[[^\]]*\]\([^)]*\)")
_MD_LINK_RE = re.compile(r"\[([^\]]*)\]\([^)]*\)")
_MD_URL_RE = re.compile(r"(?i)\b(?:https?://|www\.)\S+")
_MD_BOLD_RE = re.compile(r"\*\*([^*]+)\*\*")
_MD_UNDER_BOLD_RE = re.compile(r"__([^_]+)__")
_MD_STRIKE_RE = re.compile(r"~~([^~]+)~~")
_MD_ITALIC_RE = re.compile(r"(?<![A-Za-z0-9])[*_]([^*_]+)[*_](?![A-Za-z0-9])")

_TASK_PLACEHOLDERS = frozenset(
    {"", "—", "–", "-", "--", "none", "none.", "n/a", "na", "id", "_none._"}
)
_GENERATED_TASK_ID_RE = re.compile(r"^(waiting|blocked)-(\d+)$")


def _task_sort_key(pair: tuple[dict[str, Any], str]) -> tuple[Any, ...]:
    item, source = pair
    task_id = str(item.get("id") or "")
    match = _GENERATED_TASK_ID_RE.match(task_id)
    if match:
        return (match.group(1), int(match.group(2)), source)
    return (task_id, -1, source)


def _plain_fragment(value: Any, *, redact: Callable[[str], str] | None = None) -> str:
    """Flatten a ledger cell to single-line plain text (no markdown/links/HTML)."""
    if not isinstance(value, str):
        return ""
    text = value.replace("\r", " ").replace("\n", " ")
    text = _HTML_TAG_RE.sub(" ", text)
    text = _MD_IMAGE_RE.sub(" ", text)
    text = _MD_LINK_RE.sub(lambda m: f" {m.group(1)} ", text)
    text = _MD_URL_RE.sub(" ", text)
    text = _MD_BOLD_RE.sub(lambda m: m.group(1), text)
    text = _MD_UNDER_BOLD_RE.sub(lambda m: m.group(1), text)
    text = _MD_STRIKE_RE.sub(lambda m: m.group(1), text)
    text = _MD_ITALIC_RE.sub(lambda m: m.group(1), text)
    text = text.replace("`", "").replace("**", "").replace("~~", "")
    text = _compact(text)
    if redact is not None:
        text = _compact(redact(text))
    return text


def _truncate_text(text: str, limit: int) -> str:
    if limit <= 0:
        return ""
    if len(text) <= limit:
        return text
    cut = text[: max(1, limit - 1)].rstrip()
    space = cut.rfind(" ")
    if space >= max(1, int(limit * 0.6)):
        cut = cut[:space]
    cut = cut.rstrip(" ,;:—–-")
    if not cut:
        cut = text[: max(1, limit - 1)].rstrip()
    return cut + "…"


def _is_placeholder(value: Any) -> bool:
    if not isinstance(value, str):
        return True
    plain = _compact(value).strip("*_ `").lower()
    return plain in _TASK_PLACEHOLDERS


def _status_groups(text: str) -> set[str]:
    groups: set[str] = set()
    if _RUNNING_STATUS_RE.search(text):
        groups.add("running")
    if _WAITING_STATUS_RE.search(text):
        groups.add("waiting")
    if _BACKLOG_STATUS_RE.search(text):
        groups.add("backlog")
    return groups


def classify_task_status(status: Any) -> str | None:
    """Classify a ledger Status cell -> running|waiting|backlog|ignore|None.

    The leading status phrase wins; otherwise the whole cell is checked. Mixed
    signals (several groups, or an active group plus a done word) are ambiguous
    and return ``None`` rather than guessing.
    """
    text = _plain_fragment(status).lower()
    if not text:
        return None
    lead = _STATUS_LEAD_SPLIT_RE.split(text, maxsplit=1)[0].strip()
    if lead:
        lead_groups = _status_groups(lead)
        lead_done = bool(_DONE_STATUS_RE.search(lead))
        if lead_done:
            return "ignore" if not lead_groups else None
        if len(lead_groups) == 1:
            return next(iter(lead_groups))
        if len(lead_groups) > 1:
            return None
    groups = _status_groups(text)
    done = bool(_DONE_STATUS_RE.search(text))
    if len(groups) == 1 and not done:
        return next(iter(groups))
    if not groups and done:
        return "ignore"
    return None


def _parse_task_id(raw: Any) -> str | None:
    if _is_placeholder(raw):
        return None
    text = _plain_fragment(raw)
    if not text or _is_placeholder(text):
        return None
    return _truncate_text(text, MAX_TASK_ID_CHARS)


def _ledger_task_projects(raw: Any, registry: _ProjectRegistry) -> list[str]:
    text = _plain_fragment(raw)
    if not text:
        return []
    text = re.sub(r"\([^)]*\)", " ", text)
    ids: list[str] = []
    seen: set[str] = set()
    for chunk in re.split(r"[,/+&;]", text):
        token = _compact(chunk).strip(" .").lower()
        if not token:
            continue
        ref = registry.exact(token) or registry.from_slug(token)
        pid = ref["id"] if ref is not None else None
        if pid is None and not registry.entries:
            # No registry available: keep a clean slug token rather than dropping it.
            if re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,31}", token):
                pid = token
        if pid and pid not in seen:
            seen.add(pid)
            ids.append(pid)
    return ids[:MAX_TASK_PROJECTS]


def build_floor_tasks(
    studio_dir: Any,
    *,
    redact: Callable[[str], str] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Build the ``tasks`` snapshot object from ``<studio>/work/ledger.md``."""
    stamp = (now or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def empty_payload(ok: bool, available: bool, error: str | None) -> dict[str, Any]:
        return {
            "ok": ok,
            "available": available,
            "error": error,
            "updated_at": stamp,
            "counts": {"running": 0, "waiting": 0, "backlog": 0},
            "groups": {"running": [], "waiting": [], "backlog": []},
        }

    path = Path(studio_dir) / "work" / "ledger.md"
    if not path.is_file():
        return empty_payload(False, False, "ledger not found")
    try:
        with path.open("rb") as handle:
            raw = handle.read(LEDGER_READ_BYTES + 1)
    except OSError:
        return empty_payload(False, False, "cannot read ledger")
    if len(raw) > LEDGER_READ_BYTES:
        return empty_payload(False, False, "ledger too large")
    markdown = raw.decode("utf-8", errors="replace")

    registry = _load_registry(Path(studio_dir))
    collected: dict[str, list[tuple[dict[str, Any], str]]] = {
        "running": [],
        "waiting": [],
        "backlog": [],
    }
    seen: dict[str, set[tuple[str, str]]] = {
        "running": set(),
        "waiting": set(),
        "backlog": set(),
    }

    def add(group: str, item: dict[str, Any], source: str) -> None:
        key = (item["id"], item["title"].lower())
        if key in seen[group]:
            return
        seen[group].add(key)
        collected[group].append((item, source))

    # Active table rows -> running / waiting / backlog (done + ambiguous skipped).
    for row in parse_table(section_lines(markdown, "Active")):
        task_id = _parse_task_id(row.get("id", ""))
        title = _truncate_text(
            _plain_fragment(row.get("task", ""), redact=redact), MAX_TASK_TITLE_CHARS
        )
        if task_id is None or not title:
            continue
        status_raw = row.get("status", "")
        group = classify_task_status(status_raw)
        if group in (None, "ignore"):
            continue
        status_text = (
            _truncate_text(_plain_fragment(status_raw, redact=redact), MAX_TASK_STATUS_CHARS)
            or group
        )
        owner = _truncate_text(
            _plain_fragment(row.get("owner", ""), redact=redact), MAX_TASK_OWNER_CHARS
        )
        add(
            group,
            {
                "id": task_id,
                "title": title,
                "projects": _ledger_task_projects(row.get("projects", ""), registry),
                "owner": owner,
                "status": status_text,
                "section": "active",
            },
            "active",
        )

    # Waiting on owner table rows -> waiting group.
    waiting_seq = 0
    for row in parse_table(section_lines(markdown, "Waiting on owner")):
        title = _truncate_text(
            _plain_fragment(row.get("question", ""), redact=redact), MAX_TASK_TITLE_CHARS
        )
        if not title:
            continue
        task_id = _parse_task_id(row.get("id", ""))
        if task_id is None:
            waiting_seq += 1
            task_id = f"waiting-{waiting_seq}"
        status_text = (
            _truncate_text(
                _plain_fragment(row.get("risk", ""), redact=redact), MAX_TASK_STATUS_CHARS
            )
            or "waiting on owner"
        )
        add(
            "waiting",
            {
                "id": task_id,
                "title": title,
                "projects": _ledger_task_projects(row.get("projects", ""), registry),
                "owner": "owner",
                "status": status_text,
                "section": "waiting",
            },
            "waiting-owner",
        )

    # Blocked table rows -> waiting group (section "blocked").
    blocked_seq = 0
    for row in parse_table(section_lines(markdown, "Blocked")):
        title = _truncate_text(
            _plain_fragment(row.get("task", ""), redact=redact), MAX_TASK_TITLE_CHARS
        )
        if not title:
            continue
        task_id = _parse_task_id(row.get("id", ""))
        if task_id is None:
            blocked_seq += 1
            task_id = f"blocked-{blocked_seq}"
        blocked_by = _truncate_text(
            _plain_fragment(row.get("blocked by", row.get("blocked_by", "")), redact=redact),
            MAX_TASK_STATUS_CHARS,
        )
        status_text = _truncate_text(
            f"blocked by: {blocked_by}" if blocked_by else "blocked", MAX_TASK_STATUS_CHARS
        )
        add(
            "waiting",
            {
                "id": task_id,
                "title": title,
                "projects": _ledger_task_projects(row.get("projects", ""), registry),
                "owner": "",
                "status": status_text,
                "section": "blocked",
            },
            "blocked",
        )

    counts: dict[str, int] = {}
    groups: dict[str, list[dict[str, Any]]] = {}
    for group in ("running", "waiting", "backlog"):
        ordered = sorted(collected[group], key=_task_sort_key, reverse=True)
        counts[group] = len(ordered)
        groups[group] = [item for item, _source in ordered[:MAX_TASKS_PER_GROUP]]
    return {
        "ok": True,
        "available": True,
        "error": None,
        "updated_at": stamp,
        "counts": counts,
        "groups": groups,
    }


def tasks_revision(tasks: Mapping[str, Any]) -> str:
    """Stable short hash of the task list content (ignores ``updated_at``)."""
    content = {key: tasks.get(key) for key in ("ok", "available", "error", "counts", "groups")}
    encoded = json.dumps(content, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()[:12]


class FloorService:
    """Caches + diffs Floor snapshots collected from the OpenCode bridge."""

    def __init__(
        self,
        services: Any,
        *,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.services = services
        self._clock = clock
        self._lock = threading.RLock()
        self._collect_lock = threading.Lock()
        self._raw: dict[str, Any] | None = None
        self._collected_at: float | None = None
        self._last_ok: dict[str, Any] | None = None
        self._rev = 0
        self._sigs: dict[str, tuple[Any, ...]] = {}
        self._agent_revs: dict[str, int] = {}
        self._changes: dict[int, dict[str, Any]] = {}
        self._removed: list[tuple[int, str]] = []
        self._change_floor = 0
        self._task_resolver: _TaskResolver | None = None
        self._task_resolver_dir: str | None = None
        self._tasks: dict[str, Any] | None = None
        self._tasks_at: float | None = None
        self._tasks_dir: str | None = None

    # --- persisted last-known snapshot --------------------------------------

    def _last_ok_path(self) -> Path | None:
        settings = getattr(self.services, "settings", None)
        if settings is None:
            return None
        path = getattr(settings, "floor_last_path", None)
        if isinstance(path, (str, Path)) and str(path):
            return Path(path)
        data_dir = getattr(settings, "data_dir", None)
        if isinstance(data_dir, (str, Path)) and str(data_dir):
            return Path(data_dir) / "floor-last.json"
        return None

    def _last_ok_record(self, raw: dict[str, Any]) -> dict[str, Any]:
        return {
            "schema": FLOOR_LAST_SCHEMA,
            "generated_at": raw.get("generated_at"),
            "revision": raw.get("revision"),
            "identity_version": IDENTITY_VERSION,
            "activity_limits": {"max_chars": MAX_ACTIVITY_CHARS},
            "agents": raw.get("agents") or [],
        }

    def _write_last_ok(self, record: dict[str, Any]) -> None:
        path = self._last_ok_path()
        if path is None:
            return
        try:
            encoded = json.dumps(record, indent=2, ensure_ascii=False) + "\n"
            if len(encoded.encode("utf-8")) > FLOOR_LAST_MAX_BYTES:
                return  # bounded: skip the write rather than grow the cache unboundedly
            write_json_atomic(path, record)
        except (OSError, TypeError, ValueError):
            return

    def _read_last_ok(self) -> dict[str, Any] | None:
        path = self._last_ok_path()
        if path is None:
            return None
        try:
            if not path.is_file() or path.stat().st_size > FLOOR_LAST_MAX_BYTES:
                return None
        except OSError:
            return None
        data = read_json(path, None)
        if not isinstance(data, dict) or data.get("schema") != FLOOR_LAST_SCHEMA:
            return None
        generated_at = data.get("generated_at")
        if not isinstance(generated_at, str) or not generated_at:
            return None
        raw_agents = data.get("agents")
        if not isinstance(raw_agents, list):
            return None
        agents: list[dict[str, Any]] = []
        for agent in raw_agents:
            if not isinstance(agent, dict):
                return None
            sid = agent.get("session_id")
            if not isinstance(sid, str) or not sid or not isinstance(agent.get("id"), str):
                return None
            clean = dict(agent)
            if not isinstance(clean.get("timestamps"), dict):
                clean["timestamps"] = {}
            clean["roster"] = clean.get("roster") is True
            agents.append(clean)
        revision = data.get("revision")
        if not isinstance(revision, int) or isinstance(revision, bool) or revision < 0:
            revision = 0
        return {
            "available": True,
            "status": "ok",
            "stale": False,
            "error": None,
            "generated_at": generated_at,
            "last_success_at": generated_at,
            "sources": None,
            "agents": agents,
            "stale_agents": [],
            "revision": revision,
        }

    def _tasks_for(self, studio_dir: Path) -> _TaskResolver:
        key = str(studio_dir)
        if self._task_resolver is None or self._task_resolver_dir != key:
            self._task_resolver = _TaskResolver(studio_dir)
            self._task_resolver_dir = key
        return self._task_resolver

    def _tasks_payload(self, *, refresh: bool) -> dict[str, Any]:
        """Cached (~5 s) ledger task list for the snapshot ``tasks`` object."""
        studio_dir = Path(self.services.settings.studio_dir)
        key = str(studio_dir)
        with self._lock:
            now = self._clock()
            if (
                not refresh
                and self._tasks is not None
                and self._tasks_dir == key
                and self._tasks_at is not None
                and (now - self._tasks_at) < TASKS_CACHE_TTL
            ):
                return copy.deepcopy(self._tasks)
        redact = getattr(self.services, "redact", None)
        built = build_floor_tasks(
            studio_dir, redact=redact if callable(redact) else None
        )
        with self._lock:
            self._tasks = built
            self._tasks_at = self._clock()
            self._tasks_dir = key
        return copy.deepcopy(built)

    # --- public API --------------------------------------------------------

    def snapshot(
        self,
        *,
        refresh: bool = False,
        window_hours: int = DEFAULT_WINDOW_HOURS,
        limit: int = DEFAULT_LIMIT,
    ) -> dict[str, Any]:
        # Collection may run subprocesses; it never holds the state lock across them.
        raw = self._collect(refresh=refresh)
        tasks = self._tasks_payload(refresh=refresh)
        with self._lock:
            now_ms = int(time.time() * 1000)
            if raw["available"]:
                source_agents = raw.get("agents") or []
            else:
                # Stale last-known agents are kept for the UI but explicitly marked unavailable.
                source_agents = raw.get("stale_agents") or []
            agents = self._filtered(source_agents, now_ms, window_hours, limit)
            return {
                "ok": True,
                "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "revision": int(raw.get("revision", self._rev)),
                "available": raw["available"],
                "status": raw["status"],
                "stale": raw["stale"],
                "degraded": raw["status"] == "degraded",
                "error": raw.get("error"),
                "last_success_at": raw.get("last_success_at"),
                "sources": raw.get("sources"),
                "filters": {
                    "window_hours": window_hours,
                    "limit": limit,
                    "total_sessions": len(source_agents),
                    "included": len(agents),
                    "active": sum(
                        1
                        for agent in source_agents
                        if isinstance(agent, dict) and agent.get("active")
                    ),
                },
                "poll": {
                    "transport": "incremental-poll",
                    "endpoint": "/api/plugins/floor/feed",
                    "since_param": "since",
                    "interval_ms": int(FLOOR_CACHE_TTL * 1000),
                },
                "activity_limits": {"max_chars": MAX_ACTIVITY_CHARS},
                "identity_version": IDENTITY_VERSION,
                "tasks_rev": tasks_revision(tasks),
                "tasks": tasks,
                "agents": agents,
            }

    def feed(
        self,
        *,
        since: int | None,
        refresh: bool = False,
        window_hours: int = DEFAULT_WINDOW_HOURS,
        limit: int = DEFAULT_LIMIT,
    ) -> dict[str, Any]:
        raw = self._collect(refresh=refresh)
        with self._lock:
            now_ms = int(time.time() * 1000)
            revision = int(raw.get("revision", self._rev))
            filtered_all = self._filtered(raw.get("agents") or [], now_ms, window_hours, limit)
            reset = False
            since_applied = False
            if since is None:
                reset = True
            elif since < 0 or since > revision or since < self._change_floor:
                reset = True
            else:
                since_applied = True

            payload: dict[str, Any] = {
                "ok": True,
                "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "revision": revision,
                "since": since,
                "since_applied": since_applied,
                "reset": reset,
                "available": raw["available"],
                "status": raw["status"],
                "stale": raw["stale"],
                "degraded": raw["status"] == "degraded",
                "error": raw.get("error"),
                "last_success_at": raw.get("last_success_at"),
                "sources": raw.get("sources"),
                "interval_ms": int(FLOOR_CACHE_TTL * 1000),
                "agents": [],
                "removed": [],
            }
            if not raw["available"]:
                if reset:
                    # Same reset shape as the available path (delta + state_changed on every node).
                    stale = self._filtered(raw.get("stale_agents") or [], now_ms, window_hours, limit)
                    for agent in stale:
                        payload["agents"].append(self._reset_item(agent))
                return payload

            if reset:
                payload["agents"] = [self._reset_item(agent) for agent in filtered_all]
                return payload

            allowed_ids = {
                agent.get("session_id")
                for agent in filtered_all
                if isinstance(agent.get("session_id"), str)
            }
            for agent in filtered_all:
                agent_rev = int(agent.get("rev") or 0)
                if agent_rev <= since:
                    continue
                item = dict(agent)
                change = self._changes.get(agent_rev) or {}
                item["delta"] = activity_delta(change.get("prev_activity"), agent.get("activity"))
                item["state_changed"] = change.get("prev_state") != agent.get("state")
                payload["agents"].append(item)
            removed: list[str] = []
            for removed_rev, session_id in self._removed:
                if since < removed_rev <= revision and session_id not in allowed_ids:
                    removed.append(session_id)
            payload["removed"] = removed
            return payload

    @staticmethod
    def _reset_item(agent: dict[str, Any]) -> dict[str, Any]:
        item = dict(agent)
        item["delta"] = {
            "appended": (agent.get("activity") or {}).get("text") or "",
            "replaced": True,
            "reason": "reset",
        }
        item["state_changed"] = True
        return item

    # --- collection internals ---------------------------------------------

    def _collect(self, *, refresh: bool) -> dict[str, Any]:
        with self._lock:
            now = self._clock()
            if (
                not refresh
                and self._raw is not None
                and self._collected_at is not None
                and (now - self._collected_at) < FLOOR_CACHE_TTL
            ):
                return self._raw
        # Serialise collections without holding the state lock across subprocess calls:
        # concurrent pollers wait here and reuse the fresh result instead of piling up.
        with self._collect_lock:
            with self._lock:
                now = self._clock()
                if (
                    not refresh
                    and self._raw is not None
                    and self._collected_at is not None
                    and (now - self._collected_at) < FLOOR_CACHE_TTL
                ):
                    return self._raw
                last_ok = self._last_ok
            result = self._collect_network()
            success = bool(result.get("available"))
            cache_record: dict[str, Any] | None = None
            with self._lock:
                if success:
                    agents = result["agents"]
                    self._apply_revisions(agents)
                    raw = result
                    self._last_ok = raw
                else:
                    if last_ok is None:
                        # Fresh process (or first failure): reuse the persisted last-known agents.
                        last_ok = self._read_last_ok()
                        if last_ok is not None:
                            self._last_ok = last_ok
                    stale_agents = [
                        dict(agent, stale=True) for agent in (last_ok or {}).get("agents") or []
                    ]
                    raw = {
                        "available": False,
                        "status": "unavailable",
                        "stale": last_ok is not None,
                        "error": result.get("error") or "OpenCode API unavailable",
                        "last_success_at": last_ok.get("generated_at") if last_ok else None,
                        "sources": result.get("sources") or {},
                        "agents": [],
                        "stale_agents": stale_agents,
                    }
                raw["revision"] = self._rev
                self._raw = raw
                self._collected_at = self._clock()
                if success:
                    cache_record = self._last_ok_record(raw)
            if cache_record is not None:
                self._write_last_ok(cache_record)
            return raw

    @staticmethod
    def _failure(reason: str, *, sources: dict[str, Any]) -> dict[str, Any]:
        return {"available": False, "status": "unavailable", "error": reason, "sources": sources}

    def _fetch_session_pages(
        self, bridge: Any, sources: dict[str, Any], redact: Callable[[str], str]
    ) -> tuple[bool, list[dict[str, Any]]]:
        """Read /api/session pages (limit=500, order=desc, cursor.next) up to a bounded max."""
        sessions_raw: list[dict[str, Any]] = []
        seen: set[str] = set()
        cursor: str | None = None
        pages = 0
        partial_error: str | None = None
        while pages < MAX_SESSION_PAGES:
            params: dict[str, Any] = {"limit": SESSION_PAGE_LIMIT, "order": "desc"}
            if cursor:
                params["cursor"] = cursor
            result = bridge.api("GET", "/api/session", params=params, timeout=SESSION_TIMEOUT)
            if not result.ok:
                if pages == 0:
                    sources["session"]["error"] = redact(result.error or "session list unavailable")
                    return False, []
                partial_error = redact(result.error or "session list page unavailable")
                break
            payload = result.data if isinstance(result.data, dict) else None
            data = payload.get("data") if isinstance(payload, dict) else None
            if not isinstance(data, list):
                if pages == 0:
                    sources["session"]["error"] = "unexpected session list response from OpenCode"
                    return False, []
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
                sessions_raw.append(session)
                added += 1
            cursor_obj = payload.get("cursor") if isinstance(payload, dict) else None
            next_cursor = cursor_obj.get("next") if isinstance(cursor_obj, dict) else None
            if not isinstance(next_cursor, str) or not next_cursor or added == 0:
                break
            cursor = next_cursor
        sources["session"]["pages"] = pages
        sources["session"]["returned"] = len(sessions_raw)
        if partial_error:
            sources["session"]["error"] = partial_error
            sources["session"]["partial"] = True
        sources["session"]["ok"] = pages > 0 and not partial_error
        return True, sessions_raw

    def _collect_network(self) -> dict[str, Any]:
        services = self.services
        bridge = services.bridge
        settings = services.settings
        redact = services.redact
        generated_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        sources: dict[str, Any] = {
            "session": {"ok": False, "error": None},
            "active": {"ok": False, "error": None},
            "messages": {"ok": True, "fetched": 0, "errors": 0, "error": None},
        }
        ok_sessions, sessions_raw = self._fetch_session_pages(bridge, sources, redact)
        if not ok_sessions:
            return self._failure(
                f"OpenCode API unavailable: {sources['session']['error']}", sources=sources
            )

        active_map: dict[str, str] = {}
        active_result = bridge.api("GET", "/api/session/active", timeout=ACTIVE_TIMEOUT)
        active_source_ok = False
        if active_result.ok:
            active_payload = active_result.data if isinstance(active_result.data, dict) else None
            active_data = active_payload.get("data") if isinstance(active_payload, dict) else None
            if isinstance(active_data, dict):
                for sid, entry in active_data.items():
                    if not isinstance(sid, str) or not sid:
                        continue
                    kind = "running"
                    if isinstance(entry, dict) and isinstance(entry.get("type"), str):
                        kind = entry["type"]
                    elif isinstance(entry, str):
                        kind = entry
                    active_map[sid] = kind
                active_source_ok = True
                sources["active"]["ok"] = True
            else:
                sources["active"]["error"] = "unexpected active sessions response from OpenCode"
        else:
            sources["active"]["error"] = redact(active_result.error or "active sessions unavailable")

        registry = _load_registry(Path(settings.studio_dir))
        task_resolver = self._tasks_for(Path(settings.studio_dir))
        sessions: list[dict[str, Any]] = []
        seen: set[str] = set()
        for session in sessions_raw:
            if not isinstance(session, dict):
                continue
            sid = session.get("id")
            if not isinstance(sid, str) or not sid or sid in seen:
                continue
            if _archived(session) and sid not in active_map:
                continue
            seen.add(sid)
            sessions.append(session)

        # Active ids not present in any /api/session page are still real active sessions:
        # merge them as explicit nodes (listed: false) instead of dropping them.
        active_only_ids: set[str] = set()
        for sid in sorted(active_map):
            if sid in seen:
                continue
            seen.add(sid)
            active_only_ids.add(sid)
            sessions.append({"id": sid, "_active_only": True})

        # Core roster: the latest non-archived session per core agent id (by updated
        # time; ties broken by session id) is always kept, even when older than the
        # requested window or beyond the limit. Archived sessions never qualify.
        latest_by_agent: dict[str, tuple[int, str]] = {}
        for session in sessions:
            sid = session.get("id")
            agent_id = session.get("agent")
            if (
                not isinstance(sid, str)
                or not sid
                or not isinstance(agent_id, str)
                or agent_id not in CORE_AGENT_ID_SET
            ):
                continue
            if _archived(session):
                continue
            updated = _updated_ms(session) or 0
            current = latest_by_agent.get(agent_id)
            if current is None or (updated, sid) > current:
                latest_by_agent[agent_id] = (updated, sid)
        roster_ids = {sid for _updated, sid in latest_by_agent.values()}

        now_ms = int(time.time() * 1000)
        # Fetch messages for active + recently-touched sessions (bounded + concurrent).
        wanted: list[str] = []
        ordered_sessions = sorted(sessions, key=lambda s: 0 if s["id"] in active_map else 1)
        for session in ordered_sessions:
            sid = session["id"]
            updated = _updated_ms(session)
            recent = updated is not None and (now_ms - updated) <= RECENT_ACTIVITY_WINDOW_MS
            if sid in active_map or recent:
                wanted.append(sid)
        selected = wanted[:MAX_ACTIVITY_FETCH]
        wanted_set = set(wanted)
        selected_set = set(selected)

        fetch_results: dict[str, tuple[bool, list[dict[str, Any]] | None, str | None]] = {}

        def _fetch_one(session_id: str):
            ok, messages, _cursor, err = bridge.list_messages(
                session_id, limit=MESSAGES_LIMIT, timeout=MESSAGES_TIMEOUT
            )
            return session_id, ok, messages, err

        if selected:
            if len(selected) == 1:
                sid, ok, messages, err = _fetch_one(selected[0])
                fetch_results[sid] = (ok, messages, err)
            else:
                workers = min(MESSAGE_FETCH_WORKERS, len(selected))
                with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="floor-msg") as pool:
                    for sid, ok, messages, err in pool.map(_fetch_one, selected):
                        fetch_results[sid] = (ok, messages, err)
        sources["messages"]["fetched"] = len(selected)

        agents: list[dict[str, Any]] = []
        node_meta: dict[str, dict[str, Any]] = {}
        for session in sessions:
            sid = session["id"]
            active_type = active_map.get(sid)
            is_active = sid in active_map
            listed = sid not in active_only_ids
            outcome = session.get("outcome")
            state = derive_state(
                active_type, active_source_ok=active_source_ok, outcome=outcome
            )
            identity = resolve_identity(session.get("agent"), title=session.get("title"))
            title_raw = session.get("title")
            title = redact(_compact(title_raw))[:MAX_TITLE_CHARS] if isinstance(title_raw, str) else None
            location = _location(session, registry)
            base = (session.get("location") or {}).get("directory") if isinstance(session.get("location"), dict) else None

            activity: dict[str, Any] | None = None
            activity_error: str | None = None
            activity_skipped = False
            if sid in selected_set:
                ok, messages, err = fetch_results.get(
                    sid, (False, None, "message fetch did not complete")
                )
                if ok:
                    activity = extract_activity(messages or [], active=is_active, redact=redact, base=base)
                else:
                    activity_error = redact(err or "messages unavailable")
                    sources["messages"]["errors"] += 1
                    sources["messages"]["ok"] = False
                    if sources["messages"]["error"] is None:
                        sources["messages"]["error"] = activity_error
            elif sid in wanted_set:
                # Wanted activity (active or recently updated) but over the per-collection cap:
                # say skipped, never a misleading "starting…".
                activity_skipped = True

            times = _session_time(session)
            agent_entry: dict[str, Any] = {
                "id": sid,
                "session_id": sid,
                "title": title,
                "agent": session.get("agent") if isinstance(session.get("agent"), str) else None,
                "name": identity["name"],
                "role": identity["role"],
                "icon": identity["icon"],
                "colour": identity["colour"],
                "identity_source": identity["identity_source"],
                "state": state,
                "active": bool(is_active),
                "listed": listed,
                "roster": sid in roster_ids,
                "outcome": outcome if isinstance(outcome, str) else None,
                "parent_id": session.get("parentID") if isinstance(session.get("parentID"), str) else None,
                "location": location,
                "project": None,
                "task": None,
                "activity": activity,
                "activity_error": activity_error,
                "activity_skipped": activity_skipped,
                "timestamps": {
                    "created_at": _iso_ms(times.get("created")),
                    "updated_at": _iso_ms(times.get("updated")),
                    "busy_at": _iso_ms(times.get("busy")),
                    "idle_at": _iso_ms(times.get("idle")),
                    "updated_ms": _updated_ms(session),
                },
                "rev": 0,
            }
            if agent_entry["timestamps"]["updated_ms"] is None:
                agent_entry["timestamps"]["updated_ms"] = 0
            agents.append(agent_entry)
            activity_text = ""
            if isinstance(activity, dict):
                raw_activity_text = activity.get("text")
                if isinstance(raw_activity_text, str):
                    activity_text = raw_activity_text
            node_meta[sid] = {
                "title": title_raw if isinstance(title_raw, str) else None,
                "parent_id": agent_entry["parent_id"],
                "directory": base if isinstance(base, str) else None,
                "activity_text": activity_text,
                "entry": agent_entry,
            }

        # Resolve task + project for every node (parents before children, bounded depth).
        task_memo: dict[str, dict[str, Any] | None] = {}
        task_projects_memo: dict[str, list[dict[str, Any]]] = {}
        for sid in node_meta:
            _resolve_node_task(
                sid,
                node_meta,
                task_resolver,
                registry,
                redact,
                task_memo,
                task_projects_memo,
                set(),
            )
        project_memo: dict[str, dict[str, Any] | None] = {}
        for sid in node_meta:
            _resolve_node_project(
                sid,
                node_meta,
                task_projects_memo,
                registry,
                project_memo,
                set(),
            )
        for sid, info in node_meta.items():
            info["entry"]["project"] = project_memo.get(sid)
            info["entry"]["task"] = task_memo.get(sid)

        # Active first, then most recently updated.
        agents.sort(
            key=lambda item: (
                0 if item.get("active") else 1,
                -(item.get("timestamps", {}).get("updated_ms") or 0),
                item.get("session_id") or "",
            )
        )

        status = "ok"
        if (
            not active_source_ok
            or not sources["messages"]["ok"]
            or not sources["session"]["ok"]
        ):
            status = "degraded"
        error = sources["active"]["error"] if not active_source_ok else sources["messages"]["error"]
        if error is None and not sources["session"]["ok"]:
            error = sources["session"]["error"]
        if isinstance(error, str) and len(error) > 300:
            error = error[:300]
        return {
            "available": True,
            "status": status,
            "stale": False,
            "error": error,
            "generated_at": generated_at,
            "last_success_at": generated_at,
            "sources": sources,
            "agents": agents,
            "stale_agents": [],
        }

    def _apply_revisions(self, agents: list[dict[str, Any]]) -> None:
        current_ids = {agent["session_id"] for agent in agents}
        for session_id in sorted(set(self._sigs) - current_ids):
            self._rev += 1
            self._removed.append((self._rev, session_id))
            self._sigs.pop(session_id, None)
            self._agent_revs.pop(session_id, None)
        for agent in agents:
            sid = agent["session_id"]
            activity = agent.get("activity") or {}
            location = agent.get("location") or {}
            location_project = location.get("project") or {}
            project = agent.get("project") or {}
            task = agent.get("task") or {}
            sig = (
                agent.get("state"),
                activity.get("kind"),
                activity.get("text"),
                activity.get("starting"),
                activity.get("tool_status"),
                agent.get("outcome"),
                agent.get("title"),
                agent.get("name"),
                agent.get("role"),
                agent.get("agent"),
                agent.get("identity_source"),
                agent.get("parent_id"),
                location.get("directory"),
                location_project.get("id"),
                location_project.get("label"),
                agent.get("listed"),
                agent.get("roster"),
                agent.get("activity_skipped"),
                project.get("id"),
                project.get("label"),
                project.get("matched"),
                project.get("source"),
                task.get("id"),
                task.get("title"),
                task.get("status"),
                task.get("source"),
            )
            if self._sigs.get(sid) != sig:
                prev_activity = None
                prev_state = None
                if sid in self._sigs:
                    prev_sig = self._sigs[sid]
                    prev_state = prev_sig[0]
                    if prev_sig[1] is not None:
                        prev_activity = {"kind": prev_sig[1], "text": prev_sig[2] or ""}
                self._rev += 1
                rev = self._rev
                self._changes[rev] = {
                    "session_id": sid,
                    "prev_activity": prev_activity,
                    "prev_state": prev_state,
                }
                self._sigs[sid] = sig
                self._agent_revs[sid] = rev
            agent["rev"] = self._agent_revs.get(sid, 0)
        self._prune_history()

    def _prune_history(self) -> None:
        cutoff = max(0, self._rev - MAX_CHANGE_HISTORY)
        for rev in [key for key in self._changes if key <= cutoff]:
            self._changes.pop(rev, None)
        self._removed = [(rev, sid) for rev, sid in self._removed if rev > cutoff]
        # Clients asking for a revision older than the retained window need a reset.
        if self._change_floor < cutoff:
            self._change_floor = cutoff

    def _filtered(
        self,
        agents: list[dict[str, Any]],
        now_ms: int,
        window_hours: int,
        limit: int,
    ) -> list[dict[str, Any]]:
        """Apply the window + limit filters, keeping every ``roster`` node.

        Active nodes are always kept. Non-active nodes older than ``window_hours``
        are dropped, *except* roster nodes (latest session of each core agent id),
        which bypass both the window filter and the limit cap. Roster nodes that
        the limit would cut are appended after the normal selection (deduped by
        session id) in their existing order (active first, then most recent).
        Malformed cache entries (non-dict ``timestamps``, bad ints) are tolerated.
        """
        window_ms = int(window_hours) * 3600 * 1000
        max_items = max(0, int(limit))
        candidates: list[dict[str, Any]] = []
        roster_nodes: list[dict[str, Any]] = []
        for agent in agents:
            if not isinstance(agent, dict):
                continue
            is_roster = agent.get("roster") is True
            if is_roster:
                roster_nodes.append(agent)
            if agent.get("active") or is_roster:
                candidates.append(agent)
                continue
            timestamps = agent.get("timestamps")
            if not isinstance(timestamps, dict):
                timestamps = {}
            updated = timestamps.get("updated_ms")
            if isinstance(updated, bool):
                updated = None
            try:
                updated_ms = int(updated) if updated is not None else 0
            except (TypeError, ValueError, OverflowError):
                updated_ms = 0
            if updated_ms and window_ms > 0 and (now_ms - updated_ms) > window_ms:
                continue
            candidates.append(agent)
        kept = candidates[:max_items]
        kept_ids = {
            agent.get("session_id") or agent.get("id")
            for agent in kept
            if isinstance(agent.get("session_id") or agent.get("id"), str)
        }
        for agent in roster_nodes:
            key = agent.get("session_id") or agent.get("id")
            if isinstance(key, str) and key in kept_ids:
                continue
            if isinstance(key, str):
                kept_ids.add(key)
            kept.append(agent)
        return kept


# --- query validation -------------------------------------------------------


def parse_int_param(raw: Any, *, name: str, default: int, minimum: int, maximum: int) -> int:
    if raw is None or raw == "":
        return default
    try:
        value = int(str(raw))
    except ValueError:
        raise PluginError(400, f"invalid_{name}", message=f"{name} must be an integer") from None
    if not minimum <= value <= maximum:
        raise PluginError(
            400, f"invalid_{name}", message=f"{name} must be between {minimum} and {maximum}"
        )
    return value


def parse_since(raw: Any) -> int | None:
    if raw is None or raw == "":
        return None
    try:
        value = int(str(raw))
    except ValueError:
        raise PluginError(400, "invalid_since", message="since must be an integer revision") from None
    if value < 0:
        raise PluginError(400, "invalid_since", message="since must be >= 0")
    return value
