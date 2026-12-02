"""Covariate collector: traffic leaving each terminal (see CLAUDE.md "Prediction data").

One Google Routes API call per terminal, for a fixed outbound route (the first stretch of road
cars take when unloading), asking only for the traffic-aware and the no-traffic travel time.
Their ratio is the **congestion score** (1.0 = free-flowing, 1.5 = 50% slower). Only the score
is stored, in FERRY_COVARIATES.traffic_scores: never travel times, route geometry or raw
responses (Google's terms restrict storing Maps content). Insert-only.

**Must stay inside Google's free tier** (owner's requirement). Guards, all checked before any
call (the real backstop is the per-day quota set in Google Cloud):
  - Calls happen only during service hours (SERVICE_START..SERVICE_END, Seattle time).
  - At most one round of calls per INTERVAL (the runner runs every ~30 min; this skips runs).
  - At most DAILY_LIMIT calls per Pacific day (Google's quota day) and MONTHLY_LIMIT per
    calendar month, counted from the rows in traffic_scores (every call writes one row).
  - Requests use only Pro features (traffic-aware routing; no tolls, two-wheeler, large
    vehicle or traffic-on-polyline options, which bill as Enterprise). The tests check this.
Raise the limits only after re-checking Google's pricing and the billing report, and keep
DAILY_LIMIT below the quota set in Google Cloud.

Run on its own:  python3 events_traffic.py   (or through events_collect.py)
"""

import datetime
import json
import sys
from zoneinfo import ZoneInfo

import events_common as common

TABLE = "traffic_scores"
COLUMNS = ["snapshot_utc", "terminal_id", "direction", "ratio", "http_status", "error"]
CREATE_SQL = """CREATE TABLE IF NOT EXISTS {table} (
    id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    snapshot_utc  DATETIME(3) NOT NULL,
    terminal_id   INT NOT NULL,
    direction     VARCHAR(8) NOT NULL,
    ratio         DECIMAL(6,3) NULL,
    http_status   SMALLINT NULL,
    error         VARCHAR(500) NULL,
    KEY idx_snapshot (snapshot_utc),
    KEY idx_terminal_snapshot (terminal_id, snapshot_utc)
) DEFAULT CHARSET=utf8mb4"""

ROUTES_API = "https://routes.googleapis.com/directions/v2:computeRoutes"
FIELD_MASK = "routes.duration,routes.staticDuration"

# Outbound routes, set by the owner in Google Maps (2026-12-01): (start, end) as (lat, lng)
ROUTES = {
    7: ((47.603136, -122.3376466), (47.598186, -122.3358789)),    # Seattle: Alaskan Wy & Marion St → S King St & Alaskan Way S
    3: ((47.6230914, -122.5110112), (47.6248612, -122.5141353)),  # Bainbridge: passenger terminal → WA-305 & Winslow Way E
}

# Free-tier guards, phase 2 (owner verified the calls bill as Compute Routes Pro, 2026-12-01;
# Google quota 150/day, 5/min). Pro: 5,000 free/month. 2 calls every 30 min over the 21-hour
# window ≈ 84/day, ~2,600/month; the guards stop at 90/day (31 × 90 = 2,790) and 4,500/month.
# Phase 1 was INTERVAL 90 min, DAILY_LIMIT 28, MONTHLY_LIMIT 900 (free even as Enterprise).
INTERVAL = datetime.timedelta(minutes=30)
INTERVAL_SLACK = datetime.timedelta(minutes=5)   # runner start times wobble a little
DAILY_LIMIT = 90
MONTHLY_LIMIT = 4500
SERVICE_START = datetime.time(4, 30)   # Seattle time
SERVICE_END = datetime.time(1, 30)     # next morning
PACIFIC = ZoneInfo("America/Los_Angeles")


class TrafficError(Exception):
    """The collector can't run (e.g. no Google key in config.js)."""


def in_service_hours(now_utc):
    local = now_utc.replace(tzinfo=datetime.timezone.utc).astimezone(PACIFIC).time()
    return not (SERVICE_END <= local < SERVICE_START)


