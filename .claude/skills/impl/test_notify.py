"""Fixtures for notify.py. Run: python test_notify.py (shows no notification)."""
import contextlib
import io
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import notify  # noqa: E402

TEXT = "it's \"done\" $(x) <b>"


class Notify(unittest.TestCase):
    def run_main(self, argv, **run):
        err = io.StringIO()
        with mock.patch.object(notify.subprocess, "run", **run) as called, contextlib.redirect_stderr(err):
            return notify.main(argv), err.getvalue(), called

    def test_text_never_enters_a_script(self):
        for platform in ("win32", "darwin"):
            self.assertNotIn(TEXT, " ".join(notify.command(platform, "t", TEXT)))

    def test_linux_text_is_not_an_option(self):
        self.assertEqual(notify.command("linux", "-t", TEXT), ["notify-send", "--", "-t", TEXT])

    def test_shown(self):
        code, err, called = self.run_main(["t", TEXT], return_value=subprocess.CompletedProcess([], 0, "", ""))
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(called.call_args.kwargs["env"]["NOTIFY_MESSAGE"], TEXT)

    def test_failures_are_reported(self):
        code, err, _ = self.run_main(["t", "m"], return_value=subprocess.CompletedProcess([], 1, "", "off"))
        self.assertEqual((code, err.strip()), (1, "notify: off"))
        code, err, _ = self.run_main(["t", "m"], side_effect=FileNotFoundError("notify-send"))
        self.assertEqual((code, err.strip()), (1, "notify: notify-send"))

    def test_usage(self):
        self.assertEqual(self.run_main(["only one"])[0], 1)


if __name__ == "__main__":
    unittest.main()
