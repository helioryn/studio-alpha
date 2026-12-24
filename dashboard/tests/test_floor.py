"""Tests for The Floor: identity map, activity extraction, feed, and HTTP routes."""

from __future__ import annotations

import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from studiodashboard import floor, identity
from studiodashboard.core import ApiResult, redact_obj, redact_text
from tests.control_base import ControlTestCase
from tests.fakes import install_studio_fixture

NOW_MS = int(time.time() * 1000)


def ms_ago(minutes: float) -> int:
    return int(time.time() * 1000 - minutes * 60_000)


def make_session(sid: str, **overrides):
    session = {
        "id": sid,
        "title": "Sample session",
        "agent": "engineer",
        "location": {"directory": "/home/user/Projects/studio"},
        "time": {"created": ms_ago(10), "updated": ms_ago(0.1)},
    }
    session.update(overrides)
    return session


def assistant(parts, *, at_ms: int | None = None, msg_id: str = "msg_a", error=None):
    message = {
        "id": msg_id,
        "type": "assistant",
        "agent": "engineer",
        "time": {"created": at_ms or NOW_MS},
        "content": parts,
    }
    if error is not None:
        message["error"] = error
    return message


class FakeBridge:
    """In-memory stand-in for OpenCodeBridge used by pure FloorService tests."""

    def __init__(self, sessions=None, active=None, messages=None, *, page_size=None, session_fail_page=None):
        self.sessions = list(sessions or [])
        self.active = dict(active or {})
        self.messages = {sid: list(items) for sid, items in (messages or {}).items()}
        self.page_size = page_size
        self.session_fail_page = session_fail_page
        self.session_error: str | None = None
        self.active_error: str | None = None
        self.message_errors: dict[str, str] = {}
        self.api_calls: list[tuple[str, str]] = []
        self.message_calls: list[str] = []

    def api(self, method: str, path: str, *, data=None, params=None, timeout=20.0):
        self.api_calls.append((method, path))
        params = params or {}
        if path == "/api/session":
            if self.session_error:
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
        if path == "/api/session/active":
            if self.active_error:
                return ApiResult(ok=False, error=self.active_error)
            return ApiResult(ok=True, data={"data": self.active})
        return ApiResult(ok=False, error=f"unexpected {method} {path}")

    def list_messages(self, session_id: str, *, limit: int = 50, timeout: float = 15.0, cursor=None):
        self.message_calls.append(session_id)
        if session_id in self.message_errors:
            return False, None, None, self.message_errors[session_id]
        return True, list(self.messages.get(session_id, [])), None, None


def fake_services(tmp: Path, bridge: FakeBridge, secrets=()):
    return SimpleNamespace(
        bridge=bridge,
        settings=SimpleNamespace(studio_dir=tmp, data_dir=tmp / "data"),
        redact=lambda text: redact_text(text, secrets),
        redact_obj=lambda payload: redact_obj(payload, secrets),
    )


def write_task(studio: Path, task_id: str, *, title=None, projects=None, status=None, raw=None) -> Path:
    """Write a Studio task file fixture under ``<studio>/work/tasks/``."""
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


def shell_activity(command: str):
    return [
        assistant(
            [
                {
                    "type": "tool",
                    "name": "shell",
                    "state": {"status": "running", "input": {"command": command}},
                }
            ]
        )
    ]


class IdentityTests(unittest.TestCase):
    def test_studio_master_is_ember_and_agent_ids_keep_roles(self):
        ember = identity.resolve_identity("studio")
        self.assertEqual(ember["name"], "Ember")
        self.assertEqual(ember["role"], "Studio Master")
        self.assertEqual(ember["icon"], "flame")
        self.assertEqual(ember["identity_source"], "map")
        expected = {
            "chief": "Chief",
            "engineer": "Engineer",
            "webmaster": "Webmaster",
            "uiux": "UI/UX",
            "viz": "Viz",
            "reviewer": "Reviewer",
            "radar": "Radar",
        }
        for agent_id, role in expected.items():
            with self.subTest(agent=agent_id):
                resolved = identity.resolve_identity(agent_id)
                self.assertEqual(resolved["name"], role)
                self.assertEqual(resolved["role"], role)
                self.assertTrue(resolved["icon"])
                self.assertTrue(resolved["colour"].startswith("#"))

    def test_project_sessions_use_their_title_label(self):
        resolved = identity.resolve_identity("studio", title="Lab — project session")
        self.assertEqual(resolved["name"], "Lab")
        self.assertEqual(resolved["role"], "Studio Master")
        self.assertEqual(resolved["identity_source"], "project-session")
        self.assertEqual(identity.project_label_from_title("Lab — project session"), "Lab")
        self.assertEqual(identity.project_label_from_title("Demo - project session"), "Demo")
        self.assertIsNone(identity.project_label_from_title("Dashboard — Ask the Master"))
        self.assertIsNone(identity.project_label_from_title("Studio 2"))
        # Non-project studio sessions remain Ember.
        self.assertEqual(identity.resolve_identity("studio", title="Studio Deep Convo.")["name"], "Ember")

    def test_unknown_and_missing_agents_fall_back_to_id(self):
        unknown = identity.resolve_identity("mystery-bot")
        self.assertEqual(unknown["name"], "mystery-bot")
        self.assertEqual(unknown["role"], "mystery-bot")
        self.assertEqual(unknown["icon"], identity.DEFAULT_ICON)
        self.assertEqual(unknown["identity_source"], "fallback")
        missing = identity.resolve_identity(None)
        self.assertEqual(missing["name"], "unknown")
        blank = identity.resolve_identity("")
        self.assertEqual(blank["name"], "unknown")

    def test_chat_speaker_labels_use_ember_and_keep_internal_roles(self):
        speakers = identity.speaker_identities()
        self.assertEqual(speakers["master"]["name"], "Ember")
        self.assertEqual(speakers["master"]["role"], "Studio Master")
        self.assertEqual(speakers["owner"]["name"], "You")
        decorated = identity.decorate_message({"id": "m1", "role": "master", "text": "hi"})
        self.assertEqual(decorated["role"], "master")
        self.assertEqual(decorated["speaker"]["name"], "Ember")
        self.assertEqual(decorated["speaker"]["role"], "Studio Master")


class ActivityExtractionTests(unittest.TestCase):
    def test_text_tail_is_extracted_with_streaming_flag(self):
        activity = floor.extract_activity(
            [assistant([{"type": "text", "text": "Working on the floor feed"}], at_ms=NOW_MS)],
            active=True,
        )
        self.assertEqual(activity["kind"], "text")
        self.assertEqual(activity["text"], "Working on the floor feed")
        self.assertTrue(activity["streaming"])
        self.assertFalse(activity["starting"])
        self.assertFalse(activity["truncated"])
        self.assertIsNotNone(activity["at"])

    def test_reasoning_part_is_thinking(self):
        activity = floor.extract_activity(
            [assistant([{"type": "reasoning", "text": "Considering options"}])], active=True
        )
        self.assertEqual(activity["kind"], "thinking")
        self.assertEqual(activity["text"], "Considering options")

    def test_latest_part_wins_within_assistant_message(self):
        parts = [
            {"type": "reasoning", "text": "old thought"},
            {"type": "tool", "name": "read", "state": {"status": "completed", "input": {"filePath": "/home/user/Projects/studio/work/ledger.md"}}},
            {"type": "text", "text": "Newest text"},
        ]
        activity = floor.extract_activity([assistant(parts)], active=True, base="/home/user/Projects/studio")
        self.assertEqual(activity["kind"], "text")
        self.assertEqual(activity["text"], "Newest text")

    def test_tool_labels_are_readable_and_short(self):
        self.assertEqual(
            floor.tool_label("read", {"filePath": "/home/user/Projects/studio/work/ledger.md"}, base="/home/user/Projects/studio"),
            "read work/ledger.md",
        )
        self.assertEqual(floor.tool_label("edit", {"filePath": "/home/user/Projects/studio/a/b/c/d.py"}), "edit b/c/d.py")
        self.assertEqual(floor.tool_label("bash", {"command": "blood test"}), "bash: blood test")
        home = str(Path.home())
        self.assertEqual(
            floor.tool_label("bash", {"command": f"cd {home}/Projects/Demo && ls"}),
            "bash: cd ~/Projects/Demo && ls",
        )
        # Non-server-home paths are left alone (only this server's home is shortened).
        self.assertEqual(
            floor.tool_label("bash", {"command": "cat /home/other/proj/file"}),
            "bash: cat /home/other/proj/file",
        )
        self.assertEqual(floor.tool_label("grep", {"pattern": "floor_feed"}), "search floor_feed")
        self.assertEqual(floor.tool_label("glob", {"pattern": "src/**/*.py"}), "find src/**/*.py")
        self.assertEqual(floor.tool_label("webfetch", {"url": "https://example.com/path"}), "fetch example.com/path")
        self.assertEqual(floor.tool_label("unknown_tool", {}), "unknown_tool")

    def test_tool_part_activity(self):
        activity = floor.extract_activity(
            [assistant([{"type": "tool", "name": "shell", "state": {"status": "running", "input": {"command": "blood test"}}}])],
            active=True,
        )
        self.assertEqual(activity["kind"], "tool")
        self.assertEqual(activity["text"], "shell: blood test")
        self.assertEqual(activity["tool"], "shell")
        self.assertEqual(activity["tool_status"], "running")
        self.assertFalse(activity["streaming"])

    def test_long_text_is_tail_truncated_to_limit(self):
        long_text = " ".join(f"word{i}" for i in range(120))
        activity = floor.extract_activity([assistant([{"type": "text", "text": long_text}])], active=True)
        self.assertLessEqual(len(activity["text"]), floor.MAX_ACTIVITY_CHARS)
        self.assertTrue(activity["truncated"])
        self.assertTrue(activity["text"].endswith("word119"))
        self.assertNotIn("word0", activity["text"])

    def test_active_without_messages_says_starting(self):
        activity = floor.extract_activity([], active=True)
        self.assertEqual(activity["text"], "starting…")
        self.assertTrue(activity["starting"])
        self.assertTrue(activity["streaming"])
        user_only = [{"id": "msg_u", "type": "user", "text": "do it", "time": {"created": NOW_MS}}]
        activity = floor.extract_activity(user_only, active=True)
        self.assertEqual(activity["text"], "starting…")

    def test_idle_without_assistant_activity_is_none(self):
        self.assertIsNone(floor.extract_activity([], active=False))
        self.assertIsNone(floor.extract_activity([{"type": "user", "text": "hi"}], active=False))

    def test_parts_key_and_secret_redaction(self):
        message = {
            "id": "msg_parts",
            "type": "assistant",
            "time": {"created": NOW_MS},
            "parts": [{"type": "text", "text": "token ghp_1234567890abcdef leaked"}],
        }
        activity = floor.extract_activity(
            [message], active=True, redact=lambda text: redact_text(text)
        )
        self.assertIn("[redacted", activity["text"])
        self.assertNotIn("ghp_1234567890abcdef", activity["text"])

    def test_activity_delta_appended_and_replaced(self):
        self.assertEqual(
            floor.activity_delta({"kind": "text", "text": "Hello"}, {"kind": "text", "text": "Hello world"})["appended"],
            " world",
        )
        self.assertFalse(
            floor.activity_delta({"kind": "text", "text": "Hello"}, {"kind": "text", "text": "Hello world"})["replaced"]
        )
        # Sliding tail window still yields only the appended suffix.
        prev = {"kind": "text", "text": "a b c d e f g h i j"}
        cur = {"kind": "text", "text": "b c d e f g h i j k l"}
        delta = floor.activity_delta(prev, cur)
        self.assertFalse(delta["replaced"])
        self.assertEqual(delta["appended"], " k l")
        changed = floor.activity_delta(
            {"kind": "text", "text": "Something unrelated"}, {"kind": "text", "text": "Totally different text"}
        )
        self.assertTrue(changed["replaced"])
        kind_changed = floor.activity_delta(
            {"kind": "text", "text": "running tests"}, {"kind": "tool", "text": "bash: tests"}
        )
        self.assertTrue(kind_changed["replaced"])
        self.assertEqual(kind_changed["reason"], "kind_changed")

    def test_interrupted_outcome_is_error_and_unknown_source_stays_unknown(self):
        self.assertEqual(floor.derive_state(None, active_source_ok=True, outcome="interrupted"), "error")
        self.assertEqual(floor.derive_state(None, active_source_ok=True, outcome="failed"), "error")
        self.assertEqual(floor.derive_state(None, active_source_ok=True, outcome="succeeded"), "idle")
        # A failed/interrupted outcome must not override an unavailable active source.
        self.assertEqual(floor.derive_state(None, active_source_ok=False, outcome="interrupted"), "unknown")
        self.assertEqual(floor.derive_state(None, active_source_ok=False, outcome="failed"), "unknown")
        self.assertEqual(floor.derive_state("running", active_source_ok=True, outcome=None), "working")
        self.assertEqual(floor.derive_state("waiting", active_source_ok=True, outcome=None), "blocked")


