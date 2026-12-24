"""Parse the Studio ledger markdown (read-only) into structured rows."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

LINK_RE = re.compile(r"\[([^\]]+)\]\(([^)]+)\)")
BOLD_RE = re.compile(r"\*\*([^*]+)\*\*")


def clean_cell(value: str) -> str:
    """Strip markdown links/bold markers lightly while keeping readable text."""
    text = value.strip()
    text = LINK_RE.sub(lambda m: m.group(1), text)
    text = BOLD_RE.sub(lambda m: m.group(1), text)
    text = text.replace("`", "")
    return re.sub(r"\s+", " ", text).strip()


def split_row(line: str) -> list[str]:
    """Split a markdown table row on unescaped pipes."""
    body = line.strip()
    if body.startswith("|"):
        body = body[1:]
    if body.endswith("|"):
        body = body[:-1]
    cells: list[str] = []
    current = []
    escaped = False
    for ch in body:
        if escaped:
            current.append(ch)
            escaped = False
        elif ch == "\\":
            escaped = True
        elif ch == "|":
            cells.append("".join(current).strip())
            current = []
        else:
            current.append(ch)
    cells.append("".join(current).strip())
    return cells


def is_separator_row(cells: list[str]) -> bool:
    return bool(cells) and all(re.fullmatch(r":?-{2,}:?", c.strip() or "") for c in cells)


def section_lines(markdown: str, heading: str) -> list[str]:
    """Return lines under a ``## <heading>`` section (case-insensitive) until the next H2."""
    lines = markdown.splitlines()
    start = None
    for i, line in enumerate(lines):
        if re.match(r"^##\s+", line) and line[2:].strip().lower() == heading.strip().lower():
            start = i + 1
            break
    if start is None:
        return []
    result: list[str] = []
    for line in lines[start:]:
        if re.match(r"^##\s+", line):
            break
        result.append(line)
    return result


def parse_table(lines: list[str]) -> list[dict[str, str]]:
    """Parse the first markdown table in *lines* into dict rows keyed by header."""
    header: list[str] | None = None
    rows: list[dict[str, str]] = []
    for line in lines:
        stripped = line.strip()
        if not stripped.startswith("|"):
            # Tables in the ledger (notably the Radar sweep log) may be split
            # by blank lines between rows; keep scanning the section.
            continue
        cells = split_row(stripped)
        if header is None:
            if all(re.fullmatch(r":?-{2,}:?", c or "") for c in cells):
                continue
            header = [clean_cell(c).lower() for c in cells]
            continue
        if is_separator_row(cells):
            continue
        if len(cells) < len(header):
            cells = cells + [""] * (len(header) - len(cells))
        row = {header[i]: cells[i] for i in range(len(header))}
        rows.append(row)
    return rows


def parse_active_tasks(markdown: str) -> list[dict[str, Any]]:
    rows = parse_table(section_lines(markdown, "Active"))
    tasks = []
    for row in rows:
        task_id = clean_cell(row.get("id", ""))
        if not task_id or task_id.lower() in {"id", "—", "-", "_none._"}:
            continue
        tasks.append(
            {
                "id": task_id,
                "task": clean_cell(row.get("task", "")),
                "projects": clean_cell(row.get("projects", "")),
                "owner": clean_cell(row.get("owner", "")),
                "status": clean_cell(row.get("status", "")),
                "next_step": clean_cell(row.get("next step / link", row.get("next step", ""))),
            }
        )
    return tasks


def parse_waiting_on_owner(markdown: str) -> list[dict[str, Any]]:
    rows = parse_table(section_lines(markdown, "Waiting on owner"))
    items = []
    for row in rows:
        question = clean_cell(row.get("question", ""))
        if not question or question.lower() == "question":
            continue
        items.append(
            {
                "id": clean_cell(row.get("id", "")),
                "question": question,
                "projects": clean_cell(row.get("projects", "")),
                "risk": clean_cell(row.get("risk", "")),
                "asked": clean_cell(row.get("asked", "")),
                "next_step": clean_cell(row.get("next step", "")),
            }
        )
    return items


def parse_radar_sweeps(markdown: str) -> list[dict[str, str]]:
    rows = parse_table(section_lines(markdown, "Radar sweep log"))
    sweeps = []
    for row in rows:
        when = clean_cell(row.get("sweep (utc)", row.get("sweep", "")))
        if not when:
            continue
        sweeps.append(
            {
                "sweep_utc": when,
                "window": clean_cell(row.get("window", "")),
                "incidents": clean_cell(row.get("incidents", "")),
                "new_items": clean_cell(row.get("new items", "")),
                "action": clean_cell(row.get("action", "")),
            }
        )
    return sweeps


def last_updated(markdown: str) -> str | None:
    match = re.search(r"^Last updated:\s*(.+)$", markdown, re.MULTILINE)
    return clean_cell(match.group(1)) if match else None


def read_ledger(studio_dir: Path) -> dict[str, Any]:
    """Read ledger.md and extract active tasks, waiting-on-owner, last radar sweep."""
    path = Path(studio_dir) / "work" / "ledger.md"
    if not path.is_file():
        return {"ok": False, "error": f"ledger not found: {path}"}
    try:
        markdown = path.read_text(encoding="utf-8")
    except OSError as exc:
        return {"ok": False, "error": f"cannot read ledger: {exc}"}
    sweeps = parse_radar_sweeps(markdown)
    return {
        "ok": True,
        "path": str(path),
        "last_updated": last_updated(markdown),
        "active_tasks": parse_active_tasks(markdown),
        "waiting_on_owner": parse_waiting_on_owner(markdown),
        "last_radar_sweep": sweeps[-1] if sweeps else None,
    }
