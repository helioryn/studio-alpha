"""Tests for the Monitor plugin: parsers, thresholds, service collection, history ring, API."""

from __future__ import annotations

import json
import os
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from studiodashboard import config, monitor
from studiodashboard.core import ApiResult, CommandResult
from studiodashboard.monitor import (
    DASHBOARD_UNIT,
    HISTORY_RING,
    MONITOR_SCHEMA,
    MonitorService,
    classify_ports,
    combine_states,
    eval_context_percent,
    eval_db_growth,
    eval_disk,
    eval_hog,
    eval_load,
    eval_memory,
    eval_swap,
    is_known_cpu_loop,
    is_loopback_address,
    ledger_counts,
    parse_failed_units,
    parse_journal_events,
    parse_ledger_updated,
    parse_loadavg,
    parse_meminfo,
    parse_proc_stat,
    parse_ss,
    parse_systemctl_show,
    parse_worktree_porcelain,
    process_cpu,
    process_elapsed,
    scan_processes,
    scan_scratch,
)
from tests.control_base import ControlTestCase


def ok_result(argv, stdout=""):
    return CommandResult(argv=list(argv), returncode=0, stdout=stdout, stderr="", timed_out=False, duration_ms=1)


def fail_result(argv, error="executable not found"):
    return CommandResult(argv=list(argv), returncode=None, stdout="", stderr="", timed_out=False, duration_ms=1, error=error)


def proc_stat_text(pid, comm, utime, stime, start_ticks, state="S"):
    # Field 3 is state; utime (14) -> index 11; stime (15) -> index 12; starttime (22) -> index 19.
    fields = [state] + ["0"] * 10 + [str(utime), str(stime)] + ["0"] * 6 + [str(start_ticks)] + ["0"] * 8
    return f"{pid} ({comm}) " + " ".join(fields) + "\n"


def write_proc_fixture(proc_root: Path, *, loadavg="0.50 0.40 0.30 1/200 999\n", mem_total=1000, mem_available=600, swap_total=100, swap_free=90):
    proc_root.mkdir(parents=True, exist_ok=True)
    (proc_root / "loadavg").write_text(loadavg, encoding="utf-8")
    (proc_root / "meminfo").write_text(
        f"MemTotal:       {mem_total} kB\nMemAvailable:   {mem_available} kB\nSwapTotal:      {swap_total} kB\nSwapFree:       {swap_free} kB\n",
        encoding="utf-8",
    )
    (proc_root / "uptime").write_text("5000.0 4000.0\n", encoding="utf-8")


def make_proc_fixture(root: Path, *, include_hog=True, mem_available=600):
    proc = root / "proc"
    write_proc_fixture(proc, mem_available=mem_available)
    if include_hog:
        hog = proc / "4242"
        hog.mkdir(parents=True, exist_ok=True)
        # 98% lifetime CPU, 4900 s old -> known python3 -c "while True" loop.
        (hog / "stat").write_text(proc_stat_text(4242, "python3", 480200, 0, 10000), encoding="utf-8")
        (hog / "cmdline").write_bytes(b"python3\x00-c\x00while True: pass\x00")
    calm = proc / "100"
    calm.mkdir(parents=True, exist_ok=True)
    (calm / "stat").write_text(proc_stat_text(100, "worker", 10, 5, 499000), encoding="utf-8")
    (calm / "cmdline").write_bytes(b"worker\x00--serve\x00")
    return proc


class FakeBridge:
    def __init__(self, sessions=None, active=None, context=None, list_ok=True, active_ok=True, context_ok=True):
        self.sessions = sessions if sessions is not None else []
        self.active = active if active is not None else {}
        self.context = context or {}
        self.list_ok = list_ok
        self.active_ok = active_ok
        self.context_ok = context_ok
        self.calls = []

    def api(self, method, path, *, data=None, params=None, timeout=20.0):
        self.calls.append((method, path, params))
        if path == "/api/session":
            if not self.list_ok:
                return ApiResult(ok=False, error="session list failed")
            return ApiResult(ok=True, data={"data": self.sessions, "cursor": {"next": "cursor-2"}})
        if path == "/api/session/active":
            if not self.active_ok:
                return ApiResult(ok=False, error="active failed")
            return ApiResult(ok=True, data={"data": self.active})
        if path.startswith("/api/experimental/session/") and path.endswith("/context/usage"):
            sid = path.split("/")[4]
            if not self.context_ok or sid not in self.context:
                return ApiResult(ok=False, error="context unavailable")
            return ApiResult(ok=True, data={"data": self.context[sid]})
        return ApiResult(ok=False, error="not found")


def context_payload(total, limit=1000000, trigger=800000):
    return {
        "estimatedTotal": total,
        "window": {"measured": total, "limit": limit, "compactionTrigger": trigger},
        "compacted": False,
        "compactionCount": 0,
    }


def make_services(tmp: Path, *, bridge=None, run_command=None, redact=None, port=0):
    studio = tmp / "studio"
    (studio / "work").mkdir(parents=True, exist_ok=True)
    settings = config.Settings(
        studio_dir=studio,
        release_dir=tmp / "release",
        data_dir=tmp / "data",
        port=port,
        site_url="https://example.com/",
        appcast_url="https://example.com/appcast.xml",
    )
    redact = redact or (lambda text: text)
    return SimpleNamespace(
        settings=settings,
        bridge=bridge if bridge is not None else FakeBridge(),
        redact=redact,
        redact_obj=lambda obj: obj,
        run_command=run_command or (lambda argv, timeout=0, max_output=0: fail_result(argv, "not configured")),
    )


