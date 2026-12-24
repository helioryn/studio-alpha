import tempfile
import unittest
from pathlib import Path

from studiodashboard import ledger

SAMPLE = """# Studio work ledger
Last updated: 2026-12-23 — sample summary.

## Active

| ID | Task | Projects | Owner | Status | Next step / link |
| --- | --- | --- | --- | --- | --- |
| T-1 | Build **thing** with [a link](tasks/T-1.md) | demo | engineer | in progress | Next `step` here |
| T-2 | Second task | studio | studio | queued | Wait |

## Waiting on owner

| ID | Question | Projects | Risk | Asked | Next step |
| --- | --- | --- | --- | --- | --- |
| — | Approve the thing \\| with pipe | site | amber | 2026-12-17 | No work started |
| T-3 | Decide on X | demo | question | 2026-12-18 | Waiting |

## Radar sweep log

| Sweep (UTC) | Window | Incidents | New items | Action |
| --- | --- | --- | --- | --- |
| 2026-12-22 23:00 | ~2h | none | one PR | verified |

| 2026-12-23 01:00 | ~2h | none | two PRs | verified live |

_Some housekeeping note between tables._

## Recently completed

| ID | Task |
| --- | --- |
| T-0 | Old |
"""


class LedgerParsingTests(unittest.TestCase):
    def test_parse_active_tasks(self):
        tasks = ledger.parse_active_tasks(SAMPLE)
        self.assertEqual(len(tasks), 2)
        self.assertEqual(tasks[0]["id"], "T-1")
        self.assertEqual(tasks[0]["task"], "Build thing with a link")
        self.assertEqual(tasks[0]["projects"], "demo")
        self.assertEqual(tasks[0]["status"], "in progress")
        self.assertEqual(tasks[0]["next_step"], "Next step here")

    def test_parse_waiting_on_owner_with_escaped_pipe(self):
        items = ledger.parse_waiting_on_owner(SAMPLE)
        self.assertEqual(len(items), 2)
        self.assertIn("with pipe", items[0]["question"])
        self.assertEqual(items[0]["projects"], "site")
        self.assertEqual(items[1]["id"], "T-3")

    def test_parse_radar_sweeps(self):
        sweeps = ledger.parse_radar_sweeps(SAMPLE)
        self.assertEqual(len(sweeps), 2)
        self.assertEqual(sweeps[-1]["sweep_utc"], "2026-12-23 01:00")
        self.assertEqual(sweeps[-1]["new_items"], "two PRs")

    def test_last_updated(self):
        self.assertTrue(ledger.last_updated(SAMPLE).startswith("2026-12-23"))

    def test_missing_ledger_is_unavailable(self):
        with tempfile.TemporaryDirectory(prefix="studiodashboard-ledger-") as tmp:
            result = ledger.read_ledger(Path(tmp))
            self.assertFalse(result["ok"])
            self.assertIn("ledger not found", result["error"])

    def test_read_ledger_from_disk(self):
        with tempfile.TemporaryDirectory(prefix="studiodashboard-ledger-") as tmp:
            work = Path(tmp) / "work"
            work.mkdir()
            (work / "ledger.md").write_text(SAMPLE, encoding="utf-8")
            result = ledger.read_ledger(Path(tmp))
            self.assertTrue(result["ok"])
            self.assertEqual(len(result["active_tasks"]), 2)
            self.assertEqual(result["last_radar_sweep"]["sweep_utc"], "2026-12-23 01:00")


if __name__ == "__main__":
    unittest.main()
