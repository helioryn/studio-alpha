import json
import time
import unittest

from tests.control_base import ControlTestCase


class AskChatTests(ControlTestCase):
    def test_send_returns_immediately_reply_completes_and_persists(self):
        self.fakes.write_config("opencode", {"echo": True, "polls_before_reply": 2})
        _, port = self.start_server()
        started = time.monotonic()
        code, payload = self.post_json(port, "/api/plugins/ask/messages", {"message": "Hello Master"})
        elapsed = time.monotonic() - started
        self.assertEqual(code, 200, payload)
        self.assertLess(elapsed, 1.0)
        self.assertTrue(payload["ok"])
        self.assertIn("quota_note", payload)
        message = payload["message"]
        reply = payload["reply"]
        self.assertEqual(message["role"], "owner")
        self.assertTrue(message["id"].startswith("msg_"))
        self.assertEqual(message["text"], "Hello Master")
        self.assertEqual(message["status"], "queued")
        self.assertEqual(message["reply_id"], reply["id"])
        self.assertEqual(reply["role"], "master")
        self.assertEqual(reply["reply_to"], message["id"])
        self.assertEqual(reply["status"], "queued")
        self.assertIsInstance(message["at"], str)
        self.assertEqual(payload["position"], 1)

        done = self.wait_reply(port, reply["id"])
        self.assertEqual(done["status"], "done", done)
        self.assertEqual(done["text"], "ECHO: Hello Master")
        self.assertEqual(done["partial"], "")
        self.assertIsNone(done["error"])
        self.assertIsNotNone(done["started_at"])
        self.assertIsNotNone(done["finished_at"])
        self.assertFalse(done["truncated"])

        code, thread = self.get_json(port, "/api/plugins/ask/thread")
        self.assertEqual(code, 200)
        self.assertEqual(thread["session_id"], "ses_dashboard_ask")
        self.assertEqual(len(thread["messages"]), 2)
        self.assertEqual(thread["messages"][0]["status"], "done")
        self.assertEqual(thread["activity"]["pending"], 0)
        self.assertFalse(thread["activity"]["running"])
        self.assertEqual(thread["latest_id"], reply["id"])
        self.assertIn("quota", thread["quota_note"].lower())

        # Persisted on disk under data/chat.json.
        chat = json.loads((self.data_dir / "chat.json").read_text(encoding="utf-8"))
        self.assertEqual(chat["session_id"], "ses_dashboard_ask")
        self.assertEqual(chat["messages"][1]["text"], "ECHO: Hello Master")

        # OpenCode bridge: deterministic session id + prompt with our message id.
        calls = self.fakes.opencode_api_calls()
        create_call = next(c for c in calls if c[:3] == ["api", "POST", "/api/session"])
        create_data = json.loads(create_call[4])
        self.assertEqual(create_data["id"], "ses_dashboard_ask")
        self.assertEqual(create_data["title"], "Dashboard — Ask the Master")
        self.assertEqual(create_data["agent"], "studio")
        self.assertEqual(create_data["model"], {"id": "default-chat", "providerID": "opencode"})
        self.assertEqual(create_data["location"]["directory"], str(self.studio))
        prompt_call = next(c for c in calls if c[2] == "/api/session/ses_dashboard_ask/prompt")
        prompt_data = json.loads(prompt_call[4])
        self.assertEqual(prompt_data["id"], message["id"])
        self.assertEqual(prompt_data["text"], "Hello Master")
        self.assertEqual(prompt_data["delivery"], "queue")

        # Audit log records the write.
        code, audit = self.get_json(port, "/api/plugins/actions/audit")
        self.assertEqual(code, 200)
        entries = [e for e in audit["entries"] if e["action"] == "ask.message"]
        self.assertEqual(len(entries), 1)
        self.assertTrue(entries[0]["ok"])
        self.assertEqual(entries[0]["params"]["message_id"], message["id"])
        self.assertEqual(entries[0]["params"]["chars"], len("Hello Master"))
        self.assertNotIn("Hello Master", json.dumps(entries[0]))

    def test_fifo_queue_send_while_busy(self):
        self.fakes.write_config("opencode", {"echo": True, "polls_before_reply": 10})
        _, port = self.start_server()
        sent = []
        for text in ("one", "two", "three"):
            code, payload = self.post_json(port, "/api/plugins/ask/messages", {"message": text})
            self.assertEqual(code, 200, payload)
            sent.append(payload)
        self.assertEqual([p["queued"] for p in sent], [1, 2, 3])
        for payload in sent:
            self.assertEqual(payload["reply"]["status"], "queued")
        first_reply = self.wait_reply(port, sent[0]["reply"]["id"], timeout=8)
        second_reply = self.wait_reply(port, sent[1]["reply"]["id"], timeout=8)
        third_reply = self.wait_reply(port, sent[2]["reply"]["id"], timeout=8)
        self.assertEqual(
            [first_reply["text"], second_reply["text"], third_reply["text"]],
            ["ECHO: one", "ECHO: two", "ECHO: three"],
        )
        code, thread = self.get_json(port, "/api/plugins/ask/thread")
        ids = [m["id"] for m in thread["messages"]]
        expected = []
        for payload in sent:
            expected.extend([payload["message"]["id"], payload["reply"]["id"]])
        self.assertEqual(ids, expected)
        for msg in thread["messages"]:
            self.assertEqual(msg["status"], "done")
        prompt_ids = []
        for call in self.fakes.opencode_api_calls():
            if call[2] == "/api/session/ses_dashboard_ask/prompt":
                prompt_ids.append(json.loads(call[4])["id"])
        self.assertEqual(prompt_ids, [p["message"]["id"] for p in sent])

    def test_partial_text_streams_while_running(self):
        self.fakes.write_config(
            "opencode", {"stream_partial": "Working on it…", "polls_before_reply": 12, "reply_text": "Final answer"}
        )
        _, port = self.start_server()
        payload = self.ask_send(port, "slow question")

        def partial_seen():
            code, thread = self.get_json(port, "/api/plugins/ask/thread")
            if code != 200:
                return None
            for msg in thread["messages"]:
                if msg["id"] == payload["reply"]["id"] and msg["status"] == "running" and msg["partial"]:
                    return msg
            return None

        running = self.wait_for(partial_seen)
        self.assertEqual(running["partial"], "Working on it…")
        self.assertEqual(running["text"], "")
        done = self.wait_reply(port, payload["reply"]["id"])
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["text"], "Final answer")
        self.assertEqual(done["partial"], "")

    def test_stop_running_message_then_worker_continues(self):
        self.fakes.write_config("opencode", {"never_idle": True, "stream_partial": "working"})
        _, port = self.start_server(ask_timeout=30)

        def running(reply_id):
            code, thread = self.get_json(port, "/api/plugins/ask/thread")
            for msg in thread.get("messages", []):
                if msg["id"] == reply_id and msg["status"] == "running":
                    return msg
            return None

        def prompt_count() -> int:
            return sum(1 for c in self.fakes.opencode_api_calls() if c[2] == "/api/session/ses_dashboard_ask/prompt")

        payload = self.ask_send(port, "please wander")
        self.wait_for(lambda: running(payload["reply"]["id"]))
        self.wait_for(lambda: prompt_count() >= 1)
        code, stop = self.post_json(port, f"/api/plugins/ask/messages/{payload['reply']['id']}/stop", {})
        self.assertEqual(code, 200, stop)
        self.assertTrue(stop["ok"])
        self.assertTrue(stop["stop_requested"])
        self.assertFalse(stop["already_finished"])
        stopped = self.wait_reply(port, payload["reply"]["id"])
        self.assertEqual(stopped["status"], "stopped")
        self.assertTrue(stopped["stopped"])
        self.assertEqual(stopped["error"], "Stopped by owner")

        state = json.loads((self.root / "opencode-state.json").read_text(encoding="utf-8"))
        session = state["sessions"]["ses_dashboard_ask"]
        self.assertGreaterEqual(session["interrupts"], 1)

        # Worker is free for the next message.
        self.fakes.write_config("opencode", {"echo": True, "polls_before_reply": 1})
        payload2 = self.ask_send(port, "next question")
        done2 = self.wait_reply(port, payload2["reply"]["id"])
        self.assertEqual(done2["status"], "done")
        self.assertEqual(done2["text"], "ECHO: next question")

    def test_stop_queued_message_never_sent(self):
        self.fakes.write_config("opencode", {"never_idle": True})
        _, port = self.start_server(ask_timeout=30)
        first = self.ask_send(port, "first")
        self.wait_for(
            lambda: any(
                m["id"] == first["reply"]["id"] and m["status"] == "running"
                for m in self.get_json(port, "/api/plugins/ask/thread")[1]["messages"]
            )
        )
        self.wait_for(
            lambda: any(
                c[2] == "/api/session/ses_dashboard_ask/prompt" and json.loads(c[4])["id"] == first["message"]["id"]
                for c in self.fakes.opencode_api_calls()
            )
        )
        second = self.ask_send(port, "second")
        # Stop using the owner message id (both ids are accepted).
        code, stop = self.post_json(port, f"/api/plugins/ask/messages/{second['message']['id']}/stop", {})
        self.assertEqual(code, 200, stop)
        self.assertFalse(stop["stop_requested"])
        self.assertFalse(stop["already_finished"])
        self.assertEqual(stop["reply"]["status"], "stopped")
        code, thread = self.get_json(port, "/api/plugins/ask/thread")
        second_reply = next(m for m in thread["messages"] if m["id"] == second["reply"]["id"])
        self.assertEqual(second_reply["status"], "stopped")
        self.assertEqual(second_reply["error"], "Stopped by owner")

        code, stop_first = self.post_json(port, f"/api/plugins/ask/messages/{first['reply']['id']}/stop", {})
        self.assertEqual(code, 200)
        self.assertTrue(stop_first["stop_requested"])
        self.wait_reply(port, first["reply"]["id"])
        self.wait_for(lambda: self.get_json(port, "/api/plugins/ask/thread")[1]["activity"]["pending"] == 0)
        time.sleep(0.15)
        prompt_ids = [
            json.loads(c[4])["id"]
            for c in self.fakes.opencode_api_calls()
            if c[2] == "/api/session/ses_dashboard_ask/prompt"
        ]
        self.assertEqual(prompt_ids, [first["message"]["id"]])

    def test_stop_terminal_and_unknown_and_invalid_ids(self):
        self.fakes.write_config("opencode", {"echo": True, "polls_before_reply": 1})
        _, port = self.start_server()
        payload = self.ask_send(port, "quick")
        self.wait_reply(port, payload["reply"]["id"])
        code, stop = self.post_json(port, f"/api/plugins/ask/messages/{payload['reply']['id']}/stop", {})
        self.assertEqual(code, 200)
        self.assertTrue(stop["already_finished"])
        self.assertFalse(stop["stop_requested"])
        self.assertEqual(stop["reply"]["status"], "done")

        code, missing = self.post_json(port, "/api/plugins/ask/messages/msg_doesnotexist/stop", {})
        self.assertEqual(code, 404)
        self.assertEqual(missing["error"], "message_not_found")
        code, bad = self.post_json(port, "/api/plugins/ask/messages/msg_UPPER/stop", {})
        self.assertEqual(code, 400)
        self.assertEqual(bad["error"], "invalid_message_id")
        code, bad_space = self.post_json(port, "/api/plugins/ask/messages/bad%20id/stop", {})
        self.assertEqual(code, 400)

    def test_timeout_marks_error_interrupts_and_does_not_retry(self):
        self.fakes.write_config("opencode", {"never_idle": True})
        _, port = self.start_server(ask_timeout=1)
        started = time.monotonic()
        payload = self.ask_send(port, "too slow")
        failed = self.wait_reply(port, payload["reply"]["id"], timeout=6)
        elapsed = time.monotonic() - started
        self.assertEqual(failed["status"], "error")
        self.assertIn("Timed out after 1s", failed["error"])
        self.assertFalse(failed["stopped"])
        self.assertLess(elapsed, 4.0)
        model_calls = [c for c in self.fakes.opencode_api_calls() if c[2] == "/api/session/ses_dashboard_ask/prompt"]
        self.assertEqual(len(model_calls), 1)
        interrupts = [c for c in self.fakes.opencode_api_calls() if c[2].endswith("/interrupt")]
        self.assertGreaterEqual(len(interrupts), 1)

    def test_prompt_failure_reports_honest_error_without_retry(self):
        self.fakes.write_config("opencode", {"prompt_fail": True, "prompt_error": "usage limit reached"})
        _, port = self.start_server()
        payload = self.ask_send(port, "quota question")
        failed = self.wait_reply(port, payload["reply"]["id"])
        self.assertEqual(failed["status"], "error")
        self.assertIn("usage limit", failed["error"])
        calls = self.fakes.opencode_api_calls()
        self.assertEqual(sum(1 for c in calls if c[2] == "/api/session/ses_dashboard_ask/prompt"), 1)
        code, thread = self.get_json(port, "/api/plugins/ask/thread")
        owner = next(m for m in thread["messages"] if m["id"] == payload["message"]["id"])
        self.assertEqual(owner["status"], "error")

    def test_idle_failure_reports_error(self):
        self.fakes.write_config("opencode", {"outcome": "failed", "idle_error": "provider failed hard"})
        _, port = self.start_server()
        payload = self.ask_send(port, "will fail")
        failed = self.wait_reply(port, payload["reply"]["id"])
        self.assertEqual(failed["status"], "error")
        self.assertIn("provider failed hard", failed["error"])
        self.assertEqual(failed["text"], "")

    def test_queue_depth_is_bounded(self):
        self.fakes.write_config("opencode", {"never_idle": True})
        _, port = self.start_server(ask_timeout=30)
        for i in range(10):
            code, payload = self.post_json(port, "/api/plugins/ask/messages", {"message": f"queued {i}"})
            self.assertEqual(code, 200, payload)
        code, rejected = self.post_json(port, "/api/plugins/ask/messages", {"message": "one too many"})
        self.assertEqual(code, 429)
        self.assertEqual(rejected["error"], "queue_full")
        self.assertEqual(rejected["limit"], 10)
        self.assertEqual(rejected["queued"], 10)
        code, thread = self.get_json(port, "/api/plugins/ask/thread")
        self.assertEqual(len(thread["messages"]), 20)

    def test_message_validation(self):
        self.fakes.write_config("opencode", {"echo": True, "polls_before_reply": 1})
        _, port = self.start_server()
        cases = [
            ({}, 400, "message_required"),
            ({"message": ""}, 400, "message_required"),
            ({"message": "   "}, 400, "message_required"),
            ({"message": 123}, 400, "message_required"),
            ({"message": "a" * 2001}, 400, "message_too_long"),
            ({"message": "bad\x00null"}, 400, "invalid_message"),
        ]
        for body, expected_code, expected_error in cases:
            with self.subTest(body=str(body)[:40]):
                code, payload = self.post_json(port, "/api/plugins/ask/messages", body)
                self.assertEqual(code, expected_code)
                self.assertEqual(payload["error"], expected_error)
        code, thread = self.get_json(port, "/api/plugins/ask/thread")
        self.assertEqual(thread["messages"], [])
        # Exactly 2000 chars is accepted.
        code, payload = self.post_json(port, "/api/plugins/ask/messages", {"message": "b" * 2000})
        self.assertEqual(code, 200)
        done = self.wait_reply(port, payload["reply"]["id"])
        self.assertEqual(done["status"], "done")

    def test_model_and_agent_settings_apply_to_session(self):
        self.fakes.write_config("opencode", {"echo": True, "polls_before_reply": 1})
        _, port = self.start_server()
        first = self.ask_send(port, "first")
        self.wait_reply(port, first["reply"]["id"])
        code, updated = self.post_json(
            port,
            "/api/plugins/settings/settings",
            {"ask_model": "example/other-model#fast", "studio_agent": "reviewer"},
        )
        self.assertEqual(code, 200, updated)
        self.assertIn("ask_model", updated["changed"])
        self.assertIn("studio_agent", updated["changed"])

        second = self.ask_send(port, "second")
        self.wait_reply(port, second["reply"]["id"])
        calls = self.fakes.opencode_api_calls()
        model_switch = [c for c in calls if c[2] == "/api/session/ses_dashboard_ask/model"]
        agent_switch = [c for c in calls if c[2] == "/api/session/ses_dashboard_ask/agent"]
        self.assertEqual(len(model_switch), 1)
        self.assertEqual(json.loads(model_switch[0][4]), {"model": {"id": "other-model", "providerID": "example", "variant": "fast"}})
        self.assertEqual(len(agent_switch), 1)
        self.assertEqual(json.loads(agent_switch[0][4]), {"agent": "reviewer"})

        third = self.ask_send(port, "third")
        self.wait_reply(port, third["reply"]["id"])
        calls = self.fakes.opencode_api_calls()
        self.assertEqual(len([c for c in calls if c[2] == "/api/session/ses_dashboard_ask/model"]), 1)
        self.assertEqual(len([c for c in calls if c[2] == "/api/session/ses_dashboard_ask/agent"]), 1)
        # Session is created with the original defaults (deterministic create-if-missing).
        create_call = next(c for c in calls if c[:3] == ["api", "POST", "/api/session"])
        create_data = json.loads(create_call[4])
        self.assertEqual(create_data["agent"], "studio")

    def test_thread_since_filter_and_restart_sanitises_running_messages(self):
        self.fakes.write_config("opencode", {"echo": True, "polls_before_reply": 1})
        server1, port = self.start_server()
        first = self.ask_send(port, "before restart")
        self.wait_reply(port, first["reply"]["id"])

        code, tail = self.get_json(port, f"/api/plugins/ask/thread?since={first['message']['id']}")
        self.assertEqual(code, 200)
        self.assertTrue(tail["since_applied"])
        self.assertEqual([m["id"] for m in tail["messages"]], [first["reply"]["id"]])
        code, full = self.get_json(port, "/api/plugins/ask/thread?since=msg_unknownid")
        self.assertFalse(full["since_applied"])
        self.assertEqual(len(full["messages"]), 2)
        self.stop_server(server1)

        # Simulate a message that was running when the dashboard stopped.
        chat_path = self.data_dir / "chat.json"
        chat = json.loads(chat_path.read_text(encoding="utf-8"))
        chat["messages"].extend(
            [
                {
                    "id": "msg_aaaaaaaaaaaaaaaaaaaa",
                    "role": "owner",
                    "text": "interrupted question",
                    "at": "2026-12-23T06:00:00Z",
                    "status": "running",
                    "reply_id": "msg_bbbbbbbbbbbbbbbbbbbb",
                },
                {
                    "id": "msg_bbbbbbbbbbbbbbbbbbbb",
                    "role": "master",
                    "reply_to": "msg_aaaaaaaaaaaaaaaaaaaa",
                    "text": "",
                    "partial": "half an answer",
                    "at": "2026-12-23T06:00:00Z",
                    "started_at": "2026-12-23T06:00:01Z",
                    "finished_at": None,
                    "status": "running",
                    "error": None,
                    "stopped": False,
                    "truncated": False,
                },
            ]
        )
        chat_path.write_text(json.dumps(chat), encoding="utf-8")

        server2, port2 = self.start_server()
        code, thread = self.get_json(port2, "/api/plugins/ask/thread")
        self.assertEqual(code, 200)
        self.assertEqual(len(thread["messages"]), 4)
        interrupted = next(m for m in thread["messages"] if m["id"] == "msg_bbbbbbbbbbbbbbbbbbbb")
        self.assertEqual(interrupted["status"], "error")
        self.assertEqual(interrupted["error"], "Interrupted by dashboard restart")
        self.assertEqual(interrupted["text"], "half an answer")
        self.assertEqual(interrupted["partial"], "")
        self.assertIsNotNone(interrupted["finished_at"])
        owner = next(m for m in thread["messages"] if m["id"] == "msg_aaaaaaaaaaaaaaaaaaaa")
        self.assertEqual(owner["status"], "error")
        self.assertEqual(thread["activity"]["pending"], 0)
        # No automatic retry of the interrupted question.
        prompts = [c for c in self.fakes.opencode_api_calls() if c[2] == "/api/session/ses_dashboard_ask/prompt"]
        self.assertEqual(len(prompts), 1)

        # Chat keeps working after a restart.
        again = self.ask_send(port2, "after restart")
        done = self.wait_reply(port2, again["reply"]["id"])
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["text"], "ECHO: after restart")

    def test_long_reply_is_truncated_and_flagged(self):
        self.fakes.write_config("opencode", {"reply_text": "Z" * 70000, "polls_before_reply": 1})
        _, port = self.start_server()
        payload = self.ask_send(port, "long one")
        done = self.wait_reply(port, payload["reply"]["id"])
        self.assertEqual(done["status"], "done")
        self.assertEqual(len(done["text"]), 64000)
        self.assertTrue(done["truncated"])

    def test_real_shutdown_marks_running_message_interrupted(self):
        self.fakes.write_config("opencode", {"never_idle": True})
        server, port = self.start_server(ask_timeout=30)
        payload = self.ask_send(port, "stopping soon")
        self.wait_for(
            lambda: any(
                m["id"] == payload["reply"]["id"] and m["status"] == "running"
                for m in self.get_json(port, "/api/plugins/ask/thread")[1]["messages"]
            )
        )
        self.stop_server(server)
        chat = json.loads((self.data_dir / "chat.json").read_text(encoding="utf-8"))
        master = next(m for m in chat["messages"] if m["id"] == payload["reply"]["id"])
        self.assertEqual(master["status"], "error")
        self.assertIn("stopped", master["error"].lower())
        self.assertIsNotNone(master["finished_at"])
        # Restart shows the honest state and does not auto-retry.
        _, port2 = self.start_server()
        code, thread = self.get_json(port2, "/api/plugins/ask/thread")
        self.assertEqual(code, 200)
        self.assertEqual(thread["activity"]["pending"], 0)
        self.assertEqual(next(m for m in thread["messages"] if m["id"] == payload["reply"]["id"])["status"], "error")

    def test_polls_older_message_pages_when_turn_exceeds_first_page(self):
        self.fakes.write_config(
            "opencode", {"echo": True, "polls_before_reply": 2, "padding_messages": 12, "page_size": 6}
        )
        _, port = self.start_server()
        payload = self.ask_send(port, "many messages")
        done = self.wait_reply(port, payload["reply"]["id"], timeout=10)
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["text"], "ECHO: many messages")
        # With 15 messages in the turn and page_size 6, the user message is on page 3:
        # the bridge must follow cursor.next via URL query params (real CLI ignores --param on GET).
        calls = self.fakes.opencode_api_calls()
        cursor_paths = [c[2] for c in calls if len(c) > 2 and "?cursor=" in c[2]]
        self.assertTrue(cursor_paths, calls)
        self.assertTrue(any("cursor=page%3A6" in path for path in cursor_paths), cursor_paths)
        self.assertTrue(any("cursor=page%3A12" in path for path in cursor_paths), cursor_paths)
        first_pages = [c[2] for c in calls if len(c) > 2 and c[2].endswith("/message?limit=50&order=desc")]
        self.assertTrue(first_pages, calls)
        for call in calls:
            if len(call) > 1 and call[1] == "GET":
                self.assertNotIn("--param", call)

    def test_worker_exception_fails_reply_and_worker_keeps_going(self):
        self.fakes.write_config("opencode", {"echo": True, "polls_before_reply": 1})
        server, port = self.start_server()
        service = server.dash_registry.plugins["ask"].context.ask_service
        original = service._process
        calls = {"n": 0}

        def flaky(owner, master):
            calls["n"] += 1
            if calls["n"] == 1:
                raise RuntimeError("unexpected boom")
            return original(owner, master)

        service._process = flaky
        first = self.ask_send(port, "will explode")
        failed = self.wait_reply(port, first["reply"]["id"])
        self.assertEqual(failed["status"], "error")
        self.assertIn("Internal error", failed["error"])
        self.assertIn("unexpected boom", failed["error"])
        self.assertTrue(service.worker.is_alive())
        second = self.ask_send(port, "works after error")
        done = self.wait_reply(port, second["reply"]["id"])
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["text"], "ECHO: works after error")

    def test_worker_restart_finalizes_orphaned_running_entry(self):
        self.fakes.write_config("opencode", {"echo": True, "polls_before_reply": 1})
        server, port = self.start_server()
        service = server.dash_registry.plugins["ask"].context.ask_service
        with service.lock:
            service.messages.extend(
                [
                    {
                        "id": "msg_aaaaaaaaaaaaaaaaaaaa",
                        "role": "owner",
                        "text": "orphan question",
                        "at": "2026-12-23T06:00:00Z",
                        "status": "running",
                        "reply_id": "msg_bbbbbbbbbbbbbbbbbbbb",
                    },
                    {
                        "id": "msg_bbbbbbbbbbbbbbbbbbbb",
                        "role": "master",
                        "reply_to": "msg_aaaaaaaaaaaaaaaaaaaa",
                        "text": "",
                        "partial": "half",
                        "at": "2026-12-23T06:00:00Z",
                        "started_at": "2026-12-23T06:00:01Z",
                        "finished_at": None,
                        "status": "running",
                        "error": None,
                        "stopped": False,
                        "truncated": False,
                    },
                ]
            )
            service._persist_locked()
            self.assertIsNone(service.worker)
        fresh = self.ask_send(port, "fresh question")
        done = self.wait_reply(port, fresh["reply"]["id"])
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["text"], "ECHO: fresh question")
        code, thread = self.get_json(port, "/api/plugins/ask/thread")
        orphan = next(m for m in thread["messages"] if m["id"] == "msg_bbbbbbbbbbbbbbbbbbbb")
        self.assertEqual(orphan["status"], "error")
        self.assertEqual(orphan["error"], "Interrupted when the chat worker restarted")
        self.assertEqual(orphan["text"], "half")
        self.assertEqual(orphan["partial"], "")
        owner = next(m for m in thread["messages"] if m["id"] == "msg_aaaaaaaaaaaaaaaaaaaa")
        self.assertEqual(owner["status"], "error")
        prompt_ids = [
            json.loads(c[4])["id"]
            for c in self.fakes.opencode_api_calls()
            if c[2] == "/api/session/ses_dashboard_ask/prompt"
        ]
        self.assertEqual(prompt_ids, [fresh["message"]["id"]])

    def test_history_and_status_endpoints(self):
        self.fakes.write_config("opencode", {"echo": True, "polls_before_reply": 1})
        _, port = self.start_server()
        code, status = self.get_json(port, "/api/plugins/ask/status")
        self.assertEqual(code, 200)
        self.assertEqual(status["session_id"], "ses_dashboard_ask")
        self.assertEqual(status["activity"]["pending"], 0)
        self.assertEqual(status["limits"]["max_message_chars"], 2000)
        payload = self.ask_send(port, "history check")
        self.wait_reply(port, payload["reply"]["id"])
        code, history = self.get_json(port, "/api/plugins/ask/history")
        self.assertEqual(code, 200)
        self.assertEqual(len(history["messages"]), 2)


if __name__ == "__main__":
    unittest.main()
