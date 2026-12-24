"""Live Studio actions: radar sweep, sitrep, retry failed CI — argv-only, allowlisted, audited.

The CI retry allowlist comes from registry/projects.json (managed projects with a repo);
every action runs a fixed script from $STUDIO_DIR/scripts via argv (never a shell)."""

from __future__ import annotations

import json
import pathlib
import re
import time
from typing import Any

from studiodashboard.core import CoreServices, PluginError, read_json, utc_now

RUN_ID_RE = re.compile(r"^\d{1,12}$")
SITREP_MAX_BYTES = 64 * 1024
FAILED_CONCLUSIONS = frozenset({"failure", "timed_out", "startup_failure"})


def summarize_radar(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        return {"status": "error", "error": "radar script did not return a JSON object"}
    notifications = payload.get("notifications") if isinstance(payload.get("notifications"), list) else []
    repos_out: list[dict[str, Any]] = []
    for repo in payload.get("repos") or []:
        if not isinstance(repo, dict):
            continue
        repos_out.append(
            {
                "id": repo.get("id"),
                "name": repo.get("name"),
                "repo": repo.get("repo"),
                "issues": len(repo.get("issues") or []),
                "issue_comments": len(repo.get("issue_comments") or []),
                "review_comments": len(repo.get("review_comments") or []),
                "failed_runs": len(repo.get("failed_runs") or []),
            }
        )
    raw_errors = payload.get("errors") if isinstance(payload.get("errors"), list) else []
    errors = []
    for err in raw_errors[:10]:
        if isinstance(err, dict):
            errors.append({"source": str(err.get("source") or "")[:80], "message": str(err.get("message") or "")[:200]})
        else:
            errors.append({"source": "", "message": str(err)[:200]})
    return {
        "status": "ok" if not raw_errors else "partial",
        "generated_at": payload.get("generated_at"),
        "since": payload.get("since"),
        "previous_run": payload.get("previous_run"),
        "notifications": len(notifications),
        "stale_unread_notifications": payload.get("stale_unread_notifications", 0),
        "repos": repos_out,
        "errors": errors,
        "error_count": len(raw_errors),
    }


def allowed_repos(studio_dir) -> list[str]:
    """Managed GitHub repos from registry/projects.json (the CI retry allowlist)."""
    raw = read_json(pathlib.Path(studio_dir) / "registry" / "projects.json", None)
    repos: list[str] = []
    if isinstance(raw, dict) and isinstance(raw.get("projects"), list):
        for item in raw["projects"]:
            if not isinstance(item, dict) or item.get("managed") is not True:
                continue
            repo = item.get("repo")
            if isinstance(repo, str) and "/" in repo and repo not in repos:
                repos.append(repo)
    return repos


def _bound_text(text: str, max_bytes: int) -> tuple[str, bool]:
    raw = text.encode("utf-8", errors="replace")
    if len(raw) <= max_bytes:
        return text, False
    return raw[:max_bytes].decode("utf-8", errors="ignore"), True


def register(ctx) -> None:
    services: CoreServices = ctx.services
    settings = services.settings

    def _rate_limited(req) -> None:
        allowed, retry_after = services.rate_limit(req.ip, "actions")
        if not allowed:
            raise PluginError(
                429,
                "rate_limited",
                retry_after=retry_after,
                message="Studio actions are rate limited to one every few seconds.",
            )

    def _require_script(name: str) -> Any:
        path = settings.scripts_dir / name
        if not path.is_file():
            raise PluginError(
                503,
                "script_missing",
                script=name,
                message=f"Studio script not found: {path}",
            )
        return path

    # --- radar sweep (async job) -------------------------------------------

    def radar_sweep(ctx_, req):
        started = time.monotonic()
        ctx.require("run-script")
        _rate_limited(req)
        script = _require_script("github-radar.mjs")
        node = settings.node_bin

        def run_sweep(job: dict[str, Any]) -> dict[str, Any]:
            job_started = time.monotonic()
            result = services.run_command(
                [node, str(script), "--json"],
                cwd=settings.studio_dir,
                timeout=float(settings.action_timeout),
                max_output=2 * 1024 * 1024,
            )
            duration_ms = int((time.monotonic() - job_started) * 1000)
            if result.error is not None and result.returncode is None:
                services.audit_write(
                    "actions.radar_sweep",
                    {},
                    ok=False,
                    result=services.redact(result.error),
                    duration_ms=duration_ms,
                )
                raise RuntimeError(services.redact(result.error))
            if result.timed_out:
                message = f"radar sweep timed out after {settings.action_timeout}s"
                services.audit_write("actions.radar_sweep", {}, ok=False, result=message, duration_ms=duration_ms)
                raise RuntimeError(message)
            if result.returncode != 0:
                detail = services.redact((result.stderr or result.stdout or "").strip())[:300]
                message = f"radar sweep exited {result.returncode}: {detail}"
                services.audit_write("actions.radar_sweep", {}, ok=False, result=message, duration_ms=duration_ms)
                raise RuntimeError(message)
            try:
                payload = json.loads(result.stdout)
            except json.JSONDecodeError as exc:
                message = f"radar sweep returned invalid JSON: {exc}"
                services.audit_write("actions.radar_sweep", {}, ok=False, result=message, duration_ms=duration_ms)
                raise RuntimeError(message) from exc
            summary = summarize_radar(payload)
            if hasattr(services.status_cache, "invalidate"):
                services.status_cache.invalidate()
            services.audit_write(
                "actions.radar_sweep",
                {"notifications": summary.get("notifications", 0), "repos": len(summary.get("repos") or [])},
                ok=summary.get("status") == "ok",
                result=f"{summary.get('status')} · {summary.get('error_count', 0)} error(s)",
                duration_ms=duration_ms,
            )
            return {"summary": summary, "duration_ms": duration_ms}

        job = services.jobs.start("radar-sweep", plugin="actions", fn=run_sweep)
        return 202, {
            "ok": True,
            "job_id": job["job_id"],
            "state": job["state"],
            "created_at": job["created_at"],
            "duration_ms": int((time.monotonic() - started) * 1000),
        }

    def action_job(ctx_, req):
        job_id = req.params.get("job_id", "")
        job = services.jobs.get(job_id)
        if job is None or job.get("plugin") != "actions":
            raise PluginError(404, "job_not_found")
        payload = {
            "ok": True,
            "job_id": job["job_id"],
            "kind": job.get("kind"),
            "plugin": job.get("plugin"),
            "state": job.get("state"),
            "created_at": job.get("created_at"),
            "started_at": job.get("started_at"),
            "finished_at": job.get("finished_at"),
            "error": job.get("error"),
            "result": job.get("result"),
            "params": job.get("params") or {},
        }
        return 200, payload

    # --- sitrep (synchronous, bounded text) --------------------------------

    def sitrep(ctx_, req):
        started = time.monotonic()
        ctx.require("run-script")
        _rate_limited(req)
        script = _require_script("sitrep.mjs")
        result = services.run_command(
            [settings.node_bin, str(script)],
            cwd=settings.studio_dir,
            timeout=float(settings.action_timeout),
            max_output=2 * 1024 * 1024,
        )
        duration_ms = int((time.monotonic() - started) * 1000)
        if result.error is not None and result.returncode is None:
            detail = services.redact(result.error)
            services.audit_write("actions.sitrep", {}, ok=False, result=detail, duration_ms=duration_ms)
            raise PluginError(502, "script_failed", detail=detail)
        if result.timed_out:
            message = f"sitrep timed out after {settings.action_timeout}s"
            services.audit_write("actions.sitrep", {}, ok=False, result=message, duration_ms=duration_ms)
            raise PluginError(504, "script_timeout", message=message)
        text, truncated = _bound_text(result.stdout or "", SITREP_MAX_BYTES)
        if result.returncode != 0:
            detail = services.redact((result.stderr or "").strip())[:500]
            services.audit_write(
                "actions.sitrep",
                {"truncated": truncated},
                ok=False,
                result=f"exit {result.returncode}: {detail}",
                duration_ms=duration_ms,
            )
            raise PluginError(502, "script_failed", returncode=result.returncode, detail=detail, text=text, truncated=truncated)
        services.audit_write(
            "actions.sitrep",
            {"chars": len(text), "truncated": truncated},
            ok=True,
            result="ok",
            duration_ms=duration_ms,
        )
        return 200, {"ok": True, "text": text, "truncated": truncated, "duration_ms": duration_ms}

    # --- retry failed CI ---------------------------------------------------

    def retry_ci(ctx_, req):
        started = time.monotonic()
        ctx.require("github-rerun")
        _rate_limited(req)
        repo = req.body.get("repo")
        allowed = allowed_repos(settings.studio_dir)
        if not allowed:
            raise PluginError(400, "repo_not_allowed", allowed=[], message="No managed GitHub repos in registry/projects.json")
        if not isinstance(repo, str) or repo not in allowed:
            raise PluginError(400, "repo_not_allowed", allowed=allowed)
        raw_run = req.body.get("run_id")
        if isinstance(raw_run, bool) or not isinstance(raw_run, (int, str)):
            raise PluginError(400, "invalid_run_id", message="run_id must be a numeric CI run id")
        run_str = str(raw_run).strip()
        if not RUN_ID_RE.match(run_str) or int(run_str) <= 0:
            raise PluginError(400, "invalid_run_id", message="run_id must be a positive numeric CI run id")
        run_id = int(run_str)
        gh = settings.gh_bin

        verify = services.run_command(
            [
                gh,
                "run",
                "view",
                str(run_id),
                "-R",
                repo,
                "--json",
                "conclusion,status,headBranch,workflowName,url,event",
            ],
            timeout=20.0,
            max_output=256 * 1024,
        )
        if verify.error is not None and verify.returncode is None:
            detail = services.redact(verify.error)
            services.audit_write(
                "actions.retry_ci", {"repo": repo, "run_id": run_id}, ok=False, result=detail,
                duration_ms=int((time.monotonic() - started) * 1000),
            )
            raise PluginError(502, "verify_failed", detail=detail)
        if verify.timed_out or verify.returncode != 0:
            detail = services.redact((verify.stderr or verify.stdout or "").strip())[:300] or "gh run view failed"
            services.audit_write(
                "actions.retry_ci", {"repo": repo, "run_id": run_id}, ok=False, result=f"verify failed: {detail}",
                duration_ms=int((time.monotonic() - started) * 1000),
            )
            raise PluginError(502, "verify_failed", detail=detail)
        try:
            run_info = json.loads(verify.stdout or "{}")
        except json.JSONDecodeError:
            raise PluginError(502, "verify_failed", detail="gh run view returned invalid JSON") from None
        conclusion = str(run_info.get("conclusion") or "").lower()
        status = str(run_info.get("status") or "").lower()
        if status != "completed" or conclusion not in FAILED_CONCLUSIONS:
            services.audit_write(
                "actions.retry_ci",
                {"repo": repo, "run_id": run_id},
                ok=False,
                result=f"not a failed run ({status}/{conclusion})",
                duration_ms=int((time.monotonic() - started) * 1000),
            )
            raise PluginError(
                409,
                "not_failed_run",
                conclusion=conclusion or None,
                status=status or None,
                message="Only completed failed runs can be retried with --failed.",
            )

        rerun = services.run_command(
            [gh, "run", "rerun", str(run_id), "--failed", "-R", repo],
            timeout=30.0,
            max_output=256 * 1024,
        )
        duration_ms = int((time.monotonic() - started) * 1000)
        if rerun.error is not None and rerun.returncode is None:
            detail = services.redact(rerun.error)
            services.audit_write("actions.retry_ci", {"repo": repo, "run_id": run_id}, ok=False, result=detail, duration_ms=duration_ms)
            raise PluginError(502, "rerun_failed", detail=detail)
        if rerun.timed_out or rerun.returncode != 0:
            detail = services.redact((rerun.stderr or rerun.stdout or "").strip())[:300] or "gh run rerun failed"
            services.audit_write(
                "actions.retry_ci", {"repo": repo, "run_id": run_id}, ok=False, result=f"rerun failed: {detail}", duration_ms=duration_ms
            )
            raise PluginError(502, "rerun_failed", detail=detail)
        services.audit_write(
            "actions.retry_ci",
            {"repo": repo, "run_id": run_id},
            ok=True,
            result=f"rerun requested for failed run ({conclusion})",
            duration_ms=duration_ms,
        )
        return 200, {
            "ok": True,
            "repo": repo,
            "run_id": run_id,
            "run": {
                "conclusion": conclusion,
                "status": status,
                "head_branch": run_info.get("headBranch"),
                "workflow": run_info.get("workflowName"),
                "url": run_info.get("url"),
                "event": run_info.get("event"),
            },
            "duration_ms": duration_ms,
        }

    def audit_entries(ctx_, req):
        raw_limit = req.query_one("limit", "50")
        try:
            limit = int(raw_limit or "50")
        except ValueError:
            raise PluginError(400, "invalid_limit", message="limit must be an integer") from None
        if not 1 <= limit <= 200:
            raise PluginError(400, "invalid_limit", message="limit must be between 1 and 200")
        entries = services.audit_recent(limit)
        return 200, {"ok": True, "generated_at": utc_now(), "entries": entries, "count": len(entries)}

    def options(ctx_, req):
        return 200, {
            "ok": True,
            "allowed_ci_repos": allowed_repos(settings.studio_dir),
            "scripts": {
                "radar": (settings.scripts_dir / "github-radar.mjs").is_file(),
                "sitrep": (settings.scripts_dir / "sitrep.mjs").is_file(),
            },
        }

    ctx.add_route("GET", "options", options, capability="read")
    ctx.add_route("POST", "radar-sweep", radar_sweep, capability="run-script")
    ctx.add_route("POST", "sitrep", sitrep, capability="run-script")
    ctx.add_route("POST", "retry-ci", retry_ci, capability="github-rerun")
    ctx.add_route("GET", "jobs/<job_id>", action_job, capability="read")
    ctx.add_route("GET", "audit", audit_entries, capability="read")
