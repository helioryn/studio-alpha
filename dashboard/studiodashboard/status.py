"""Collect Panel 1 — Studio status (ledger, registry projects, optional signals, disk).

Every section degrades independently and honestly: missing files/gh/network are
reported as ``unavailable`` or ``not_configured``, never guessed.
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from . import github, ledger
from .config import Settings


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _section_error(message: str) -> dict[str, Any]:
    return {"status": "unavailable", "error": message}


def disk_usage() -> dict[str, Any]:
    sections: dict[str, Any] = {"status": "ok", "root": None, "tmp": None}
    for label, path in (("root", "/"), ("tmp", "/tmp")):
        try:
            stats = os.statvfs(path)
            total = stats.f_blocks * stats.f_frsize
            free = stats.f_bavail * stats.f_frsize
            used = total - free
            percent = round(100.0 * used / total, 1) if total else None
            sections[label] = {
                "path": path,
                "total_gb": round(total / (1024**3), 1),
                "used_gb": round(used / (1024**3), 1),
                "free_gb": round(free / (1024**3), 1),
                "used_percent": percent,
            }
        except OSError as exc:
            sections[label] = {"path": path, "error": str(exc)}
            sections["status"] = "partial"
    if sections["root"] is None and sections["tmp"] is None:
        sections["status"] = "unavailable"
        sections["error"] = "disk usage unavailable"
    return sections


def collect_repo_status(repo: str) -> dict[str, Any]:
    result: dict[str, Any] = {"repo": repo, "status": "ok", "error": None}
    try:
        result["open_prs"] = github.list_open_prs(repo)
    except Exception as exc:  # noqa: BLE001 - degrade, never crash the panel
        result["status"] = "partial"
        result["open_prs"] = None
        result["error"] = f"open PRs: {exc}"
    try:
        result["latest_release"] = github.latest_release(repo)
    except Exception as exc:  # noqa: BLE001
        result["status"] = "partial"
        result["latest_release"] = None
        result["error"] = (result["error"] + f"; latest release: {exc}") if result["error"] else f"latest release: {exc}"
    if result["status"] == "partial" and not result.get("error"):
        result["status"] = "unavailable"
    return result


def collect_radar(settings: Settings, ledger_data: dict[str, Any]) -> dict[str, Any]:
    state_path = Path(settings.studio_dir) / "work" / "radar-state.json"
    result: dict[str, Any] = {
        "status": "ok",
        "last_sweep": ledger_data.get("last_radar_sweep"),
        "state_last_run": None,
        "state_path": str(state_path),
        "error": None,
    }
    if not state_path.is_file():
        result["status"] = "unavailable"
        result["error"] = f"radar-state.json not found: {state_path}"
        return result
    try:
        state = json.loads(state_path.read_text(encoding="utf-8"))
        result["state_last_run"] = state.get("last_run")
    except (OSError, json.JSONDecodeError) as exc:
        result["status"] = "partial"
        result["error"] = f"radar-state.json unreadable: {exc}"
    if result["last_sweep"] is None:
        result["status"] = "unavailable" if result["state_last_run"] is None else "partial"
        if result["error"] is None:
            result["error"] = "no radar sweep rows in ledger.md"
    return result


def managed_projects(settings: Settings) -> list[dict[str, Any]]:
    """Managed projects with a GitHub repo from registry/projects.json."""
    try:
        raw = json.loads(Path(settings.registry_path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    projects: list[dict[str, Any]] = []
    for item in raw.get("projects") or []:
        if not isinstance(item, dict):
            continue
        if item.get("managed") is not True:
            continue
        repo = item.get("repo")
        if not isinstance(repo, str) or "/" not in repo:
            continue
        projects.append(
            {
                "id": str(item.get("id") or repo),
                "name": str(item.get("name") or item.get("id") or repo),
                "repo": repo,
            }
        )
    return projects


def collect_status(
    settings: Settings,
    *,
    repo_status_fn: Callable[[str], dict[str, Any]] | None = None,
    appcast_fn: Callable[[], dict[str, Any]] | None = None,
    deploy_fn: Callable[[], dict[str, Any] | None] | None = None,
) -> dict[str, Any]:
    """Build the full Panel 1 payload. Sections degrade independently."""
    repo_status_fn = repo_status_fn or collect_repo_status
    appcast_fn = appcast_fn or (lambda: github.fetch_appcast(settings.appcast_url))
    deploy_fn = deploy_fn or (lambda: github.latest_workflow_run(settings.deploy_repo, settings.deploy_workflow or None))

    payload: dict[str, Any] = {"generated_at": _utc_now()}

    # Ledger + radar.
    try:
        ledger_data = ledger.read_ledger(settings.studio_dir)
    except Exception as exc:  # noqa: BLE001
        ledger_data = {"ok": False, "error": f"ledger parse failed: {exc}"}
    if ledger_data.get("ok"):
        payload["ledger"] = {
            "status": "ok",
            "path": ledger_data.get("path"),
            "last_updated": ledger_data.get("last_updated"),
            "active_tasks": ledger_data.get("active_tasks", []),
            "waiting_on_owner": ledger_data.get("waiting_on_owner", []),
            "error": None,
        }
    else:
        payload["ledger"] = {
            "status": "unavailable",
            "path": str(Path(settings.studio_dir) / "work" / "ledger.md"),
            "last_updated": None,
            "active_tasks": [],
            "waiting_on_owner": [],
            "error": ledger_data.get("error", "ledger unavailable"),
        }
    try:
        payload["radar"] = collect_radar(settings, ledger_data)
    except Exception as exc:  # noqa: BLE001
        payload["radar"] = _section_error(f"radar unavailable: {exc}")

    # Managed GitHub repos from the registry.
    projects: list[dict[str, Any]] = []
    for project in managed_projects(settings):
        try:
            status = repo_status_fn(project["repo"])
        except Exception as exc:  # noqa: BLE001
            status = {"repo": project["repo"], **_section_error(f"{project['repo']} unavailable: {exc}")}
        projects.append({**project, **status})
    payload["projects"] = projects
    if not managed_projects(settings):
        payload["projects_status"] = "not_configured"

    # Live appcast (only when STUDIO_APPCAST_URL is configured).
    if settings.appcast_url:
        try:
            payload["appcast"] = {"status": "ok", "error": None, "data": appcast_fn()}
        except Exception as exc:  # noqa: BLE001
            payload["appcast"] = _section_error(f"appcast unavailable: {exc}")
    else:
        payload["appcast"] = {"status": "not_configured", "error": "STUDIO_APPCAST_URL is not set", "data": None}

    # Deploy status (only when STUDIO_DEPLOY_REPO is configured).
    if settings.deploy_repo:
        try:
            run = deploy_fn()
            if run is None:
                payload["deploy"] = {"status": "unavailable", "run": None, "error": "no deploy run found"}
            else:
                payload["deploy"] = {"status": "ok", "run": run, "error": None}
        except Exception as exc:  # noqa: BLE001
            payload["deploy"] = _section_error(f"deploy status unavailable: {exc}")
    else:
        payload["deploy"] = {"status": "not_configured", "run": None, "error": "STUDIO_DEPLOY_REPO is not set"}

    # Disk usage.
    try:
        payload["disk"] = disk_usage()
    except Exception as exc:  # noqa: BLE001
        payload["disk"] = _section_error(f"disk usage unavailable: {exc}")

    return payload
