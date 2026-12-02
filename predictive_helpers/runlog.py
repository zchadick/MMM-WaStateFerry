"""Run log for the scheduled jobs: what each run did and why anything failed, in the FERRY_RUNLOG
database (same server), so problems can be read with a query instead of from the server's log
file. Short-lived: every run deletes rows older than RETENTION_DAYS.

Tables (created on first use):
  - runs:     one row per run (job, machine, start and finish time, result, exit code)
  - messages: one row per event in a run (collector result, failure with traceback, and every
              HTTP request: where to, status, time taken, and the error when no response came)

Owner's rule (2026-12-02): this code may update and delete rows, but only in the run-log
database. write() refuses any statement that targets another database, and the database name
must contain "RUNLOG". FERRY, FERRY_COVARIATES, and FERRY_DERIVED are never touched from here.

The run log must never stop collection: callers wrap these calls and fall back to the log file.

FERRY_RUNLOG_DB overrides the database name, for development runs (e.g. FERRY_RUNLOG_DEV).
"""

import datetime
import os
import re
import socket

DATABASE = os.environ.get("FERRY_RUNLOG_DB", "FERRY_RUNLOG")
RETENTION_DAYS = 14
MESSAGE_MAX = 500
DETAIL_MAX = 8000

CREATE_RUNS = """CREATE TABLE IF NOT EXISTS {table} (
    id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    job           VARCHAR(32) NOT NULL,
    host          VARCHAR(64) NOT NULL,
    started_utc   DATETIME(3) NOT NULL,
    finished_utc  DATETIME(3) NULL,
    result        VARCHAR(16) NOT NULL,
    exit_code     SMALLINT NULL,
    KEY idx_started (started_utc)
) DEFAULT CHARSET=utf8mb4"""

CREATE_MESSAGES = """CREATE TABLE IF NOT EXISTS {table} (
    id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    run_id        BIGINT UNSIGNED NOT NULL,
    logged_utc    DATETIME(3) NOT NULL,
    collector     VARCHAR(32) NULL,
    level         VARCHAR(8) NOT NULL,
    message       VARCHAR(500) NOT NULL,
    detail        TEXT NULL,
    KEY idx_run (run_id),
    KEY idx_logged (logged_utc),
    KEY idx_level_logged (level, logged_utc)
) DEFAULT CHARSET=utf8mb4"""


class RunLogError(Exception):
    """A statement was refused because it doesn't target the run-log database."""


def _table(name):
    return f"`{DATABASE}`.`{name}`"


def write(conn, sql, params=()):
    """Run a statement that changes data, only if it targets the run-log database (see module docs)."""
    if "RUNLOG" not in DATABASE.upper():
        raise RunLogError(f"refused: {DATABASE} is not a run-log database")
    targets = re.findall(r"`([^`]+)`\.`", sql)
    if not targets or any(name != DATABASE for name in targets):
        raise RunLogError(f"refused: statement doesn't target only {DATABASE}")
    with conn.cursor() as cursor:
        cursor.execute(sql, params)
        return cursor.lastrowid


def ensure_tables(conn):
    with conn.cursor() as cursor:
        cursor.execute(f"CREATE DATABASE IF NOT EXISTS `{DATABASE}`")
        cursor.execute(CREATE_RUNS.format(table=_table("runs")))
        cursor.execute(CREATE_MESSAGES.format(table=_table("messages")))


def start_run(conn, job, now):
    """Create the tables if needed and record a run as "running". Returns the run's ID."""
    ensure_tables(conn)
    return write(conn, f"INSERT INTO {_table('runs')} (job, host, started_utc, result) VALUES (%s, %s, %s, %s)",
                 (job, socket.gethostname()[:64], now, "running"))


def add(conn, run_id, now, level, message, collector=None, detail=None):
    """Record one event of a run. level: "info", "warning", or "error"."""
    write(conn, f"INSERT INTO {_table('messages')} (run_id, logged_utc, collector, level, message, detail) "
                "VALUES (%s, %s, %s, %s, %s, %s)",
          (run_id, now, collector, level, message[:MESSAGE_MAX], detail[:DETAIL_MAX] if detail else None))


def finish_run(conn, run_id, now, result, exit_code):
    """Record how a run ended: result "ok" or "failed", and the exit code."""
    write(conn, f"UPDATE {_table('runs')} SET finished_utc = %s, result = %s, exit_code = %s WHERE id = %s",
          (now, result, exit_code, run_id))


def purge(conn, now):
    """Delete run-log rows older than RETENTION_DAYS (run log only)."""
    cutoff = now - datetime.timedelta(days=RETENTION_DAYS)
    write(conn, f"DELETE FROM {_table('messages')} WHERE logged_utc < %s", (cutoff,))
    write(conn, f"DELETE FROM {_table('runs')} WHERE started_utc < %s", (cutoff,))


class Recorder:
    """One run's log. Never raises: if the run log can't be written, says so once through `log`
    (the log file) and stops trying for the rest of the run."""

    def __init__(self, conn, job, now, log=print, clock=None):
        self.conn, self.log, self.clock = conn, log, clock or (lambda: datetime.datetime.now(
            datetime.timezone.utc).replace(tzinfo=None))
        self.run_id = None
        try:
            self.run_id = start_run(conn, job, now)
        except Exception as error:
            self._give_up(error)

    def _give_up(self, error):
        self.run_id = None
        self.log(f"run log unavailable ({DATABASE}): {error}")

    def add(self, level, message, collector=None, detail=None):
        if self.run_id is None:
            return
        try:
            add(self.conn, self.run_id, self.clock(), level, message, collector, detail)
        except Exception as error:
            self._give_up(error)

    def finish(self, exit_code):
        """Record the result, then delete rows past RETENTION_DAYS."""
        if self.run_id is None:
            return
        now = self.clock()
        try:
            finish_run(self.conn, self.run_id, now, "ok" if exit_code == 0 else "failed", exit_code)
            purge(self.conn, now)
        except Exception as error:
            self._give_up(error)
