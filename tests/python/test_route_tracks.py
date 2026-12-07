"""Tests for the route-track builder (map/build_route_tracks.py), on made-up vessel positions.
No DB or network.

Run from the module directory:  python3 -m unittest discover -s tests/python
"""

import csv
import datetime
import io
import json
import math
import os
import random
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

MAP_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "map")
sys.path.insert(0, MAP_DIR)

import build_route_tracks as rt  # noqa: E402

COLUMNS = ["vessel_id", "timestamp", "lat", "lon", "departing_terminal_id", "departing_terminal_name",
           "arriving_terminal_id", "arriving_terminal_name", "at_dock", "in_service", "left_dock", "eta"]
T0 = datetime.datetime(2026, 11, 2, 16, 0, tzinfo=datetime.timezone.utc)
LAT0 = 47.6
M_PER_DEG_LAT = math.radians(1) * rt.EARTH_RADIUS_M
M_PER_DEG_LON = M_PER_DEG_LAT * math.cos(math.radians(LAT0))

# Terminal 1 at the origin, terminal 2 reached by going 4 km east, then 3 km north (an L, 7 km).
TERMINALS = {1: ("Alpha", (0.0, 0.0)), 2: ("Bravo", (4000.0, 3000.0))}
L_PATH = [(0.0, 0.0), (4000.0, 0.0), (4000.0, 3000.0)]


def latlon(x, y):
    return (LAT0 + y / M_PER_DEG_LAT, -122.4 + x / M_PER_DEG_LON)


def iso(t):
    return t.strftime("%Y-%m-%dT%H:%M:%SZ") if t else ""


def along(path, d):
    """Point d meters along the polyline."""
    for (x0, y0), (x1, y1) in zip(path, path[1:]):
        length = math.hypot(x1 - x0, y1 - y0)
        if d <= length:
            f = d / length
            return (x0 + f * (x1 - x0), y0 + f * (y1 - y0))
        d -= length
    return path[-1]


def row(vessel, t, xy, dep, arr, at_dock, left=None, eta=None, in_service=True):
    lat, lon = latlon(*xy)
    return {"vessel_id": vessel, "timestamp": iso(t), "lat": lat, "lon": lon,
            "departing_terminal_id": dep if dep is not None else "", "departing_terminal_name": TERMINALS[dep][0] if dep else "",
            "arriving_terminal_id": arr if arr is not None else "", "arriving_terminal_name": TERMINALS[arr][0] if arr else "",
            "at_dock": "true" if at_dock else "false", "in_service": "true" if in_service else "false",
            "left_dock": iso(left), "eta": iso(eta)}


def crossing_rows(vessel, start, dep, arr, minutes=20, sample_s=300, offset_s=0, slow_first_half=False,
                  scatter_m=0.0, rng=None, dock_at=None, eta_minutes=None):
    """Rows for one crossing: docked at dep, under way every `sample_s` (starting `offset_s` after
    leaving), docked at the arriving terminal (or `dock_at`). With slow_first_half the first half of
    the distance takes 3/4 of the time."""
    path = L_PATH if dep == 1 else list(reversed(L_PATH))
    total_m = 7000.0
    duration = minutes * 60
    eta = start + datetime.timedelta(minutes=eta_minutes if eta_minutes is not None else minutes)
    rows = [row(vessel, start - datetime.timedelta(minutes=5), path[0], dep, arr, True)]
    t = offset_s if offset_s else sample_s
    while t < duration:
        f = t / duration
        if slow_first_half:
            share = f / 0.75 * 0.5 if f <= 0.75 else 0.5 + (f - 0.75) / 0.25 * 0.5
        else:
            share = f
        x, y = along(path, share * total_m)
        if scatter_m and rng:
            x += rng.uniform(-scatter_m, scatter_m)
            y += rng.uniform(-scatter_m, scatter_m)
        rows.append(row(vessel, start + datetime.timedelta(seconds=t), (x, y), dep, arr, False, left=start, eta=eta))
        t += sample_s
    end_terminal = dock_at if dock_at is not None else arr
    rows.append(row(vessel, start + datetime.timedelta(seconds=duration + 60), TERMINALS[end_terminal][1],
                    end_terminal, dep, True))
    return rows