def _pacific_start(now_utc, month=False):
    """UTC time (naive) at which the current Pacific day (or month) began."""
    day = now_utc.replace(tzinfo=datetime.timezone.utc).astimezone(PACIFIC).date()
    if month:
        day = day.replace(day=1)
    start = datetime.datetime.combine(day, datetime.time(), PACIFIC)
    return start.astimezone(datetime.timezone.utc).replace(tzinfo=None)


def request_body(start, end):
    """The Routes request: traffic-aware driving time, Pro features only, no departure time."""
    return {"origin": {"location": {"latLng": {"latitude": start[0], "longitude": start[1]}}},
            "destination": {"location": {"latLng": {"latitude": end[0], "longitude": end[1]}}},
            "travelMode": "DRIVE",
            "routingPreference": "TRAFFIC_AWARE"}


def _seconds(text):
    return float(text.rstrip("s"))


def score(status, body):
    """(ratio, error) from a Routes response; ratio None when there's no usable answer."""
    if status is None:
        return None, "no response"
    if status != 200:
        return None, (body or "")[:500]
    try:
        route = json.loads(body)["routes"][0]
        traffic, normal = _seconds(route["duration"]), _seconds(route["staticDuration"])
    except (ValueError, KeyError, IndexError, TypeError):
        return None, "unexpected response: " + (body or "")[:400]
    if normal <= 0:
        return None, "zero no-traffic duration"
    return round(traffic / normal, 3), None


def build_rows(settings, post, now):
    """One call per terminal on the route that has an outbound route; one score row each."""
    key = settings.get("google_key")
    if not key:
        raise TrafficError("apiKeys.google not found in config.js (MMM-WaStateFerry sailings entry)")
    rows = []
    for terminal in (settings["departing_terminal_id"], settings["arriving_terminal_id"]):
        if terminal not in ROUTES:
            continue
        status, body = post(ROUTES_API, request_body(*ROUTES[terminal]),
                            {"X-Goog-Api-Key": key, "X-Goog-FieldMask": FIELD_MASK})
        ratio, error = score(status, body)
        rows.append([now, terminal, "out", ratio, status, error])
    return rows


def _count(conn, since):
    rows = common.select_rows(conn, f"SELECT COUNT(*) FROM `{common.DATABASE}`.`{TABLE}` WHERE snapshot_utc >= %s", (since,))
    return int(rows[0][0])


def skip_reason(settings, conn, now):
    """Why this run must not call Google (None if it may). Read-only."""
    if not in_service_hours(now):
        return "outside service hours"
    last = common.select_rows(conn, f"SELECT MAX(snapshot_utc) FROM `{common.DATABASE}`.`{TABLE}`")[0][0]
    if last is not None and now - last < INTERVAL - INTERVAL_SLACK:
        return f"last call {last:%H:%M} UTC, under {INTERVAL.seconds // 60} min ago"
    calls = sum(1 for t in (settings["departing_terminal_id"], settings["arriving_terminal_id"]) if t in ROUTES)
    if _count(conn, _pacific_start(now)) + calls > DAILY_LIMIT:
        return f"daily limit ({DAILY_LIMIT} calls) reached"
    if _count(conn, _pacific_start(now, month=True)) + calls > MONTHLY_LIMIT:
        return f"monthly limit ({MONTHLY_LIMIT} calls) reached"
    return None


def collect(settings, conn, post=common.post_json, now=None, log=print):
    """One collection run: check the guards, call, insert. Returns the number of rows written."""
    now = now or common.utc_now()
    common.ensure_table(conn, TABLE, CREATE_SQL)
    reason = skip_reason(settings, conn, now)
    if reason:
        log(f"traffic: skipped ({reason})")
        return 0
    rows = build_rows(settings, post, now)
    common.insert_rows(conn, TABLE, COLUMNS, rows)
    return len(rows)


def main():
    settings = common.read_settings()
    conn = common.connect(settings)
    try:
        written = collect(settings, conn)
    finally:
        conn.close()
    print(f"traffic: {written} row(s) written to {common.DATABASE}.{TABLE}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
