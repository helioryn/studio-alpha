"""Environment-driven settings for Studio Dashboard (stdlib only)."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

APP_NAME = "studiodashboard"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 4320
DEFAULT_STUDIO_DIR = "~/studio-alpha/studio"
DEFAULT_DATA_DIR = "~/.local/share/studio-alpha"
DEFAULT_STUDIO_AGENT = "studio"
DEFAULT_STUDIO_MODEL = "auto"
DEFAULT_ASK_TIMEOUT = 600
DEFAULT_WAKE_TIMEOUT = 60
DEFAULT_ACTION_TIMEOUT = 120
DEFAULT_ASK_POLL_INTERVAL = 1.0
DEFAULT_WRITE_MIN_INTERVAL = 2.0
DEFAULT_SNOOZE_HOURS = 24
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
PROJECT_ROOT = Path(__file__).resolve().parent.parent

# Cache expensive data (gh CLI, git scans) for roughly two minutes.
CACHE_TTL_SECONDS = 120


def is_loopback(host: str) -> bool:
    """True when *host* only listens on the loopback interface."""
    return host.strip().lower() in LOOPBACK_HOSTS


def _env_int(source: Mapping[str, str], name: str, default: int, *, minimum: int, maximum: int) -> int:
    raw = (source.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValueError(f"{name} must be an integer between {minimum} and {maximum}, got {raw!r}") from exc
    if not minimum <= value <= maximum:
        raise ValueError(f"{name} must be an integer between {minimum} and {maximum}, got {value}")
    return value


def _env_float(source: Mapping[str, str], name: str, default: float, *, minimum: float, maximum: float) -> float:
    raw = (source.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError as exc:
        raise ValueError(f"{name} must be a number between {minimum} and {maximum}, got {raw!r}") from exc
    if not minimum <= value <= maximum:
        raise ValueError(f"{name} must be a number between {minimum} and {maximum}, got {value}")
    return value


def _env_text(source: Mapping[str, str], name: str, default: str, *, max_length: int) -> str:
    raw = source.get(name)
    value = default if raw is None or not raw.strip() else raw.strip()
    if len(value) > max_length:
        raise ValueError(f"{name} must be at most {max_length} characters")
    return value


def _default_opencode_bin() -> str:
    """Prefer the user-level OpenCode install, else the PATH name."""
    candidate = Path("~/.opencode/bin/opencode").expanduser()
    if candidate.is_file():
        return str(candidate)
    return "opencode"


@dataclass(frozen=True)
class Settings:
    host: str = DEFAULT_HOST
    port: int = DEFAULT_PORT
    pin: str | None = None
    studio_dir: Path = Path(DEFAULT_STUDIO_DIR).expanduser()
    data_dir: Path = Path(DEFAULT_DATA_DIR).expanduser()
    cache_ttl: int = CACHE_TTL_SECONDS
    quiet: bool = False
    # Release-stats report source (both optional; unset = not configured).
    release_repo: str = ""
    release_dir: Path | None = None
    # Optional status signals (unset = not configured).
    site_url: str = ""
    appcast_url: str = ""
    deploy_repo: str = ""
    deploy_workflow: str = ""
    # Control plane (plugins) settings.
    opencode_bin: Path = Path("opencode")
    studio_agent: str = DEFAULT_STUDIO_AGENT
    studio_model: str = DEFAULT_STUDIO_MODEL
    ask_timeout: int = DEFAULT_ASK_TIMEOUT
    wake_timeout: int = DEFAULT_WAKE_TIMEOUT
    action_timeout: int = DEFAULT_ACTION_TIMEOUT
    ask_poll_interval: float = DEFAULT_ASK_POLL_INTERVAL
    write_min_interval: float = DEFAULT_WRITE_MIN_INTERVAL
    snooze_hours: int = DEFAULT_SNOOZE_HOURS
    gh_bin: str = "gh"
    node_bin: str = "node"

    @classmethod
    def from_env(
        cls,
        env: Mapping[str, str] | None = None,
        *,
        project_root: Path | None = None,
        quiet: bool = False,
    ) -> "Settings":
        source = os.environ if env is None else env
        root = project_root or PROJECT_ROOT

        raw_host = source.get("HOST")
        host = (DEFAULT_HOST if raw_host is None else raw_host).strip()
        if not host:
            raise ValueError("HOST must not be empty")

        raw_port = (source.get("PORT") if source.get("PORT") is not None else str(DEFAULT_PORT)).strip()
        try:
            port = int(raw_port)
        except ValueError as exc:
            raise ValueError(f"PORT must be an integer between 0 and 65535, got {raw_port!r}") from exc
        if not 0 <= port <= 65535:
            raise ValueError(f"PORT must be an integer between 0 and 65535, got {port}")

        raw_pin = source.get("DASH_PIN")
        pin = raw_pin.strip() if raw_pin and raw_pin.strip() else None

        raw_studio = (source.get("STUDIO_DIR") or "").strip()
        studio_dir = Path(raw_studio).expanduser() if raw_studio else Path(DEFAULT_STUDIO_DIR).expanduser()
        raw_data = (source.get("DASH_DATA_DIR") or "").strip()
        data_dir = Path(raw_data).expanduser() if raw_data else Path(DEFAULT_DATA_DIR).expanduser()

        raw_ttl = (source.get("DASH_CACHE_TTL") or "").strip()
        cache_ttl = CACHE_TTL_SECONDS
        if raw_ttl:
            try:
                cache_ttl = int(raw_ttl)
            except ValueError as exc:
                raise ValueError(f"DASH_CACHE_TTL must be an integer number of seconds, got {raw_ttl!r}") from exc
            if cache_ttl < 0:
                raise ValueError("DASH_CACHE_TTL must not be negative")

        default_opencode = _default_opencode_bin()
        opencode_bin = Path(
            _env_text(source, "OPENCODE_BIN", default_opencode, max_length=1024)
        ).expanduser()

        raw_release_dir = (source.get("STUDIO_RELEASE_DIR") or "").strip()
        release_dir = Path(raw_release_dir).expanduser() if raw_release_dir else None

        return cls(
            host=host,
            port=port,
            pin=pin,
            studio_dir=studio_dir,
            data_dir=data_dir,
            cache_ttl=cache_ttl,
            quiet=quiet,
            release_repo=_env_text(source, "STUDIO_RELEASE_REPO", "", max_length=200),
            release_dir=release_dir,
            site_url=_env_text(source, "STUDIO_SITE_URL", "", max_length=500),
            appcast_url=_env_text(source, "STUDIO_APPCAST_URL", "", max_length=500),
            deploy_repo=_env_text(source, "STUDIO_DEPLOY_REPO", "", max_length=200),
            deploy_workflow=_env_text(source, "STUDIO_DEPLOY_WORKFLOW", "", max_length=200),
            opencode_bin=opencode_bin,
            studio_agent=_env_text(source, "STUDIO_AGENT", DEFAULT_STUDIO_AGENT, max_length=64),
            studio_model=_env_text(source, "STUDIO_MODEL", DEFAULT_STUDIO_MODEL, max_length=160),
            ask_timeout=_env_int(source, "ASK_TIMEOUT_SECONDS", DEFAULT_ASK_TIMEOUT, minimum=1, maximum=3600),
            wake_timeout=_env_int(source, "WAKE_TIMEOUT_SECONDS", DEFAULT_WAKE_TIMEOUT, minimum=1, maximum=600),
            action_timeout=_env_int(source, "ACTION_TIMEOUT_SECONDS", DEFAULT_ACTION_TIMEOUT, minimum=1, maximum=600),
            ask_poll_interval=_env_float(
                source, "ASK_POLL_INTERVAL", DEFAULT_ASK_POLL_INTERVAL, minimum=0.05, maximum=30.0
            ),
            write_min_interval=_env_float(
                source, "DASH_WRITE_MIN_INTERVAL", DEFAULT_WRITE_MIN_INTERVAL, minimum=0.0, maximum=60.0
            ),
            snooze_hours=_env_int(source, "DECISION_SNOOZE_HOURS", DEFAULT_SNOOZE_HOURS, minimum=1, maximum=168),
            gh_bin=_env_text(source, "GH_BIN", "gh", max_length=512),
            node_bin=_env_text(source, "NODE_BIN", "node", max_length=512),
        )

    @property
    def loopback_only(self) -> bool:
        return is_loopback(self.host)

    @property
    def pin_required(self) -> bool:
        """The PIN gate is enforced only when DASH_PIN is set and HOST is beyond loopback."""
        return bool(self.pin) and not self.loopback_only

    # --- release stats config ------------------------------------------------

    @property
    def release_configured(self) -> bool:
        return bool(self.release_repo and self.release_dir and self.release_dir.is_dir())

    @property
    def snapshot_path(self) -> Path:
        return self.data_dir / "release-stats.json"

    @property
    def status_last_path(self) -> Path:
        return self.data_dir / "status-last.json"

    @property
    def floor_last_path(self) -> Path:
        return self.data_dir / "floor-last.json"

    @property
    def usage_last_path(self) -> Path:
        return self.data_dir / "usage-last.json"

    @property
    def monitor_last_path(self) -> Path:
        return self.data_dir / "monitor-last.json"

    @property
    def optimizations_path(self) -> Path:
        return Path(self.studio_dir) / "work" / "metrics" / "optimizations.json"

    # --- control plane paths -------------------------------------------------

    @property
    def chat_path(self) -> Path:
        return self.data_dir / "chat.json"

    @property
    def audit_path(self) -> Path:
        return self.data_dir / "audit.jsonl"

    @property
    def settings_path(self) -> Path:
        return self.data_dir / "settings.json"

    @property
    def jobs_dir(self) -> Path:
        return self.data_dir / "jobs"

    @property
    def decisions_path(self) -> Path:
        return Path(self.studio_dir) / "work" / "decisions.md"

    @property
    def inbox_dir(self) -> Path:
        return Path(self.studio_dir) / "work" / "inbox"

    @property
    def owner_decisions_dir(self) -> Path:
        return self.inbox_dir / "owner-decisions"

    @property
    def scripts_dir(self) -> Path:
        return Path(self.studio_dir) / "scripts"

    @property
    def radar_script_path(self) -> Path:
        return self.scripts_dir / "github-radar.mjs"

    @property
    def sitrep_script_path(self) -> Path:
        return self.scripts_dir / "sitrep.mjs"

    @property
    def registry_path(self) -> Path:
        return Path(self.studio_dir) / "registry" / "projects.json"

    def startup_messages(self) -> list[str]:
        """Human-readable notices printed to stderr at startup."""
        messages: list[str] = []
        if self.pin_required:
            messages.append("PIN gate active: DASH_PIN is set and HOST is beyond loopback.")
        elif self.pin:
            messages.append("Note: DASH_PIN is set but HOST is loopback-only, so the PIN gate is not enforced.")
        elif not self.loopback_only:
            messages.append(
                f"WARNING: HOST={self.host} binds beyond loopback without DASH_PIN. "
                "Anyone who can reach this machine on that network can read the dashboard. "
                "Use only a trusted LAN/Tailscale network and set DASH_PIN (or bind 127.0.0.1)."
            )
        return messages