class StateAndThresholdTests(unittest.TestCase):
    def test_combine_states_priority(self):
        self.assertEqual(combine_states(["good", "good"]), "good")
        self.assertEqual(combine_states(["good", "unavailable"]), "good")
        self.assertEqual(combine_states(["good", "warn"]), "warn")
        self.assertEqual(combine_states(["warn", "bad"]), "bad")
        self.assertEqual(combine_states(["unavailable"]), "unavailable")
        self.assertEqual(combine_states([]), "unavailable")

    def test_load_thresholds(self):
        self.assertEqual(eval_load(0.5, 12), "good")
        self.assertEqual(eval_load(10.8, 12), "good")  # exactly 0.9x is not > 0.9x
        self.assertEqual(eval_load(10.81, 12), "warn")
        self.assertEqual(eval_load(18.0, 12), "warn")
        self.assertEqual(eval_load(18.01, 12), "bad")
        self.assertEqual(eval_load(None, 12), "unavailable")
        self.assertEqual(eval_load(1.0, 0), "unavailable")

    def test_disk_memory_swap_context_db_thresholds(self):
        self.assertEqual(eval_disk("root", 74.9), "good")
        self.assertEqual(eval_disk("root", 75.0), "warn")
        self.assertEqual(eval_disk("home", 90.0), "bad")
        self.assertEqual(eval_disk("tmp", 69.9), "good")
        self.assertEqual(eval_disk("tmp", 70.0), "warn")
        self.assertEqual(eval_disk("tmp", 90.0), "bad")
        self.assertEqual(eval_memory(84.9), "good")
        self.assertEqual(eval_memory(85.0), "warn")
        self.assertEqual(eval_memory(95.0), "bad")
        self.assertEqual(eval_swap(49.9), "good")
        self.assertEqual(eval_swap(50.0), "warn")
        self.assertEqual(eval_swap(85.0), "bad")
        self.assertEqual(eval_context_percent(59.9), "good")
        self.assertEqual(eval_context_percent(60.0), "warn")
        self.assertEqual(eval_context_percent(80.0), "bad")
        self.assertEqual(eval_db_growth(None), "unavailable")
        self.assertEqual(eval_db_growth(249 * 1024 * 1024), "good")
        self.assertEqual(eval_db_growth(250 * 1024 * 1024), "warn")
        self.assertEqual(eval_db_growth(1024 * 1024 * 1024), "bad")

    def test_hog_thresholds_and_known_loop(self):
        self.assertEqual(eval_hog(79.9, 3600, "python3 -c 'while True: pass'"), (False, "good"))
        self.assertEqual(eval_hog(80.0, 599, "python3 -c 'while True: pass'"), (False, "good"))
        self.assertEqual(eval_hog(80.0, 600, "some-worker"), (True, "warn"))
        self.assertEqual(eval_hog(95.0, 600, "some-worker"), (True, "bad"))
        self.assertEqual(eval_hog(81.0, 1900, "some-worker"), (True, "bad"))
        self.assertEqual(eval_hog(80.0, 600, 'python3 -c "while True: pass"'), (True, "bad"))
        self.assertTrue(is_known_cpu_loop("python3 -c 'while True: pass'"))
        self.assertTrue(is_known_cpu_loop("while 1: pass"))
        self.assertFalse(is_known_cpu_loop("python3 worker.py"))


