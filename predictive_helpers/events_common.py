"""Shared code for the covariate collectors (events_*.py): settings, HTTP, and the database.

Built for this one setup (see CLAUDE.md "Prediction data"). Settings come from MagicMirror's
config.js, read as plain text: only the few values the collectors need, from the
MMM-WaStateFerry sailings entry. Data goes to the FERRY_COVARIATES database, insert-only:
nothing here updates or deletes rows.

Needs PyMySQL (pip install PyMySQL). Written for Python 3.9+.

FERRY_COVARIATES_DB overrides the database name, for development runs (e.g. FERRY_DEV) that
must not add test rows to the real tables.
"""

import datetime
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

DATABASE = os.environ.get("FERRY_COVARIATES_DB", "FERRY_COVARIATES")
WSDOT_API = "https://www.wsdot.wa.gov/ferries/api"
HTTP_TIMEOUT_S = 30
CONNECT_TIMEOUT_S = 10

# The runner sets a list here while a collector runs; every HTTP request then adds a summary
# (method, host and path without the query string, so no API key, status, seconds, error).
request_log = None

# config.js next to this module in a MagicMirror install (modules/MMM-WaStateFerry/predictive_helpers/..)
DEFAULT_CONFIG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "config", "config.js")


def default_user_agent():
    """The User-Agent built at run time, like MagicMirror's own: this module's version (from its
    package.json) and Python's, e.g. "MMM-WaStateFerry/1.0.0 (Python 3.9)"."""
    try:
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "package.json"), encoding="utf-8") as f:
            version = "/" + json.load(f)["version"]
    except (OSError, ValueError, KeyError):
        version = ""
    return f"MMM-WaStateFerry{version} (Python {sys.version_info.major}.{sys.version_info.minor})"


# The User-Agent every request sends, as a courtesy to the APIs' operators: the default above, or
# the sailings entry's collectors.userAgent once read_settings has run.
user_agent = default_user_agent()


class SettingsError(Exception):
    """A value the collectors need wasn't found in config.js."""


def _find(pattern, text, name):
    match = re.search(pattern, text, re.S)
    if not match:
        raise SettingsError(f"{name} not found in config.js (MMM-WaStateFerry sailings entry)")
    return match.group(1)


def _optional(pattern, text):
    match = re.search(pattern, text, re.S)
    return match.group(1) if match else None


def read_settings(path=None):
    """The collectors' settings from config.js: API keys, route terminal IDs, DB settings, and the
    User-Agent (collectors.userAgent, else the default; also set for every request from here on).
    Keys only some collectors need (google) are None when missing; those collectors fail clearly."""
    global user_agent
    path = path or os.environ.get("FERRY_CONFIG", DEFAULT_CONFIG)
    with open(path, encoding="utf-8") as f:
        text = f.read()
    db = _find(r"predictionDb\s*:\s*\{(.*?)\}", text, "predictionDb")
    port = re.search(r"\bport\s*:\s*(\d+)", db)
    # only inside the collectors group, never MagicMirror's own top-level userAgent
    user_agent = _optional(r"\bcollectors\s*:\s*\{[^{}]*?\buserAgent\s*:\s*\"([^\"]*)\"", text) or default_user_agent()
    return {
        "wsdot_key": _find(r"\bwsdot\s*:\s*\"([^\"]*)\"", text, "apiKeys.wsdot"),
        "google_key": _optional(r"\bgoogle\s*:\s*\"([^\"]*)\"", text),
        "departing_terminal_id": int(_find(r"\bdepartingTerminalID\s*:\s*(\d+)", text, "route.departingTerminalID")),
        "arriving_terminal_id": int(_find(r"\barrivingTerminalID\s*:\s*(\d+)", text, "route.arrivingTerminalID")),
        "db_host": _find(r"\bhost\s*:\s*\"([^\"]*)\"", db, "predictionDb.host"),
        "db_port": int(port.group(1)) if port else 3306,
        "db_user": _find(r"\buser\s*:\s*\"([^\"]*)\"", db, "predictionDb.user"),
        "db_password": _find(r"\bpassword\s*:\s*\"([^\"]*)\"", db, "predictionDb.password"),
        "user_agent": user_agent,
    }


def fetch(url, timeout=HTTP_TIMEOUT_S):
    """GET a URL. Returns (http_status, body_text); (None, None) if no response arrived."""
    request = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": user_agent})
    return _send("GET", url, request, timeout=timeout)


def post_json(url, payload, headers):
    """POST a JSON body. Returns (http_status, body_text); (None, None) if no response arrived."""
    request = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), method="POST",
                                     headers={"Content-Type": "application/json", "User-Agent": user_agent, **headers})
    return _send("POST", url, request)


def _send(method, url, request, urlopen=None, timeout=HTTP_TIMEOUT_S):
    """Send a request; (http_status, body_text), or (None, None) if no response arrived.
    Notes the request in request_log when the runner has set one."""
    urlopen = urlopen or urllib.request.urlopen
    started = time.monotonic()
    status, body, error = None, None, None
    try:
        with urlopen(request, timeout=timeout) as response:
            status, body = response.status, response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as http_error:  # an HTTP error still has a status and a body worth keeping
        status, body = http_error.code, http_error.read().decode("utf-8", "replace")
    except (urllib.error.URLError, OSError) as failure:
        reason = getattr(failure, "reason", None) or failure
        error = f"{type(reason).__name__}: {reason}"
    if request_log is not None:
        parts = urllib.parse.urlsplit(url)
        request_log.append({"method": method, "where": parts.netloc + parts.path, "status": status,
                            "seconds": round(time.monotonic() - started, 2), "error": error})
    return status, body


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)


def connect(settings):
    """A connection to the DB server (no default database; tables are named DATABASE.table)."""
    import pymysql  # loaded here so the tests and config reading work without it
    return pymysql.connect(host=settings["db_host"], port=settings["db_port"], user=settings["db_user"],
                           password=settings["db_password"], connect_timeout=CONNECT_TIMEOUT_S,
                           charset="utf8mb4", autocommit=True)


def ensure_table(conn, table, create_sql):
    """Create the database and the table if they don't exist yet (never alters or drops)."""
    with conn.cursor() as cursor:
        cursor.execute(f"CREATE DATABASE IF NOT EXISTS `{DATABASE}`")
        cursor.execute(create_sql.format(table=f"`{DATABASE}`.`{table}`"))


def select_rows(conn, sql, params=()):
    """Run a read-only query and return all rows."""
    with conn.cursor() as cursor:
        cursor.execute(sql, params)
        return list(cursor.fetchall())


def insert_rows(conn, table, columns, rows):
    """Insert rows (lists of values in column order). Insert-only."""
    if not rows:
        return
    names = ", ".join(columns)
    marks = ", ".join(["%s"] * len(columns))
    with conn.cursor() as cursor:
        cursor.executemany(f"INSERT INTO `{DATABASE}`.`{table}` ({names}) VALUES ({marks})", rows)
