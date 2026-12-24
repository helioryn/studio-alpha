import unittest

from studiodashboard import classify


class ClassifyTests(unittest.TestCase):
    def test_conventional_prefixes(self):
        cases = [
            ("feat(design): new icon", "example-user", "design"),
            ("fix(desktop): scrollable sidebar (T-114)", "example-user", "bug fixes"),
            ("fix(security): path escapes", "example-user", "security/hardening"),
            ("feat(i18n): localization foundation", "example-user", "i18n/localization"),
            ("docs: cleanup", "example-user", "docs"),
            ("ci(release): Windows MSI job", "example-user", "ci/release"),
            ("feat(desktop): reading plans", "example-user", "features"),
        ]
        for title, author, expected in cases:
            with self.subTest(title=title):
                self.assertEqual(classify.classify_pr(title, author), expected)

    def test_dependabot_and_toolchain_are_dependencies(self):
        self.assertEqual(
            classify.classify_pr("Bump actions/checkout from 4 to 7", "dependabot[bot]"),
            "dependencies",
        )
        self.assertEqual(
            classify.classify_pr("Upgrade toolchain: AGP 9.5, Gradle 9.9", "example-user"),
            "dependencies",
        )

    def test_version_bumps_are_release_not_dependencies(self):
        self.assertEqual(classify.classify_pr("Bump version to 1.1.2 (build 10)", "example-user"), "ci/release")
        self.assertEqual(classify.classify_pr("Bump version to 1.1.3", "example-user"), "ci/release")

    def test_security_before_desktop(self):
        self.assertEqual(
            classify.classify_pr("Desktop: harden pack store concurrency, startup and validation", "example-user"),
            "security/hardening",
        )

    def test_i18n_before_security_for_exporter_hardening(self):
        self.assertEqual(
            classify.classify_pr(
                "Android localization batch 2: remaining screens, display labels, exporter hardening", "example-user"
            ),
            "i18n/localization",
        )

    def test_bug_fix_keywords_and_platform_logic(self):
        self.assertTrue(classify.is_bug_fix("Fix Linux .deb install: libjpeg dependency"))
        self.assertTrue(classify.is_bug_fix("Reopen the main window when the app is activated"))
        self.assertTrue(classify.is_bug_fix("Retry an import that stopped before the library was finished"))
        self.assertFalse(classify.is_bug_fix("Add a persisted reading-speed setting"))
        self.assertEqual(
            classify.classify_pr("Retry an import that stopped before the library was finished", "contributor"),
            "bug fixes",
        )

    def test_design_and_features(self):
        self.assertEqual(
            classify.classify_pr("design: new journey layout and theme", "example-user"),
            "design",
        )
        self.assertEqual(
            classify.classify_pr("Add a persisted reading-speed setting on macOS and Android", "example-user"),
            "features",
        )
        self.assertEqual(
            classify.classify_pr("Remove accidentally tracked tools/__pycache__ bytecode", "example-user"),
            "other",
        )

    def test_platforms_for_pr(self):
        self.assertEqual(classify.platforms_for_pr("fix(macos): tighten post clamp"), ["macos"])
        self.assertEqual(classify.platforms_for_pr("Android: fix search parity bugs"), ["android"])
        self.assertEqual(classify.platforms_for_pr("Desktop: Linux menu bar"), ["linux"])
        self.assertEqual(classify.platforms_for_pr("Desktop: Windows MSI build scaffold"), ["windows", "linux"])
        self.assertEqual(classify.platforms_for_pr("Retry an import"), [])

    def test_fixes_by_platform(self):
        titles = [
            "Fix Linux .deb install",
            "fix(android): search parity bugs",
            "Reopen the main window",
            "Add a feature",
            "fix(desktop): polish",
        ]
        counts = classify.fixes_by_platform(titles)
        self.assertEqual(counts["linux"], 2)
        self.assertEqual(counts["android"], 1)
        self.assertEqual(counts["general"], 1)
        self.assertEqual(counts["macos"], 0)


if __name__ == "__main__":
    unittest.main()
