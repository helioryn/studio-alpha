"""Render the release-stats snapshot as Markdown + CLI refresh.

Usage:
    python3 -m studiodashboard.report [--json-out PATH] [--md-out PATH]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from .config import Settings
from .release_stats import build_snapshot


def _fmt(value: Any, fallback: str = "unavailable") -> str:
    if value is None:
        return fallback
    return str(value)


def _fmt_int(value: Any) -> str:
    if value is None:
        return "unavailable"
    return f"{int(value):,}"


def render_markdown(snapshot: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append("# Release stats — first release to next release")
    lines.append("")
    lines.append(
        f"_Generated {snapshot.get('generated_at', '?')} from read-only "
        f"`git` + `gh` data for `{snapshot.get('repo') or 'not configured'}`._"
    )
    lines.append("")
    sources = snapshot.get("sources", {})
    bad_sources = [name for name, info in sources.items() if info.get("status") != "ok"]
    lines.append(f"Snapshot status: **{snapshot.get('status', '?')}**")
    if snapshot.get("status") == "not_configured":
        lines.append("")
        lines.append(f"_{snapshot.get('error') or 'Release source is not configured.'}_")
        return "\n".join(lines) + "\n"
    if bad_sources:
        lines.append("")
        lines.append("Unavailable sources: " + ", ".join(f"`{name}`" for name in bad_sources))
    lines.append("")

    cadence = (snapshot.get("releases") or {}).get("cadence") or {}
    releases = (snapshot.get("releases") or {}).get("app") or []
    lines.append("## Releases and cadence")
    lines.append("")
    if cadence.get("count"):
        lines.append(
            f"- {cadence['count']} app releases from `{cadence.get('first_tag')}` "
            f"({cadence.get('first_at')}) to `{cadence.get('latest_tag')}` "
            f"({cadence.get('latest_at')}): **{cadence.get('span_days')} days**"
        )
        lines.append(
            f"- Releases per week: **{cadence.get('releases_per_week')}** · "
            f"median gap **{cadence.get('median_gap_hours')} h** · "
            f"mean gap {cadence.get('mean_gap_hours')} h "
            f"(min {cadence.get('min_gap_hours')} h, max {cadence.get('max_gap_hours')} h)"
        )
    else:
        lines.append("Release cadence unavailable.")
    other_tags = (snapshot.get("releases") or {}).get("other_tags") or []
    if other_tags:
        lines.append(
            "- Other tags (excluded from release cadence): "
            + ", ".join(f"`{p['tag']}` ({p['time']})" for p in other_tags)
        )
    lines.append("")
    if releases:
        lines.append("| Release | Tag time | Gap from previous | PRs merged | Headline |")
        lines.append("| --- | --- | --- | --- | --- |")
        gaps = {gap["to"]: gap for gap in cadence.get("gaps", [])}
        for rel in releases:
            gap = gaps.get(rel["tag"])
            gap_text = f"{gap['hours']} h ({gap['days']} d)" if gap else "—"
            prs = rel.get("prs_merged")
            lines.append(
                f"| `{rel['tag']}` | {rel.get('time')} | {gap_text} | "
                f"{prs if prs is not None else '—'} | {rel.get('headline') or '—'} |"
            )
        lines.append("")

    initial = snapshot.get("initial_release") or {}
    initial_readme = initial.get("readme") or {}
    initial_code = initial.get("code") or {}
    initial_tag = initial.get("tag") or "first release"
    lines.append(f"## Initial release ({initial_tag})")
    lines.append("")
    lines.append(f"- Released: {initial.get('time', 'unavailable')}")
    if initial_readme:
        lines.append(
            f"- Platforms: {', '.join(initial_readme.get('platforms') or []) or 'unavailable'}"
        )
        if initial_readme.get("word_count") is not None:
            lines.append(f"- README: {_fmt_int(initial_readme.get('word_count'))} words · {len(initial_readme.get('sections') or [])} sections")
    if initial_code:
        extensions = initial_code.get("by_extension") or {}
        ext_text = ", ".join(f"{ext} {count}" for ext, count in extensions.items()) if extensions else "no code files"
        lines.append(
            f"- Code at tag: {_fmt_int(initial_code.get('lines'))} lines across "
            f"{_fmt_int(initial_code.get('files'))} files ({ext_text})"
        )
    features = initial_readme.get("features") or []
    if features:
        lines.append("")
        lines.append(f"What shipped (from the {initial_tag} README):")
        lines.append("")
        for feat in features:
            detail = f" — {feat['detail']}" if feat.get("detail") else ""
            lines.append(f"- **{feat['name']}**{detail}")
    lines.append("")

    since_first = snapshot.get("since_first_release") or {}
    lines.append("## What changed since the first release")
    lines.append("")
    lines.append(f"- Merged PRs since `{initial_tag}`: **{since_first.get('merged_pr_count', 'unavailable')}**")
    by_category = since_first.get("by_category") or {}
    if by_category:
        lines.append("")
        lines.append("| Category | PRs |")
        lines.append("| --- | ---: |")
        for cat, count in by_category.items():
            lines.append(f"| {cat} | {count} |")
    by_author = since_first.get("by_author") or {}
    if by_author:
        lines.append("")
        lines.append(
            "By author: " + ", ".join(f"`{author}` ({count})" for author, count in by_author.items())
        )
    external = since_first.get("external_contributors") or []
    if external:
        lines.append("")
        lines.append("External contributors:")
        lines.append("")
        for ext in external:
            lines.append(
                f"- PR #{ext.get('number')} by `{ext.get('author')}`: {ext.get('title')} ({ext.get('merged_at')})"
            )
    lines.append("")

    bugs = snapshot.get("bugs") or {}
    lines.append("## Bugs")
    lines.append("")
    fixes = bugs.get("fixes_by_platform") or {}
    if fixes:
        lines.append(
            f"- Bug-fix PRs: {bugs.get('fix_prs_total')} — by platform: "
            + ", ".join(f"{name} {count}" for name, count in fixes.items())
        )
    issues = bugs.get("issues")
    if issues:
        lines.append(
            f"- GitHub issues: {issues['total']} opened ({issues['by_label']['bug']} bug, "
            f"{issues['by_label']['enhancement']} enhancement) · {issues['closed']} closed, {issues['open']} open"
        )
        lines.append("")
        lines.append("| Issue | State | Labels | Title |")
        lines.append("| --- | --- | --- | --- |")
        for issue in issues.get("items", []):
            labels = ", ".join(issue.get("labels") or []) or "—"
            lines.append(
                f"| #{issue.get('number')} | {issue.get('state')} | {labels} | {issue.get('title')} |"
            )
    else:
        lines.append("- GitHub issues: unavailable")
    lines.append("")

    growth = snapshot.get("growth") or {}
    lines.append("## Growth")
    lines.append("")
    cur = growth.get("current_code") or {}
    init_code = growth.get("initial_code") or {}
    if init_code and cur:
        lines.append(
            f"- Code lines: {init_code.get('lines')} → {cur.get('lines')} "
            f"({growth.get('lines_multiple')}×) · files: {init_code.get('files')} → {cur.get('files')}"
        )
    diff = growth.get("diff_since_initial")
    if diff:
        lines.append(
            f"- Files changed since `{initial_tag}`: {diff['files_changed']} "
            f"(+{diff['insertions']}/−{diff['deletions']})"
        )
    words = growth.get("readme_words")
    if words and words.get("initial") is not None and words.get("current") is not None:
        delta = words.get("delta")
        delta_text = f" ({'+' if (delta or 0) >= 0 else ''}{delta})" if delta is not None else ""
        lines.append(f"- README words: {words.get('initial')} → {words.get('current')}{delta_text}")
    platforms = growth.get("platforms")
    if platforms:
        lines.append(
            f"- Platforms: {', '.join(platforms.get('initial') or [])} → "
            f"{', '.join(platforms.get('current') or [])}"
        )
    lines.append("")

    since_latest = snapshot.get("since_latest") or {}
    lines.append(f"## Since latest release (`{since_latest.get('latest_tag', '?')}`) → next release")
    lines.append("")
    lines.append(
        f"Running bucket as of {since_latest.get('as_of', '?')}: "
        f"**{since_latest.get('count', 0)}** merged PRs."
    )
    by_cat = since_latest.get("by_category") or {}
    if by_cat:
        lines.append("")
        lines.append("By category: " + ", ".join(f"{k} {v}" for k, v in by_cat.items()))
    lines.append("")
    if since_latest.get("prs"):
        lines.append("| PR | Author | Merged | Category | Title |")
        lines.append("| --- | --- | --- | --- | --- |")
        for pr in since_latest["prs"]:
            lines.append(
                f"| #{pr.get('number')} | `{pr.get('author')}` | {pr.get('merged_at')} | "
                f"{pr.get('category')} | {pr.get('title')} |"
            )
    lines.append("")
    return "\n".join(lines) + "\n"


def write_outputs(snapshot: dict[str, Any], json_out: Path | None, md_out: Path | None) -> None:
    if json_out is not None:
        json_out.parent.mkdir(parents=True, exist_ok=True)
        json_out.write_text(json.dumps(snapshot, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    if md_out is not None:
        md_out.parent.mkdir(parents=True, exist_ok=True)
        md_out.write_text(render_markdown(snapshot), encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build the release-stats snapshot")
    parser.add_argument("--json-out", type=Path, default=None, help="write snapshot JSON here")
    parser.add_argument("--md-out", type=Path, default=None, help="write Markdown report here")
    parser.add_argument("--print", action="store_true", help="print the Markdown report to stdout")
    args = parser.parse_args(argv)

    try:
        settings = Settings.from_env()
    except ValueError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        return 2
    snapshot = build_snapshot(settings)
    json_out = args.json_out if args.json_out is not None else settings.snapshot_path
    write_outputs(snapshot, json_out, args.md_out)
    print(
        f"Release stats: status={snapshot.get('status')} "
        f"releases={snapshot.get('releases', {}).get('cadence', {}).get('count')} "
        f"merged_prs={snapshot.get('since_first_release', {}).get('merged_pr_count')} "
        f"json={json_out}"
        + (f" md={args.md_out}" if args.md_out else "")
    )
    if args.print:
        print(render_markdown(snapshot))
    return 0


if __name__ == "__main__":
    sys.exit(main())