def write_csv(rows, columns=COLUMNS):
    f = tempfile.NamedTemporaryFile("w", suffix=".csv", delete=False, newline="")
    w = csv.DictWriter(f, fieldnames=columns, extrasaction="ignore")
    w.writeheader()
    for r in rows:
        w.writerow(r)
    f.close()
    return f.name


def many_crossings(count=40, **kwargs):
    """`count` crossings each way, sampled at staggered moments so together they cover the route."""
    rows = []
    for i in range(count):
        start = T0 + datetime.timedelta(hours=i)
        offset = 30 + (i * 37) % 270
        rows += crossing_rows("A", start, 1, 2, offset_s=offset, **kwargs)
        rows += crossing_rows("B", start + datetime.timedelta(minutes=30), 2, 1, offset_s=offset, **kwargs)
    return rows


def distance_to_path(xy, path):
    best = math.inf
    for (x0, y0), (x1, y1) in zip(path, path[1:]):
        dx, dy = x1 - x0, y1 - y0
        f = max(0.0, min(1.0, ((xy[0] - x0) * dx + (xy[1] - y0) * dy) / (dx * dx + dy * dy)))
        best = min(best, math.hypot(xy[0] - x0 - f * dx, xy[1] - y0 - f * dy))
    return best


def to_xy(lon, lat):
    return ((lon + 122.4) * M_PER_DEG_LON, (lat - LAT0) * M_PER_DEG_LAT)


class ReadPositionsTest(unittest.TestCase):
    def test_dedupes_skips_out_of_service_and_sorts(self):
        start = T0
        rows = crossing_rows("B", start, 1, 2) + crossing_rows("A", start, 1, 2)
        rows.append(dict(rows[1]))  # duplicate (same vessel and time)
        rows.append(row("C", start, (10, 10), 1, 2, False, left=start, eta=start, in_service=False))
        path = write_csv(rows)
        try:
            positions = rt.read_positions(path)
        finally:
            os.unlink(path)
        self.assertEqual(len(positions), len(rows) - 2)
        self.assertEqual([p["vessel"] for p in positions], sorted(p["vessel"] for p in positions))
        self.assertNotIn("C", {p["vessel"] for p in positions})
        times = [p["time"] for p in positions if p["vessel"] == "A"]
        self.assertEqual(times, sorted(times))

    def test_times_in_iso_or_wsf_format(self):
        expected = datetime.datetime(2026, 12, 6, 22, 16, 17, tzinfo=datetime.timezone.utc)
        self.assertEqual(rt.parse_time("/Date(1796595377000-0800)/"), expected)
        self.assertEqual(rt.parse_time("2026-12-06T22:16:17Z"), expected)
        self.assertEqual(rt.parse_time("2026-12-06T14:16:17-08:00"), expected)
        self.assertIsNone(rt.parse_time(""))

    def test_missing_column_is_an_error(self):
        path = write_csv([], columns=[c for c in COLUMNS if c != "eta"])
        try:
            with self.assertRaisesRegex(ValueError, "eta"):
                rt.read_positions(path)
        finally:
            os.unlink(path)

    def test_in_service_column_is_optional(self):
        path = write_csv(crossing_rows("A", T0, 1, 2), columns=[c for c in COLUMNS if c != "in_service"])
        try:
            self.assertTrue(rt.read_positions(path))
        finally:
            os.unlink(path)


def positions_from(rows):
    path = write_csv(rows)
    try:
        return rt.read_positions(path)
    finally:
        os.unlink(path)


