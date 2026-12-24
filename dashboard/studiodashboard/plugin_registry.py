"""Plugin registry, manifest loader and namespaced API dispatcher."""

from __future__ import annotations

import importlib.util
import json
import re
import sys
import traceback
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .core import (
    CAPABILITY_INFO,
    VALID_CAPABILITIES,
    CapabilityDenied,
    CoreServices,
    PluginError,
    read_json,
    utc_now,
)

BUILTIN_PLUGINS_DIR = Path(__file__).resolve().parent / "plugins"
PLUGIN_ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,30}$")
ROUTE_PARAM_RE = re.compile(r"^<([a-z][a-z0-9_]*)>$")
HTTP_METHODS = frozenset({"GET", "POST"})

ROUTE_ANNOTATIONS: dict[str, str] = {
    "GET /api/health": "liveness + pin_required (open, exposes no data)",
    "POST /api/unlock": "PIN unlock -> HttpOnly cookie (404 when gate inactive)",
    "GET /api/status": "Studio status panel (core, compatibility route)",
    "GET /api/releases": "Release-stats snapshot (core, compatibility route)",
    "GET /api/releases/markdown": "Markdown report of the current snapshot",
    "POST /api/refresh": "Rebuild both panels and return cached payloads",
}

Handler = Callable[["PluginContext", "PluginRequest"], tuple[int, dict[str, Any]]]


@dataclass
class PluginManifest:
    id: str
    name: str
    description: str
    version: str
    core: bool = False
    capabilities: list[str] = field(default_factory=list)
    nav: dict[str, Any] = field(default_factory=dict)
    panes: list[dict[str, Any]] = field(default_factory=list)
    settings_schema: list[dict[str, Any]] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "description": self.description,
            "version": self.version,
            "core": self.core,
            "capabilities": list(self.capabilities),
            "nav": dict(self.nav),
            "panes": [dict(p) for p in self.panes],
            "settings_schema": [dict(s) if isinstance(s, dict) else s for s in self.settings_schema],
        }


@dataclass
class PluginRequest:
    method: str
    path: str
    params: dict[str, str]
    query: dict[str, list[str]]
    body: dict[str, Any]
    ip: str

    def query_one(self, key: str, default: str | None = None) -> str | None:
        values = self.query.get(key)
        return values[0] if values else default


@dataclass
class RegisteredRoute:
    plugin_id: str
    method: str
    pattern: str
    regex: re.Pattern[str]
    capability: str
    handler: Handler
    full_path: str


class PluginContext:
    """What a plugin backend receives at registration time."""

    def __init__(self, manifest: PluginManifest, services: CoreServices, registry: "PluginRegistry", plugin_dir: Path) -> None:
        self.manifest = manifest
        self.services = services
        self.registry = registry
        self.plugin_dir = plugin_dir
        self.settings_store = services.settings_store
        self.audit = services.audit
        self._routes: list[tuple[str, str, str, Handler]] = []

    @property
    def plugin_id(self) -> str:
        return self.manifest.id

    @property
    def settings(self):
        return self.services.settings

    def add_route(self, method: str, pattern: str, handler: Handler, *, capability: str = "read") -> None:
        method = method.upper()
        if method not in HTTP_METHODS:
            raise ValueError(f"unsupported method {method!r}")
        if capability not in VALID_CAPABILITIES:
            raise ValueError(f"unknown capability {capability!r}")
        cleaned = pattern.strip("/")
        self._routes.append((method, cleaned, capability, handler))

    def require(self, capability: str) -> None:
        if capability not in VALID_CAPABILITIES:
            raise ValueError(f"unknown capability {capability!r}")
        if capability not in self.manifest.capabilities:
            raise CapabilityDenied(self.plugin_id, capability)

    @property
    def routes(self) -> list[tuple[str, str, str, Handler]]:
        return list(self._routes)


@dataclass
class LoadedPlugin:
    manifest: PluginManifest
    directory: Path
    context: PluginContext


def compile_pattern(plugin_id: str, pattern: str) -> tuple[re.Pattern[str], str]:
    parts: list[str] = []
    for segment in [s for s in pattern.split("/") if s != ""]:
        match = ROUTE_PARAM_RE.match(segment)
        if match:
            parts.append(f"(?P<{match.group(1)}>[^/]+)")
        else:
            parts.append(re.escape(segment))
    base = f"/api/plugins/{re.escape(plugin_id)}"
    suffix = ("/" + "/".join(parts)) if parts else ""
    full_path = f"/api/plugins/{plugin_id}" + ("/" + "/".join([s if not ROUTE_PARAM_RE.match(s) else "<" + s[1:] for s in pattern.split("/") if s]) if pattern else "")
    return re.compile(f"^{base}{suffix}$"), full_path


