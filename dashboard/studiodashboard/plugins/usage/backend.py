"""Usage — token usage, cost and cache efficiency (read-only) + optimizations ledger."""

from __future__ import annotations

from studiodashboard.core import CoreServices
from studiodashboard.usage import UsageService, parse_window


def _refresh(req) -> bool:
    raw = (req.query_one("refresh", "0") or "").strip().lower()
    return raw in {"1", "true", "yes"}


def register(ctx) -> None:
    services: CoreServices = ctx.services
    service = UsageService(services)
    ctx.usage_service = service  # type: ignore[attr-defined]

    def get_usage(ctx_, req):
        window = parse_window(req.query_one("window", "all"))
        payload = service.snapshot(window=window, refresh=_refresh(req))
        return 200, services.redact_obj(payload)

    ctx.add_route("GET", "", get_usage, capability="read")
