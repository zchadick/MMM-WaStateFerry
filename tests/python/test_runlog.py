"""Tests for the run log (predictive_helpers/runlog.py) and what the runner and the HTTP helpers
record in it. No DB or network: stand-in connection and stand-in urlopen.

Run from the module directory:  python3 -m unittest discover -s tests/python
"""

import datetime
import io
import os
import sys
import unittest
import urllib.error

HELPERS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "predictive_helpers")
sys.path.insert(0, HELPERS)

import events_collect  # noqa: E402
import events_common  # noqa: E402
import runlog  # noqa: E402

NOW = datetime.datetime(2026, 12, 2, 15, 0, 0)
SETTINGS = {"wsdot_key": "TEST-KEY", "departing_terminal_id": 3, "arriving_terminal_id": 7}


class LogConnection:
    """Records each statement and its parameters; lastrowid counts up from 1."""

    def __init__(self, fail_on=None):
        self.statements = []
        self.fail_on = fail_on
        self.next_id = 0

    def cursor(self):
        conn = self

        class Cursor:
            lastrowid = None

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def execute(self, sql, params=None):
                if conn.fail_on and conn.fail_on in sql:
                    raise RuntimeError("server gone")
                conn.statements.append((sql, params))
                conn.next_id += 1
                self.lastrowid = conn.next_id

        return Cursor()

    def sql(self):
        return [sql for sql, _ in self.statements]


class WriteGuardTest(unittest.TestCase):
    def test_statements_that_target_another_database_are_refused(self):
        conn = LogConnection()
        for sql in ("DELETE FROM `FERRY_COVARIATES`.`weather_snapshots` WHERE id = 1",
                    "DELETE FROM `FERRY`.`api_snapshots`",
                    "DELETE FROM `FERRY_RUNLOG`.`messages` JOIN `FERRY`.`api_snapshots`",
                    "DELETE FROM messages"):
            with self.assertRaises(runlog.RunLogError, msg=sql):
                runlog.write(conn, sql)
        self.assertEqual(conn.statements, [])

    def test_a_database_name_without_runlog_is_refused(self):
        original = runlog.DATABASE
        try:
            runlog.DATABASE = "FERRY_COVARIATES"
            with self.assertRaises(runlog.RunLogError):
                runlog.write(LogConnection(), "DELETE FROM `FERRY_COVARIATES`.`messages`")
        finally:
            runlog.DATABASE = original

    def test_every_change_in_runlog_goes_through_the_guard(self):
        with open(os.path.join(HELPERS, "runlog.py"), encoding="utf-8") as f:
            code = f.read()
        self.assertEqual(code.count("cursor.execute("), 4)  # write() plus the three CREATE statements
        self.assertNotIn("executemany", code)


class RunLogTest(unittest.TestCase):
    def test_start_run_creates_the_database_and_tables_then_records_a_running_run(self):
        conn = LogConnection()
        run_id = runlog.start_run(conn, "collect", NOW)
        sql = conn.sql()
        self.assertEqual(sql[0], "CREATE DATABASE IF NOT EXISTS `FERRY_RUNLOG`")
        self.assertIn("CREATE TABLE IF NOT EXISTS `FERRY_RUNLOG`.`runs`", sql[1])
        self.assertIn("CREATE TABLE IF NOT EXISTS `FERRY_RUNLOG`.`messages`", sql[2])
        self.assertIn("INSERT INTO `FERRY_RUNLOG`.`runs`", sql[3])
        job, host, started, result = conn.statements[3][1]
        self.assertEqual((job, started, result), ("collect", NOW, "running"))
        self.assertTrue(host)
        self.assertEqual(run_id, 4)

    def test_messages_and_details_are_cut_to_their_column_sizes(self):
        conn = LogConnection()
        runlog.add(conn, 7, NOW, "error", "m" * 900, "weather", "d" * 20000)
        run_id, logged, collector, level, message, detail = conn.statements[0][1]
        self.assertEqual((run_id, logged, collector, level), (7, NOW, "weather", "error"))
        self.assertEqual(len(message), runlog.MESSAGE_MAX)
        self.assertEqual(len(detail), runlog.DETAIL_MAX)

    def test_purge_deletes_only_run_log_rows_older_than_14_days(self):
        conn = LogConnection()
        runlog.purge(conn, NOW)
        cutoff = NOW - datetime.timedelta(days=14)
        self.assertEqual(conn.statements, [
            ("DELETE FROM `FERRY_RUNLOG`.`messages` WHERE logged_utc < %s", (cutoff,)),
            ("DELETE FROM `FERRY_RUNLOG`.`runs` WHERE started_utc < %s", (cutoff,)),
        ])