class CrossingsTest(unittest.TestCase):
    def test_complete_crossing_and_time_fractions(self):
        crossings = rt.find_crossings(positions_from(crossing_rows("A", T0, 1, 2, minutes=20)))
        self.assertEqual(len(crossings), 1)
        c = crossings[0]
        self.assertEqual((c["dep"], c["arr"]), (1, 2))
        self.assertEqual(c["duration_s"], 1200)
        self.assertEqual([round(t, 3) for _, _, t in c["points"]], [0.25, 0.5, 0.75])

    def test_duration_uses_last_eta_and_fractions_are_capped_at_1(self):
        rows = crossing_rows("A", T0, 1, 2, minutes=20, eta_minutes=12)
        rows[1]["eta"] = iso(T0 + datetime.timedelta(minutes=30))  # an early, later-revised estimate
        c = rt.find_crossings(positions_from(rows))[0]
        self.assertEqual(c["duration_s"], 12 * 60)
        self.assertEqual(max(t for _, _, t in c["points"]), 1.0)

    def test_directions_are_kept_apart(self):
        rows = crossing_rows("A", T0, 1, 2) + crossing_rows("A", T0 + datetime.timedelta(hours=1), 2, 1)
        crossings = rt.find_crossings(positions_from(rows))
        self.assertEqual(sorted((c["dep"], c["arr"]) for c in crossings), [(1, 2), (2, 1)])

    def test_crossing_that_docks_elsewhere_is_dropped(self):
        TERMINALS[3] = ("Charlie", (9000.0, 9000.0))
        try:
            rows = crossing_rows("A", T0, 1, 2, dock_at=3)
            self.assertEqual(rt.find_crossings(positions_from(rows)), [])
        finally:
            del TERMINALS[3]

    def test_crossing_without_docking_or_eta_is_dropped(self):
        unfinished = crossing_rows("A", T0, 1, 2)[:-1]
        self.assertEqual(rt.find_crossings(positions_from(unfinished)), [])
        no_eta = crossing_rows("A", T0, 1, 2)
        for r in no_eta:
            r["eta"] = ""
        self.assertEqual(rt.find_crossings(positions_from(no_eta)), [])

    def test_terminal_points_are_where_vessels_dock(self):
        terminals = rt.terminal_points(positions_from(crossing_rows("A", T0, 1, 2)))
        for tid in (1, 2):
            x, y = to_xy(terminals[tid][1], terminals[tid][0])
            self.assertLess(math.dist((x, y), TERMINALS[tid][1]), 0.5)


class BuildTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        rng = random.Random(7)
        cls.tracks, cls.skipped = rt.build_all(positions_from(many_crossings(scatter_m=60, rng=rng)),
                                               generated_at="2026-12-07T00:00:00Z")

    def props(self, key):
        return self.tracks[key]["features"][0]["properties"]

    def coords(self, key):
        return self.tracks[key]["features"][0]["geometry"]["coordinates"]

    def test_one_track_per_direction(self):
        self.assertEqual(sorted(self.tracks), [(1, 2), (2, 1)])
        self.assertEqual(self.skipped, [])
        p = self.props((1, 2))
        self.assertEqual((p["fromTerminalId"], p["fromTerminalName"], p["toTerminalId"], p["toTerminalName"]),
                         (1, "Alpha", 2, "Bravo"))
        self.assertEqual(p["crossingCount"], 40)
        self.assertEqual(p["typicalDurationSeconds"], 1200)
        self.assertEqual(p["sourceDateRange"], ["2026-11-02", "2026-11-04"])

    def test_geojson_shape_and_lists_line_up(self):
        for key, track in self.tracks.items():
            self.assertEqual(track["type"], "FeatureCollection")
            feature = track["features"][0]
            self.assertEqual(feature["geometry"]["type"], "LineString")
            n = len(feature["geometry"]["coordinates"])
            self.assertEqual(len(feature["properties"]["distanceFraction"]), n)
            self.assertEqual(len(feature["properties"]["timeFraction"]), n)

    def test_starts_and_ends_at_terminals_in_lon_lat_order(self):
        for (dep, arr) in self.tracks:
            first, last = self.coords((dep, arr))[0], self.coords((dep, arr))[-1]
            self.assertLess(math.dist(to_xy(*first), TERMINALS[dep][1]), 1)
            self.assertLess(math.dist(to_xy(*last), TERMINALS[arr][1]), 1)
            self.assertLess(first[0], -100)  # longitude first

    def test_fractions_run_0_to_1_and_never_decrease(self):
        for key in self.tracks:
            for name in ("distanceFraction", "timeFraction"):
                values = self.props(key)[name]
                self.assertEqual((values[0], values[-1]), (0, 1), name)
                self.assertTrue(all(a <= b for a, b in zip(values, values[1:])), name)

    def test_line_follows_the_route_with_100_m_spacing(self):
        for key in self.tracks:
            xy = [to_xy(*c) for c in self.coords(key)]
            steps = [math.dist(a, b) for a, b in zip(xy, xy[1:])]
            self.assertLessEqual(max(steps), rt.SPACING_M + 0.5)
            self.assertLess(max(distance_to_path(p, L_PATH) for p in xy), 150)
            self.assertLess(min(math.dist(p, (4000.0, 0.0)) for p in xy), 200)  # goes round the corner
            self.assertAlmostEqual(self.props(key)["totalDistanceMeters"], 7000, delta=350)


