"""Pure release-cadence and release-window math (stdlib only)."""

from __future__ import annotations

import statistics
from datetime import datetime, timezone
from typing import Any


def parse_time(value: str | None) -> datetime | None:
    """Parse ISO-8601 timestamps (with Z or offset) into aware UTC datetimes."""
    if not value:
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def iso_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def compute_cadence(releases: list[dict[str, Any]], merged_prs: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute gaps, releases per week, median gap and PRs per release window.

    *releases* must be sorted oldest → newest; each item needs ``tag`` and
    ``time`` (ISO timestamp). *merged_prs* items need ``merged_at`` (ISO) and
    optional ``number``/``title``/``category``.
    """
    timed: list[tuple[dict[str, Any], datetime]] = []
    for rel in releases:
        moment = parse_time(rel.get("time") or rel.get("published_at"))
        if moment is not None:
            timed.append((rel, moment))
    if not timed:
        return {
            "count": 0,
            "first_tag": None,
            "latest_tag": None,
            "span_days": None,
            "gaps": [],
            "median_gap_hours": None,
            "mean_gap_hours": None,
            "releases_per_week": None,
            "pr_windows": [],
            "since_latest": {"prs_merged": 0, "prs": []},
        }

    gaps: list[dict[str, Any]] = []
    gaps_hours: list[float] = []
    for (prev, prev_dt), (curr, curr_dt) in zip(timed, timed[1:]):
        hours = (curr_dt - prev_dt).total_seconds() / 3600.0
        gaps_hours.append(hours)
        gaps.append(
            {
                "from": prev.get("tag"),
                "to": curr.get("tag"),
                "hours": round(hours, 2),
                "days": round(hours / 24.0, 2),
            }
        )

    first_dt = timed[0][1]
    latest_dt = timed[-1][1]
    span_days = (latest_dt - first_dt).total_seconds() / 86400.0
    count = len(timed)
    releases_per_week = round(count / (span_days / 7.0), 2) if span_days > 0 else None

    # Bucket merged PRs into release windows: window i covers (release[i-1], release[i]].
    windows: list[dict[str, Any]] = []
    for index, (rel, rel_dt) in enumerate(timed):
        prev_tag = timed[index - 1][0].get("tag") if index > 0 else None
        prev_dt = timed[index - 1][1] if index > 0 else None
        bucket = []
        for pr in merged_prs:
            merged_dt = parse_time(pr.get("merged_at"))
            if merged_dt is None:
                continue
            if merged_dt <= rel_dt and (prev_dt is None or merged_dt > prev_dt):
                bucket.append(pr)
        windows.append(
            {
                "tag": rel.get("tag"),
                "previous_tag": prev_tag,
                "window": f"{prev_tag} → {rel.get('tag')}" if prev_tag else f"start → {rel.get('tag')}",
                "prs_merged": len(bucket),
                "pr_numbers": sorted(pr.get("number") for pr in bucket if pr.get("number") is not None),
            }
        )

    since_latest_prs = []
    for pr in merged_prs:
        merged_dt = parse_time(pr.get("merged_at"))
        if merged_dt is not None and merged_dt > latest_dt:
            since_latest_prs.append(pr)
    since_latest_prs.sort(key=lambda p: parse_time(p.get("merged_at")) or latest_dt)

    return {
        "count": count,
        "first_tag": timed[0][0].get("tag"),
        "latest_tag": timed[-1][0].get("tag"),
        "first_at": iso_utc(first_dt),
        "latest_at": iso_utc(latest_dt),
        "span_days": round(span_days, 2),
        "gaps": gaps,
        "median_gap_hours": round(statistics.median(gaps_hours), 2) if gaps_hours else None,
        "mean_gap_hours": round(statistics.fmean(gaps_hours), 2) if gaps_hours else None,
        "min_gap_hours": round(min(gaps_hours), 2) if gaps_hours else None,
        "max_gap_hours": round(max(gaps_hours), 2) if gaps_hours else None,
        "releases_per_week": releases_per_week,
        "pr_windows": windows,
        "since_latest": {
            "prs_merged": len(since_latest_prs),
            "prs": since_latest_prs,
        },
    }


def merged_between(
    merged_prs: list[dict[str, Any]], start: datetime | None, end: datetime | None = None
) -> list[dict[str, Any]]:
    """Merged PRs with start < merged_at <= end (None bounds are open)."""
    result = []
    for pr in merged_prs:
        merged_dt = parse_time(pr.get("merged_at"))
        if merged_dt is None:
            continue
        if start is not None and merged_dt <= start:
            continue
        if end is not None and merged_dt > end:
            continue
        result.append(pr)
    result.sort(key=lambda p: parse_time(p.get("merged_at")))
    return result
