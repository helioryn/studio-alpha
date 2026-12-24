import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

from studiodashboard import config, core, core as core_mod
from studiodashboard.core import (
    AuditLog,
    CoreServices,
    JobManager,
    RateLimiter,
    SettingsStore,
    parse_model,
    redact_obj,
    redact_text,
    run_command,
)


class NewConfigTests(unittest.TestCase):
    def test_defaults_for_control_plane_fields(self):
        settings = config.Settings.from_env({}, project_root=Path("/repo"))
        self.assertEqual(settings.studio_dir, Path("~/studio-alpha/studio").expanduser())
        self.assertIn(settings.opencode_bin.name, {"opencode"})
        self.assertEqual(settings.studio_agent, "studio")
        self.assertEqual(settings.studio_model, "auto")
        self.assertEqual(settings.ask_timeout, 600)
        self.assertEqual(settings.wake_timeout, 60)
        self.assertEqual(settings.action_timeout, 120)
        self.assertEqual(settings.ask_poll_interval, 1.0)
        self.assertEqual(settings.write_min_interval, 2.0)
        self.assertEqual(settings.snooze_hours, 24)
        self.assertEqual(settings.gh_bin, "gh")
        self.assertEqual(settings.node_bin, "node")

    def test_derived_paths(self):
        settings = config.Settings(studio_dir=Path("/s"), data_dir=Path("/d"))
        self.assertEqual(settings.chat_path, Path("/d/chat.json"))
        self.assertEqual(settings.audit_path, Path("/d/audit.jsonl"))
        self.assertEqual(settings.settings_path, Path("/d/settings.json"))
        self.assertEqual(settings.jobs_dir, Path("/d/jobs"))
        self.assertEqual(settings.status_last_path, Path("/d/status-last.json"))
        self.assertEqual(settings.floor_last_path, Path("/d/floor-last.json"))
        self.assertEqual(settings.decisions_path, Path("/s/work/decisions.md"))
        self.assertEqual(settings.inbox_dir, Path("/s/work/inbox"))
        self.assertEqual(settings.owner_decisions_dir, Path("/s/work/inbox/owner-decisions"))
        self.assertEqual(settings.radar_script_path, Path("/s/scripts/github-radar.mjs"))
        self.assertEqual(settings.sitrep_script_path, Path("/s/scripts/sitrep.mjs"))

    def test_env_overrides(self):
        settings = config.Settings.from_env(
            {
                "OPENCODE_BIN": "/opt/bin/opencode",
                "STUDIO_AGENT": "reviewer",
                "STUDIO_MODEL": "example/model",
                "ASK_TIMEOUT_SECONDS": "30",
                "WAKE_TIMEOUT_SECONDS": "15",
                "ACTION_TIMEOUT_SECONDS": "20",
                "ASK_POLL_INTERVAL": "0.25",
                "DASH_WRITE_MIN_INTERVAL": "0",
                "DECISION_SNOOZE_HOURS": "6",
                "GH_BIN": "/usr/local/bin/gh",
                "NODE_BIN": "/usr/bin/node",
            }
        )
        self.assertEqual(settings.opencode_bin, Path("/opt/bin/opencode"))
        self.assertEqual(settings.studio_agent, "reviewer")
        self.assertEqual(settings.studio_model, "example/model")
        self.assertEqual(settings.ask_timeout, 30)
        self.assertEqual(settings.wake_timeout, 15)
        self.assertEqual(settings.action_timeout, 20)
        self.assertEqual(settings.ask_poll_interval, 0.25)
        self.assertEqual(settings.write_min_interval, 0.0)
        self.assertEqual(settings.snooze_hours, 6)
        self.assertEqual(settings.gh_bin, "/usr/local/bin/gh")
        self.assertEqual(settings.node_bin, "/usr/bin/node")

    def test_invalid_new_env_values_rejected(self):
        for env in (
            {"ASK_TIMEOUT_SECONDS": "abc"},
            {"ASK_TIMEOUT_SECONDS": "0"},
            {"WAKE_TIMEOUT_SECONDS": "99999"},
            {"ACTION_TIMEOUT_SECONDS": "-1"},
            {"ASK_POLL_INTERVAL": "999"},
            {"ASK_POLL_INTERVAL": "nope"},
            {"DASH_WRITE_MIN_INTERVAL": "-1"},
            {"DECISION_SNOOZE_HOURS": "0"},
            {"OPENCODE_BIN": "x" * 2000},
        ):
            with self.subTest(env=env):
                with self.assertRaises(ValueError):
                    config.Settings.from_env(env)


