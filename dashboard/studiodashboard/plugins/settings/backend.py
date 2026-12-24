"""Gusset — settings, plugins, capabilities and access overview for the Studio Dashboard."""

from __future__ import annotations

import os
import platform
import re
import shutil
import socket
import threading
import time
from pathlib import Path
from typing import Any

from studiodashboard import __version__, status
from studiodashboard.core import (
    CAPABILITY_INFO,
    MODEL_RE,
    AGENT_RE,
    CoreServices,
    PluginError,
    read_json,
    utc_now,
)
from studiodashboard.models import AUTO_VALUE, is_auto_value

GH_ACCOUNT_RE = re.compile(r"Logged in to github\.com account (\S+)")
CACHE_TTL_MIN = 5
CACHE_TTL_MAX = 3600
CHECKS_TTL_SECONDS = 10.0

CAPABILITY_RISK = {
    "read": "green",
    "write-studio": "amber-light (local, reversible append to Studio work files)",
    "wake-session": "green-with-amber-edge (spends OpenCode quota)",
    "run-script": "amber-light (runs fixed Studio scripts locally)",
    "github-rerun": "amber-light (reversible GitHub CI rerun)",
    "settings": "amber-light (persisted local dashboard settings)",
}

ENV_ALLOWLIST = (
    "HOST",
    "PORT",
    "STUDIO_DIR",
    "DASH_DATA_DIR",
    "STUDIO_RELEASE_REPO",
    "STUDIO_RELEASE_DIR",
    "STUDIO_APPCAST_URL",
    "STUDIO_DEPLOY_REPO",
    "STUDIO_DEPLOY_WORKFLOW",
    "OPENCODE_BIN",
    "STUDIO_AGENT",
    "STUDIO_MODEL",
    "ASK_TIMEOUT_SECONDS",
    "WAKE_TIMEOUT_SECONDS",
    "ACTION_TIMEOUT_SECONDS",
    "ASK_POLL_INTERVAL",
    "DASH_WRITE_MIN_INTERVAL",
    "DECISION_SNOOZE_HOURS",
    "DASH_CACHE_TTL",
    "GH_BIN",
    "NODE_BIN",
)


def allowed_ci_repos(studio_dir: Path) -> list[str]:
    """Managed GitHub repos from registry/projects.json (for CI retry allowlists)."""
    raw = read_json(Path(studio_dir) / "registry" / "projects.json", None)
    repos: list[str] = []
    if isinstance(raw, dict) and isinstance(raw.get("projects"), list):
        for item in raw["projects"]:
            if not isinstance(item, dict) or item.get("managed") is not True:
                continue
            repo = item.get("repo")
            if isinstance(repo, str) and "/" in repo and repo not in repos:
                repos.append(repo)
    return repos