class RecorderTest(unittest.TestCase):
    def test_a_run_is_started_recorded_finished_and_old_rows_purged(self):
        conn = LogConnection()
        recorder = runlog.Recorder(conn, "collect", NOW, clock=lambda: NOW)
        recorder.add("info", "bulletins: 3 row(s) written", "bulletins")
        recorder.finish(1)
        sql = conn.sql()
        self.assertIn("INSERT INTO `FERRY_RUNLOG`.`messages`", sql[4])
        self.assertIn("UPDATE `FERRY_RUNLOG`.`runs` SET finished_utc", sql[5])
        self.assertEqual(conn.statements[5][1], (NOW, "failed", 1, 4))
        self.assertIn("DELETE FROM `FERRY_RUNLOG`.`messages`", sql[6])
        self.assertIn("DELETE FROM `FERRY_RUNLOG`.`runs`", sql[7])

    def test_a_run_log_failure_is_logged_once_and_never_raises(self):
        lines = []
        conn = LogConnection(fail_on="`messages` (")
        recorder = runlog.Recorder(conn, "collect", NOW, log=lines.append, clock=lambda: NOW)
        recorder.add("info", "first")
        recorder.add("info", "second")
        recorder.finish(0)
        self.assertEqual(lines, ["run log unavailable (FERRY_RUNLOG): server gone"])
        self.assertFalse(any("UPDATE" in sql for sql in conn.sql()))

    def test_no_run_log_when_it_cant_start(self):
        lines = []
        recorder = runlog.Recorder(LogConnection(fail_on="CREATE DATABASE"), "collect", NOW, log=lines.append)
        recorder.add("info", "ignored")
        recorder.finish(0)
        self.assertEqual(len(lines), 1)


class Response:
    def __init__(self, status, body):
        self.status, self.body = status, body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self):
        return self.body.encode()


class RequestLogTest(unittest.TestCase):
    def setUp(self):
        events_common.request_log = []

    def tearDown(self):
        events_common.request_log = None

    def send(self, urlopen, url="https://api.example.com/v1/forecast?apiaccesscode=SECRET&x=1"):
        return events_common._send("GET", url, object(), urlopen=urlopen)

    def test_a_response_is_noted_without_the_query_string(self):
        self.assertEqual(self.send(lambda request, timeout: Response(200, "{}")), (200, "{}"))
        [req] = events_common.request_log
        self.assertEqual((req["method"], req["where"], req["status"], req["error"]),
                         ("GET", "api.example.com/v1/forecast", 200, None))
        self.assertNotIn("SECRET", repr(req))

    def test_no_response_notes_the_reason(self):
        def urlopen(request, timeout):
            raise urllib.error.URLError(TimeoutError("timed out"))
        self.assertEqual(self.send(urlopen), (None, None))
        self.assertEqual(events_common.request_log[0]["error"], "TimeoutError: timed out")

    def test_an_http_error_keeps_its_status_and_body(self):
        def urlopen(request, timeout):
            raise urllib.error.HTTPError("u", 503, "Service Unavailable", {}, io.BytesIO(b"down"))
        self.assertEqual(self.send(urlopen), (503, "down"))
        self.assertEqual(events_common.request_log[0]["status"], 503)

    def test_the_timeout_is_passed_to_the_request(self):
        seen = []
        events_common._send("GET", "https://h/p", object(), urlopen=lambda request, timeout: seen.append(timeout) or Response(200, "{}"))
        events_common._send("GET", "https://h/p", object(), urlopen=lambda request, timeout: seen.append(timeout) or Response(200, "{}"),
                            timeout=10)
        self.assertEqual(seen, [events_common.HTTP_TIMEOUT_S, 10])

    def test_nothing_is_noted_outside_a_run(self):
        events_common.request_log = None
        self.send(lambda request, timeout: Response(200, "{}"))
        self.assertIsNone(events_common.request_log)