class RedactionTests(unittest.TestCase):
    def test_redacts_token_patterns(self):
        samples = [
            ("token ghp_" + "A" * 24, "ghp_"),
            ("pat github_pat_" + "B" * 24, "github_pat_"),
            ("key sk-" + "C" * 24, "sk-"),
            ("Authorization: Bearer abcdef123456", "abcdef123456"),
            ("password=hunter2", "hunter2"),
            ("api_key: xyz987654", "xyz987654"),
        ]
        for text, secret in samples:
            with self.subTest(text=text):
                out = redact_text(text)
                self.assertNotIn(secret, out)
                self.assertIn("[redacted", out)

    def test_redacts_secret_env_and_extra_values(self):
        old = os.environ.get("DASH_TEST_TOKEN")
        os.environ["DASH_TEST_TOKEN"] = "super-secret-env-value"
        try:
            self.assertNotIn("super-secret-env-value", redact_text("x super-secret-env-value y"))
            self.assertNotIn("pin-9999", redact_text("the pin is pin-9999", extra_secrets=["pin-9999"]))
        finally:
            if old is None:
                os.environ.pop("DASH_TEST_TOKEN", None)
            else:
                os.environ["DASH_TEST_TOKEN"] = old

    def test_redact_obj_recurses(self):
        payload = {"a": ["token ghp_" + "D" * 20, {"b": "password=topsecret"}], "n": 3, "ok": True, "none": None}
        out = redact_obj(payload)
        self.assertNotIn("ghp_" + "D" * 20, str(out))
        self.assertNotIn("topsecret", str(out))
        self.assertEqual(out["n"], 3)
        self.assertTrue(out["ok"])
        self.assertIsNone(out["none"])

    def test_harmless_text_unchanged(self):
        self.assertEqual(redact_text("Plain status message: 3 tasks active"), "Plain status message: 3 tasks active")


class RunCommandTests(unittest.TestCase):
    def test_argv_list_passed_literally_no_shell(self):
        evil = "safe; touch /tmp/should-not-exist #$(echo pwned)"
        result = run_command([sys.executable, "-c", "import sys; print(sys.argv[1:])", evil, "--flag", "| cat"], timeout=10)
        self.assertTrue(result.ok, result)
        self.assertIn(repr([evil, "--flag", "| cat"]), result.stdout)
        self.assertFalse(Path("/tmp/should-not-exist").exists())

    def test_missing_executable(self):
        result = run_command(["/definitely/not/here/xyz"], timeout=2)
        self.assertFalse(result.ok)
        self.assertIn("executable not found", result.error or "")

    def test_timeout_kills_process_group(self):
        with tempfile.TemporaryDirectory() as tmp:
            pid_file = Path(tmp) / "child.pid"
            code = (
                "import os, subprocess, sys, time; "
                "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)']); "
                "open(sys.argv[1], 'w').write(str(p.pid)); "
                "time.sleep(30)"
            )
            started = time.monotonic()
            result = run_command([sys.executable, "-c", code, str(pid_file)], timeout=0.5)
            elapsed = time.monotonic() - started
        self.assertTrue(result.timed_out)
        self.assertFalse(result.ok)
        self.assertLess(elapsed, 4.0)
        # The grandchild in the process group was killed too.
        if pid_file.exists():
            pid = int(pid_file.read_text().strip())
            time.sleep(0.3)
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)

    def test_output_truncated(self):
        result = run_command([sys.executable, "-c", "print('x' * 5000)"], timeout=5, max_output=100)
        self.assertEqual(len(result.stdout), 100)

    def test_invalid_argv(self):
        result = run_command([], timeout=1)
        self.assertFalse(result.ok)
        self.assertEqual(result.error, "invalid argv")