class SettingsService:
    def __init__(self, services: CoreServices, registry) -> None:
        self.services = services
        self.settings = services.settings
        self.registry = registry
        self._checks_lock = threading.Lock()
        self._checks: dict[str, Any] | None = None
        self._checks_at = 0.0
        self._update_lock = threading.Lock()

    # --- health / connections ---------------------------------------------

    def checks(self, *, force: bool = False) -> dict[str, Any]:
        with self._checks_lock:
            now = time.monotonic()
            if not force and self._checks is not None and (now - self._checks_at) < CHECKS_TTL_SECONDS:
                return self._checks
            result = self._collect_checks()
            self._checks = result
            self._checks_at = now
            return result

    def _collect_checks(self) -> dict[str, Any]:
        services = self.services
        settings = self.settings
        result: dict[str, Any] = {"generated_at": utc_now()}

        # OpenCode CLI + background service.
        opencode_bin = Path(settings.opencode_bin)
        opencode_info: dict[str, Any] = {
            "bin": str(settings.opencode_bin),
            "exists": opencode_bin.exists(),
            "executable": opencode_bin.is_file() and os.access(opencode_bin, os.X_OK),
            "service_ok": False,
            "version": None,
            "error": None,
        }
        if opencode_info["executable"]:
            ok, info, err = services.bridge.service_info(timeout=6.0)
            opencode_info["service_ok"] = ok
            if ok and isinstance(info, dict):
                opencode_info["version"] = info.get("version")
            else:
                opencode_info["error"] = services.redact(str(err or "OpenCode service unavailable"))[:200]
        else:
            opencode_info["error"] = "opencode CLI not found or not executable"
        result["opencode"] = opencode_info

        # gh CLI auth.
        gh_info: dict[str, Any] = {
            "bin": settings.gh_bin,
            "available": shutil.which(settings.gh_bin) is not None,
            "authenticated": False,
            "account": None,
            "error": None,
        }
        if gh_info["available"]:
            res = services.run_command([settings.gh_bin, "auth", "status"], timeout=10.0, max_output=64 * 1024)
            combined = f"{res.stdout}\n{res.stderr}"
            match = GH_ACCOUNT_RE.search(combined)
            if res.returncode == 0:
                gh_info["authenticated"] = True
                gh_info["account"] = match.group(1) if match else None
            else:
                gh_info["error"] = "gh is not logged in" if res.returncode is not None else services.redact(str(res.error or "gh failed"))
        else:
            gh_info["error"] = "gh CLI not found on PATH"
        result["gh"] = gh_info

        # Studio folder + scripts + registry projects.
        studio_dir = settings.studio_dir
        projects: list[dict[str, Any]] = []
        registry_raw = read_json(studio_dir / "registry" / "projects.json", None)
        if isinstance(registry_raw, dict) and isinstance(registry_raw.get("projects"), list):
            for proj in registry_raw["projects"][:30]:
                if not isinstance(proj, dict):
                    continue
                projects.append(
                    {
                        "id": proj.get("id"),
                        "name": proj.get("name"),
                        "managed": bool(proj.get("managed")),
                        "repo": proj.get("repo"),
                    }
                )
        result["studio"] = {
            "path": str(studio_dir),
            "exists": studio_dir.is_dir(),
            "ledger": (studio_dir / "work" / "ledger.md").is_file(),
            "decisions": settings.decisions_path.is_file(),
            "inbox_dir": str(settings.inbox_dir),
            "inbox_exists": settings.inbox_dir.is_dir(),
            "scripts": {
                "radar": settings.radar_script_path.is_file(),
                "sitrep": settings.sitrep_script_path.is_file(),
            },
            "projects": projects,
        }

        release_dir = settings.release_dir
        result["releases"] = {
            "repo": settings.release_repo or None,
            "path": str(release_dir) if release_dir else None,
            "configured": settings.release_configured,
            "exists": bool(release_dir and release_dir.is_dir()),
            "git_checkout": bool(release_dir and (release_dir / ".git").exists()),
        }

        try:
            result["disk"] = status.disk_usage()
        except Exception as exc:  # noqa: BLE001
            result["disk"] = {"status": "unavailable", "error": str(exc)}

        result["host"] = {
            "hostname": socket.gethostname(),
            "platform": platform.system(),
            "python": platform.python_version(),
        }
        return result

    # --- views -------------------------------------------------------------

    def _plugin_values(self) -> dict[str, bool]:
        return {pid: self.registry.is_enabled(pid) for pid in sorted(self.registry.plugins)}

    def models_view(self, *, refresh: bool = False) -> dict[str, Any]:
        payload = self.services.models_payload(refresh=refresh)
        mode = self.services.model_mode()
        configured = self.services.configured_model()
        auto = payload.get("auto") or {}
        effective = auto.get("model") if mode == "auto" else configured
        payload["mode"] = mode
        payload["configured_model"] = configured
        payload["effective_model"] = effective
        return self.services.redact_obj(payload)

    def settings_view(self) -> dict[str, Any]:
        store = self.services.settings_store
        snapshot = store.snapshot()
        models = self.models_view()
        auto = dict(models.get("auto") or {})
        auto["generated_at"] = models.get("generated_at")
        auto["cache_ttl_seconds"] = models.get("cache_ttl_seconds")
        auto["checked_at"] = models.get("checked_at")
        return {
            "ok": True,
            "values": {
                "plugins": self._plugin_values(),
                "ask_model": models["configured_model"],
                "ask_model_effective": models["effective_model"],
                "studio_agent": self.services.effective_agent(),
                "cache_ttl": self.services.effective_cache_ttl(),
            },
            "overrides": {
                "ask_model": snapshot["overrides"].get("ask_model"),
                "studio_agent": snapshot["overrides"].get("studio_agent"),
                "cache_ttl": snapshot["overrides"].get("cache_ttl"),
            },
            "defaults": {
                "ask_model": self.settings.studio_model,
                "studio_agent": self.settings.studio_agent,
                "cache_ttl": self.settings.cache_ttl,
            },
            "limits": {
                "cache_ttl": {"min": CACHE_TTL_MIN, "max": CACHE_TTL_MAX},
                "ask_model_pattern": MODEL_RE.pattern,
                "ask_model_auto": AUTO_VALUE,
                "studio_agent_pattern": AGENT_RE.pattern,
            },
            "auto": auto,
            "schema": [
                dict(item) if isinstance(item, dict) else item
                for item in (
                    self.registry.plugins["settings"].manifest.settings_schema
                    if "settings" in self.registry.plugins
                    else []
                )
            ],
            "updated_at": snapshot.get("updated_at"),
        }

    def overview(self) -> dict[str, Any]:
        services = self.services
        settings = self.settings
        info = self.registry.plugins_info()
        env_view: dict[str, str | None] = {}
        for key in ENV_ALLOWLIST:
            value = os.environ.get(key)
            env_view[key] = services.redact(value) if isinstance(value, str) else None
        permissions = []
        cap_by_name = {c["name"]: c for c in info["capabilities"]}
        for plugin in info["plugins"]:
            for route in plugin["routes"]:
                cap = route["capability"]
                permissions.append(
                    {
                        "plugin": plugin["id"],
                        "plugin_enabled": plugin["enabled"],
                        "method": route["method"],
                        "path": route["path"],
                        "capability": cap,
                        "capability_description": CAPABILITY_INFO.get(cap),
                        "risk": CAPABILITY_RISK.get(cap),
                        "pin_gated": True,
                        "json_required": route["method"] == "POST",
                        "origin_checked": route["method"] == "POST",
                        "capability_declared": cap in plugin["capabilities"],
                    }
                )
        payload: dict[str, Any] = {
            "ok": True,
            "generated_at": utc_now(),
            "app": {
                "name": "studiodashboard",
                "version": __version__,
                "host": settings.host,
                "port": settings.port,
                "loopback_only": settings.loopback_only,
                "pin_configured": bool(settings.pin),
                "pin_enforced": settings.pin_required,
                "data_dir": str(settings.data_dir),
                "studio_dir": str(settings.studio_dir),
                "release_repo": settings.release_repo or None,
                "release_dir": str(settings.release_dir) if settings.release_dir else None,
            },
            "config": {
                "opencode_bin": str(settings.opencode_bin),
                "studio_model": services.effective_model(),
                "studio_agent": services.effective_agent(),
                "ask_timeout_seconds": settings.ask_timeout,
                "wake_timeout_seconds": settings.wake_timeout,
                "action_timeout_seconds": settings.action_timeout,
                "ask_poll_interval_seconds": settings.ask_poll_interval,
                "write_min_interval_seconds": settings.write_min_interval,
                "snooze_hours": settings.snooze_hours,
                "cache_ttl_seconds": services.effective_cache_ttl(),
                "gh_bin": settings.gh_bin,
                "node_bin": settings.node_bin,
                "env": env_view,
            },
            "checks": self.checks(),
            "plugins": info["plugins"],
            "capabilities": [
                {
                    "name": c["name"],
                    "description": c["description"],
                    "plugins": c["plugins"],
                    "risk": CAPABILITY_RISK.get(c["name"]),
                }
                for c in info["capabilities"]
            ],
            "permissions": permissions,
            "settings": self.settings_view(),
            "access": {
                "pin_configured": bool(settings.pin),
                "pin_enforced": settings.pin_required,
                "loopback_only": settings.loopback_only,
                "writes_require_json": True,
                "origin_checked": True,
                "write_min_interval_seconds": settings.write_min_interval,
                "ask_queue_limit": 10,
                "ask_message_max_chars": 2000,
                "decision_note_max_chars": 2000,
                "allowed_ci_repos": allowed_ci_repos(settings.studio_dir),
                "audit_log": str(settings.audit_path),
                "quota_note": "Ask the Master and owner-decision wakes spend OpenCode quota. They use OpenCode's configured default model unless you choose one in Settings.",
            },
            "audit": {
                "path": str(settings.audit_path),
                "recent": services.audit_recent(10),
            },
            "host": {
                "hostname": socket.gethostname(),
                "platform": platform.system(),
                "python": platform.python_version(),
                "pid": os.getpid(),
            },
            "load_errors": info["load_errors"],
        }
        # Belt-and-suspenders: scrub any accidental token/secret before responding.
        return services.redact_obj(payload)

    # --- updates -----------------------------------------------------------

    def update(self, body: dict[str, Any]) -> dict[str, Any]:
        with self._update_lock:
            return self._update_locked(body)

    def _update_locked(self, body: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(body, dict) or not body:
            raise PluginError(400, "nothing_to_update", message="provide at least one setting")
        allowed_keys = {"plugins", "ask_model", "studio_agent", "cache_ttl"}
        unknown = sorted(set(body) - allowed_keys)
        if unknown:
            raise PluginError(400, "unknown_setting", keys=unknown, allowed=sorted(allowed_keys))
        store = self.services.settings_store
        snapshot = store.snapshot()
        plugins_state = {pid: True for pid in self.registry.plugins}
        for pid, value in (snapshot.get("plugins") or {}).items():
            if pid in plugins_state:
                plugins_state[pid] = bool(value)
        overrides = {
            "ask_model": snapshot["overrides"].get("ask_model"),
            "studio_agent": snapshot["overrides"].get("studio_agent"),
            "cache_ttl": snapshot["overrides"].get("cache_ttl"),
        }
        changed: list[str] = []

        if "plugins" in body:
            plugins_body = body["plugins"]
            if not isinstance(plugins_body, dict) or not plugins_body:
                raise PluginError(400, "invalid_value", key="plugins", message="plugins must be a non-empty object of {id: bool}")
            for pid, enabled in plugins_body.items():
                if pid not in self.registry.plugins:
                    raise PluginError(400, "unknown_plugin", plugin=pid)
                if not isinstance(enabled, bool):
                    raise PluginError(400, "invalid_value", key="plugins", plugin=pid, message="enabled must be a boolean")
                if self.registry.plugins[pid].manifest.core and not enabled:
                    raise PluginError(403, "cannot_disable_core", plugin=pid, message="core plugins cannot be disabled")
                if plugins_state.get(pid, True) != enabled:
                    plugins_state[pid] = enabled
                    changed.append(f"plugins.{pid}")

        if "ask_model" in body:
            value = body["ask_model"]
            if value is None:
                if overrides["ask_model"] is not None:
                    overrides["ask_model"] = None
                    changed.append("ask_model")
            elif isinstance(value, str) and not value.strip():
                # Blank = default (Auto), same as null.
                if overrides["ask_model"] is not None:
                    overrides["ask_model"] = None
                    changed.append("ask_model")
            elif isinstance(value, str) and is_auto_value(value):
                if overrides["ask_model"] != AUTO_VALUE:
                    overrides["ask_model"] = AUTO_VALUE
                    changed.append("ask_model")
            elif isinstance(value, str) and MODEL_RE.match(value.strip()):
                value = value.strip()
                if value != overrides["ask_model"]:
                    overrides["ask_model"] = value
                    changed.append("ask_model")
            else:
                raise PluginError(
                    400,
                    "invalid_value",
                    key="ask_model",
                    message='ask_model must be "auto" or provider/model[#variant]',
                )

        if "studio_agent" in body:
            value = body["studio_agent"]
            if value is None:
                if overrides["studio_agent"] is not None:
                    overrides["studio_agent"] = None
                    changed.append("studio_agent")
            elif isinstance(value, str) and AGENT_RE.match(value.strip()):
                value = value.strip()
                if value != overrides["studio_agent"]:
                    overrides["studio_agent"] = value
                    changed.append("studio_agent")
            else:
                raise PluginError(400, "invalid_value", key="studio_agent", message="studio_agent must be a lowercase agent id")

        if "cache_ttl" in body:
            value = body["cache_ttl"]
            if value is None:
                if overrides["cache_ttl"] is not None:
                    overrides["cache_ttl"] = None
                    changed.append("cache_ttl")
            elif isinstance(value, int) and not isinstance(value, bool) and CACHE_TTL_MIN <= value <= CACHE_TTL_MAX:
                if value != overrides["cache_ttl"]:
                    overrides["cache_ttl"] = value
                    changed.append("cache_ttl")
            else:
                raise PluginError(
                    400,
                    "invalid_value",
                    key="cache_ttl",
                    message=f"cache_ttl must be an integer between {CACHE_TTL_MIN} and {CACHE_TTL_MAX}",
                )

        if changed:
            store.save(plugins=plugins_state, overrides=overrides)
            self.services.apply_cache_ttl()
            self.services.audit_write("settings.update", {"changed": changed}, ok=True, result="updated")
        view = self.settings_view()
        view["changed"] = changed
        return view


def register(ctx) -> None:
    services: CoreServices = ctx.services
    registry = ctx.registry
    service = SettingsService(services, registry)
    ctx.settings_service = service  # type: ignore[attr-defined]

    def get_overview(ctx_, req):
        return 200, service.overview()

    def get_settings(ctx_, req):
        return 200, service.settings_view()

    def get_models(ctx_, req):
        refresh = (req.query_one("refresh") or "").strip().lower() in {"1", "true", "yes"}
        return 200, service.models_view(refresh=refresh)

    def post_settings(ctx_, req):
        allowed, retry_after = services.rate_limit(req.ip, "settings")
        if not allowed:
            raise PluginError(429, "rate_limited", retry_after=retry_after, message="Settings writes are rate limited.")
        return 200, service.update(req.body)

    ctx.add_route("GET", "overview", get_overview, capability="read")
    ctx.add_route("GET", "settings", get_settings, capability="read")
    ctx.add_route("GET", "models", get_models, capability="read")
    ctx.add_route("POST", "settings", post_settings, capability="settings")
