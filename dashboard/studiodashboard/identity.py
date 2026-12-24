"""Dashboard-side identity map: agent ids -> display name, role, icon key and colour.

Lives in the dashboard only: OpenCode agent ids and manifests are never renamed.
Unknown agent ids fall back to the id itself. The Studio Master is **Ember**
(role "Studio Master"); project sessions run by the ``studio`` agent use their
session's project label (e.g. "Alpha — project session" -> "Alpha").
"""

from __future__ import annotations

import re
from typing import Any

IDENTITY_VERSION = 1

STUDIO_MASTER_NAME = "Ember"
STUDIO_MASTER_ROLE = "Studio Master"

DEFAULT_ICON = "bot"
DEFAULT_COLOUR = "#9a8f7d"

# agent id -> display identity (dashboard labels only; OpenCode agent ids unchanged).
AGENT_IDENTITIES: dict[str, dict[str, str]] = {
    "studio": {
        "name": STUDIO_MASTER_NAME,
        "role": STUDIO_MASTER_ROLE,
        "icon": "flame",
        "colour": "#ff8a4c",
    },
    "chief": {"name": "Chief", "role": "Chief", "icon": "compass", "colour": "#c792ea"},
    "engineer": {"name": "Engineer", "role": "Engineer", "icon": "wrench", "colour": "#4f8cff"},
    "webmaster": {"name": "Webmaster", "role": "Webmaster", "icon": "globe", "colour": "#3fb6a8"},
    "uiux": {"name": "UI/UX", "role": "UI/UX", "icon": "palette", "colour": "#e879a6"},
    "viz": {"name": "Viz", "role": "Viz", "icon": "bot", "colour": "#5fd4f4"},
    "reviewer": {"name": "Reviewer", "role": "Reviewer", "icon": "shield-check", "colour": "#f2a93b"},
    "radar": {"name": "Radar", "role": "Radar", "icon": "radar", "colour": "#86d9ae"},
}

# Ask chat speaker labels (server-side view of the two chat roles).
SPEAKER_IDENTITIES: dict[str, dict[str, str]] = {
    "owner": {"name": "You", "role": "Owner", "icon": "person", "colour": "#b7ac99"},
    "master": {
        "name": STUDIO_MASTER_NAME,
        "role": STUDIO_MASTER_ROLE,
        "icon": AGENT_IDENTITIES["studio"]["icon"],
        "colour": AGENT_IDENTITIES["studio"]["colour"],
    },
}

# "Alpha — project session" / "Alpha - project session" -> "Alpha".
PROJECT_SESSION_RE = re.compile(r"^(?P<label>.+?)\s*[—–-]\s*project session\b", re.IGNORECASE)


def project_label_from_title(title: Any) -> str | None:
    """Return the project label for a project-session title, else ``None``."""
    if not isinstance(title, str):
        return None
    match = PROJECT_SESSION_RE.match(title.strip())
    if not match:
        return None
    label = " ".join(match.group("label").split())
    return label[:60] if label else None


def resolve_identity(
    agent_id: Any,
    *,
    title: Any = None,
) -> dict[str, Any]:
    """Resolve a session's dashboard identity from its agent id (+ optional title).

    Returns ``{agent_id, name, role, icon, colour, identity_source}``.
    Never raises; unknown or missing agent ids fall back to the id itself.
    """
    agent = agent_id.strip() if isinstance(agent_id, str) and agent_id.strip() else ""
    base = AGENT_IDENTITIES.get(agent)
    if base is not None:
        identity: dict[str, Any] = {
            "agent_id": agent,
            "name": base["name"],
            "role": base["role"],
            "icon": base["icon"],
            "colour": base["colour"],
            "identity_source": "map",
        }
        if agent == "studio":
            label = project_label_from_title(title)
            if label:
                identity["name"] = label
                identity["project_label"] = label
                identity["identity_source"] = "project-session"
        return identity
    label = agent or "unknown"
    return {
        "agent_id": agent or None,
        "name": label[:60],
        "role": label[:60],
        "icon": DEFAULT_ICON,
        "colour": DEFAULT_COLOUR,
        "identity_source": "fallback",
    }


def speaker_identity(role: Any) -> dict[str, str]:
    """Chat speaker label for ``owner`` or ``master`` (defaults to the Master)."""
    key = "owner" if role == "owner" else "master"
    return dict(SPEAKER_IDENTITIES[key])


def speaker_identities() -> dict[str, dict[str, str]]:
    """Both chat speaker labels, keyed by internal message role."""
    return {key: dict(value) for key, value in SPEAKER_IDENTITIES.items()}


def decorate_message(message: dict[str, Any]) -> dict[str, Any]:
    """Copy a chat message adding the server-side ``speaker`` label (role unchanged)."""
    out = dict(message)
    out["speaker"] = speaker_identity(message.get("role"))
    return out