class SettingsStoreTests(unittest.TestCase):
    def test_missing_and_corrupt_files_default(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "settings.json"
            store = SettingsStore(path)
            self.assertTrue(store.plugin_enabled("ask"))
            self.assertTrue(store.plugin_enabled("settings", core=True))
            self.assertIsNone(store.ask_model)
            self.assertIsNone(store.cache_ttl)
            path.write_text("{not json", encoding="utf-8")
            store = SettingsStore(path)
            self.assertIsNone(store.studio_agent)

    def test_save_and_reload_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "settings.json"
            store = SettingsStore(path)
            saved = store.save(
                plugins={"ask": False, "decisions": True, "settings": False},
                overrides={"ask_model": "opencode-go/other", "studio_agent": "reviewer", "cache_ttl": 30},
            )
            self.assertTrue(path.is_file())
            self.assertIn("updated_at", saved)
            reloaded = SettingsStore(path)
            self.assertFalse(reloaded.plugin_enabled("ask"))
            self.assertTrue(reloaded.plugin_enabled("decisions"))
            # Core plugin stays enabled regardless of persisted flag.
            self.assertTrue(reloaded.plugin_enabled("settings", core=True))
            self.assertEqual(reloaded.ask_model, "opencode-go/other")
            self.assertEqual(reloaded.studio_agent, "reviewer")
            self.assertEqual(reloaded.cache_ttl, 30)

    def test_invalid_overrides_in_file_are_dropped(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "settings.json"
            path.write_text(
                '{"plugins": {"ask": "yes", "actions": false}, "overrides": {"cache_ttl": 99999, "ask_model": ""}}',
                encoding="utf-8",
            )
            store = SettingsStore(path)
            self.assertTrue(store.plugin_enabled("ask"))
            self.assertFalse(store.plugin_enabled("actions"))
            self.assertIsNone(store.cache_ttl)
            self.assertIsNone(store.ask_model)


class AuditLogTests(unittest.TestCase):
    def test_append_and_recent_newest_first(self):
        with tempfile.TemporaryDirectory() as tmp:
            audit = AuditLog(Path(tmp) / "audit.jsonl")
            audit.append("a.one", {"k": 1}, ok=True, result="ok", duration_ms=5)
            audit.append("a.two", {"note": "token ghp_" + "E" * 20}, ok=False, result="bad", duration_ms=7, extra_secrets=["pin-secret-value"])
            entries = audit.recent(10)
            self.assertEqual([e["action"] for e in entries], ["a.two", "a.one"])
            self.assertEqual(entries[1]["params"], {"k": 1})
            self.assertEqual(entries[1]["duration_ms"], 5)
            self.assertFalse(entries[0]["ok"])
            self.assertNotIn("ghp_" + "E" * 20, str(entries[0]))
            self.assertNotIn("pin-secret-value", str(entries))

    def test_corrupt_lines_skipped_and_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "audit.jsonl"
            path.write_text('{"ts":"t1","action":"one"}\nnot json\n{"ts":"t2","action":"two"}\n', encoding="utf-8")
            audit = AuditLog(path)
            entries = audit.recent(1)
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0]["action"], "two")
            self.assertEqual(len(audit.recent(50)), 2)
            self.assertEqual(AuditLog(Path(tmp) / "missing.jsonl").recent(5), [])


class RateLimiterTests(unittest.TestCase):
    def test_interval_zero_disabled(self):
        limiter = RateLimiter()
        self.assertIsNone(limiter.acquire("k", 0.0))
        self.assertIsNone(limiter.acquire("k", 0.0))

    def test_second_call_within_interval_limited(self):
        limiter = RateLimiter()
        clock = [100.0]
        self.assertIsNone(limiter.acquire("ip", 2.0, clock=lambda: clock[0]))
        retry = limiter.acquire("ip", 2.0, clock=lambda: clock[0])
        self.assertIsNotNone(retry)
        self.assertGreater(retry, 0)
        self.assertIsNone(limiter.acquire("other-ip", 2.0, clock=lambda: clock[0]))
        clock[0] += 2.5
        self.assertIsNone(limiter.acquire("ip", 2.0, clock=lambda: clock[0]))


