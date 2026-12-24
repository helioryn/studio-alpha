"""Your move — owner decisions: record to Studio work files and wake a Studio Master session."""

from __future__ import annotations

import hashlib
import re
import secrets
import threading
import time
from pathlib import Path
from typing import Any

from studiodashboard import ledger
from studiodashboard.core import (
    DECISIONS_SESSION_ID,
    DECISIONS_SESSION_TITLE,
    CapabilityDenied,
    CoreServices,
    PluginError,
    compact_ts,
    read_json,
    redact_text,
    utc_now,
    utc_plus,
    write_json_atomic,
)

ACTIONS = ("approve", "deny", "later", "reply")
ITEM_ID_RE = re.compile(r"^[A-Za-z0-9._-]{4,64}$")
MAX_NOTE_CHARS = 2000
QUOTA_NOTE = (
    "Waking the Studio Master spends OpenCode quota. Wakes use OpenCode's configured default "
    "model unless you choose a specific model in Settings."
)


def item_id_for(question: str, asked: str) -> str:
    """Stable waiting-on-owner item id (hash of question + asked date)."""
    digest = hashlib.sha256(f"{question.strip()}|{asked.strip()}".encode("utf-8")).hexdigest()
    return "dec-" + digest[:12]


def _ledger_items(services: CoreServices) -> tuple[list[dict[str, Any]], str | None]:
    try:
        data = ledger.read_ledger(services.settings.studio_dir)
    except Exception as exc:  # noqa: BLE001 - degrade gracefully
        return [], f"ledger parse failed: {exc}"
    if not data.get("ok"):
        return [], str(data.get("error") or "ledger unavailable")
    items = []
    for row in data.get("waiting_on_owner") or []:
        question = str(row.get("question") or "").strip()
        asked = str(row.get("asked") or "").strip()
        if not question:
            continue
        items.append(
            {
                "item_id": item_id_for(question, asked),
                "question": question,
                "projects": str(row.get("projects") or ""),
                "risk": str(row.get("risk") or ""),
                "asked": asked,
                "next_step": str(row.get("next_step") or ""),
            }
        )
    return items, None


