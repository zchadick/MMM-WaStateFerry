"""Covariate collector: events near Lumen Field and T-Mobile Park (see CLAUDE.md "Prediction data").

Asks the Ticketmaster Discovery API for upcoming events (next DAYS_AHEAD days) within RADIUS
miles of the two stadiums, a short walk from Colman Dock, and stores the **raw responses**
in FERRY_COVARIATES.event_snapshots (one row per page). Filtering to the venues that matter,
deduplicating by event ID, and tracking changes (new, moved, cancelled) happen in processing.
Insert-only.

Upcoming events change slowly, so the API is called at most once per INTERVAL (the runner
runs every ~30 min; this skips the other runs). Ticketmaster allows 5,000 calls/day.
Without apiKeys.ticketmaster in config.js the collector is skipped (placeholder until the
owner gets a key): it logs why and writes nothing.

Run on its own:  python3 events_events.py   (or through events_collect.py)
"""

import datetime
import json
import sys
import urllib.parse

import events_common as common

TABLE = "event_snapshots"
COLUMNS = ["snapshot_utc", "page", "http_status", "body"]
CREATE_SQL = """CREATE TABLE IF NOT EXISTS {table} (
    id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    snapshot_utc  DATETIME(3) NOT NULL,
    page          SMALLINT NOT NULL,
    http_status   SMALLINT NULL,
    body          LONGTEXT NULL,
    KEY idx_snapshot (snapshot_utc)
) DEFAULT CHARSET=utf8mb4"""

EVENTS_API = "https://app.ticketmaster.com/discovery/v2/events.json"
CENTER = (47.5935, -122.3325)   # between Lumen Field and T-Mobile Park
RADIUS = 1                       # miles: both stadiums and the Lumen Field Event Center
DAYS_AHEAD = 60
PAGE_SIZE = 200                  # Ticketmaster's maximum
MAX_PAGES = 5
INTERVAL = datetime.timedelta(hours=6)


def page_url(key, now, page):
    params = {"apikey": key, "latlong": f"{CENTER[0]},{CENTER[1]}", "radius": RADIUS, "unit": "miles",
              "startDateTime": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
              "endDateTime": (now + datetime.timedelta(days=DAYS_AHEAD)).strftime("%Y-%m-%dT%H:%M:%SZ"),
              "size": PAGE_SIZE, "page": page, "sort": "date,asc"}
    return f"{EVENTS_API}?{urllib.parse.urlencode(params)}"


def _total_pages(body):
    try:
        return int(json.loads(body)["page"]["totalPages"])
    except (ValueError, KeyError, TypeError):
        return 1


def build_rows(settings, fetch, now):
    """Fetch every page of upcoming events (up to MAX_PAGES); one raw row per page."""
    rows, page, pages = [], 0, 1
    while page < min(pages, MAX_PAGES):
        status, body = fetch(page_url(settings["ticketmaster_key"], now, page))
        rows.append([now, page, status, body])
        if status != 200:
            break
        pages = _total_pages(body)
        page += 1
    return rows


def collect(settings, conn, fetch=common.fetch, now=None, log=print):
    """One collection run. Returns the number of rows written."""
    if not settings.get("ticketmaster_key"):
        log("events: skipped (no apiKeys.ticketmaster in config.js yet)")
        return 0
    now = now or common.utc_now()
    common.ensure_table(conn, TABLE, CREATE_SQL)
    last = common.select_rows(conn, f"SELECT MAX(snapshot_utc) FROM `{common.DATABASE}`.`{TABLE}` WHERE http_status = 200")[0][0]
    if last is not None and now - last < INTERVAL:
        return 0
    rows = build_rows(settings, fetch, now)
    common.insert_rows(conn, TABLE, COLUMNS, rows)
    return len(rows)


def main():
    settings = common.read_settings()
    conn = common.connect(settings)
    try:
        written = collect(settings, conn)
    finally:
        conn.close()
    print(f"events: {written} row(s) written to {common.DATABASE}.{TABLE}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
