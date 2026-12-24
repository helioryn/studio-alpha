import json
import os
import time
import unittest

from tests.control_base import ControlTestCase

RADAR_PAYLOAD = {
    "generated_at": "2026-12-23T06:00:00Z",
    "since": "2026-12-23T04:00:00Z",
    "previous_run": "2026-12-23T04:00:00Z",
    "notifications": [{"repo": "example/demo", "title": "Update"}],
    "stale_unread_notifications": 3,
    "repos": [
        {
            "id": "demo",
            "name": "Demo",
            "repo": "example/demo",
            "issues": [{}, {}],
            "issue_comments": [{}],
            "review_comments": [],
            "failed_runs": [{}],
        },
        {
            "id": "site",
            "name": "Site",
            "repo": "example/site",
            "issues": [],
            "issue_comments": [],
            "review_comments": [],
            "failed_runs": [],
        },
    ],
    "errors": [],
}


class ActionsTests(ControlTestCase):
    def wait_job(self, port, job_id, *, timeout=8.0):
        def check():
            code, payload = self.get_json(port, f"/api/plugins/actions/jobs/{job_id}")
            if code == 200 and payload.get("state") in {"done", "error"}:
                return payload
            return None

        return self.wait_for(check, timeout=timeout)

    def test_radar_sweep_job_summary_audit_and_status_refresh(self):
        self.fakes.write_config("node", {"radar": {"stdout": json.dumps(RADAR_PAYLOAD)}})
        _, port = self.start_server()
        code, _ = self.get_json(port, "/api/status")
        self.assertEqual(code, 200)
        self.assertEqual(self.status_calls["n"], 1)

        code, payload = self.post_json(port, "/api/plugins/actions/radar-sweep", {})
        self.assertEqual(code, 202, payload)
        self.assertTrue(payload["ok"])
        self.assertIn("job_id", payload)
        job = self.wait_job(port, payload["job_id"])
        self.assertEqual(job["state"], "done", job)
        self.assertEqual(job["kind"], "radar-sweep")
        self.assertEqual(job["plugin"], "actions")
        summary = job["result"]["summary"]
        self.assertEqual(summary["status"], "ok")
        self.assertEqual(summary["generated_at"], "2026-12-23T06:00:00Z")
        self.assertEqual(summary["notifications"], 1)
        self.assertEqual(summary["stale_unread_notifications"], 3)
        self.assertEqual(summary["error_count"], 0)
        repos = {r["id"]: r for r in summary["repos"]}
        self.assertEqual(repos["demo"]["issues"], 2)
        self.assertEqual(repos["demo"]["issue_comments"], 1)
        self.assertEqual(repos["demo"]["failed_runs"], 1)
        self.assertEqual(repos["site"]["issues"], 0)
        self.assertIn("duration_ms", job["result"])

        node_calls = self.fakes.node_calls()
        self.assertEqual(len(node_calls), 1)
        argv = node_calls[0]
        self.assertEqual(argv, [str(self.studio / "scripts" / "github-radar.mjs"), "--json"])

        # Status cache was invalidated so the next /api/status refreshes.
        code, _ = self.get_json(port, "/api/status")
        self.assertEqual(code, 200)
        self.assertEqual(self.status_calls["n"], 2)

        code, audit = self.get_json(port, "/api/plugins/actions/audit")
        self.assertEqual(code, 200)
        entry = next(e for e in audit["entries"] if e["action"] == "actions.radar_sweep")
        self.assertTrue(entry["ok"])
        self.assertEqual(entry["params"], {"notifications": 1, "repos": 2})
        self.assertIn("ok", entry["result"])
        self.assertIsNotNone(entry["duration_ms"])
        self.assertTrue((self.data_dir / "jobs" / f"{payload['job_id']}.json").is_file())

        code, missing = self.get_json(port, "/api/plugins/actions/jobs/jobs-weird")
        self.assertEqual(code, 404)
        self.assertEqual(missing["error"], "job_not_found")

    def test_radar_sweep_failure_partial_and_timeout(self):
        # Failure exit code.
        self.fakes.write_config("node", {"radar": {"rc": 1, "stderr": "radar boom token ghp_" + "F" * 20}})
        _, port = self.start_server()
        code, payload = self.post_json(port, "/api/plugins/actions/radar-sweep", {})
        self.assertEqual(code, 202)
        job = self.wait_job(port, payload["job_id"])
        self.assertEqual(job["state"], "error")
        self.assertIn("radar boom", job["error"])
        self.assertNotIn("ghp_" + "F" * 20, job["error"])
        code, audit = self.get_json(port, "/api/plugins/actions/audit")
        entry = next(e for e in audit["entries"] if e["action"] == "actions.radar_sweep")
        self.assertFalse(entry["ok"])
        self.assertIn("radar boom", entry["result"])
        self.assertNotIn("ghp_" + "F" * 20, json.dumps(entry))

        # Partial result (script reported errors).
        partial_payload = dict(RADAR_PAYLOAD)
        partial_payload["errors"] = [{"source": "notifications", "message": "timeout"}]
        self.fakes.write_config("node", {"radar": {"stdout": json.dumps(partial_payload)}})
        code, payload = self.post_json(port, "/api/plugins/actions/radar-sweep", {})
        job = self.wait_job(port, payload["job_id"])
        self.assertEqual(job["state"], "done")
        self.assertEqual(job["result"]["summary"]["status"], "partial")
        self.assertEqual(job["result"]["summary"]["error_count"], 1)
        self.assertEqual(job["result"]["summary"]["errors"][0]["source"], "notifications")

        # Invalid JSON from the script is an error.
        self.fakes.write_config("node", {"radar": {"stdout": "not-json"}})
        code, payload = self.post_json(port, "/api/plugins/actions/radar-sweep", {})
        job = self.wait_job(port, payload["job_id"])
        self.assertEqual(job["state"], "error")
        self.assertIn("invalid JSON", job["error"])

        # Timeout kills the child process group.
        self.fakes.write_config("node", {"radar": {"sleep": 5, "stdout": json.dumps(RADAR_PAYLOAD)}})
        _, port2 = self.start_server(action_timeout=1)
        started = time.monotonic()
        code, payload = self.post_json(port2, "/api/plugins/actions/radar-sweep", {})
        self.assertEqual(code, 202)
        job = self.wait_job(port2, payload["job_id"], timeout=6)
        elapsed = time.monotonic() - started
        self.assertEqual(job["state"], "error")
        self.assertIn("timed out after 1s", job["error"])
        self.assertLess(elapsed, 4.5)
        time.sleep(0.3)
        self.assertFalse((self.root / "radar-finished.marker").exists())

        # Missing script.
        (self.studio / "scripts" / "github-radar.mjs").unlink()
        code, payload = self.post_json(port2, "/api/plugins/actions/radar-sweep", {})
        self.assertEqual(code, 503)
        self.assertEqual(payload["error"], "script_missing")

    def test_sitrep_success_bounded_failure_and_missing_script(self):
        self.fakes.write_config("node", {"sitrep": {"stdout": "# SITREP\nAll good\n"}})
        _, port = self.start_server()
        code, payload = self.post_json(port, "/api/plugins/actions/sitrep", {})
        self.assertEqual(code, 200, payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["text"], "# SITREP\nAll good\n")
        self.assertFalse(payload["truncated"])
        self.assertIsInstance(payload["duration_ms"], int)
        argv = self.fakes.node_calls()[0]
        self.assertEqual(argv, [str(self.studio / "scripts" / "sitrep.mjs")])
        code, audit = self.get_json(port, "/api/plugins/actions/audit")
        entry = next(e for e in audit["entries"] if e["action"] == "actions.sitrep")
        self.assertTrue(entry["ok"])
        self.assertEqual(entry["params"]["truncated"], False)

        # Output is bounded to 64 KB.
        self.fakes.write_config("node", {"sitrep": {"stdout": "x" * 70000}})
        code, payload = self.post_json(port, "/api/plugins/actions/sitrep", {})
        self.assertEqual(code, 200)
        self.assertTrue(payload["truncated"])
        self.assertLessEqual(len(payload["text"].encode("utf-8")), 64 * 1024)

        # Non-zero exit -> 502 with bounded detail + partial text.
        self.fakes.write_config("node", {"sitrep": {"stdout": "partial output", "stderr": "sitrep failed", "rc": 2}})
        code, payload = self.post_json(port, "/api/plugins/actions/sitrep", {})
        self.assertEqual(code, 502)
        self.assertEqual(payload["error"], "script_failed")
        self.assertEqual(payload["returncode"], 2)
        self.assertIn("sitrep failed", payload["detail"])
        self.assertEqual(payload["text"], "partial output")

        # Timeout -> 504.
        self.fakes.write_config("node", {"sitrep": {"sleep": 5, "stdout": "late"}})
        _, port2 = self.start_server(action_timeout=1)
        code, payload = self.post_json(port2, "/api/plugins/actions/sitrep", {})
        self.assertEqual(code, 504)
        self.assertEqual(payload["error"], "script_timeout")
        self.assertIn("timed out after 1s", payload["message"])

        # Missing script -> 503.
        (self.studio / "scripts" / "sitrep.mjs").unlink()
        code, payload = self.post_json(port2, "/api/plugins/actions/sitrep", {})
        self.assertEqual(code, 503)
        self.assertEqual(payload["error"], "script_missing")

    def test_retry_ci_input_validation_and_injection_rejected(self):
        _, port = self.start_server()
        bad_cases = [
            ({"repo": "example/other", "run_id": 123}, "repo_not_allowed"),
            ({"repo": "example/demo; rm -rf /", "run_id": 123}, "repo_not_allowed"),
            ({"repo": "example/demo", "run_id": "123; ls"}, "invalid_run_id"),
            ({"repo": "example/demo", "run_id": "abc"}, "invalid_run_id"),
            ({"repo": "example/demo", "run_id": 0}, "invalid_run_id"),
            ({"repo": "example/demo", "run_id": -5}, "invalid_run_id"),
            ({"repo": "example/demo", "run_id": True}, "invalid_run_id"),
            ({"repo": "example/demo", "run_id": 12.5}, "invalid_run_id"),
            ({"repo": "example/demo", "run_id": "1" * 13}, "invalid_run_id"),
            ({"repo": "example/demo"}, "invalid_run_id"),
            ({"run_id": 123}, "repo_not_allowed"),
            ({}, "repo_not_allowed"),
        ]
        for body, expected in bad_cases:
            with self.subTest(body=body):
                code, payload = self.post_json(port, "/api/plugins/actions/retry-ci", body)
                self.assertEqual(code, 400, payload)
                self.assertEqual(payload["error"], expected)
        self.assertEqual(self.fakes.gh_calls(), [])

    def test_retry_ci_happy_path_and_audit(self):
        self.fakes.write_config(
            "gh",
            {
                "run_view": {
                    "conclusion": "failure",
                    "status": "completed",
                    "headBranch": "feat/x",
                    "workflowName": "CI",
                    "url": "https://github.com/example/demo/actions/runs/12345",
                    "event": "pull_request",
                }
            },
        )
        _, port = self.start_server()
        code, payload = self.post_json(
            port, "/api/plugins/actions/retry-ci", {"repo": "example/demo", "run_id": 12345}
        )
        self.assertEqual(code, 200, payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["repo"], "example/demo")
        self.assertEqual(payload["run_id"], 12345)
        self.assertEqual(payload["run"]["conclusion"], "failure")
        self.assertEqual(payload["run"]["head_branch"], "feat/x")
        self.assertEqual(payload["run"]["workflow"], "CI")
        calls = self.fakes.gh_calls()
        self.assertEqual(
            calls[0],
            [
                "run",
                "view",
                "12345",
                "-R",
                "example/demo",
                "--json",
                "conclusion,status,headBranch,workflowName,url,event",
            ],
        )
        self.assertEqual(
            calls[1],
            ["run", "rerun", "12345", "--failed", "-R", "example/demo"],
        )
        # String numeric run ids and the site repo are accepted too.
        code, payload = self.post_json(
            port, "/api/plugins/actions/retry-ci", {"repo": "example/site", "run_id": "987"}
        )
        self.assertEqual(code, 200, payload)
        calls = self.fakes.gh_calls()
        self.assertEqual(calls[2][:3], ["run", "view", "987"])
        self.assertEqual(calls[3], ["run", "rerun", "987", "--failed", "-R", "example/site"])

        code, audit = self.get_json(port, "/api/plugins/actions/audit")
        entries = [e for e in audit["entries"] if e["action"] == "actions.retry_ci"]
        self.assertEqual(len(entries), 2)
        self.assertTrue(entries[0]["ok"])
        self.assertEqual(entries[0]["params"], {"repo": "example/site", "run_id": 987})
        self.assertIn("failure", entries[0]["result"])

    def test_retry_ci_rejects_non_failed_and_gh_errors(self):
        # Successful run -> 409, no rerun.
        self.fakes.write_config(
            "gh",
            {"run_view": {"conclusion": "success", "status": "completed", "headBranch": "main", "workflowName": "CI"}},
        )
        _, port = self.start_server()
        code, payload = self.post_json(
            port, "/api/plugins/actions/retry-ci", {"repo": "example/demo", "run_id": 777}
        )
        self.assertEqual(code, 409)
        self.assertEqual(payload["error"], "not_failed_run")
        self.assertEqual(payload["conclusion"], "success")
        self.assertEqual(len(self.fakes.gh_calls()), 1)

        # Still-running run -> 409.
        self.fakes.write_config(
            "gh",
            {"run_view": {"conclusion": None, "status": "in_progress", "headBranch": "x", "workflowName": "CI"}},
        )
        code, payload = self.post_json(
            port, "/api/plugins/actions/retry-ci", {"repo": "example/demo", "run_id": 778}
        )
        self.assertEqual(code, 409)
        self.assertEqual(payload["error"], "not_failed_run")

        # gh run view fails -> 502 verify_failed, no rerun call.
        self.fakes.write_config("gh", {"view_fail": True, "view_error": "run 779 not found"})
        self.fakes.clear_logs()
        code, payload = self.post_json(
            port, "/api/plugins/actions/retry-ci", {"repo": "example/demo", "run_id": 779}
        )
        self.assertEqual(code, 502)
        self.assertEqual(payload["error"], "verify_failed")
        self.assertIn("not found", payload["detail"])
        self.assertEqual(len(self.fakes.gh_calls()), 1)

        # Rerun fails -> 502 rerun_failed.
        self.fakes.write_config(
            "gh",
            {
                "run_view": {"conclusion": "failure", "status": "completed", "headBranch": "x", "workflowName": "CI"},
                "rerun_rc": 1,
                "rerun_error": "cannot rerun now",
            },
        )
        self.fakes.clear_logs()
        code, payload = self.post_json(
            port, "/api/plugins/actions/retry-ci", {"repo": "example/demo", "run_id": 780}
        )
        self.assertEqual(code, 502)
        self.assertEqual(payload["error"], "rerun_failed")
        self.assertIn("cannot rerun now", payload["detail"])
        self.assertEqual(len(self.fakes.gh_calls()), 2)

    def test_actions_rate_limit_and_audit_query(self):
        self.fakes.write_config(
            "node", {"sitrep": {"stdout": "ok"}, "radar": {"stdout": json.dumps(RADAR_PAYLOAD)}}
        )
        _, port = self.start_server(write_min_interval=0.4)
        code, _ = self.post_json(port, "/api/plugins/actions/sitrep", {})
        self.assertEqual(code, 200)
        code, limited = self.post_json(port, "/api/plugins/actions/sitrep", {})
        self.assertEqual(code, 429)
        self.assertEqual(limited["error"], "rate_limited")
        self.assertIn("retry_after", limited)
        time.sleep(0.45)
        code, _ = self.post_json(port, "/api/plugins/actions/sitrep", {})
        self.assertEqual(code, 200)

        code, payload = self.get_json(port, "/api/plugins/actions/audit?limit=1")
        self.assertEqual(code, 200)
        self.assertEqual(payload["count"], 1)
        self.assertEqual(payload["entries"][0]["action"], "actions.sitrep")
        for bad in ("0", "201", "abc", "-1"):
            with self.subTest(limit=bad):
                code, payload = self.get_json(port, f"/api/plugins/actions/audit?limit={bad}")
                self.assertEqual(code, 400)
                self.assertEqual(payload["error"], "invalid_limit")


