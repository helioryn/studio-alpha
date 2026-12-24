"""Releases — release stats snapshot and Markdown report (core compatibility routes: /api/releases)."""

from __future__ import annotations

from studiodashboard import report


def _refresh(req) -> bool:
    raw = req.query_one("refresh", "0") or "0"
    return raw.lower() in {"1", "true", "yes"}


def register(ctx) -> None:
    services = ctx.services

    def get_stats(ctx_, req):
        cache = services.stats_cache
        if cache is None:
            return 503, {"ok": False, "status": "unavailable", "error": "stats cache unavailable"}
        return 200, cache.get(refresh=_refresh(req))

    def get_markdown(ctx_, req):
        cache = services.stats_cache
        if cache is None:
            return 503, {"ok": False, "error": "stats cache unavailable"}
        snapshot = cache.get(refresh=_refresh(req))
        return 200, {
            "ok": True,
            "generated_at": snapshot.get("generated_at"),
            "status": snapshot.get("status"),
            "markdown": report.render_markdown(snapshot),
        }

    ctx.add_route("GET", "stats", get_stats, capability="read")
    ctx.add_route("GET", "markdown", get_markdown, capability="read")
