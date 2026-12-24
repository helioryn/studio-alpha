"""Ask the Master — real chat thread backed by a dedicated OpenCode session."""

from __future__ import annotations

import re
import secrets
import threading
import time
import traceback
from typing import Any

from studiodashboard.core import (
    ASK_SESSION_ID,
    ASK_SESSION_TITLE,
    CoreServices,
    PluginError,
    read_json,
    redact_text,
    utc_now,
    write_json_atomic,
)
from studiodashboard.identity import decorate_message, speaker_identities

MAX_MESSAGE_CHARS = 2000
MAX_QUEUE = 10
MAX_REPLY_CHARS = 64000
PARTIAL_MAX = 16000
MAX_THREAD_MESSAGES = 200
MAX_SESSIONS_MESSAGES_PAGE = 50
MAX_MESSAGE_PAGES = 10
MESSAGE_ID_RE = re.compile(r"^msg_[a-z0-9]{1,40}$")
QUOTA_NOTE = (
    "Each message spends OpenCode quota. Ask uses OpenCode's configured default model "
    "unless you choose a specific model in Settings."
)


def _now_ms() -> str:
    return utc_now()


def summarize_turn(messages: list[dict[str, Any]], user_id: str) -> dict[str, Any]:
    """Extract the reply for *user_id* from an OpenCode message list (newest first)."""
    idx = next((i for i, m in enumerate(messages) if isinstance(m, dict) and m.get("id") == user_id), None)
    if idx is None:
        return {"found": False, "partial": "", "idle": False, "outcome": None, "error": None}
    newer = list(reversed(messages[:idx]))
    texts: list[str] = []
    idle = False
    outcome: str | None = None
    error: str | None = None
    for message in newer:
        mtype = message.get("type")
        if mtype == "assistant":
            err = message.get("error")
            if isinstance(err, dict) and err.get("message") and error is None:
                error = str(err["message"])
            for item in message.get("content") or []:
                if isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str):
                    texts.append(item["text"])
        elif mtype == "idle":
            idle = True
            outcome = message.get("outcome")
            err = message.get("error")
            if isinstance(err, dict) and err.get("message"):
                error = str(err["message"])
            break
    return {"found": True, "partial": "\n".join(texts).strip(), "idle": idle, "outcome": outcome, "error": error}


