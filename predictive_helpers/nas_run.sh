#!/bin/bash
# Runs one prediction-data job on the NAS, for DSM Task Scheduler (see CLAUDE.md "Prediction data").
#
#   bash nas_run.sh collect    # the covariate collectors (scheduled every 30 min)
#   bash nas_run.sh process    # the nightly processing job (scheduled once, after service ends)
#
# - Uses the module's .venv Python if there is one, else python3 (PYTHON overrides both).
# - Appends everything to logs/<job>.log next to this script; past 5 MB the log moves to
#   <job>.log.1 (one old copy kept).
# - Skips the run if the same job is still running (a lock directory), so slow runs never pile
#   up; a lock older than 2 hours is treated as left over from a crash and taken over.
# - Exits with the job's exit code, so Task Scheduler can email on failure.
# Settings come from config.js as usual (FERRY_CONFIG overrides its path).

set -u
here="$(cd "$(dirname "$0")" && pwd)"
job="${1:-}"
case "$job" in
  collect) script="events_collect.py" ;;
  process) script="process_nightly.py" ;;
  *) echo "usage: nas_run.sh collect|process" >&2; exit 2 ;;
esac

python="${PYTHON:-}"
if [ -z "$python" ]; then
  if [ -x "$here/../.venv/bin/python" ]; then python="$here/../.venv/bin/python"; else python="python3"; fi
fi

logs="${FERRY_LOG_DIR:-$here/logs}"
mkdir -p "$logs"
log="$logs/$job.log"
if [ -f "$log" ] && [ "$(wc -c < "$log")" -gt 5242880 ]; then mv -f "$log" "$log.1"; fi

lock="$logs/$job.lock"
if ! mkdir "$lock" 2>/dev/null; then
  if [ -n "$(find "$lock" -maxdepth 0 -mmin +120 2>/dev/null)" ]; then
    echo "$(date -u '+%Y-%m-%dT%H:%M:%S') UTC $job: taking over a lock older than 2 hours" >> "$log"
    rmdir "$lock" 2>/dev/null
    mkdir "$lock" 2>/dev/null || exit 0
  else
    echo "$(date -u '+%Y-%m-%dT%H:%M:%S') UTC $job: skipped, the previous run is still going" >> "$log"
    exit 0
  fi
fi
trap 'rmdir "$lock" 2>/dev/null' EXIT

cd "$here" || exit 1
"$python" -B "$script" >> "$log" 2>&1
status=$?
[ $status -ne 0 ] && echo "$(date -u '+%Y-%m-%dT%H:%M:%S') UTC $job: exit code $status" >> "$log"
exit $status
