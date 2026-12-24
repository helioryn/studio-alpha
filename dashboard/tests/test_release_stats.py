import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from studiodashboard import config, release_stats, report
from studiodashboard.github import SourceError

INITIAL_README = """# Example App

A small example project for demos and tests, with a tiny fixture data set.

![Platforms](https://img.shields.io/badge/platforms-Linux%20%7C%20macOS-lightgrey.svg)

## What you can do

| Tooling | Docs |
|---|---|
| **Quick start** — run the demo | **Sample data** — tiny fixtures |
| **Import** — read a folder | **Export** — write a report |

## Notes

Example notes.
"""

CURRENT_README = """# Example App

A small example project for demos and tests, with a tiny fixture data set and more
output formats for the sample workflow.

![Platforms](https://img.shields.io/badge/platforms-Linux%20%7C%20macOS%20%7C%20Windows-lightgrey.svg)

## What you can do

| Tooling | Docs |
|---|---|
| **Quick start** — run the demo | **Sample data** — tiny fixtures |
| **Import** — read a folder | **Export** — write a report |
| **Preview** — check output | |

## Notes

Example notes, updated.
"""


def run_git(repo: Path, args: list[str], date: str | None = None) -> str:
    env = os.environ.copy()
    if date:
        env["GIT_AUTHOR_DATE"] = date
        env["GIT_COMMITTER_DATE"] = date
    env.setdefault("GIT_AUTHOR_NAME", "Test")
    env.setdefault("GIT_AUTHOR_EMAIL", "test@example.com")
    env.setdefault("GIT_COMMITTER_NAME", "Test")
    env.setdefault("GIT_COMMITTER_EMAIL", "test@example.com")
    proc = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        env=env,
        check=True,
    )
    return proc.stdout


def make_fixture_repo(root: Path) -> Path:
    repo = root / "demo"
    repo.mkdir()
    run_git(repo, ["init", "-q"])
    run_git(repo, ["checkout", "-q", "-b", "main"])
    run_git(repo, ["config", "user.name", "Test"])
    run_git(repo, ["config", "user.email", "test@example.com"])

    (repo / "README.md").write_text(INITIAL_README, encoding="utf-8")
    (repo / "src").mkdir()
    (repo / "src" / "app.py").write_text("a\nb\nc\n", encoding="utf-8")
    (repo / "web").mkdir()
    (repo / "web" / "app.js").write_text("1\n2\n3\n4\n", encoding="utf-8")
    (repo / "scripts").mkdir()
    (repo / "scripts" / "run.sh").write_text("echo 1\necho 2\n", encoding="utf-8")
    # Lockfiles are ignored by code stats even though they contain text.
    (repo / "package-lock.json").write_text("{}\n" * 50, encoding="utf-8")
    run_git(repo, ["add", "."])
    run_git(repo, ["commit", "-q", "-m", "initial"], date="2026-12-05T16:00:00Z")
    run_git(repo, ["tag", "preview-1"])
    run_git(repo, ["tag", "v0.1.0"])

    (repo / "src" / "app.py").write_text("a\nb\nc\nd\ne\n", encoding="utf-8")
    run_git(repo, ["add", "."])
    run_git(repo, ["commit", "-q", "-m", "second"], date="2026-12-06T04:00:00Z")
    run_git(repo, ["tag", "v0.2.0"])

    (repo / "README.md").write_text(CURRENT_README, encoding="utf-8")
    (repo / "src" / "new.ts").write_text("1\n2\n3\n4\n5\n", encoding="utf-8")
    run_git(repo, ["add", "."])
    run_git(repo, ["commit", "-q", "-m", "main progress"], date="2026-12-07T12:00:00Z")
    run_git(repo, ["tag", "preview-2"])
    return repo


FIXTURE_PRS = [
    {"number": 1, "title": "feat(design): new icon", "author": "example", "merged_at": "2026-12-05T18:00:00Z", "url": "u1"},
    {"number": 2, "title": "fix: fix search bug", "author": "example", "merged_at": "2026-12-06T02:00:00Z", "url": "u2"},
    {"number": 3, "title": "Add reading plan", "author": "example", "merged_at": "2026-12-07T00:00:00Z", "url": "u3"},
    {"number": 4, "title": "Retry an import that stopped", "author": "contributor", "merged_at": "2026-12-07T01:00:00Z", "url": "u4"},
]