class RunnerRecordsTest(unittest.TestCase):
    def run_collectors(self, collectors):
        lines, records = [], []
        failed = events_collect.run(SETTINGS, LogConnection(), collectors, log=lines.append,
                                    record=lambda *args: records.append(args))
        return failed, lines, records

    def test_requests_and_results_are_recorded_and_no_response_also_goes_to_the_log_file(self):
        class Weather:
            @staticmethod
            def collect(settings, conn):
                events_common.request_log.append({"method": "GET", "where": "www.wsdot.wa.gov/x",
                                                  "status": 200, "seconds": 0.2, "error": None})
                events_common.request_log.append({"method": "GET", "where": "api.open-meteo.com/v1/forecast",
                                                  "status": None, "seconds": 30.0,
                                                  "error": "TimeoutError: timed out"})
                return 2

        failed, lines, records = self.run_collectors([("weather", Weather)])
        self.assertEqual(failed, [])
        no_response = "weather: GET api.open-meteo.com/v1/forecast: no response after 30.0 s (TimeoutError: timed out)"
        self.assertEqual(records, [
            ("info", "weather: GET www.wsdot.wa.gov/x: HTTP 200 in 0.2 s", "weather"),
            ("error", no_response, "weather"),
            ("warning", "weather: 2 row(s) written; 1 of 2 request(s) failed", "weather"),
        ])
        self.assertEqual(lines, [no_response, "weather: 2 row(s) written; 1 of 2 request(s) failed"])
        self.assertIsNone(events_common.request_log)

    def test_diagnostics_are_their_own_message_and_not_counted_as_requests(self):
        # TEMPORARY (weather diagnosis)
        class Weather:
            @staticmethod
            def collect(settings, conn):
                events_common.request_log.append({"method": "GET", "where": "api.open-meteo.com/v1/forecast",
                                                  "status": None, "seconds": 10.0, "error": "TimeoutError: timed out"})
                events_common.request_log.append({"method": "GET", "where": "api.open-meteo.com/v1/forecast",
                                                  "status": 200, "seconds": 0.1, "error": None})
                events_common.request_log.append({"diagnostic": "diagnostics: dns 1 IPv4 0 IPv6", "detail": '{"dns": {}}'})
                return 1

        failed, lines, records = self.run_collectors([("weather", Weather)])
        self.assertEqual(failed, [])
        self.assertIn(("warning", "weather: diagnostics: dns 1 IPv4 0 IPv6", "weather", '{"dns": {}}'), records)
        self.assertEqual(records[-1], ("warning", "weather: 1 row(s) written; 1 of 2 request(s) failed", "weather"))
        self.assertIn("weather: diagnostics: dns 1 IPv4 0 IPv6", lines)

    def test_an_http_error_is_a_warning(self):
        class Bulletins:
            @staticmethod
            def collect(settings, conn):
                events_common.request_log.append({"method": "GET", "where": "h/p", "status": 503,
                                                  "seconds": 0.1, "error": None})
                return 1

        _, _, records = self.run_collectors([("bulletins", Bulletins)])
        self.assertEqual(records[0], ("warning", "bulletins: GET h/p: HTTP 503 in 0.1 s", "bulletins"))

    def test_a_failure_is_recorded_with_its_traceback(self):
        class Broken:
            @staticmethod
            def collect(settings, conn):
                raise RuntimeError("source down")

        failed, lines, records = self.run_collectors([("broken", Broken)])
        self.assertEqual(failed, ["broken"])
        level, message, collector, detail = records[0]
        self.assertEqual((level, message, collector), ("error", "broken: FAILED: source down", "broken"))
        self.assertIn("RuntimeError: source down", detail)
        self.assertIn("broken: FAILED: source down", lines)


if __name__ == "__main__":
    unittest.main()
