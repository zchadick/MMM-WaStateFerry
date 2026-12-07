"""Builds route tracks (map_data/route_tracks/) from logged vessel positions.

Reads a CSV of vessel positions and writes one GeoJSON file per direction of travel between two
terminals: a line from terminal to terminal, a point about every 100 m, with each point's share of
the route's distance (distanceFraction) and of its crossing time (timeFraction). The input format,
the method and the output format are described in map_data/README.md ("Route tracks").

Usage (Python 3.9+, standard library only):
    python3 map/build_route_tracks.py <positions.csv> <output_dir>
"""

import bisect
import csv
import datetime
import json
import math
import os
import re
import statistics
import sys
from collections import defaultdict

SPACING_M = 100  # distance between track points
FIT_ITERATIONS = 6  # rounds of fitting the line to the point cloud
LONG_CROSSING_RATIO = 1.5  # crossings expected to take longer than this times the direction's median are left out
LONG_CROSSING_MAX_SHARE = 0.10  # ...but never more than this share of a direction's crossings (the longest go first)
FIT_WINDOW_M = 300  # points within this distance (along the line) of a track point pull it sideways
FIT_SIDE_LIMIT_M = 400  # positions farther to the side than this (e.g. another path) don't pull
GUESS_STEPS = 100  # equal shares of each crossing's path used for the first guess
SMOOTH_HALF_WINDOW = 3  # track points on each side averaged when smoothing (about +/-300 m)
EARTH_RADIUS_M = 6371008.8
REQUIRED_COLUMNS = ["vessel_id", "timestamp", "lat", "lon", "departing_terminal_id", "arriving_terminal_id",
                    "at_dock", "left_dock", "eta"]


# ---------- reading ----------

WSF_DATE = re.compile(r"^/Date\((-?\d+)([+-]\d{4})?\)/$")


def parse_time(value):
    """A time in ISO 8601 ("2026-12-07T16:01:10Z", or with an offset) or as the WSF API writes it
    ("/Date(1796657777000-0800)/", milliseconds since 1970 UTC) -> aware datetime; empty -> None."""
    value = (value or "").strip()
    if not value:
        return None
    wsf = WSF_DATE.match(value)
    if wsf:
        return datetime.datetime.fromtimestamp(int(wsf.group(1)) / 1000, datetime.timezone.utc)
    if value.endswith("Z"):
        value = value[:-1] + "+00:00"
    t = datetime.datetime.fromisoformat(value)
    if t.tzinfo is None:
        t = t.replace(tzinfo=datetime.timezone.utc)
    return t


def parse_bool(value):
    return str(value).strip().lower() in ("true", "1", "yes")


def parse_id(value):
    value = (value or "").strip()
    return int(value) if value else None


def read_positions(path):
    """Reads the CSV. Returns position dicts sorted by vessel and time, one per (vessel, time);
    rows with in_service false (when that column is present) are left out."""
    with open(path, newline="") as f:
        reader = csv.DictReader(f)
        missing = [c for c in REQUIRED_COLUMNS if c not in (reader.fieldnames or [])]
        if missing:
            raise ValueError(f"input is missing column(s): {', '.join(missing)}")
        seen = set()
        positions = []
        for row in reader:
            if "in_service" in row and row["in_service"].strip() and not parse_bool(row["in_service"]):
                continue
            p = {
                "vessel": row["vessel_id"].strip(),
                "time": parse_time(row["timestamp"]),
                "lat": float(row["lat"]),
                "lon": float(row["lon"]),
                "dep": parse_id(row["departing_terminal_id"]),
                "dep_name": (row.get("departing_terminal_name") or "").strip(),
                "arr": parse_id(row["arriving_terminal_id"]),
                "arr_name": (row.get("arriving_terminal_name") or "").strip(),
                "at_dock": parse_bool(row["at_dock"]),
                "left_dock": parse_time(row["left_dock"]),
                "eta": parse_time(row["eta"]),
            }
            key = (p["vessel"], p["time"])
            if p["time"] is None or key in seen:
                continue
            seen.add(key)
            positions.append(p)
    positions.sort(key=lambda p: (p["vessel"], p["time"]))
    return positions


# ---------- terminals and crossings ----------