FIXTURE_ISSUES = [
    {
        "number": 10,
        "title": "Crash on Android",
        "state": "OPEN",
        "labels": ["bug"],
        "created_at": "2026-12-06T00:00:00Z",
        "closed_at": "",
        "url": "i10",
        "author": "example",
    },
    {
        "number": 11,
        "title": "Add feature",
        "state": "CLOSED",
        "labels": ["enhancement"],
        "created_at": "2026-12-06T00:00:00Z",
        "closed_at": "2026-12-07T00:00:00Z",
        "url": "i11",
        "author": "example",
    },
]

FIXTURE_RELEASES = [
    {
        "tagName": "v0.2.0",
        "name": "Example App 0.2.0",
        "isPrerelease": False,
        "isLatest": True,
        "publishedAt": "2026-12-06T04:10:00Z",
        "url": "r020",
        "body": "## What's new in 0.2.0\n\n- **Body bullet:** from release body\n",
    },
    {
        "tagName": "v0.1.0",
        "name": "Example App 0.1.0",
        "isPrerelease": False,
        "isLatest": False,
        "publishedAt": "2026-12-05T16:10:00Z",
        "url": "r010",
        "body": "Example App 0.1.0 — the first release.\n\n## Downloads\n\n- **Linux:** archive\n",
    },
    {
        "tagName": "preview-2",
        "name": "Preview 2",
        "isPrerelease": True,
        "isLatest": False,
        "publishedAt": "2026-12-07T12:00:00Z",
        "url": "rp2",
        "body": "preview",
    },
]


class FixtureMixin:
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="studiodashboard-stats-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.repo = make_fixture_repo(self.root)
        self.studio = self.root / "studio"
        (self.studio / "work" / "releases").mkdir(parents=True)
        (self.studio / "work" / "releases" / "notes-0.2.0.md").write_text(
            "# Example App 0.2.0\n\nNew:\n- **Studio headline:** read from notes\n", encoding="utf-8"
        )
        self.settings = config.Settings(
            studio_dir=self.studio,
            release_repo="example/demo",
            release_dir=self.repo,
            data_dir=self.root / "data",
        )


