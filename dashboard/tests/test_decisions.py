import hashlib
import json
import time
import unittest
from datetime import datetime, timezone

from tests.control_base import ControlTestCase


def item_id(question: str, asked: str) -> str:
    return "dec-" + hashlib.sha256(f"{question.strip()}|{asked.strip()}".encode()).hexdigest()[:12]


Q1 = "Should we enable the amber thing?"
Q2 = "Is the neutral name list approved?"
ID1 = item_id(Q1, "2026-12-23 05:00Z")
ID2 = item_id(Q2, "2026-12-23 05:10Z")


class DecisionsTests(ControlTestCase):
    def setUp(self):
        super().setUp()
        self.fakes.write_config("opencode", {})

    def records_dir(self):
        return self.studio / "work" / "inbox" / "owner-decisions"

    def decisions_md(self) -> str:
        return (self.studio / "work" / "decisions.md").read_text(encoding="utf-8")

    def wait_wake(self, port: int, item_id_value: str, timeout: float = 8.0, expect: str = "notified") -> dict:
        def check():
            code, payload = self.get_json(port, "/api/plugins/decisions")
            if code != 200:
                return None
            for item in payload.get("items", []):
                if item.get("item_id") == item_id_value:
                    decision = item.get("decision")
                    if decision and (decision.get("wake") or {}).get("state") in {"notified", "failed"}:
                        return decision
            return None

        decision = self.wait_for(check, timeout=timeout)
        wake = decision.get("wake") or {}
        if wake.get("state") != expect:
            self.fail(
                f"wake for {item_id_value} ended {wake.get('state')!r}, expected {expect!r}: "
                f"error={wake.get('error')!r} record={decision.get('record_id')!r}"
            )
        return decision

    def audit_entries(self, port: int, action: str) -> list[dict]:
        code, audit = self.get_json(port, "/api/plugins/actions/audit?limit=200")
        self.assertEqual(code, 200)
        return [e for e in audit["entries"] if e["action"] == action]

    def test_get_decisions_lists_waiting_items(self):
        _, port = self.start_server()
        code, payload = self.get_json(port, "/api/plugins/decisions")
        self.assertEqual(code, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["ledger_status"], "ok")
        self.assertIsNone(payload["ledger_error"])
        self.assertEqual([i["item_id"] for i in payload["items"]], [ID1, ID2])
        first = payload["items"][0]
        self.assertEqual(first["question"], Q1)
        self.assertEqual(first["projects"], "demo")
        self.assertEqual(first["risk"], "amber")
        self.assertEqual(first["asked"], "2026-12-23 05:00Z")
        self.assertEqual(first["next_step"], "Wait for the owner.")
        self.assertIsNone(first["decision"])
        self.assertFalse(first["answered"])
        self.assertIsNone(first["snoozed_until"])
        self.assertFalse(first["snooze_active"])
        self.assertEqual(payload["decisions"], [])

    def test_get_decisions_with_missing_ledger_degrades(self):
        empty = self.root / "empty-studio"
        empty.mkdir()
        _, port = self.start_server(studio_dir=empty)
        code, payload = self.get_json(port, "/api/plugins/decisions")
        self.assertEqual(code, 200)
        self.assertEqual(payload["ledger_status"], "unavailable")
        self.assertIn("ledger not found", payload["ledger_error"])
        self.assertEqual(payload["items"], [])
        code, bad = self.post_json(port, "/api/plugins/decisions", {"item_id": ID1, "action": "approve"})
        self.assertEqual(code, 404)
        self.assertEqual(bad["error"], "unknown_item")

    def test_approve_records_files_wakes_master_and_audits(self):
        _, port = self.start_server()
        code, payload = self.post_json(
            port, "/api/plugins/decisions", {"item_id": ID1, "action": "approve", "note": "go ahead"}
        )
        self.assertEqual(code, 200, payload)
        self.assertTrue(payload["ok"])
        self.assertFalse(payload["idempotent"])
        record = payload["record"]
        self.assertEqual(record["item_id"], ID1)
        self.assertEqual(record["question"], Q1)
        self.assertEqual(record["projects"], "demo")
        self.assertEqual(record["risk"], "amber")
        self.assertEqual(record["action"], "approve")
        self.assertEqual(record["note"], "go ahead")
        self.assertEqual(record["source"], "studio-dashboard")
        self.assertIsNone(record["revised_from"])
        self.assertIsNone(record["snoozed_until"])
        # Wake is asynchronous: POST returns with pending, the background worker updates it.
        self.assertEqual(record["wake"]["state"], "pending")
        self.assertIsNone(record["wake"]["error"])
        self.assertEqual(record["wake"]["session_id"], "ses_dashboard_decisions")
        self.assertTrue(record["wake"]["message_id"].startswith("msg_"))
        self.assertTrue(record["record_path"].startswith("work/inbox/owner-decisions/"))
        record_file = self.studio / record["record_path"]
        self.assertTrue(record_file.is_file())
        # Files are written before the response, and decisions.md has the entry already.
        md = self.decisions_md()
        self.assertIn("# Standing decisions", md)
        self.assertIn("Initial note.", md)
        self.assertIn(f"Owner decision via Studio Dashboard: approve ({ID1})", md)
        self.assertIn(f"- Item: {Q1}", md)
        self.assertIn("- Action: approve", md)
        self.assertIn("- Note: go ahead", md)
        self.assertIn(f"- Record: `{record['record_path']}`", md)
        self.assertEqual(md.count(f"Owner decision via Studio Dashboard: approve ({ID1})"), 1)

        done = self.wait_wake(port, ID1)
        self.assertEqual(done["wake"]["state"], "notified")
        self.assertEqual(done["wake"]["message_id"], record["wake"]["message_id"])
        on_disk = json.loads(record_file.read_text(encoding="utf-8"))
        self.assertEqual(on_disk["record_id"], record["record_id"])
        self.assertEqual(on_disk["wake"]["state"], "notified")
        self.assertIsNone(on_disk["wake"]["error"])

        calls = self.fakes.opencode_api_calls()
        create_call = next(c for c in calls if c[:3] == ["api", "POST", "/api/session"])
        create_data = json.loads(create_call[4])
        self.assertEqual(create_data["id"], "ses_dashboard_decisions")
        self.assertEqual(create_data["title"], "Dashboard — Owner Decisions")
        self.assertEqual(create_data["agent"], "studio")
        self.assertEqual(create_data["location"]["directory"], str(self.studio))
        prompt_call = next(c for c in calls if c[2] == "/api/session/ses_dashboard_decisions/prompt")
        prompt_data = json.loads(prompt_call[4])
        self.assertEqual(prompt_data["id"], record["wake"]["message_id"])
        text = prompt_data["text"]
        self.assertIn(Q1, text)
        self.assertIn("Owner action: approve", text)
        self.assertIn("go ahead", text)
        self.assertIn(record["record_path"], text)
        self.assertIn("policy/autonomy.md", text)

        code, after = self.get_json(port, "/api/plugins/decisions")
        self.assertEqual(code, 200)
        first = next(i for i in after["items"] if i["item_id"] == ID1)
        self.assertTrue(first["answered"])
        self.assertEqual(first["decision"]["record_id"], record["record_id"])
        self.assertEqual(first["decision"]["wake"]["state"], "notified")
        self.assertEqual(after["decisions"][0]["record_id"], record["record_id"])
        second = next(i for i in after["items"] if i["item_id"] == ID2)
        self.assertFalse(second["answered"])

        submits = self.audit_entries(port, "decisions.submit")
        self.assertEqual(len(submits), 1)
        self.assertTrue(submits[0]["ok"])
        self.assertEqual(submits[0]["params"]["item_id"], ID1)
        self.assertEqual(submits[0]["params"]["action"], "approve")
        self.assertEqual(submits[0]["params"]["note_chars"], len("go ahead"))
        self.assertIn("wake pending", submits[0]["result"])
        self.assertNotIn("go ahead", json.dumps(submits[0]))
        wakes = self.audit_entries(port, "decisions.wake")
        self.assertEqual(len(wakes), 1)
        self.assertTrue(wakes[0]["ok"])
        self.assertEqual(wakes[0]["result"], "notified")
        self.assertEqual(wakes[0]["params"]["item_id"], ID1)
        self.assertEqual(wakes[0]["params"]["record_id"], record["record_id"])

    def test_idempotent_repeat_does_not_duplicate(self):
        _, port = self.start_server()
        first_code, first = self.post_json(port, "/api/plugins/decisions", {"item_id": ID1, "action": "approve"})
        self.assertEqual(first_code, 200)
        self.wait_wake(port, ID1)
        again_code, again = self.post_json(
            port, "/api/plugins/decisions", {"item_id": ID1, "action": "approve", "note": "ignored"}
        )
        self.assertEqual(again_code, 200)
        self.assertTrue(again["idempotent"])
        self.assertEqual(again["record"]["record_id"], first["record"]["record_id"])
        self.assertEqual(again["record"]["note"], "")
        self.assertEqual(again["record"]["wake"]["state"], "notified")
        # Different action without revise still returns the existing record.
        code, different = self.post_json(port, "/api/plugins/decisions", {"item_id": ID1, "action": "deny"})
        self.assertEqual(code, 200)
        self.assertTrue(different["idempotent"])
        self.assertEqual(different["record"]["action"], "approve")

        files = list(self.records_dir().glob("*.json"))
        self.assertEqual(len(files), 1)
        self.assertEqual(self.decisions_md().count(f"Owner decision via Studio Dashboard: approve ({ID1})"), 1)
        prompt_calls = [c for c in self.fakes.opencode_api_calls() if c[2].endswith("/prompt")]
        self.assertEqual(len(prompt_calls), 1)
        self.assertEqual(len(self.audit_entries(port, "decisions.submit")), 1)
        self.assertEqual(len(self.audit_entries(port, "decisions.wake")), 1)

    def test_revise_creates_new_record_and_wakes_again(self):
        _, port = self.start_server()
        code, first = self.post_json(port, "/api/plugins/decisions", {"item_id": ID1, "action": "approve"})
        self.assertEqual(code, 200)
        self.wait_wake(port, ID1)
        code, revised = self.post_json(
            port,
            "/api/plugins/decisions",
            {"item_id": ID1, "action": "deny", "note": "changed my mind", "revise": True},
        )
        self.assertEqual(code, 200, revised)
        self.assertFalse(revised["idempotent"])
        record = revised["record"]
        self.assertEqual(record["wake"]["state"], "pending")
        self.assertNotEqual(record["record_id"], first["record"]["record_id"])
        self.assertEqual(record["revised_from"], first["record"]["record_id"])
        self.assertEqual(record["action"], "deny")

        def revised_notified():
            code2, payload = self.get_json(port, "/api/plugins/decisions")
            for item in payload.get("items", []):
                if item["item_id"] == ID1:
                    decision = item.get("decision") or {}
                    if decision.get("record_id") == record["record_id"] and (decision.get("wake") or {}).get("state") == "notified":
                        return decision
            return None

        done = self.wait_for(revised_notified)
        self.assertEqual(done["action"], "deny")
        self.assertEqual(len(list(self.records_dir().glob("*.json"))), 2)
        md = self.decisions_md()
        self.assertEqual(md.count("Owner decision via Studio Dashboard: approve ("), 1)
        self.assertEqual(md.count("Owner decision via Studio Dashboard: deny ("), 1)
        prompts = [c for c in self.fakes.opencode_api_calls() if c[2].endswith("/prompt")]
        self.assertEqual(len(prompts), 2)
        self.assertEqual(len(self.audit_entries(port, "decisions.submit")), 2)
        self.assertEqual(len(self.audit_entries(port, "decisions.wake")), 2)

    def test_validation_errors(self):
        _, port = self.start_server()
        cases = [
            ({"item_id": ID1, "action": "reply"}, 400, "note_required"),
            ({"item_id": ID1, "action": "reply", "note": "   "}, 400, "note_required"),
            ({"item_id": ID1, "action": "approve", "note": "x" * 2001}, 400, "note_too_long"),
            ({"item_id": ID1, "action": "maybe"}, 400, "invalid_action"),
            ({"item_id": "x", "action": "approve"}, 400, "invalid_item_id"),
            ({"item_id": "bad id!", "action": "approve"}, 400, "invalid_item_id"),
            ({"item_id": "dec-000000000000", "action": "approve"}, 404, "unknown_item"),
            ({"item_id": ID1, "action": "approve", "revise": "yes"}, 400, "invalid_revise"),
            ({"item_id": ID1, "action": "approve", "note": 123}, 400, "invalid_note"),
            ({"item_id": ID1, "action": "approve", "note": "bad\x00note"}, 400, "invalid_note"),
            ({"action": "approve"}, 400, "invalid_item_id"),
            ({}, 400, "invalid_item_id"),
        ]
        for body, expected_code, expected_error in cases:
            with self.subTest(body=body):
                code, payload = self.post_json(port, "/api/plugins/decisions", body)
                self.assertEqual(code, expected_code, payload)
                self.assertEqual(payload["error"], expected_error)
        # Nothing was written by the rejected attempts.
        self.assertFalse(self.records_dir().exists() and list(self.records_dir().glob("*.json")))
        self.assertNotIn("Studio Dashboard", self.decisions_md())

        # Valid reply with a note is recorded and woke the Master.
        code, payload = self.post_json(
            port, "/api/plugins/decisions", {"item_id": ID2, "action": "reply", "note": "Keep the neutral names."}
        )
        self.assertEqual(code, 200, payload)
        self.assertEqual(payload["record"]["action"], "reply")
        self.assertEqual(payload["record"]["note"], "Keep the neutral names.")
        self.assertEqual(payload["record"]["wake"]["state"], "pending")
        self.assertIn("- Note: Keep the neutral names.", self.decisions_md())
        done = self.wait_wake(port, ID2)
        self.assertEqual(done["wake"]["state"], "notified")

    def test_later_snoozes_without_waking(self):
        _, port = self.start_server()
        before = time.time()
        code, payload = self.post_json(
            port, "/api/plugins/decisions", {"item_id": ID1, "action": "later", "note": "ask me tomorrow"}
        )
        self.assertEqual(code, 200, payload)
        record = payload["record"]
        self.assertEqual(record["action"], "later")
        self.assertEqual(record["wake"]["state"], "skipped")
        self.assertIsNone(record["wake"]["error"])
        self.assertIsNone(record["wake"]["message_id"])
        self.assertIsNotNone(record["snoozed_until"])
        snoozed = datetime.strptime(record["snoozed_until"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp()
        self.assertAlmostEqual(snoozed - before, 24 * 3600, delta=120)
        # No wake: no opencode invocations at all.
        time.sleep(0.15)
        self.assertEqual(self.fakes.opencode_api_calls(), [])
        self.assertTrue((self.studio / record["record_path"]).is_file())
        self.assertIn(f"Owner decision via Studio Dashboard: later ({ID1})", self.decisions_md())

        code, after = self.get_json(port, "/api/plugins/decisions")
        first = next(i for i in after["items"] if i["item_id"] == ID1)
        self.assertTrue(first["answered"])
        self.assertTrue(first["snooze_active"])
        self.assertEqual(first["snoozed_until"], record["snoozed_until"])
        self.assertEqual(first["decision"]["action"], "later")
        submits = self.audit_entries(port, "decisions.submit")
        self.assertEqual(len(submits), 1)
        self.assertTrue(submits[0]["ok"])
        self.assertEqual(submits[0]["result"], "snoozed")
        self.assertEqual(self.audit_entries(port, "decisions.wake"), [])

        # Revising later -> approve wakes the Master and clears the snooze.
        code, revised = self.post_json(
            port, "/api/plugins/decisions", {"item_id": ID1, "action": "approve", "revise": True}
        )
        self.assertEqual(code, 200, revised)
        self.assertEqual(revised["record"]["wake"]["state"], "pending")
        self.assertIsNone(revised["record"]["snoozed_until"])
        done = self.wait_wake(port, ID1)
        self.assertEqual(done["wake"]["state"], "notified")
        self.assertEqual(len(self.fakes.opencode_api_calls()) > 0, True)
        code, after = self.get_json(port, "/api/plugins/decisions")
        first = next(i for i in after["items"] if i["item_id"] == ID1)
        self.assertFalse(first["snooze_active"])
        self.assertIsNone(first["snoozed_until"])

    def test_wake_failure_is_recorded_and_decision_kept(self):
        self.fakes.write_config("opencode", {"create_fail": True, "create_error": "opencode service down"})
        _, port = self.start_server()
        code, payload = self.post_json(port, "/api/plugins/decisions", {"item_id": ID1, "action": "approve"})
        self.assertEqual(code, 200, payload)
        self.assertTrue(payload["ok"])
        record = payload["record"]
        self.assertEqual(record["wake"]["state"], "pending")
        self.assertTrue((self.studio / record["record_path"]).is_file())
        self.assertIn("Owner decision via Studio Dashboard: approve", self.decisions_md())

        failed = self.wait_wake(port, ID1, expect="failed")
        self.assertEqual(failed["wake"]["state"], "failed")
        self.assertIn("opencode service down", failed["wake"]["error"])
        on_disk = json.loads((self.studio / record["record_path"]).read_text(encoding="utf-8"))
        self.assertEqual(on_disk["wake"]["state"], "failed")
        submits = self.audit_entries(port, "decisions.submit")
        self.assertEqual(len(submits), 1)
        self.assertTrue(submits[0]["ok"])
        wakes = self.audit_entries(port, "decisions.wake")
        self.assertEqual(len(wakes), 1)
        self.assertFalse(wakes[0]["ok"])
        self.assertIn("opencode service down", wakes[0]["result"])
        code, after = self.get_json(port, "/api/plugins/decisions")
        first = next(i for i in after["items"] if i["item_id"] == ID1)
        self.assertTrue(first["answered"])
        self.assertEqual(first["decision"]["wake"]["state"], "failed")

    def test_wake_runs_in_background_so_post_returns_fast(self):
        self.fakes.write_config("opencode", {"delay": 1.0})
        _, port = self.start_server(wake_timeout=5)
        started = time.monotonic()
        code, payload = self.post_json(port, "/api/plugins/decisions", {"item_id": ID1, "action": "approve"})
        elapsed = time.monotonic() - started
        self.assertEqual(code, 200, payload)
        self.assertLess(elapsed, 0.5)
        self.assertEqual(payload["record"]["wake"]["state"], "pending")
        record_file = self.studio / payload["record"]["record_path"]
        on_disk = json.loads(record_file.read_text(encoding="utf-8"))
        self.assertEqual(on_disk["wake"]["state"], "pending")
        self.assertIn("Owner decision via Studio Dashboard: approve", self.decisions_md())

        done = self.wait_wake(port, ID1, timeout=10)
        self.assertEqual(done["wake"]["state"], "notified")
        on_disk = json.loads(record_file.read_text(encoding="utf-8"))
        self.assertEqual(on_disk["wake"]["state"], "notified")

    def test_stale_pending_wake_is_reconciled_on_startup(self):
        records_dir = self.records_dir()
        records_dir.mkdir(parents=True, exist_ok=True)
        pending_id = f"20261223T060000000Z-{ID1}"
        pending = {
            "schema": 1,
            "record_id": pending_id,
            "item_id": ID1,
            "question": Q1,
            "projects": "demo",
            "risk": "amber",
            "asked": "2026-12-23 05:00Z",
            "action": "approve",
            "note": "",
            "source": "studio-dashboard",
            "created_at": "2026-12-23T06:00:00Z",
            "revised_from": None,
            "snoozed_until": None,
            "wake": {
                "state": "pending",
                "at": "2026-12-23T06:00:00Z",
                "error": None,
                "session_id": "ses_dashboard_decisions",
                "message_id": "msg_aaaaaaaaaaaaaaaaaaaa",
            },
            "record_path": f"work/inbox/owner-decisions/{pending_id}.json",
        }
        (records_dir / f"{pending_id}.json").write_text(json.dumps(pending), encoding="utf-8")
        notified_id = f"20261223T055900000Z-{ID2}"
        notified = dict(pending)
        notified.update(
            {
                "record_id": notified_id,
                "item_id": ID2,
                "question": Q2,
                "action": "deny",
                "created_at": "2026-12-23T05:59:00Z",
                "record_path": f"work/inbox/owner-decisions/{notified_id}.json",
                "wake": {
                    "state": "notified",
                    "at": "2026-12-23T05:59:01Z",
                    "error": None,
                    "session_id": "ses_dashboard_decisions",
                    "message_id": "msg_bbbbbbbbbbbbbbbbbbbb",
                },
            }
        )
        (records_dir / f"{notified_id}.json").write_text(json.dumps(notified), encoding="utf-8")

        _, port = self.start_server()
        reconciled = json.loads((records_dir / f"{pending_id}.json").read_text(encoding="utf-8"))
        self.assertEqual(reconciled["wake"]["state"], "failed")
        self.assertEqual(reconciled["wake"]["error"], "Interrupted by dashboard restart")
        self.assertNotEqual(reconciled["wake"]["at"], "2026-12-23T06:00:00Z")
        self.assertEqual(reconciled["action"], "approve")
        untouched = json.loads((records_dir / f"{notified_id}.json").read_text(encoding="utf-8"))
        self.assertEqual(untouched["wake"]["state"], "notified")
        self.assertIsNone(untouched["wake"]["error"])

        code, payload = self.get_json(port, "/api/plugins/decisions")
        self.assertEqual(code, 200)
        by_item = {item["item_id"]: item for item in payload["items"]}
        self.assertEqual(by_item[ID1]["decision"]["wake"]["state"], "failed")
        self.assertIn("Interrupted by dashboard restart", by_item[ID1]["decision"]["wake"]["error"])
        self.assertEqual(by_item[ID2]["decision"]["wake"]["state"], "notified")

        wakes = self.audit_entries(port, "decisions.wake")
        self.assertEqual(len(wakes), 1)
        self.assertFalse(wakes[0]["ok"])
        self.assertEqual(wakes[0]["params"]["item_id"], ID1)
        self.assertEqual(wakes[0]["params"]["record_id"], pending_id)
        self.assertIn("Interrupted by dashboard restart", wakes[0]["result"])
        # Reconciliation does not re-spend quota.
        self.assertEqual(self.fakes.opencode_api_calls(), [])

    def test_write_rate_limit(self):
        _, port = self.start_server(write_min_interval=0.4)
        code, first = self.post_json(port, "/api/plugins/decisions", {"item_id": ID1, "action": "approve"})
        self.assertEqual(code, 200, first)
        self.wait_wake(port, ID1)
        code, limited = self.post_json(port, "/api/plugins/decisions", {"item_id": ID2, "action": "approve"})
        self.assertEqual(code, 429)
        self.assertEqual(limited["error"], "rate_limited")
        self.assertIn("retry_after", limited)
        self.assertGreater(limited["retry_after"], 0)
        time.sleep(0.45)
        code, second = self.post_json(port, "/api/plugins/decisions", {"item_id": ID2, "action": "approve"})
        self.assertEqual(code, 200, second)
        self.wait_wake(port, ID2)

    def test_two_items_can_both_be_answered(self):
        _, port = self.start_server()
        code, one = self.post_json(port, "/api/plugins/decisions", {"item_id": ID1, "action": "approve"})
        self.assertEqual(code, 200)
        code, two = self.post_json(port, "/api/plugins/decisions", {"item_id": ID2, "action": "deny", "note": "nope"})
        self.assertEqual(code, 200)
        self.wait_wake(port, ID1)
        self.wait_wake(port, ID2)
        self.assertEqual(len(list(self.records_dir().glob("*.json"))), 2)
        code, after = self.get_json(port, "/api/plugins/decisions")
        self.assertEqual(len(after["items"]), 2)
        self.assertTrue(all(i["answered"] for i in after["items"]))
        self.assertTrue(all(i["decision"]["wake"]["state"] == "notified" for i in after["items"]))
        self.assertEqual(len(after["decisions"]), 2)


if __name__ == "__main__":
    unittest.main()