class AskService:
    """FIFO chat queue: one worker sends messages in order and polls OpenCode for replies."""

    def __init__(self, services: CoreServices) -> None:
        self.services = services
        self.settings = services.settings
        self.lock = threading.RLock()
        self.cond = threading.Condition(self.lock)
        self.messages: list[dict[str, Any]] = []
        self.updated_at: str | None = None
        self.queue: list[str] = []
        self.stop_requests: set[str] = set()
        self.worker: threading.Thread | None = None
        self._load()

    # --- persistence -------------------------------------------------------

    def _load(self) -> None:
        raw = read_json(self.settings.chat_path, None)
        messages: list[dict[str, Any]] = []
        changed = False
        if isinstance(raw, dict):
            self.updated_at = raw.get("updated_at") if isinstance(raw.get("updated_at"), str) else None
            raw_messages = raw.get("messages")
            if isinstance(raw_messages, list):
                for entry in raw_messages:
                    if not isinstance(entry, dict):
                        continue
                    if entry.get("role") not in {"owner", "master"}:
                        continue
                    msg_id = entry.get("id")
                    if not isinstance(msg_id, str) or not MESSAGE_ID_RE.match(msg_id):
                        continue
                    normalized = {
                        "id": msg_id,
                        "role": entry["role"],
                        "text": entry.get("text") if isinstance(entry.get("text"), str) else "",
                        "at": entry.get("at") if isinstance(entry.get("at"), str) else _now_ms(),
                        "status": entry.get("status") if isinstance(entry.get("status"), str) else "error",
                    }
                    if entry["role"] == "owner":
                        normalized["reply_id"] = entry.get("reply_id") if isinstance(entry.get("reply_id"), str) else None
                    else:
                        failovers = []
                        raw_failovers = entry.get("model_failovers")
                        if isinstance(raw_failovers, list):
                            for item in raw_failovers[:4]:
                                if isinstance(item, dict) and isinstance(item.get("model"), str):
                                    failovers.append(
                                        {
                                            "model": item["model"][:80],
                                            "error": item.get("error")[:240] if isinstance(item.get("error"), str) else "",
                                        }
                                    )
                        normalized.update(
                            {
                                "reply_to": entry.get("reply_to") if isinstance(entry.get("reply_to"), str) else None,
                                "partial": entry.get("partial") if isinstance(entry.get("partial"), str) else "",
                                "started_at": entry.get("started_at") if isinstance(entry.get("started_at"), str) else None,
                                "finished_at": entry.get("finished_at") if isinstance(entry.get("finished_at"), str) else None,
                                "error": entry.get("error") if isinstance(entry.get("error"), str) else None,
                                "stopped": bool(entry.get("stopped", False)),
                                "truncated": bool(entry.get("truncated", False)),
                                "model": entry.get("model") if isinstance(entry.get("model"), str) else None,
                                "model_failovers": failovers,
                            }
                        )
                    if normalized["status"] in {"queued", "running"}:
                        normalized["status"] = "error"
                        normalized["finished_at"] = _now_ms()
                        if entry["role"] == "master":
                            normalized["error"] = normalized.get("error") or "Interrupted by dashboard restart"
                            if normalized.get("partial"):
                                normalized["text"] = normalized["partial"]
                            normalized["partial"] = ""
                            normalized["stopped"] = False
                        changed = True
                    messages.append(normalized)
        self.messages = messages
        if changed:
            self._persist_locked()

    def _thread_payload(self) -> dict[str, Any]:
        return {
            "version": 1,
            "session_id": ASK_SESSION_ID,
            "updated_at": self.updated_at or utc_now(),
            "messages": self.messages,
        }

    def _persist_locked(self) -> None:
        self.updated_at = utc_now()
        try:
            write_json_atomic(self.settings.chat_path, self._thread_payload())
        except OSError:
            pass

    def _trim_locked(self) -> None:
        while len(self.messages) > MAX_THREAD_MESSAGES:
            removable = None
            for i, entry in enumerate(self.messages):
                if entry.get("status") not in {"queued", "running"}:
                    removable = i
                    break
            if removable is None:
                break
            removed = self.messages.pop(removable)
            pair_id = removed.get("reply_id") if removed.get("role") == "owner" else removed.get("reply_to")
            if pair_id:
                self.messages = [m for m in self.messages if m.get("id") != pair_id]

    # --- lookups -----------------------------------------------------------

    def _master_for(self, owner_id: str) -> dict[str, Any] | None:
        return next((m for m in self.messages if m.get("role") == "master" and m.get("reply_to") == owner_id), None)

    def _owner_for(self, owner_id: str) -> dict[str, Any] | None:
        return next((m for m in self.messages if m.get("role") == "owner" and m.get("id") == owner_id), None)

    def _pair_by_reply(self, reply_id: str) -> tuple[dict[str, Any], dict[str, Any]] | None:
        master = next((m for m in self.messages if m.get("role") == "master" and m.get("id") == reply_id), None)
        if master is None:
            return None
        owner = self._owner_for(master.get("reply_to") or "")
        if owner is None:
            return None
        return owner, master

    def _pending_locked(self) -> list[dict[str, Any]]:
        return [m for m in self.messages if m.get("role") == "master" and m.get("status") in {"queued", "running"}]

    def _activity_locked(self) -> dict[str, Any]:
        running = next((m for m in self.messages if m.get("role") == "master" and m.get("status") == "running"), None)
        queued = sum(1 for m in self.messages if m.get("role") == "master" and m.get("status") == "queued")
        current = None
        if running is not None:
            current = {
                "reply_id": running["id"],
                "owner_id": running.get("reply_to"),
                "started_at": running.get("started_at"),
                "partial_chars": len(running.get("partial") or ""),
                "stop_requested": running["id"] in self.stop_requests,
            }
        return {
            "running": running is not None,
            "current": current,
            "queued": queued,
            "pending": queued + (1 if running is not None else 0),
        }

    # --- worker ------------------------------------------------------------

    def _ensure_worker_locked(self) -> None:
        if self.worker is not None and self.worker.is_alive():
            return
        # Starting (or restarting) the worker: any entry still marked running is orphaned.
        orphaned = False
        for master in self.messages:
            if master.get("role") == "master" and master.get("status") == "running":
                owner = self._owner_for(master.get("reply_to") or "")
                self._finalize_locked(owner, master, "error", error="Interrupted when the chat worker restarted")
                orphaned = True
        if orphaned:
            self._persist_locked()
        self.worker = self.services.start_thread(self._worker_loop, name="ask-worker")

    def _worker_loop(self) -> None:
        while not self.services.stop_event.is_set():
            with self.cond:
                while not self.queue and not self.services.stop_event.is_set():
                    self.cond.wait(timeout=0.1)
                if self.services.stop_event.is_set():
                    break
                reply_id = self.queue.pop(0)
                pair = self._pair_by_reply(reply_id)
                if pair is None:
                    continue
                owner, master = pair
                if master.get("status") != "queued":
                    continue
                if reply_id in self.stop_requests:
                    self._finalize_locked(owner, master, "stopped", error="Stopped by owner", stopped=True)
                    self.stop_requests.discard(reply_id)
                    continue
                master["status"] = "running"
                master["started_at"] = utc_now()
                owner["status"] = "running"
                self._persist_locked()
            try:
                self._process(owner, master)
            except Exception as exc:  # noqa: BLE001 - a bug must never stall the queue forever
                detail = self.services.redact(str(exc))[:200]
                if not self.services.quiet:
                    traceback.print_exc()
                self._fail(owner, master, f"Internal error while handling the message: {detail}")
        self._finalize_on_shutdown()

    def _finalize_on_shutdown(self) -> None:
        with self.lock:
            changed = False
            for master in self.messages:
                if master.get("role") != "master" or master.get("status") not in {"queued", "running"}:
                    continue
                owner = self._owner_for(master.get("reply_to") or "")
                was = master["status"]
                if was == "running":
                    self._finalize_locked(owner, master, "error", error="Dashboard stopped while reply was running")
                else:
                    self._finalize_locked(owner, master, "error", error="Dashboard stopped before this message ran")
                changed = True
            if changed:
                self._persist_locked()

    def _finalize_locked(
        self,
        owner: dict[str, Any] | None,
        master: dict[str, Any],
        status: str,
        *,
        text: str | None = None,
        error: str | None = None,
        stopped: bool = False,
        truncated: bool = False,
    ) -> None:
        if master.get("status") not in {"queued", "running"}:
            return
        previous_partial = master.get("partial") or ""
        master["status"] = status
        master["finished_at"] = utc_now()
        master["error"] = error
        master["stopped"] = stopped
        master["truncated"] = truncated
        master["partial"] = ""
        if text is not None:
            master["text"] = text
        elif previous_partial and status in {"error", "stopped"} and not master.get("text"):
            master["text"] = previous_partial[:MAX_REPLY_CHARS]
        if owner is not None:
            owner["status"] = status
        self.stop_requests.discard(master["id"])

    def _fetch_turn_messages(self, owner_id: str) -> tuple[bool, list[dict[str, Any]], str | None]:
        """Read newest-first message pages until our user message is found (bounded)."""
        messages: list[dict[str, Any]] = []
        cursor: str | None = None
        for _page in range(MAX_MESSAGE_PAGES):
            ok, page_messages, next_cursor, err = self.services.bridge.list_messages(
                ASK_SESSION_ID, limit=MAX_SESSIONS_MESSAGES_PAGE, timeout=15, cursor=cursor
            )
            if not ok:
                return False, [], err
            messages.extend(page_messages or [])
            if any(m.get("id") == owner_id for m in messages):
                break
            if not next_cursor:
                break
            cursor = next_cursor
        return True, messages, None

    def _run_attempt(
        self,
        owner: dict[str, Any],
        master: dict[str, Any],
        *,
        model: str | None,
        agent: str,
        attempt_id: str,
        reply_id: str,
        timeout: float,
    ) -> dict[str, Any]:
        """Run one model attempt; returns status/error/text for _process failover."""
        bridge = self.services.bridge
        settings = self.settings

        def stop_wanted() -> bool:
            with self.lock:
                return reply_id in self.stop_requests

        if stop_wanted():
            return {"status": "stopped", "error": "Stopped by owner"}

        ok, _session, err = bridge.ensure_session(ASK_SESSION_ID, ASK_SESSION_TITLE, agent, model, timeout=timeout)
        if stop_wanted():
            return {"status": "stopped", "error": "Stopped by owner"}
        if not ok:
            return {"status": "error", "error": f"Studio session unavailable: {err}", "raw_error": str(err or "")}

        ok, _data, err, tag = bridge.send_prompt(ASK_SESSION_ID, attempt_id, owner["text"], timeout=timeout)
        if not ok and tag == "SessionNotFoundError":
            # The dedicated session was deleted server-side: recreate once and send again.
            ok2, _s, err2 = bridge.ensure_session(ASK_SESSION_ID, ASK_SESSION_TITLE, agent, model, timeout=timeout)
            if ok2:
                ok, _data, err, tag = bridge.send_prompt(ASK_SESSION_ID, attempt_id, owner["text"], timeout=timeout)
            else:
                err = err2
        if not ok:
            return {
                "status": "error",
                "error": f"OpenCode did not accept the message: {err}",
                "raw_error": str(err or ""),
                "error_tag": tag,
            }

        deadline = time.monotonic() + float(settings.ask_timeout)
        poll_errors = 0
        stop_sent = False
        while not self.services.stop_event.is_set():
            if time.monotonic() >= deadline:
                break
            stop_now = stop_wanted()
            if stop_now and not stop_sent:
                bridge.interrupt(ASK_SESSION_ID, timeout=10)
                stop_sent = True
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            time.sleep(min(float(settings.ask_poll_interval), remaining))
            if self.services.stop_event.is_set():
                break
            ok, messages, err = self._fetch_turn_messages(attempt_id)
            if not ok:
                poll_errors += 1
                if poll_errors >= 3:
                    return {"status": "error", "error": f"Could not read the reply from OpenCode: {err}", "raw_error": str(err or "")}
                continue
            poll_errors = 0
            turn = summarize_turn(messages, attempt_id)
            if not turn["found"]:
                continue
            partial = (turn["partial"] or "")[:PARTIAL_MAX]
            with self.lock:
                if partial != master.get("partial"):
                    master["partial"] = partial
                    self._persist_locked()
            stop_now = stop_wanted()
            if turn["idle"]:
                if stop_now or stop_sent or turn["outcome"] == "interrupted":
                    return {
                        "status": "stopped",
                        "error": "Stopped by owner" if (stop_now or stop_sent) else "Interrupted in OpenCode",
                    }
                if turn["outcome"] == "succeeded":
                    full = (turn["partial"] or "").strip()
                    text = full[:MAX_REPLY_CHARS]
                    return {"status": "done", "text": text, "truncated": len(full) > MAX_REPLY_CHARS}
                message = turn.get("error") or "OpenCode reported a failed reply"
                return {
                    "status": "error",
                    "error": redact_text(str(message), self.services.secret_values())[:500],
                    "raw_error": str(message),
                }

        if self.services.stop_event.is_set():
            return {"status": "error", "error": "Dashboard stopped while reply was running"}
        bridge.interrupt(ASK_SESSION_ID, timeout=5)
        return {
            "status": "timeout",
            "error": f"Timed out after {settings.ask_timeout}s — the Studio Master did not finish the reply.",
        }

    def _process(self, owner: dict[str, Any], master: dict[str, Any]) -> None:
        reply_id = master["id"]
        services = self.services
        model = services.effective_model()
        agent = services.effective_agent()
        timeout = float(self.settings.wake_timeout)
        with self.lock:
            if reply_id in self.stop_requests:
                self._finalize_locked(owner, master, "stopped", error="Stopped by owner", stopped=True)
                self._persist_locked()
                return
            master["model"] = model
            master["model_failovers"] = []
        result = self._run_attempt(
            owner,
            master,
            model=model,
            agent=agent,
            attempt_id=owner["id"],
            reply_id=reply_id,
            timeout=timeout,
        )
        status = result.get("status")
        if status == "stopped":
            with self.lock:
                self._finalize_locked(owner, master, "stopped", error=result.get("error"), stopped=True)
                self._persist_locked()
            return
        if status == "done":
            with self.lock:
                master["model"] = model
                master["model_failovers"] = []
                self._finalize_locked(owner, master, "done", text=result.get("text"), truncated=bool(result.get("truncated")))
                self._persist_locked()
            return
        error_message = result.get("error") or "OpenCode reported a failed reply"
        self._fail(owner, master, error_message)

    def _fail(self, owner: dict[str, Any], master: dict[str, Any], message: str) -> None:
        with self.lock:
            if self.services.stop_event.is_set():
                self._finalize_locked(owner, master, "error", error="Dashboard stopped while reply was running")
            elif master["id"] in self.stop_requests:
                self._finalize_locked(owner, master, "stopped", error="Stopped by owner", stopped=True)
            else:
                self._finalize_locked(owner, master, "error", error=message[:500])
            self._persist_locked()

    # --- API operations ----------------------------------------------------

    def submit(self, raw_message: Any) -> tuple[dict[str, Any], dict[str, Any], int, int]:
        if not isinstance(raw_message, str):
            raise PluginError(400, "message_required", message="message must be a string")
        text = raw_message.strip()
        if not text:
            raise PluginError(400, "message_required", message="message must not be empty")
        if len(text) > MAX_MESSAGE_CHARS:
            raise PluginError(400, "message_too_long", max=MAX_MESSAGE_CHARS, length=len(text))
        if any(ord(ch) < 0x20 and ch not in "\n\t" for ch in text) or "\x7f" in text:
            raise PluginError(400, "invalid_message", message="message contains unsupported control characters")
        with self.cond:
            pending = self._pending_locked()
            if len(pending) >= MAX_QUEUE:
                raise PluginError(
                    429,
                    "queue_full",
                    limit=MAX_QUEUE,
                    queued=len(pending),
                    message="Too many replies are still queued; wait for one to finish.",
                )
            now = utc_now()
            owner_id = "msg_" + secrets.token_hex(10)
            reply_id = "msg_" + secrets.token_hex(10)
            owner = {
                "id": owner_id,
                "role": "owner",
                "text": text,
                "at": now,
                "status": "queued",
                "reply_id": reply_id,
            }
            master = {
                "id": reply_id,
                "role": "master",
                "reply_to": owner_id,
                "text": "",
                "partial": "",
                "at": now,
                "started_at": None,
                "finished_at": None,
                "status": "queued",
                "error": None,
                "stopped": False,
                "truncated": False,
                "model": None,
                "model_failovers": [],
            }
            position = len(self.queue) + 1
            self.messages.extend([owner, master])
            self._trim_locked()
            self._persist_locked()
            self.queue.append(reply_id)
            self._ensure_worker_locked()
            self.cond.notify_all()
            activity = self._activity_locked()
            return decorate_message(owner), decorate_message(master), position, activity["pending"]

    def thread_snapshot(self, since: str | None = None) -> dict[str, Any]:
        with self.lock:
            messages = [dict(m) for m in self.messages]
            since_applied = False
            if since:
                idx = next((i for i, m in enumerate(messages) if m.get("id") == since), None)
                if idx is not None:
                    messages = messages[idx + 1 :]
                    since_applied = True
            latest_id = self.messages[-1]["id"] if self.messages else None
            return {
                "session_id": ASK_SESSION_ID,
                "updated_at": self.updated_at or utc_now(),
                "messages": [decorate_message(m) for m in messages],
                "latest_id": latest_id,
                "since_applied": since_applied,
                "speakers": speaker_identities(),
                "activity": self._activity_locked(),
                "quota_note": QUOTA_NOTE,
                "limits": {
                    "max_message_chars": MAX_MESSAGE_CHARS,
                    "max_queue": MAX_QUEUE,
                    "ask_timeout_seconds": self.settings.ask_timeout,
                },
            }

    def status_snapshot(self) -> dict[str, Any]:
        with self.lock:
            return {
                "session_id": ASK_SESSION_ID,
                "latest_id": self.messages[-1]["id"] if self.messages else None,
                "speakers": speaker_identities(),
                "activity": self._activity_locked(),
                "quota_note": QUOTA_NOTE,
                "limits": {
                    "max_message_chars": MAX_MESSAGE_CHARS,
                    "max_queue": MAX_QUEUE,
                    "ask_timeout_seconds": self.settings.ask_timeout,
                    "max_reply_chars": MAX_REPLY_CHARS,
                },
            }

    def stop(self, msg_id: str) -> dict[str, Any]:
        if not isinstance(msg_id, str) or not MESSAGE_ID_RE.match(msg_id):
            raise PluginError(400, "invalid_message_id")
        with self.lock:
            master = next((m for m in self.messages if m.get("role") == "master" and m.get("id") == msg_id), None)
            if master is None:
                owner = self._owner_for(msg_id)
                if owner is None:
                    raise PluginError(404, "message_not_found")
                master = self._master_for(owner["id"])
                if master is None:
                    raise PluginError(404, "message_not_found")
            owner = self._owner_for(master.get("reply_to") or "")
            status = master.get("status")
            if status == "queued":
                if master["id"] in self.queue:
                    self.queue.remove(master["id"])
                self.stop_requests.discard(master["id"])
                self._finalize_locked(owner, master, "stopped", error="Stopped by owner", stopped=True)
                self._persist_locked()
                return {
                    "ok": True,
                    "message_id": master["id"],
                    "stop_requested": False,
                    "already_finished": False,
                    "reply": dict(master),
                }
            if status == "running":
                self.stop_requests.add(master["id"])
                return {
                    "ok": True,
                    "message_id": master["id"],
                    "stop_requested": True,
                    "already_finished": False,
                    "reply": dict(master),
                }
            return {
                "ok": True,
                "message_id": master["id"],
                "stop_requested": False,
                "already_finished": True,
                "reply": dict(master),
            }