class ReleaseStatsTests(FixtureMixin, unittest.TestCase):
    def build(self):
        with mock.patch("studiodashboard.github.list_merged_prs", return_value=list(FIXTURE_PRS)), \
             mock.patch("studiodashboard.github.list_issues", return_value=list(FIXTURE_ISSUES)), \
             mock.patch("studiodashboard.github.release_list", return_value=list(FIXTURE_RELEASES)):
            return release_stats.build_snapshot(self.settings)

    def test_not_configured_snapshot(self):
        snap = release_stats.build_snapshot(config.Settings(studio_dir=self.studio, data_dir=self.root / "data"))
        self.assertEqual(snap["status"], "not_configured")
        self.assertIsNone(snap["repo"])
        self.assertIsNone(snap["initial_tag"])
        self.assertEqual(snap["releases"]["app"], [])
        markdown = report.render_markdown(snap)
        self.assertIn("Release stats", markdown)
        self.assertIn("not configured", markdown.lower())

    def test_initial_tag_is_dynamic_from_git_tags(self):
        snap = self.build()
        self.assertEqual(snap["initial_tag"], "v0.1.0")
        self.assertEqual(snap["initial_release"]["tag"], "v0.1.0")

    def test_full_snapshot_from_fixture(self):
        snap = self.build()
        self.assertEqual(snap["status"], "ok")

        releases = snap["releases"]["app"]
        self.assertEqual([r["tag"] for r in releases], ["v0.1.0", "v0.2.0"])
        self.assertEqual([p["tag"] for p in snap["releases"]["other_tags"]], ["preview-1", "preview-2"])
        cadence = snap["releases"]["cadence"]
        self.assertEqual(cadence["count"], 2)
        self.assertEqual(cadence["span_days"], 0.5)
        self.assertEqual(cadence["gaps"][0]["hours"], 12.0)
        self.assertEqual(cadence["median_gap_hours"], 12.0)
        self.assertEqual(cadence["releases_per_week"], 28.0)
        windows = {w["tag"]: w for w in cadence["pr_windows"]}
        self.assertEqual(windows["v0.1.0"]["pr_numbers"], [])
        self.assertEqual(windows["v0.2.0"]["pr_numbers"], [1, 2])

        self.assertEqual(releases[0]["headline"], "Example App 0.1.0 — the first release.")
        self.assertEqual(releases[0]["headline_source"], "release_body")
        self.assertEqual(releases[1]["headline"], "Studio headline: read from notes")
        self.assertEqual(releases[1]["headline_source"], "studio_notes")

        initial_readme = snap["initial_release"]["readme"]
        self.assertEqual(initial_readme["platforms"], ["Linux", "macOS"])
        self.assertEqual(initial_readme["sections"], ["What you can do", "Notes"])
        feature_names = [f["name"] for f in initial_readme["features"]]
        self.assertEqual(feature_names, ["Quick start", "Sample data", "Import", "Export"])
        self.assertGreater(initial_readme["word_count"], 0)

        initial_code = snap["initial_release"]["code"]
        self.assertEqual(initial_code["files"], 3)
        self.assertEqual(initial_code["lines"], 9)
        self.assertEqual(initial_code["by_extension"], {".js": 1, ".py": 1, ".sh": 1})
        self.assertNotIn("swift_files", initial_code)
        self.assertNotIn("kotlin_files", initial_code)

        growth = snap["growth"]
        self.assertEqual(growth["current_code"]["files"], 4)
        self.assertEqual(growth["current_code"]["lines"], 16)
        self.assertEqual(growth["current_code"]["by_extension"][".ts"], 1)
        self.assertEqual(growth["lines_multiple"], 1.78)
        self.assertEqual(growth["diff_since_initial"]["files_changed"], 3)
        self.assertEqual(growth["platforms"]["initial"], ["Linux", "macOS"])
        self.assertIn("Windows", growth["platforms"]["current"])
        self.assertEqual(growth["readme_words"]["initial"], initial_readme["word_count"])
        self.assertEqual(
            growth["readme_words"]["delta"],
            growth["readme_words"]["current"] - growth["readme_words"]["initial"],
        )

        since_first = snap["since_first_release"]
        self.assertEqual(since_first["merged_pr_count"], 4)
        self.assertEqual(since_first["by_category"]["design"], 1)
        self.assertEqual(since_first["by_category"]["bug fixes"], 2)
        self.assertEqual(since_first["by_category"]["features"], 1)
        self.assertEqual(since_first["by_author"], {"example": 3, "contributor": 1})
        self.assertEqual([e["number"] for e in since_first["external_contributors"]], [4])

        bugs = snap["bugs"]
        self.assertEqual(bugs["issues"]["total"], 2)
        self.assertEqual(bugs["issues"]["by_label"], {"bug": 1, "enhancement": 1})

        since_latest = snap["since_latest"]
        self.assertEqual(since_latest["latest_tag"], "v0.2.0")
        self.assertEqual([p["number"] for p in since_latest["prs"]], [3, 4])
        self.assertEqual(since_latest["count"], 2)

    def test_markdown_report_renders(self):
        snap = self.build()
        markdown = report.render_markdown(snap)
        self.assertIn("# Release stats", markdown)
        self.assertIn("v0.1.0", markdown)
        self.assertIn("Releases per week", markdown)
        self.assertIn("Quick start", markdown)
        self.assertIn("contributor", markdown)
        self.assertIn("Since latest release", markdown)
        self.assertIn(".py 1", markdown)
        self.assertNotIn("Translations", markdown)
        self.assertNotIn("Verses", markdown)
        self.assertNotIn("Unavailable sources", markdown)

    def test_report_writes_outputs(self):
        snap = self.build()
        json_out = self.root / "out" / "snapshot.json"
        md_out = self.root / "out" / "report.md"
        report.write_outputs(snap, json_out, md_out)
        self.assertTrue(json_out.is_file())
        self.assertTrue(md_out.is_file())
        self.assertIn("Release stats", md_out.read_text(encoding="utf-8"))

    def test_graceful_degradation_gh_failure(self):
        with mock.patch("studiodashboard.github.list_merged_prs", side_effect=SourceError("gh down")), \
             mock.patch("studiodashboard.github.list_issues", return_value=list(FIXTURE_ISSUES)), \
             mock.patch("studiodashboard.github.release_list", return_value=list(FIXTURE_RELEASES)):
            snap = release_stats.build_snapshot(self.settings)
        self.assertEqual(snap["status"], "partial")
        self.assertEqual(snap["sources"]["gh_prs"]["status"], "unavailable")
        self.assertIn("gh down", snap["sources"]["gh_prs"]["error"])
        self.assertEqual(snap["since_first_release"]["merged_pr_count"], 0)
        markdown = report.render_markdown(snap)
        self.assertIn("Unavailable sources", markdown)
        self.assertIn("gh_prs", markdown)

    def test_graceful_degradation_missing_repo_dir(self):
        settings = config.Settings(
            studio_dir=self.studio,
            release_repo="example/demo",
            release_dir=self.root / "missing-repo",
            data_dir=self.root / "data",
        )
        snap = release_stats.build_snapshot(settings)
        self.assertEqual(snap["status"], "not_configured")

    def test_graceful_degradation_gh_sources_fail(self):
        with mock.patch("studiodashboard.github.list_merged_prs", side_effect=SourceError("a")), \
             mock.patch("studiodashboard.github.list_issues", side_effect=SourceError("b")), \
             mock.patch("studiodashboard.github.release_list", side_effect=SourceError("c")):
            snap = release_stats.build_snapshot(self.settings)
        self.assertEqual(snap["status"], "partial")
        for name in ("gh_prs", "gh_issues", "gh_releases"):
            self.assertEqual(snap["sources"][name]["status"], "unavailable")
        markdown = report.render_markdown(snap)
        self.assertIn("Unavailable sources", markdown)


