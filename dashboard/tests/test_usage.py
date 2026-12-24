"""Tests for the Usage & Optimizations plugin: collector, rollups, ledger, API, honest states."""

from __future__ import annotations

import json
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

from studiodashboard import usage
from studiodashboard.core import ApiResult, PluginError, redact_obj, redact_text
from studiodashboard.usage import (
    EMPTY_OPTIMIZATIONS_NOTE,
    USAGE_CACHE_TTL,
    UNAVAILABLE_CACHE_TTL,
    UsageService,
    aggregate_sessions,
    cache_metrics,
    load_optimizations,
    normalize_tokens,
    parse_window,
    round_cost,
    totals_from_stats,
    window_from_ms,
    zero_tokens,
    zero_totals,
)
from tests.control_base import ControlTestCase
from tests.fakes import install_studio_fixture

def ms_ago(minutes: float) -> int:
    return int(time.time() * 1000 - minutes * 60_000)


def stats_fixture(**overrides):
    base = {
        "range": {"from": ms_ago(60 * 24 * 30), "to": ms_ago(1)},
        "sessions": 4,
        "subagents": 1,
        "prompts": 50,
        "steps": 500,
        "tokens": {
            "input": 10000,
            "output": 2000,
            "reasoning": 500,
            "cache": {"read": 30000, "write": 1000},
        },
        "cost": 3.5,
        "tools": {"mode": "summary", "totals": {"calls": 120, "succeeded": 110, "failed": 9, "unfinished": 1}},
        "activeDays": 7,
        "streak": 2,
        "activity": [
            {"date": "2026-12-24", "steps": 300},
            {"date": "2026-12-23", "steps": 200},
        ],
    }
    base.update(overrides)
    return base


def usage_sessions(studio: Path | None = None):
    directory = str(studio) if studio else "/home/user/Projects/studio"
    return [
        {
            "id": "ses_task",
            "title": "T-20261224-101 Usage plugin backend",
            "agent": "engineer",
            "location": {"directory": directory},
            "time": {"created": ms_ago(120), "updated": ms_ago(5), "busy": ms_ago(6)},
            "tokens": {"input": 1000, "output": 200, "reasoning": 50, "cache": {"read": 3000, "write": 100}},
            "cost": 0.5,
        },
        {
            "id": "ses_child",
            "title": "Review slice 1",
            "parentID": "ses_task",
            "agent": "reviewer",
            "location": {"directory": directory},
            "time": {"created": ms_ago(90), "updated": ms_ago(6)},
            "tokens": {"input": 400, "output": 100, "reasoning": 25, "cache": {"read": 1200, "write": 0}},
            "cost": 0.2,
        },
        {
            "id": "ses_demo",
            "title": "Demo release prep",
            "agent": "studio",
            "location": {"directory": directory},
            "time": {"created": ms_ago(600), "updated": ms_ago(10)},
            "tokens": {"input": 700, "output": 150, "reasoning": 30, "cache": {"read": 2000, "write": 20}},
            "cost": 0.3,
        },
        {
            "id": "ses_project",
            "title": "Lab — project session",
            "agent": "studio",
            "location": {"directory": directory},
            "time": {"created": ms_ago(900), "updated": ms_ago(12)},
            "tokens": {"input": 50, "output": 10, "reasoning": 5, "cache": {"read": 100, "write": 0}},
            "cost": 0.05,
        },
        {
            "id": "ses_unknown",
            "title": "misc chat",
            "agent": "mystery",
            "location": {"directory": "/srv/elsewhere"},
            "time": {"created": ms_ago(1000), "updated": ms_ago(14)},
            "tokens": {"input": 10, "output": 5, "reasoning": 0, "cache": {"read": 0, "write": 0}},
            "cost": 0.01,
        },
    ]


def write_task(studio: Path, task_id: str, *, title=None, projects=None, status=None, raw=None) -> Path:
    tasks_dir = studio / "work" / "tasks"
    tasks_dir.mkdir(parents=True, exist_ok=True)
    path = tasks_dir / f"{task_id}.md"
    if raw is not None:
        path.write_text(raw, encoding="utf-8")
        return path
    lines: list[str] = []
    if title is not None:
        lines.extend([f"# {title}", ""])
    if projects is not None:
        lines.append(f"- **Project(s):** {projects}")
    if status is not None:
        lines.append(f"- **Status:** {status}")
    lines.extend(["", "## Body", "", "- **Status:** body status must be ignored", ""])
    path.write_text("\n".join(lines), encoding="utf-8")
    return path


def write_optimizations(studio: Path, raw) -> Path:
    path = studio / "work" / "metrics" / "optimizations.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(raw, str):
        path.write_text(raw, encoding="utf-8")
    else:
        path.write_text(json.dumps(raw), encoding="utf-8")
    return path


