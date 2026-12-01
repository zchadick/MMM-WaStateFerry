"""Tests for the covariate collectors (predictive_helpers/events_*.py). No network, no DB.

Run from the module directory:  python3 -m unittest discover -s tests/python -v
"""

import datetime
import glob
import os
import re
import sys
import tempfile
import unittest

HELPERS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "predictive_helpers")
sys.path.insert(0, HELPERS)

import events_bulletins  # noqa: E402
import events_collect  # noqa: E402
import events_common  # noqa: E402
import events_events  # noqa: E402
import events_traffic  # noqa: E402
import events_weather  # noqa: E402

# Shaped like the real config.js: other modules, a map entry first, then the sailings entry
SAMPLE_CONFIG = """let config = {
	modules: [
		{ module: "clock", position: "top_left" },
		{
			module: "MMM-WaStateFerry",
			config: {
				type: "map",
				map: { upperLeft: { lat: 47.7, lon: -122.6 }, lowerRight: { lat: 47.5, lon: -122.3 }, width: 410 }
			}
		},
		{
			module: "MMM-WaStateFerry",
			config: {
				apiKeys: { wsdot: "TEST-KEY" },
				route: { departingTerminalID: 3, arrivingTerminalID: 7 }, // Bainbridge → Seattle
				display: { maxSailings: 5, updateInterval: 5 * 60 * 1000 },
				predictionDb: {
					host: "db-host",
					user: "db-user",
					password: "p@ss/word!",
					database: "FERRY"
				}
			}
		}
	]
};
if (typeof module !== "undefined") { module.exports = config; }
"""


def write_config(text):
    f = tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8")
    f.write(text)
    f.close()
    return f.name


class FakeConnection:
    """Records every SQL statement and the rows inserted."""

    def __init__(self, select_result=()):
        self.statements = []
        self.inserted = []
        self.params = []
        self.select_result = list(select_result)

    def cursor(self):
        conn = self

        class Cursor:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def execute(self, sql, params=None):
                conn.statements.append(sql)
                conn.params.append(params)

            def fetchall(self):
                return conn.select_result

            def executemany(self, sql, rows):
                conn.statements.append(sql)
                conn.inserted.extend(rows)

        return Cursor()


NOW = datetime.datetime(2026, 11, 10, 20, 30, 0)
SETTINGS = {"wsdot_key": "TEST-KEY", "departing_terminal_id": 3, "arriving_terminal_id": 7}


class ReadSettingsTest(unittest.TestCase):
    def test_reads_the_values_the_collectors_need_from_the_sailings_entry(self):
        path = write_config(SAMPLE_CONFIG)
        try:
            settings = events_common.read_settings(path)
        finally:
            os.unlink(path)
        self.assertEqual(settings, {
            "wsdot_key": "TEST-KEY", "google_key": None, "ticketmaster_key": None, "departing_terminal_id": 3, "arriving_terminal_id": 7,
            "db_host": "db-host", "db_port": 3306, "db_user": "db-user", "db_password": "p@ss/word!"})

    def test_port_is_read_when_set(self):
        path = write_config(SAMPLE_CONFIG.replace('database: "FERRY"', 'database: "FERRY",\n\t\t\t\t\tport: 3307'))
        try:
            self.assertEqual(events_common.read_settings(path)["db_port"], 3307)
        finally:
            os.unlink(path)

    def test_a_missing_value_fails_clearly_naming_the_setting(self):
        path = write_config(SAMPLE_CONFIG.replace('wsdot: "TEST-KEY"', ""))
        try:
            with self.assertRaisesRegex(events_common.SettingsError, r"apiKeys\.wsdot not found"):
                events_common.read_settings(path)
        finally:
            os.unlink(path)

    def test_the_google_key_is_read_when_present(self):
        path = write_config(SAMPLE_CONFIG.replace('wsdot: "TEST-KEY"', 'wsdot: "TEST-KEY", google: "G-KEY"'))
        try:
            self.assertEqual(events_common.read_settings(path)["google_key"], "G-KEY")
        finally:
            os.unlink(path)

    def test_the_config_path_can_come_from_FERRY_CONFIG(self):
        path = write_config(SAMPLE_CONFIG)
        os.environ["FERRY_CONFIG"] = path
        try:
            self.assertEqual(events_common.read_settings()["wsdot_key"], "TEST-KEY")
        finally:
            del os.environ["FERRY_CONFIG"]
            os.unlink(path)


