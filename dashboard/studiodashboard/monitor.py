"""Monitor — read-only local health snapshot for the dashboard.

Collects real local signals with tight timeouts and honest ``unavailable``
states:

* **services** — ``studio-alpha.service`` systemd state (fallback: local
  ``/api/health`` self-check), failed user units, recent journal lifecycle
  events, listening ports (expected vs unexpected).
* **server** — load average vs CPU count, memory/swap, disk ``/`` / ``/home`` /
  ``/tmp``, top CPU processes (long-running hogs flagged, including the known
  ``python3 -c "while True …"`` loop), OpenCode DB size + growth from the
  persisted history ring.
* **agents** — active/idle session counts from the read-only OpenCode API and
  bounded context-window checks (warn ≥ 60 %, critical ≥ 80 %).
* **records** — read-only ledger counts (active / waiting on owner / blocked),
  scratch (``work/.tmp``) entries + sizes, git worktrees for the managed
  checkouts.
* **surfaces** — optional short-timeout HTTP checks of the configured live site
  and appcast feed (``STUDIO_SITE_URL`` / ``STUDIO_APPCAST_URL``; cached 5 min;
  unset → no checks configured); GitHub CI is only shown when a cached value is
  available — no ``gh`` subprocess is spawned here.

The only write is the bounded, atomic ``data/monitor-last.json`` ring of recent
samples + last-known snapshot (at most every 30 s), so the panel can show
trends and survive restarts. Every section degrades independently; secrets
are redacted before anything is returned or persisted.
"""

from __future__ import annotations

import copy
import json
import os
import re
import shutil
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping

from . import ledger as ledger_mod
from .core import ApiResult, read_json, write_json_atomic

# --- public constants (also surfaced in the payload) ------------------------

MONITOR_SCHEMA = 1
MONITOR_CACHE_TTL = 15.0
HISTORY_RING = 60
HISTORY_WRITE_MIN_INTERVAL = 30.0
MONITOR_LAST_MAX_BYTES = 512 * 1024
SURFACES_TTL = 300.0
CONTEXT_WARN_PERCENT = 60.0
CONTEXT_CRIT_PERCENT = 80.0
LOAD_WARN_RATIO = 0.9
LOAD_BAD_RATIO = 1.5
DISK_WARN_PERCENT = 75.0
DISK_BAD_PERCENT = 90.0
TMP_WARN_PERCENT = 70.0
TMP_BAD_PERCENT = 90.0
MEM_WARN_PERCENT = 85.0
MEM_BAD_PERCENT = 95.0
SWAP_WARN_PERCENT = 50.0
SWAP_BAD_PERCENT = 85.0
HOG_CPU_PERCENT = 80.0
HOG_MIN_AGE_SECONDS = 600.0
HOG_BAD_AGE_SECONDS = 1800.0
DB_GROWTH_WARN_BYTES_PER_HOUR = 250 * 1024 * 1024
DB_GROWTH_BAD_BYTES_PER_HOUR = 1024 * 1024 * 1024
DB_GROWTH_MIN_SPAN_SECONDS = 30.0
LEDGER_STALE_HOURS = 24.0
LEDGER_READ_BYTES = 1024 * 1024
SCRATCH_WARN_BYTES = 2 * 1024 * 1024 * 1024
SCRATCH_STALE_HOURS = 48.0
SCRATCH_MAX_FILES = 1500
SCRATCH_MAX_DEPTH = 4
SCRATCH_TIME_BUDGET = 0.25
CONTEXT_MAX_SESSIONS = 6
CONTEXT_TIMEOUT = 2.5
SESSION_TIMEOUT = 4.0
ACTIVE_TIMEOUT = 3.0
COMMAND_TIMEOUT = 2.0
HTTP_TIMEOUT = 2.0
JOURNAL_EVENT_LIMIT = 8
TOP_PROCESS_LIMIT = 12
DASHBOARD_UNIT = "studio-alpha.service"
DASHBOARD_DEFAULT_PORT = 4320
OPENCODE_LOCAL_PORT = 49374
DASHBOARD_PORTS = (DASHBOARD_DEFAULT_PORT,)
JOURNAL_EVENT_RE = re.compile(
    r"(?i)(started|stopped|stopping|killed|failed|failed with result|scheduled restart|"
    r"deactivated|main process exited|consumed .* cpu time)"
)
LEDGER_PLACEHOLDERS = frozenset({"", "—", "–", "-", "--", "none", "none.", "n/a", "na", "id", "_none._"})
KNOWN_LOOP_RE = re.compile(r"(?i)(while\s+true|while\s+1\s*:)")
SHELL_LOOP_RE = re.compile(r"(?i)(python[0-9.]*\s+-c\s+.*while\s+(?:true|1))")


# --- state helpers ----------------------------------------------------------


def combine_states(states: list[str] | tuple[str, ...]) -> str:
    """Worst-state resolution: bad > warn > good; unavailable when nothing else."""
    values = [s for s in states if s in {"good", "warn", "bad", "unavailable"}]
    if "bad" in values:
        return "bad"
    if "warn" in values:
        return "warn"
    if "good" in values:
        return "good"
    return "unavailable" if values or not states else "unavailable"


def state_from_percent(percent: float | None, warn: float, bad: float) -> str:
    if percent is None:
        return "unavailable"
    if percent >= bad:
        return "bad"
    if percent >= warn:
        return "warn"
    return "good"


def eval_load(load1: float | None, cores: int | None) -> str:
    if load1 is None or not cores or cores <= 0:
        return "unavailable"
    ratio = load1 / cores
    if ratio > LOAD_BAD_RATIO:
        return "bad"
    if ratio > LOAD_WARN_RATIO:
        return "warn"
    return "good"


def eval_memory(percent: float | None) -> str:
    return state_from_percent(percent, MEM_WARN_PERCENT, MEM_BAD_PERCENT)


def eval_swap(percent: float | None) -> str:
    return state_from_percent(percent, SWAP_WARN_PERCENT, SWAP_BAD_PERCENT)


def eval_disk(key: str, percent: float | None) -> str:
    if key == "tmp":
        return state_from_percent(percent, TMP_WARN_PERCENT, TMP_BAD_PERCENT)
    return state_from_percent(percent, DISK_WARN_PERCENT, DISK_BAD_PERCENT)


def eval_context_percent(percent: float | None) -> str:
    if percent is None:
        return "unavailable"
    if percent >= CONTEXT_CRIT_PERCENT:
        return "bad"
    if percent >= CONTEXT_WARN_PERCENT:
        return "warn"
    return "good"


def eval_db_growth(bytes_per_hour: float | None) -> str:
    if bytes_per_hour is None:
        return "unavailable"
    if bytes_per_hour >= DB_GROWTH_BAD_BYTES_PER_HOUR:
        return "bad"
    if bytes_per_hour >= DB_GROWTH_WARN_BYTES_PER_HOUR:
        return "warn"
    return "good"


def is_known_cpu_loop(cmdline: Any) -> bool:
    text = str(cmdline or "")
    if not text:
        return False
    return bool(KNOWN_LOOP_RE.search(text) or SHELL_LOOP_RE.search(text))


def eval_hog(cpu_percent: float | None, age_seconds: float | None, cmdline: str = "") -> tuple[bool, str]:
    """Return ``(is_hog, state)`` for one process."""
    if cpu_percent is None or age_seconds is None:
        return False, "good"
    if cpu_percent < HOG_CPU_PERCENT or age_seconds < HOG_MIN_AGE_SECONDS:
        return False, "good"
    if is_known_cpu_loop(cmdline) or cpu_percent >= 95.0 or age_seconds >= HOG_BAD_AGE_SECONDS:
        return True, "bad"
    return True, "warn"


def eval_context_state(rows: list[dict[str, Any]], *, available: bool, errors: int, attempts: int) -> str:
    if not available:
        return "unavailable"
    states = [eval_context_percent(row.get("percent")) for row in rows]
    if states:
        return combine_states(states)
    if attempts > 0 and errors >= attempts:
        return "unavailable"
    return "good"


# --- parsers ----------------------------------------------------------------


def parse_loadavg(text: str) -> dict[str, Any]:
    parts = str(text or "").split()
    if len(parts) < 3:
        raise ValueError("loadavg needs at least three numbers")
    load1, load5, load15 = (float(parts[0]), float(parts[1]), float(parts[2]))
    runnable = None
    total_procs = None
    if len(parts) >= 4 and "/" in parts[3]:
        left, _, right = parts[3].partition("/")
        try:
            runnable, total_procs = int(left), int(right)
        except ValueError:
            runnable = total_procs = None
    return {
        "load1": round(load1, 2),
        "load5": round(load5, 2),
        "load15": round(load15, 2),
        "runnable": runnable,
        "total_processes": total_procs,
    }


