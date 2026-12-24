"""Monitor — read-only local health snapshot (services, server, agents, records, surfaces)."""

from __future__ import annotations

from studiodashboard.monitor import MonitorService


def _refresh(req) -> bool:
    raw = (req.query_one("refresh", "0") or "").strip().lower()
    return raw in {"1", "true", "yes"}


def register(ctx) -> None:
    services = ctx.services
    service = MonitorService(services)
    ctx.monitor_service = service  # type: ignore[attr-defined]

    def get_monitor(ctx_, req):
        payload = service.snapshot(refresh=_refresh(req))
        return 200, services.redact_obj(payload)

    ctx.add_route("GET", "", get_monitor, capability="read")
