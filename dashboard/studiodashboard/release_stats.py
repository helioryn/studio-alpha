"""Build the release-stats snapshot from read-only git + gh + notes.

Nothing here invents numbers: each source is read independently, failures are
recorded under ``sources`` and the affected fields stay ``None``/empty with an
error message instead of a guessed value.
"""

from __future__ import annotations

import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import unquote

from . import cadence, classify, github
from .config import Settings

# Source-code extensions counted for release code stats (docs, data, and lockfiles excluded).
CODE_EXTENSIONS = (
    ".py", ".pyi",
    ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx",
    ".swift", ".kt", ".kts", ".java", ".scala",
    ".rs", ".go", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs",
    ".rb", ".php", ".lua", ".dart", ".ex", ".exs",
    ".sh", ".bash", ".zsh",
    ".sql", ".html", ".css", ".scss", ".vue", ".svelte",
)
LOCKFILE_NAMES = frozenset({"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "go.sum", "poetry.lock"})
APP_TAG_RE = re.compile(r"^v(\d+\.\d+\.\d+)$")


class GitError(RuntimeError):
    pass


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def run_git(repo_dir: Path, args: list[str], timeout: int = 30) -> str:
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo_dir), *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError as exc:
        raise GitError("git not found on PATH") from exc
    except subprocess.TimeoutExpired as exc:
        raise GitError(f"git {' '.join(args[:2])} timed out after {timeout}s") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip().splitlines()
        raise GitError(detail[0] if detail else f"git exited {proc.returncode}")
    return proc.stdout


def current_ref(repo_dir: Path) -> str:
    for candidate in ("main", "HEAD"):
        try:
            run_git(repo_dir, ["rev-parse", "--verify", "--quiet", candidate])
            return candidate
        except GitError:
            continue
    raise GitError("no main or HEAD ref in release checkout")


def git_tags(repo_dir: Path) -> list[dict[str, str]]:
    out = run_git(
        repo_dir,
        [
            "for-each-ref",
            "refs/tags",
            "--format=%(refname:short)%09%(creatordate:iso-strict)",
            "--sort=creatordate",
        ],
    )
    tags: list[dict[str, str]] = []
    for line in out.splitlines():
        if not line.strip():
            continue
        tag, _, moment = line.partition("\t")
        tags.append({"tag": tag.strip(), "time": moment.strip()})
    return tags


def code_stats(repo_dir: Path, rev: str) -> dict[str, Any]:
    """Count source files, lines, and per-extension files at *rev* (no lockfiles)."""
    files = []
    for path in run_git(repo_dir, ["ls-tree", "-r", "--name-only", rev]).splitlines():
        name = path.rsplit("/", 1)[-1]
        if name in LOCKFILE_NAMES:
            continue
        if path.endswith(CODE_EXTENSIONS):
            files.append(path)
    by_extension: dict[str, int] = {}
    for path in files:
        ext = "." + path.rsplit(".", 1)[-1].lower()
        by_extension[ext] = by_extension.get(ext, 0) + 1
    lines = 0
    for path in files:
        blob = subprocess.run(
            ["git", "-C", str(repo_dir), "show", f"{rev}:{path}"],
            capture_output=True,
            timeout=30,
            check=False,
        )
        if blob.returncode == 0:
            lines += blob.stdout.count(b"\n")
    return {
        "ref": rev,
        "files": len(files),
        "lines": lines,
        "by_extension": dict(sorted(by_extension.items(), key=lambda kv: (-kv[1], kv[0]))),
    }


def read_file_at(repo_dir: Path, rev: str, path: str) -> str:
    return run_git(repo_dir, ["show", f"{rev}:{path}"])


def diff_shortstat(repo_dir: Path, base: str, head: str) -> dict[str, Any]:
    out = run_git(repo_dir, ["diff", "--shortstat", base, head]).strip()
    files = re.search(r"(\d+) files? changed", out)
    insertions = re.search(r"(\d+) insertions?\(\+\)", out)
    deletions = re.search(r"(\d+) deletions?\(-\)", out)
    return {
        "base": base,
        "head": head,
        "files_changed": int(files.group(1)) if files else 0,
        "insertions": int(insertions.group(1)) if insertions else 0,
        "deletions": int(deletions.group(1)) if deletions else 0,
        "raw": out,
    }


def parse_platform_badges(readme: str) -> list[str]:
    """Parse a shields.io-style ``platforms-a | b-lightgrey`` badge, when present."""
    match = re.search(r"platforms-([^-\]]+)-lightgrey", readme)
    if not match:
        return []
    raw = unquote(match.group(1))
    return [part.strip() for part in raw.split("|") if part.strip()]


def parse_readme(readme: str) -> dict[str, Any]:
    """Extract generic README facts at a given revision.

    Parsed metrics (all heuristic, never invented):

    * ``intro`` — first plain prose line.
    * ``platforms`` — shields.io platform badge values, when present.
    * ``sections`` — all H2 heading titles.
    * ``features`` — bold-led cells (``**Name** — detail``) from markdown tables
      under a "What you can do" / "Features" / "Highlights" heading.
    * ``word_count`` — whitespace-delimited word count.
    """
    sections: list[str] = []
    for line in readme.splitlines():
        heading = re.match(r"^##\s+(.+?)\s*$", line.strip())
        if heading:
            sections.append(heading.group(1))

    features: list[dict[str, str]] = []
    in_features = False
    for line in readme.splitlines():
        stripped = line.strip()
        if re.match(r"^##\s+(what you can do|features?|highlights?)\b", stripped, re.IGNORECASE):
            in_features = True
            continue
        if in_features and re.match(r"^##\s+", stripped):
            in_features = False
        if not in_features or not stripped.startswith("|"):
            continue
        cells = [c.strip() for c in stripped.strip("|").split("|")]
        if all(re.fullmatch(r":?-{2,}:?", c or "") for c in cells):
            continue
        for cell in cells:
            if not cell or not cell.startswith("**"):
                continue
            bold = re.match(r"\*\*(.+?)\*\*\s*(?:[—–:-]+\s*)?(.*)", cell)
            if not bold:
                continue
            name = bold.group(1).strip()
            detail = bold.group(2).strip()
            if name and all(f["name"].lower() != name.lower() for f in features):
                features.append({"name": name, "detail": detail})

    intro = None
    for line in readme.splitlines():
        stripped_intro = line.strip()
        if stripped_intro and not stripped_intro.startswith(("#", "!", "[", "<", "|", "-")) and not stripped_intro.startswith("```"):
            intro = re.sub(r"\s+", " ", stripped_intro).strip()
            break

    return {
        "intro": intro,
        "platforms": parse_platform_badges(readme),
        "sections": sections,
        "features": features,
        "word_count": len(readme.split()),
    }


def _strip_markdown(text: str) -> str:
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
    text = text.replace("**", "").replace("`", "")
    text = text.replace("*", "")
    return re.sub(r"\s+", " ", text).strip()


def _truncate(text: str, limit: int = 180) -> str:
    if len(text) <= limit:
        return text
    cut = text[: limit - 1].rsplit(" ", 1)[0]
    return cut + "…"


def headline_from_notes(text: str) -> str | None:
    """First bold-led bullet from a Studio release-notes markdown file."""
    for line in text.splitlines():
        match = re.match(r"^\s*-\s+(.+)$", line)
        if not match:
            continue
        bullet = _strip_markdown(match.group(1))
        if bullet:
            return _truncate(bullet)
    return None


def headline_from_release_body(body: str | None) -> str | None:
    if not body:
        return None
    lines = body.splitlines()

    def is_new_or_fix_heading(line: str) -> bool:
        low = line.strip().lower()
        if not low:
            return False
        headingish = low.startswith("#") or low.endswith(":")
        return headingish and any(word in low for word in ("new", "fixed", "fixes", "what's fixed"))

    # Prefer the first bullet under a "New"/"Fixes" heading when one exists.
    for i, line in enumerate(lines):
        if not is_new_or_fix_heading(line):
            continue
        for follow in lines[i + 1 :]:
            match = re.match(r"^\s*-\s+(.+)$", follow)
            if match:
                cleaned = _strip_markdown(match.group(1))
                if cleaned:
                    return _truncate(cleaned)
            elif follow.strip().startswith("#"):
                break
    # Otherwise use the first meaningful prose line.
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or stripped.startswith("**Full Changelog"):
            continue
        if stripped.startswith("- "):
            continue
        cleaned = _strip_markdown(stripped)
        if cleaned:
            return _truncate(cleaned)
    for line in lines:
        match = re.match(r"^\s*-\s+(.+)$", line)
        if match:
            cleaned = _strip_markdown(match.group(1))
            if cleaned:
                return _truncate(cleaned)
    return None


def load_studio_notes(studio_dir: Path, tag: str) -> str | None:
    version = tag[1:] if tag.startswith("v") else tag
    candidate = Path(studio_dir) / "work" / "releases" / f"notes-{version}.md"
    if not candidate.is_file():
        return None
    try:
        return candidate.read_text(encoding="utf-8")
    except OSError:
        return None


def normalize_author(author: str | None) -> str:
    value = (author or "").strip()
    if "dependabot" in value.lower():
        return "dependabot"
    return value


def enrich_pr(pr: dict[str, Any]) -> dict[str, Any]:
    enriched = dict(pr)
    raw_author = pr.get("author", "")
    enriched["category"] = classify.classify_pr(pr.get("title", ""), raw_author)
    enriched["platforms"] = classify.platforms_for_pr(pr.get("title", ""))
    enriched["is_bug_fix"] = classify.is_bug_fix(pr.get("title", ""))
    enriched["author"] = normalize_author(raw_author)
    return enriched


def count_by(items: list[dict[str, Any]], key: str) -> dict[str, int]:
    counts: dict[str, int] = {}
    for item in items:
        value = item.get(key) or "unknown"
        counts[value] = counts.get(value, 0) + 1
    return dict(sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])))