def parse_meminfo(text: str) -> dict[str, Any]:
    raw: dict[str, int] = {}
    for line in str(text or "").splitlines():
        key, sep, rest = line.partition(":")
        if not sep:
            continue
        tokens = rest.split()
        if not tokens:
            continue
        try:
            raw[key.strip()] = int(tokens[0]) * 1024  # kB -> bytes
        except ValueError:
            continue
    total = raw.get("MemTotal")
    available = raw.get("MemAvailable")
    if available is None:
        available = raw.get("MemFree")
    if not total:
        raise ValueError("MemTotal missing")
    if available is None:
        raise ValueError("MemAvailable missing")
    used = max(0, total - available)
    used_percent = round(100.0 * used / total, 1) if total else None
    swap_total = raw.get("SwapTotal", 0)
    swap_free = raw.get("SwapFree", 0)
    swap_used = max(0, swap_total - swap_free)
    swap_percent = round(100.0 * swap_used / swap_total, 1) if swap_total > 0 else 0.0
    return {
        "total_bytes": total,
        "available_bytes": available,
        "used_bytes": used,
        "used_percent": used_percent,
        "swap_total_bytes": swap_total,
        "swap_free_bytes": swap_free,
        "swap_used_bytes": swap_used,
        "swap_used_percent": swap_percent,
    }


def parse_proc_stat(text: str) -> dict[str, Any] | None:
    """Parse ``/proc/<pid>/stat`` (safe with spaces/parens inside comm)."""
    raw = str(text or "")
    left = raw.find("(")
    right = raw.rfind(")")
    if left == -1 or right == -1 or right <= left:
        return None
    head = raw[:left].strip()
    try:
        pid = int(head)
    except ValueError:
        return None
    comm = raw[left + 1 : right]
    rest = raw[right + 1 :].split()
    if len(rest) < 20:
        return None
    try:
        # Field 3 is rest[0]; utime is field 14 -> rest[11]; stime 15 -> rest[12];
        # starttime is field 22 -> rest[19].
        return {
            "pid": pid,
            "comm": comm,
            "state": rest[0],
            "utime_ticks": int(rest[11]),
            "stime_ticks": int(rest[12]),
            "starttime_ticks": int(rest[19]),
        }
    except ValueError:
        return None


def process_elapsed(parsed: Mapping[str, Any], uptime_s: float, clk_tck: float = 100.0) -> float:
    start_s = float(parsed.get("starttime_ticks") or 0) / max(clk_tck, 1.0)
    return max(0.0, float(uptime_s) - start_s)


def process_cpu(
    parsed: Mapping[str, Any],
    *,
    uptime_s: float,
    clk_tck: float = 100.0,
    prev: tuple[int, float] | None = None,
    now_mono: float | None = None,
) -> dict[str, Any]:
    """Return lifetime + (when a previous sample exists) interval CPU usage."""
    ticks = int(parsed.get("utime_ticks") or 0) + int(parsed.get("stime_ticks") or 0)
    elapsed = process_elapsed(parsed, uptime_s, clk_tck)
    hz = max(clk_tck, 1.0)
    lifetime = (100.0 * (ticks / hz) / elapsed) if elapsed > 0.05 else 0.0
    cpu = lifetime
    if prev is not None and now_mono is not None:
        prev_ticks, prev_time = prev
        dt = now_mono - prev_time
        if dt > 0.2 and ticks >= prev_ticks:
            cpu = 100.0 * ((ticks - prev_ticks) / hz) / dt
    return {
        "cpu_percent": round(max(0.0, min(cpu, 100.0 * max(1.0, float(os.cpu_count() or 1)))), 1),
        "lifetime_cpu_percent": round(max(0.0, lifetime), 1),
        "elapsed_seconds": round(elapsed, 1),
    }


def parse_ss(text: str) -> list[dict[str, Any]]:
    """Parse ``ss -ltnp`` LISTEN rows into address/port/process entries."""
    entries: list[dict[str, Any]] = []
    for line in str(text or "").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("State"):
            continue
        parts = stripped.split()
        if len(parts) < 5 or parts[0].upper() != "LISTEN":
            continue
        local = parts[3]
        if ":" not in local:
            continue
        address, _, port_text = local.rpartition(":")
        try:
            port = int(port_text)
        except ValueError:
            continue
        address = address.strip()
        proc_blob = " ".join(parts[4:])
        name = None
        pid = None
        match = re.search(r'users:\(\("([^"]+)",pid=(\d+)', proc_blob)
        if match:
            name = match.group(1)
            try:
                pid = int(match.group(2))
            except ValueError:
                pid = None
        entries.append(
            {
                "address": address,
                "port": port,
                "process": name,
                "pid": pid,
                "loopback": is_loopback_address(address),
            }
        )
    return entries


def is_loopback_address(address: Any) -> bool:
    addr = str(address or "").strip().strip("[]").lower()
    if not addr:
        return False
    if addr in {"localhost", "::1", "0:0:0:0:0:0:0:1"}:
        return True
    if addr.startswith("127."):
        return True
    if addr.startswith("::ffff:127."):
        return True
    return False


def expected_port_label(
    port: int, address: str, *, dashboard_port: int | None = None, loopback: bool = False
) -> str | None:
    if port == 22:
        return "ssh"
    if port in DASHBOARD_PORTS or (dashboard_port and port == dashboard_port):
        return "dashboard"
    if port == OPENCODE_LOCAL_PORT:
        return "opencode local"
    if loopback or is_loopback_address(address):
        return "loopback local"
    return None


def classify_ports(
    entries: list[dict[str, Any]], *, dashboard_port: int | None = None
) -> list[dict[str, Any]]:
    """Mark listening ports expected/unexpected and dedupe v4/v6 duplicates."""
    seen: set[tuple[int, bool]] = set()
    result: list[dict[str, Any]] = []
    for entry in sorted(entries or [], key=lambda e: (int(e.get("port") or 0), str(e.get("address") or ""))):
        port = int(entry.get("port") or 0)
        loopback = bool(entry.get("loopback")) or is_loopback_address(entry.get("address"))
        key = (port, loopback)
        if key in seen:
            continue
        seen.add(key)
        label = expected_port_label(
            port, str(entry.get("address") or ""), dashboard_port=dashboard_port, loopback=loopback
        )
        result.append(
            {
                "address": str(entry.get("address") or ""),
                "port": port,
                "process": entry.get("process"),
                "pid": entry.get("pid"),
                "loopback": loopback,
                "expected": label is not None,
                "label": label,
            }
        )
    return result


def parse_systemctl_show(text: str) -> dict[str, str]:
    values: dict[str, str] = {}
    for line in str(text or "").splitlines():
        key, sep, value = line.partition("=")
        if sep:
            values[key.strip()] = value.strip()
    return values


def parse_failed_units(text: str) -> list[dict[str, Any]]:
    units: list[dict[str, Any]] = []
    for raw in str(text or "").splitlines():
        line = raw.strip().lstrip("●").strip()
        if not line or "loaded units listed" in line.lower():
            continue
        parts = line.split(None, 4)
        unit = parts[0]
        if "." not in unit:
            continue
        load_state = parts[1] if len(parts) > 1 else ""
        active_state = parts[2] if len(parts) > 2 else ""
        sub_state = parts[3] if len(parts) > 3 else ""
        description = parts[4].strip() if len(parts) > 4 else ""
        kind = unit.rsplit(".", 1)[-1].lower()
        units.append(
            {
                "unit": unit,
                "kind": kind,
                "load_state": load_state,
                "active_state": active_state,
                "sub_state": sub_state,
                "description": description[:160],
            }
        )
    return units


def parse_journal_events(text: str, limit: int = JOURNAL_EVENT_LIMIT) -> list[dict[str, str]]:
    events: list[dict[str, str]] = []
    for line in str(text or "").splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if "systemd[" not in stripped and DASHBOARD_UNIT not in stripped:
            continue
        if not JOURNAL_EVENT_RE.search(stripped):
            continue
        ts = ""
        first = stripped.split(None, 1)[0]
        if re.match(r"^\d{4}-\d{2}-\d{2}T", first):
            ts = first
        message = stripped
        marker = "]: "
        idx = stripped.find(marker)
        if idx != -1:
            message = stripped[idx + len(marker) :]
        events.append({"ts": ts, "text": message[:180]})
    if len(events) > limit:
        events = events[-limit:]
    events.reverse()  # newest first for the panel
    return events


def parse_worktree_porcelain(text: str) -> list[dict[str, Any]]:
    blocks: list[dict[str, Any]] = []
    current: dict[str, Any] = {}

    def flush() -> None:
        nonlocal current
        if current.get("path"):
            blocks.append(current)
        current = {}

    for line in str(text or "").splitlines():
        stripped = line.strip()
        if not stripped:
            flush()
            continue
        if stripped == "bare":
            current["bare"] = True
            continue
        if stripped == "detached":
            current["detached"] = True
            continue
        key, sep, value = line.partition(" ")
        if not sep:
            continue
        if key == "worktree":
            flush()
            current["path"] = value.strip()
        elif key == "branch":
            current["branch"] = value.strip().replace("refs/heads/", "")
        elif key == "bare":
            current["bare"] = True
        elif key == "detached":
            current["detached"] = True
    flush()
    result: list[dict[str, Any]] = []
    for index, block in enumerate(blocks):
        result.append(
            {
                "path": block.get("path"),
                "branch": block.get("branch"),
                "bare": bool(block.get("bare", False)),
                "detached": bool(block.get("detached", False)),
                "main": index == 0,
            }
        )
    return result