class BulletinsTest(unittest.TestCase):
    def test_fetches_alerts_and_both_terminals_bulletins_and_keeps_raw_responses(self):
        urls = []

        def fetch(url):
            urls.append(url)
            if "terminalbulletins/7" in url:
                return 500, "server error"   # HTTP errors are kept too
            if "terminalbulletins/3" in url:
                return None, None            # no response at all
            return 200, '[{"BulletinID": 1}]'

        rows = events_bulletins.build_rows(SETTINGS, fetch, NOW)
        self.assertEqual([u.split("?")[0] for u in urls], [
            "https://www.wsdot.wa.gov/ferries/api/schedule/rest/alerts",
            "https://www.wsdot.wa.gov/ferries/api/terminals/rest/terminalbulletins/3",
            "https://www.wsdot.wa.gov/ferries/api/terminals/rest/terminalbulletins/7"])
        self.assertTrue(all(u.endswith("?apiaccesscode=TEST-KEY") for u in urls))
        self.assertEqual(rows, [
            [NOW, "alerts", None, 200, '[{"BulletinID": 1}]'],
            [NOW, "terminalbulletins", 3, None, None],
            [NOW, "terminalbulletins", 7, 500, "server error"]])

    def test_collect_creates_the_table_if_needed_and_inserts_one_row_per_response(self):
        conn = FakeConnection()
        written = events_bulletins.collect(SETTINGS, conn, fetch=lambda url: (200, "[]"), now=NOW)
        self.assertEqual(written, 3)
        self.assertEqual(conn.statements[0], "CREATE DATABASE IF NOT EXISTS `FERRY_COVARIATES`")
        self.assertIn("CREATE TABLE IF NOT EXISTS `FERRY_COVARIATES`.`bulletin_snapshots`", conn.statements[1])
        self.assertTrue(conn.statements[2].startswith(
            "INSERT INTO `FERRY_COVARIATES`.`bulletin_snapshots` (snapshot_utc, endpoint, terminal_id, http_status, body)"))
        self.assertEqual(len(conn.inserted), 3)


LOCATIONS = '[{"TerminalID": 3, "Latitude": 47.622, "Longitude": -122.509}, {"TerminalID": 7, "Latitude": 47.602, "Longitude": -122.338}, {"TerminalID": 1, "Latitude": 48.5, "Longitude": -122.6}]'


def weather_fetch(urls, wsdot=(200, LOCATIONS), weather=(200, '{"current": {}}')):
    def fetch(url):
        urls.append(url)
        return wsdot if "terminallocations" in url else weather
    return fetch