def _validate_manifest(raw: Any, directory: Path) -> PluginManifest:
    if not isinstance(raw, dict):
        raise ValueError("plugin.json must be a JSON object")
    plugin_id = raw.get("id")
    if not isinstance(plugin_id, str) or not PLUGIN_ID_RE.match(plugin_id):
        raise ValueError("manifest id must be a lowercase slug (a-z, 0-9, -), 2-31 chars")
    if plugin_id != directory.name:
        raise ValueError(f"manifest id {plugin_id!r} does not match directory name {directory.name!r}")
    name = raw.get("name")
    if not isinstance(name, str) or not name.strip() or len(name) > 80:
        raise ValueError("manifest name must be a non-empty string (<=80 chars)")
    description = raw.get("description")
    if not isinstance(description, str) or not description.strip() or len(description) > 300:
        raise ValueError("manifest description must be a non-empty string (<=300 chars)")
    version = raw.get("version")
    if not isinstance(version, str) or not version.strip() or len(version) > 20:
        raise ValueError("manifest version must be a non-empty string (<=20 chars)")
    core = raw.get("core", False)
    if not isinstance(core, bool):
        raise ValueError("manifest core must be a boolean")
    capabilities = raw.get("capabilities", [])
    if not isinstance(capabilities, list) or not all(isinstance(c, str) for c in capabilities):
        raise ValueError("manifest capabilities must be a list of strings")
    unknown = [c for c in capabilities if c not in VALID_CAPABILITIES]
    if unknown:
        raise ValueError(f"unknown capabilities: {', '.join(sorted(unknown))}")
    nav = raw.get("nav", {})
    if not isinstance(nav, dict):
        raise ValueError("manifest nav must be an object")
    panes = raw.get("panes", [])
    if not isinstance(panes, list) or not all(isinstance(p, dict) for p in panes):
        raise ValueError("manifest panes must be a list of objects")
    settings_schema = raw.get("settings_schema", [])
    if not isinstance(settings_schema, list):
        raise ValueError("manifest settings_schema must be a list")
    return PluginManifest(
        id=plugin_id,
        name=name.strip(),
        description=description.strip(),
        version=version.strip(),
        core=core,
        capabilities=list(dict.fromkeys(capabilities)),
        nav=dict(nav),
        panes=[dict(p) for p in panes],
        settings_schema=list(settings_schema),
    )