def register(ctx) -> None:
    services: CoreServices = ctx.services
    service = AskService(services)
    ctx.ask_service = service  # type: ignore[attr-defined]

    def send(ctx_, req):
        started = time.monotonic()
        message = req.body.get("message")
        try:
            owner, master, position, pending = service.submit(message)
        except PluginError:
            raise
        except Exception as exc:  # noqa: BLE001
            services.audit_write(
                "ask.message",
                {"chars": len(message) if isinstance(message, str) else 0},
                ok=False,
                result=f"error: {exc}",
                duration_ms=int((time.monotonic() - started) * 1000),
            )
            raise
        services.audit_write(
            "ask.message",
            {"message_id": owner["id"], "chars": len(owner["text"])},
            ok=True,
            result=f"queued position {position}",
            duration_ms=int((time.monotonic() - started) * 1000),
        )
        return 200, {
            "ok": True,
            "message": owner,
            "reply": master,
            "position": position,
            "queued": pending,
            "speakers": speaker_identities(),
            "activity": service.status_snapshot()["activity"],
            "quota_note": QUOTA_NOTE,
        }

    def thread(ctx_, req):
        since = req.query_one("since")
        payload = service.thread_snapshot(since=since if since else None)
        payload["ok"] = True
        return 200, payload

    def status(ctx_, req):
        payload = service.status_snapshot()
        payload["ok"] = True
        return 200, payload

    def stop(ctx_, req):
        started = time.monotonic()
        result = service.stop(req.params.get("msg_id", ""))
        services.audit_write(
            "ask.stop",
            {"message_id": result.get("message_id"), "already_finished": result.get("already_finished")},
            ok=True,
            result="stop_requested" if result.get("stop_requested") else ("already_finished" if result.get("already_finished") else "stopped queued message"),
            duration_ms=int((time.monotonic() - started) * 1000),
        )
        return 200, result

    ctx.add_route("POST", "messages", send, capability="wake-session")
    ctx.add_route("GET", "thread", thread, capability="read")
    ctx.add_route("GET", "history", thread, capability="read")
    ctx.add_route("GET", "status", status, capability="read")
    ctx.add_route("POST", "messages/<msg_id>/stop", stop, capability="wake-session")