def parse_ledger_updated(value: Any) -> datetime | None:
    """Parse the leading UTC timestamp of the ledger's ``Last updated:`` line."""
    match = re.match(r"^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?", str(value or "").strip())
    if not match:
        return None
    try:
        return datetime.strptime(
            f"{match.group(1)} {match.group(2)}:{match.group(3) or '00'}", "%Y-%m-%d %H:%M:%S"
        ).replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def ledger_counts(markdown: str) -> dict[str, Any]:
    active = ledger_mod.parse_active_tasks(markdown)
    waiting = ledger_mod.parse_waiting_on_owner(markdown)
    blocked_rows = ledger_mod.parse_table(ledger_mod.section_lines(markdown, "Blocked"))
    blocked = 0
    for row in blocked_rows:
        ident = ledger_mod.clean_cell(row.get("id", "")).strip().lower()
        task = ledger_mod.clean_cell(row.get("task", "")).strip().lower()
        if ident in LEDGER_PLACEHOLDERS and task in LEDGER_PLACEHOLDERS:
            continue
        blocked += 1
    return {
        "active_count": len(active),
        "waiting_count": len(waiting),
        "blocked_count": blocked,
        "updated_raw": ledger_mod.last_updated(markdown),
    }


# --- collector primitives ---------------------------------------------------