class WeatherTest(unittest.TestCase):
    def test_a_normal_run_gets_coordinates_from_wsdot_then_current_weather_at_both_terminals(self):
        urls = []
        rows = events_weather.current_rows(SETTINGS, weather_fetch(urls), NOW)
        self.assertEqual(urls[0], "https://www.wsdot.wa.gov/ferries/api/terminals/rest/terminallocations?apiaccesscode=TEST-KEY")
        fields = ",".join(events_weather.FIELDS)
        self.assertEqual(urls[1:], [
            f"https://api.open-meteo.com/v1/forecast?latitude=47.622&longitude=-122.509&current={fields}&timezone=GMT",
            f"https://api.open-meteo.com/v1/forecast?latitude=47.602&longitude=-122.338&current={fields}&timezone=GMT"])
        self.assertEqual(rows, [
            [NOW, "current", 3, 47.622, -122.509, None, None, 200, '{"current": {}}'],
            [NOW, "current", 7, 47.602, -122.338, None, None, 200, '{"current": {}}']])

    def test_the_run_fails_clearly_when_wsdot_has_no_coordinates(self):
        with self.assertRaisesRegex(events_weather.WeatherError, r"unavailable from WSDOT \(HTTP 503\)"):
            events_weather.current_rows(SETTINGS, weather_fetch([], wsdot=(503, "down")), NOW)
        with self.assertRaisesRegex(events_weather.WeatherError, r"no coordinates for terminal 7"):
            events_weather.current_rows(SETTINGS, weather_fetch([], wsdot=(200, '[{"TerminalID": 3, "Latitude": 1, "Longitude": 2}]')), NOW)

    def test_an_open_meteo_error_is_stored_like_any_response(self):
        rows = events_weather.current_rows(SETTINGS, weather_fetch([], weather=(None, None)), NOW)
        self.assertEqual([r[7:] for r in rows], [[None, None], [None, None]])

    def test_backfill_requests_the_utc_dates_covering_the_seattle_dates_hourly(self):
        urls = []
        start, end = datetime.date(2026, 10, 31), datetime.date(2026, 11, 1)  # spans the end of daylight time
        rows = events_weather.backfill_rows(SETTINGS, weather_fetch(urls), NOW, start, end)
        fields = ",".join(events_weather.FIELDS)
        # Seattle Oct 31 00:00 PDT = Oct 31 07:00 UTC; Nov 2 00:00 PST = Nov 2 08:00 UTC
        self.assertEqual(urls[1], "https://historical-forecast-api.open-meteo.com/v1/forecast?latitude=47.622&longitude=-122.509"
                                  f"&start_date=2026-10-31&end_date=2026-11-02&hourly={fields}&timezone=GMT")
        self.assertEqual([r[:7] for r in rows], [
            [NOW, "backfill", 3, 47.622, -122.509, start, end],
            [NOW, "backfill", 7, 47.602, -122.338, start, end]])

    def test_collect_and_backfill_write_to_weather_snapshots(self):
        conn = FakeConnection()
        self.assertEqual(events_weather.collect(SETTINGS, conn, fetch=weather_fetch([]), now=NOW), 2)
        events_weather.backfill(SETTINGS, conn, datetime.date(2026, 10, 20), datetime.date(2026, 10, 21), fetch=weather_fetch([]), now=NOW)
        self.assertIn("CREATE TABLE IF NOT EXISTS `FERRY_COVARIATES`.`weather_snapshots`", conn.statements[1])
        self.assertTrue(conn.statements[2].startswith("INSERT INTO `FERRY_COVARIATES`.`weather_snapshots` (snapshot_utc, source, terminal_id"))
        self.assertEqual([r[1] for r in conn.inserted], ["current", "current", "backfill", "backfill"])
        with self.assertRaisesRegex(ValueError, "before the start"):
            events_weather.backfill(SETTINGS, conn, datetime.date(2026, 10, 21), datetime.date(2026, 10, 20), fetch=weather_fetch([]))

    def test_gaps_lists_half_hours_without_a_snapshot_per_terminal_and_only_reads(self):
        # Seattle Nov 10 (PST) = Nov 10 08:00 UTC to Nov 11 08:00 UTC; "now" is 10:00 UTC, so 4 slots so far
        day = datetime.date(2026, 11, 10)
        t = lambda h, m: datetime.datetime(2026, 11, 10, h, m)
        snapshots = [(3, t(8, 1)), (3, t(8, 31)), (3, t(9, 31)),   # terminal 3 misses 09:00-09:30
                     (7, t(8, 1))]                                   # terminal 7 misses 08:30-10:00
        conn = FakeConnection(select_result=snapshots)
        found = events_weather.gaps(SETTINGS, conn, day, day, now=t(10, 0))
        self.assertEqual(found, [(3, t(9, 0), t(9, 30)), (7, t(8, 30), t(10, 0))])
        self.assertTrue(all(sql.lstrip().upper().startswith("SELECT") for sql in conn.statements), conn.statements)
        self.assertEqual(conn.params[0], (t(8, 0), t(10, 0)))


