"""Pure PR classification rules for the release stats report.

Titles are classified from conventional commit prefixes where present plus
explicit keyword rules. Keeping these functions pure makes them testable.
"""

from __future__ import annotations

import re
from typing import Iterable

CATEGORIES = (
    "features",
    "bug fixes",
    "security/hardening",
    "i18n/localization",
    "docs",
    "ci/release",
    "dependencies",
    "design",
    "other",
)

CONVENTIONAL_RE = re.compile(r"^\s*([A-Za-z]+)(?:\(([^)]*)\))?!?:\s*(.*)$")

BUG_KEYWORDS = (
    "does not",
    "doesn't",
    "not reopen",
    "reopen the main window",
    "stops working",
    "stopped",
    "retry",
    "stuck",
    "crash",
    "broken",
    "instead of",
    "wrong",
    "never ",
    "regression",
)


def conventional_type(title: str) -> str | None:
    """Return the conventional-commit type (lowercased) when the title has one."""
    match = CONVENTIONAL_RE.match(title.strip())
    if not match:
        return None
    kind = match.group(1).strip().lower()
    if kind in {"feat", "fix", "docs", "ci", "chore", "refactor", "build", "test", "perf", "style"}:
        return kind
    return None


def conventional_scope(title: str) -> str | None:
    match = CONVENTIONAL_RE.match(title.strip())
    if not match:
        return None
    scope = match.group(2)
    return scope.strip().lower() if scope else None


def classify_pr(title: str, author: str = "") -> str:
    """Return one category from CATEGORIES for a PR title/author pair."""
    raw = (title or "").strip()
    low = raw.lower()
    author_low = (author or "").strip().lower()
    kind = conventional_type(raw)
    scope = conventional_scope(raw) or ""

    # 1. CI / release automation / version bumps (before dependency bumps so
    #    "Bump version to 1.1.3" is a release action, not a dependency bump).
    if scope == "ci" or kind in {"ci", "build"} or any(
        kw in low
        for kw in (
            "release automation",
            "release workflow",
            "bump version",
            "release:",
        )
    ):
        return "ci/release"

    # 2. Dependencies / toolchain bumps.
    if "dependabot" in author_low or low.startswith("bump ") or low.startswith("chore(deps"):
        return "dependencies"
    if "toolchain" in low and ("upgrade" in low or "bump" in low):
        return "dependencies"

    # 3. i18n / localization (before security so "exporter hardening" stays i18n).
    if scope == "i18n" or any(
        kw in low
        for kw in (
            "i18n",
            "localiz",
            "localis",
            "translation",
            "locale",
            "string table",
        )
    ):
        return "i18n/localization"

    # 4. Security / hardening.
    if scope == "security" or any(
        kw in low
        for kw in (
            "security",
            "harden",
            "fail-closed",
            "trusted_schema",
            "path escape",
            "checksum pin",
            "vulnerab",
        )
    ):
        return "security/hardening"

    # 5. Docs.
    if scope == "docs" or kind == "docs" or low.startswith("docs:") or low.startswith("docs "):
        return "docs"

    # 6. Design (visual / UI / theme work).
    if scope == "design" or any(
        kw in low
        for kw in (
            "icon",
            "design",
            "layout",
            "palette",
            "theme",
            "typography",
        )
    ):
        return "design"

    # 7. Bug fixes.
    if is_bug_fix(raw):
        return "bug fixes"

    # 8. Features.
    if kind == "feat" or low.startswith(("add ", "new ", "implement", "introduce", "persist ")):
        return "features"

    return "other"


def is_bug_fix(title: str) -> bool:
    raw = (title or "").strip()
    low = raw.lower()
    if conventional_type(raw) == "fix":
        return True
    if re.search(r"\bfix(es|ed)?\b", low):
        return True
    if re.search(r"\bbug(s)?\b", low):
        return True
    return any(kw in low for kw in BUG_KEYWORDS)


PLATFORM_PATTERNS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("macos", ("macos", "mac ", "mac/", "mac)", "(mac", "apple", "dock", "swiftui", "macos/ios")),
    ("android", ("android", "kotlin", "compose", "gradle")),
    ("windows", ("windows", "msi", "wix")),
    ("linux", ("linux", "desktop", "appimage", ".deb", ".rpm", "ubuntu", "fedora")),
)


def platforms_for_pr(title: str) -> list[str]:
    """Platforms mentioned by a PR title (may be empty = cross-platform/general)."""
    low = " " + (title or "").strip().lower() + " "
    found: list[str] = []
    for platform, needles in PLATFORM_PATTERNS:
        if any(needle in low for needle in needles):
            found.append(platform)
    return found


def fixes_by_platform(titles: Iterable[str]) -> dict[str, int]:
    """Count bug-fix PR titles per platform bucket.

    A fix that mentions several platforms is counted under each mentioned
    platform; a fix with no platform mention counts under "general".
    """
    counts = {"macos": 0, "android": 0, "linux": 0, "windows": 0, "general": 0}
    for title in titles:
        if not is_bug_fix(title):
            continue
        platforms = platforms_for_pr(title)
        if not platforms:
            counts["general"] += 1
        else:
            for platform in platforms:
                counts[platform] += 1
    return counts