def terminal_points(positions):
    """Each terminal's point: the median position of vessels at the dock there (a vessel at the
    dock reports that terminal as its departing terminal). Returns {id: (lat, lon)}."""
    docked = defaultdict(list)
    for p in positions:
        if p["at_dock"] and p["dep"] is not None:
            docked[p["dep"]].append(p)
    return {tid: (statistics.median(p["lat"] for p in ps), statistics.median(p["lon"] for p in ps))
            for tid, ps in docked.items()}


def terminal_names(positions):
    names = {}
    for p in positions:
        if p["dep"] is not None and p["dep_name"]:
            names[p["dep"]] = p["dep_name"]
        if p["arr"] is not None and p["arr_name"]:
            names[p["arr"]] = p["arr_name"]
    return names


def find_crossings(positions):
    """Splits positions into crossings. A crossing is a vessel's run of under-way positions with the
    same departing terminal, arriving terminal and departure time (left_dock). It is kept only if
    the vessel's next position is at the dock at the arriving terminal and the crossing has an ETA.
    Its expected duration is the last ETA reported before docking minus the departure time.

    Returns a list of dicts: dep, arr, left_dock, duration_s, points [(lat, lon, time_fraction)]."""
    crossings = []
    by_vessel = defaultdict(list)
    for p in positions:
        by_vessel[p["vessel"]].append(p)
    for track in by_vessel.values():
        i = 0
        while i < len(track):
            p = track[i]
            if p["at_dock"] or p["dep"] is None or p["arr"] is None or p["left_dock"] is None:
                i += 1
                continue
            key = (p["dep"], p["arr"], p["left_dock"])
            j = i
            while j < len(track) and not track[j]["at_dock"] and \
                    (track[j]["dep"], track[j]["arr"], track[j]["left_dock"]) == key:
                j += 1
            run = track[i:j]
            following = track[j] if j < len(track) else None
            i = j
            if following is None or not following["at_dock"] or following["dep"] != key[1]:
                continue  # never seen docking at the arriving terminal (diverted, or a gap in the data)
            etas = [q["eta"] for q in run if q["eta"] is not None]
            if not etas:
                continue
            duration_s = (etas[-1] - key[2]).total_seconds()
            if duration_s <= 0:
                continue
            points = []
            for q in run:
                fraction = (q["time"] - key[2]).total_seconds() / duration_s
                points.append((q["lat"], q["lon"], min(1.0, max(0.0, fraction))))
            crossings.append({"dep": key[0], "arr": key[1], "left_dock": key[2],
                              "duration_s": duration_s, "points": points})
    return crossings


# ---------- geometry (a flat local projection in meters, accurate over a route's extent) ----------

class LocalProjection:
    def __init__(self, lat0, lon0):
        self.lat0 = lat0
        self.lon0 = lon0
        self.kx = math.radians(1) * EARTH_RADIUS_M * math.cos(math.radians(lat0))
        self.ky = math.radians(1) * EARTH_RADIUS_M

    def to_xy(self, lat, lon):
        return ((lon - self.lon0) * self.kx, (lat - self.lat0) * self.ky)

    def to_latlon(self, x, y):
        return (self.lat0 + y / self.ky, self.lon0 + x / self.kx)


def cumulative_lengths(line):
    s = [0.0]
    for (x0, y0), (x1, y1) in zip(line, line[1:]):
        s.append(s[-1] + math.hypot(x1 - x0, y1 - y0))
    return s


def resample(line, spacing=SPACING_M):
    """Points every `spacing` meters along the line, keeping both ends (the last step is shorter)."""
    s = cumulative_lengths(line)
    total = s[-1]
    if total == 0:
        return [line[0], line[-1]]
    count = max(1, math.ceil(total / spacing - 1e-9))
    targets = [min(total, k * spacing) for k in range(count)] + [total]
    out = []
    seg = 0
    for t in targets:
        while seg < len(line) - 2 and s[seg + 1] < t:
            seg += 1
        length = s[seg + 1] - s[seg]
        f = 0.0 if length == 0 else (t - s[seg]) / length
        (x0, y0), (x1, y1) = line[seg], line[seg + 1]
        out.append((x0 + f * (x1 - x0), y0 + f * (y1 - y0)))
    return out


