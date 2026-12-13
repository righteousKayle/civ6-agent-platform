import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from civ6_advisor import settings
from civ6_advisor.actions.tuner import Tuner


class SettingsEnvTest(unittest.TestCase):
    def test_parse_env_file_respects_existing_env_and_strips_quotes(self):
        with tempfile.TemporaryDirectory() as td:
            env_file = Path(td) / ".env"
            env_file.write_text(
                "\n".join(
                    [
                        "# comment line",
                        "CIV6_TEST_A=hello",
                        'export CIV6_TEST_B="quoted value"',
                        "CIV6_TEST_C='single'",
                        "CIV6_TEST_EXISTING=from_file",
                    ]
                ),
                encoding="utf-8",
            )
            with mock.patch.dict(os.environ, {"CIV6_TEST_EXISTING": "from_shell"}, clear=False):
                for key in ("CIV6_TEST_A", "CIV6_TEST_B", "CIV6_TEST_C"):
                    os.environ.pop(key, None)
                settings._parse_env_file(env_file)
                self.assertEqual(os.environ.get("CIV6_TEST_A"), "hello")
                self.assertEqual(os.environ.get("CIV6_TEST_B"), "quoted value")
                self.assertEqual(os.environ.get("CIV6_TEST_C"), "single")
                self.assertEqual(os.environ.get("CIV6_TEST_EXISTING"), "from_shell")

    def test_tuner_uses_configured_host_and_port(self):
        tuner = Tuner("my-win-box", tuner_host="127.0.0.1", tuner_port=4399)
        self.assertIn("127.0.0.1:4399", tuner.command)
        self.assertEqual(tuner.command[-1], "my-win-box")


if __name__ == "__main__":
    unittest.main()