class RunnerTest(unittest.TestCase):
    def test_a_failing_collector_is_logged_and_the_others_still_run(self):
        ran = []

        class Broken:
            @staticmethod
            def collect(settings, conn):
                raise RuntimeError("source down")

        class Working:
            @staticmethod
            def collect(settings, conn):
                ran.append("working")
                return 2

        lines = []
        failed = events_collect.run(SETTINGS, FakeConnection(), [("broken", Broken), ("working", Working)], log=lines.append)
        self.assertEqual(failed, ["broken"])
        self.assertEqual(ran, ["working"])
        self.assertIn("broken: FAILED: source down", lines)
        self.assertIn("working: 2 row(s) written", lines)

    def test_every_collector_is_registered(self):
        self.assertEqual([name for name, _ in events_collect.COLLECTORS], ["bulletins", "weather", "traffic", "events"])


TRAFFIC_SETTINGS = dict(SETTINGS, google_key="G-KEY")
ROUTES_OK = '{"routes": [{"duration": "128s", "staticDuration": "113s"}]}'


def traffic_post(calls, response=(200, ROUTES_OK)):
    def post(url, payload, headers):
        calls.append((url, payload, headers))
        return response
    return post


class TrafficConnection(FakeConnection):
    """Answers the guards' reads: the last call's time, then the day's and month's call counts."""

    def __init__(self, last=None, today=0, month=0):
        super().__init__()
        self.answers = [[(last,)], [(today,)], [(month,)]]

    def cursor(self):
        cursor = super().cursor()
        conn = self
        cursor.fetchall = lambda: conn.answers.pop(0)
        return cursor


# 2026-12-01 19:00 UTC = 11:00 Seattle (PST)
DAY = datetime.datetime(2026, 12, 1, 19, 0)


