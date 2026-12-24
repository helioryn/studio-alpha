"""Studio status — read-only wrapper around the status cache (core compatibility route stays at /api/status)."""

from __future__ import annotations


def _refresh(req) -> bool:
    raw = req.query_one("refresh", "0") or "0"
    return raw.lower() in {"1", "true", "yes"}


def register(ctx) -> None:
    services = ctx.services

    def get_status(ctx_, req):
        cache = services.status_cache
        if cache is None:
            return 503, {"ok": False, "status": "unavailable", "error": "status cache unavailable"}
        return 200, cache.get(refresh=_refresh(req))

    ctx.add_route("GET", "status", get_status, capability="read")