class TimeFractionTest(unittest.TestCase):
    def test_slow_first_half_shows_in_time_fraction(self):
        tracks, _ = rt.build_all(positions_from(many_crossings(slow_first_half=True)))
        p = tracks[(1, 2)]["features"][0]["properties"]
        half = min(range(len(p["distanceFraction"])), key=lambda k: abs(p["distanceFraction"][k] - 0.5))
        self.assertAlmostEqual(p["timeFraction"][half], 0.75, delta=0.05)

    def test_increasing_fit(self):
        def fit(values, weights):
            return [round(v, 9) for v in rt.increasing_fit(values, weights)]
        self.assertEqual(fit([0, 0.4, 0.2, 1], [1, 1, 1, 1]), [0, 0.3, 0.3, 1])
        self.assertEqual(fit([0, 0.4, 0.2, 1], [1, 3, 1, 1]), [0, 0.35, 0.35, 1])


def fake_crossings(minutes):
    return [{"dep": 1, "arr": 2, "duration_s": m * 60, "n": i} for i, m in enumerate(minutes)]


class LongCrossingsTest(unittest.TestCase):
    def test_leaves_out_crossings_over_150_percent_of_the_median(self):
        crossings = fake_crossings([20] * 18 + [30, 31])  # median 20 -> limit 30; exactly 30 is kept
        kept, removed = rt.remove_long_crossings(crossings)
        self.assertEqual(removed, 1)
        self.assertEqual([c["duration_s"] for c in kept], [1200] * 18 + [1800])

    def test_never_more_than_10_percent_longest_first(self):
        crossings = fake_crossings([20] * 15 + [40, 90, 35, 60, 50])  # 5 of 20 too long, cap 2
        kept, removed = rt.remove_long_crossings(crossings)
        self.assertEqual(removed, 2)
        self.assertEqual(sorted(c["duration_s"] // 60 for c in kept), [20] * 15 + [35, 40, 50])
        self.assertEqual([c["n"] for c in kept], sorted(c["n"] for c in kept))  # order kept

    def test_cap_rounds_down(self):
        kept, removed = rt.remove_long_crossings(fake_crossings([20] * 8 + [60]))  # 10% of 9 -> 0
        self.assertEqual((len(kept), removed), (9, 0))
        self.assertEqual(rt.remove_long_crossings([]), ([], 0))

    def test_build_uses_only_the_kept_crossings(self):
        rows = many_crossings(count=20)
        late = T0 + datetime.timedelta(days=5)
        rows += crossing_rows("A", late, 1, 2, minutes=60)  # 3x the usual 20 minutes
        tracks, _ = rt.build_all(positions_from(rows))
        p = tracks[(1, 2)]["features"][0]["properties"]
        self.assertEqual((p["crossingCount"], p["longCrossingsRemoved"]), (20, 1))
        self.assertEqual(p["typicalDurationSeconds"], 1200)
        self.assertEqual(p["sourceDateRange"][1], "2026-11-03")  # not the late one on Nov 7
        self.assertEqual(tracks[(2, 1)]["features"][0]["properties"]["longCrossingsRemoved"], 0)


class CommandLineTest(unittest.TestCase):
    def test_writes_one_file_per_direction(self):
        path = write_csv(many_crossings(count=6))
        with tempfile.TemporaryDirectory() as out:
            try:
                with redirect_stdout(io.StringIO()) as printed:
                    self.assertEqual(rt.main(["build_route_tracks.py", path, out]), 0)
            finally:
                os.unlink(path)
            self.assertEqual(sorted(os.listdir(out)), ["1-2.geojson", "2-1.geojson"])
            with open(os.path.join(out, "1-2.geojson")) as f:
                self.assertEqual(json.load(f)["features"][0]["properties"]["crossingCount"], 6)
            self.assertIn("2 tracks written", printed.getvalue())

    def test_wrong_arguments(self):
        with redirect_stderr(io.StringIO()) as printed:
            self.assertEqual(rt.main(["build_route_tracks.py"]), 2)
        self.assertIn("<positions.csv> <output_dir>", printed.getvalue())


if __name__ == "__main__":
    unittest.main()