class TrafficTest(unittest.TestCase):
    def test_one_pro_only_request_per_terminal_asking_only_for_the_two_durations(self):
        calls = []
        rows = events_traffic.build_rows(TRAFFIC_SETTINGS, traffic_post(calls), DAY)
        self.assertEqual(len(calls), 2)
        for url, payload, headers in calls:
            self.assertEqual(url, "https://routes.googleapis.com/directions/v2:computeRoutes")
            self.assertEqual(headers, {"X-Goog-Api-Key": "G-KEY", "X-Goog-FieldMask": "routes.duration,routes.staticDuration"})
            # Exactly these keys: anything else (tolls, two-wheeler, large vehicle, polyline traffic,
            # extra computations) could move the call to the Enterprise SKU
            self.assertEqual(set(payload), {"origin", "destination", "travelMode", "routingPreference"})
            self.assertEqual((payload["travelMode"], payload["routingPreference"]), ("DRIVE", "TRAFFIC_AWARE"))
        self.assertEqual([c[1]["origin"]["location"]["latLng"] for c in calls], [
            {"latitude": 47.6230914, "longitude": -122.5110112},   # terminal 3 (Bainbridge) departs first
            {"latitude": 47.603136, "longitude": -122.3376466}])
        self.assertEqual(rows, [[DAY, 3, "out", 1.133, 200, None], [DAY, 7, "out", 1.133, 200, None]])

    def test_only_the_score_is_kept_never_travel_times_or_raw_responses(self):
        rows = events_traffic.build_rows(TRAFFIC_SETTINGS, traffic_post([]), DAY)
        for row in rows:
            self.assertFalse(any(isinstance(v, str) and ("128" in v or "routes" in v) for v in row), row)
        self.assertEqual(events_traffic.COLUMNS, ["snapshot_utc", "terminal_id", "direction", "ratio", "http_status", "error"])

    def test_failures_store_no_score_and_a_short_error(self):
        self.assertEqual(events_traffic.score(None, None), (None, "no response"))
        self.assertEqual(events_traffic.score(403, "x" * 900), (None, "x" * 500))
        self.assertEqual(events_traffic.score(200, '{"routes": []}')[0], None)
        self.assertEqual(events_traffic.score(200, '{"routes": [{"duration": "5s", "staticDuration": "0s"}]}'),
                         (None, "zero no-traffic duration"))

    def test_a_missing_google_key_fails_clearly(self):
        with self.assertRaisesRegex(events_traffic.TrafficError, r"apiKeys\.google not found"):
            events_traffic.build_rows(SETTINGS, traffic_post([]), DAY)

    def test_terminals_without_a_route_are_not_called(self):
        calls = []
        rows = events_traffic.build_rows(dict(TRAFFIC_SETTINGS, departing_terminal_id=1), traffic_post(calls), DAY)
        self.assertEqual([r[1] for r in rows], [7])

    def test_service_hours_are_4_30_am_to_1_30_am_seattle_time(self):
        pst = lambda h, m: datetime.datetime(2026, 12, 2, h, m) + datetime.timedelta(hours=8)  # Seattle → UTC
        self.assertTrue(events_traffic.in_service_hours(pst(4, 30)))
        self.assertTrue(events_traffic.in_service_hours(pst(23, 59)))
        self.assertTrue(events_traffic.in_service_hours(pst(1, 29)))
        self.assertFalse(events_traffic.in_service_hours(pst(1, 30)))
        self.assertFalse(events_traffic.in_service_hours(pst(4, 29)))

    def test_collect_calls_and_inserts_when_every_guard_allows_it(self):
        conn = TrafficConnection(last=DAY - datetime.timedelta(minutes=30), today=10, month=100)
        calls = []
        self.assertEqual(events_traffic.collect(TRAFFIC_SETTINGS, conn, post=traffic_post(calls), now=DAY, log=lambda _: None), 2)
        self.assertEqual(len(calls), 2)
        self.assertIn("CREATE TABLE IF NOT EXISTS `FERRY_COVARIATES`.`traffic_scores`", conn.statements[1])
        self.assertTrue(conn.statements[-1].startswith("INSERT INTO `FERRY_COVARIATES`.`traffic_scores`"))
        # The day and month counts start at Pacific midnight (08:00 UTC in PST)
        self.assertEqual(conn.params[3:5], [(datetime.datetime(2026, 12, 1, 8, 0),), (datetime.datetime(2026, 12, 1, 8, 0),)])

    def test_each_guard_stops_the_run_before_any_call(self):
        cases = [
            (dict(), DAY.replace(hour=11), "outside service hours"),   # 03:00 Seattle
            (dict(last=DAY - datetime.timedelta(minutes=20)), DAY, "under 30 min ago"),
            (dict(today=89), DAY, "daily limit (90 calls) reached"),
            (dict(today=0, month=4499), DAY, "monthly limit (4500 calls) reached"),
        ]
        for guard, now, expected in cases:
            calls, lines = [], []
            conn = TrafficConnection(**guard)
            self.assertEqual(events_traffic.collect(TRAFFIC_SETTINGS, conn, post=traffic_post(calls), now=now, log=lines.append), 0)
            self.assertEqual(calls, [], expected)
            self.assertIn(expected, lines[0])
            self.assertFalse(any(s.startswith("INSERT") for s in conn.statements))

    def test_the_limits_stay_inside_the_pro_free_tier(self):
        # 5,000 free Pro calls a month; the monthly guard and 31 full days both stay under it
        self.assertLess(events_traffic.MONTHLY_LIMIT, 5000)
        self.assertLess(events_traffic.DAILY_LIMIT * 31, 5000)
        self.assertLess(events_traffic.DAILY_LIMIT, 150)   # below the Google Cloud quota
        # a full day of rounds fits under the daily limit, so collection isn't cut short
        window_min = 21 * 60
        rounds = window_min // int(events_traffic.INTERVAL.total_seconds() // 60)
        self.assertLessEqual(rounds * 2, events_traffic.DAILY_LIMIT)


EVENT_SETTINGS = dict(SETTINGS, ticketmaster_key="TM-KEY")


def page_body(page, total):
    return '{"_embedded": {"events": []}, "page": {"number": %d, "totalPages": %d}}' % (page, total)