def category_breakdown(prs: list[dict[str, Any]]) -> dict[str, int]:
    counts = {name: 0 for name in classify.CATEGORIES}
    for pr in prs:
        cat = pr.get("category") or "other"
        counts[cat] = counts.get(cat, 0) + 1
    return {k: v for k, v in counts.items() if v > 0}


def summarize_issues(issues: list[dict[str, Any]]) -> dict[str, Any]:
    def has_label(issue: dict[str, Any], label: str) -> bool:
        return any(lbl.lower() == label for lbl in issue.get("labels", []))

    total = len(issues)
    opened = sum(1 for i in issues if i.get("state") == "OPEN")
    closed = sum(1 for i in issues if i.get("state") == "CLOSED")
    bug_total = sum(1 for i in issues if has_label(i, "bug"))
    enhancement_total = sum(1 for i in issues if has_label(i, "enhancement"))
    return {
        "total": total,
        "open": opened,
        "closed": closed,
        "by_label": {
            "bug": bug_total,
            "enhancement": enhancement_total,
        },
        "bug_open": sum(1 for i in issues if has_label(i, "bug") and i.get("state") == "OPEN"),
        "bug_closed": sum(1 for i in issues if has_label(i, "bug") and i.get("state") == "CLOSED"),
        "enhancement_open": sum(1 for i in issues if has_label(i, "enhancement") and i.get("state") == "OPEN"),
        "enhancement_closed": sum(1 for i in issues if has_label(i, "enhancement") and i.get("state") == "CLOSED"),
        "items": issues,
    }