class JobManagerTests(unittest.TestCase):
    def test_start_success_and_failure_persisted(self):
        with tempfile.TemporaryDirectory() as tmp:
            jobs = JobManager(Path(tmp) / "jobs")

            def success(job):
                return {"value": 42}

            def failure(job):
                raise RuntimeError("boom")

            job = jobs.start("radar-sweep", plugin="actions", fn=success)
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                current = jobs.get(job["job_id"])
                if current and current["state"] == "done":
                    break
                time.sleep(0.02)
            self.assertEqual(current["result"], {"value": 42})
            self.assertIsNotNone(current["started_at"])
            self.assertIsNotNone(current["finished_at"])
            self.assertTrue((Path(tmp) / "jobs" / f"{job['job_id']}.json").is_file())

            bad = jobs.start("radar-sweep", plugin="actions", fn=failure)
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                current = jobs.get(bad["job_id"])
                if current and current["state"] == "error":
                    break
                time.sleep(0.02)
            self.assertEqual(current["state"], "error")
            self.assertIn("boom", current["error"])

    def test_get_validation_and_persistence_reload(self):
        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp) / "jobs"
            jobs = JobManager(jobs_dir)
            job = jobs.create("radar-sweep", plugin="actions", params={"x": 1})
            self.assertIsNone(jobs.get("bad id!"))
            self.assertIsNone(jobs.get("../etc/passwd"))
            self.assertIsNone(jobs.get("nonexistent-12345"))
            reloaded = JobManager(jobs_dir)
            stale = reloaded.get(job["job_id"])
            self.assertEqual(stale["state"], "error")
            self.assertEqual(stale["error"], "Interrupted by dashboard restart")

    def test_prunes_old_job_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            jobs = JobManager(Path(tmp) / "jobs")
            jobs.MAX_JOB_FILES = 3
            created = [jobs.create("radar-sweep", plugin="actions")["job_id"] for _ in range(6)]
            files = list((Path(tmp) / "jobs").glob("*.json"))
            self.assertLessEqual(len(files), 3)
            self.assertTrue(any((Path(tmp) / "jobs" / f"{jid}.json").is_file() for jid in created[-2:]))


class ModelParsingTests(unittest.TestCase):
    def test_parse_model(self):
        provider, ref = parse_model("example/chat-model")
        self.assertEqual(provider, "example")
        self.assertEqual(ref, {"id": "chat-model", "providerID": "example"})
        _p, ref = parse_model("example/model#variant-1")
        self.assertEqual(ref["variant"], "variant-1")
        for bad in ("", "no-slash", "Bad/Model", "provider/", "a/b/c"):
            with self.subTest(bad=bad):
                provider, ref = parse_model(bad)
                self.assertIsNone(provider)
                self.assertEqual(ref, {})


class CoreServicesTests(unittest.TestCase):
    def test_capabilities_and_redaction_and_ttl(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings = config.Settings(
                studio_dir=Path(tmp) / "studio",
                data_dir=Path(tmp) / "data",
                pin="4821",
                cache_ttl=90,
                quiet=True,
            )

            class Cache:
                ttl = 1

            cache = Cache()
            services = CoreServices(settings, status_cache=cache, stats_cache=cache)
            self.assertIn("wake-session", core.CAPABILITY_INFO)
            self.assertNotIn("4821", services.redact("pin 4821 here"))
            services.settings_store.save(
                plugins={}, overrides={"ask_model": "example/other", "studio_agent": "reviewer", "cache_ttl": 45}
            )
            self.assertEqual(services.effective_model(), "example/other")
            self.assertEqual(services.effective_agent(), "reviewer")
            services.apply_cache_ttl()
            self.assertEqual(cache.ttl, 45)
            services.shutdown()
            self.assertTrue(services.stop_event.is_set())


if __name__ == "__main__":
    unittest.main()