def _utc_now(now: float | None = None) -> str:
    stamp = time.time() if now is None else now
    return datetime.fromtimestamp(stamp, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _iso_from_ms(value: Any) -> str | None:
    try:
        ms = int(value)
    except (TypeError, ValueError):
        return None
    if ms <= 0:
        return None
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _read_text(path: Path, *, limit: int = 256 * 1024) -> str:
    with open(path, "rb") as fh:
        raw = fh.read(limit + 1)
    if len(raw) > limit:
        raw = raw[:limit]
    return raw.decode("utf-8", errors="replace")


def probe_http_url(url: str, *, timeout: float = HTTP_TIMEOUT) -> dict[str, Any]:
    """Short-timeout HTTP check (HEAD). Never raises."""
    request = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "dashboard-monitor/1"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status = int(getattr(response, "status", None) or response.getcode() or 0)
            return {"ok": 200 <= status < 400, "status_code": status, "error": None if 200 <= status < 400 else f"HTTP {status}"}
    except urllib.error.HTTPError as exc:
        return {"ok": False, "status_code": int(exc.code), "error": f"HTTP {exc.code}"}
    except Exception as exc:  # noqa: BLE001 - optional network probe degrades honestly
        return {"ok": False, "status_code": None, "error": str(exc)[:160]}


def probe_health_self(port: int, *, timeout: float = 1.0) -> dict[str, Any]:
    """Local ``/api/health`` self-check used when systemd state is unavailable."""
    url = f"http://127.0.0.1:{int(port)}/api/health"
    request = urllib.request.Request(url, method="GET", headers={"Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status = int(getattr(response, "status", None) or response.getcode() or 0)
            body = response.read(4096).decode("utf-8", errors="replace")
            ok = 200 <= status < 400 and '"ok": true' in body.lower().replace("'", '"')
            return {"available": True, "ok": ok, "status_code": status, "error": None if ok else "health check not ok"}
    except urllib.error.HTTPError as exc:
        return {"available": True, "ok": False, "status_code": int(exc.code), "error": f"HTTP {exc.code}"}
    except Exception as exc:  # noqa: BLE001
        return {"available": True, "ok": False, "status_code": None, "error": str(exc)[:120]}


def scan_processes(
    proc_root: Path,
    *,
    uptime_s: float,
    clk_tck: float = 100.0,
    prev: Mapping[int, tuple[int, float]] | None = None,
    now_mono: float | None = None,
) -> tuple[list[dict[str, Any]], dict[int, tuple[int, float]]]:
    """Read /proc/<pid>/stat + cmdline for numeric pid dirs (bounded, ignores races)."""
    entries: list[dict[str, Any]] = []
    new_prev: dict[int, tuple[int, float]] = {}
    try:
        children = sorted(p for p in proc_root.iterdir() if p.name.isdigit())
    except OSError:
        return [], {}
    for child in children:
        try:
            parsed = parse_proc_stat((child / "stat").read_text(encoding="utf-8", errors="replace"))
        except OSError:
            continue
        if not parsed:
            continue
        pid = int(parsed["pid"])
        try:
            cmdline = (child / "cmdline").read_bytes().replace(b"\x00", b" ").decode("utf-8", errors="replace").strip()
        except OSError:
            cmdline = ""
        cpu = process_cpu(
            parsed,
            uptime_s=uptime_s,
            clk_tck=clk_tck,
            prev=(prev or {}).get(pid),
            now_mono=now_mono,
        )
        ticks = int(parsed["utime_ticks"]) + int(parsed["stime_ticks"])
        new_prev[pid] = (ticks, float(now_mono or 0.0))
        command = re.sub(r"\s+", " ", cmdline)[:180]
        name = str(parsed.get("comm") or "").strip() or (Path(command.split(" ")[0]).name if command else f"pid {pid}")
        hog, hog_state = eval_hog(cpu["cpu_percent"], cpu["elapsed_seconds"], command)
        entries.append(
            {
                "pid": pid,
                "name": name[:64],
                "cpu_percent": cpu["cpu_percent"],
                "lifetime_cpu_percent": cpu["lifetime_cpu_percent"],
                "elapsed_seconds": cpu["elapsed_seconds"],
                "command": command,
                "known_loop": is_known_cpu_loop(command),
                "hog": hog,
                "hog_state": hog_state,
            }
        )
    return entries, new_prev


def scan_scratch(root: Path, *, now: float | None = None) -> dict[str, Any]:
    """Bounded recursive sizes for immediate entries under ``work/.tmp``."""
    stamp = time.time() if now is None else now
    result: dict[str, Any] = {
        "available": True, "error": None, "entries": [], "truncated": False,
        "total_bytes": 0, "count": 0, "stale_count": 0,
    }
    try:
        if not root.is_dir():
            return result
        children = sorted(root.iterdir(), key=lambda p: p.name.lower())
    except OSError as exc:
        return {
            "available": False, "error": str(exc)[:160], "entries": [], "truncated": False,
            "total_bytes": 0, "count": 0, "stale_count": 0,
        }

    started = time.monotonic()
    files_seen = 0
    truncated = False

    def measure(path: Path, depth: int) -> int:
        nonlocal files_seen, truncated
        if files_seen >= SCRATCH_MAX_FILES or (time.monotonic() - started) > SCRATCH_TIME_BUDGET:
            truncated = True
            return 0
        try:
            st = path.lstat()
        except OSError:
            return 0
        if path.is_symlink():
            return 0
        if path.is_dir():
            if depth >= SCRATCH_MAX_DEPTH:
                truncated = True
                return 0
            total = 0
            try:
                for sub in path.iterdir():
                    total += measure(sub, depth + 1)
            except OSError:
                return total
            return total
        files_seen += 1
        return int(st.st_size)

    for child in children[:40]:
        if child.is_symlink():
            continue
        try:
            st = child.lstat()
        except OSError:
            continue
        size = measure(child, 0)
        age = max(0.0, stamp - st.st_mtime)
        result["entries"].append(
            {
                "name": child.name[:80],
                "is_dir": child.is_dir(),
                "size_bytes": size,
                "modified_age_seconds": round(age, 1),
                "stale": age > SCRATCH_STALE_HOURS * 3600,
            }
        )
    if len(children) > 40:
        truncated = True
    result["entries"].sort(key=lambda e: (-int(e["size_bytes"]), str(e["name"])))
    result["truncated"] = truncated
    result["total_bytes"] = sum(int(e["size_bytes"]) for e in result["entries"])
    result["count"] = len(result["entries"])
    result["stale_count"] = sum(1 for e in result["entries"] if e["stale"])
    return result


# --- service ---------------------------------------------------------------


def surface_targets(settings: Any) -> tuple[tuple[str, str, str], ...]:
    """Optional live-surface checks from the configured site/appcast URLs (unset → none)."""
    targets: list[tuple[str, str, str]] = []
    for ident, label, attr in (
        ("site", "Website", "site_url"),
        ("appcast", "Appcast feed", "appcast_url"),
    ):
        url = getattr(settings, attr, "") if settings is not None else ""
        if isinstance(url, str) and url.strip():
            targets.append((ident, label, url.strip()))
    return tuple(targets)


class MonitorService:
    """Collects, caches and persists the Monitor snapshot (read-only)."""

    def __init__(
        self,
        services: Any,
        *,
        clock: Callable[[], float] = time.time,
        monotonic: Callable[[], float] = time.monotonic,
        run_command: Callable[..., Any] | None = None,
        http_probe: Callable[[str], dict[str, Any]] | None = None,
        health_probe: Callable[[int], dict[str, Any]] | None = None,
        proc_root: Path | str = "/proc",
        history_path: Path | str | None = None,
        db_path: Path | str | None = None,
        surfaces_enabled: bool = True,
    ) -> None:
        self.services = services
        self._clock = clock
        self._mono = monotonic
        self._run_override = run_command
        self._http_probe = http_probe or (lambda url: probe_http_url(url, timeout=HTTP_TIMEOUT))
        self._health_probe = health_probe
        self._proc_root = Path(proc_root)
        self._history_path_override = Path(history_path) if history_path is not None else None
        self._db_path = Path(db_path) if db_path is not None else (Path.home() / ".local/share/opencode/opencode.db")
        self._surfaces_enabled = surfaces_enabled
        self._lock = threading.RLock()
        self._collect_lock = threading.Lock()
        self._cache: dict[str, Any] | None = None
        self._cache_at: float | None = None
        self._history: list[dict[str, Any]] = []
        self._history_loaded = False
        self._last_write_at: float | None = None
        self._stored_snapshot: dict[str, Any] | None = None
        self._proc_prev: dict[int, tuple[int, float]] = {}
        self._surfaces_cache: dict[str, Any] | None = None
        self._surfaces_at: float | None = None
        self._disk_usage = shutil.disk_usage

    # --- helpers -----------------------------------------------------------

    def _redact(self, text: Any) -> str:
        raw = str(text or "")
        fn = getattr(self.services, "redact", None)
        if callable(fn):
            try:
                return fn(raw)
            except Exception:  # noqa: BLE001
                return raw
        return raw

    def _settings(self) -> Any:
        return getattr(self.services, "settings", None)

    def _history_path(self) -> Path | None:
        if self._history_path_override is not None:
            return self._history_path_override
        settings = self._settings()
        path = getattr(settings, "monitor_last_path", None) if settings is not None else None
        if isinstance(path, (str, Path)) and str(path):
            return Path(path)
        data_dir = getattr(settings, "data_dir", None) if settings is not None else None
        if isinstance(data_dir, (str, Path)) and str(data_dir):
            return Path(data_dir) / "monitor-last.json"
        return None

    def _run(self, argv: list[str], *, timeout: float = COMMAND_TIMEOUT, max_output: int = 128 * 1024) -> Any:
        if self._run_override is not None:
            return self._run_override(argv, timeout=timeout, max_output=max_output)
        runner = getattr(self.services, "run_command", None)
        if callable(runner):
            return runner(argv, timeout=timeout, max_output=max_output)
        from .core import run_command

        return run_command(argv, timeout=timeout, max_output=max_output)

    def _dashboard_port(self) -> int:
        settings = self._settings()
        port = getattr(settings, "port", 0) if settings is not None else 0
        try:
            port = int(port or 0)
        except (TypeError, ValueError):
            port = 0
        if port > 0:
            return port
        env_port = os.environ.get("PORT", "").strip()
        if env_port.isdigit() and int(env_port) > 0:
            return int(env_port)
        return DASHBOARD_DEFAULT_PORT

    # --- persisted history -------------------------------------------------

    def _load_history(self) -> None:
        if self._history_loaded:
            return
        self._history_loaded = True
        path = self._history_path()
        if path is None:
            return
        try:
            if not path.is_file() or path.stat().st_size > MONITOR_LAST_MAX_BYTES:
                return
        except OSError:
            return
        data = read_json(path, None)
        if not isinstance(data, dict) or data.get("schema") != MONITOR_SCHEMA:
            return
        ring = data.get("ring")
        if isinstance(ring, list):
            valid = [dict(s) for s in ring if isinstance(s, dict)][-HISTORY_RING:]
            self._history = valid
        snapshot = data.get("last_snapshot")
        if isinstance(snapshot, dict) and snapshot.get("schema", MONITOR_SCHEMA) == MONITOR_SCHEMA:
            self._stored_snapshot = snapshot

    def _write_history(self, payload: dict[str, Any], sample: dict[str, Any]) -> None:
        path = self._history_path()
        if path is None:
            return
        record = {
            "schema": MONITOR_SCHEMA,
            "generated_at": payload.get("generated_at"),
            "last_updated": payload.get("last_updated"),
            "ring": self._history,
            "last_snapshot": payload,
        }
        try:
            encoded = json.dumps(record, ensure_ascii=False) + "\n"
            if len(encoded.encode("utf-8")) > MONITOR_LAST_MAX_BYTES:
                return
            write_json_atomic(path, record)
        except (OSError, TypeError, ValueError):
            return

    # --- collection: services ----------------------------------------------

    def _collect_services(self) -> dict[str, Any]:
        argv_show = [
            "systemctl", "--user", "show", DASHBOARD_UNIT, "-p", "ActiveState", "-p", "SubState",
            "-p", "MainPID", "-p", "ExecMainStartTimestamp", "--no-pager",
        ]
        argv_failed = [
            "systemctl", "--user", "list-units", "--state=failed", "--no-legend", "--plain", "--no-pager",
        ]
        argv_journal = [
            "journalctl", "--user", "-u", DASHBOARD_UNIT, "--since", "-24 hours", "--no-pager",
            "-o", "short-iso", "-g",
            "Started|Stopped|Killed|Failed|restart|Deactivated|Main process exited",
        ]
        argv_ss = ["ss", "-ltnp"]
        results: dict[str, Any] = {}
        with ThreadPoolExecutor(max_workers=4, thread_name_prefix="mon-svc") as pool:
            futures = {
                "show": pool.submit(self._safe_run, argv_show),
                "failed": pool.submit(self._safe_run, argv_failed),
                "journal": pool.submit(self._safe_run, argv_journal),
                "ss": pool.submit(self._safe_run, argv_ss),
            }
            for key, future in futures.items():
                results[key] = future.result()

        # Dashboard unit.
        unit: dict[str, Any] = {
            "name": DASHBOARD_UNIT,
            "active": None,
            "active_state": None,
            "sub_state": None,
            "main_pid": None,
            "started_at": None,
            "source": "unavailable",
            "state": "unavailable",
            "error": None,
            "health": None,
        }
        show = results["show"]
        if getattr(show, "ok", False):
            parsed = parse_systemctl_show(getattr(show, "stdout", ""))
            active_state = (parsed.get("ActiveState") or "").strip().lower()
            if active_state:
                unit["active_state"] = active_state
                unit["sub_state"] = (parsed.get("SubState") or "").strip() or None
                pid_text = (parsed.get("MainPID") or "").strip()
                unit["main_pid"] = int(pid_text) if pid_text.isdigit() and int(pid_text) > 0 else None
                unit["started_at"] = (parsed.get("ExecMainStartTimestamp") or "").strip() or None
                unit["active"] = active_state == "active"
                unit["source"] = "systemctl"
                unit["state"] = "good" if unit["active"] else "bad"
        else:
            unit["error"] = self._redact(
                getattr(show, "error", None) or (getattr(show, "stderr", "") or "").strip()[:160] or "systemctl unavailable"
            )

        # Health self-check (always when the port is known; also the systemctl fallback).
        health = self._http_health()
        unit["health"] = health
        if unit["source"] == "unavailable":
            if health.get("available") and health.get("ok"):
                unit["active"] = True
                unit["source"] = "health"
                unit["state"] = "good"
                unit["error"] = None
            elif health.get("available"):
                unit["source"] = "health"
                unit["state"] = "bad"
                unit["active"] = False
                unit["error"] = health.get("error") or unit["error"]
        elif unit["state"] == "good" and health.get("available") and not health.get("ok"):
            unit["state"] = "warn"

        # Failed user units.
        failed: dict[str, Any] = {"available": False, "error": None, "units": [], "service_count": 0, "other_count": 0, "state": "unavailable"}
        failed_res = results["failed"]
        if getattr(failed_res, "ok", False):
            units = parse_failed_units(getattr(failed_res, "stdout", ""))
            for item in units:
                item["description"] = self._redact(item.get("description") or "")
            service_units = [u for u in units if u.get("kind") == "service"]
            other_units = [u for u in units if u.get("kind") != "service"]
            failed = {
                "available": True,
                "error": None,
                "units": units,
                "service_units": service_units,
                "other_units": other_units,
                "service_count": len(service_units),
                "other_count": len(other_units),
                "state": "bad" if service_units else "good",
            }
        else:
            failed["error"] = self._redact(
                getattr(failed_res, "error", None) or (getattr(failed_res, "stderr", "") or "").strip()[:160] or "failed-unit listing unavailable"
            )

        # Recent journal lifecycle events.
        events: dict[str, Any] = {"available": False, "error": None, "items": []}
        journal_res = results["journal"]
        if getattr(journal_res, "ok", False):
            items = parse_journal_events(getattr(journal_res, "stdout", ""))
            events = {
                "available": True,
                "error": None,
                "items": [{"ts": e.get("ts") or "", "text": self._redact(e.get("text") or "")} for e in items],
            }
        else:
            events["error"] = self._redact(
                getattr(journal_res, "error", None) or (getattr(journal_res, "stderr", "") or "").strip()[:160] or "journal unavailable"
            )

        # Listening ports.
        ports: dict[str, Any] = {
            "available": False,
            "error": None,
            "items": [],
            "expected_count": 0,
            "unexpected_count": 0,
            "state": "unavailable",
        }
        ss_res = results["ss"]
        if getattr(ss_res, "ok", False):
            items = classify_ports(parse_ss(getattr(ss_res, "stdout", "")), dashboard_port=self._dashboard_port())
            unexpected = [p for p in items if not p["expected"]]
            ports = {
                "available": True,
                "error": None,
                "items": items,
                "expected_count": len(items) - len(unexpected),
                "unexpected_count": len(unexpected),
                "state": "warn" if unexpected else "good",
            }
        else:
            ports["error"] = self._redact(
                getattr(ss_res, "error", None) or (getattr(ss_res, "stderr", "") or "").strip()[:160] or "ss unavailable"
            )

        notes: list[dict[str, str]] = []
        if failed.get("service_count"):
            notes.append({"level": "bad", "text": f"{failed['service_count']} failed user service unit(s)."})
        if failed.get("other_count"):
            notes.append({"level": "info", "text": f"{failed['other_count']} failed transient unit(s) (scopes/others) listed."})
        if not failed["available"]:
            notes.append({"level": "info", "text": f"Failed-unit listing unavailable: {failed['error']}."})
        if not events["available"]:
            notes.append({"level": "info", "text": f"Recent journal events unavailable: {events['error']}."})
        if not ports["available"]:
            notes.append({"level": "info", "text": f"Listening ports unavailable: {ports['error']}."})
        elif ports["unexpected_count"]:
            notes.append({"level": "warn", "text": f"{ports['unexpected_count']} unexpected listening port(s)."})
        section_notes(notes, unit, failed, ports)
        status = combine_states([unit["state"], failed["state"], ports["state"]])
        return {
            "status": status,
            "unit": unit,
            "failed": failed,
            "events": events,
            "ports": ports,
            "notes": notes,
        }

    def _safe_run(self, argv: list[str]) -> Any:
        try:
            return self._run(argv)
        except Exception as exc:  # noqa: BLE001 - collector degrades honestly

            class _Failed:
                ok = False
                stdout = ""
                stderr = ""
                error = str(exc)[:160]

            return _Failed()

    def _http_health(self) -> dict[str, Any]:
        port = getattr(self._settings(), "port", 0) if self._settings() is not None else 0
        try:
            port = int(port or 0)
        except (TypeError, ValueError):
            port = 0
        if port <= 0:
            return {"available": False, "ok": None, "status_code": None, "error": "server port unknown"}
        try:
            if self._health_probe is not None:
                result = self._health_probe(port)
            else:
                result = probe_health_self(port)
            return dict(result) if isinstance(result, dict) else {"available": False, "ok": None, "error": "bad health probe result"}
        except Exception as exc:  # noqa: BLE001
            return {"available": True, "ok": False, "status_code": None, "error": str(exc)[:120]}

    # --- collection: server ------------------------------------------------

    def _collect_server(self, history: list[dict[str, Any]], *, now_epoch: float) -> dict[str, Any]:
        # Load average vs cores.
        load_state: dict[str, Any] = {"available": False, "error": None, "state": "unavailable"}
        try:
            text = _read_text(self._proc_root / "loadavg", limit=4096)
            parsed = parse_loadavg(text)
            cores = os.cpu_count() or 1
            load_state = {
                "available": True,
                "error": None,
                "load1": parsed["load1"],
                "load5": parsed["load5"],
                "load15": parsed["load15"],
                "runnable": parsed.get("runnable"),
                "total_processes": parsed.get("total_processes"),
                "cores": cores,
                "ratio": round(parsed["load1"] / cores, 2) if cores else None,
                "state": eval_load(parsed["load1"], cores),
            }
        except Exception as exc:  # noqa: BLE001
            try:
                load1, load5, load15 = os.getloadavg()
                cores = os.cpu_count() or 1
                load_state = {
                    "available": True,
                    "error": None,
                    "load1": round(load1, 2),
                    "load5": round(load5, 2),
                    "load15": round(load15, 2),
                    "runnable": None,
                    "total_processes": None,
                    "cores": cores,
                    "ratio": round(load1 / cores, 2) if cores else None,
                    "state": eval_load(load1, cores),
                }
            except Exception:  # noqa: BLE001
                load_state["error"] = str(exc)[:160]

        # Memory + swap.
        memory: dict[str, Any] = {"available": False, "error": None, "state": "unavailable", "swap_state": "unavailable"}
        try:
            mem = parse_meminfo(_read_text(self._proc_root / "meminfo"))
            mem.update(
                {
                    "available": True,
                    "error": None,
                    "state": eval_memory(mem["used_percent"]),
                    "swap_state": eval_swap(mem["swap_used_percent"]),
                }
            )
            memory = mem
        except Exception as exc:  # noqa: BLE001
            memory["error"] = str(exc)[:160]

        # Disk usage.
        disks: list[dict[str, Any]] = []
        for key, path in (("root", "/"), ("home", "/home"), ("tmp", "/tmp")):
            entry: dict[str, Any] = {
                "key": key,
                "label": path,
                "path": path,
                "available": False,
                "error": None,
                "total_bytes": None,
                "used_bytes": None,
                "free_bytes": None,
                "used_percent": None,
                "state": "unavailable",
            }
            try:
                total, used, free = self._disk_usage(path)
                percent = round(100.0 * used / total, 1) if total else None
                entry.update(
                    {
                        "available": True,
                        "total_bytes": int(total),
                        "used_bytes": int(used),
                        "free_bytes": int(free),
                        "used_percent": percent,
                        "state": eval_disk(key, percent),
                    }
                )
            except Exception as exc:  # noqa: BLE001
                entry["error"] = str(exc)[:120]
            disks.append(entry)

        # Top processes + hogs.
        processes: dict[str, Any] = {
            "available": False,
            "error": None,
            "top": [],
            "hogs": [],
            "hog_count": 0,
            "state": "unavailable",
            "hog_state": "good",
        }
        try:
            uptime_s = float(_read_text(self._proc_root / "uptime", limit=4096).split()[0])
            now_mono = self._mono()
            all_entries, new_prev = scan_processes(
                self._proc_root,
                uptime_s=uptime_s,
                prev=self._proc_prev,
                now_mono=now_mono,
            )
            if all_entries or new_prev:
                self._proc_prev = new_prev
            for item in all_entries:
                item["command"] = self._redact(item.get("command"))
            top = sorted(all_entries, key=lambda e: (-float(e["cpu_percent"]), int(e["pid"])))[:TOP_PROCESS_LIMIT]
            hogs = [e for e in all_entries if e.get("hog")]
            hogs.sort(key=lambda e: (-float(e["cpu_percent"]), int(e["pid"])))
            hog_state = combine_states([e["hog_state"] for e in hogs]) if hogs else "good"
            processes = {
                "available": True,
                "error": None,
                "top": top,
                "hogs": hogs[:TOP_PROCESS_LIMIT],
                "hog_count": len(hogs),
                "state": "good",
                "hog_state": hog_state,
            }
        except Exception as exc:  # noqa: BLE001
            processes["error"] = str(exc)[:160]

        # OpenCode DB size + growth from the persisted ring.
        database: dict[str, Any] = {
            "available": False,
            "error": None,
            "path": str(self._db_path),
            "size_bytes": None,
            "wal_size_bytes": None,
            "growth_bytes": None,
            "growth_bytes_per_hour": None,
            "span_seconds": None,
            "state": "unavailable",
            "growth_state": "unavailable",
        }
        try:
            stat = self._db_path.stat()
            size = int(stat.st_size)
            wal = self._db_path.with_name(self._db_path.name + "-wal")
            wal_size = int(wal.stat().st_size) if wal.is_file() else None
            samples = [
                s for s in history
                if isinstance(s, dict) and isinstance(s.get("db_size"), (int, float)) and isinstance(s.get("epoch"), (int, float))
            ]
            growth = None
            per_hour = None
            span = None
            if samples:
                oldest = samples[0]
                span = float(now_epoch) - float(oldest["epoch"])
                if span >= DB_GROWTH_MIN_SPAN_SECONDS:
                    growth = size - int(oldest["db_size"])
                    per_hour = round(growth / span * 3600.0, 1)
            growth_state = eval_db_growth(None if per_hour is None else max(0.0, per_hour))
            database = {
                "available": True,
                "error": None,
                "path": str(self._db_path),
                "size_bytes": size,
                "wal_size_bytes": wal_size,
                "growth_bytes": growth,
                "growth_bytes_per_hour": per_hour,
                "span_seconds": round(span, 1) if span is not None else None,
                "state": growth_state if growth_state != "unavailable" else "good",
                "growth_state": growth_state,
            }
        except Exception as exc:  # noqa: BLE001
            database["error"] = str(exc)[:160]

        notes: list[dict[str, str]] = []
        if load_state.get("state") == "bad":
            notes.append({"level": "bad", "text": f"Load average {load_state.get('load1')} is above {LOAD_BAD_RATIO:g}× {load_state.get('cores')} cores."})
        elif load_state.get("state") == "warn":
            notes.append({"level": "warn", "text": f"Load average {load_state.get('load1')} is above {LOAD_WARN_RATIO:g}× {load_state.get('cores')} cores."})
        if memory.get("state") in {"warn", "bad"}:
            notes.append({"level": memory["state"], "text": f"Memory used {memory.get('used_percent')}%."})
        if memory.get("swap_state") in {"warn", "bad"}:
            notes.append({"level": memory["swap_state"], "text": f"Swap used {memory.get('swap_used_percent')}%."})
        for disk in disks:
            if disk["state"] in {"warn", "bad"}:
                notes.append({"level": disk["state"], "text": f"Disk {disk['label']} at {disk['used_percent']}% used."})
        if processes.get("hog_count"):
            worst = "bad" if processes.get("hog_state") == "bad" else "warn"
            notes.append({"level": worst, "text": f"{processes['hog_count']} long-running CPU hog(s) above {HOG_CPU_PERCENT:g}% for over {int(HOG_MIN_AGE_SECONDS / 60)} min."})
        if database.get("growth_state") in {"warn", "bad"}:
            notes.append({"level": database["growth_state"], "text": f"OpenCode database growing at {database.get('growth_bytes_per_hour')} bytes/hour."})
        if not database["available"]:
            notes.append({"level": "info", "text": f"OpenCode database size unavailable: {database['error']}."})
        status = combine_states(
            [
                load_state["state"],
                memory["state"],
                memory.get("swap_state", "unavailable"),
                *[d["state"] for d in disks],
                processes["hog_state"] if processes["available"] else "unavailable",
                database["state"],
            ]
        )
        return {
            "status": status,
            "load": load_state,
            "memory": memory,
            "disks": disks,
            "processes": processes,
            "top_processes": processes["top"],
            "hogs": processes["hogs"],
            "hog_state": processes["hog_state"],
            "database": database,
            "notes": notes,
        }

    # --- collection: agents / sessions -------------------------------------

    def _api_get(self, bridge: Any, path: str, *, params: dict[str, Any] | None = None, timeout: float = SESSION_TIMEOUT) -> Any:
        try:
            if params:
                return bridge.api("GET", path, params=params, timeout=timeout)
            return bridge.api("GET", path, timeout=timeout)
        except Exception as exc:  # noqa: BLE001
            return ApiResult(ok=False, error=str(exc)[:200])

    def _collect_agents(self) -> dict[str, Any]:
        bridge = getattr(self.services, "bridge", None)
        sessions: dict[str, Any] = {
            "available": False,
            "error": None,
            "list_ok": False,
            "active_source_ok": False,
            "returned": 0,
            "has_more": False,
            "active": None,
            "working": None,
            "blocked": None,
            "error_active": None,
            "idle": None,
            "error_count": 0,
            "latest_updated_at": None,
            "state": "unavailable",
        }
        raw_sessions: list[dict[str, Any]] = []
        active_map: dict[str, str] = {}
        if bridge is None:
            sessions["error"] = "OpenCode bridge unavailable"
        else:
            list_result = self._api_get(
                bridge, "/api/session", params={"limit": 100, "order": "desc"}, timeout=SESSION_TIMEOUT
            )
            if getattr(list_result, "ok", False) and isinstance(getattr(list_result, "data", None), dict):
                payload = list_result.data
                data = payload.get("data")
                if isinstance(data, list):
                    raw_sessions = [s for s in data if isinstance(s, dict)]
                    sessions["list_ok"] = True
                    cursor = payload.get("cursor")
                    sessions["has_more"] = bool(isinstance(cursor, dict) and cursor.get("next"))
                else:
                    sessions["error"] = "unexpected session list response from OpenCode"
            else:
                sessions["error"] = self._redact(getattr(list_result, "error", None) or "session list unavailable")

            active_result = self._api_get(bridge, "/api/session/active", timeout=ACTIVE_TIMEOUT)
            if getattr(active_result, "ok", False) and isinstance(getattr(active_result, "data", None), dict):
                active_data = active_result.data.get("data")
                if isinstance(active_data, dict):
                    for sid, entry in active_data.items():
                        if not isinstance(sid, str) or not sid:
                            continue
                        kind = "running"
                        if isinstance(entry, dict) and isinstance(entry.get("type"), str):
                            kind = entry["type"]
                        elif isinstance(entry, str):
                            kind = entry
                        active_map[sid] = kind.lower()
                    sessions["active_source_ok"] = True
                else:
                    sessions["error"] = sessions["error"] or "unexpected active sessions response from OpenCode"
            else:
                err = self._redact(getattr(active_result, "error", None) or "active sessions unavailable")
                sessions["error"] = sessions["error"] or err

        if sessions["list_ok"] or sessions["active_source_ok"]:
            listed = [
                s for s in raw_sessions
                if isinstance(s.get("id"), str) and not _session_archived(s)
            ]
            if sessions["list_ok"]:
                sessions["returned"] = len(listed)
                latest_ms = 0
                for s in listed:
                    timing = s.get("time") if isinstance(s, dict) and isinstance(s.get("time"), dict) else {}
                    updated = timing.get("updated") if isinstance(timing, dict) else None
                    if isinstance(updated, (int, float)) and updated > latest_ms:
                        latest_ms = int(updated)
                    outcome = s.get("outcome")
                    if isinstance(outcome, dict):
                        outcome = outcome.get("type") or outcome.get("status")
                    if isinstance(outcome, str) and outcome.lower() in {"failed", "error", "interrupted", "cancelled", "canceled", "aborted"}:
                        sessions["error_count"] += 1
                sessions["latest_updated_at"] = _iso_from_ms(latest_ms)
            if sessions["active_source_ok"]:
                kinds = list(active_map.values())
                sessions["active"] = len(active_map)
                sessions["working"] = sum(
                    1 for kind in kinds if kind in {"running", "busy", "working", "active"}
                )
                sessions["blocked"] = sum(
                    1 for kind in kinds if kind in {"blocked", "waiting", "awaiting", "permission"}
                )
                sessions["error_active"] = sum(
                    1 for kind in kinds if kind in {"error", "failed"}
                )
                if sessions["list_ok"]:
                    active_ids = set(active_map)
                    sessions["idle"] = sum(1 for s in listed if s.get("id") not in active_ids)
            if sessions["list_ok"] and sessions["active_source_ok"]:
                sessions["state"] = "good"
            else:
                sessions["state"] = "warn"
            sessions["available"] = True

        context = self._collect_context(
            bridge, raw_sessions, active_map, api_ok=sessions["list_ok"] or sessions["active_source_ok"]
        )
        notes: list[dict[str, str]] = []
        if not sessions["available"]:
            notes.append({"level": "warn", "text": f"Session counts unavailable: {sessions['error'] or 'OpenCode API unavailable'}."})
        elif sessions["state"] == "warn":
            notes.append({"level": "warn", "text": f"Session counts partial: {sessions['error'] or 'one source unavailable'}."})
        if context["state"] == "unavailable":
            notes.append({"level": "warn", "text": f"Context usage unavailable: {context.get('error') or 'no session context returned'}."})
        elif context["state"] in {"warn", "bad"}:
            notes.append(
                {
                    "level": context["state"],
                    "text": f"{context['warnings']} session(s) at or above {int(CONTEXT_WARN_PERCENT)}% context "
                    f"({context['critical']} at or above {int(CONTEXT_CRIT_PERCENT)}%).",
                }
            )
        section_states = [sessions["state"]]
        section_states.append("warn" if context["state"] == "unavailable" else context["state"])
        status = combine_states(section_states)
        return {
            "status": status,
            "sessions": sessions,
            "context": context,
            "notes": notes,
        }

    def _collect_context(
        self,
        bridge: Any,
        raw_sessions: list[dict[str, Any]],
        active_map: Mapping[str, str],
        *,
        api_ok: bool = True,
    ) -> dict[str, Any]:
        context: dict[str, Any] = {
            "available": False,
            "error": None,
            "warn_percent": CONTEXT_WARN_PERCENT,
            "crit_percent": CONTEXT_CRIT_PERCENT,
            "checked": 0,
            "errors": 0,
            "sessions": [],
            "max_percent": None,
            "warnings": 0,
            "critical": 0,
            "state": "unavailable",
        }
        if bridge is None:
            context["error"] = "OpenCode bridge unavailable"
            return context
        ordered: list[dict[str, Any]] = []
        seen: set[str] = set()
        by_id = {s["id"]: s for s in raw_sessions if isinstance(s.get("id"), str)}
        for sid in active_map:
            if sid not in seen:
                seen.add(sid)
                ordered.append(by_id.get(sid) or {"id": sid})
        for session in raw_sessions:
            sid = session.get("id")
            if not isinstance(sid, str) or sid in seen or _session_archived(session):
                continue
            seen.add(sid)
            ordered.append(session)
            if len(ordered) >= CONTEXT_MAX_SESSIONS:
                break
        chosen = ordered[:CONTEXT_MAX_SESSIONS]
        if not chosen:
            if api_ok:
                context.update({"available": True, "state": "good"})
            else:
                context["error"] = "OpenCode API unavailable"
            return context

        def fetch(session: dict[str, Any]):
            sid = session["id"]
            result = self._api_get(
                bridge, f"/api/experimental/session/{sid}/context/usage", timeout=CONTEXT_TIMEOUT
            )
            return session, result

        results: list[tuple[dict[str, Any], Any]] = []
        workers = min(3, len(chosen))
        if workers > 1:
            with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="mon-ctx") as pool:
                results = list(pool.map(fetch, chosen))
        else:
            results = [fetch(chosen[0])]

        rows: list[dict[str, Any]] = []
        errors = 0
        first_error: str | None = None
        for session, result in results:
            if not getattr(result, "ok", False) or not isinstance(getattr(result, "data", None), dict):
                errors += 1
                if first_error is None:
                    first_error = self._redact(getattr(result, "error", None) or "context usage unavailable")
                continue
            data = result.data.get("data") if isinstance(result.data.get("data"), dict) else result.data
            window = data.get("window") if isinstance(data, dict) else None
            if not isinstance(window, dict):
                errors += 1
                if first_error is None:
                    first_error = "unexpected context usage response"
                continue
            try:
                limit = float(window.get("limit") or 0)
                trigger = float(window.get("compactionTrigger") or 0)
                total = float(data.get("estimatedTotal") or window.get("measured") or 0)
            except (TypeError, ValueError):
                errors += 1
                continue
            if limit <= 0:
                errors += 1
                continue
            percent = round(total / limit * 100.0, 1)
            sid = session.get("id")
            title_raw = session.get("title") if isinstance(session, dict) else None
            title = self._redact(title_raw)[:80] if isinstance(title_raw, str) and title_raw.strip() else "(untitled)"
            status = (
                "compact" if percent >= CONTEXT_CRIT_PERCENT
                else "plan" if percent >= CONTEXT_WARN_PERCENT
                else "ok"
            )
            rows.append(
                {
                    "id": sid,
                    "title": title,
                    "active": sid in active_map,
                    "total": int(total),
                    "limit": int(limit),
                    "trigger": int(trigger),
                    "percent": percent,
                    "compacted": bool(data.get("compacted")),
                    "compaction_count": int(data.get("compactionCount") or 0),
                    "status": status,
                }
            )
        rows.sort(key=lambda r: (-float(r["percent"]), str(r["id"])))
        context["checked"] = len(rows)
        context["errors"] = errors
        context["sessions"] = rows
        if rows:
            context["available"] = True
            context["max_percent"] = max(float(r["percent"]) for r in rows)
            context["warnings"] = sum(1 for r in rows if r["percent"] >= CONTEXT_WARN_PERCENT)
            context["critical"] = sum(1 for r in rows if r["percent"] >= CONTEXT_CRIT_PERCENT)
            context["error"] = f"{errors} check(s) failed" if errors else None
        else:
            context["error"] = first_error or "no session context returned"
        context["state"] = eval_context_state(rows, available=context["available"], errors=errors, attempts=len(results))
        return context

    # --- collection: records -----------------------------------------------

    def _collect_records(self, *, now_epoch: float) -> dict[str, Any]:
        settings = self._settings()
        studio_dir = Path(getattr(settings, "studio_dir", "/nonexistent")) if settings is not None else Path("/nonexistent")

        # Ledger (read-only, bounded).
        ledger_path = studio_dir / "work" / "ledger.md"
        ledger: dict[str, Any] = {
            "available": False,
            "error": None,
            "path": str(ledger_path),
            "last_updated": None,
            "stale": False,
            "age_hours": None,
            "active_count": 0,
            "waiting_count": 0,
            "blocked_count": 0,
            "state": "unavailable",
        }
        try:
            if not ledger_path.is_file():
                ledger["error"] = "ledger not found"
            else:
                size = ledger_path.stat().st_size
                if size > LEDGER_READ_BYTES:
                    ledger["error"] = "ledger too large"
                else:
                    markdown = ledger_path.read_text(encoding="utf-8", errors="replace")
                    counts = ledger_counts(markdown)
                    updated_raw = counts.pop("updated_raw")
                    parsed_ts = parse_ledger_updated(updated_raw)
                    age_hours = None
                    if parsed_ts is not None:
                        age_hours = round(max(0.0, now_epoch - parsed_ts.timestamp()) / 3600.0, 1)
                    stale = bool(age_hours is not None and age_hours > LEDGER_STALE_HOURS)
                    ledger.update(
                        {
                            "available": True,
                            "error": None,
                            "last_updated": self._redact(updated_raw)[:160] if updated_raw else None,
                            "stale": stale,
                            "age_hours": age_hours,
                            "active_count": counts["active_count"],
                            "waiting_count": counts["waiting_count"],
                            "blocked_count": counts["blocked_count"],
                            "state": "warn" if (stale or counts["waiting_count"] > 0 or counts["blocked_count"] > 0) else "good",
                        }
                    )
        except Exception as exc:  # noqa: BLE001
            ledger["error"] = str(exc)[:160]

        # Scratch entries under work/.tmp.
        scratch_path = studio_dir / "work" / ".tmp"
        scratch_raw = scan_scratch(scratch_path, now=now_epoch)
        scratch_entries = []
        for entry in scratch_raw.get("entries", []):
            item = dict(entry)
            item["name"] = self._redact(item.get("name"))[:80]
            scratch_entries.append(item)
        scratch = {
            "available": scratch_raw.get("available", False),
            "error": scratch_raw.get("error"),
            "path": str(scratch_path),
            "count": len(scratch_entries),
            "total_bytes": sum(int(e.get("size_bytes") or 0) for e in scratch_entries),
            "stale_count": sum(1 for e in scratch_entries if e.get("stale")),
            "truncated": bool(scratch_raw.get("truncated")),
            "entries": scratch_entries,
            "state": "unavailable",
        }
        if scratch["available"]:
            scratch["state"] = (
                "warn" if (scratch["stale_count"] or scratch["total_bytes"] > SCRATCH_WARN_BYTES) else "good"
            )

        # Worktrees for managed checkouts (bounded, short timeouts).
        repos: list[tuple[str, Path | None]] = [("workspace", studio_dir)]
        release_dir = getattr(settings, "release_dir", None) if settings is not None else None
        if isinstance(release_dir, (str, Path)) and str(release_dir):
            repos.append(("release", Path(release_dir)))
        repos.append(("dashboard", Path(__file__).resolve().parent.parent))
        worktree_repos: list[dict[str, Any]] = []
        for name, repo_path in repos:
            entry: dict[str, Any] = {
                "name": name,
                "path": str(repo_path) if repo_path else "",
                "available": False,
                "error": None,
                "worktrees": [],
                "count": 0,
                "additional_count": 0,
            }
            if repo_path is None or not repo_path.is_dir():
                entry["error"] = "path not found"
            else:
                res = self._safe_run(["git", "-C", str(repo_path), "worktree", "list", "--porcelain"])
                if getattr(res, "ok", False):
                    trees = parse_worktree_porcelain(getattr(res, "stdout", ""))
                    entry.update(
                        {
                            "available": True,
                            "worktrees": trees,
                            "count": len(trees),
                            "additional_count": max(0, len(trees) - 1),
                        }
                    )
                else:
                    entry["error"] = self._redact(
                        getattr(res, "error", None) or (getattr(res, "stderr", "") or "").strip()[:120] or "git worktree list failed"
                    )
            worktree_repos.append(entry)
        worktrees_available = any(r["available"] for r in worktree_repos)
        worktrees = {
            "available": worktrees_available,
            "error": None if worktrees_available else "worktrees unavailable",
            "repos": worktree_repos,
            "total_additional": sum(r.get("additional_count", 0) for r in worktree_repos if r["available"]),
            "state": "good" if worktrees_available else "unavailable",
        }

        notes: list[dict[str, str]] = []
        if not ledger["available"]:
            notes.append({"level": "warn", "text": f"Ledger unavailable: {ledger['error']}."})
        else:
            if ledger["waiting_count"]:
                notes.append({"level": "warn", "text": f"{ledger['waiting_count']} item(s) waiting on owner."})
            if ledger["blocked_count"]:
                notes.append({"level": "warn", "text": f"{ledger['blocked_count']} blocked item(s)."})
            if ledger["stale"]:
                notes.append({"level": "warn", "text": f"Ledger last updated {ledger['age_hours']}h ago."})
        if scratch["available"] and scratch["stale_count"]:
            notes.append({"level": "warn", "text": f"{scratch['stale_count']} stale scratch entr(y/ies) in work/.tmp."})
        if scratch["available"] and scratch["total_bytes"] > SCRATCH_WARN_BYTES:
            notes.append({"level": "warn", "text": f"Scratch total {scratch['total_bytes']} bytes."})
        if not scratch["available"]:
            notes.append({"level": "info", "text": f"Scratch listing unavailable: {scratch['error']}."})
        if not worktrees_available:
            notes.append({"level": "info", "text": "Worktree listing unavailable."})
        status = combine_states(
            [
                "warn" if not ledger["available"] else ledger["state"],
                scratch["state"],
            ]
        )
        return {
            "status": status,
            "ledger": ledger,
            "scratch": scratch,
            "worktrees": worktrees,
            "notes": notes,
        }

    # --- collection: live surfaces -----------------------------------------

    def _collect_surfaces(self, *, refresh: bool = False) -> dict[str, Any]:
        now_mono = self._mono()
        if (
            not refresh
            and self._surfaces_cache is not None
            and self._surfaces_at is not None
            and (now_mono - self._surfaces_at) < SURFACES_TTL
        ):
            payload = copy.deepcopy(self._surfaces_cache)
            payload["cached"] = True
            return payload
        if not self._surfaces_enabled:
            return {
                "status": "unavailable",
                "checks": [],
                "checked_at": None,
                "cached": False,
                "error": "surfaces checks disabled",
                "github": {"available": False, "state": "unavailable", "note": "GitHub CI status not read (optional)."},
                "notes": [],
            }
        targets = surface_targets(self._settings())
        if not targets:
            return {
                "status": "unavailable",
                "checks": [],
                "checked_at": None,
                "cached": False,
                "error": "no live surfaces configured",
                "github": {"available": False, "state": "unavailable", "note": "GitHub CI status not read (optional)."},
                "notes": [{"level": "info", "text": "Live surface checks not configured (STUDIO_SITE_URL / STUDIO_APPCAST_URL)."}],
            }

        def probe(target: tuple[str, str, str]) -> tuple[tuple[str, str, str], dict[str, Any]]:
            ident, label, url = target
            try:
                raw = self._http_probe(url)
                if not isinstance(raw, dict):
                    raw = {"ok": False, "status_code": None, "error": "bad probe result"}
            except Exception as exc:  # noqa: BLE001
                raw = {"ok": False, "status_code": None, "error": str(exc)[:160]}
            return target, raw

        with ThreadPoolExecutor(max_workers=max(1, len(targets)), thread_name_prefix="mon-http") as pool:
            results = list(pool.map(probe, targets))
        checks: list[dict[str, Any]] = []
        for (ident, label, url), raw in results:
            ok = bool(raw.get("ok"))
            status_code = raw.get("status_code")
            if ok:
                state = "good"
                note = f"HTTP {status_code}" if status_code else "ok"
            elif isinstance(status_code, int) and status_code >= 400:
                state = "warn"
                note = f"HTTP {status_code}"
            else:
                state = "unavailable"
                note = str(raw.get("error") or "unreachable")[:120]
            checks.append(
                {
                    "id": ident,
                    "label": label,
                    "url": url,
                    "ok": ok,
                    "http_status": status_code if isinstance(status_code, int) else None,
                    "state": state,
                    "note": note,
                }
            )
        github = {
            "available": False,
            "state": "unavailable",
            "note": "GitHub CI status not read (optional; no cached value).",
        }
        states = [c["state"] for c in checks]
        status = combine_states(states)
        notes: list[dict[str, str]] = []
        for check in checks:
            if check["state"] in {"warn", "bad"}:
                notes.append({"level": check["state"], "text": f"{check['label']}: {check['note']}."})
            elif check["state"] == "unavailable":
                notes.append({"level": "info", "text": f"{check['label']} check unavailable: {check['note']}."})
        payload = {
            "status": status,
            "checks": checks,
            "checked_at": _utc_now(self._clock()),
            "cached": False,
            "error": None,
            "github": github,
            "notes": notes,
        }
        self._surfaces_cache = copy.deepcopy(payload)
        self._surfaces_at = now_mono
        return payload

    # --- assemble ----------------------------------------------------------

    def _sample(self, payload: dict[str, Any], *, now_epoch: float) -> dict[str, Any]:
        sections = payload["sections"]
        server = sections.get("server") or {}
        load = server.get("load") or {}
        memory = server.get("memory") or {}
        disks = {d["key"]: d for d in (server.get("disks") or []) if isinstance(d, dict)}
        database = server.get("database") or {}
        agents = sections.get("agents") or {}
        sessions = agents.get("sessions") or {}
        context = agents.get("context") or {}
        services = sections.get("services") or {}
        return {
            "ts": payload.get("generated_at"),
            "epoch": int(now_epoch),
            "overall": payload.get("status"),
            "load1": load.get("load1"),
            "load5": load.get("load5"),
            "load15": load.get("load15"),
            "cores": load.get("cores"),
            "mem_used_pct": memory.get("used_percent"),
            "swap_used_pct": memory.get("swap_used_percent"),
            "disk_root_pct": (disks.get("root") or {}).get("used_percent"),
            "disk_home_pct": (disks.get("home") or {}).get("used_percent"),
            "disk_tmp_pct": (disks.get("tmp") or {}).get("used_percent"),
            "db_size": database.get("size_bytes"),
            "active_sessions": sessions.get("active"),
            "context_max": context.get("max_percent"),
            "failed_services": (services.get("failed") or {}).get("service_count"),
            "hogs": server.get("processes", {}).get("hog_count") if isinstance(server.get("processes"), dict) else None,
        }

    def _collect(self, *, refresh: bool) -> dict[str, Any]:
        self._load_history()
        now_epoch = self._clock()
        now_iso = _utc_now(now_epoch)

        services_section = self._collect_services()
        server_section = self._collect_server(self._history, now_epoch=now_epoch)
        agents_section = self._collect_agents()
        records_section = self._collect_records(now_epoch=now_epoch)
        surfaces_section = self._collect_surfaces(refresh=refresh)

        sections: dict[str, Any] = {
            "services": services_section,
            "server": server_section,
            "agents": agents_section,
            "records": records_section,
            "surfaces": surfaces_section,
        }
        overall = combine_states([s.get("status", "unavailable") for s in sections.values()])
        payload: dict[str, Any] = {
            "ok": True,
            "schema": MONITOR_SCHEMA,
            "generated_at": now_iso,
            "last_updated": now_iso,
            "available": True,
            "stale": False,
            "status": overall,
            "error": None,
            "poll": {"interval_ms": 20000, "cache_ttl_seconds": MONITOR_CACHE_TTL},
            "thresholds": {
                "load_warn_ratio": LOAD_WARN_RATIO,
                "load_bad_ratio": LOAD_BAD_RATIO,
                "disk_warn_percent": DISK_WARN_PERCENT,
                "disk_bad_percent": DISK_BAD_PERCENT,
                "tmp_warn_percent": TMP_WARN_PERCENT,
                "tmp_bad_percent": TMP_BAD_PERCENT,
                "mem_warn_percent": MEM_WARN_PERCENT,
                "mem_bad_percent": MEM_BAD_PERCENT,
                "swap_warn_percent": SWAP_WARN_PERCENT,
                "swap_bad_percent": SWAP_BAD_PERCENT,
                "hog_cpu_percent": HOG_CPU_PERCENT,
                "hog_min_age_seconds": HOG_MIN_AGE_SECONDS,
                "db_growth_warn_bytes_per_hour": DB_GROWTH_WARN_BYTES_PER_HOUR,
                "db_growth_bad_bytes_per_hour": DB_GROWTH_BAD_BYTES_PER_HOUR,
                "context_warn_percent": CONTEXT_WARN_PERCENT,
                "context_crit_percent": CONTEXT_CRIT_PERCENT,
                "ledger_stale_hours": LEDGER_STALE_HOURS,
            },
            "history": list(self._history),
            "sections": sections,
        }

        # Ring sample + persisted last-known (write at most every 30 s).
        now_mono = self._mono()
        if not self._history or self._last_write_at is None or (now_mono - self._last_write_at) >= HISTORY_WRITE_MIN_INTERVAL:
            payload["history"] = list(self._history)
            sample = self._sample(payload, now_epoch=now_epoch)
            self._history.append(sample)
            if len(self._history) > HISTORY_RING:
                self._history = self._history[-HISTORY_RING:]
            self._last_write_at = now_mono
            payload["history"] = list(self._history)
            self._write_history(payload, sample)
        return payload

    def _stale_fallback(self, error: str) -> dict[str, Any]:
        self._load_history()
        previous = self._cache or self._stored_snapshot
        now_iso = _utc_now(self._clock())
        if isinstance(previous, dict) and previous.get("sections"):
            payload = copy.deepcopy(previous)
            payload["generated_at"] = now_iso
            payload["stale"] = True
            payload["available"] = False
            payload["error"] = error
            payload["history"] = list(self._history)
            return payload
        return {
            "ok": True,
            "schema": MONITOR_SCHEMA,
            "generated_at": now_iso,
            "last_updated": None,
            "available": False,
            "stale": False,
            "status": "unavailable",
            "error": error,
            "poll": {"interval_ms": 20000, "cache_ttl_seconds": MONITOR_CACHE_TTL},
            "history": list(self._history),
            "sections": {},
        }

    def snapshot(self, *, refresh: bool = False) -> dict[str, Any]:
        with self._collect_lock:
            now_mono = self._mono()
            if (
                not refresh
                and self._cache is not None
                and self._cache_at is not None
                and (now_mono - self._cache_at) < MONITOR_CACHE_TTL
            ):
                return copy.deepcopy(self._cache)
            try:
                payload = self._collect(refresh=refresh)
            except Exception as exc:  # noqa: BLE001 - never crash the panel
                payload = self._stale_fallback(self._redact(f"collector failed: {exc}" )[:200])
            with self._lock:
                if payload.get("available"):
                    self._cache = copy.deepcopy(payload)
                    self._cache_at = self._mono()
                return copy.deepcopy(payload)


def section_notes(notes: list[dict[str, str]], unit: dict[str, Any], failed: dict[str, Any], ports: dict[str, Any]) -> None:
    if unit.get("state") == "bad":
        notes.append({"level": "bad", "text": f"{DASHBOARD_UNIT} is not active ({unit.get('active_state') or 'unreachable'})."})
    elif unit.get("state") == "warn" and unit.get("health") and unit["health"].get("available") and not unit["health"].get("ok"):
        notes.append({"level": "warn", "text": "Dashboard health self-check did not respond OK."})
    elif unit.get("state") == "unavailable":
        notes.append({"level": "info", "text": f"Dashboard service state unavailable: {unit.get('error') or 'no data'}."})


def _session_archived(session: Mapping[str, Any]) -> bool:
    timing = session.get("time") if isinstance(session, Mapping) else None
    if not isinstance(timing, Mapping):
        return False
    value = timing.get("archived")
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0