class ParserTests(unittest.TestCase):
    def test_parse_loadavg(self):
        parsed = parse_loadavg("0.10 0.72 4.01 5/1563 1572655\n")
        self.assertEqual((parsed["load1"], parsed["load5"], parsed["load15"]), (0.1, 0.72, 4.01))
        self.assertEqual(parsed["runnable"], 5)
        self.assertEqual(parsed["total_processes"], 1563)
        with self.assertRaises(ValueError):
            parse_loadavg("nope")

    def test_parse_meminfo(self):
        mem = parse_meminfo(
            "MemTotal:       1000 kB\nMemAvailable:    250 kB\nSwapTotal:       200 kB\nSwapFree:         50 kB\n"
        )
        self.assertEqual(mem["total_bytes"], 1000 * 1024)
        self.assertEqual(mem["used_percent"], 75.0)
        self.assertEqual(mem["swap_used_percent"], 75.0)
        zero_swap = parse_meminfo("MemTotal: 100 kB\nMemAvailable: 50 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n")
        self.assertEqual(zero_swap["swap_used_percent"], 0.0)
        with self.assertRaises(ValueError):
            parse_meminfo("MemFree: 1 kB\n")

    def test_parse_proc_stat_and_cpu(self):
        parsed = parse_proc_stat(proc_stat_text(321, "my (weird) proc", 500, 100, 10000))
        self.assertEqual(parsed["pid"], 321)
        self.assertEqual(parsed["comm"], "my (weird) proc")
        self.assertEqual(parsed["utime_ticks"], 500)
        self.assertEqual(parsed["stime_ticks"], 100)
        self.assertEqual(parsed["starttime_ticks"], 10000)
        self.assertIsNone(parse_proc_stat("garbage"))
        self.assertEqual(process_elapsed(parsed, 5000.0, 100.0), 4900.0)
        lifetime = process_cpu(parsed, uptime_s=5000.0, clk_tck=100.0)
        self.assertAlmostEqual(lifetime["elapsed_seconds"], 4900.0, places=1)
        self.assertGreater(lifetime["lifetime_cpu_percent"], 0.0)
        # 500 more ticks over 5 seconds = 1 core at 100%.
        same = {"pid": 321, "utime_ticks": 1000, "stime_ticks": 100, "starttime_ticks": 10000}
        delta = process_cpu(same, uptime_s=5005.0, clk_tck=100.0, prev=(600, 10.0), now_mono=15.0)
        self.assertEqual(delta["cpu_percent"], 100.0)

    def test_parse_ss_and_classify_ports(self):
        text = (
            "State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n"
            "LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n"
            "LISTEN 0 5 0.0.0.0:8080 0.0.0.0:* users:((\"python3\",pid=1541039,fd=3))\n"
            "LISTEN 0 512 127.0.0.1:49374 0.0.0.0:* users:((\"opencode.exe\",pid=104009,fd=7))\n"
            "LISTEN 0 4096 [::ffff:127.0.0.1]:15002 *:*\n"
            "LISTEN 0 4096 [::1]:15002 [::]:*\n"
            "LISTEN 0 4096 *:15003 *:*\n"
            "LISTEN 0 5 0.0.0.0:9999 0.0.0.0:* users:((\"rogue\",pid=7,fd=3))\n"
        )
        parsed = parse_ss(text)
        self.assertEqual(len(parsed), 7)
        by_port = {p["port"]: p for p in parsed}
        self.assertEqual(by_port[8080]["process"], "python3")
        self.assertEqual(by_port[8080]["pid"], 1541039)
        self.assertTrue(by_port[49374]["loopback"])
        self.assertTrue(is_loopback_address("127.0.0.1"))
        self.assertTrue(is_loopback_address("::1"))
        self.assertTrue(is_loopback_address("[::ffff:127.0.0.1]"))
        self.assertFalse(is_loopback_address("0.0.0.0"))
        classified = classify_ports(parsed, dashboard_port=8080)
        ports = [p["port"] for p in classified]
        self.assertEqual(ports.count(15002), 1, "v4/v6 loopback duplicates collapsed")
        by_port = {p["port"]: p for p in classified}
        self.assertEqual(by_port[22]["label"], "ssh")
        self.assertEqual(by_port[8080]["label"], "dashboard")
        self.assertEqual(by_port[49374]["label"], "opencode local")
        self.assertEqual(by_port[15002]["label"], "loopback local")
        self.assertFalse(by_port[15003]["expected"])
        self.assertTrue(by_port[49374]["expected"])
        self.assertFalse(by_port[9999]["expected"])
        self.assertIsNone(by_port[9999]["label"])
        # Loopback-only unknown port is expected local; a custom dashboard port is recognised.
        custom = classify_ports(parse_ss("LISTEN 0 5 127.0.0.1:3456 0.0.0.0:*\nLISTEN 0 5 0.0.0.0:4320 0.0.0.0:*\n"))
        self.assertEqual(custom[0]["label"], "loopback local")
        self.assertEqual(custom[1]["label"], "dashboard")
        self.assertEqual(classify_ports(parse_ss("LISTEN 0 5 0.0.0.0:4444 0.0.0.0:*\n"), dashboard_port=4444)[0]["label"], "dashboard")

    def test_parse_systemctl_failed_units(self):
        show = parse_systemctl_show("ActiveState=active\nSubState=running\nMainPID=123\nExecMainStartTimestamp=Thu\n")
        self.assertEqual(show["ActiveState"], "active")
        self.assertEqual(show["MainPID"], "123")
        failed = parse_failed_units(
            "  app-org.chromium.Chromium-1.scope loaded failed failed chromium scope\n"
            "● radar.service loaded failed failed Radar sweep\n"
            "● mpris-proxy.service not-found failed failed mpris-proxy.service\n"
            "0 loaded units listed.\n"
        )
        self.assertEqual([u["unit"] for u in failed], ["app-org.chromium.Chromium-1.scope", "radar.service", "mpris-proxy.service"])
        self.assertEqual(failed[0]["kind"], "scope")
        self.assertEqual(failed[1]["kind"], "service")
        self.assertEqual(failed[1]["description"], "Radar sweep")

    def test_parse_journal_events(self):
        text = (
            "2026-12-24T13:37:50-09:00 server python3[1541]: 127.0.0.1 \"GET /api/health\" 200\n"
            "2026-12-24T13:05:57-09:00 server systemd[1160]: Started studio-alpha.service - Dashboard.\n"
            "2026-12-24T13:08:11-09:00 server systemd[1160]: Stopped studio-alpha.service - Dashboard.\n"
            "2026-12-24T13:08:11-09:00 server systemd[1160]: Started studio-alpha.service - Dashboard.\n"
        )
        events = parse_journal_events(text, limit=2)
        self.assertEqual(len(events), 2)
        self.assertTrue(events[0]["ts"].startswith("2026-12-24T13:08:11"))
        self.assertIn("Started", events[0]["text"])
        self.assertIn("Stopped", events[1]["text"])
        self.assertFalse(any("GET" in e["text"] for e in events))

    def test_parse_worktrees_porcelain(self):
        text = (
            "worktree /home/me/projects/app\nHEAD abc\nbranch refs/heads/main\n\n"
            "worktree /home/me/.worktrees/app/T-1\nHEAD def\nbranch refs/heads/feat/T-1\n\n"
            "worktree /tmp/detached\nHEAD ghi\ndetached\n"
        )
        trees = parse_worktree_porcelain(text)
        self.assertEqual(len(trees), 3)
        self.assertTrue(trees[0]["main"])
        self.assertEqual(trees[0]["branch"], "main")
        self.assertEqual(trees[1]["branch"], "feat/T-1")
        self.assertFalse(trees[1]["main"])
        self.assertTrue(trees[2]["detached"])

    def test_ledger_counts_and_updated(self):
        markdown = (
            "# Ledger\nLast updated: 2026-12-24 10:00Z — sweep\n\n"
            "## Active\n\n| ID | Task | Projects | Owner | Status | Next step |\n| --- | --- | --- | --- | --- | --- |\n"
            "| T-1 | One | app | eng | in progress | go |\n| T-2 | Two | app | eng | merged | done |\n\n"
            "## Waiting on owner\n\n| ID | Question | Projects | Risk | Asked | Next step |\n| --- | --- | --- | --- | --- | --- |\n"
            "| T-3 | Decide? | app | amber | today | wait |\n\n"
            "## Blocked\n\n| ID | Task | Projects | Blocked by | Next step |\n| --- | --- | --- | --- | --- |\n"
            "| T-4 | Blocked item | app | runner | wait |\n| _None._ | | | | |\n"
        )
        counts = ledger_counts(markdown)
        self.assertEqual(counts["active_count"], 2)
        self.assertEqual(counts["waiting_count"], 1)
        self.assertEqual(counts["blocked_count"], 1)
        ts = parse_ledger_updated(counts["updated_raw"])
        self.assertIsNotNone(ts)
        self.assertEqual(ts.year, 2026)
        empty = ledger_counts("# Ledger\n\n## Active\n\n| ID | Task |\n| --- | --- |\n| _None._ | |\n\n## Blocked\n\n| ID | Task |\n| --- | --- |\n| _None._ | |\n")
        self.assertEqual(empty["waiting_count"], 0)
        self.assertEqual(empty["blocked_count"], 0)
        self.assertIsNone(parse_ledger_updated("not a date"))

    def test_scan_scratch_sizes_stale_and_truncation(self):
        with tempfile.TemporaryDirectory(prefix="mon-scratch-") as tmp:
            root = Path(tmp) / "work" / ".tmp"
            root.mkdir(parents=True)
            fresh = root / "fresh"
            (fresh / "sub").mkdir(parents=True)
            (fresh / "a.txt").write_bytes(b"x" * 100)
            (fresh / "sub" / "b.txt").write_bytes(b"y" * 50)
            old = root / "old.tmp"
            old.write_bytes(b"z" * 10)
            os.utime(old, (time.time() - 49 * 3600, time.time() - 49 * 3600))
            (root / "link").symlink_to(old)
            result = scan_scratch(root, now=time.time())
            names = {e["name"]: e for e in result["entries"]}
            self.assertNotIn("link", names)
            self.assertEqual(names["fresh"]["size_bytes"], 150)
            self.assertTrue(names["fresh"]["is_dir"])
            self.assertFalse(names["fresh"]["stale"])
            self.assertTrue(names["old.tmp"]["stale"])
            self.assertEqual(result["stale_count"], 1)
            self.assertEqual(result["total_bytes"], 160)
            self.assertEqual(scan_scratch(Path(tmp) / "missing")["count"], 0)

    def test_parse_systemctl_failed_units_scope_only(self):
        units = parse_failed_units("app-a.scope loaded failed failed app\n")
        self.assertEqual(units[0]["kind"], "scope")

    def test_scan_processes_flags_known_loop_and_delta(self):
        with tempfile.TemporaryDirectory(prefix="mon-proc-") as tmp:
            proc = make_proc_fixture(Path(tmp))
            entries, prev = scan_processes(proc, uptime_s=5000.0, now_mono=100.0)
            by_pid = {e["pid"]: e for e in entries}
            hog = by_pid[4242]
            self.assertTrue(hog["known_loop"])
            self.assertTrue(hog["hog"])
            self.assertEqual(hog["hog_state"], "bad")
            self.assertIn("while True", hog["command"])
            calm = by_pid[100]
            self.assertFalse(calm["hog"])
            self.assertFalse(calm["known_loop"])
            self.assertEqual(prev[4242][0], 480200)
            # Same tick count 10 s later: interval CPU drops to 0 for the delta sample.
            entries2, _ = scan_processes(proc, uptime_s=5010.0, prev=prev, now_mono=110.0)
            by_pid2 = {e["pid"]: e for e in entries2}
            self.assertEqual(by_pid2[4242]["cpu_percent"], 0.0)
            self.assertEqual(by_pid2[4242]["hog_state"], "good")


class ServiceCollectionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="mon-svc-")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.services = make_services(self.tmp)
        self.now = datetime(2026, 12, 24, 12, 0, 0, tzinfo=timezone.utc).timestamp()
        self.mono = 1000.0

    def make_service(self, *, services=None, proc_root=None, mem_available=600, **kwargs):
        services = services or self.services
        kwargs.setdefault("clock", lambda: self.now)
        kwargs.setdefault("monotonic", lambda: self.mono)
        kwargs.setdefault("proc_root", proc_root or make_proc_fixture(self.tmp, mem_available=mem_available))
        kwargs.setdefault("history_path", self.tmp / "data" / "monitor-last.json")
        kwargs.setdefault("db_path", self.tmp / "opencode.db")
        kwargs.setdefault("health_probe", lambda port: {"available": True, "ok": True, "status_code": 200, "error": None})
        return MonitorService(services, **kwargs)

    def test_full_collection_statuses_history_and_redaction(self):
        # Ledger with waiting + blocked + recent update; scratch stale entry; worktrees.
        studio = self.tmp / "studio"
        ledger_path = studio / "work" / "ledger.md"
        ledger_path.parent.mkdir(parents=True, exist_ok=True)
        ledger_path.write_text(
            "# Ledger\nLast updated: 2026-12-24 10:00Z — sweep\n\n"
            "## Active\n\n| ID | Task | Projects | Owner | Status | Next step |\n| --- | --- | --- | --- | --- | --- |\n"
            "| T-1 | One | app | eng | in progress | go |\n\n"
            "## Waiting on owner\n\n| ID | Question | Projects | Risk | Asked | Next step |\n| --- | --- | --- | --- | --- | --- |\n"
            "| T-2 | Decide? | app | amber | today | wait |\n\n"
            "## Blocked\n\n| ID | Task | Projects | Blocked by | Next step |\n| --- | --- | --- | --- | --- |\n"
            "| T-3 | Blocked | app | runner | wait |\n",
            encoding="utf-8",
        )
        scratch = studio / "work" / ".tmp"
        scratch.mkdir(parents=True, exist_ok=True)
        stale = scratch / "stale.bin"
        stale.write_bytes(b"x" * 32)
        os.utime(stale, (self.now - 72 * 3600, self.now - 72 * 3600))
        (scratch / "fresh.bin").write_bytes(b"y" * 16)

        bridge = FakeBridge(
            sessions=[
                {"id": "ses_a", "title": "Active session SECRET_TOKEN", "agent": "engineer", "time": {"updated": int((self.now - 60) * 1000), "archived": 0}, "outcome": None},
                {"id": "ses_b", "title": "Old failure", "agent": "reviewer", "time": {"updated": int((self.now - 600) * 1000)}, "outcome": "failed"},
            ],
            active={"ses_a": {"type": "running"}, "ses_c": {"type": "blocked"}},
            context={"ses_a": context_payload(850000), "ses_c": context_payload(650000)},
        )
        commands = []

        def run_command(argv, timeout=0, max_output=0):
            commands.append(argv)
            if argv[0] == "systemctl" and "show" in argv:
                return ok_result(argv, "ActiveState=active\nSubState=running\nMainPID=1234\nExecMainStartTimestamp=Thu\n")
            if argv[0] == "systemctl" and "list-units" in argv:
                return ok_result(argv, "● radar.service loaded failed failed Radar sweep\napp-org.scope loaded failed failed app scope\n")
            if argv[0] == "journalctl":
                return ok_result(argv, "2026-12-24T13:05:57-09:00 server systemd[1160]: Started studio-alpha.service - SECRET_TOKEN\n")
            if argv[0] == "ss":
                return ok_result(
                    argv,
                    "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n"
                    "LISTEN 0 5 0.0.0.0:4320 0.0.0.0:* users:((\"python3\",pid=1,fd=3))\n"
                    "LISTEN 0 5 0.0.0.0:9999 0.0.0.0:* users:((\"rogue\",pid=7,fd=3))\n",
                )
            if argv[0] == "git":
                repo = argv[2]
                return ok_result(
                    argv,
                    f"worktree {repo}\nHEAD abc\nbranch refs/heads/main\n\n"
                    f"worktree {repo}/../wt\nHEAD def\nbranch refs/heads/feat/x\n",
                )
            return fail_result(argv)

        (self.tmp / "release").mkdir(exist_ok=True)
        self.services = make_services(
            self.tmp, bridge=bridge, run_command=run_command,
            redact=lambda text: str(text).replace("SECRET_TOKEN", "[redacted-token]"),
        )
        db = self.tmp / "opencode.db"
        with open(db, "wb") as fh:
            fh.truncate(300 * 1024 * 1024)  # sparse 300 MB
        history_path = self.tmp / "data" / "monitor-last.json"
        history_path.parent.mkdir(parents=True, exist_ok=True)
        history_path.write_text(
            json.dumps({
                "schema": MONITOR_SCHEMA,
                "ring": [{"ts": "2026-12-24T00:00:00Z", "epoch": int(self.now - 3600), "db_size": 0}],
            }),
            encoding="utf-8",
        )
        service = self.make_service(services=self.services, mem_available=100, http_probe=lambda url: {"ok": url.endswith("/"), "status_code": 200 if url.endswith("/") else 404, "error": None})
        service._disk_usage = lambda path: {"/": (1000, 500, 500), "/home": (1000, 800, 200), "/tmp": (1000, 960, 40)}[path]
        payload = service.snapshot(refresh=True)

        self.assertTrue(payload["ok"])
        self.assertTrue(payload["available"])
        self.assertFalse(payload["stale"])
        self.assertEqual(payload["status"], "bad")
        self.assertEqual(payload["schema"], MONITOR_SCHEMA)
        self.assertEqual(payload["poll"]["interval_ms"], 20000)
        sections = payload["sections"]
        self.assertEqual(set(sections), {"services", "server", "agents", "records", "surfaces"})

        services = sections["services"]
        self.assertEqual(services["status"], "bad")
        self.assertTrue(services["unit"]["active"])
        self.assertEqual(services["unit"]["source"], "systemctl")
        self.assertEqual(services["failed"]["service_count"], 1)
        self.assertEqual(services["failed"]["other_count"], 1)
        self.assertEqual(services["ports"]["unexpected_count"], 1)
        self.assertEqual(services["events"]["items"][0]["text"], "Started studio-alpha.service - [redacted-token]")

        server = sections["server"]
        self.assertEqual(server["load"]["state"], "good")
        self.assertEqual(server["memory"]["state"], "warn")
        disk_states = {d["key"]: d for d in server["disks"]}
        self.assertEqual(disk_states["root"]["used_percent"], 50.0)
        self.assertEqual(disk_states["home"]["state"], "warn")
        self.assertEqual(disk_states["tmp"]["state"], "bad")
        self.assertEqual(server["processes"]["hog_count"], 1)
        self.assertEqual(server["processes"]["hog_state"], "bad")
        self.assertEqual(server["database"]["size_bytes"], 300 * 1024 * 1024)
        self.assertEqual(server["database"]["growth_state"], "warn")  # +300 MB/h
        self.assertEqual(server["database"]["growth_bytes"], 300 * 1024 * 1024)

        agents = sections["agents"]
        self.assertEqual(agents["sessions"]["active"], 2)
        self.assertEqual(agents["sessions"]["working"], 1)
        self.assertEqual(agents["sessions"]["blocked"], 1)
        self.assertEqual(agents["sessions"]["idle"], 1)
        self.assertEqual(agents["sessions"]["error_count"], 1)
        self.assertEqual(agents["context"]["max_percent"], 85.0)
        self.assertEqual(agents["context"]["critical"], 1)
        self.assertEqual(agents["context"]["warnings"], 2)
        self.assertEqual(agents["context"]["state"], "bad")
        self.assertEqual(agents["status"], "bad")

        records = sections["records"]
        self.assertEqual(records["ledger"]["active_count"], 1)
        self.assertEqual(records["ledger"]["waiting_count"], 1)
        self.assertEqual(records["ledger"]["blocked_count"], 1)
        self.assertFalse(records["ledger"]["stale"])
        self.assertEqual(records["scratch"]["stale_count"], 1)
        self.assertEqual(records["scratch"]["total_bytes"], 48)
        self.assertEqual(records["status"], "warn")
        self.assertTrue(records["worktrees"]["available"])
        self.assertEqual(records["worktrees"]["total_additional"], 3)

        surfaces = sections["surfaces"]
        self.assertEqual(surfaces["status"], "warn")
        self.assertEqual([c["state"] for c in surfaces["checks"]], ["good", "warn"])
        self.assertFalse(surfaces["github"]["available"])

        self.assertEqual(len(payload["history"]), 2)
        self.assertEqual(payload["history"][-1]["overall"], "bad")
        self.assertEqual(payload["history"][-1]["db_size"], 300 * 1024 * 1024)
        # Secrets never appear in the payload or persisted file.
        blob = json.dumps(payload)
        self.assertNotIn("SECRET_TOKEN", blob)
        stored = json.loads(history_path.read_text(encoding="utf-8"))
        self.assertEqual(stored["schema"], MONITOR_SCHEMA)
        self.assertEqual(len(stored["ring"]), 2)
        self.assertIn("last_snapshot", stored)
        self.assertNotIn("SECRET_TOKEN", history_path.read_text(encoding="utf-8"))
        self.assertTrue(any(argv[0] == "journalctl" for argv in commands))

    def test_service_inactive_is_bad_and_health_fallback(self):
        def run_fail(argv, timeout=0, max_output=0):
            return fail_result(argv, "systemctl not found")

        self.services = make_services(self.tmp, run_command=run_fail, port=8080)
        service = self.make_service(services=self.services)
        service._collect_surfaces = lambda refresh=False: {"status": "good", "checks": [], "checked_at": None, "cached": False, "error": None, "github": {"available": False, "state": "unavailable"}, "notes": []}
        payload = service.snapshot(refresh=True)
        unit = payload["sections"]["services"]["unit"]
        self.assertEqual(unit["source"], "health")
        self.assertTrue(unit["active"])
        self.assertEqual(unit["state"], "good")

        inactive = make_services(
            self.tmp,
            port=8080,
            run_command=lambda argv, timeout=0, max_output=0: ok_result(argv, "ActiveState=inactive\nSubState=dead\n") if "show" in argv else fail_result(argv),
        )
        service2 = self.make_service(services=inactive)
        service2._collect_surfaces = lambda refresh=False: {"status": "good", "checks": [], "checked_at": None, "cached": False, "error": None, "github": {"available": False, "state": "unavailable"}, "notes": []}
        payload2 = service2.snapshot(refresh=True)
        self.assertFalse(payload2["sections"]["services"]["unit"]["active"])
        self.assertEqual(payload2["sections"]["services"]["unit"]["state"], "bad")

    def test_cache_ttl_and_refresh_bypass(self):
        service = self.make_service(http_probe=lambda url: {"ok": True, "status_code": 200, "error": None})
        service._disk_usage = lambda path: (1000, 100, 900)
        counts = {"n": 0}
        original = service._collect

        def counted(refresh=False):
            counts["n"] += 1
            return original(refresh=refresh)

        service._collect = counted
        first = service.snapshot()
        second = service.snapshot()
        self.assertEqual(counts["n"], 1)
        self.assertEqual(first["generated_at"], second["generated_at"])
        self.mono += monitor.MONITOR_CACHE_TTL + 0.5
        service.snapshot()
        self.assertEqual(counts["n"], 2)
        service.snapshot(refresh=True)
        self.assertEqual(counts["n"], 3)

    def test_history_ring_write_interval_cap_and_reload(self):
        service = self.make_service(http_probe=lambda url: {"ok": True, "status_code": 200, "error": None})
        service._disk_usage = lambda path: (1000, 100, 900)
        history_path = self.tmp / "data" / "monitor-last.json"
        service.snapshot(refresh=True)
        self.assertEqual(len(service.snapshot(refresh=True)["history"]), 1, "writes throttled to 30 s")
        for _ in range(HISTORY_RING + 5):
            self.mono += monitor.HISTORY_WRITE_MIN_INTERVAL + 1
            self.now += monitor.HISTORY_WRITE_MIN_INTERVAL + 1
            payload = service.snapshot(refresh=True)
        self.assertEqual(len(payload["history"]), HISTORY_RING)
        stored = json.loads(history_path.read_text(encoding="utf-8"))
        self.assertEqual(len(stored["ring"]), HISTORY_RING)
        # A fresh service reloads the persisted ring for trends.
        fresh = self.make_service(http_probe=lambda url: {"ok": True, "status_code": 200, "error": None})
        fresh._disk_usage = lambda path: (1000, 100, 900)
        reloaded = fresh.snapshot(refresh=True)
        self.assertGreaterEqual(len(reloaded["history"]), HISTORY_RING)

    def test_surfaces_cache_ttl_and_unavailable(self):
        calls = {"n": 0}

        def probe(url):
            calls["n"] += 1
            if "appcast" in url:
                raise RuntimeError("network down")
            return {"ok": True, "status_code": 200, "error": None}

        service = self.make_service(http_probe=probe)
        service._disk_usage = lambda path: (1000, 100, 900)
        payload = service.snapshot(refresh=True)
        surfaces = payload["sections"]["surfaces"]
        by_id = {c["id"]: c for c in surfaces["checks"]}
        self.assertEqual(by_id["site"]["state"], "good")
        self.assertEqual(by_id["appcast"]["state"], "unavailable")
        self.assertEqual(calls["n"], 2)
        # Next collection inside the 5-minute surface TTL reuses the cached probes.
        self.mono += monitor.MONITOR_CACHE_TTL + 1
        service.snapshot()
        self.assertEqual(calls["n"], 2)
        self.mono += monitor.SURFACES_TTL + 1
        service.snapshot()
        self.assertEqual(calls["n"], 4)
        # Unconfigured surfaces (no STUDIO_SITE_URL / STUDIO_APPCAST_URL) stay honest.
        unconfigured = MonitorService(
            SimpleNamespace(
                settings=config.Settings(studio_dir=self.tmp / "studio", data_dir=self.tmp / "data2"),
                bridge=FakeBridge(),
                redact=lambda text: text,
                redact_obj=lambda obj: obj,
                run_command=lambda argv, timeout=0, max_output=0: fail_result(argv),
            ),
            http_probe=lambda url: {"ok": True, "status_code": 200, "error": None},
        )
        surfaces = unconfigured._collect_surfaces(refresh=True)
        self.assertEqual(surfaces["status"], "unavailable")
        self.assertEqual(surfaces["checks"], [])
        self.assertEqual(surfaces["error"], "no live surfaces configured")
        self.assertTrue(any("not configured" in n["text"] for n in surfaces["notes"]))

    def test_surfaces_http_error_is_warn(self):
        service = self.make_service(http_probe=lambda url: {"ok": False, "status_code": 503, "error": "HTTP 503"})
        surfaces = service._collect_surfaces(refresh=True)
        self.assertEqual(surfaces["status"], "warn")
        self.assertTrue(all(c["state"] == "warn" for c in surfaces["checks"]))

    def test_stale_fallback_serves_last_known_snapshot(self):
        history_path = self.tmp / "data" / "monitor-last.json"
        history_path.parent.mkdir(parents=True, exist_ok=True)
        stored = {
            "schema": MONITOR_SCHEMA,
            "generated_at": "2026-12-24T00:00:00Z",
            "last_updated": "2026-12-24T00:00:00Z",
            "available": True,
            "stale": False,
            "status": "good",
            "error": None,
            "history": [{"ts": "2026-12-24T00:00:00Z", "epoch": 1}],
            "sections": {"services": {"status": "good"}, "server": {"status": "good"}},
        }
        history_path.write_text(json.dumps({"schema": MONITOR_SCHEMA, "generated_at": stored["generated_at"], "ring": stored["history"], "last_snapshot": stored}), encoding="utf-8")
        service = self.make_service()
        with mock.patch.object(MonitorService, "_collect", side_effect=RuntimeError("boom")):
            payload = service.snapshot(refresh=True)
        self.assertTrue(payload["stale"])
        self.assertFalse(payload["available"])
        self.assertEqual(payload["last_updated"], "2026-12-24T00:00:00Z")
        self.assertIn("collector failed", payload["error"])
        self.assertEqual(payload["sections"]["services"]["status"], "good")

    def test_missing_history_and_failure_is_honest_unavailable(self):
        service = self.make_service()
        with mock.patch.object(MonitorService, "_collect", side_effect=RuntimeError("boom")):
            payload = service.snapshot(refresh=True)
        self.assertFalse(payload["available"])
        self.assertFalse(payload["stale"])
        self.assertEqual(payload["status"], "unavailable")
        self.assertEqual(payload["sections"], {})
        self.assertEqual(payload["history"], [])

    def test_agents_api_unavailable_and_partial(self):
        services = make_services(self.tmp, bridge=FakeBridge(list_ok=False, active_ok=False, context_ok=False))
        service = self.make_service(services=services)
        agents = service._collect_agents()
        self.assertEqual(agents["status"], "warn")
        self.assertFalse(agents["sessions"]["available"])
        self.assertEqual(agents["context"]["state"], "unavailable")
        partial = make_services(self.tmp, bridge=FakeBridge(sessions=[], active={"ses_x": {"type": "running"}}, list_ok=False, active_ok=True, context_ok=False))
        agents2 = self.make_service(services=partial)._collect_agents()
        self.assertTrue(agents2["sessions"]["available"])
        self.assertEqual(agents2["sessions"]["state"], "warn")
        self.assertEqual(agents2["sessions"]["active"], 1)
        self.assertIsNone(agents2["sessions"]["idle"])

    def test_ledger_stale_and_missing(self):
        ledger_path = self.tmp / "studio" / "work" / "ledger.md"
        ledger_path.write_text("# Ledger\nLast updated: 2026-12-20 00:00Z — old\n\n## Active\n\n| ID | Task |\n| --- | --- |\n| T-1 | One |\n", encoding="utf-8")
        services = make_services(self.tmp)
        service = self.make_service(services=services)
        records = service._collect_records(now_epoch=self.now)
        self.assertTrue(records["ledger"]["available"])
        self.assertTrue(records["ledger"]["stale"])
        self.assertEqual(records["ledger"]["state"], "warn")
        self.assertEqual(records["status"], "warn")
        ledger_path.unlink()
        missing = service._collect_records(now_epoch=self.now)
        self.assertFalse(missing["ledger"]["available"])
        self.assertEqual(missing["ledger"]["error"], "ledger not found")
        self.assertEqual(missing["status"], "warn")


