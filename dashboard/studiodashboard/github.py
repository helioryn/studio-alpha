"""Read-only GitHub CLI and appcast helpers (stdlib only).

Every helper raises ``SourceError`` on failure so callers can mark a panel
section unavailable instead of inventing numbers.
"""

from __future__ import annotations

import json
import subprocess
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from typing import Any


FAIL_CONCLUSIONS = {
    "FAILURE",
    "CANCELLED",
    "TIMED_OUT",
    "ACTION_REQUIRED",
    "STARTUP_FAILURE",
    "ERROR",
}
OK_CONCLUSIONS = {"SUCCESS", "NEUTRAL", "SKIPPED"}


class SourceError(RuntimeError):
    """A read-only data source could not be read."""


def run_gh_json(args: list[str], timeout: int = 45) -> Any:
    """Run ``gh <args>`` and parse its JSON stdout."""
    try:
        proc = subprocess.run(
            ["gh", *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError as exc:
        raise SourceError("gh CLI not found on PATH") from exc
    except subprocess.TimeoutExpired as exc:
        raise SourceError(f"gh {' '.join(args[:3])} timed out after {timeout}s") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip().splitlines()
        message = detail[0] if detail else f"exit code {proc.returncode}"
        raise SourceError(f"gh {' '.join(args[:3])} failed: {message}")
    try:
        return json.loads(proc.stdout or "null")
    except json.JSONDecodeError as exc:
        raise SourceError(f"gh returned invalid JSON: {exc}") from exc


def _check_entry_state(entry: dict[str, Any]) -> str:
    if entry.get("__typename") == "StatusContext" or "state" in entry:
        state = str(entry.get("state") or "").upper()
        if state in {"SUCCESS"}:
            return "pass"
        if state in FAIL_CONCLUSIONS or state in {"FAILURE", "ERROR"}:
            return "fail"
        return "pending"
    status = str(entry.get("status") or "").upper()
    conclusion = str(entry.get("conclusion") or "").upper()
    if status and status != "COMPLETED":
        return "pending"
    if conclusion in OK_CONCLUSIONS:
        return "pass"
    if conclusion in FAIL_CONCLUSIONS:
        return "fail"
    if not conclusion:
        return "pending"
    return "fail"


def summarize_checks(rollup: list[dict[str, Any]] | None) -> dict[str, Any]:
    """Summarise a gh ``statusCheckRollup`` into overall state + counts."""
    checks = []
    counts = {"pass": 0, "fail": 0, "pending": 0}
    for entry in rollup or []:
        if not isinstance(entry, dict):
            continue
        state = _check_entry_state(entry)
        counts[state] += 1
        name = entry.get("name") or entry.get("context") or "check"
        checks.append({"name": name, "state": state})
    if not checks:
        overall = "none"
    elif counts["fail"]:
        overall = "fail"
    elif counts["pending"]:
        overall = "pending"
    else:
        overall = "pass"
    return {"state": overall, "counts": counts, "checks": checks}


def list_open_prs(repo: str) -> list[dict[str, Any]]:
    data = run_gh_json(
        [
            "pr",
            "list",
            "-R",
            repo,
            "--state",
            "open",
            "--limit",
            "50",
            "--json",
            "number,title,headRefName,isDraft,url,updatedAt,author,statusCheckRollup",
        ]
    )
    prs: list[dict[str, Any]] = []
    for item in data or []:
        author = item.get("author") or {}
        prs.append(
            {
                "number": item.get("number"),
                "title": item.get("title") or "",
                "head_ref": item.get("headRefName") or "",
                "draft": bool(item.get("isDraft")),
                "url": item.get("url") or "",
                "updated_at": item.get("updatedAt") or "",
                "author": author.get("login") or "",
                "ci": summarize_checks(item.get("statusCheckRollup")),
            }
        )
    return prs


def latest_release(repo: str) -> dict[str, Any] | None:
    data = run_gh_json(
        [
            "release",
            "list",
            "-R",
            repo,
            "--limit",
            "10",
            "--json",
            "tagName,name,isPrerelease,isLatest,publishedAt",
        ]
    )
    if not data:
        return None
    latest = next((r for r in data if r.get("isLatest")), None)
    if latest is None:
        stable = [r for r in data if not r.get("isPrerelease")]
        latest = stable[0] if stable else data[0]
    tag = latest.get("tagName") or ""
    return {
        "tag": tag,
        "name": latest.get("name") or "",
        "prerelease": bool(latest.get("isPrerelease")),
        "published_at": latest.get("publishedAt") or "",
        "url": f"https://github.com/{repo}/releases/tag/{tag}" if tag else "",
    }


def release_list(repo: str, limit: int = 50) -> list[dict[str, Any]]:
    """All releases with bodies (single gh api call, newest first)."""
    data = run_gh_json(["api", f"repos/{repo}/releases?per_page={limit}"])
    releases: list[dict[str, Any]] = []
    items = list(data or [])
    stable_seen = False
    for item in items:
        is_pre = bool(item.get("prerelease"))
        is_latest = (not is_pre) and not stable_seen
        if is_latest:
            stable_seen = True
        releases.append(
            {
                "tagName": item.get("tag_name") or "",
                "name": item.get("name") or "",
                "isPrerelease": is_pre,
                "isLatest": is_latest,
                "publishedAt": item.get("published_at") or "",
                "url": item.get("html_url") or "",
                "body": item.get("body") or "",
            }
        )
    return releases


def list_merged_prs(repo: str, limit: int = 300) -> list[dict[str, Any]]:
    data = run_gh_json(
        [
            "pr",
            "list",
            "-R",
            repo,
            "--state",
            "merged",
            "--limit",
            str(limit),
            "--json",
            "number,title,author,mergedAt,url",
        ]
    )
    prs: list[dict[str, Any]] = []
    for item in data or []:
        author = item.get("author") or {}
        prs.append(
            {
                "number": item.get("number"),
                "title": item.get("title") or "",
                "author": author.get("login") or "",
                "merged_at": item.get("mergedAt") or "",
                "url": item.get("url") or "",
            }
        )
    return prs


def list_issues(repo: str, limit: int = 200) -> list[dict[str, Any]]:
    data = run_gh_json(
        [
            "issue",
            "list",
            "-R",
            repo,
            "--state",
            "all",
            "--limit",
            str(limit),
            "--json",
            "number,title,state,labels,createdAt,closedAt,url,author",
        ]
    )
    issues: list[dict[str, Any]] = []
    for item in data or []:
        labels = [lbl.get("name") for lbl in (item.get("labels") or []) if isinstance(lbl, dict)]
        author = item.get("author") or {}
        issues.append(
            {
                "number": item.get("number"),
                "title": item.get("title") or "",
                "state": (item.get("state") or "").upper(),
                "labels": labels,
                "created_at": item.get("createdAt") or "",
                "closed_at": item.get("closedAt") or "",
                "url": item.get("url") or "",
                "author": author.get("login") or "",
            }
        )
    return issues


def latest_workflow_run(repo: str, workflow_name: str | None = None) -> dict[str, Any] | None:
    data = run_gh_json(
        [
            "run",
            "list",
            "-R",
            repo,
            "--limit",
            "10",
            "--json",
            "name,displayTitle,status,conclusion,headSha,headBranch,event,createdAt,updatedAt,url",
        ]
    )
    runs = list(data or [])
    if workflow_name:
        matched = [r for r in runs if r.get("name") == workflow_name]
        if not matched:
            return None
        run = matched[0]
    else:
        run = runs[0] if runs else None
    if run is None:
        return None
    return {
        "name": run.get("name") or "",
        "display_title": run.get("displayTitle") or "",
        "status": run.get("status") or "",
        "conclusion": run.get("conclusion") or "",
        "head_sha": run.get("headSha") or "",
        "head_branch": run.get("headBranch") or "",
        "event": run.get("event") or "",
        "created_at": run.get("createdAt") or "",
        "updated_at": run.get("updatedAt") or "",
        "url": run.get("url") or "",
    }


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def fetch_appcast(url: str, timeout: int = 10) -> dict[str, Any]:
    """Fetch and parse a live XML appcast feed (server-side, read-only)."""
    if not url:
        raise SourceError("appcast URL is not configured")
    request = urllib.request.Request(url, headers={"User-Agent": "StudioDashboard"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(2 * 1024 * 1024)
    except (urllib.error.URLError, OSError, TimeoutError) as exc:
        raise SourceError(f"appcast fetch failed: {exc}") from exc
    try:
        root = ET.fromstring(raw)
    except ET.ParseError as exc:
        raise SourceError(f"appcast XML invalid: {exc}") from exc
    channel = next((el for el in root if _local(el.tag) == "channel"), None)
    if channel is None:
        raise SourceError("appcast has no channel")
    item = next((el for el in channel if _local(el.tag) == "item"), None)
    if item is None:
        raise SourceError("appcast has no items")
    enclosure = next((el for el in item if _local(el.tag) == "enclosure"), None)

    def text(name: str) -> str:
        for el in item:
            if _local(el.tag) == name:
                return (el.text or "").strip()
        return ""

    return {
        "url": url,
        "version": text("shortVersionString") or text("title"),
        "build": text("version"),
        "pub_date": text("pubDate"),
        "min_system": text("minimumSystemVersion"),
        "enclosure_url": enclosure.attrib.get("url", "") if enclosure is not None else "",
        "enclosure_length": enclosure.attrib.get("length", "") if enclosure is not None else "",
        "signed": bool(enclosure is not None and any(_local(k) == "edSignature" for k in enclosure.attrib)),
    }