class FakeBridge:
    """In-memory stand-in for OpenCodeBridge (stats + paged sessions)."""

    def __init__(
        self,
        *,
        stats=None,
        sessions=None,
        stats_error: str | None = None,
        session_error: str | None = None,
        page_size: int | None = None,
        session_fail_page: int | None = None,
    ):
        self.stats = stats
        self.sessions = list(sessions or [])
        self.stats_error = stats_error
        self.session_error = session_error
        self.page_size = page_size
        self.session_fail_page = session_fail_page
        self.api_calls: list[tuple[str, str, dict]] = []

    def api(self, method: str, path: str, *, data=None, params=None, timeout=20.0):
        params = dict(params or {})
        self.api_calls.append((method, path, params))
        if path == "/api/experimental/session/stats":
            if self.stats_error is not None:
                return ApiResult(ok=False, error=self.stats_error)
            payload = self.stats if self.stats is not None else stats_fixture()
            return ApiResult(ok=True, data={"data": payload})
        if path == "/api/session":
            if self.session_error is not None:
                return ApiResult(ok=False, error=self.session_error)
            items = list(self.sessions)
            if str(params.get("order", "")).lower() == "desc":
                items = list(reversed(items))
            try:
                limit = int(params.get("limit", "50"))
            except (TypeError, ValueError):
                limit = 50
            limit = max(1, limit)
            if self.page_size:
                limit = min(limit, self.page_size)
            start = 0
            cursor = params.get("cursor")
            if isinstance(cursor, str) and cursor.startswith("page:"):
                try:
                    start = int(cursor.split(":", 1)[1])
                except ValueError:
                    start = 0
            page_number = start // limit + 1
            if self.session_fail_page and page_number == self.session_fail_page:
                return ApiResult(ok=False, error="session page unavailable")
            page = items[start : start + limit]
            next_cursor = f"page:{start + limit}" if start + limit < len(items) else None
            return ApiResult(ok=True, data={"data": page, "cursor": {"previous": None, "next": next_cursor}})
        return ApiResult(ok=False, error=f"unexpected {method} {path}")


def fake_services(studio: Path, bridge, *, secrets=(), data_dir: Path | None = None):
    return SimpleNamespace(
        bridge=bridge,
        settings=SimpleNamespace(studio_dir=studio, data_dir=data_dir or (studio.parent / "data")),
        redact=lambda text: redact_text(text, secrets),
        redact_obj=lambda payload: redact_obj(payload, secrets),
    )


class UsageHelperTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="sd-usage-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.studio = self.root / "studio"
        install_studio_fixture(self.studio)

    def test_parse_window_and_bounds(self):
        self.assertEqual(parse_window(None), "all")
        self.assertEqual(parse_window(""), "all")
        self.assertEqual(parse_window("7D"), "7d")
        self.assertEqual(parse_window(" Today "), "today")
        for bad in ("1y", "week", "24h", "all-time"):
            with self.subTest(window=bad):
                with self.assertRaises(PluginError) as ctx:
                    parse_window(bad)
                self.assertEqual(ctx.exception.status, 400)
                self.assertEqual(ctx.exception.payload["error"], "invalid_window")

        now_ms = int(datetime(2026, 12, 24, 15, 30, tzinfo=timezone.utc).timestamp() * 1000)
        midnight = int(datetime(2026, 12, 24, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)
        self.assertIsNone(window_from_ms("all", now_ms))
        self.assertEqual(window_from_ms("today", now_ms), midnight)
        self.assertEqual(window_from_ms("7d", now_ms), now_ms - 7 * 24 * 60 * 60 * 1000)
        self.assertEqual(window_from_ms("30d", now_ms), now_ms - 30 * 24 * 60 * 60 * 1000)

    def test_token_normalisation_and_cache_metrics(self):
        raw = {"input": 100, "output": 50, "reasoning": 25, "cache": {"read": 300, "write": 10}}
        tokens = normalize_tokens(raw)
        self.assertEqual(
            tokens,
            {
                "input": 100,
                "output": 50,
                "reasoning": 25,
                "cache_read": 300,
                "cache_write": 10,
                "total_input": 410,
                "total": 485,
            },
        )
        # Idempotent on already-normalised dicts.
        self.assertEqual(normalize_tokens(tokens), tokens)
        metrics = cache_metrics(tokens)
        self.assertEqual(metrics["hit_ratio"], 0.75)  # 300 / (100 + 300)
        self.assertEqual(metrics["cache_read_share"], round(300 / 485, 4))
        self.assertEqual(metrics["estimated_input_saved_tokens"], 300)
        self.assertEqual(metrics["cache_write"], 10)
        self.assertEqual(metrics["input_uncached"], 100)
        empty = cache_metrics(zero_tokens())
        self.assertEqual(empty["hit_ratio"], 0.0)
        self.assertEqual(empty["cache_read_share"], 0.0)
        self.assertEqual(empty["estimated_input_saved_tokens"], 0)
        # Nonsense values never crash or go negative.
        dirty = normalize_tokens({"input": "lots", "output": -5, "reasoning": True, "cache": "nope"})
        self.assertEqual(dirty, zero_tokens())
        self.assertEqual(round_cost("free"), 0.0)
        self.assertEqual(round_cost(float("nan")), 0.0)
        self.assertEqual(round_cost(0.1234567), 0.1235)

    def test_totals_from_stats(self):
        totals = totals_from_stats(stats_fixture())
        self.assertEqual(totals["tokens"]["total"], 43500)
        self.assertEqual(totals["tokens"]["total_input"], 41000)
        self.assertEqual(totals["cost"], 3.5)
        self.assertEqual(totals["sessions"], 4)
        self.assertEqual(totals["subagents"], 1)
        self.assertEqual(totals["prompts"], 50)
        self.assertEqual(totals["steps"], 500)
        self.assertEqual(totals["tool_calls"], {"total": 120, "succeeded": 110, "failed": 9, "unfinished": 1})
        self.assertEqual(totals["active_days"], 7)
        self.assertEqual(totals["streak"], 2)
        self.assertEqual(totals["basis"], "stats")
        # Missing/garbage stats fields degrade to zeros, never raise.
        empty = totals_from_stats({})
        self.assertEqual(empty["tokens"], zero_tokens())
        self.assertEqual(empty["tool_calls"], {"total": 0, "succeeded": 0, "failed": 0, "unfinished": 0})
        self.assertEqual(empty["cost"], 0.0)

    def test_optimizations_ledger_valid_missing_and_malformed(self):
        missing_path = self.studio / "work" / "metrics" / "optimizations.json"
        payload, source = load_optimizations(missing_path)
        self.assertEqual(payload["entries"], [])
        self.assertEqual(payload["note"], EMPTY_OPTIMIZATIONS_NOTE)
        self.assertIsNone(payload["updated_at"])
        self.assertTrue(source["ok"])
        self.assertFalse(source["present"])

        valid = {
            "updated_at": "2026-12-24T01:00:00Z",
            "entries": [
                {
                    "id": "opt-1",
                    "title": "Floor snapshot cache TTL 1s→30s",
                    "changed": "Floor collection cadence",
                    "metric": "polls/min",
                    "before": 60,
                    "after": 2,
                    "delta": -58,
                    "unit": "polls/min",
                    "date": "2026-12-23",
                    "receipt": "a1b2c3d",
                },
                {
                    "id": "opt-2",
                    "title": "Leaked ghp_abcdef1234567890 token",
                    "changed": "Redact titles",
                    "before": "10s",
                    "after": "2s",
                    "receipt": ["T-1", "PR #5"],
                },
                "junk entry",
                {},
                {"id": "empty-junk"},
            ],
        }
        path = write_optimizations(self.studio, valid)
        payload, source = load_optimizations(path, redact=lambda text: redact_text(text))
        self.assertTrue(source["ok"])
        self.assertTrue(source["present"])
        self.assertEqual(payload["updated_at"], "2026-12-24T01:00:00Z")
        self.assertIsNone(payload["note"])
        self.assertEqual(len(payload["entries"]), 2)
        first = payload["entries"][0]
        self.assertEqual(
            set(first),
            {"id", "title", "changed", "metric", "before", "after", "delta", "unit", "date", "receipt"},
        )
        self.assertEqual(first["title"], "Floor snapshot cache TTL 1s→30s")
        self.assertEqual(first["before"], 60)
        self.assertEqual(first["after"], 2)
        self.assertEqual(first["delta"], -58)
        self.assertEqual(first["receipt"], "a1b2c3d")
        second = payload["entries"][1]
        self.assertIn("[redacted-token]", second["title"])
        self.assertNotIn("ghp_abcdef1234567890", second["title"])
        self.assertEqual(second["receipt"], "T-1, PR #5")
        self.assertIsNone(second["metric"])
        self.assertEqual(second["before"], "10s")

        malformed_cases = [
            ("{not json", "optimizations ledger is not valid JSON"),
            ("[1, 2, 3]", "optimizations ledger must be a JSON object"),
            ('{"entries": "nope"}', "optimizations ledger entries must be a list"),
        ]
        for raw, error in malformed_cases:
            with self.subTest(raw=raw):
                write_optimizations(self.studio, raw)
                payload, source = load_optimizations(path)
                self.assertFalse(source["ok"])
                self.assertEqual(source["error"], error)
                self.assertEqual(payload["entries"], [])
                self.assertEqual(payload["note"], error)

        # Entries list present but empty -> honest note.
        write_optimizations(self.studio, {"updated_at": "2026-12-24T00:00:00Z", "entries": []})
        payload, source = load_optimizations(path)
        self.assertTrue(source["ok"])
        self.assertEqual(payload["entries"], [])
        self.assertEqual(payload["note"], EMPTY_OPTIMIZATIONS_NOTE)

    def test_aggregate_sessions_rollups(self):
        write_task(
            self.studio,
            "T-20261224-101",
            title="Usage & Optimizations: token usage panel",
            projects="studio-dash, studio",
            status="in progress — slice 1",
        )
        sessions = usage_sessions(self.studio)
        service = UsageService(fake_services(self.studio, FakeBridge()))
        task_memo, project_memo = service._derive(sessions)
        rollups = aggregate_sessions(
            sessions,
            task_memo,
            project_memo,
            redact=lambda text: redact_text(text),
        )
        self.assertEqual(rollups["sessions"], 5)
        self.assertEqual(rollups["sessions_top_level"], 4)
        self.assertEqual(rollups["subagents"], 1)

        by_agent = {item["agent"]: item for item in rollups["by_agent"]}
        self.assertEqual(set(by_agent), {"engineer", "reviewer", "studio", "mystery"})
        self.assertEqual(by_agent["studio"]["name"], "Ember")
        self.assertEqual(by_agent["studio"]["role"], "Studio Master")
        self.assertEqual(by_agent["studio"]["colour"], "#ff8a4c")
        # Project sessions stay grouped under the studio agent (Ember), not split by title.
        self.assertEqual(by_agent["studio"]["sessions"], 2)
        self.assertEqual(by_agent["studio"]["cost"], 0.35)
        self.assertEqual(by_agent["engineer"]["sessions"], 1)
        self.assertEqual(by_agent["engineer"]["tokens"]["total"], 4350)
        self.assertEqual(by_agent["mystery"]["name"], "mystery")
        self.assertEqual(rollups["by_agent"][0]["agent"], "engineer")  # sorted by cost desc

        by_project = {item["project"]: item for item in rollups["by_project"]}
        self.assertIn("studio-dash", by_project)
        self.assertIn("demo", by_project)
        self.assertIn("lab", by_project)
        self.assertIn(None, by_project)
        self.assertEqual(by_project["studio-dash"]["sessions"], 2)  # task session + child inherits
        self.assertEqual(by_project["studio-dash"]["cost"], 0.7)
        self.assertTrue(by_project["studio-dash"]["matched"])
        self.assertEqual(by_project["demo"]["label"], "Demo")
        self.assertEqual(by_project["demo"]["sessions"], 1)
        self.assertEqual(by_project["lab"]["sessions"], 1)
        self.assertEqual(by_project[None]["label"], "Unassigned")
        self.assertFalse(by_project[None]["matched"])
        self.assertEqual(rollups["by_project"][-1]["project"], None)  # unassigned sorts last

        self.assertEqual(len(rollups["by_task"]), 1)
        task = rollups["by_task"][0]
        self.assertEqual(task["task_id"], "T-20261224-101")
        self.assertEqual(task["title"], "Usage & Optimizations: token usage panel")
        self.assertEqual(task["project"], "studio-dash")
        self.assertEqual(task["sessions"], 2)  # child inherits the parent's task
        self.assertEqual(task["cost"], 0.7)
        self.assertEqual(task["tokens"]["total"], 4350 + 1725)

        tops = rollups["top_sessions"]
        self.assertEqual([item["id"] for item in tops[:2]], ["ses_task", "ses_demo"])
        self.assertEqual(tops[0]["cost"], 0.5)
        self.assertEqual(tops[0]["task_id"], "T-20261224-101")
        self.assertEqual(tops[0]["project"], "studio-dash")
        self.assertEqual(tops[0]["name"], "Engineer")
        # Project-session top item uses its project label as the display name (Floor rule).
        project_top = next(item for item in tops if item["id"] == "ses_project")
        self.assertEqual(project_top["name"], "Lab")
        self.assertEqual(project_top["role"], "Studio Master")
        self.assertEqual(project_top["project"], "lab")
        self.assertEqual(tops[-1]["project_label"], "Unassigned")

        # Degraded totals derived from rollups: sessions/subagents split by parentID.
        derived = usage.totals_from_rollups(rollups)
        self.assertEqual(derived["basis"], "sessions")
        self.assertEqual(derived["sessions"], 4)
        self.assertEqual(derived["subagents"], 1)
        self.assertEqual(derived["tokens"]["total"], 4350 + 1725 + 2900 + 165 + 15)
        self.assertEqual(derived["cost"], 1.06)
        self.assertEqual(derived["prompts"], 0)
        self.assertEqual(derived["steps"], 0)

    def test_window_filtering_keeps_only_sessions_updated_in_window(self):
        sessions = [
            {
                "id": "ses_new",
                "title": "recent",
                "agent": "engineer",
                "time": {"created": ms_ago(10), "updated": ms_ago(10)},
                "tokens": {"input": 100},
                "cost": 0.1,
            },
            {
                "id": "ses_old",
                "title": "old",
                "agent": "engineer",
                "time": {"created": ms_ago(60 * 24 * 60), "updated": ms_ago(60 * 24 * 40)},
                "tokens": {"input": 900},
                "cost": 0.9,
            },
        ]
        rollups = aggregate_sessions(
            sessions, {}, {}, from_ms=window_from_ms("7d", int(time.time() * 1000))
        )
        self.assertEqual(rollups["sessions"], 1)
        self.assertEqual(rollups["tokens"]["total"], 100)
        self.assertEqual(rollups["cost"], 0.1)
        self.assertEqual(rollups["by_agent"][0]["sessions"], 1)


class UsageServiceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="sd-usage-svc-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.studio = self.root / "studio"
        install_studio_fixture(self.studio)
        write_task(
            self.studio,
            "T-20261224-101",
            title="Usage & Optimizations: token usage panel",
            projects="studio-dash",
            status="in progress",
        )
        self.data_dir = self.root / "data"
        self.last_path = self.data_dir / "usage-last.json"

    def _service(self, bridge, *, clock=lambda: 100.0, secrets=()):
        return UsageService(fake_services(self.studio, bridge, secrets=secrets, data_dir=self.data_dir), clock=clock)

    def test_full_snapshot_shape_and_caching(self):
        stats = stats_fixture()
        bridge = FakeBridge(stats=stats, sessions=usage_sessions(self.studio))
        now = [100.0]
        service = self._service(bridge, clock=lambda: now[0])
        payload = service.snapshot(window="all")
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["available"])
        self.assertEqual(payload["status"], "ok")
        self.assertIsNone(payload["error"])
        self.assertFalse(payload["stale"])
        self.assertEqual(payload["ttl_seconds"], USAGE_CACHE_TTL)
        self.assertEqual(payload["window"]["id"], "all")
        self.assertTrue(payload["window"]["is_all"])
        self.assertEqual(payload["window"]["from_ms"], stats["range"]["from"])
        self.assertEqual(payload["window"]["to_ms"], stats["range"]["to"])
        self.assertRegex(payload["generated_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
        self.assertEqual(payload["last_success_at"], payload["generated_at"])

        totals = payload["totals"]
        self.assertEqual(totals["basis"], "stats")
        self.assertEqual(totals["tokens"]["input"], 10000)
        self.assertEqual(totals["tokens"]["cache_read"], 30000)
        self.assertEqual(totals["cost"], 3.5)
        self.assertEqual(totals["sessions"], 4)
        self.assertEqual(totals["subagents"], 1)
        self.assertEqual(totals["tool_calls"]["failed"], 9)
        self.assertEqual(totals["active_days"], 7)
        self.assertEqual(totals["streak"], 2)

        cache = payload["cache"]
        self.assertEqual(cache["hit_ratio"], 0.75)
        self.assertEqual(cache["estimated_input_saved_tokens"], 30000)
        self.assertEqual(cache["cache_write"], 1000)

        self.assertTrue(payload["by_agent"])
        self.assertTrue(payload["by_project"])
        self.assertEqual(payload["by_task"][0]["task_id"], "T-20261224-101")
        self.assertEqual(payload["top_sessions"][0]["id"], "ses_task")
        self.assertEqual(payload["series"], [{"date": "2026-12-23", "steps": 200}, {"date": "2026-12-24", "steps": 300}])

        self.assertEqual(payload["optimizations"]["entries"], [])
        self.assertEqual(payload["optimizations"]["note"], EMPTY_OPTIMIZATIONS_NOTE)
        self.assertTrue(payload["sources"]["stats"]["ok"])
        self.assertTrue(payload["sources"]["sessions"]["ok"])
        self.assertEqual(payload["sources"]["sessions"]["pages"], 1)
        self.assertEqual(payload["sources"]["sessions"]["returned"], 5)
        self.assertFalse(payload["sources"]["optimizations"]["present"])
        self.assertTrue(self.last_path.is_file())

        calls = len(bridge.api_calls)
        self.assertEqual(calls, 2)
        # Cached within the TTL.
        now[0] += USAGE_CACHE_TTL - 1
        second = service.snapshot(window="all")
        self.assertEqual(len(bridge.api_calls), calls)
        self.assertEqual(second["generated_at"], payload["generated_at"])
        # TTL expiry refreshes.
        now[0] += 2
        service.snapshot(window="all")
        self.assertEqual(len(bridge.api_calls), calls + 2)
        # refresh=1 bypasses the cache.
        service.snapshot(window="all", refresh=True)
        self.assertEqual(len(bridge.api_calls), calls + 4)

    def test_sessions_pagination_and_partial_failure(self):
        sessions = usage_sessions(self.studio)
        bridge = FakeBridge(stats=stats_fixture(), sessions=sessions, page_size=2)
        service = self._service(bridge)
        payload = service.snapshot()
        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["sources"]["sessions"]["pages"], 3)
        self.assertEqual(payload["sources"]["sessions"]["returned"], 5)
        self.assertEqual(sum(1 for call in bridge.api_calls if call[1] == "/api/session"), 3)
        self.assertEqual(payload["by_agent"][0]["sessions"], 1)
        self.assertEqual(sum(item["sessions"] for item in payload["by_agent"]), 5)

        partial_bridge = FakeBridge(stats=stats_fixture(), sessions=sessions, page_size=2, session_fail_page=2)
        partial = self._service(partial_bridge).snapshot()
        self.assertTrue(partial["available"])
        self.assertEqual(partial["status"], "degraded")
        self.assertIn("session page unavailable", partial["error"])
        self.assertTrue(partial["sources"]["sessions"]["partial"])
        self.assertFalse(partial["sources"]["sessions"]["ok"])
        self.assertEqual(partial["sources"]["sessions"]["returned"], 2)
        self.assertEqual(sum(item["sessions"] for item in partial["by_agent"]), 2)

    def test_stats_failure_degrades_and_derives_totals_from_sessions(self):
        bridge = FakeBridge(stats_error="stats exploded", sessions=usage_sessions(self.studio))
        payload = self._service(bridge).snapshot()
        self.assertTrue(payload["available"])
        self.assertEqual(payload["status"], "degraded")
        self.assertIn("stats exploded", payload["error"])
        self.assertFalse(payload["sources"]["stats"]["ok"])
        self.assertTrue(payload["sources"]["sessions"]["ok"])
        totals = payload["totals"]
        self.assertEqual(totals["basis"], "sessions")
        self.assertEqual(totals["sessions"], 4)
        self.assertEqual(totals["subagents"], 1)
        self.assertEqual(totals["tokens"]["total"], 4350 + 1725 + 2900 + 165 + 15)
        self.assertEqual(totals["cost"], 1.06)
        self.assertEqual(totals["prompts"], 0)
        self.assertEqual(totals["steps"], 0)
        self.assertEqual(totals["tool_calls"]["total"], 0)
        self.assertEqual(totals["streak"], 0)
        self.assertEqual(totals["active_days"], 1)
        self.assertEqual(payload["series"], [])
        self.assertEqual(payload["cache"]["hit_ratio"], round(6300 / (2160 + 6300), 4))
        self.assertTrue(payload["by_agent"])
        # Without stats the window falls back to the session timestamps range.
        self.assertIsInstance(payload["window"]["from_ms"], int)
        self.assertIsInstance(payload["window"]["to_ms"], int)
        self.assertGreaterEqual(payload["window"]["to_ms"], payload["window"]["from_ms"])

    def test_sessions_failure_degrades_with_stats_only(self):
        bridge = FakeBridge(stats=stats_fixture(), session_error="session list exploded")
        payload = self._service(bridge).snapshot()
        self.assertTrue(payload["available"])
        self.assertEqual(payload["status"], "degraded")
        self.assertIn("session list exploded", payload["error"])
        self.assertFalse(payload["sources"]["sessions"]["ok"])
        self.assertTrue(payload["sources"]["stats"]["ok"])
        self.assertEqual(payload["totals"]["basis"], "stats")
        self.assertEqual(payload["totals"]["tokens"]["input"], 10000)
        self.assertEqual(payload["by_agent"], [])
        self.assertEqual(payload["by_project"], [])
        self.assertEqual(payload["by_task"], [])
        self.assertEqual(payload["top_sessions"], [])
        self.assertEqual(len(payload["series"]), 2)
        self.assertEqual(payload["cache"]["hit_ratio"], 0.75)

    def test_unavailable_without_stale_cache_is_zero_and_honest(self):
        bridge = FakeBridge(stats_error="service offline", session_error="service offline")
        now = [100.0]
        service = self._service(bridge, clock=lambda: now[0])
        payload = service.snapshot()
        self.assertTrue(payload["ok"])
        self.assertFalse(payload["available"])
        self.assertEqual(payload["status"], "unavailable")
        self.assertIn("OpenCode API unavailable", payload["error"])
        self.assertIn("service offline", payload["error"])
        self.assertFalse(payload["stale"])
        self.assertIsNone(payload["last_success_at"])
        self.assertEqual(payload["totals"], zero_totals())
        self.assertEqual(payload["cache"]["hit_ratio"], 0.0)
        self.assertEqual(payload["by_agent"], [])
        self.assertEqual(payload["by_project"], [])
        self.assertEqual(payload["by_task"], [])
        self.assertEqual(payload["top_sessions"], [])
        self.assertEqual(payload["series"], [])
        self.assertEqual(payload["optimizations"]["entries"], [])
        self.assertEqual(payload["optimizations"]["note"], EMPTY_OPTIMIZATIONS_NOTE)
        self.assertFalse(payload["sources"]["stats"]["ok"])
        self.assertFalse(payload["sources"]["sessions"]["ok"])
        self.assertFalse(self.last_path.exists())
        # Unavailable results are cached briefly (retry sooner than a live payload).
        calls = len(bridge.api_calls)
        now[0] += UNAVAILABLE_CACHE_TTL - 1
        service.snapshot()
        self.assertEqual(len(bridge.api_calls), calls)
        now[0] += 2
        service.snapshot()
        self.assertEqual(len(bridge.api_calls), calls + 2)

    def test_unavailable_serves_stale_last_known_snapshot(self):
        good_bridge = FakeBridge(stats=stats_fixture(), sessions=usage_sessions(self.studio))
        first = self._service(good_bridge, clock=lambda: 100.0).snapshot(window="all")
        self.assertTrue(self.last_path.is_file())
        record = json.loads(self.last_path.read_text(encoding="utf-8"))
        self.assertEqual(record["schema"], 1)
        self.assertIn("all", record["windows"])

        bad_bridge = FakeBridge(stats_error="quota gone", session_error="quota gone")
        stale = self._service(bad_bridge, clock=lambda: 100.0).snapshot(window="all")
        self.assertFalse(stale["available"])
        self.assertEqual(stale["status"], "unavailable")
        self.assertTrue(stale["stale"])
        self.assertEqual(stale["last_success_at"], first["generated_at"])
        self.assertEqual(stale["totals"], first["totals"])
        self.assertEqual(stale["cache"], first["cache"])
        self.assertEqual(stale["by_agent"], first["by_agent"])
        self.assertEqual(stale["by_project"], first["by_project"])
        self.assertEqual(stale["by_task"], first["by_task"])
        self.assertEqual(stale["top_sessions"], first["top_sessions"])
        self.assertEqual(stale["series"], first["series"])
        self.assertEqual(stale["optimizations"]["note"], EMPTY_OPTIMIZATIONS_NOTE)
        self.assertIn("quota gone", stale["error"])

        # A window that was never cached stays honest-zero (never borrows another window).
        other = self._service(bad_bridge, clock=lambda: 100.0).snapshot(window="7d")
        self.assertFalse(other["available"])
        self.assertFalse(other["stale"])
        self.assertEqual(other["totals"], zero_totals())

    def test_corrupt_last_known_cache_is_ignored(self):
        self.last_path.parent.mkdir(parents=True, exist_ok=True)
        self.last_path.write_text("{not json", encoding="utf-8")
        bad_bridge = FakeBridge(stats_error="down", session_error="down")
        payload = self._service(bad_bridge, clock=lambda: 100.0).snapshot()
        self.assertFalse(payload["available"])
        self.assertFalse(payload["stale"])
        self.assertEqual(payload["totals"], zero_totals())
        # Wrong schema is ignored too.
        self.last_path.write_text(json.dumps({"schema": 99, "generated_at": "x", "windows": {}}), encoding="utf-8")
        payload = self._service(bad_bridge, clock=lambda: 100.0).snapshot()
        self.assertFalse(payload["stale"])

    def test_windowed_snapshot_passes_from_and_filters_rollups(self):
        sessions = [
            {
                "id": "ses_new",
                "title": "Demo fix",
                "agent": "engineer",
                "time": {"created": ms_ago(10), "updated": ms_ago(10)},
                "tokens": {"input": 100},
                "cost": 0.1,
            },
            {
                "id": "ses_old",
                "title": "Demo old",
                "agent": "engineer",
                "time": {"created": ms_ago(60 * 24 * 60), "updated": ms_ago(60 * 24 * 40)},
                "tokens": {"input": 900},
                "cost": 0.9,
            },
        ]
        bridge = FakeBridge(stats=stats_fixture(), sessions=sessions)
        payload = self._service(bridge).snapshot(window="7d")
        self.assertEqual(payload["window"]["id"], "7d")
        self.assertEqual(payload["window"]["label"], "Last 7 days")
        self.assertFalse(payload["window"]["is_all"])
        self.assertIsNotNone(payload["window"]["from_ms"])
        stats_calls = [call for call in bridge.api_calls if call[1] == "/api/experimental/session/stats"]
        self.assertEqual(len(stats_calls), 1)
        self.assertEqual(stats_calls[0][2].get("from"), payload["window"]["from_ms"])
        self.assertEqual(sum(item["sessions"] for item in payload["by_agent"]), 1)
        self.assertEqual(payload["top_sessions"][0]["id"], "ses_new")
        # All-time call passes no `from` parameter.
        all_bridge = FakeBridge(stats=stats_fixture(), sessions=sessions)
        self._service(all_bridge).snapshot(window="all")
        all_stats = [call for call in all_bridge.api_calls if call[1] == "/api/experimental/session/stats"]
        self.assertNotIn("from", all_stats[0][2])

    def test_optimizations_ledger_entries_live_and_malformed_degrades(self):
        write_optimizations(
            self.studio,
            {
                "updated_at": "2026-12-24T02:00:00Z",
                "entries": [
                    {
                        "id": "opt-1",
                        "title": "Floor snapshot cache TTL 1s→30s",
                        "metric": "polls/min",
                        "before": 60,
                        "after": 2,
                        "delta": -58,
                        "unit": "polls/min",
                        "date": "2026-12-23",
                        "receipt": "a1b2c3d",
                    }
                ],
            },
        )
        bridge = FakeBridge(stats=stats_fixture(), sessions=usage_sessions(self.studio))
        payload = self._service(bridge).snapshot()
        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["optimizations"]["updated_at"], "2026-12-24T02:00:00Z")
        self.assertEqual(len(payload["optimizations"]["entries"]), 1)
        self.assertIsNone(payload["optimizations"]["note"])
        self.assertTrue(payload["sources"]["optimizations"]["present"])

        write_optimizations(self.studio, "{broken")
        payload = self._service(FakeBridge(stats=stats_fixture(), sessions=usage_sessions(self.studio))).snapshot()
        self.assertTrue(payload["available"])
        self.assertEqual(payload["status"], "degraded")
        self.assertEqual(payload["error"], "optimizations ledger is not valid JSON")
        self.assertFalse(payload["sources"]["optimizations"]["ok"])
        self.assertEqual(payload["optimizations"]["entries"], [])
        self.assertEqual(payload["optimizations"]["note"], "optimizations ledger is not valid JSON")
        # Usage numbers are still real.
        self.assertEqual(payload["totals"]["basis"], "stats")

    def test_secret_text_is_redacted_from_titles(self):
        secret = "ghp_SuperSecretToken123456"
        sessions = [
            {
                "id": "ses_secret",
                "title": f"Deploy with {secret}",
                "agent": "engineer",
                "location": {"directory": "/srv/elsewhere"},
                "time": {"created": ms_ago(10), "updated": ms_ago(5)},
                "tokens": {"input": 10},
                "cost": 0.01,
            }
        ]
        bridge = FakeBridge(stats=stats_fixture(), sessions=sessions)
        service = self._service(bridge, secrets=(secret,))
        payload = service.snapshot()
        blob = json.dumps(payload)
        self.assertNotIn(secret, blob)
        self.assertIn("[redacted", payload["top_sessions"][0]["title"])