class DecisionsService:
    def __init__(self, services: CoreServices, ctx: Any = None) -> None:
        self.services = services
        self.settings = services.settings
        self.ctx = ctx
        self.lock = threading.Lock()
        self.wake_lock = threading.Lock()
        self._reconcile_pending_wakes()

    def _reconcile_pending_wakes(self) -> None:
        """Mark wakes left ``pending`` by a previous process as failed on startup.

        Same recovery pattern as stale jobs: a hard exit mid-wake must never leave a
        decision record stuck at ``pending`` with no worker.
        """
        directory = self.settings.owner_decisions_dir
        if not directory.is_dir():
            return
        try:
            paths = sorted(directory.glob("*.json"))
        except OSError:
            return
        for path in paths:
            data = read_json(path, None)
            if not isinstance(data, dict):
                continue
            wake = data.get("wake")
            if not isinstance(wake, dict) or wake.get("state") != "pending":
                continue
            wake = dict(wake)
            wake["state"] = "failed"
            wake["at"] = utc_now()
            wake["error"] = "Interrupted by dashboard restart"
            data["wake"] = wake
            try:
                write_json_atomic(path, data)
            except OSError:
                continue
            self.services.audit_write(
                "decisions.wake",
                {"item_id": data.get("item_id"), "record_id": data.get("record_id")},
                ok=False,
                result="failed: Interrupted by dashboard restart",
            )

    # --- record store ------------------------------------------------------

    def records(self) -> list[dict[str, Any]]:
        directory = self.settings.owner_decisions_dir
        records: list[dict[str, Any]] = []
        try:
            paths = sorted(directory.glob("*.json")) if directory.is_dir() else []
        except OSError:
            paths = []
        for path in paths:
            data = read_json(path, None)
            if not isinstance(data, dict):
                continue
            if not isinstance(data.get("item_id"), str) or not isinstance(data.get("action"), str):
                continue
            data.setdefault("record_id", path.stem)
            data.setdefault("record_path", f"work/inbox/owner-decisions/{path.name}")
            records.append(data)
        records.sort(key=lambda r: (str(r.get("created_at") or ""), str(r.get("record_id") or "")), reverse=True)
        return records

    def latest_by_item(self) -> dict[str, dict[str, Any]]:
        latest: dict[str, dict[str, Any]] = {}
        for record in sorted(self.records(), key=lambda r: (str(r.get("created_at") or ""), str(r.get("record_id") or ""))):
            latest[record["item_id"]] = record
        return latest

    # --- API operations ----------------------------------------------------

    def snapshot(self) -> dict[str, Any]:
        items, error = _ledger_items(self.services)
        records = self.records()
        latest = self.latest_by_item()
        now = utc_now()
        enriched: list[dict[str, Any]] = []
        for item in items:
            record = latest.get(item["item_id"])
            snoozed_until = None
            snooze_active = False
            if record is not None:
                snoozed_until = record.get("snoozed_until")
                if record.get("action") == "later" and isinstance(snoozed_until, str) and snoozed_until > now:
                    snooze_active = True
            enriched.append(
                {
                    **item,
                    "decision": record,
                    "answered": record is not None,
                    "snoozed_until": snoozed_until,
                    "snooze_active": snooze_active,
                }
            )
        return {
            "ok": True,
            "generated_at": utc_now(),
            "ledger_status": "ok" if error is None else "unavailable",
            "ledger_error": error,
            "items": enriched,
            "decisions": records[:100],
            "quota_note": QUOTA_NOTE,
        }

    def submit(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        started = time.monotonic()
        item_id = body.get("item_id")
        if not isinstance(item_id, str) or not ITEM_ID_RE.match(item_id):
            raise PluginError(400, "invalid_item_id", message="item_id must be 4-64 chars of [A-Za-z0-9._-]")
        action = body.get("action")
        if not isinstance(action, str) or action not in ACTIONS:
            raise PluginError(400, "invalid_action", allowed=list(ACTIONS))
        revise = body.get("revise", False)
        if not isinstance(revise, bool):
            raise PluginError(400, "invalid_revise", message="revise must be a boolean")
        raw_note = body.get("note")
        if raw_note is None:
            note = ""
        elif isinstance(raw_note, str):
            note = raw_note.strip()
        else:
            raise PluginError(400, "invalid_note", message="note must be a string")
        if len(note) > MAX_NOTE_CHARS:
            raise PluginError(400, "note_too_long", max=MAX_NOTE_CHARS, length=len(note))
        if any(ord(ch) < 0x20 and ch not in "\n\t" for ch in note) or "\x7f" in note:
            raise PluginError(400, "invalid_note", message="note contains unsupported control characters")
        if action == "reply" and not note:
            raise PluginError(400, "note_required", message="a reply decision requires a note")

        with self.lock:
            existing = self.latest_by_item().get(item_id)
            if existing is not None and not revise:
                return 200, {
                    "ok": True,
                    "idempotent": True,
                    "record": existing,
                    "quota_note": QUOTA_NOTE,
                }
            if action != "later":
                self._require_capability("wake-session")
            items, error = _ledger_items(self.services)
            item = next((i for i in items if i["item_id"] == item_id), None)
            if item is None:
                raise PluginError(
                    404,
                    "unknown_item",
                    item_id=item_id,
                    ledger_status="ok" if error is None else "unavailable",
                    message="item_id was not found in the Studio ledger Waiting-on-owner table",
                )
            return self._record_decision(item, action, note, revise=revise, previous=existing, started=started)

    def _require_capability(self, capability: str) -> None:
        if self.ctx is not None:
            self.ctx.require(capability)
        elif capability not in ("read", "write-studio", "wake-session"):
            raise CapabilityDenied("decisions", capability)

    def _record_decision(
        self,
        item: dict[str, Any],
        action: str,
        note: str,
        *,
        revise: bool,
        previous: dict[str, Any] | None,
        started: float,
    ) -> tuple[int, dict[str, Any]]:
        services = self.services
        settings = self.settings
        now = utc_now()
        directory = settings.owner_decisions_dir
        directory.mkdir(parents=True, exist_ok=True)
        base_id = f"{compact_ts()}-{item['item_id']}"
        record_id = base_id
        suffix = 1
        while (directory / f"{record_id}.json").exists():
            suffix += 1
            record_id = f"{base_id}-r{suffix}"
        filename = f"{record_id}.json"
        record_path: Path = directory / filename
        relative_record = f"work/inbox/owner-decisions/{filename}"

        snoozed_until = utc_plus(settings.snooze_hours * 3600) if action == "later" else None
        wake_message_id = "msg_" + secrets.token_hex(10) if action != "later" else None
        wake: dict[str, Any] = {
            "state": "skipped" if action == "later" else "pending",
            "at": now,
            "error": None,
            "session_id": DECISIONS_SESSION_ID,
            "message_id": wake_message_id,
        }
        record: dict[str, Any] = {
            "schema": 1,
            "record_id": record_id,
            "item_id": item["item_id"],
            "question": item["question"],
            "projects": item["projects"],
            "risk": item["risk"],
            "asked": item["asked"],
            "action": action,
            "note": note,
            "source": "studio-dashboard",
            "created_at": now,
            "revised_from": previous.get("record_id") if (revise and previous) else None,
            "snoozed_until": snoozed_until,
            "wake": wake,
            "record_path": relative_record,
        }

        # 1) Append the dated owner-decision entry to work/decisions.md.
        try:
            self._append_decisions_md(item, action, note, record_id, relative_record, now)
        except OSError as exc:
            raise PluginError(500, "decisions_write_failed", message=f"could not append decisions.md: {exc}") from exc

        # 2) Write the structured record (wake pending / skipped).
        write_json_atomic(record_path, record)

        # 3) Wake the Studio Master session in the background unless this was "later".
        #    The POST returns immediately with wake.state "pending"; the worker updates the
        #    record file to "notified" / "failed" and audits decisions.wake when done.
        if action != "later":
            services.start_thread(
                self._wake_worker,
                name=f"decision-wake-{record_id[-12:]}",
                args=(item, action, note, record, record_path, relative_record),
            )

        duration_ms = int((time.monotonic() - started) * 1000)
        result_text = "recorded; wake pending" if action != "later" else "snoozed"
        if revise and previous:
            result_text += f" (revised from {previous.get('record_id')})"
        services.audit_write(
            "decisions.submit",
            {"item_id": item["item_id"], "action": action, "note_chars": len(note), "revise": revise},
            ok=True,
            result=result_text,
            duration_ms=duration_ms,
        )
        return 200, {
            "ok": True,
            "idempotent": False,
            "record": record,
            "quota_note": QUOTA_NOTE,
        }

    def _wake_worker(
        self,
        item: dict[str, Any],
        action: str,
        note: str,
        record: dict[str, Any],
        record_path: Path,
        relative_record: str,
    ) -> None:
        services = self.services
        started = time.monotonic()
        record_id = record.get("record_id")
        original_message_id = (record.get("wake") or {}).get("message_id")
        model = services.effective_model()
        agent = services.effective_agent()
        ok = False
        error: str | None = None
        model_used: str | None = model
        message_id = original_message_id
        failovers: list[dict[str, str]] = []
        try:
            prompt = _wake_prompt(item, action, note, relative_record)
            ok, _session, err = services.bridge.wake(
                session_id=DECISIONS_SESSION_ID,
                title=DECISIONS_SESSION_TITLE,
                agent=agent,
                model=model,
                message_id=original_message_id,
                prompt=prompt,
                timeout=float(self.settings.wake_timeout),
            )
            if not ok:
                error = redact_text(str(err or "wake failed"), services.secret_values())[:300]
        except Exception as exc:  # noqa: BLE001 - never leave the record silently pending
            ok = False
            error = redact_text(f"wake error: {exc}", services.secret_values())[:300]
        with self.wake_lock:
            latest = read_json(record_path, None)
            target = latest if isinstance(latest, dict) else dict(record)
            wake = dict(target.get("wake") or {})
            wake.update(
                {
                    "state": "notified" if ok else "failed",
                    "at": utc_now(),
                    "error": error,
                    "message_id": message_id,
                    "model": model_used,
                    "model_failovers": failovers,
                }
            )
            target["wake"] = wake
            try:
                write_json_atomic(record_path, target)
            except OSError:
                pass
        services.audit_write(
            "decisions.wake",
            {"item_id": item["item_id"], "record_id": record_id, "action": action},
            ok=ok,
            result="notified" if ok else f"failed: {error}",
            duration_ms=int((time.monotonic() - started) * 1000),
        )

    def _append_decisions_md(
        self,
        item: dict[str, Any],
        action: str,
        note: str,
        record_id: str,
        relative_record: str,
        now: str,
    ) -> None:
        path = self.settings.decisions_path
        path.parent.mkdir(parents=True, exist_ok=True)
        existing = path.read_text(encoding="utf-8") if path.is_file() else ""
        prefix = ""
        if existing and not existing.endswith("\n"):
            prefix = "\n"
        heading_time = now.replace("T", " ")
        question = item["question"][:400]
        note_text = note if note else "(none)"
        entry = (
            f"{prefix}\n## {heading_time} — Owner decision via Studio Dashboard: {action} ({item['item_id']})\n\n"
            f"- Item: {question}\n"
            f"- Action: {action}\n"
            f"- Note: {note_text}\n"
            f"- Asked: {item.get('asked') or 'unknown'}\n"
            f"- Source: Studio Dashboard (PIN-gated control plane)\n"
            f"- Record: `{relative_record}` (record_id `{record_id}`)\n"
        )
        with path.open("a", encoding="utf-8") as fh:
            fh.write(entry)


def _wake_prompt(item: dict[str, Any], action: str, note: str, relative_record: str) -> str:
    question = item["question"][:600]
    note_text = (note or "(none)")[:MAX_NOTE_CHARS]
    return (
        "Owner decision recorded via the Studio Dashboard (PIN-gated control plane).\n"
        f"Item: \"{question}\"\n"
        f"Item id: {item['item_id']} · Projects: {item.get('projects') or 'unknown'} · Risk: {item.get('risk') or 'unknown'}\n"
        f"Owner action: {action}\n"
        f"Owner note: {note_text}\n"
        f"Record: {relative_record}\n\n"
        "Act per policy/autonomy.md: update the ledger/task as needed and do the work if green; "
        "if amber/red, prepare what is safe and stop where owner approval is still required. "
        "Do not merge or take red actions without an in-policy owner decision. "
        "Do not re-ask the owner this same question unless the action requires it."
    )


def register(ctx) -> None:
    services: CoreServices = ctx.services
    service = DecisionsService(services, ctx)
    ctx.decisions_service = service  # type: ignore[attr-defined]

    def get_decisions(ctx_, req):
        return 200, service.snapshot()

    def post_decisions(ctx_, req):
        ctx.require("write-studio")
        allowed, retry_after = services.rate_limit(req.ip, "decisions")
        if not allowed:
            raise PluginError(
                429,
                "rate_limited",
                retry_after=retry_after,
                message="Decisions are rate limited to one write every few seconds.",
            )
        return service.submit(req.body)

    ctx.add_route("GET", "", get_decisions, capability="read")
    ctx.add_route("POST", "", post_decisions, capability="write-studio")