class MonitorRouteTests(ControlTestCase):
    def test_monitor_route_registry_and_payload(self):
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins")
        self.assertEqual(code, 200)
        ids = [p["id"] for p in payload["plugins"]]
        self.assertIn("monitor", ids)
        info = next(p for p in payload["plugins"] if p["id"] == "monitor")
        self.assertEqual(info["name"], "Monitor")
        self.assertEqual(info["nav"], {"label": "Monitor", "order": 27, "icon": "shield-check"})
        self.assertEqual(info["panes"], [{"id": "monitor", "title": "Monitor", "kind": "floor", "order": 27}])
        self.assertEqual(info["capabilities"], ["read"])
        self.assertFalse(info["core"])
        self.assertEqual([r["path"] for r in info["routes"]], ["/api/plugins/monitor"])

        stub = {
            "ok": True,
            "schema": MONITOR_SCHEMA,
            "generated_at": "2026-12-24T00:00:00Z",
            "last_updated": "2026-12-24T00:00:00Z",
            "available": True,
            "stale": False,
            "status": "good",
            "error": None,
            "sections": {"services": {"status": "good"}},
            "history": [],
        }
        seen = []

        def fake_collect(self, *, refresh):
            seen.append(refresh)
            return dict(stub)

        with mock.patch.object(MonitorService, "_collect", fake_collect):
            code, payload = self.get_json(port, "/api/plugins/monitor")
            self.assertEqual(code, 200)
            self.assertTrue(payload["ok"])
            self.assertEqual(payload["status"], "good")
            code, payload2 = self.get_json(port, "/api/plugins/monitor?refresh=1")
            self.assertEqual(code, 200)
            self.assertTrue(payload2["ok"])
        self.assertEqual(seen, [False, True])

    def test_monitor_panel_assets_served(self):
        _, port = self.start_server()
        for path, needle in (
            ("/plugins/monitor/panel.js", "createPanel"),
            ("/plugins/monitor/panel.css", ".mon-panel"),
            ("/plugins/monitor/monitor-model.js", "DashboardMonitor"),
        ):
            code, headers, raw = self.request(port, "GET", path)
            self.assertEqual(code, 200, path)
            self.assertIn("content-security-policy", headers)
            self.assertIn(needle, raw.decode("utf-8", errors="replace"))


if __name__ == "__main__":
    unittest.main()