class FloorServiceUnitTests(unittest.TestCase):
    def setUp(self):
        import tempfile

        tmp = tempfile.TemporaryDirectory(prefix="sd-floor-")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        install_studio_fixture(self.tmp)

    def build(self, sessions, active=None, messages=None, *, clock=None, **bridge_kw):
        bridge = FakeBridge(sessions=sessions, active=active, messages=messages, **bridge_kw)
        services = fake_services(self.tmp, bridge)
        kwargs = {"clock": clock} if clock else {}
        service = floor.FloorService(services, **kwargs)
        return service, bridge

    def test_snapshot_active_idle_parent_and_project(self):
        sessions = [
            make_session("ses_active", title="T-154a floor feed", time={"created": ms_ago(10), "updated": ms_ago(0.1)}),
            make_session("ses_master", agent="studio", title="Lab — project session", time={"created": ms_ago(10), "updated": ms_ago(0.2)}),
            make_session("ses_child", agent="reviewer", title="Review", parentID="ses_master", time={"created": ms_ago(10), "updated": ms_ago(0.3)}),
            make_session("ses_idle", agent="uiux", title="Earlier work", time={"created": ms_ago(240), "updated": ms_ago(180)}, outcome="succeeded"),
            make_session("ses_failed", agent="chief", title="Failed run", time={"created": ms_ago(30), "updated": ms_ago(1)}, outcome="failed"),
            make_session("ses_old", agent="webmaster", title="Old idle", time={"created": ms_ago(5000), "updated": ms_ago(4000)}),
            make_session("ses_archived", agent="radar", title="Archived", time={"created": ms_ago(5), "updated": ms_ago(1), "archived": ms_ago(1)}),
        ]
        active = {"ses_active": {"type": "running"}, "ses_master": {"type": "running"}, "ses_child": {"type": "running"}}
        messages = {
            "ses_active": [assistant([{"type": "text", "text": "Reading the ledger"}])],
            "ses_master": [
                assistant([
                    {"type": "tool", "name": "read", "state": {"status": "running", "input": {"filePath": "/home/user/Projects/studio/work/ledger.md"}}}
                ])
            ],
            # ses_child active with no messages yet -> "starting…"
            "ses_child": [],
        }
        service, bridge = self.build(sessions, active, messages)
        payload = service.snapshot()
        self.assertTrue(payload["available"])
        self.assertEqual(payload["status"], "ok")
        self.assertFalse(payload["stale"])
        self.assertEqual(payload["poll"]["transport"], "incremental-poll")
        self.assertGreater(payload["revision"], 0)
        self.assertEqual(payload["filters"]["total_sessions"], 6)
        # ses_old (Webmaster) is the latest Webmaster session -> kept as a roster rep.
        self.assertEqual(payload["filters"]["included"], 6)
        self.assertEqual(payload["filters"]["active"], 3)
        by_id = {agent["id"]: agent for agent in payload["agents"]}
        self.assertNotIn("ses_archived", by_id)
        roster_old = by_id["ses_old"]
        self.assertTrue(roster_old["roster"])
        self.assertEqual(roster_old["name"], "Webmaster")
        self.assertEqual(roster_old["state"], "idle")
        # Active nodes come first.
        self.assertEqual([a["id"] for a in payload["agents"][:3]], ["ses_active", "ses_master", "ses_child"])

        active_node = by_id["ses_active"]
        self.assertEqual(active_node["name"], "Engineer")
        self.assertEqual(active_node["role"], "Engineer")
        self.assertEqual(active_node["icon"], "wrench")
        self.assertEqual(active_node["state"], "working")
        self.assertTrue(active_node["active"])
        self.assertEqual(active_node["activity"]["kind"], "text")
        self.assertEqual(active_node["activity"]["text"], "Reading the ledger")
        self.assertTrue(active_node["activity"]["streaming"])
        self.assertRegex(active_node["timestamps"]["updated_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
        self.assertTrue(active_node["location"]["directory"].endswith("Projects/studio"))
        self.assertEqual(
            active_node["location"]["project"],
            {"id": "studio", "label": "Studio", "matched": False},
        )
        self.assertEqual(
            active_node["project"],
            {"id": "studio", "label": "Studio", "matched": False, "source": "path-fallback"},
        )
        self.assertIsNone(active_node["task"])

        master = by_id["ses_master"]
        self.assertEqual(master["name"], "Lab")
        self.assertEqual(master["role"], "Studio Master")
        self.assertEqual(master["identity_source"], "project-session")
        self.assertEqual(
            master["project"],
            {"id": "lab", "label": "Lab", "matched": True, "source": "title-session"},
        )
        self.assertIsNone(master["task"])
        self.assertEqual(master["activity"]["kind"], "tool")
        self.assertEqual(master["activity"]["text"], "read work/ledger.md")

        child = by_id["ses_child"]
        self.assertEqual(child["parent_id"], "ses_master")
        self.assertEqual(child["name"], "Reviewer")
        self.assertEqual(child["state"], "working")
        self.assertEqual(child["activity"]["text"], "starting…")
        self.assertTrue(child["activity"]["starting"])

        idle = by_id["ses_idle"]
        self.assertEqual(idle["state"], "idle")
        self.assertFalse(idle["active"])
        self.assertIsNone(idle["activity"])  # not fetched for old idle sessions (never invented)
        self.assertEqual(by_id["ses_failed"]["state"], "error")
        self.assertEqual(by_id["ses_failed"]["name"], "Chief")

        # Older idle sessions appear when the window is widened; archived stays out.
        wide = service.snapshot(window_hours=720, limit=30)
        wide_ids = {agent["id"] for agent in wide["agents"]}
        self.assertIn("ses_old", wide_ids)
        self.assertNotIn("ses_archived", wide_ids)
        # Limit caps the normal selection but never drops roster nodes.
        limited = service.snapshot(limit=2)
        limited_ids = [agent["id"] for agent in limited["agents"]]
        self.assertEqual(len(limited_ids), 6)
        self.assertEqual(limited_ids[:2], ["ses_active", "ses_master"])
        self.assertIn("ses_old", limited_ids)
        self.assertTrue(all(agent["roster"] for agent in limited["agents"]))

    def test_active_source_failure_is_degraded_and_never_idle(self):
        service, bridge = self.build([make_session("ses_one")])
        bridge.active_error = "opencode: connection refused"
        payload = service.snapshot()
        self.assertTrue(payload["available"])
        self.assertEqual(payload["status"], "degraded")
        self.assertTrue(payload["degraded"])
        self.assertFalse(payload["sources"]["active"]["ok"])
        self.assertIn("connection refused", payload["sources"]["active"]["error"])
        self.assertEqual(payload["agents"][0]["state"], "unknown")
        self.assertFalse(payload["agents"][0]["active"])

    def test_session_list_failure_is_unavailable_and_stale_fallback_is_marked(self):
        clock = [0.0]
        sessions = [make_session("ses_one")]
        service, bridge = self.build(sessions, messages={"ses_one": [assistant([{"type": "text", "text": "ok"}])]}, clock=lambda: clock[0])
        first = service.snapshot()
        self.assertTrue(first["available"])
        revision = first["revision"]

        bridge.session_error = "opencode api GET /api/session timed out after 8s"
        clock[0] = 5.0
        failed = service.snapshot(refresh=True)
        self.assertFalse(failed["available"])
        self.assertEqual(failed["status"], "unavailable")
        self.assertTrue(failed["stale"])
        self.assertIn("timed out", failed["error"])
        self.assertIsNotNone(failed["last_success_at"])
        self.assertTrue(failed["agents"])
        self.assertTrue(failed["agents"][0]["stale"])
        # Filters describe the agents actually served on the stale fallback.
        self.assertEqual(failed["filters"]["included"], len(failed["agents"]))
        self.assertEqual(failed["filters"]["total_sessions"], len(failed["agents"]))

        feed = service.feed(since=revision, refresh=True)
        self.assertFalse(feed["available"])
        self.assertEqual(feed["agents"], [])
        self.assertFalse(feed["reset"])

        # Unavailable + reset uses the same reset node shape as the available path.
        reset_feed = service.feed(since=None, refresh=True)
        self.assertFalse(reset_feed["available"])
        self.assertTrue(reset_feed["reset"])
        self.assertTrue(reset_feed["agents"])
        self.assertEqual(reset_feed["agents"][0]["delta"]["reason"], "reset")
        self.assertTrue(reset_feed["agents"][0]["state_changed"])

    def test_messages_failure_is_honest(self):
        service, bridge = self.build(
            [make_session("ses_active")],
            active={"ses_active": {"type": "running"}},
        )
        bridge.message_errors["ses_active"] = "opencode api GET message failed"
        payload = service.snapshot()
        self.assertTrue(payload["available"])
        self.assertEqual(payload["status"], "degraded")
        self.assertFalse(payload["sources"]["messages"]["ok"])
        self.assertEqual(payload["sources"]["messages"]["errors"], 1)
        node = payload["agents"][0]
        self.assertEqual(node["state"], "working")
        self.assertIsNone(node["activity"])
        self.assertIn("message failed", node["activity_error"])

    def test_feed_streams_deltas_new_removed_and_reset(self):
        messages = {"ses_active": [assistant([{"type": "text", "text": "Hello"}])]}
        service, bridge = self.build(
            [make_session("ses_active"), make_session("ses_master", agent="studio", title="Lab — project session")],
            active={"ses_active": {"type": "running"}},
            messages=messages,
        )
        first = service.snapshot(refresh=True)
        rev0 = first["revision"]
        # No change -> empty incremental feed.
        idle_feed = service.feed(since=rev0, refresh=True)
        self.assertFalse(idle_feed["reset"])
        self.assertTrue(idle_feed["since_applied"])
        self.assertEqual(idle_feed["agents"], [])

        # Text grows -> real appended suffix only.
        bridge.messages["ses_active"] = [assistant([{"type": "text", "text": "Hello world, working on it"}])]
        feed = service.feed(since=rev0, refresh=True)
        self.assertEqual(len(feed["agents"]), 1)
        delta = feed["agents"][0]["delta"]
        self.assertFalse(delta["replaced"])
        self.assertEqual(delta["appended"], " world, working on it")
        self.assertEqual(feed["agents"][0]["activity"]["text"], "Hello world, working on it")
        rev1 = feed["revision"]
        self.assertGreater(rev1, rev0)

        # Tool call replaces text.
        bridge.messages["ses_active"] = [
            assistant([
                {"type": "text", "text": "Hello world, working on it"},
                {"type": "tool", "name": "bash", "state": {"status": "running", "input": {"command": "blood test"}}},
            ])
        ]
        feed = service.feed(since=rev1, refresh=True)
        self.assertEqual(feed["agents"][0]["activity"]["kind"], "tool")
        self.assertEqual(feed["agents"][0]["delta"]["reason"], "kind_changed")
        self.assertTrue(feed["agents"][0]["delta"]["replaced"])
        rev2 = feed["revision"]

        # New session appears.
        bridge.sessions.append(make_session("ses_new", agent="uiux", title="Design"))
        feed = service.feed(since=rev2, refresh=True)
        new_agent = next(a for a in feed["agents"] if a["id"] == "ses_new")
        self.assertEqual(new_agent["delta"]["reason"], "new")
        self.assertEqual(new_agent["name"], "UI/UX")
        rev3 = feed["revision"]

        # Session disappears -> removed list.
        bridge.sessions = [s for s in bridge.sessions if s["id"] != "ses_master"]
        feed = service.feed(since=rev3, refresh=True)
        self.assertIn("ses_master", feed["removed"])
        rev4 = feed["revision"]

        # Stale / impossible since -> full reset.
        reset = service.feed(since=rev4 + 500, refresh=True)
        self.assertTrue(reset["reset"])
        self.assertFalse(reset["since_applied"])
        self.assertEqual(len(reset["agents"]), 2)
        self.assertEqual(reset["agents"][0]["delta"]["reason"], "reset")
        self.assertEqual(service.feed(since=None, refresh=True)["reset"], True)

    def test_session_pagination_follows_cursor_and_merges_unlisted_active(self):
        sessions = [
            make_session(f"ses_p{i}", time={"created": ms_ago(20), "updated": ms_ago(i + 0.1)})
            for i in range(5)
        ]
        messages = {s["id"]: [assistant([{"type": "text", "text": "ok " + s["id"]}])] for s in sessions}
        bridge = FakeBridge(
            sessions=sessions,
            active={"ses_missing": {"type": "running"}, "ses_p0": {"type": "running"}},
            messages=messages,
            page_size=2,
        )
        service = floor.FloorService(fake_services(self.tmp, bridge))
        payload = service.snapshot(window_hours=24, limit=60)
        ids = {agent["id"] for agent in payload["agents"]}
        self.assertTrue({f"ses_p{i}" for i in range(5)} <= ids)
        self.assertIn("ses_missing", ids)
        self.assertEqual(payload["sources"]["session"]["pages"], 3)
        self.assertEqual(payload["sources"]["session"]["returned"], 5)
        self.assertTrue(payload["sources"]["session"]["ok"])
        by_id = {agent["id"]: agent for agent in payload["agents"]}
        self.assertTrue(by_id["ses_p0"]["listed"])
        self.assertFalse(by_id["ses_missing"]["listed"])
        self.assertEqual(by_id["ses_missing"]["state"], "working")
        self.assertTrue(by_id["ses_missing"]["active"])
        self.assertEqual(by_id["ses_missing"]["name"], "unknown")
        self.assertEqual(by_id["ses_missing"]["activity"]["text"], "starting…")

    def test_partial_session_page_failure_is_degraded(self):
        sessions = [make_session("ses_a"), make_session("ses_b")]
        bridge = FakeBridge(sessions=sessions, page_size=1, session_fail_page=2)
        service = floor.FloorService(fake_services(self.tmp, bridge))
        payload = service.snapshot()
        self.assertTrue(payload["available"])
        self.assertEqual(payload["status"], "degraded")
        self.assertFalse(payload["sources"]["session"]["ok"])
        self.assertTrue(payload["sources"]["session"].get("partial"))
        self.assertIn("session page unavailable", payload["error"])
        # Only the first (newest-first) page was readable.
        self.assertEqual([a["id"] for a in payload["agents"]], ["ses_b"])

    def test_feed_reports_metadata_identity_and_parent_changes(self):
        sessions = [
            make_session("ses_m", agent="studio", title="Studio 2"),
            make_session("ses_c", agent="engineer", title="child"),
        ]
        service, bridge = self.build(
            sessions, messages={"ses_m": [assistant([{"type": "text", "text": "same"}])]}
        )
        first = service.snapshot(refresh=True)
        rev0 = first["revision"]
        # Title-only change -> identity name/source change is a feed delta.
        bridge.sessions = [
            make_session("ses_m", agent="studio", title="Lab — project session"),
            make_session("ses_c", agent="engineer", title="child"),
        ]
        feed = service.feed(since=rev0, refresh=True)
        changed = {agent["id"]: agent for agent in feed["agents"]}
        self.assertIn("ses_m", changed)
        self.assertEqual(changed["ses_m"]["name"], "Lab")
        self.assertEqual(changed["ses_m"]["identity_source"], "project-session")
        rev1 = feed["revision"]
        # Parent-only change is also a feed delta.
        bridge.sessions = [
            make_session("ses_m", agent="studio", title="Lab — project session"),
            make_session("ses_c", agent="engineer", title="child", parentID="ses_m"),
        ]
        feed = service.feed(since=rev1, refresh=True)
        changed = {agent["id"]: agent for agent in feed["agents"]}
        self.assertIn("ses_c", changed)
        self.assertEqual(changed["ses_c"]["parent_id"], "ses_m")

    def test_capped_active_sessions_are_skipped_not_starting(self):
        sessions = [
            make_session(f"ses_{i}", time={"created": ms_ago(10), "updated": ms_ago(0.1 * (i + 1))})
            for i in range(3)
        ]
        active = {s["id"]: {"type": "running"} for s in sessions}
        messages = {
            s["id"]: [assistant([{"type": "text", "text": "work " + s["id"]}])] for s in sessions
        }
        bridge = FakeBridge(sessions=sessions, active=active, messages=messages)
        service = floor.FloorService(fake_services(self.tmp, bridge))
        with mock.patch.object(floor, "MAX_ACTIVITY_FETCH", 2):
            payload = service.snapshot(refresh=True)
        self.assertEqual(len(payload["agents"]), 3)
        skipped = [agent for agent in payload["agents"] if agent["activity_skipped"]]
        self.assertEqual(len(skipped), 1)
        for node in skipped:
            self.assertEqual(node["state"], "working")
            self.assertIsNone(node["activity"])  # never a misleading "starting…"
            self.assertIsNone(node["activity_error"])
        fetched = [agent for agent in payload["agents"] if not agent["activity_skipped"]]
        self.assertEqual(len(fetched), 2)
        for node in fetched:
            self.assertEqual(node["activity"]["kind"], "text")
            self.assertFalse(node["activity"]["starting"])

    def test_collection_does_not_hold_state_lock_and_single_flights(self):
        release = threading.Event()
        entered = threading.Event()

        class BlockingBridge(FakeBridge):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self.session_calls = 0

            def api(self, method, path, *, data=None, params=None, timeout=20.0):
                if path == "/api/session":
                    self.session_calls += 1
                    if not entered.is_set():
                        entered.set()
                        release.wait(5)
                return super().api(method, path, data=data, params=params, timeout=timeout)

        bridge = BlockingBridge(sessions=[make_session("ses_a")])
        service = floor.FloorService(fake_services(self.tmp, bridge))
        results: list[dict] = []
        first = threading.Thread(target=lambda: results.append(service.snapshot(refresh=True)))
        first.start()
        self.assertTrue(entered.wait(2))
        # The state lock stays free while the OpenCode subprocess call is in flight.
        self.assertTrue(service._lock.acquire(timeout=0.5))
        service._lock.release()
        # A concurrent poller waits for the in-flight collection instead of starting another.
        second_results: list[dict] = []
        second = threading.Thread(target=lambda: second_results.append(service.snapshot()))
        second.start()
        time.sleep(0.05)
        self.assertEqual(bridge.session_calls, 1)
        release.set()
        first.join(5)
        second.join(5)
        self.assertEqual(len(results), 1)
        self.assertEqual(len(second_results), 1)
        self.assertTrue(second_results[0]["available"])
        self.assertEqual(sum(1 for _, path in bridge.api_calls if path == "/api/session"), 1)

    def test_cache_ttl_reuses_collection_until_expired(self):
        clock = [0.0]
        service, bridge = self.build(
            [make_session("ses_active")],
            active={"ses_active": {"type": "running"}},
            messages={"ses_active": [assistant([{"type": "text", "text": "tick"}])]},
            clock=lambda: clock[0],
        )
        service.snapshot()
        api_count = len(bridge.api_calls)
        service.snapshot()
        self.assertEqual(len(bridge.api_calls), api_count)  # cached within TTL
        clock[0] = floor.FLOOR_CACHE_TTL + 0.1
        service.snapshot()
        self.assertEqual(len(bridge.api_calls), api_count + 2)
        # refresh=1 bypasses the cache.
        service.snapshot(refresh=True)
        self.assertEqual(len(bridge.api_calls), api_count + 4)

    def test_snapshot_tasks_cache_feed_exclusion_and_revision(self):
        clock = [0.0]
        service, bridge = self.build(
            [make_session("ses_active")],
            active={"ses_active": {"type": "running"}},
            messages={"ses_active": [assistant([{"type": "text", "text": "tick"}])]},
            clock=lambda: clock[0],
        )
        first = service.snapshot()
        tasks = first["tasks"]
        self.assertTrue(tasks["ok"])
        self.assertTrue(tasks["available"])
        self.assertIsNone(tasks["error"])
        # Fixture ledger: T-1 in progress + 2 waiting-on-owner rows.
        self.assertEqual(tasks["counts"], {"running": 1, "waiting": 2, "backlog": 0})
        self.assertEqual(tasks["groups"]["running"][0]["id"], "T-1")
        self.assertEqual(tasks["groups"]["running"][0]["section"], "active")
        self.assertEqual(tasks["groups"]["running"][0]["projects"], ["demo"])
        self.assertEqual(tasks["groups"]["running"][0]["owner"], "engineer")
        self.assertEqual(
            [item["id"] for item in tasks["groups"]["waiting"]],
            ["waiting-2", "waiting-1"],
        )
        self.assertRegex(first["tasks_rev"], r"^[0-9a-f]{12}$")
        rev = first["tasks_rev"]

        # Task list is snapshot-only: the per-node feed never carries it.
        feed = service.feed(since=None)
        self.assertNotIn("tasks", feed)
        self.assertNotIn("tasks_rev", feed)

        # Ledger changed inside the ~5 s tasks cache window -> cached.
        ledger = self.tmp / "work" / "ledger.md"
        original = ledger.read_text(encoding="utf-8")
        ledger.write_text(
            original.replace(
                "| T-1 | Sample control-plane task |",
                "| T-2 | Second running task | studio-dash | engineer | in progress | next |\n"
                "| T-1 | Sample control-plane task |",
            ),
            encoding="utf-8",
        )
        clock[0] = 1.5
        second = service.snapshot()
        self.assertEqual(second["tasks"]["counts"]["running"], 1)
        self.assertEqual(second["tasks_rev"], rev)
        self.assertEqual(second["tasks"]["updated_at"], tasks["updated_at"])

        # After the tasks cache expires the new row appears and the revision changes.
        clock[0] = floor.TASKS_CACHE_TTL + 0.5
        third = service.snapshot()
        self.assertEqual(third["tasks"]["counts"]["running"], 2)
        self.assertNotEqual(third["tasks_rev"], rev)
        self.assertEqual(
            [item["id"] for item in third["tasks"]["groups"]["running"]], ["T-2", "T-1"]
        )

        # refresh=1 bypasses the tasks cache too.
        ledger.write_text(
            original.replace(
                "| T-1 | Sample control-plane task |",
                "| T-3 | Third running task | studio-dash | engineer | in progress | next |\n"
                "| T-2 | Second running task | studio-dash | engineer | in progress | next |\n"
                "| T-1 | Sample control-plane task |",
            ),
            encoding="utf-8",
        )
        refreshed = service.snapshot(refresh=True)
        self.assertEqual(refreshed["tasks"]["counts"]["running"], 3)
        self.assertNotEqual(refreshed["tasks_rev"], third["tasks_rev"])

    def test_snapshot_tasks_are_redacted_and_missing_ledger_is_honest(self):
        ledger = self.tmp / "work" / "ledger.md"
        ledger.write_text(
            "# Ledger\n\n## Active\n\n"
            "| ID | Task | Projects | Owner | Status | Next step / link |\n"
            "| --- | --- | --- | --- | --- | --- |\n"
            "| T-20261224-001 | Leak supersecretvalue here | studio-dash | engineer | in progress | next |\n",
            encoding="utf-8",
        )
        bridge = FakeBridge(sessions=[make_session("ses_one")])
        services = fake_services(self.tmp, bridge, secrets=("supersecretvalue",))
        service = floor.FloorService(services)
        payload = services.redact_obj(service.snapshot())
        self.assertNotIn("supersecretvalue", json.dumps(payload["tasks"]))

        ledger.unlink()
        missing_service = floor.FloorService(services)
        missing = missing_service.snapshot(refresh=True)
        self.assertTrue(missing["available"])  # OpenCode agents still fine
        self.assertFalse(missing["tasks"]["ok"])
        self.assertFalse(missing["tasks"]["available"])
        self.assertEqual(missing["tasks"]["error"], "ledger not found")
        self.assertEqual(
            missing["tasks"]["groups"], {"running": [], "waiting": [], "backlog": []}
        )

    def test_secrets_are_redacted_from_activity_title_and_errors(self):
        sessions = [
            make_session(
                "ses_active",
                title="Fix ghp_1234567890abcdef leak",
                time={"created": ms_ago(5), "updated": ms_ago(0.1)},
            )
        ]
        bridge = FakeBridge(
            sessions=sessions,
            active={"ses_active": {"type": "running"}},
            messages={
                "ses_active": [
                    assistant([{"type": "text", "text": "Using token sk-abcdefghijklmno and password=hunter2"}])
                ]
            },
        )
        services = fake_services(self.tmp, bridge, secrets=("supersecretvalue",))
        service = floor.FloorService(services)
        payload = services.redact_obj(service.snapshot())
        blob = str(payload)
        for secret in ("ghp_1234567890abcdef", "sk-abcdefghijklmno", "hunter2", "supersecretvalue"):
            self.assertNotIn(secret, blob)
        node = payload["agents"][0]
        self.assertIn("[redacted", node["title"])
        self.assertIn("[redacted", node["activity"]["text"])
        # The persisted last-known cache is redacted too (built from the redacted snapshot data).
        cache_path = self.tmp / "data" / "floor-last.json"
        self.assertTrue(cache_path.is_file())
        cache_text = cache_path.read_text(encoding="utf-8")
        for secret in ("ghp_1234567890abcdef", "sk-abcdefghijklmno", "hunter2", "supersecretvalue"):
            self.assertNotIn(secret, cache_text)

    def test_last_known_cache_written_on_success_atomically(self):
        service, _bridge = self.build(
            [make_session("ses_one", title="Sample")],
            messages={"ses_one": [assistant([{"type": "text", "text": "ok"}])]},
        )
        payload = service.snapshot(refresh=True)
        self.assertTrue(payload["available"])
        cache_path = self.tmp / "data" / "floor-last.json"
        self.assertTrue(cache_path.is_file())
        # Atomic write: no temp files left beside the cache.
        self.assertEqual([p.name for p in cache_path.parent.iterdir()], ["floor-last.json"])
        record = json.loads(cache_path.read_text(encoding="utf-8"))
        self.assertEqual(record["schema"], floor.FLOOR_LAST_SCHEMA)
        self.assertEqual(record["generated_at"], payload["last_success_at"])
        self.assertEqual(record["identity_version"], floor.IDENTITY_VERSION)
        self.assertEqual(record["activity_limits"], {"max_chars": floor.MAX_ACTIVITY_CHARS})
        self.assertEqual([agent["session_id"] for agent in record["agents"]], ["ses_one"])
        self.assertFalse(any(agent.get("stale") for agent in record["agents"]))

    def test_fresh_service_serves_disk_last_known_when_bridge_fails(self):
        service, _bridge = self.build(
            [make_session("ses_one", title="Known agent")],
            active={"ses_one": {"type": "running"}},
            messages={"ses_one": [assistant([{"type": "text", "text": "working"}])]},
        )
        first = service.snapshot(refresh=True)
        self.assertTrue(first["available"])
        cache_path = self.tmp / "data" / "floor-last.json"
        cache_before = cache_path.read_text(encoding="utf-8")

        failing = FakeBridge(sessions=[])
        failing.session_error = "opencode api GET /api/session timed out after 6s"
        fresh_service = floor.FloorService(fake_services(self.tmp, failing))
        stale = fresh_service.snapshot()
        self.assertFalse(stale["available"])
        self.assertEqual(stale["status"], "unavailable")
        self.assertTrue(stale["stale"])
        self.assertIn("timed out", stale["error"])
        self.assertEqual(stale["last_success_at"], first["last_success_at"])
        self.assertEqual([agent["id"] for agent in stale["agents"]], ["ses_one"])
        self.assertTrue(all(agent["stale"] for agent in stale["agents"]))
        self.assertEqual(stale["filters"]["total_sessions"], 1)
        self.assertEqual(stale["filters"]["included"], 1)
        # Tasks stay live from the local ledger, independent of the OpenCode bridge.
        self.assertTrue(stale["tasks"]["ok"])
        self.assertTrue(stale["tasks"]["available"])
        self.assertEqual(stale["tasks"]["counts"]["running"], 1)
        # The failed collection does not rewrite/corrupt the persisted cache.
        self.assertEqual(cache_path.read_text(encoding="utf-8"), cache_before)

        # Feed semantics stay the same: reset returns reset-shaped stale nodes; a live since
        # without reset returns no agents.
        reset_feed = fresh_service.feed(since=None)
        self.assertFalse(reset_feed["available"])
        self.assertTrue(reset_feed["reset"])
        self.assertTrue(reset_feed["stale"])
        self.assertEqual([agent["id"] for agent in reset_feed["agents"]], ["ses_one"])
        self.assertTrue(reset_feed["agents"][0]["stale"])
        self.assertEqual(reset_feed["agents"][0]["delta"]["reason"], "reset")
        self.assertTrue(reset_feed["agents"][0]["state_changed"])
        live_feed = fresh_service.feed(since=0)
        self.assertFalse(live_feed["available"])
        self.assertEqual(live_feed["agents"], [])

    def test_corrupt_or_missing_last_known_cache_is_honestly_unavailable(self):
        cache_path = self.tmp / "data" / "floor-last.json"
        failing = FakeBridge(sessions=[])
        failing.session_error = "opencode unavailable"
        missing = floor.FloorService(fake_services(self.tmp, failing)).snapshot()
        self.assertFalse(missing["available"])
        self.assertEqual(missing["status"], "unavailable")
        self.assertFalse(missing["stale"])
        self.assertIsNone(missing["last_success_at"])
        self.assertEqual(missing["agents"], [])

        corrupt_payloads = [
            "{not json",
            "[]",
            '"text"',
            json.dumps({"schema": 2, "generated_at": "2026-12-23T00:00:00Z", "agents": []}),
            json.dumps({"schema": 1, "generated_at": "", "agents": []}),
            json.dumps({"schema": 1, "generated_at": "2026-12-23T00:00:00Z", "agents": "nope"}),
            json.dumps(
                {"schema": 1, "generated_at": "2026-12-23T00:00:00Z", "agents": ["not a dict"]}
            ),
            json.dumps(
                {
                    "schema": 1,
                    "generated_at": "2026-12-23T00:00:00Z",
                    "agents": [{"id": "ses_one", "session_id": ""}],
                }
            ),
        ]
        for raw in corrupt_payloads:
            with self.subTest(raw=raw):
                cache_path.parent.mkdir(parents=True, exist_ok=True)
                cache_path.write_text(raw, encoding="utf-8")
                payload = floor.FloorService(fake_services(self.tmp, failing)).snapshot()
                self.assertFalse(payload["available"])
                self.assertEqual(payload["status"], "unavailable")
                self.assertFalse(payload["stale"])
                self.assertIsNone(payload["last_success_at"])
                self.assertEqual(payload["agents"], [])

    def test_fresh_success_replaces_disk_cache_and_memory(self):
        service, _bridge = self.build(
            [make_session("ses_old", title="Old")],
            messages={"ses_old": [assistant([{"type": "text", "text": "old"}])]},
        )
        service.snapshot(refresh=True)
        cache_path = self.tmp / "data" / "floor-last.json"
        self.assertEqual(
            [agent["session_id"] for agent in json.loads(cache_path.read_text())["agents"]],
            ["ses_old"],
        )

        # Fresh service with the bridge failing first picks up the disk last-known agents.
        fresh_bridge = FakeBridge(sessions=[])
        fresh_bridge.session_error = "opencode unavailable"
        fresh_service = floor.FloorService(fake_services(self.tmp, fresh_bridge))
        stale = fresh_service.snapshot()
        self.assertEqual([agent["id"] for agent in stale["agents"]], ["ses_old"])

        # Bridge recovers: live success overwrites both memory and disk.
        fresh_bridge.session_error = None
        fresh_bridge.sessions = [make_session("ses_new", title="New")]
        fresh_bridge.messages = {"ses_new": [assistant([{"type": "text", "text": "new"}])]}
        live = fresh_service.snapshot(refresh=True)
        self.assertTrue(live["available"])
        self.assertEqual(live["status"], "ok")
        self.assertFalse(live["stale"])
        self.assertEqual([agent["id"] for agent in live["agents"]], ["ses_new"])
        record = json.loads(cache_path.read_text(encoding="utf-8"))
        self.assertEqual([agent["session_id"] for agent in record["agents"]], ["ses_new"])

        # A later failure uses the fresh in-memory success, not the old disk cache.
        fresh_bridge.session_error = "opencode unavailable again"
        failed = fresh_service.snapshot(refresh=True)
        self.assertTrue(failed["stale"])
        self.assertEqual(failed["last_success_at"], live["last_success_at"])
        self.assertEqual([agent["id"] for agent in failed["agents"]], ["ses_new"])

    def test_last_known_cache_size_cap_and_write_failure_are_graceful(self):
        service, bridge = self.build(
            [make_session("ses_one", title="One")],
            messages={"ses_one": [assistant([{"type": "text", "text": "one"}])]},
        )
        service.snapshot(refresh=True)
        cache_path = self.tmp / "data" / "floor-last.json"
        before = cache_path.read_text(encoding="utf-8")

        # Oversized snapshot: the write is skipped, leaving the previous bounded cache intact.
        bridge.sessions = [make_session("ses_two", title="Two")]
        bridge.messages = {"ses_two": [assistant([{"type": "text", "text": "two"}])]}
        with mock.patch.object(floor, "FLOOR_LAST_MAX_BYTES", 100):
            updated = service.snapshot(refresh=True)
        self.assertTrue(updated["available"])
        self.assertEqual(cache_path.read_text(encoding="utf-8"), before)

        # An oversized/corrupt cache file is ignored on read (honest unavailable fallback).
        with mock.patch.object(floor, "FLOOR_LAST_MAX_BYTES", 20):
            failing = FakeBridge(sessions=[])
            failing.session_error = "opencode unavailable"
            capped = floor.FloorService(fake_services(self.tmp, failing)).snapshot()
        self.assertFalse(capped["available"])
        self.assertFalse(capped["stale"])
        self.assertEqual(capped["agents"], [])

        # Disk write failures never fail a live collection.
        with mock.patch.object(floor, "write_json_atomic", side_effect=OSError("disk full")):
            live = service.snapshot(refresh=True)
        self.assertTrue(live["available"])
        self.assertEqual(cache_path.read_text(encoding="utf-8"), before)


    # --- core roster --------------------------------------------------------

    def test_roster_keeps_every_core_agent_outside_window(self):
        sessions = [
            make_session("ses_ember", agent="studio", title="Studio coordination", time={"created": ms_ago(30), "updated": ms_ago(5)}),
            make_session("ses_chief", agent="chief", title="Chief — Studio coordination", time={"created": ms_ago(3000), "updated": ms_ago(2000)}),
            make_session("ses_eng", agent="engineer", title="Active work", time={"created": ms_ago(30), "updated": ms_ago(0.1)}),
            make_session("ses_eng_old", agent="engineer", title="Older engineer work", time={"created": ms_ago(3000), "updated": ms_ago(2500)}),
            make_session("ses_web", agent="webmaster", title="Website", time={"created": ms_ago(3000), "updated": ms_ago(1900)}),
            make_session("ses_uiux", agent="uiux", title="UI work", time={"created": ms_ago(3000), "updated": ms_ago(1800)}),
            make_session("ses_viz", agent="viz", title="Charts", time={"created": ms_ago(3000), "updated": ms_ago(1700)}),
            make_session("ses_rev", agent="reviewer", title="Review", time={"created": ms_ago(3000), "updated": ms_ago(1600)}),
            make_session("ses_radar", agent="radar", title="Radar sweep", time={"created": ms_ago(3000), "updated": ms_ago(1500)}),
            make_session("ses_helper", agent="mystery-bot", title="Helper", time={"created": ms_ago(30), "updated": ms_ago(2)}),
        ]
        service, _bridge = self.build(sessions)
        payload = service.snapshot()
        by_id = {agent["id"]: agent for agent in payload["agents"]}
        # Every core agent has a roster rep, even far outside the 24h window.
        self.assertEqual(
            set(floor.CORE_AGENT_IDS),
            {"studio", "chief", "engineer", "webmaster", "uiux", "viz", "reviewer", "radar"},
        )
        expected = {
            "studio": "ses_ember",
            "chief": "ses_chief",
            "engineer": "ses_eng",
            "webmaster": "ses_web",
            "uiux": "ses_uiux",
            "viz": "ses_viz",
            "reviewer": "ses_rev",
            "radar": "ses_radar",
        }
        for agent_id, sid in expected.items():
            with self.subTest(agent=agent_id):
                node = by_id[sid]
                self.assertEqual(node["agent"], agent_id)
                self.assertTrue(node["roster"])
                self.assertFalse(node["active"])
                self.assertEqual(node["state"], "idle")
                self.assertTrue(node["timestamps"]["updated_at"])
                self.assertGreater(node["timestamps"]["updated_ms"], 0)
        # Non-core and non-latest nodes carry explicit roster:false / stay filtered.
        self.assertFalse(by_id["ses_helper"]["roster"])
        self.assertNotIn("ses_eng_old", by_id)
        self.assertEqual(by_id["ses_viz"]["name"], "Viz")
        self.assertEqual(by_id["ses_viz"]["role"], "Viz")
        self.assertEqual(by_id["ses_viz"]["identity_source"], "map")
        # Counts stay honest: real sessions only.
        self.assertEqual(payload["filters"]["total_sessions"], 10)
        self.assertEqual(payload["filters"]["included"], 9)
        self.assertEqual(payload["filters"]["included"], len(payload["agents"]))

    def test_roster_picks_latest_session_and_marks_in_window_latest(self):
        sessions = [
            # Chief: two out-of-window sessions -> only the latest is the roster rep.
            make_session("ses_chief_old", agent="chief", time={"created": ms_ago(4000), "updated": ms_ago(2000)}),
            make_session("ses_chief_older", agent="chief", time={"created": ms_ago(5000), "updated": ms_ago(3000)}),
            # Webmaster: latest is in-window, an older one is out-of-window.
            make_session("ses_web_new", agent="webmaster", time={"created": ms_ago(120), "updated": ms_ago(60)}),
            make_session("ses_web_old", agent="webmaster", time={"created": ms_ago(2000), "updated": ms_ago(1500)}),
            # Studio: both in-window; only the latest is marked roster.
            make_session("ses_studio_new", agent="studio", time={"created": ms_ago(300), "updated": ms_ago(120)}),
            make_session("ses_studio_old", agent="studio", time={"created": ms_ago(400), "updated": ms_ago(300)}),
        ]
        service, _bridge = self.build(sessions)
        payload = service.snapshot()
        by_id = {agent["id"]: agent for agent in payload["agents"]}
        self.assertEqual(set(by_id), {"ses_chief_old", "ses_web_new", "ses_studio_new", "ses_studio_old"})
        self.assertNotIn("ses_chief_older", by_id)
        self.assertTrue(by_id["ses_chief_old"]["roster"])
        self.assertTrue(by_id["ses_web_new"]["roster"])
        self.assertTrue(by_id["ses_studio_new"]["roster"])
        self.assertFalse(by_id["ses_studio_old"]["roster"])
        # The older out-of-window Webmaster session is dropped (not the roster rep).
        self.assertNotIn("ses_web_old", by_id)

    def test_roster_bypasses_limit_cap(self):
        sessions = [
            make_session("ses_noise", agent="mystery-bot", title="Noise", time={"created": ms_ago(5), "updated": ms_ago(0.01)}),
            make_session("ses_chief", agent="chief", time={"created": ms_ago(4000), "updated": ms_ago(2000)}),
            make_session("ses_eng", agent="engineer", time={"created": ms_ago(4000), "updated": ms_ago(1900)}),
            make_session("ses_web", agent="webmaster", time={"created": ms_ago(4000), "updated": ms_ago(1800)}),
        ]
        service, _bridge = self.build(sessions)
        payload = service.snapshot(limit=1)
        ids = [agent["id"] for agent in payload["agents"]]
        self.assertEqual(len(ids), 4)
        self.assertEqual(ids[0], "ses_noise")  # normal selection capped at limit=1
        self.assertEqual(set(ids[1:]), {"ses_chief", "ses_eng", "ses_web"})
        self.assertEqual(payload["filters"]["limit"], 1)
        self.assertEqual(payload["filters"]["included"], 4)
        self.assertEqual(payload["filters"]["total_sessions"], 4)
        # Deterministic order: roster extras follow their existing (updated desc) order.
        self.assertEqual(ids[1:], ["ses_web", "ses_eng", "ses_chief"])
        # A zero limit still keeps the roster and drops non-roster nodes.
        zero = service.snapshot(limit=0)
        zero_ids = {agent["id"] for agent in zero["agents"]}
        self.assertEqual(zero_ids, {"ses_chief", "ses_eng", "ses_web"})

    def test_roster_excludes_archived_and_missing_agents(self):
        sessions = [
            make_session(
                "ses_chief_arch",
                agent="chief",
                time={"created": ms_ago(10), "updated": ms_ago(0.1), "archived": ms_ago(0.5)},
            ),
            make_session(
                "ses_eng_arch",
                agent="engineer",
                time={"created": ms_ago(10), "updated": ms_ago(0.1), "archived": ms_ago(0.5)},
            ),
            make_session(
                "ses_eng_live",
                agent="engineer",
                title="Old but not archived",
                time={"created": ms_ago(4000), "updated": ms_ago(3000)},
            ),
            make_session("ses_viz_arch", agent="viz", time={"created": ms_ago(10), "updated": ms_ago(0.1), "archived": ms_ago(0.5)}),
        ]
        service, _bridge = self.build(sessions)
        payload = service.snapshot()
        by_id = {agent["id"]: agent for agent in payload["agents"]}
        # Archived-only core agents have no roster node at all.
        self.assertNotIn("ses_chief_arch", by_id)
        self.assertNotIn("ses_viz_arch", by_id)
        self.assertNotIn("ses_eng_arch", by_id)
        engineer = [agent for agent in payload["agents"] if agent.get("agent") == "engineer"]
        self.assertEqual([agent["id"] for agent in engineer], ["ses_eng_live"])
        self.assertTrue(engineer[0]["roster"])
        # Core agents with no sessions at all produce nothing.
        for agent_id in ("studio", "webmaster", "uiux", "reviewer", "radar"):
            self.assertFalse(any(agent.get("agent") == agent_id for agent in payload["agents"]))

    def test_roster_survives_stale_disk_cache_and_reset_feed(self):
        sessions = [
            make_session("ses_chief", agent="chief", title="Chief — Studio coordination", time={"created": ms_ago(4000), "updated": ms_ago(2000)}),
            make_session("ses_eng", agent="engineer", title="Recent work", time={"created": ms_ago(30), "updated": ms_ago(0.1)}),
        ]
        service, _bridge = self.build(sessions)
        first = service.snapshot(refresh=True)
        self.assertTrue(first["available"])
        cache_path = self.tmp / "data" / "floor-last.json"
        record = json.loads(cache_path.read_text(encoding="utf-8"))
        by_cache = {agent["session_id"]: agent for agent in record["agents"]}
        self.assertTrue(by_cache["ses_chief"]["roster"])
        self.assertTrue(by_cache["ses_eng"]["roster"])

        failing = FakeBridge(sessions=[])
        failing.session_error = "opencode unavailable"
        fresh_service = floor.FloorService(fake_services(self.tmp, failing))
        stale = fresh_service.snapshot()
        self.assertFalse(stale["available"])
        self.assertTrue(stale["stale"])
        stale_by_id = {agent["id"]: agent for agent in stale["agents"]}
        self.assertIn("ses_chief", stale_by_id)
        self.assertTrue(stale_by_id["ses_chief"]["roster"])
        self.assertTrue(stale_by_id["ses_chief"]["stale"])
        self.assertEqual(stale_by_id["ses_chief"]["state"], "idle")
        self.assertEqual(stale["filters"]["included"], len(stale["agents"]))

        reset_feed = fresh_service.feed(since=None)
        self.assertFalse(reset_feed["available"])
        self.assertTrue(reset_feed["reset"])
        feed_by_id = {agent["id"]: agent for agent in reset_feed["agents"]}
        self.assertTrue(feed_by_id["ses_chief"]["roster"])

        # Live reset feed also carries roster flags.
        live_feed = service.feed(since=None, refresh=True)
        self.assertTrue(live_feed["reset"])
        live_by_id = {agent["id"]: agent for agent in live_feed["agents"]}
        self.assertTrue(live_by_id["ses_chief"]["roster"])
        self.assertEqual(live_by_id["ses_chief"]["delta"]["reason"], "reset")

    def test_malformed_disk_cache_agents_are_safe(self):
        cache_path = self.tmp / "data" / "floor-last.json"
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        record = {
            "schema": 1,
            "generated_at": "2026-12-23T00:00:00Z",
            "revision": 3,
            "agents": [
                {
                    "id": "ses_one",
                    "session_id": "ses_one",
                    "agent": "chief",
                    "timestamps": "not a dict",
                    "active": False,
                },
                {
                    "id": "ses_two",
                    "session_id": "ses_two",
                    "agent": "engineer",
                    "timestamps": {"updated_ms": "bad", "updated_at": None},
                    "roster": "yes",
                },
            ],
        }
        cache_path.write_text(json.dumps(record), encoding="utf-8")
        failing = FakeBridge(sessions=[])
        failing.session_error = "opencode unavailable"
        service = floor.FloorService(fake_services(self.tmp, failing))
        payload = service.snapshot()
        self.assertFalse(payload["available"])
        self.assertTrue(payload["stale"])
        served = {agent["id"]: agent for agent in payload["agents"]}
        self.assertEqual(set(served), {"ses_one", "ses_two"})
        self.assertEqual(served["ses_one"]["timestamps"], {})
        self.assertFalse(served["ses_two"]["roster"])
        self.assertFalse(served["ses_one"]["roster"])
        self.assertEqual(payload["filters"]["included"], 2)
        self.assertEqual(payload["filters"]["total_sessions"], 2)


class ProjectTaskDerivationTests(unittest.TestCase):
    def setUp(self):
        import tempfile

        tmp = tempfile.TemporaryDirectory(prefix="sd-floor-pt-")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        install_studio_fixture(self.tmp)

    def build(self, sessions, active=None, messages=None, *, secrets=(), clock=None):
        bridge = FakeBridge(sessions=sessions, active=active, messages=messages)
        services = fake_services(self.tmp, bridge, secrets=secrets)
        kwargs = {"clock": clock} if clock else {}
        service = floor.FloorService(services, **kwargs)
        return service, bridge, services

    def snapshot_nodes(self, service):
        payload = service.snapshot(refresh=True)
        self.assertTrue(payload["available"])
        return {agent["id"]: agent for agent in payload["agents"]}

    def test_task_ids_resolve_header_project_status_and_slice_suffix(self):
        write_task(
            self.tmp,
            "T-20261223-146",
            title="T-20261223-146 — Demo desktop: stale Windows update hint",
            projects="demo (desktop `DesktopUpdates.installHint()`)",
            status="in progress — fix queued",
        )
        write_task(
            self.tmp,
            "T-20261221-119",
            title="T-20261221-119 — Full security review & hardening: site → app → app DB",
            projects="site, demo (app + `sample.db`/packs), studio/GitHub/Cloudflare config",
            status="in progress — Phase 2 app audit",
        )
        write_task(
            self.tmp,
            "T-20261223-157",
            title="T-20261223-157 — The Floor: show the task and project on every agent card/node",
            projects="studio-dash (`~/Projects/Dash`, `example/studio-dash`)",
            status="planned — slice 1 dispatched",
        )
        write_task(
            self.tmp,
            "T-20261222-130",
            title="T-20261222-130 — Studio dashboard MVP",
            projects="studio (new surface, likely a small web app on the Linux host)",
            status="merged",
        )
        sessions = [
            make_session("ses_master", agent="studio", title="Studio Deep Convo.", parentID=None),
            make_session("ses_146", title="T-146 Windows update hint fix", parentID="ses_master"),
            make_session("ses_full", title="T-20261223-146 follow-up", parentID="ses_master"),
            make_session("ses_119", title="T-119 Phase 2 app security audit", parentID="ses_master"),
            make_session("ses_119_hint", title="T-119 Phase 2 app security audit review", parentID="ses_master"),
            make_session("ses_130", title="Studio dashboard MVP (T-20261222-130)", parentID="ses_master"),
            make_session("ses_157", title="T-157a floor task+project fields", parentID="ses_master"),
        ]
        messages = {
            "ses_119": shell_activity(
                "cd ~/Projects/.worktrees/demo/T-20261221-119-phase2 && ls"
            ),
        }
        service, _bridge, _services = self.build(sessions, messages=messages)
        by_id = self.snapshot_nodes(service)

        node_146 = by_id["ses_146"]
        self.assertEqual(
            node_146["task"],
            {
                "id": "T-20261223-146",
                "title": "Demo desktop: stale Windows update hint",
                "status": "in progress — fix queued",
                "source": "title",
            },
        )
        self.assertEqual(
            node_146["project"],
            {"id": "demo", "label": "Demo", "matched": True, "source": "task"},
        )
        # Full T-YYYYMMDD-NNN in the title resolves the same task file.
        self.assertEqual(by_id["ses_full"]["task"]["id"], "T-20261223-146")
        # Short T-id + slice letter resolves the base task file.
        node_157 = by_id["ses_157"]
        self.assertEqual(node_157["task"]["id"], "T-20261223-157")
        self.assertEqual(node_157["task"]["title"], "The Floor: show the task and project on every agent card/node")
        self.assertEqual(
            node_157["project"],
            {"id": "studio-dash", "label": "Studio Dashboard", "matched": True, "source": "task"},
        )
        # Multi-project task is narrowed by the real worktree path in the activity text.
        node_119 = by_id["ses_119"]
        self.assertEqual(node_119["task"]["id"], "T-20261221-119")
        self.assertEqual(
            node_119["task"]["title"],
            "Full security review & hardening: site → app → app DB",
        )
        self.assertEqual(node_119["task"]["status"], "in progress — Phase 2 app audit")
        self.assertEqual(
            node_119["project"],
            {"id": "demo", "label": "Demo", "matched": True, "source": "task"},
        )
        # Without a worktree path, the task's own annotation ("demo (app + ...)")
        # narrows the title's "app security audit" to Demo; multi-project tasks never
        # guess silently when nothing matches.
        self.assertEqual(by_id["ses_119_hint"]["project"]["id"], "demo")
        self.assertEqual(by_id["ses_119_hint"]["project"]["source"], "task")
        self.assertEqual(by_id["ses_119_hint"]["task"]["id"], "T-20261221-119")
        # A task line that only says the studio fallback yields to a registry alias in the title.
        self.assertEqual(
            by_id["ses_130"]["project"],
            {"id": "studio-dash", "label": "Studio Dashboard", "matched": True, "source": "title-alias"},
        )
        # The studio master has no task and resolves to the honest Studio fallback.
        master = by_id["ses_master"]
        self.assertIsNone(master["task"])
        self.assertEqual(master["project"]["id"], "studio")
        self.assertEqual(master["project"]["label"], "Studio")
        self.assertFalse(master["project"]["matched"])

    def test_project_session_title_alias_and_parent_inheritance(self):
        sessions = [
            make_session("ses_bs_master", agent="studio", title="Lab — project session"),
            make_session("ses_bs_worker", title="Lab S2 page generator", parentID="ses_bs_master"),
            make_session("ses_bs_child", title="Write release notes", parentID="ses_bs_master"),
            make_session("ses_dash", title="Studio Dashboard polish"),
            make_session("ses_site", title="Site deploy fix"),
            make_session("ses_mystery", agent="studio", title="Mystery — project session"),
        ]
        service, _bridge, _services = self.build(sessions)
        by_id = self.snapshot_nodes(service)

        self.assertEqual(
            by_id["ses_bs_master"]["project"],
            {"id": "lab", "label": "Lab", "matched": True, "source": "title-session"},
        )
        self.assertIsNone(by_id["ses_bs_master"]["task"])
        self.assertEqual(
            by_id["ses_bs_worker"]["project"],
            {"id": "lab", "label": "Lab", "matched": True, "source": "title-alias"},
        )
        self.assertEqual(
            by_id["ses_bs_child"]["project"],
            {"id": "lab", "label": "Lab", "matched": True, "source": "parent"},
        )
        # Longest alias wins: "Studio Dashboard" beats the bare "Studio" fallback.
        self.assertEqual(
            by_id["ses_dash"]["project"],
            {"id": "studio-dash", "label": "Studio Dashboard", "matched": True, "source": "title-alias"},
        )
        self.assertEqual(by_id["ses_site"]["project"]["id"], "site")
        self.assertEqual(by_id["ses_site"]["project"]["source"], "title-alias")
        # An unknown "<Label> — project session" never invents a project: path fallback only.
        self.assertEqual(
            by_id["ses_mystery"]["project"],
            {"id": "studio", "label": "Studio", "matched": False, "source": "path-fallback"},
        )

    def test_worktree_paths_mac_paths_studio_fallback_and_unknown_null(self):
        sessions = [
            make_session(
                "ses_wt_loc",
                title="Frontend work",
                location={"directory": "/home/user/Projects/.worktrees/demo/T-20261221-121"},
            ),
            make_session(
                "ses_wt_act",
                title="Night shift",
                location={"directory": "/home/user/Projects/studio"},
            ),
            make_session(
                "ses_mac_demo",
                title="Morning sync",
                location={"directory": "/Users/someone/Projects/Demo"},
            ),
            make_session(
                "ses_mac_dash",
                title="Morning sync",
                location={"directory": "/Users/someone/Projects/Dash"},
            ),
            make_session(
                "ses_mac_studio",
                title="Morning sync",
                location={"directory": "/Users/someone/Projects/studio"},
            ),
            make_session(
                "ses_linux_studio",
                title="Morning sync",
                location={"directory": "/home/user/Projects/studio"},
            ),
            make_session(
                "ses_unknown_dir",
                title="Misc catch-up",
                location={"directory": "/opt/scratch/sandbox"},
            ),
        ]
        messages = {
            "ses_wt_act": shell_activity(
                "cd ~/Projects/.worktrees/lab/T-20261223-156 && blood test"
            )
        }
        service, _bridge, _services = self.build(sessions, messages=messages)
        by_id = self.snapshot_nodes(service)

        self.assertEqual(
            by_id["ses_wt_loc"]["project"],
            {"id": "demo", "label": "Demo", "matched": True, "source": "worktree-path"},
        )
        self.assertEqual(
            by_id["ses_wt_loc"]["location"]["project"],
            {"id": "demo", "label": "Demo", "matched": True},
        )
        self.assertEqual(
            by_id["ses_wt_act"]["project"],
            {"id": "lab", "label": "Lab", "matched": True, "source": "worktree-path"},
        )
        # Mac-style /Users/<user>/Projects paths map to the same registry projects.
        self.assertEqual(
            by_id["ses_mac_demo"]["project"],
            {"id": "demo", "label": "Demo", "matched": True, "source": "worktree-path"},
        )
        self.assertEqual(
            by_id["ses_mac_demo"]["location"]["project"],
            {"id": "demo", "label": "Demo", "matched": True},
        )
        self.assertEqual(by_id["ses_mac_dash"]["project"]["id"], "studio-dash")
        self.assertEqual(by_id["ses_mac_dash"]["project"]["source"], "worktree-path")
        for sid in ("ses_mac_studio", "ses_linux_studio"):
            with self.subTest(sid=sid):
                self.assertEqual(
                    by_id[sid]["project"],
                    {"id": "studio", "label": "Studio", "matched": False, "source": "path-fallback"},
                )
                self.assertEqual(
                    by_id[sid]["location"]["project"],
                    {"id": "studio", "label": "Studio", "matched": False},
                )
        # Unknown directory: nothing invented, no basename label.
        unknown = by_id["ses_unknown_dir"]
        self.assertIsNone(unknown["project"])
        self.assertEqual(
            unknown["location"]["project"],
            {"id": None, "label": None, "matched": False},
        )

    def test_parent_inheritance_and_cycles(self):
        write_task(
            self.tmp,
            "T-20261223-146",
            title="T-20261223-146 — Demo desktop: stale Windows update hint",
            projects="demo",
            status="in progress",
        )
        sessions = [
            make_session("ses_parent", title="T-146 Windows update hint fix"),
            make_session("ses_child", agent="reviewer", title="Run desktop tests", parentID="ses_parent"),
            make_session("ses_grand", agent="engineer", title="Review tests", parentID="ses_child"),
            make_session("ses_own_id", title="T-20261223-999 something else", parentID="ses_parent"),
            make_session("ses_cyc_a", title="Loop A", parentID="ses_cyc_b"),
            make_session("ses_cyc_b", title="Loop B", parentID="ses_cyc_a"),
        ]
        service, _bridge, _services = self.build(sessions)
        by_id = self.snapshot_nodes(service)

        self.assertEqual(by_id["ses_parent"]["project"]["source"], "task")
        child = by_id["ses_child"]
        # The inherited task's Project(s) header resolves the project (task step before parent step).
        self.assertEqual(
            child["project"],
            {"id": "demo", "label": "Demo", "matched": True, "source": "task"},
        )
        self.assertEqual(
            child["task"],
            {
                "id": "T-20261223-146",
                "title": "Demo desktop: stale Windows update hint",
                "status": "in progress",
                "source": "parent",
            },
        )
        grandchild = by_id["ses_grand"]
        self.assertEqual(grandchild["project"]["source"], "task")
        self.assertEqual(grandchild["project"]["id"], "demo")
        self.assertEqual(grandchild["task"]["id"], "T-20261223-146")
        self.assertEqual(grandchild["task"]["source"], "parent")
        # A title naming its own (missing) task id does not inherit the parent's task.
        own = by_id["ses_own_id"]
        self.assertIsNone(own["task"])
        self.assertEqual(own["project"]["source"], "parent")
        # Parent cycles terminate honestly instead of recursing forever.
        for sid in ("ses_cyc_a", "ses_cyc_b"):
            self.assertIsNone(by_id[sid]["task"])
            self.assertEqual(by_id[sid]["project"]["id"], "studio")
            self.assertFalse(by_id[sid]["project"]["matched"])
            self.assertIn(by_id[sid]["project"]["source"], {"path-fallback", "parent"})

    def test_missing_malformed_and_ambiguous_task_files(self):
        write_task(
            self.tmp,
            "T-20261223-998",
            raw=(
                "# T-20261223-998 — Messy task header\n\n"
                "- Status: in progress (no bold markers)\n"
                "- Projects: demo\n\n"
                "## Body\n\n"
                "- **Status:** body status must be ignored\n"
            ),
        )
        write_task(self.tmp, "T-20261223-997", raw="not really a task file\njust some text\n")
        write_task(self.tmp, "T-20261222-131", title="T-20261222-131 — First 131", projects="demo")
        write_task(self.tmp, "T-20261223-131", title="T-20261223-131 — Second 131", projects="site")
        sessions = [
            make_session("ses_missing", title="T-20261223-999 fix the thing"),
            make_session("ses_malformed", title="T-998 tidy up"),
            make_session("ses_garbage", title="T-997 junk file"),
            make_session("ses_ambiguous", title="T-131 sync"),
            make_session("ses_parent", title="T-20261223-131 parent task"),
            make_session("ses_child_ambig", title="T-131 child", parentID="ses_parent"),
        ]
        service, _bridge, _services = self.build(sessions)
        by_id = self.snapshot_nodes(service)

        self.assertIsNone(by_id["ses_missing"]["task"])
        self.assertEqual(by_id["ses_missing"]["project"]["source"], "path-fallback")
        malformed = by_id["ses_malformed"]
        self.assertEqual(
            malformed["task"],
            {
                "id": "T-20261223-998",
                "title": "Messy task header",
                "status": "in progress (no bold markers)",
                "source": "title",
            },
        )
        self.assertEqual(malformed["project"]["id"], "demo")
        self.assertEqual(malformed["project"]["source"], "task")
        garbage = by_id["ses_garbage"]
        self.assertEqual(
            garbage["task"],
            {"id": "T-20261223-997", "title": None, "status": None, "source": "title"},
        )
        self.assertEqual(garbage["project"]["source"], "path-fallback")
        # Ambiguous short id (two task files end in -131) resolves nothing: never guess.
        self.assertIsNone(by_id["ses_ambiguous"]["task"])
        self.assertIsNone(by_id["ses_child_ambig"]["task"])

    def test_revision_signature_tracks_task_and_project_changes(self):
        write_task(
            self.tmp,
            "T-20261223-146",
            title="T-20261223-146 — Demo desktop: stale Windows update hint",
            projects="demo",
            status="planned",
        )
        sessions = [
            make_session("ses_master", agent="studio", title="Studio Deep Convo."),
            make_session("ses_worker", title="T-146 Windows update hint fix", parentID="ses_master"),
        ]
        service, bridge, _services = self.build(sessions)
        first = service.snapshot(refresh=True)
        rev0 = first["revision"]
        first_nodes = {agent["id"]: agent for agent in first["agents"]}
        self.assertEqual(first_nodes["ses_worker"]["task"]["status"], "planned")

        # Task file status change -> feed delta for the worker node.
        write_task(
            self.tmp,
            "T-20261223-146",
            title="T-20261223-146 — Demo desktop: stale Windows update hint",
            projects="demo",
            status="in progress — fixing now",
        )
        feed = service.feed(since=rev0, refresh=True)
        changed = {agent["id"]: agent for agent in feed["agents"]}
        self.assertIn("ses_worker", changed)
        self.assertEqual(changed["ses_worker"]["task"]["status"], "in progress — fixing now")
        self.assertEqual(changed["ses_worker"]["project"]["id"], "demo")
        rev1 = feed["revision"]
        self.assertGreater(rev1, rev0)

        # Title change -> different project (and no task) -> another feed delta.
        bridge.sessions = [
            make_session("ses_master", agent="studio", title="Studio Deep Convo."),
            make_session("ses_worker", title="Lab S2 page generator", parentID="ses_master"),
        ]
        feed = service.feed(since=rev1, refresh=True)
        changed = {agent["id"]: agent for agent in feed["agents"]}
        self.assertIn("ses_worker", changed)
        self.assertEqual(
            changed["ses_worker"]["project"],
            {"id": "lab", "label": "Lab", "matched": True, "source": "title-alias"},
        )
        self.assertIsNone(changed["ses_worker"]["task"])

    def test_task_text_is_redacted(self):
        write_task(
            self.tmp,
            "T-20261223-996",
            title="T-20261223-996 — Fix token ghp_1234567890abcdef leak",
            projects="demo",
            status="blocked on ghp_1234567890abcdef",
        )
        service, _bridge, _services = self.build(
            [make_session("ses_secret", title="T-996 handle token")],
            secrets=("supersecretvalue",),
        )
        payload = service.snapshot(refresh=True)
        blob = str(payload)
        self.assertNotIn("ghp_1234567890abcdef", blob)
        node = next(a for a in payload["agents"] if a["id"] == "ses_secret")
        self.assertIn("[redacted", node["task"]["title"])
        self.assertIn("[redacted", node["task"]["status"])


class FloorTasksTests(unittest.TestCase):
    """Ledger-derived task list (running / waiting / backlog) for the Floor snapshot."""

    ACTIVE_HEADER = (
        "| ID | Task | Projects | Owner | Status | Next step / link |\n"
        "| --- | --- | --- | --- | --- | --- |\n"
    )

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="sd-floor-tasks-")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        install_studio_fixture(self.tmp)
        self.ledger = self.tmp / "work" / "ledger.md"

    def write_ledger(self, text: str) -> None:
        self.ledger.write_text(text, encoding="utf-8")

    def active_row(self, task_id, title, projects, owner, status):
        return f"| {task_id} | {title} | {projects} | {owner} | {status} | next |\n"

    def build(self, **kwargs):
        return floor.build_floor_tasks(self.tmp, **kwargs)

    def test_classification_across_status_keywords(self):
        cases = {
            "running": [
                "in progress",
                "in progress — merged slice A; paused later",
                "in review",
                "review-ready (green) — awaiting merge",
                "building",
                "dispatched",
                "investigating",
                "PR #13 opened — reviewer dispatched",
            ],
            "waiting": [
                "waiting",
                "blocked",
                "on hold — v1.2.0 reverted",
                "awaiting owner",
                "paused",
                "blocked by CI",
            ],
            "backlog": [
                "queued",
                "queued (next sprint)",
                "backlog (amber; owner direction)",
                "planned (green, docs only)",
                "proposal only",
                "idea / discussion — analysis only",
                "discussing with owner",
                "not approved yet",
                "audit complete; slices queued",
            ],
            "ignore": [
                "done — all local CI green",
                "merged — PR #1",
                "merged + live — PR #12 (reviewer APPROVE; in progress notes)",
                "closed 2026-12-24 — verified",
                "dropped — old design replaced",
                "verified",
                "rejected",
                "Phase 0 merged (fe1f415)",
            ],
        }
        for expected, statuses in cases.items():
            for status in statuses:
                with self.subTest(expected=expected, status=status):
                    self.assertEqual(floor.classify_task_status(status), expected)
        for ambiguous in (
            "",
            "   ",
            "fixed — something happened",
            "mystery status",
            "queued and blocked",
            "phase x — merged and in progress",
        ):
            with self.subTest(ambiguous=ambiguous):
                self.assertIsNone(floor.classify_task_status(ambiguous))

    def test_active_rows_groups_ignore_malformed_and_item_shape(self):
        rows = "".join(
            [
                self.active_row("T-20261224-001", "**Bold** task with `code`", "demo, site", "engineer", "in progress"),
                self.active_row("T-20261224-002", "Reviewer dispatched task", "site (later demo UI)", "uiux/reviewer", "PR opened — reviewer dispatched"),
                self.active_row("T-20261224-003", "Blocked task", "demo / CI", "webmaster", "blocked"),
                self.active_row("T-20261224-004", "Held task", "demo, studio", "studio", "on hold — paused"),
                self.active_row("T-20261224-005", "Queued task", "unknownproj, lab", "engineer", "queued (next sprint)"),
                self.active_row("T-20261224-006", "Proposal task", "studio", "studio", "discussing with owner — proposal only"),
                self.active_row("T-20261224-007", "Merged task", "demo", "engineer", "merged — reviewer APPROVE; next in progress"),
                self.active_row("T-20261224-008", "Done task", "demo", "engineer", "done — all green"),
                self.active_row("T-20261224-009", "Dropped task", "site", "webmaster", "dropped — superseded"),
                self.active_row("T-20261224-010", "Fixed task", "demo", "engineer", "fixed — mystery status"),
                "| | Empty id | demo | engineer | in progress | next |\n",
                "| T-20261224-011 | | demo | engineer | in progress | next |\n",
                "| T-20261224-012 | Short row |\n",
                "| ID | Task | Projects | Owner | Status | Next step / link |\n",
            ]
        )
        self.write_ledger(f"# Ledger\n\n## Active\n\n{self.ACTIVE_HEADER}{rows}\n")
        payload = self.build()
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["available"])
        self.assertIsNone(payload["error"])
        self.assertRegex(payload["updated_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
        self.assertEqual(payload["counts"], {"running": 2, "waiting": 2, "backlog": 2})
        self.assertEqual(
            [item["id"] for item in payload["groups"]["running"]],
            ["T-20261224-002", "T-20261224-001"],
        )
        self.assertEqual(
            [item["id"] for item in payload["groups"]["waiting"]],
            ["T-20261224-004", "T-20261224-003"],
        )
        self.assertEqual(
            [item["id"] for item in payload["groups"]["backlog"]],
            ["T-20261224-006", "T-20261224-005"],
        )
        expected_keys = {"id", "title", "projects", "owner", "status", "section"}
        for group, items in payload["groups"].items():
            for item in items:
                self.assertEqual(set(item), expected_keys, (group, item))
                self.assertEqual(item["section"], "active")
        by_id = {item["id"]: item for items in payload["groups"].values() for item in items}
        first = by_id["T-20261224-001"]
        self.assertEqual(first["title"], "Bold task with code")
        self.assertEqual(first["projects"], ["demo", "site"])
        self.assertEqual(first["owner"], "engineer")
        self.assertEqual(first["status"], "in progress")
        self.assertEqual(by_id["T-20261224-002"]["projects"], ["site"])
        self.assertEqual(by_id["T-20261224-003"]["projects"], ["demo"])
        self.assertEqual(by_id["T-20261224-004"]["projects"], ["demo", "studio"])
        self.assertEqual(by_id["T-20261224-005"]["projects"], ["lab"])
        # Ignored, ambiguous and malformed rows never appear.
        for absent in ("T-20261224-007", "T-20261224-008", "T-20261224-009", "T-20261224-010", "T-20261224-011", "T-20261224-012"):
            self.assertNotIn(absent, by_id)

    def test_waiting_on_owner_and_blocked_tables(self):
        self.write_ledger(
            """# Ledger

## Active

| ID | Task | Projects | Owner | Status | Next step / link |
| --- | --- | --- | --- | --- | --- |
| T-20261224-001 | Running task | studio-dash | engineer | in progress | next |

## Waiting on owner

| ID | Question | Projects | Risk | Asked | Next step |
| --- | --- | --- | --- | --- | --- |
| — | **Security H-1 (High):** do the [thing](https://example.com/x) | demo / CI | amber (CI/infra + security) | 2026-12-24 | next |
| T-3 | Explicit decision row | site | question | 2026-12-23 | next |
| — | Second generated question | studio-dash | amber | 2026-12-23 | next |

## Blocked

| ID | Task | Projects | Blocked by | Next step |
| --- | --- | --- | --- | --- |
| _None._ | | | | |
| — | Blocked thing **now** | demo | owner decision on key | next |
| T-20261224-099 | Other blocked task | site | merge gate | |
| — | | | missing title | |
"""
        )
        payload = self.build()
        waiting = payload["groups"]["waiting"]
        self.assertEqual(payload["counts"], {"running": 1, "waiting": 5, "backlog": 0})
        by_id = {item["id"]: item for item in waiting}
        self.assertEqual(
            set(by_id),
            {"waiting-1", "waiting-2", "T-3", "blocked-1", "T-20261224-099"},
        )
        first = by_id["waiting-1"]
        self.assertEqual(first["title"], "Security H-1 (High): do the thing")
        self.assertEqual(first["projects"], ["demo"])
        self.assertEqual(first["owner"], "owner")
        self.assertEqual(first["status"], "amber (CI/infra + security)")
        self.assertEqual(first["section"], "waiting")
        self.assertEqual(by_id["T-3"]["section"], "waiting")
        self.assertEqual(by_id["waiting-2"]["title"], "Second generated question")
        blocked = by_id["blocked-1"]
        self.assertEqual(blocked["title"], "Blocked thing now")
        self.assertEqual(blocked["status"], "blocked by: owner decision on key")
        self.assertEqual(blocked["owner"], "")
        self.assertEqual(blocked["section"], "blocked")
        self.assertEqual(blocked["projects"], ["demo"])
        self.assertEqual(by_id["T-20261224-099"]["status"], "blocked by: merge gate")
        # Deterministic order: id descending (then source).
        ids = [item["id"] for item in waiting]
        self.assertEqual(ids, sorted(ids, reverse=True))

    def test_markdown_stripped_truncated_and_redacted(self):
        long_title = "word " * 60
        long_status = "in progress — " + ("detail " * 40)
        long_owner = "engineer/" * 20
        self.write_ledger(
            "# Ledger\n\n## Active\n\n"
            + self.ACTIVE_HEADER
            + f"| T-20261224-001 | See [docs](https://example.com/x?token=abc) and <a href=\"https://evil.example\">HTML</a>, **bold**, *ital* and `code`\\nplus https://bare.example/secret and token supersecret | studio-dash | {long_owner} | {long_status} | next |\n"
            + f"| T-20261224-002 | {long_title} | studio-dash | engineer | in progress | next |\n"
        )
        payload = self.build(redact=lambda value: value.replace("supersecret", "[redacted]"))
        by_id = {item["id"]: item for item in payload["groups"]["running"]}
        stripped = by_id["T-20261224-001"]
        self.assertIn("See docs and", stripped["title"])
        self.assertIn("HTML", stripped["title"])
        self.assertIn("bold", stripped["title"])
        self.assertIn("ital", stripped["title"])
        self.assertIn("code", stripped["title"])
        self.assertIn("[redacted]", stripped["title"])
        dumped = json.dumps(payload)
        for forbidden in (
            "http://",
            "https://",
            "example.com",
            "bare.example",
            "supersecret",
            "<a",
            "`",
            "**",
        ):
            self.assertNotIn(forbidden, dumped)
        self.assertNotIn("\n", stripped["title"])
        self.assertLessEqual(len(stripped["title"]), floor.MAX_TASK_TITLE_CHARS)
        self.assertLessEqual(len(stripped["status"]), floor.MAX_TASK_STATUS_CHARS)
        self.assertLessEqual(len(stripped["owner"]), floor.MAX_TASK_OWNER_CHARS)
        self.assertTrue(stripped["status"].endswith("…"))
        self.assertTrue(stripped["owner"].endswith("…"))
        long_item = by_id["T-20261224-002"]
        self.assertLessEqual(len(long_item["title"]), floor.MAX_TASK_TITLE_CHARS)
        self.assertTrue(long_item["title"].endswith("…"))
        self.assertLessEqual(len(long_item["status"]), floor.MAX_TASK_STATUS_CHARS)

    def test_missing_unreadable_and_empty_ledger(self):
        self.ledger.unlink()
        missing = self.build()
        self.assertFalse(missing["ok"])
        self.assertFalse(missing["available"])
        self.assertEqual(missing["error"], "ledger not found")
        self.assertEqual(missing["counts"], {"running": 0, "waiting": 0, "backlog": 0})
        self.assertEqual(
            missing["groups"], {"running": [], "waiting": [], "backlog": []}
        )
        self.assertRegex(missing["updated_at"], r"^\d{4}-\d{2}-\d{2}T")

        self.write_ledger("# Ledger\n")
        with mock.patch.object(Path, "open", side_effect=OSError("permission denied")):
            unreadable = self.build()
        self.assertFalse(unreadable["ok"])
        self.assertFalse(unreadable["available"])
        self.assertEqual(unreadable["error"], "cannot read ledger")
        self.assertEqual(unreadable["groups"], {"running": [], "waiting": [], "backlog": []})

        self.write_ledger("")
        empty = self.build()
        self.assertTrue(empty["ok"])
        self.assertTrue(empty["available"])
        self.assertIsNone(empty["error"])
        self.assertEqual(empty["counts"], {"running": 0, "waiting": 0, "backlog": 0})
        self.assertEqual(empty["groups"], {"running": [], "waiting": [], "backlog": []})

        self.write_ledger("# Ledger\n\nNothing pending here.\n")
        no_tables = self.build()
        self.assertTrue(no_tables["ok"])
        self.assertTrue(no_tables["available"])
        self.assertEqual(no_tables["counts"], {"running": 0, "waiting": 0, "backlog": 0})

    def test_caps_and_deterministic_sort(self):
        rows = "".join(
            self.active_row(
                f"T-20260101-{i:03d}", f"Task {i}", "demo", "engineer", "in progress"
            )
            for i in range(1, 61)
        )
        self.write_ledger(f"# Ledger\n\n## Active\n\n{self.ACTIVE_HEADER}{rows}\n")
        payload = self.build()
        running = payload["groups"]["running"]
        self.assertEqual(payload["counts"]["running"], 60)
        self.assertEqual(len(running), floor.MAX_TASKS_PER_GROUP)
        self.assertEqual(running[0]["id"], "T-20260101-060")
        self.assertEqual(running[-1]["id"], "T-20260101-011")
        self.assertEqual(
            [item["id"] for item in running],
            sorted((item["id"] for item in running), reverse=True),
        )
        again = self.build()
        self.assertEqual(floor.tasks_revision(payload), floor.tasks_revision(again))

    def test_generated_ids_sort_numerically(self):
        waiting_rows = "".join(
            f"| — | Question {i} | demo | question | 2026-12-23 | next |\n"
            for i in range(1, 13)
        )
        blocked_rows = "".join(
            f"| — | Blocked {i} | demo | reason {i} | next |\n"
            for i in range(1, 12)
        )
        self.write_ledger(
            "# Ledger\n\n## Waiting on owner\n\n"
            "| ID | Question | Projects | Risk | Asked | Next step |\n"
            "| --- | --- | --- | --- | --- | --- |\n"
            f"{waiting_rows}\n## Blocked\n\n"
            "| ID | Task | Projects | Blocked by | Next step |\n"
            "| --- | --- | --- | --- | --- |\n"
            f"{blocked_rows}"
        )
        payload = self.build()
        ids = [item["id"] for item in payload["groups"]["waiting"]]
        self.assertEqual(
            ids,
            [f"waiting-{n}" for n in range(12, 0, -1)]
            + [f"blocked-{n}" for n in range(11, 0, -1)],
        )
        self.assertLess(ids.index("waiting-10"), ids.index("waiting-9"))
        self.assertLess(ids.index("blocked-10"), ids.index("blocked-9"))
        self.assertEqual(payload["counts"]["waiting"], 23)

    def test_ledger_read_cap_and_invalid_utf8(self):
        # Oversized ledger degrades honestly instead of being half-parsed.
        self.write_ledger("# Ledger\n\n" + "x" * 500)
        with mock.patch.object(floor, "LEDGER_READ_BYTES", 200):
            too_large = self.build()
        self.assertFalse(too_large["ok"])
        self.assertFalse(too_large["available"])
        self.assertEqual(too_large["error"], "ledger too large")
        self.assertEqual(too_large["counts"], {"running": 0, "waiting": 0, "backlog": 0})
        self.assertEqual(too_large["groups"], {"running": [], "waiting": [], "backlog": []})

        # Exactly at the cap is still read.
        ledger_text = (
            "# Ledger\n\n## Active\n\n"
            + self.ACTIVE_HEADER
            + self.active_row("T-20261224-001", "Fits", "demo", "engineer", "in progress")
        )
        raw = ledger_text.encode("utf-8")
        self.ledger.write_bytes(raw)
        with mock.patch.object(floor, "LEDGER_READ_BYTES", len(raw)):
            fits = self.build()
        self.assertTrue(fits["ok"])
        self.assertEqual(fits["counts"]["running"], 1)

        # Invalid UTF-8 bytes are replaced rather than failing the whole ledger.
        bad_utf8 = (
            "# Ledger\n\n## Active\n\n"
            + self.ACTIVE_HEADER
            + "| T-20261224-002 | Bad \xff byte task | demo | engineer | in progress | next |\n"
        )
        self.ledger.write_bytes(bad_utf8.encode("latin-1"))
        found = self.build()
        self.assertTrue(found["ok"])
        self.assertTrue(found["available"])
        self.assertIsNone(found["error"])
        self.assertEqual(found["counts"]["running"], 1)
        self.assertEqual(found["groups"]["running"][0]["title"], "Bad \ufffd byte task")

    def test_duplicate_rows_deduped_and_stable_generated_ids(self):
        row = self.active_row("T-20261224-001", "Same task", "demo", "engineer", "in progress")
        renamed = self.active_row("T-20261224-001", "Same id new title", "demo", "engineer", "in progress")
        waiting = (
            "| — | First question | demo | question | 2026-12-23 | next |\n"
            "| — | Second question | demo | question | 2026-12-23 | next |\n"
        )
        self.write_ledger(
            f"# Ledger\n\n## Active\n\n{self.ACTIVE_HEADER}{row}{row}{renamed}\n"
            "## Waiting on owner\n\n"
            "| ID | Question | Projects | Risk | Asked | Next step |\n"
            "| --- | --- | --- | --- | --- | --- |\n"
            f"{waiting}"
        )
        payload = self.build()
        self.assertEqual(payload["counts"]["running"], 2)
        self.assertEqual(
            [item["title"] for item in payload["groups"]["running"]],
            ["Same task", "Same id new title"],
        )
        self.assertEqual(
            [item["id"] for item in payload["groups"]["waiting"]],
            ["waiting-2", "waiting-1"],
        )
        again = self.build()
        self.assertEqual(payload["groups"], again["groups"])


class FloorApiTests(ControlTestCase):
    def _floor_config(self, *, text="Hello floor", active=None, sessions=None, messages=None):
        sessions = sessions if sessions is not None else [
            {
                "id": "ses_active",
                "title": "T-154a floor feed",
                "agent": "engineer",
                "location": {"directory": str(self.studio)},
                "time": {"created": ms_ago(10), "updated": ms_ago(0.1)},
            },
            {
                "id": "ses_master",
                "title": "Lab — project session",
                "agent": "studio",
                "location": {"directory": str(self.studio)},
                "time": {"created": ms_ago(20), "updated": ms_ago(2)},
            },
        ]
        if messages is None:
            messages = {
                "ses_active": [assistant([{"type": "text", "text": text}])],
                "ses_master": [],
            }
        return {
            "session_list": sessions,
            "active_sessions": active if active is not None else {"ses_active": {"type": "running"}},
            "session_messages": messages,
        }

    def test_snapshot_feed_and_validation(self):
        self.fakes.write_config("opencode", self._floor_config())
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins/floor")
        self.assertEqual(code, 200, payload)
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["available"])
        self.assertEqual(payload["status"], "ok")
        by_id = {a["id"]: a for a in payload["agents"]}
        self.assertEqual(by_id["ses_active"]["name"], "Engineer")
        self.assertEqual(by_id["ses_active"]["activity"]["text"], "Hello floor")
        self.assertEqual(by_id["ses_master"]["name"], "Lab")
        self.assertEqual(by_id["ses_master"]["role"], "Studio Master")
        self.assertEqual(by_id["ses_master"]["state"], "idle")
        revision = payload["revision"]

        # Grow the real OpenCode text and poll the incremental feed.
        cfg = self._floor_config(text="Hello floor, streaming now")
        self.fakes.write_config("opencode", cfg)
        code, feed = self.get_json(port, f"/api/plugins/floor/feed?since={revision}&refresh=1")
        self.assertEqual(code, 200, feed)
        self.assertFalse(feed["reset"])
        self.assertEqual(len(feed["agents"]), 1)
        self.assertEqual(feed["agents"][0]["id"], "ses_active")
        self.assertEqual(feed["agents"][0]["delta"]["appended"], ", streaming now")
        self.assertFalse(feed["agents"][0]["delta"]["replaced"])

        code, bad = self.get_json(port, "/api/plugins/floor?limit=0")
        self.assertEqual(code, 400)
        self.assertEqual(bad["error"], "invalid_limit")
        code, bad = self.get_json(port, "/api/plugins/floor?window_hours=9999")
        self.assertEqual(code, 400)
        self.assertEqual(bad["error"], "invalid_window_hours")
        code, bad = self.get_json(port, "/api/plugins/floor/feed?since=abc")
        self.assertEqual(code, 400)
        self.assertEqual(bad["error"], "invalid_since")

        # Plugin registry lists the floor routes.
        code, info = self.get_json(port, "/api/plugins")
        self.assertEqual(code, 200)
        floor_info = next(p for p in info["plugins"] if p["id"] == "floor")
        route_paths = {(r["method"], r["path"]) for r in floor_info["routes"]}
        self.assertIn(("GET", "/api/plugins/floor"), route_paths)
        self.assertIn(("GET", "/api/plugins/floor/feed"), route_paths)
        self.assertEqual(floor_info["capabilities"], ["read"])

    def test_api_unavailable_reports_honest_failure(self):
        self.fakes.write_config(
            "opencode",
            {"sessions_fail": True, "sessions_error": "service offline", **self._floor_config()},
        )
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins/floor")
        self.assertEqual(code, 200)
        self.assertFalse(payload["available"])
        self.assertEqual(payload["status"], "unavailable")
        self.assertIn("service offline", payload["error"])
        self.assertEqual(payload["agents"], [])
        self.assertFalse(payload["sources"]["session"]["ok"])

    def test_active_failure_degraded_and_too_large_body_free(self):
        self.fakes.write_config(
            "opencode",
            {"active_fail": True, "active_error": "active endpoint down", **self._floor_config()},
        )
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins/floor")
        self.assertEqual(code, 200)
        self.assertTrue(payload["available"])
        self.assertEqual(payload["status"], "degraded")
        self.assertEqual(payload["agents"][0]["state"], "unknown")
        self.assertIn("active endpoint down", payload["sources"]["active"]["error"])

    def test_http_pagination_and_unlisted_active_are_included(self):
        sessions = [
            {
                "id": f"ses_s{i}",
                "title": f"Session {i}",
                "agent": "engineer",
                "location": {"directory": str(self.studio)},
                "time": {"created": ms_ago(20), "updated": ms_ago(i + 0.1)},
            }
            for i in range(5)
        ]
        messages = {s["id"]: [] for s in sessions}
        messages["ses_not_listed"] = []
        self.fakes.write_config(
            "opencode",
            {
                "session_list": sessions,
                "session_page_size": 2,
                "active_sessions": {
                    # ses_s0 is on the last page (order=desc pages of 2); the other is not listed at all.
                    "ses_s0": {"type": "running"},
                    "ses_not_listed": {"type": "running"},
                },
                "session_messages": messages,
            },
        )
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins/floor")
        self.assertEqual(code, 200, payload)
        self.assertEqual(payload["sources"]["session"]["pages"], 3)
        self.assertEqual(payload["sources"]["session"]["returned"], 5)
        by_id = {agent["id"]: agent for agent in payload["agents"]}
        for i in range(5):
            self.assertIn(f"ses_s{i}", by_id)
        self.assertIn("ses_not_listed", by_id)
        self.assertTrue(by_id["ses_s0"]["listed"])
        self.assertTrue(by_id["ses_s0"]["active"])
        self.assertFalse(by_id["ses_not_listed"]["listed"])
        self.assertTrue(by_id["ses_not_listed"]["active"])
        self.assertEqual(by_id["ses_not_listed"]["state"], "working")

    def test_snapshot_includes_ledger_tasks_and_feed_omits_them(self):
        self.fakes.write_config("opencode", self._floor_config())
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins/floor")
        self.assertEqual(code, 200, payload)
        tasks = payload["tasks"]
        self.assertTrue(tasks["ok"])
        self.assertTrue(tasks["available"])
        self.assertEqual(tasks["counts"], {"running": 1, "waiting": 2, "backlog": 0})
        self.assertEqual(tasks["groups"]["running"][0]["id"], "T-1")
        self.assertEqual(
            set(tasks["groups"]["running"][0]),
            {"id", "title", "projects", "owner", "status", "section"},
        )
        self.assertEqual(
            [item["id"] for item in tasks["groups"]["waiting"]], ["waiting-2", "waiting-1"]
        )
        self.assertEqual(tasks["groups"]["waiting"][0]["owner"], "owner")
        self.assertRegex(payload["tasks_rev"], r"^[0-9a-f]{12}$")

        code, feed = self.get_json(port, "/api/plugins/floor/feed")
        self.assertEqual(code, 200, feed)
        self.assertNotIn("tasks", feed)
        self.assertNotIn("tasks_rev", feed)

    def test_snapshot_tasks_unavailable_when_ledger_missing(self):
        self.fakes.write_config("opencode", self._floor_config())
        (self.studio / "work" / "ledger.md").unlink()
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins/floor")
        self.assertEqual(code, 200, payload)
        self.assertTrue(payload["available"])
        tasks = payload["tasks"]
        self.assertFalse(tasks["ok"])
        self.assertFalse(tasks["available"])
        self.assertEqual(tasks["error"], "ledger not found")
        self.assertEqual(tasks["counts"], {"running": 0, "waiting": 0, "backlog": 0})
        self.assertEqual(tasks["groups"], {"running": [], "waiting": [], "backlog": []})
        self.assertRegex(payload["tasks_rev"], r"^[0-9a-f]{12}$")

    def test_floor_routes_are_pin_gated(self):
        self.fakes.write_config("opencode", self._floor_config())
        _, port = self.start_server(host="0.0.0.0", pin="4821")
        for path in ("/api/plugins/floor", "/api/plugins/floor/feed"):
            with self.subTest(path=path):
                code, _, raw = self.request(port, "GET", path)
                self.assertEqual(code, 401)
                self.assertEqual(self.json_body(raw)["error"], "pin_required")
                code, payload = self.get_json(port, path, headers={"X-DASH-PIN": "4821"})
                self.assertEqual(code, 200)
                self.assertTrue(payload["ok"])

    def test_ask_speaker_labels_use_ember(self):
        self.fakes.write_config("opencode", {"echo": True, "polls_before_reply": 1})
        _, port = self.start_server()
        payload = self.ask_send(port, "Hello there")
        self.assertEqual(payload["speakers"]["master"]["name"], "Ember")
        self.assertEqual(payload["speakers"]["master"]["role"], "Studio Master")
        self.assertEqual(payload["message"]["speaker"]["name"], "You")
        self.assertEqual(payload["reply"]["speaker"]["name"], "Ember")
        self.assertEqual(payload["reply"]["speaker"]["role"], "Studio Master")
        done = self.wait_reply(port, payload["reply"]["id"])
        self.assertEqual(done["status"], "done")

        code, thread = self.get_json(port, "/api/plugins/ask/thread")
        self.assertEqual(code, 200)
        self.assertEqual(thread["speakers"]["master"]["name"], "Ember")
        self.assertEqual(thread["speakers"]["master"]["role"], "Studio Master")
        master = next(m for m in thread["messages"] if m["role"] == "master")
        self.assertEqual(master["speaker"]["name"], "Ember")
        self.assertEqual(master["speaker"]["role"], "Studio Master")
        owner = next(m for m in thread["messages"] if m["role"] == "owner")
        self.assertEqual(owner["speaker"]["name"], "You")
        # Internal roles are unchanged for compatibility.
        self.assertEqual(master["role"], "master")
        self.assertEqual(owner["role"], "owner")


if __name__ == "__main__":
    unittest.main()