def _empty_snapshot(snapshot: dict[str, Any], *, status: str, error: str | None = None) -> dict[str, Any]:
    snapshot.update(
        {
            "status": status,
            "error": error,
            "releases": {"app": [], "other_tags": [], "cadence": cadence.compute_cadence([], [])},
            "initial_tag": None,
            "initial_release": {},
            "growth": {"diff_since_initial": None},
            "current": {},
            "since_first_release": {
                "since": None, "merged_pr_count": 0, "by_category": {}, "by_author": {},
                "external_contributors": [], "prs": [],
            },
            "bugs": {"fix_prs_total": 0, "fixes_by_platform": classify.fixes_by_platform([]), "fix_prs": [], "issues": None},
            "since_latest": {"latest_tag": None, "latest_at": None, "as_of": snapshot.get("generated_at"), "count": 0, "by_category": {}, "prs": []},
            "next_release": {"after_tag": None, "after_at": None, "label": "Since latest release"},
        }
    )
    return snapshot


def build_snapshot(settings: Settings) -> dict[str, Any]:
    """Build the full release-stats snapshot (read-only).

    Release source is configured with STUDIO_RELEASE_REPO (owner/name) and
    STUDIO_RELEASE_DIR (a local git checkout). When either is unset the snapshot
    reports ``status: "not_configured"`` honestly instead of guessing.
    """
    sources: dict[str, dict[str, Any]] = {}
    repo = (settings.release_repo or "").strip()
    release_dir = settings.release_dir
    studio_dir = Path(settings.studio_dir)

    snapshot: dict[str, Any] = {
        "generated_at": utc_now(),
        "repo": repo or None,
        "initial_tag": None,
        "sources": sources,
    }
    if not repo or not release_dir or not Path(release_dir).is_dir():
        reason = "release source is not configured (set STUDIO_RELEASE_REPO and STUDIO_RELEASE_DIR)"
        return _empty_snapshot(snapshot, status="not_configured", error=reason)
    repo_dir = Path(release_dir)

    def record(name: str, ok: bool, error: str | None = None) -> None:
        sources[name] = {"status": "ok" if ok else "unavailable", "error": error}

    # --- git tags -----------------------------------------------------------
    app_tags: list[dict[str, str]] = []
    other_tags: list[dict[str, str]] = []
    try:
        tags = git_tags(repo_dir)
        for entry in tags:
            if APP_TAG_RE.match(entry["tag"]):
                app_tags.append(entry)
            else:
                other_tags.append(entry)
        if app_tags:
            snapshot["initial_tag"] = app_tags[0]["tag"]
        record("git_tags", True)
    except Exception as exc:  # noqa: BLE001
        record("git_tags", False, str(exc))

    # --- gh merges / issues / releases -------------------------------------
    raw_prs: list[dict[str, Any]] = []
    try:
        merged = github.list_merged_prs(repo)
        raw_prs = [enrich_pr(pr) for pr in merged if pr.get("merged_at")]
        record("gh_prs", True)
    except Exception as exc:  # noqa: BLE001
        record("gh_prs", False, str(exc))

    issues: list[dict[str, Any]] = []
    try:
        issues = github.list_issues(repo)
        record("gh_issues", True)
    except Exception as exc:  # noqa: BLE001
        record("gh_issues", False, str(exc))

    gh_releases: list[dict[str, Any]] = []
    try:
        gh_releases = github.release_list(repo)
        record("gh_releases", True)
    except Exception as exc:  # noqa: BLE001
        record("gh_releases", False, str(exc))

    release_by_tag = {r.get("tagName"): r for r in gh_releases if r.get("tagName")}

    # --- releases + cadence ------------------------------------------------
    cadence_data = cadence.compute_cadence(app_tags, raw_prs)
    snapshot["releases"] = {
        "app": [],
        "other_tags": other_tags,
        "cadence": cadence_data,
    }
    prs_by_number = {pr.get("number"): pr for pr in raw_prs}

    if app_tags:
        for index, entry in enumerate(app_tags):
            tag = entry["tag"]
            gh_rel = release_by_tag.get(tag) or {}
            window = cadence_data["pr_windows"][index] if index < len(cadence_data["pr_windows"]) else {}
            window_prs = [prs_by_number[n] for n in window.get("pr_numbers", []) if n in prs_by_number]
            headline = None
            source = None
            notes = load_studio_notes(studio_dir, tag)
            if notes:
                headline = headline_from_notes(notes)
                source = "studio_notes" if headline else None
            if not headline:
                headline = headline_from_release_body(gh_rel.get("body"))
                source = "release_body" if headline else None
            if not headline and window_prs:
                headline = _truncate(_strip_markdown(window_prs[0].get("title", "")))
                source = "pr_title"
            snapshot["releases"]["app"].append(
                {
                    "tag": tag,
                    "version": tag[1:],
                    "time": entry["time"],
                    "published_at": gh_rel.get("publishedAt"),
                    "name": gh_rel.get("name"),
                    "prerelease": bool(gh_rel.get("isPrerelease")),
                    "url": gh_rel.get("url"),
                    "headline": headline,
                    "headline_source": source,
                    "prs_merged": window.get("prs_merged", 0) if index > 0 else None,
                    "pr_numbers": window.get("pr_numbers", []) if index > 0 else [],
                }
            )

    # --- initial release (earliest app tag) ---------------------------------
    initial: dict[str, Any] = {}
    initial_time = None
    if app_tags:
        first = app_tags[0]
        initial_time = cadence.parse_time(first["time"])
        initial["tag"] = first["tag"]
        initial["time"] = first["time"]
        try:
            initial_readme = parse_readme(read_file_at(repo_dir, first["tag"], "README.md"))
            initial["readme"] = initial_readme
            record("readme_initial", True, None)
        except Exception as exc:  # noqa: BLE001
            initial["readme"] = None
            record("readme_initial", False, str(exc))
        try:
            initial["code"] = code_stats(repo_dir, first["tag"])
            record("code_initial", True, None)
        except Exception as exc:  # noqa: BLE001
            initial["code"] = None
            record("code_initial", False, str(exc))
    snapshot["initial_release"] = initial

    # --- current main facts + growth ---------------------------------------
    current: dict[str, Any] = {}
    try:
        head_ref = current_ref(repo_dir)
        current["ref"] = head_ref
        current["readme"] = parse_readme(read_file_at(repo_dir, head_ref, "README.md"))
        current["code"] = code_stats(repo_dir, head_ref)
        record("current_main", True, None)
    except Exception as exc:  # noqa: BLE001
        current["error"] = str(exc)
        record("current_main", False, str(exc))

    growth: dict[str, Any] = {"diff_since_initial": None}
    initial_readme = initial.get("readme") if isinstance(initial.get("readme"), dict) else None
    current_readme = current.get("readme") if isinstance(current.get("readme"), dict) else None
    initial_code = initial.get("code")
    current_code = current.get("code")
    if initial_code and current_code:
        growth["initial_code"] = initial_code
        growth["current_code"] = current_code
        if initial_code.get("lines"):
            growth["lines_multiple"] = round(current_code["lines"] / initial_code["lines"], 2)
    if initial_time is not None and current.get("ref") and initial.get("tag"):
        try:
            growth["diff_since_initial"] = diff_shortstat(repo_dir, initial["tag"], current["ref"])
            record("git_diff", True, None)
        except Exception as exc:  # noqa: BLE001
            record("git_diff", False, str(exc))
    if initial_readme and current_readme:
        initial_words = initial_readme.get("word_count")
        current_words = current_readme.get("word_count")
        growth["readme_words"] = {
            "initial": initial_words,
            "current": current_words,
            "delta": (current_words - initial_words) if isinstance(initial_words, int) and isinstance(current_words, int) else None,
        }
        growth["platforms"] = {
            "initial": initial_readme.get("platforms", []),
            "current": current_readme.get("platforms", []),
        }
    snapshot["growth"] = growth
    snapshot["current"] = current

    # --- since first release ------------------------------------------------
    since_first = [pr for pr in raw_prs if initial_time and (cadence.parse_time(pr.get("merged_at")) or initial_time) > initial_time]
    since_first.sort(key=lambda p: cadence.parse_time(p.get("merged_at")))
    authors = count_by(since_first, "author")
    repo_owner = (snapshot.get("repo") or "").split("/")[0]
    external = [pr for pr in since_first if pr.get("author") not in {repo_owner, "dependabot", ""}]
    snapshot["since_first_release"] = {
        "since": initial.get("time"),
        "merged_pr_count": len(since_first),
        "by_category": category_breakdown(since_first),
        "by_author": authors,
        "external_contributors": [
            {
                "number": pr.get("number"),
                "author": pr.get("author"),
                "title": pr.get("title"),
                "merged_at": pr.get("merged_at"),
                "url": pr.get("url"),
            }
            for pr in external
        ],
        "prs": [
            {
                "number": pr.get("number"),
                "title": pr.get("title"),
                "author": pr.get("author"),
                "merged_at": pr.get("merged_at"),
                "category": pr.get("category"),
                "platforms": pr.get("platforms"),
                "is_bug_fix": pr.get("is_bug_fix"),
                "url": pr.get("url"),
            }
            for pr in since_first
        ],
    }

    # --- bugs ---------------------------------------------------------------
    fix_titles = [pr["title"] for pr in raw_prs if pr.get("is_bug_fix")]
    snapshot["bugs"] = {
        "fix_prs_total": len(fix_titles),
        "fixes_by_platform": classify.fixes_by_platform(fix_titles),
        "fix_prs": [
            {
                "number": pr.get("number"),
                "title": pr.get("title"),
                "platforms": pr.get("platforms"),
                "merged_at": pr.get("merged_at"),
            }
            for pr in raw_prs
            if pr.get("is_bug_fix")
        ],
        "issues": summarize_issues(issues) if sources["gh_issues"]["status"] == "ok" else None,
    }

    # --- since latest release → next release --------------------------------
    since_latest_prs = cadence_data["since_latest"]["prs"]
    latest_tag = cadence_data.get("latest_tag")
    latest_time = cadence.parse_time(cadence_data.get("latest_at"))
    snapshot["since_latest"] = {
        "latest_tag": latest_tag,
        "latest_at": cadence_data.get("latest_at"),
        "as_of": snapshot["generated_at"],
        "count": len(since_latest_prs),
        "by_category": category_breakdown(since_latest_prs),
        "prs": [
            {
                "number": pr.get("number"),
                "title": pr.get("title"),
                "author": pr.get("author"),
                "merged_at": pr.get("merged_at"),
                "category": pr.get("category"),
                "is_bug_fix": pr.get("is_bug_fix"),
                "url": pr.get("url"),
            }
            for pr in since_latest_prs
        ],
    }
    # "Next release" window label (not a real release, just the running bucket).
    snapshot["next_release"] = {
        "after_tag": latest_tag,
        "after_at": cadence.iso_utc(latest_time) if latest_time else None,
        "label": f"Since {latest_tag}" if latest_tag else "Since latest release",
    }

    # Overall status.
    statuses = [s["status"] for s in sources.values()]
    if all(s == "unavailable" for s in statuses):
        snapshot["status"] = "unavailable"
    elif any(s == "unavailable" for s in statuses):
        snapshot["status"] = "partial"
    else:
        snapshot["status"] = "ok"
    return snapshot