class UsageApiTests(ControlTestCase):
    def _usage_config(self, *, stats=None, sessions=None, **overrides):
        cfg = {
            "stats": stats if stats is not None else stats_fixture(),
            "session_list": sessions if sessions is not None else usage_sessions(self.studio),
        }
        cfg.update(overrides)
        return cfg

    def test_usage_route_payload_validation_and_registry(self):
        write_task(
            self.studio,
            "T-20261224-101",
            title="Usage & Optimizations: token usage panel",
            projects="studio-dash, studio",
            status="in progress",
        )
        write_optimizations(
            self.studio,
            {
                "updated_at": "2026-12-24T02:00:00Z",
                "entries": [
                    {
                        "id": "opt-1",
                        "title": "Floor snapshot cache TTL 1s→30s",
                        "metric": "polls/min",
                        "before": 60,
                        "after": 2,
                        "delta": -58,
                        "unit": "polls/min",
                        "date": "2026-12-23",
                        "receipt": "a1b2c3d",
                    }
                ],
            },
        )
        self.fakes.write_config("opencode", self._usage_config())
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins/usage")
        self.assertEqual(code, 200, payload)
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["available"])
        self.assertEqual(payload["status"], "ok")
        self.assertIsNone(payload["error"])
        self.assertEqual(payload["window"]["id"], "all")
        self.assertEqual(payload["totals"]["basis"], "stats")
        self.assertEqual(payload["totals"]["tokens"]["input"], 10000)
        self.assertEqual(payload["totals"]["cost"], 3.5)
        self.assertEqual(payload["cache"]["hit_ratio"], 0.75)
        self.assertEqual(payload["by_task"][0]["task_id"], "T-20261224-101")
        self.assertEqual(payload["by_task"][0]["project"], "studio-dash")
        self.assertEqual(payload["top_sessions"][0]["id"], "ses_task")
        self.assertEqual(payload["optimizations"]["entries"][0]["receipt"], "a1b2c3d")
        self.assertEqual(len(payload["series"]), 2)
        self.assertEqual(payload["ttl_seconds"], 60)

        # Window selection passes `from` to the OpenCode stats endpoint.
        code, week = self.get_json(port, "/api/plugins/usage?window=7d")
        self.assertEqual(code, 200, week)
        self.assertEqual(week["window"]["id"], "7d")
        self.assertIsNotNone(week["window"]["from_ms"])
        api_calls = self.fakes.opencode_api_calls()
        stats_args = [argv for argv in api_calls if "/api/experimental/session/stats" in " ".join(argv)]
        self.assertTrue(stats_args)
        self.assertTrue(any("from=" in arg for argv in stats_args for arg in argv))

        # Invalid window -> 400.
        code, bad = self.get_json(port, "/api/plugins/usage?window=1y")
        self.assertEqual(code, 400)
        self.assertEqual(bad["error"], "invalid_window")

        # refresh=1 still returns a valid payload.
        code, refreshed = self.get_json(port, "/api/plugins/usage?refresh=1")
        self.assertEqual(code, 200)
        self.assertEqual(refreshed["status"], "ok")

        # Registry lists the read-only usage route.
        code, info = self.get_json(port, "/api/plugins")
        self.assertEqual(code, 200)
        usage_info = next(p for p in info["plugins"] if p["id"] == "usage")
        self.assertEqual(usage_info["capabilities"], ["read"])
        self.assertEqual(usage_info["nav"]["label"], "Usage")
        self.assertEqual(
            {(r["method"], r["path"]) for r in usage_info["routes"]},
            {("GET", "/api/plugins/usage")},
        )

    def test_usage_missing_and_malformed_optimizations(self):
        self.fakes.write_config("opencode", self._usage_config())
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins/usage")
        self.assertEqual(code, 200)
        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["optimizations"]["entries"], [])
        self.assertEqual(payload["optimizations"]["note"], EMPTY_OPTIMIZATIONS_NOTE)
        self.assertFalse(payload["sources"]["optimizations"]["present"])

        write_optimizations(self.studio, "{broken")
        code, payload = self.get_json(port, "/api/plugins/usage?refresh=1")
        self.assertEqual(code, 200)
        self.assertEqual(payload["status"], "degraded")
        self.assertEqual(payload["error"], "optimizations ledger is not valid JSON")
        self.assertEqual(payload["optimizations"]["entries"], [])

    def test_usage_degraded_when_stats_fail(self):
        self.fakes.write_config(
            "opencode",
            self._usage_config(stats_fail=True, stats_error="stats endpoint down"),
        )
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins/usage")
        self.assertEqual(code, 200)
        self.assertTrue(payload["available"])
        self.assertEqual(payload["status"], "degraded")
        self.assertIn("stats endpoint down", payload["error"])
        self.assertEqual(payload["totals"]["basis"], "sessions")
        self.assertEqual(payload["totals"]["sessions"], 4)
        self.assertEqual(payload["totals"]["subagents"], 1)
        self.assertTrue(payload["by_agent"])
        self.assertEqual(payload["series"], [])

    def test_usage_unavailable_then_stale_after_restart(self):
        write_task(
            self.studio,
            "T-20261224-101",
            title="Usage & Optimizations: token usage panel",
            projects="studio-dash, studio",
            status="in progress",
        )
        self.fakes.write_config("opencode", self._usage_config())
        server, port = self.start_server()
        code, first = self.get_json(port, "/api/plugins/usage")
        self.assertEqual(code, 200)
        self.assertTrue(first["available"])
        last_path = self.data_dir / "usage-last.json"
        self.assertTrue(last_path.is_file())
        self.stop_server(server)

        self.fakes.write_config(
            "opencode",
            {"sessions_fail": True, "stats_fail": True, "sessions_error": "opencode offline", "stats_error": "opencode offline"},
        )
        _, port2 = self.start_server()
        code, stale = self.get_json(port2, "/api/plugins/usage")
        self.assertEqual(code, 200, stale)
        self.assertTrue(stale["ok"])
        self.assertFalse(stale["available"])
        self.assertEqual(stale["status"], "unavailable")
        self.assertIn("OpenCode API unavailable", stale["error"])
        self.assertIn("opencode offline", stale["error"])
        self.assertTrue(stale["stale"])
        self.assertEqual(stale["last_success_at"], first["generated_at"])
        self.assertEqual(stale["totals"]["tokens"]["input"], 10000)
        self.assertEqual(stale["totals"]["cost"], 3.5)
        self.assertTrue(stale["by_task"])

    def test_usage_unavailable_fresh_install_is_honest_zero(self):
        (self.data_dir / "usage-last.json").unlink(missing_ok=True)
        self.fakes.write_config(
            "opencode",
            {"sessions_fail": True, "stats_fail": True, "sessions_error": "service offline", "stats_error": "service offline"},
        )
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins/usage")
        self.assertEqual(code, 200, payload)
        self.assertFalse(payload["available"])
        self.assertEqual(payload["status"], "unavailable")
        self.assertFalse(payload["stale"])
        self.assertEqual(payload["totals"], zero_totals())
        self.assertEqual(payload["by_agent"], [])
        self.assertEqual(payload["optimizations"]["entries"], [])
        self.assertEqual(payload["optimizations"]["note"], EMPTY_OPTIMIZATIONS_NOTE)

    def test_usage_paths_in_settings(self):
        settings = self.make_settings()
        self.assertEqual(settings.usage_last_path, self.data_dir / "usage-last.json")
        self.assertEqual(
            settings.optimizations_path, self.studio / "work" / "metrics" / "optimizations.json"
        )


if __name__ == "__main__":
    unittest.main()
