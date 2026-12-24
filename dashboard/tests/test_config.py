import unittest
from pathlib import Path

from studiodashboard import config


class SettingsTests(unittest.TestCase):
    def test_defaults(self):
        settings = config.Settings.from_env({}, project_root=Path("/repo"))
        self.assertEqual(settings.host, "127.0.0.1")
        self.assertEqual(settings.port, 4320)
        self.assertIsNone(settings.pin)
        self.assertEqual(settings.studio_dir, Path("~/studio-alpha/studio").expanduser())
        self.assertEqual(settings.data_dir, Path("~/.local/share/studio-alpha").expanduser())
        self.assertIsNone(settings.release_dir)
        self.assertEqual(settings.release_repo, "")
        self.assertFalse(settings.release_configured)
        self.assertEqual(settings.snapshot_path, settings.data_dir / "release-stats.json")
        self.assertEqual(settings.status_last_path, settings.data_dir / "status-last.json")
        self.assertEqual(settings.floor_last_path, settings.data_dir / "floor-last.json")
        self.assertEqual(settings.monitor_last_path, settings.data_dir / "monitor-last.json")
        self.assertEqual(settings.site_url, "")
        self.assertEqual(settings.appcast_url, "")
        self.assertTrue(settings.loopback_only)
        self.assertFalse(settings.pin_required)
        self.assertEqual(settings.startup_messages(), [])

    def test_env_overrides(self):
        settings = config.Settings.from_env(
            {
                "HOST": "0.0.0.0",
                "PORT": "4399",
                "DASH_PIN": " 2468 ",
                "STUDIO_DIR": "/srv/studio",
                "DASH_DATA_DIR": "/srv/data",
                "STUDIO_RELEASE_REPO": "example/demo",
                "STUDIO_RELEASE_DIR": "/srv/demo",
                "STUDIO_SITE_URL": "https://example.com/",
                "STUDIO_APPCAST_URL": "https://example.com/appcast.xml",
                "DASH_CACHE_TTL": "30",
            }
        )
        self.assertEqual(settings.host, "0.0.0.0")
        self.assertEqual(settings.port, 4399)
        self.assertEqual(settings.pin, "2468")
        self.assertEqual(settings.studio_dir, Path("/srv/studio"))
        self.assertEqual(settings.data_dir, Path("/srv/data"))
        self.assertEqual(settings.release_repo, "example/demo")
        self.assertEqual(settings.release_dir, Path("/srv/demo"))
        self.assertEqual(settings.site_url, "https://example.com/")
        self.assertEqual(settings.appcast_url, "https://example.com/appcast.xml")
        self.assertEqual(settings.cache_ttl, 30)
        self.assertTrue(settings.pin_required)
        messages = settings.startup_messages()
        self.assertEqual(len(messages), 1)
        self.assertIn("PIN gate active", messages[0])

    def test_beyond_loopback_without_pin_warns(self):
        settings = config.Settings.from_env({"HOST": "0.0.0.0"})
        self.assertFalse(settings.pin_required)
        messages = settings.startup_messages()
        self.assertEqual(len(messages), 1)
        self.assertIn("WARNING", messages[0])
        self.assertIn("DASH_PIN", messages[0])

    def test_pin_on_loopback_is_not_enforced(self):
        settings = config.Settings.from_env({"DASH_PIN": "1111"})
        self.assertTrue(settings.loopback_only)
        self.assertFalse(settings.pin_required)
        messages = settings.startup_messages()
        self.assertEqual(len(messages), 1)
        self.assertIn("not enforced", messages[0])

    def test_is_loopback(self):
        for host in ("127.0.0.1", "localhost", "::1", " 127.0.0.1 "):
            with self.subTest(host=host):
                self.assertTrue(config.is_loopback(host))
        for host in ("0.0.0.0", "100.64.0.5", "10.0.0.5"):
            with self.subTest(host=host):
                self.assertFalse(config.is_loopback(host))

    def test_invalid_port_rejected(self):
        for raw in ("abc", "-1", "70000", "", "4320.5"):
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    config.Settings.from_env({"PORT": raw})

    def test_empty_host_rejected(self):
        with self.assertRaises(ValueError):
            config.Settings.from_env({"HOST": "   "})

    def test_invalid_cache_ttl_rejected(self):
        for raw in ("abc", "-5"):
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    config.Settings.from_env({"DASH_CACHE_TTL": raw})


if __name__ == "__main__":
    unittest.main()