class SettingsTests(ControlTestCase):
    def test_overview_shape_health_permissions_and_no_secret_leaks(self):
        old_token = os.environ.get("DASH_TEST_SUPER_TOKEN")
        os.environ["DASH_TEST_SUPER_TOKEN"] = "zz-env-secret-88"
        self.addCleanup(
            lambda: os.environ.pop("DASH_TEST_SUPER_TOKEN", None)
            if old_token is None
            else os.environ.__setitem__("DASH_TEST_SUPER_TOKEN", old_token)
        )
        self.fakes.write_config("gh", {"account": "example-user"})
        _, port = self.start_server(pin="zz-pin-secret-77")
        code, _, raw = self.request(port, "GET", "/api/plugins/settings/overview")
        self.assertEqual(code, 200)
        text = raw.decode("utf-8")
        self.assertNotIn("zz-pin-secret-77", text)
        self.assertNotIn("zz-env-secret-88", text)
        self.assertNotIn("gho_", text)
        self.assertNotIn("service.json", text)
        payload = json.loads(text)

        self.assertTrue(payload["ok"])
        app = payload["app"]
        self.assertEqual(app["name"], "studiodashboard")
        self.assertEqual(app["host"], "127.0.0.1")
        self.assertTrue(app["loopback_only"])
        self.assertTrue(app["pin_configured"])
        self.assertFalse(app["pin_enforced"])
        self.assertEqual(app["studio_dir"], str(self.studio))
        self.assertEqual(app["data_dir"], str(self.data_dir))

        config_view = payload["config"]
        self.assertEqual(config_view["opencode_bin"], str(self.fakes.opencode))
        self.assertEqual(config_view["studio_model"], "opencode/default-chat")
        self.assertEqual(config_view["studio_agent"], "studio")
        self.assertEqual(config_view["ask_timeout_seconds"], 10)
        self.assertEqual(config_view["wake_timeout_seconds"], 5)
        self.assertEqual(config_view["action_timeout_seconds"], 5)
        self.assertEqual(config_view["write_min_interval_seconds"], 0.0)
        self.assertEqual(config_view["snooze_hours"], 24)
        self.assertEqual(config_view["cache_ttl_seconds"], 120)
        self.assertEqual(config_view["gh_bin"], str(self.fakes.gh))
        self.assertEqual(config_view["node_bin"], str(self.fakes.node))
        self.assertIn("HOST", config_view["env"])
        self.assertNotIn("DASH_PIN", config_view["env"])
        self.assertNotIn("DASH_TEST_SUPER_TOKEN", config_view["env"])

        checks = payload["checks"]
        self.assertTrue(checks["opencode"]["exists"])
        self.assertTrue(checks["opencode"]["executable"])
        self.assertTrue(checks["opencode"]["service_ok"])
        self.assertEqual(checks["opencode"]["version"], "2.6.1-fake")
        self.assertIsNone(checks["opencode"]["error"])
        self.assertTrue(checks["gh"]["available"])
        self.assertTrue(checks["gh"]["authenticated"])
        self.assertEqual(checks["gh"]["account"], "example-user")
        self.assertIsNone(checks["gh"]["error"])
        studio = checks["studio"]
        self.assertTrue(studio["exists"])
        self.assertTrue(studio["ledger"])
        self.assertTrue(studio["decisions"])
        self.assertEqual(studio["scripts"], {"radar": True, "sitrep": True})
        projects = {p["id"]: p for p in studio["projects"]}
        self.assertTrue(projects["studio-dash"]["managed"])
        self.assertTrue(projects["demo"]["managed"])
        self.assertFalse(projects["lab"]["managed"])
        self.assertEqual(studio["projects"][0]["repo"], "example/demo")
        self.assertIn(checks["disk"]["status"], {"ok", "partial"})
        self.assertIn("hostname", checks["host"])
        # The fake opencode /api/info hostname is not leaked either.
        self.assertNotIn("fake-host", str(checks["opencode"]))

        plugin_ids = [p["id"] for p in payload["plugins"]]
        self.assertEqual(
            plugin_ids, ["actions", "activity", "ask", "decisions", "floor", "monitor", "releases", "settings", "status", "usage"]
        )
        caps = {c["name"]: c for c in payload["capabilities"]}
        self.assertEqual(len(caps), 6)
        self.assertIn("records", caps["write-studio"]["description"].lower())
        self.assertIn("risk", caps["github-rerun"])

        perms = payload["permissions"]
        self.assertTrue(perms)
        for perm in perms:
            self.assertTrue(perm["capability_declared"], perm)
            self.assertTrue(perm["pin_gated"])
            self.assertIsNotNone(perm["risk"])
        by_path = {(p["method"], p["path"]): p for p in perms}
        ask_post = by_path[("POST", "/api/plugins/ask/messages")]
        self.assertEqual(ask_post["capability"], "wake-session")
        self.assertTrue(ask_post["json_required"])
        self.assertTrue(ask_post["origin_checked"])
        self.assertEqual(by_path[("GET", "/api/plugins/ask/thread")]["json_required"], False)

        access = payload["access"]
        self.assertTrue(access["writes_require_json"])
        self.assertTrue(access["origin_checked"])
        self.assertEqual(access["allowed_ci_repos"], ["example/demo", "example/site", "example/studio-dash"])
        self.assertEqual(access["ask_queue_limit"], 10)
        self.assertEqual(access["ask_message_max_chars"], 2000)
        self.assertIn("quota", access["quota_note"].lower())
        self.assertIn("schema", payload["settings"])
        self.assertEqual(payload["settings"]["values"]["ask_model"], "auto")
        self.assertEqual(payload["settings"]["values"]["ask_model_effective"], "opencode/default-chat")
        self.assertEqual(payload["settings"]["values"]["plugins"]["settings"], True)
        self.assertIn("audit", payload)
        self.assertIn("recent", payload["audit"])
        self.assertEqual(payload["load_errors"], [])
        self.assertIn("hostname", payload["host"])
        self.assertIn("python", payload["host"])

    def test_overview_reports_unhealthy_connections(self):
        self.fakes.write_config("opencode", {"info_fail": True})
        self.fakes.write_config("gh", {"auth_rc": 1})
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins/settings/overview")
        self.assertEqual(code, 200)
        self.assertFalse(payload["checks"]["opencode"]["service_ok"])
        self.assertIn("info unavailable", payload["checks"]["opencode"]["error"])
        self.assertFalse(payload["checks"]["gh"]["authenticated"])
        self.assertEqual(payload["checks"]["gh"]["error"], "gh is not logged in")

        _, port2 = self.start_server(opencode_bin=self.root / "missing-opencode")
        code, payload = self.get_json(port2, "/api/plugins/settings/overview")
        self.assertEqual(code, 200)
        self.assertFalse(payload["checks"]["opencode"]["exists"])
        self.assertFalse(payload["checks"]["opencode"]["service_ok"])
        self.assertIn("not found", payload["checks"]["opencode"]["error"])

    def test_settings_get_and_update_validation(self):
        _, port = self.start_server()
        code, view = self.get_json(port, "/api/plugins/settings/settings")
        self.assertEqual(code, 200)
        self.assertEqual(
            view["values"]["plugins"],
            {
                "actions": True,
                "activity": True,
                "ask": True,
                "decisions": True,
                "floor": True,
                "monitor": True,
                "releases": True,
                "settings": True,
                "status": True,
                "usage": True,
            },
        )
        self.assertEqual(view["values"]["ask_model"], "auto")
        self.assertEqual(view["values"]["ask_model_effective"], "opencode/default-chat")
        self.assertEqual(view["defaults"]["ask_model"], "auto")
        self.assertEqual(view["auto"]["model"], "opencode/default-chat")
        self.assertEqual(view["values"]["studio_agent"], "studio")
        self.assertEqual(view["values"]["cache_ttl"], 120)
        self.assertEqual(view["overrides"], {"ask_model": None, "studio_agent": None, "cache_ttl": None})
        self.assertEqual(view["defaults"]["cache_ttl"], 120)
        self.assertTrue(view["schema"])
        self.assertIn("limits", view)

        bad_cases = [
            ({}, 400, "nothing_to_update"),
            ({"nope": 1}, 400, "unknown_setting"),
            ({"plugins": {}}, 400, "invalid_value"),
            ({"plugins": {"nope": False}}, 400, "unknown_plugin"),
            ({"plugins": {"settings": False}}, 403, "cannot_disable_core"),
            ({"plugins": {"ask": "no"}}, 400, "invalid_value"),
            ({"ask_model": "bad"}, 400, "invalid_value"),
            ({"ask_model": "provider/model/extra"}, 400, "invalid_value"),
            ({"ask_model": 123}, 400, "invalid_value"),
            ({"studio_agent": "Bad Agent!"}, 400, "invalid_value"),
            ({"studio_agent": 7}, 400, "invalid_value"),
            ({"cache_ttl": 1}, 400, "invalid_value"),
            ({"cache_ttl": 99999}, 400, "invalid_value"),
            ({"cache_ttl": "30"}, 400, "invalid_value"),
            ({"cache_ttl": True}, 400, "invalid_value"),
        ]
        for body, expected_code, expected_error in bad_cases:
            with self.subTest(body=body):
                code, payload = self.post_json(port, "/api/plugins/settings/settings", body)
                self.assertEqual(code, expected_code, payload)
                self.assertEqual(payload["error"], expected_error)
        self.assertFalse((self.data_dir / "settings.json").exists())

        code, updated = self.post_json(
            port,
            "/api/plugins/settings/settings",
            {"cache_ttl": 45, "ask_model": "example/other-model", "studio_agent": "reviewer"},
        )
        self.assertEqual(code, 200, updated)
        self.assertEqual(sorted(updated["changed"]), ["ask_model", "cache_ttl", "studio_agent"])
        self.assertEqual(updated["values"]["cache_ttl"], 45)
        self.assertEqual(updated["values"]["ask_model"], "example/other-model")
        self.assertEqual(updated["values"]["studio_agent"], "reviewer")
        self.assertEqual(updated["overrides"]["cache_ttl"], 45)
        stored = json.loads((self.data_dir / "settings.json").read_text(encoding="utf-8"))
        self.assertEqual(stored["overrides"]["cache_ttl"], 45)
        self.assertEqual(stored["overrides"]["ask_model"], "example/other-model")
        self.assertEqual(stored["plugins"]["settings"], True)

        # Cache TTL applies at runtime to the status/stats caches.
        code, status_payload = self.get_json(port, "/api/status")
        self.assertEqual(status_payload["cache"]["ttl_seconds"], 45)

        # Repeating the same value is a no-op (no audit entry).
        code, again = self.post_json(port, "/api/plugins/settings/settings", {"cache_ttl": 45})
        self.assertEqual(code, 200)
        self.assertEqual(again["changed"], [])
        code, audit = self.get_json(port, "/api/plugins/actions/audit")
        entries = [e for e in audit["entries"] if e["action"] == "settings.update"]
        self.assertEqual(len(entries), 1)
        self.assertEqual(
            sorted(entries[0]["params"]["changed"]), ["ask_model", "cache_ttl", "studio_agent"]
        )

        # Resetting to defaults with nulls restores effective values.
        code, reset = self.post_json(
            port,
            "/api/plugins/settings/settings",
            {"cache_ttl": None, "ask_model": None, "studio_agent": None},
        )
        self.assertEqual(code, 200)
        self.assertEqual(sorted(reset["changed"]), ["ask_model", "cache_ttl", "studio_agent"])
        self.assertEqual(reset["values"]["cache_ttl"], 120)
        self.assertEqual(reset["values"]["ask_model"], "auto")
        self.assertEqual(reset["values"]["ask_model_effective"], "opencode/default-chat")
        self.assertEqual(reset["values"]["studio_agent"], "studio")
        self.assertEqual(reset["overrides"], {"ask_model": None, "studio_agent": None, "cache_ttl": None})
        code, status_payload = self.get_json(port, "/api/status?refresh=1")
        self.assertEqual(status_payload["cache"]["ttl_seconds"], 120)

    def test_disable_plugin_persists_across_restart_and_activity_shows_audit(self):
        self.fakes.write_config("node", {"sitrep": {"stdout": "sitrep ok"}})
        server1, port = self.start_server()
        code, updated = self.post_json(port, "/api/plugins/settings/settings", {"plugins": {"actions": False}})
        self.assertEqual(code, 200, updated)
        self.assertEqual(updated["changed"], ["plugins.actions"])
        code, plugins = self.get_json(port, "/api/plugins")
        actions_plugin = next(p for p in plugins["plugins"] if p["id"] == "actions")
        self.assertFalse(actions_plugin["enabled"])
        self.assertTrue(next(p for p in plugins["plugins"] if p["id"] == "settings")["enabled"])
        code, hidden = self.post_json(port, "/api/plugins/actions/sitrep", {})
        self.assertEqual(code, 404)
        self.assertEqual(hidden, {"error": "plugin_disabled", "plugin": "actions"})
        self.stop_server(server1)

        server2, port2 = self.start_server()
        code, plugins = self.get_json(port2, "/api/plugins")
        self.assertFalse(next(p for p in plugins["plugins"] if p["id"] == "actions")["enabled"])
        code, hidden = self.post_json(port2, "/api/plugins/actions/sitrep", {})
        self.assertEqual(code, 404)
        code, overview = self.get_json(port2, "/api/plugins/settings/overview")
        overview_actions = next(p for p in overview["plugins"] if p["id"] == "actions")
        self.assertFalse(overview_actions["enabled"])
        self.assertFalse(
            next(p for p in overview["permissions"] if p["plugin"] == "actions")["plugin_enabled"]
        )

        # Activity shows recent audit entries (settings.update) from the first run.
        code, activity = self.get_json(port2, "/api/plugins/activity/activity?limit=5")
        self.assertEqual(code, 200)
        actions_seen = [e["action"] for e in activity["audit_recent"]]
        self.assertIn("settings.update", actions_seen)

        code, updated = self.post_json(port2, "/api/plugins/settings/settings", {"plugins": {"actions": True}})
        self.assertEqual(code, 200)
        code, sitrep = self.post_json(port2, "/api/plugins/actions/sitrep", {})
        self.assertEqual(code, 200, sitrep)
        self.assertEqual(sitrep["text"], "sitrep ok")

    def test_settings_rate_limit(self):
        _, port = self.start_server(write_min_interval=0.4)
        code, _ = self.post_json(port, "/api/plugins/settings/settings", {"cache_ttl": 30})
        self.assertEqual(code, 200)
        code, limited = self.post_json(port, "/api/plugins/settings/settings", {"cache_ttl": 31})
        self.assertEqual(code, 429)
        self.assertEqual(limited["error"], "rate_limited")


if __name__ == "__main__":
    unittest.main()