class EventsLastConnection(FakeConnection):
    """Answers the interval check with the last successful snapshot time."""

    def __init__(self, last=None):
        super().__init__(select_result=[(last,)])


class EventsTest(unittest.TestCase):
    def test_asks_for_the_next_60_days_within_a_mile_of_the_stadiums(self):
        urls = []
        events_events.build_rows(EVENT_SETTINGS, lambda url: (urls.append(url), (200, page_body(0, 1)))[1], NOW)
        self.assertEqual(urls, ["https://app.ticketmaster.com/discovery/v2/events.json?apikey=TM-KEY"
                                "&latlong=47.5935%2C-122.3325&radius=1&unit=miles"
                                "&startDateTime=2026-11-10T20%3A30%3A00Z&endDateTime=2027-01-09T20%3A30%3A00Z"
                                "&size=200&page=0&sort=date%2Casc"])

    def test_every_page_is_stored_raw_up_to_the_page_cap(self):
        rows = events_events.build_rows(EVENT_SETTINGS, lambda url: (200, page_body(0, 3)), NOW)
        self.assertEqual([r[:3] for r in rows], [[NOW, 0, 200], [NOW, 1, 200], [NOW, 2, 200]])
        rows = events_events.build_rows(EVENT_SETTINGS, lambda url: (200, page_body(0, 50)), NOW)
        self.assertEqual(len(rows), events_events.MAX_PAGES)

    def test_an_error_is_stored_and_ends_the_run(self):
        rows = events_events.build_rows(EVENT_SETTINGS, lambda url: (429, "rate limited"), NOW)
        self.assertEqual(rows, [[NOW, 0, 429, "rate limited"]])

    def test_without_a_key_the_collector_is_skipped_and_touches_nothing(self):
        conn, lines = FakeConnection(), []
        self.assertEqual(events_events.collect(SETTINGS, conn, fetch=None, now=NOW, log=lines.append), 0)
        self.assertEqual(conn.statements, [])
        self.assertIn("no apiKeys.ticketmaster", lines[0])

    def test_calls_at_most_once_per_interval(self):
        calls = []
        fetch = lambda url: (calls.append(url), (200, page_body(0, 1)))[1]
        recent = EventsLastConnection(last=NOW - datetime.timedelta(hours=5))
        self.assertEqual(events_events.collect(EVENT_SETTINGS, recent, fetch=fetch, now=NOW), 0)
        self.assertEqual(calls, [])
        due = EventsLastConnection(last=NOW - datetime.timedelta(hours=6))
        self.assertEqual(events_events.collect(EVENT_SETTINGS, due, fetch=fetch, now=NOW), 1)
        self.assertIn("CREATE TABLE IF NOT EXISTS `FERRY_COVARIATES`.`event_snapshots`", due.statements[1])
        self.assertTrue(due.statements[-1].startswith("INSERT INTO `FERRY_COVARIATES`.`event_snapshots`"))


class InsertOnlyTest(unittest.TestCase):
    def test_no_collector_code_can_delete_or_overwrite_data(self):
        # Owner's rule: Claude never deletes or overwrites data in FERRY or FERRY_COVARIATES
        forbidden = re.compile(r"\b(DELETE\s+FROM|DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE\b|UPDATE\s+\S+\s+SET"
                               r"|REPLACE\s+INTO|ALTER\s+TABLE|INSERT\s+.*?ON\s+DUPLICATE)", re.I | re.S)
        paths = glob.glob(os.path.join(HELPERS, "events_*.py"))
        self.assertGreater(len(paths), 0)
        for path in paths:
            with open(path, encoding="utf-8") as f:
                code = f.read()
            match = forbidden.search(code)
            self.assertIsNone(match, f"{os.path.basename(path)}: {match and match.group(0)}")
        # The check itself catches such statements
        self.assertIsNotNone(forbidden.search('cursor.execute("DELETE FROM `FERRY_COVARIATES`.`t`")'))


if __name__ == "__main__":
    unittest.main()
