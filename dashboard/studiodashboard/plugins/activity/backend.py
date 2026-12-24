"""Activity — recent Studio activity river: radar sweeps, active tasks, decisions and audit entries."""

from __future__ import annotations

from typing import Any

from studiodashboard import ledger
from studiodashboard.core import PluginError, read_json, utc_now


def _recent_decisions(directory, limit: int) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    try:
        paths = sorted(directory.glob("*.json"), reverse=True) if directory.is_dir() else []
    except OSError:
        paths = []
    for path in paths[: limit * 2]:
        data = read_json(path, None)
        if not isinstance(data, dict):
            continue
        records.append(
            {
                "record_id": data.get("record_id") or path.stem,
                "item_id": data.get("item_id"),
                "question": data.get("question"),
                "action": data.get("action"),
                "note_chars": len(data.get("note") or ""),
                "created_at": data.get("created_at"),
                "wake_state": (data.get("wake") or {}).get("state"),
                "snoozed_until": data.get("snoozed_until"),
            }
        )
        if len(records) >= limit:
            break
    return records


def register(ctx) -> None:
    services = ctx.services
    settings = services.settings

    def get_activity(ctx_, req):
        raw_limit = req.query_one("limit", "20") or "20"
        try:
            limit = int(raw_limit)
        except ValueError:
            raise PluginError(400, "invalid_limit", message="limit must be an integer") from None
        if not 1 <= limit <= 100:
            raise PluginError(400, "invalid_limit", message="limit must be between 1 and 100")
        studio_dir = settings.studio_dir
        sources: dict[str, Any] = {}
        active_tasks: list[dict[str, Any]] = []
        sweeps: list[dict[str, Any]] = []
        ledger_data: dict[str, Any] = {"ok": False}
        try:
            ledger_data = ledger.read_ledger(studio_dir)
        except Exception as exc:  # noqa: BLE001
            ledger_data = {"ok": False, "error": f"ledger parse failed: {exc}"}
        if ledger_data.get("ok"):
            sources["ledger"] = {"status": "ok", "error": None}
            active_tasks = ledger_data.get("active_tasks") or []
            try:
                markdown = (studio_dir / "work" / "ledger.md").read_text(encoding="utf-8")
                sweeps = ledger.parse_radar_sweeps(markdown)
            except OSError:
                sweeps = []
        else:
            sources["ledger"] = {"status": "unavailable", "error": ledger_data.get("error")}
        radar_state = read_json(studio_dir / "work" / "radar-state.json", None)
        state_last_run = radar_state.get("last_run") if isinstance(radar_state, dict) else None
        recent_sweeps = list(reversed(sweeps[-limit:]))
        decisions_recent = _recent_decisions(settings.owner_decisions_dir, limit)
        audit_recent = services.audit_recent(limit)
        return 200, {
            "ok": True,
            "generated_at": utc_now(),
            "radar": {
                "state_last_run": state_last_run,
                "last_sweep": recent_sweeps[0] if recent_sweeps else None,
                "sweeps_recent": recent_sweeps,
            },
            "active_tasks": active_tasks,
            "decisions_recent": decisions_recent,
            "audit_recent": audit_recent,
            "sources": sources,
        }

    ctx.add_route("GET", "activity", get_activity, capability="read")
