"""Runner for the covariate collectors: the one task scheduled on the collection/database
server, every ~30 minutes.

Runs each collector in turn with one shared DB connection. A collector that fails is logged
and the others still run; the exit code is 1 if any failed (so the scheduler can flag it).
Collectors are added to COLLECTORS as they're built (see CLAUDE.md "Prediction data").

Each run is also recorded in the run log (runlog.py, FERRY_RUNLOG): every collector's result,
every HTTP request (status, time taken, and the error when no response came), and failures
with their traceback. Requests with no response also go to the log file.

Run:  python3 events_collect.py   (settings from config.js; FERRY_CONFIG overrides its path)
"""

import sys
import traceback

import events_bulletins
import events_traffic
import events_weather
import events_common as common
import runlog

# Weather goes last: it waits a few minutes before calling Open-Meteo (see events_weather.py), and
# the others should keep running on the half-hour (traffic's interval guard counts from its last call).
COLLECTORS = [("bulletins", events_bulletins), ("traffic", events_traffic), ("weather", events_weather)]


def _request_line(name, req):
    """(level, message) for one HTTP request a collector made."""
    where = f"{name}: {req['method']} {req['where']}"
    if req["status"] is None:
        return "error", f"{where}: no response after {req['seconds']} s ({req['error']})"
    level = "info" if req["status"] < 400 else "warning"
    return level, f"{where}: HTTP {req['status']} in {req['seconds']} s"


def run(settings, conn, collectors=COLLECTORS, log=print, record=None):
    """Run every collector; returns the names of those that failed. `record(level, message,
    collector, detail)` receives each event for the run log."""
    record = record or (lambda *args, **kwargs: None)
    failed = []
    for name, module in collectors:
        common.request_log = []
        try:
            written = module.collect(settings, conn)
            result, error_detail = f"{name}: {written} row(s) written", None
        except Exception as error:  # one failing source must not stop the others
            failed.append(name)
            result, error_detail = f"{name}: FAILED: {error}", traceback.format_exc().rstrip()
        finally:
            requests, common.request_log = common.request_log, None
        problems = 0
        for req in requests:
            if "diagnostic" in req:  # TEMPORARY (weather diagnosis): a note, not a request
                message = f"{name}: {req['diagnostic']}"
                record("warning", message, name, req["detail"])
                log(message)
                continue
            level, message = _request_line(name, req)
            record(level, message, name)
            if level != "info":
                problems += 1
            if level == "error":
                log(message)
        if error_detail:
            log(result)
            log(error_detail)
            record("error", result, name, error_detail)
        else:
            if problems:
                result += f"; {problems} of {sum('diagnostic' not in r for r in requests)} request(s) failed"
            log(result)
            record("warning" if problems else "info", result, name)
    return failed


def main():
    started = common.utc_now()
    stamp = started.isoformat(timespec="seconds")
    try:
        settings = common.read_settings()
        conn = common.connect(settings)
    except Exception as error:
        print(f"{stamp} UTC collection not started: {error}")
        return 1
    stamped = lambda line: print(f"{stamp} UTC {line}")
    try:
        recorder = runlog.Recorder(conn, "collect", started, log=stamped)
        failed = run(settings, conn, log=stamped, record=recorder.add)
        exit_code = 1 if failed else 0
        recorder.finish(exit_code)
    finally:
        conn.close()
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