def project_onto(line, s, x, y):
    """Where (x, y) falls along `line` (cumulative lengths `s`): (distance along the line of the
    nearest point on it, signed distance from the line, positive to the left of travel)."""
    best_d2 = math.inf
    best = (0.0, 0.0)
    for k in range(len(line) - 1):
        (x0, y0), (x1, y1) = line[k], line[k + 1]
        dx, dy = x1 - x0, y1 - y0
        length2 = dx * dx + dy * dy
        f = 0.0 if length2 == 0 else max(0.0, min(1.0, ((x - x0) * dx + (y - y0) * dy) / length2))
        px, py = x0 + f * dx, y0 + f * dy
        d2 = (x - px) ** 2 + (y - py) ** 2
        if d2 < best_d2:
            length = math.sqrt(length2)
            side = 0.0 if length == 0 else (dx * (y - y0) - dy * (x - x0)) / length
            best_d2 = d2
            best = (s[k] + f * length, side)
    return best


def smooth(line, half_window=SMOOTH_HALF_WINDOW):
    """Moving average over `half_window` points on each side; the ends stay put and the window
    narrows near them."""
    out = [line[0]]
    for k in range(1, len(line) - 1):
        h = min(half_window, k, len(line) - 1 - k)
        part = line[k - h:k + h + 1]
        out.append((sum(p[0] for p in part) / len(part), sum(p[1] for p in part) / len(part)))
    out.append(line[-1])
    return out


def normals(line):
    """Unit vector to the left of travel at each point of the line."""
    out = []
    for k in range(len(line)):
        (x0, y0), (x1, y1) = line[max(0, k - 1)], line[min(len(line) - 1, k + 1)]
        dx, dy = x1 - x0, y1 - y0
        length = math.hypot(dx, dy) or 1.0
        out.append((-dy / length, dx / length))
    return out


def geometric_median(points, rounds=30):
    """The point with the smallest total distance to `points` (Weiszfeld's method). Unlike taking
    the median of x and of y separately, it stays inside one cluster when points form several."""
    x = statistics.median(p[0] for p in points)
    y = statistics.median(p[1] for p in points)
    for _ in range(rounds):
        wsum = wx = wy = 0.0
        for px, py in points:
            d = math.hypot(px - x, py - y)
            if d < 1e-6:
                continue
            wsum += 1 / d
            wx += px / d
            wy += py / d
        if wsum == 0:
            break
        nx, ny = wx / wsum, wy / wsum
        if math.hypot(nx - x, ny - y) < 0.1:
            x, y = nx, ny
            break
        x, y = nx, ny
    return (x, y)


def first_guess(start, end, crossings_xy, steps=GUESS_STEPS):
    """A rough line from the crossings' own paths: each crossing's path (start terminal, its
    positions in order, end terminal) is marked at `steps` equal shares of its length, and the
    guess at each share is the geometric median of the crossings' marks there."""
    marks = [[] for _ in range(steps + 1)]
    for crossing in crossings_xy:
        path = [start] + [(x, y) for x, y, _ in crossing] + [end]
        s = cumulative_lengths(path)
        if s[-1] == 0:
            continue
        seg = 0
        for k in range(steps + 1):
            target = s[-1] * k / steps
            while seg < len(path) - 2 and s[seg + 1] < target:
                seg += 1
            length = s[seg + 1] - s[seg]
            f = 0.0 if length == 0 else min(1.0, (target - s[seg]) / length)
            (x0, y0), (x1, y1) = path[seg], path[seg + 1]
            marks[k].append((x0 + f * (x1 - x0), y0 + f * (y1 - y0)))
    if not marks[0]:
        return [start, end]
    return [start] + [geometric_median(m) for m in marks[1:-1]] + [end]


