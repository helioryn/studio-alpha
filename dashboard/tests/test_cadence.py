import unittest

from studiodashboard import cadence


class CadenceTests(unittest.TestCase):
    def test_parse_time_handles_offsets_and_z(self):
        a = cadence.parse_time("2026-12-05T08:02:09-09:00")
        b = cadence.parse_time("2026-12-05T17:02:09Z")
        self.assertEqual(a, b)
        self.assertIsNone(cadence.parse_time("not a date"))
        self.assertIsNone(cadence.parse_time(None))

    def test_gaps_median_and_releases_per_week(self):
        releases = [
            {"tag": "v1.0.0", "time": "2026-12-01T00:00:00Z"},
            {"tag": "v1.0.1", "time": "2026-12-01T12:00:00Z"},
            {"tag": "v1.0.2", "time": "2026-12-04T00:00:00Z"},
            {"tag": "v1.0.3", "time": "2026-12-08T00:00:00Z"},
        ]
        result = cadence.compute_cadence(releases, [])
        self.assertEqual(result["count"], 4)
        self.assertEqual(result["first_tag"], "v1.0.0")
        self.assertEqual(result["latest_tag"], "v1.0.3")
        self.assertEqual(result["span_days"], 7.0)
        self.assertEqual([g["hours"] for g in result["gaps"]], [12.0, 60.0, 96.0])
        self.assertEqual(result["median_gap_hours"], 60.0)
        self.assertEqual(result["mean_gap_hours"], 56.0)
        self.assertEqual(result["min_gap_hours"], 12.0)
        self.assertEqual(result["max_gap_hours"], 96.0)
        self.assertEqual(result["releases_per_week"], 4.0)

    def test_release_window_bucketing(self):
        releases = [
            {"tag": "v1.0.0", "time": "2026-12-01T00:00:00Z"},
            {"tag": "v1.0.1", "time": "2026-12-02T00:00:00Z"},
            {"tag": "v1.0.2", "time": "2026-12-04T00:00:00Z"},
        ]
        prs = [
            {"number": 1, "merged_at": "2026-11-30T23:00:00Z"},
            {"number": 2, "merged_at": "2026-12-01T10:00:00Z"},
            {"number": 3, "merged_at": "2026-12-03T10:00:00Z"},
            {"number": 4, "merged_at": "2026-12-05T10:00:00Z"},
            {"number": 5, "merged_at": "2026-12-06T10:00:00Z"},
        ]
        result = cadence.compute_cadence(releases, prs)
        windows = {w["tag"]: w for w in result["pr_windows"]}
        self.assertEqual(windows["v1.0.0"]["pr_numbers"], [1])
        self.assertEqual(windows["v1.0.1"]["pr_numbers"], [2])
        self.assertEqual(windows["v1.0.2"]["pr_numbers"], [3])
        self.assertEqual(result["since_latest"]["prs_merged"], 2)
        self.assertEqual([p["number"] for p in result["since_latest"]["prs"]], [4, 5])

    def test_empty_releases(self):
        result = cadence.compute_cadence([], [])
        self.assertEqual(result["count"], 0)
        self.assertIsNone(result["median_gap_hours"])
        self.assertEqual(result["pr_windows"], [])

    def test_merged_between(self):
        prs = [
            {"number": 1, "merged_at": "2026-12-01T00:00:00Z"},
            {"number": 2, "merged_at": "2026-12-02T00:00:00Z"},
            {"number": 3, "merged_at": "2026-12-03T00:00:00Z"},
        ]
        start = cadence.parse_time("2026-12-01T00:00:00Z")
        end = cadence.parse_time("2026-12-02T00:00:00Z")
        between = cadence.merged_between(prs, start, end)
        self.assertEqual([p["number"] for p in between], [2])


if __name__ == "__main__":
    unittest.main()