class ReadmeParseTests(unittest.TestCase):
    def test_parse_readme_fields(self):
        parsed = release_stats.parse_readme(INITIAL_README)
        self.assertEqual(parsed["platforms"], ["Linux", "macOS"])
        self.assertEqual(parsed["sections"], ["What you can do", "Notes"])
        self.assertEqual([f["name"] for f in parsed["features"]], ["Quick start", "Sample data", "Import", "Export"])
        self.assertGreater(parsed["word_count"], 0)
        self.assertTrue(parsed["intro"].startswith("A small example project"))

    def test_parse_readme_missing_fields(self):
        parsed = release_stats.parse_readme("# Something else\n")
        self.assertEqual(parsed["platforms"], [])
        self.assertEqual(parsed["sections"], [])
        self.assertEqual(parsed["features"], [])
        self.assertGreater(parsed["word_count"], 0)

    def test_headline_from_release_body(self):
        self.assertEqual(
            release_stats.headline_from_release_body("Example App 0.1.0 — the first release.\n\n## Downloads\n\n- **Linux:** archive"),
            "Example App 0.1.0 — the first release.",
        )
        self.assertEqual(
            release_stats.headline_from_release_body("## What's new in 0.2.0\n\n- **More output formats.** The preview adds..."),
            "More output formats. The preview adds...",
        )
        long_bullet = "## What's new\n\n- **Long:** " + ("word " * 60)
        self.assertTrue(release_stats.headline_from_release_body(long_bullet).endswith("…"))
        self.assertIsNone(release_stats.headline_from_release_body(""))

    def test_headline_from_notes(self):
        text = "# Notes\n\nNew:\n- **Great feature:** adds something\n- second\n"
        self.assertTrue(release_stats.headline_from_notes(text).startswith("Great feature: adds"))
        self.assertIsNone(release_stats.headline_from_notes("no bullets here"))


if __name__ == "__main__":
    unittest.main()