def fit_line(start, end, crossings_xy):
    """A line from `start` to `end` through the crossings' positions; `crossings_xy` is a list of
    crossings, each a list of (x, y, time_fraction) in time order.

    First guess from the crossings' own paths (first_guess), smoothed. Then a few rounds of: place
    every position along the line, take the median of the sideways distances of the positions near
    each track point (within FIT_WINDOW_M along the line and FIT_SIDE_LIMIT_M to either side, so
    positions on another path don't pull), smooth those shifts, and move the track
    points sideways by them, so the line runs through the middle of the point cloud. Track points
    only move sideways, so scatter in the data doesn't make the line zigzag. Both ends stay on the
    terminals."""
    cloud = [p for crossing in crossings_xy for p in crossing]
    line = resample(smooth(resample(first_guess(start, end, crossings_xy))))
    for _ in range(FIT_ITERATIONS):
        if not cloud or len(line) < 3:
            break
        s = cumulative_lengths(line)
        placed = sorted(project_onto(line, s, x, y) for x, y, _ in cloud)
        along = [p[0] for p in placed]
        shifts = [(0.0, 0.0)]
        for k in range(1, len(line) - 1):
            lo = bisect.bisect_left(along, s[k] - FIT_WINDOW_M)
            hi = bisect.bisect_right(along, s[k] + FIT_WINDOW_M)
            sides = [p[1] for p in placed[lo:hi] if abs(p[1]) <= FIT_SIDE_LIMIT_M]
            shifts.append((statistics.median(sides) if sides else 0.0, 0.0))
        shifts.append((0.0, 0.0))
        shifts = [v for v, _ in smooth(shifts)]
        moved = [(x + d * nx, y + d * ny) for (x, y), (nx, ny), d in zip(line, normals(line), shifts)]
        line = resample(smooth(moved))
    return line


def increasing_fit(values, weights):
    """Closest never-decreasing sequence to `values` (weighted least squares; pool adjacent violators)."""
    blocks = []  # [mean, weight, count]
    for v, w in zip(values, weights):
        blocks.append([v, w, 1])
        while len(blocks) > 1 and blocks[-2][0] > blocks[-1][0]:
            m2, w2, c2 = blocks.pop()
            m1, w1, c1 = blocks.pop()
            blocks.append([(m1 * w1 + m2 * w2) / (w1 + w2), w1 + w2, c1 + c2])
    out = []
    for m, _, c in blocks:
        out.extend([m] * c)
    return out


def time_fractions(line, cloud):
    """Each track point's time fraction: the mean time fraction of the positions whose nearest track
    point it is, made never-decreasing, 0 at the start and 1 at the end. Track points with no
    positions are interpolated by distance from their neighbors."""
    s = cumulative_lengths(line)
    total = s[-1]
    sums = [0.0] * len(line)
    counts = [0] * len(line)
    for x, y, t in cloud:
        along = project_onto(line, s, x, y)[0]
        k = min(range(max(0, bisect.bisect_left(s, along) - 1), min(len(s), bisect.bisect_left(s, along) + 1)),
                key=lambda n: abs(s[n] - along))
        sums[k] += t
        counts[k] += 1
    known = [(0.0, 0.0, 1)] + [(s[k], sums[k] / counts[k], counts[k])
                               for k in range(1, len(line) - 1) if counts[k]] + [(total, 1.0, 1)]
    fitted = increasing_fit([v for _, v, _ in known], [w for _, _, w in known])
    xs = [a for a, _, _ in known]
    out = []
    for k in range(len(line)):
        i = bisect.bisect_left(xs, s[k])
        if i < len(xs) and xs[i] == s[k]:
            v = fitted[i]
        else:
            x0, x1 = xs[i - 1], xs[i]
            v = fitted[i - 1] + (fitted[i] - fitted[i - 1]) * (s[k] - x0) / (x1 - x0)
        out.append(min(1.0, max(0.0, v)))
    out[0], out[-1] = 0.0, 1.0
    return out


# ---------- building ----------

def remove_long_crossings(crossings):
    """Leaves out one direction's crossings whose expected duration is more than
    LONG_CROSSING_RATIO times the median of that direction's crossings (exactly that much is kept).
    At most LONG_CROSSING_MAX_SHARE of the crossings (rounded down) are left out, the longest first.
    Returns (crossings kept, in their original order; number left out)."""
    if not crossings:
        return crossings, 0
    limit = LONG_CROSSING_RATIO * statistics.median(c["duration_s"] for c in crossings)
    too_long = sorted((c for c in crossings if c["duration_s"] > limit), key=lambda c: -c["duration_s"])
    drop = too_long[:math.floor(LONG_CROSSING_MAX_SHARE * len(crossings))]
    dropped = {id(c) for c in drop}
    return [c for c in crossings if id(c) not in dropped], len(drop)