class PluginRegistry:
    """Discovers built-in plugins, loads their backends and dispatches namespaced API routes."""

    def __init__(self, services: CoreServices, plugin_dirs: list[Path] | None = None) -> None:
        self.services = services
        self.plugin_dirs = list(plugin_dirs) if plugin_dirs else [BUILTIN_PLUGINS_DIR]
        self.plugins: dict[str, LoadedPlugin] = {}
        self.routes: list[RegisteredRoute] = []
        self.load_errors: list[str] = []
        self.loaded = False

    # --- discovery ---------------------------------------------------------

    def load(self) -> "PluginRegistry":
        self.plugins = {}
        self.routes = []
        self.load_errors = []
        for base in self.plugin_dirs:
            base = Path(base)
            if not base.is_dir():
                self.load_errors.append(f"plugin directory not found: {base}")
                continue
            for directory in sorted(p for p in base.iterdir() if p.is_dir() and not p.name.startswith((".", "_"))):
                manifest_path = directory / "plugin.json"
                if not manifest_path.is_file():
                    continue
                try:
                    raw = json.loads(manifest_path.read_text(encoding="utf-8"))
                    manifest = _validate_manifest(raw, directory)
                except (OSError, json.JSONDecodeError, ValueError) as exc:
                    self.load_errors.append(f"{directory.name}: invalid manifest: {exc}")
                    continue
                if manifest.id in self.plugins:
                    self.load_errors.append(f"{directory.name}: duplicate plugin id {manifest.id!r}")
                    continue
                context = PluginContext(manifest, self.services, self, directory)
                backend = directory / "backend.py"
                if backend.is_file():
                    try:
                        self._load_backend(backend, context)
                    except Exception as exc:  # noqa: BLE001 - record load error, keep other plugins
                        self.load_errors.append(f"{manifest.id}: backend failed to load: {exc}")
                        continue
                loaded = LoadedPlugin(manifest=manifest, directory=directory, context=context)
                self.plugins[manifest.id] = loaded
                for method, pattern, capability, handler in context.routes:
                    regex, full_path = compile_pattern(manifest.id, pattern)
                    self.routes.append(
                        RegisteredRoute(
                            plugin_id=manifest.id,
                            method=method,
                            pattern=pattern,
                            regex=regex,
                            capability=capability,
                            handler=handler,
                            full_path=full_path,
                        )
                    )
        self.services.plugin_flags = {pid: p.manifest.core for pid, p in self.plugins.items()}
        self.loaded = True
        return self

    def _load_backend(self, path: Path, context: PluginContext) -> None:
        module_name = f"studiodashboard_plugin_{context.manifest.id}"
        spec = importlib.util.spec_from_file_location(module_name, path)
        if spec is None or spec.loader is None:
            raise RuntimeError("could not create module spec")
        module = importlib.util.module_from_spec(spec)
        sys.modules[module_name] = module
        spec.loader.exec_module(module)
        register = getattr(module, "register", None)
        if not callable(register):
            raise RuntimeError("backend.py must define register(ctx)")
        register(context)

    # --- state -------------------------------------------------------------

    def is_enabled(self, plugin_id: str) -> bool:
        loaded = self.plugins.get(plugin_id)
        if loaded is None:
            return False
        return self.services.settings_store.plugin_enabled(plugin_id, core=loaded.manifest.core)

    def known_plugin_flags(self) -> dict[str, bool]:
        return {pid: p.manifest.core for pid, p in self.plugins.items()}

    def static_dir(self, plugin_id: str) -> Path | None:
        loaded = self.plugins.get(plugin_id)
        if loaded is None:
            return None
        static = loaded.directory / "static"
        return static if static.is_dir() else None

    def static_file(self, plugin_id: str, relpath: str) -> Path | None:
        if not self.is_enabled(plugin_id):
            return None
        static = self.static_dir(plugin_id)
        if static is None:
            return None
        if "\x00" in relpath or "\\" in relpath or relpath.startswith("/"):
            return None
        cleaned = relpath.strip("/")
        if not cleaned:
            return None
        try:
            base = static.resolve()
            candidate = (static / cleaned).resolve()
        except OSError:
            return None
        if not candidate.is_relative_to(base) or not candidate.is_file():
            return None
        return candidate

    # --- info --------------------------------------------------------------

    def plugins_info(self) -> dict[str, Any]:
        plugins: list[dict[str, Any]] = []
        for plugin_id in sorted(self.plugins):
            loaded = self.plugins[plugin_id]
            static = self.static_dir(plugin_id)
            entry = loaded.manifest.to_dict()
            entry["enabled"] = self.is_enabled(plugin_id)
            entry["source"] = "builtin"
            entry["routes"] = [
                {"method": r.method, "path": r.full_path, "capability": r.capability}
                for r in sorted(self.routes, key=lambda r: (r.full_path, r.method))
                if r.plugin_id == plugin_id
            ]
            entry["static_base"] = f"/plugins/{plugin_id}/" if static is not None else None
            plugins.append(entry)
        capabilities = []
        for name, description in CAPABILITY_INFO.items():
            holders = sorted(pid for pid, p in self.plugins.items() if name in p.manifest.capabilities)
            capabilities.append({"name": name, "description": description, "plugins": holders})
        core_routes = []
        for key, description in ROUTE_ANNOTATIONS.items():
            method, _, path = key.partition(" ")
            core_routes.append(
                {
                    "method": method,
                    "path": path,
                    "description": description,
                    "pin_gated": path not in {"/api/health", "/api/unlock"},
                }
            )
        core_routes.append(
            {
                "method": "GET",
                "path": "/api/plugins",
                "description": "Plugin registry: manifests, enabled state, mounted routes, capabilities",
                "pin_gated": True,
            }
        )
        return {
            "generated_at": utc_now(),
            "plugins": plugins,
            "capabilities": capabilities,
            "core_routes": core_routes,
            "load_errors": list(self.load_errors),
        }

    # --- dispatch ----------------------------------------------------------

    def match(self, method: str, path: str) -> tuple[RegisteredRoute, dict[str, str]] | None:
        method = method.upper()
        for route in self.routes:
            if route.method != method:
                continue
            match = route.regex.match(path)
            if match:
                return route, {k: v for k, v in match.groupdict().items()}
        return None

    def dispatch(
        self,
        method: str,
        path: str,
        *,
        query: dict[str, list[str]] | None = None,
        body: dict[str, Any] | None = None,
        ip: str = "unknown",
    ) -> tuple[int, dict[str, Any]]:
        matched = self.match(method, path)
        if matched is None:
            # Distinguish known-plugin-wrong-route vs unknown route the same way: JSON 404.
            return 404, {"error": "not_found"}
        route, params = matched
        loaded = self.plugins.get(route.plugin_id)
        if loaded is None:
            return 404, {"error": "not_found"}
        if not self.is_enabled(route.plugin_id):
            return 404, {"error": "plugin_disabled", "plugin": route.plugin_id}
        if route.capability not in loaded.manifest.capabilities:
            return 403, {
                "error": "capability_denied",
                "plugin": route.plugin_id,
                "capability": route.capability,
            }
        request = PluginRequest(
            method=route.method,
            path=path,
            params=params,
            query=query or {},
            body=body if isinstance(body, dict) else {},
            ip=ip or "unknown",
        )
        try:
            status, payload = route.handler(loaded.context, request)
            return int(status), payload if isinstance(payload, dict) else {"data": payload}
        except PluginError as exc:
            return exc.status, exc.payload
        except CapabilityDenied as exc:  # pragma: no cover - subclass of PluginError, kept for clarity
            return exc.status, exc.payload
        except Exception:  # noqa: BLE001 - never leak tracebacks over HTTP
            if not self.services.quiet:
                traceback.print_exc(file=sys.stderr)
            return 500, {"error": "internal_error"}
