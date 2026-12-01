"""Tests for predictive_helpers/nas_run.sh, the NAS job wrapper, with a stand-in Python.

Run from the module directory:  python3 -m unittest discover -s tests/python -v
"""

import os
import shutil
import stat
import subprocess
import tempfile
import time
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "predictive_helpers", "nas_run.sh")


class NasRunTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.logs = os.path.join(self.dir, "logs")
        self.ran = os.path.join(self.dir, "ran")
        self.python = os.path.join(self.dir, "python")
        self.stand_in(0)

    def tearDown(self):
        shutil.rmtree(self.dir)

    def stand_in(self, code):
        """A stand-in Python that records its arguments, prints a line, and exits with code."""
        with open(self.python, "w") as f:
            f.write(f'#!/bin/bash\necho "$@" >> "{self.ran}"\necho "job output"\nexit {code}\n')
        os.chmod(self.python, os.stat(self.python).st_mode | stat.S_IEXEC)

    def run_job(self, *args):
        env = dict(os.environ, PYTHON=self.python, FERRY_LOG_DIR=self.logs)
        return subprocess.run(["bash", SCRIPT, *args], env=env, capture_output=True, text=True)

    def read(self, path):
        with open(path) as f:
            return f.read()

    def test_each_job_runs_its_script_and_logs_its_output(self):
        self.assertEqual(self.run_job("collect").returncode, 0)
        self.assertEqual(self.run_job("process").returncode, 0)
        self.assertEqual(self.read(self.ran), "-B events_collect.py\n-B process_nightly.py\n")
        self.assertEqual(self.read(os.path.join(self.logs, "collect.log")), "job output\n")
        self.assertFalse(os.path.exists(os.path.join(self.logs, "collect.lock")))  # lock released

    def test_the_jobs_exit_code_is_passed_on_and_logged(self):
        self.stand_in(1)
        self.assertEqual(self.run_job("collect").returncode, 1)
        self.assertIn("collect: exit code 1", self.read(os.path.join(self.logs, "collect.log")))

    def test_an_unknown_job_is_a_usage_error(self):
        result = self.run_job("nonsense")
        self.assertEqual(result.returncode, 2)
        self.assertIn("usage", result.stderr)
        self.assertFalse(os.path.exists(self.ran))

    def test_a_run_is_skipped_while_the_same_job_is_still_running(self):
        os.makedirs(os.path.join(self.logs, "collect.lock"))
        self.assertEqual(self.run_job("collect").returncode, 0)
        self.assertFalse(os.path.exists(self.ran))
        self.assertIn("skipped, the previous run is still going", self.read(os.path.join(self.logs, "collect.log")))
        self.run_job("process")   # other jobs aren't blocked
        self.assertEqual(self.read(self.ran), "-B process_nightly.py\n")

    def test_a_lock_older_than_two_hours_is_taken_over(self):
        lock = os.path.join(self.logs, "collect.lock")
        os.makedirs(lock)
        old = time.time() - 3 * 3600
        os.utime(lock, (old, old))
        self.assertEqual(self.run_job("collect").returncode, 0)
        self.assertEqual(self.read(self.ran), "-B events_collect.py\n")
        self.assertIn("taking over a lock older than 2 hours", self.read(os.path.join(self.logs, "collect.log")))

    def test_a_log_over_5_mb_moves_aside_keeping_one_old_copy(self):
        os.makedirs(self.logs)
        log = os.path.join(self.logs, "collect.log")
        with open(log, "w") as f:
            f.write("x" * (5 * 1024 * 1024 + 1))
        self.run_job("collect")
        self.assertEqual(os.path.getsize(log + ".1"), 5 * 1024 * 1024 + 1)
        self.assertEqual(self.read(log), "job output\n")


if __name__ == "__main__":
    unittest.main()