def build_track(dep, arr, crossings, terminals, names, generated_at, long_removed=0):
    """One direction's GeoJSON FeatureCollection, or None if a terminal's dock position is unknown."""
    if dep not in terminals or arr not in terminals:
        return None
    (lat_a, lon_a), (lat_b, lon_b) = terminals[dep], terminals[arr]
    proj = LocalProjection((lat_a + lat_b) / 2, (lon_a + lon_b) / 2)
    crossings_xy = [[proj.to_xy(lat, lon) + (t,) for lat, lon, t in c["points"]] for c in crossings]
    cloud = [p for crossing in crossings_xy for p in crossing]
    line = fit_line(proj.to_xy(lat_a, lon_a), proj.to_xy(lat_b, lon_b), crossings_xy)
    s = cumulative_lengths(line)
    total = s[-1]
    coords = []
    for x, y in line:
        lat, lon = proj.to_latlon(x, y)
        coords.append([round(lon, 6), round(lat, 6)])
    departures = sorted(c["left_dock"] for c in crossings)
    feature = {
        "type": "Feature",
        "geometry": {"type": "LineString", "coordinates": coords},
        "properties": {
            "fromTerminalId": dep,
            "fromTerminalName": names.get(dep, ""),
            "toTerminalId": arr,
            "toTerminalName": names.get(arr, ""),
            "distanceFraction": [round(v / total, 4) if total else 0.0 for v in s],
            "timeFraction": [round(v, 4) for v in time_fractions(line, cloud)],
            "totalDistanceMeters": round(total),
            "typicalDurationSeconds": round(statistics.median(c["duration_s"] for c in crossings)),
            "crossingCount": len(crossings),
            "longCrossingsRemoved": long_removed,
            "positionCount": len(cloud),
            "sourceDateRange": [departures[0].strftime("%Y-%m-%d"), departures[-1].strftime("%Y-%m-%d")],
            "generatedAt": generated_at,
        },
    }
    return {"type": "FeatureCollection", "features": [feature]}


def build_all(positions, generated_at=None):
    """{(dep, arr): FeatureCollection} for every direction with at least one complete crossing,
    built from its crossings minus the unusually long ones (remove_long_crossings). Directions whose
    terminal dock positions are unknown are reported in the second value."""
    generated_at = generated_at or datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    terminals = terminal_points(positions)
    names = terminal_names(positions)
    by_direction = defaultdict(list)
    for c in find_crossings(positions):
        by_direction[(c["dep"], c["arr"])].append(c)
    tracks, skipped = {}, []
    for (dep, arr), crossings in sorted(by_direction.items()):
        kept, removed = remove_long_crossings(crossings)
        track = build_track(dep, arr, kept, terminals, names, generated_at, removed)
        if track is None:
            skipped.append((dep, arr))
        else:
            tracks[(dep, arr)] = track
    return tracks, skipped


def write_tracks(tracks, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    paths = []
    for (dep, arr), track in sorted(tracks.items()):
        path = os.path.join(out_dir, f"{dep}-{arr}.geojson")
        with open(path, "w") as f:
            json.dump(track, f, separators=(",", ":"))
            f.write("\n")
        paths.append(path)
    return paths


def main(argv):
    if len(argv) != 3:
        print(__doc__.strip().splitlines()[-1].strip(), file=sys.stderr)
        return 2
    positions = read_positions(argv[1])
    tracks, skipped = build_all(positions)
    write_tracks(tracks, argv[2])
    for (dep, arr), track in sorted(tracks.items()):
        p = track["features"][0]["properties"]
        print(f"{dep}-{arr}: {p['fromTerminalName']} -> {p['toTerminalName']}, {p['crossingCount']} crossings "
              f"({p['longCrossingsRemoved']} long ones left out), "
              f"{p['totalDistanceMeters'] / 1000:.1f} km, {p['typicalDurationSeconds'] / 60:.0f} min")
    for dep, arr in skipped:
        print(f"{dep}-{arr}: skipped, no dock position known for a terminal", file=sys.stderr)
    print(f"{len(positions)} positions, {len(tracks)} tracks written to {argv[2]}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
