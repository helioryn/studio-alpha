"""The Floor — live agent/session snapshot + incremental activity feed (read-only)."""

from __future__ import annotations

from studiodashboard.core import CoreServices
from studiodashboard.floor import (
    DEFAULT_LIMIT,
    DEFAULT_WINDOW_HOURS,
    MAX_LIMIT,
    MAX_WINDOW_HOURS,
    FloorService,
    parse_int_param,
    parse_since,
)


def _filters(req) -> dict[str, int]:
    window_hours = parse_int_param(
        req.query_one("window_hours"),
        name="window_hours",
        default=DEFAULT_WINDOW_HOURS,
        minimum=1,
        maximum=MAX_WINDOW_HOURS,
    )
    limit = parse_int_param(
        req.query_one("limit"),
        name="limit",
        default=DEFAULT_LIMIT,
        minimum=1,
        maximum=MAX_LIMIT,
    )
    return {"window_hours": window_hours, "limit": limit}


def _refresh(req) -> bool:
    raw = (req.query_one("refresh", "0") or "").strip().lower()
    return raw in {"1", "true", "yes"}


def register(ctx) -> None:
    services: CoreServices = ctx.services
    service = FloorService(services)
    ctx.floor_service = service  # type: ignore[attr-defined]

    def snapshot(ctx_, req):
        filters = _filters(req)
        payload = service.snapshot(refresh=_refresh(req), **filters)
        return 200, services.redact_obj(payload)

    def feed(ctx_, req):
        filters = _filters(req)
        since = parse_since(req.query_one("since"))
        payload = service.feed(since=since, refresh=_refresh(req), **filters)
        return 200, services.redact_obj(payload)

    ctx.add_route("GET", "", snapshot, capability="read")
    ctx.add_route("GET", "feed", feed, capability="read")
