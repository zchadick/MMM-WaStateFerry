# MMM-WaStateFerry

A MagicMirror² module that shows the live state of one Washington State Ferries (WSF)
route: upcoming and recently departed sailings, scheduled vs. estimated departure,
drive-up space, and vessel, plus an optional map of Puget Sound with live ferry and terminal
markers. The route is set in MagicMirror's `config/config.js` via departing/arriving terminal
IDs. It can optionally log raw API data to MariaDB for later delay and fill prediction.

The repo is public. Machine-specific notes live in a git-ignored `CLAUDE.local.md`.

## Working rules

- **Never delete or overwrite data in a configured prediction database.** Only read and
  insert. No `DELETE`, `DROP`, `TRUNCATE`, `UPDATE`/`REPLACE` of existing rows, or
  destructive `ALTER TABLE`, in code, scripts, tests, or migrations. (Tests may use
  `TEMPORARY` tables, which MariaDB discards on its own.) Exception: the run log
  (`FERRY_RUNLOG`, not prediction data) updates its own runs and deletes its old rows; see
  "Run log".
- **No refactoring, drive-by cleanups, reformatting, or renames.** Change only what the
  task requires, so each pull request stays small and easy to review and merge.
- **Periodically evaluate the architecture.** When a new feature would be better served
  by rearchitecting how the system works (rather than layering more onto the current
  design), call it out with the trade-offs. Do **not** implement a rearchitecture without
  explicit instructions.
- **Look for edge cases where the module breaks down, and consider disallowing them.**
  Before adding complexity to support an edge case, consider whether it should simply be
  explicitly unsupported and documented instead (e.g. multiple routes at once: see
  "Design constraint: one route"). Raise the choice rather than defaulting to support.
- **Tests use Node's built-in `node:test`;** no test-framework dependency. New or changed
  behavior gets tests.
- **Credentials live only in MagicMirror's `config/config.js`,** never in this repo or in
  log output. The repo is public: keep credentials, host names, and personal paths out of
  commits (they belong in `config/config.js` or `CLAUDE.local.md`).
- **Keep README.md up to date.** Any change to behavior, configuration options or
  defaults, install/update steps, display rules, or limitations updates the README in the
  same pull request.
- **Flag when `screenshot.png` is out of date.** If a change alters what the module looks
  like on screen (template, CSS, icons, colors, columns, display rules), say so in the
  pull request and remind the maintainer to retake the screenshot. When a new screenshot
  is added, strip its metadata first (keep only the PNG image chunks).
- **Keep this file current, not historical.** Describe how things work now, plus open
  work. No completion history (done markers, phases, dates of decisions): git and the pull
  requests hold that. Exception: brief "Rejected ideas" notes that stop a rejected idea
  from being proposed again.
- **Check the history to understand why things are the way they are.** Before changing or
  questioning a design decision, look at the repo history (`git log`, `git blame`, pull
  requests) and earlier versions of this file (`git log -p -- CLAUDE.md`), which record the
  reasoning, alternatives considered, and past decisions.

## Runtime

- Designed for a Raspberry Pi 3B: limited CPU and RAM, so keep overhead low (no heavy
  dependencies on the mirror). One exception, approved for GPIO only: a small Python helper
  using gpiozero (both come with Raspberry Pi OS; see GPIO). It must stay small, with no
  growing state, supervised from Node, and soak-tested on the Pi before merging changes to it.
- MagicMirror requires Node >= 22.21.1. `fetch` is used natively (no HTTP library).
- **When chasing a problem on the mirror, consider the Pi itself, not just the module.** Past
  issues came from the Pi: memory exhaustion from another desktop process filling RAM and swap
  (everything slowed, including the module), and modules failing to load because MagicMirror
  started before the desktop and network were ready at boot. Useful first checks: `free -h`,
  per-process memory and swap (`VmSwap` in `/proc/*/status`), load average, `pm2 logs`, and the
  refresh intervals in the prediction DB (gaps or drift past the usual ~5 min show when the Pi
  was struggling).

## Configuration

Settings go in the module's entry in `config/config.js`, grouped by function (user-facing
table in README.md "Options"):

- `type`: `"sailings"` (default, the list) or `"map"` (top level).
- `apiKeys.wsdot`: WSDOT Traveler Information API access code. (Future collector keys, e.g.
  Google Maps, go in `apiKeys` too.)
- `route`: `departingTerminalID`, `arrivingTerminalID` (default 3 → 7, Bainbridge Island → Seattle).
- `display`: `maxSailings`, `updateInterval`, `animationSpeed`, `fade`, `fadePoint`.
- `map`: map entries only; see "Map view".
- `predictionDb` (optional): `host`, `user`, `password`, `database` (all four turn DB logging
  on), optional `port` (default 3306). See Prediction database.
- `collectors` (optional): `userAgent`, read only by the prediction-data collectors on the
  collection/database server (see "Prediction data" → "Collection"); the page ignores it.
- `gpio` (optional, sailings entry only): `statusLed`, `refreshLed`, `buttons` (GPIO/BCM numbers;
  each part off unless set), and `buttonCooldown` (default 30 s): presses within this time of the
  last *button* refresh are ignored (timer and pre-departure refreshes don't count). See GPIO.

How it's handled:
- **Defaults per group:** MagicMirror merges only top-level defaults (unless an entry sets
  `configDeepMerge`), so the page's `start()` merges defaults into every group
  (`mergeDefaults`: plain objects merge, lists and values replace). A partial group keeps the
  rest of its defaults.
- **The helper's names are unchanged:** the page translates the groups into the flat names
  `node_helper.js`, `map/`, `predictive_helpers/`, and `gpio/` already use (e.g. `map.width` →
  `mapWidth`, `predictionDb.password` → `predictionDbPass`, `gpio.buttonCooldown` →
  `manualRefreshCooldown`) in its `REGISTER` message, sending DB and GPIO settings only if
  present. User-facing messages use the grouped names.
- **Old flat names are a clean break:** if any are still in `config.js` (list in the page's
  `oldSettings`), the entry doesn't start: it shows each old name and its new place on screen
  and sends `CONFIG_ERROR`, which the helper logs.

## Testing

Automated (`tests/`), from the module directory: `node --test` (or `npm test`).
- `display.test.js`, `sailings.test.js`, `fetching.test.js`: stand-in API data and a mock
  clock; no network or DB needed. `display.test.js` also renders the real template with
  MagicMirror's own Nunjucks (skipped if it isn't installed beside the module), and covers the
  grouped settings (per-group defaults, what the page sends the helper, old-name errors).
- `gpio.test.js`: GPIO settings, the helper supervisor (restarts, memory backstop, LED timing,
  stop), the Python helper against a stand-in gpiozero (skipped without python3), and
  node_helper's STATUS problems, REFRESH, buttons, and cooldown.
- `python/test_run_job.py` (Python): the job wrapper on the collection/database server, with a
  stand-in Python: the script it runs, logging, exit codes, the lock (skip, and take over a stale one), log rotation.
- `python/test_events.py` (Python, `unittest`; run `python3 -m unittest discover -s tests/python`
  from the module directory, with PyMySQL not needed): the covariate collectors with stand-in
  API responses and a stand-in DB connection: reading `config.js`, the bulletins requests and
  raw rows, weather (coordinates from WSDOT and its failures, current and backfill requests,
  the random 8–14 minute wait before a normal run, the worst-case run fitting in 30 minutes, retries of current requests with no response (30, 60,
  120 s apart), Seattle-to-UTC date ranges across daylight-time changes, the read-only gap listing), traffic
  (Pro-only request shape, only the score kept, failures, service hours, each free-tier guard
  stopping the run before any call, limits under the Pro free cap), table
  creation and inserts, the runner continuing past a failing collector, and an insert-only
  check of the collector code, the runner's collector order (weather last), and the `User-Agent`
  (built at run time, `collectors.userAgent` replacing it, MagicMirror's own never used, sent on
  every request).
- `python/test_runlog.py` (Python, `unittest`, same command): the run log with a stand-in
  connection: the guard refusing statements outside the run-log database, table creation,
  message size limits, the 14-day cleanup, a run-log failure never stopping collection, the
  request notes from the HTTP helpers (no query string, so no API key; the no-response reason;
  HTTP errors; the timeout passed through), and what the runner records per request and per
  collector.
- `delays.test.js`: delay tracking and the end-of-day / new-day flush, through
  `buildSailings` directly (pure; no stand-ins needed).
- `refresh.test.js`: pre-departure refreshes, DB rows per refresh (and the daily timetable row),
  and the DB-problem status (including a real refused connection to port 1 on localhost).
- `timetable.test.js`: choosing the day's timetable (weekday/weekend/holiday, variants, special
  schedules), after-midnight and daylight-time edge cases, removed sailings in the list, and
  loading once per service day; stand-in timetables, no network.
- `mapBuilder.test.js`: map validation, view/aspect ratio, detail level, cache keys,
  background builds and caching, cross-hatching; mostly a tiny made-up data set, plus one
  smoke test on the real `map_data/low`.
- `mapMarkers.test.js`: vessel states and filtering, reference data (load, failure, daily
  refresh), `MAP_POSITIONS` messages, and the page's marker HTML (projection, rotation, icons,
  colors, sizes, escaping, overlay-only updates), plus the page's lane HTML (positions, fill,
  direction mark, dimming, times, `N/A`, escaping), the 15 s movement and its cap, lanes-only
  updates, and the timer stopping on suspend.
- `routeTracks.test.js`, `legSchedules.test.js`, `laneData.test.js`: the route lanes' parts
  (track parsing and snapping; the leg schedule calls, tomorrow's schedule, terminal mates and
  failures; which boats show on each lane, their states and times, for every mockup scene plus
  triangle, via, canceled, out-of-service, overnight, hold, late-boat, feed-failure and empty
  cases). `fetching.test.js` covers the helper wiring (lanes in `MAP_POSITIONS`, leg calls never
  logged, `N/A` lanes after a failed fetch, nothing extra with lanes off) and `display.test.js`
  the `map.lanes` setting and the map template's lane placement.
- `db.test.js`: connects to the configured DB and writes to a `TEMPORARY` test table;
  **skipped** (not failed) if any DB key is missing from config.js.
  `KEEP_TEST_TABLE=1 node --test` writes to a kept `test_api_snapshots_<timestamp>` table instead.

Manual: run `node --run server` from the MagicMirror root and open http://localhost:8080.
Check the module's log lines in the server output. Stop the server when done.

### Soak test on the Pi

Required before merging changes to the GPIO helper (see GPIO), and useful when chasing memory
or CPU growth. Run it for at least 48 hours on the Pi with the change deployed
(`git pull`, then `pm2 restart MagicMirror`).

1. Start the logger. It samples memory and CPU of the GPIO helper and MagicMirror every 10
   minutes into `~/gpio-soak.log`. `nohup` plus `disown` keep it running after the SSH
   session closes; a reboot stops it (start it again; the gap shows in the log).
   ```
   nohup bash -c 'while true; do echo "$(date "+%F %T") $(ps -eo rss,pcpu,etime,args --sort=-rss | grep -E "gpio_helper|electron|MagicMirror/js" | grep -v grep | awk "{printf \"%s|%sMB|%s%%|%s  \", \$4, int(\$1/1024), \$2, \$3}")" >> ~/gpio-soak.log; sleep 600; done' >/dev/null 2>&1 &
   disown
   ```
2. Check it's running: `pgrep -af gpio-soak` (one line) and `tail -2 ~/gpio-soak.log`. Each line
   is a timestamp, then per process `command|memory MB|CPU %|running time`; the GPIO helper
   shows as `python3`, MagicMirror as several `electron` processes and `node`.
3. After 48 hours, read `cat ~/gpio-soak.log`. **Pass:** the helper's memory stays flat (about
   20 MB) and MagicMirror's processes don't keep growing. The CPU % from `ps` is an average over
   each process's whole life; for the current load use
   `top -b -n 2 -d 5 -p $(pgrep -f gpio_helper.py) | tail -2`. Electron's processes share
   memory, so their numbers overlap and don't add up to the total in use.
4. Stop the logger: `pkill -f gpio-soak.log`.

### Testing on the collection/database server

For the prediction-data collection (see "Prediction data" → "Scheduling on the collection/database
server"). Claude has no command-line access to the server: the owner runs the **(owner)** steps
over SSH or in the server's admin interface; **(Claude)** steps are read-only DB queries from the
development machine. Commands run in the module folder unless noted. Machine-specific commands
are in CLAUDE.local.md.

1. **Before scheduling**
   1. (owner) `python3 --version` is 3.9+; `.venv/bin/python -c "import pymysql"` prints nothing.
   2. (owner) `.venv/bin/python -m unittest discover -s tests/python`: all tests OK. This also
      checks the wrapper's shell commands (`find -mmin`, `wc`, `mkdir` locks) on the server. If
      `/tmp` is mounted `noexec` (as on some servers), the wrapper tests fail with exit code
      126 ("Permission denied"): set `TMPDIR` to a folder on a data volume for the test run.
   3. (owner) Settings found, without showing values, from `predictive_helpers/`:
      `../.venv/bin/python -c "import events_common as c; s=c.read_settings(); print(sorted(k for k, v in s.items() if v))"`
      lists all 8 settings, including `google_key`.
   4. (owner) Dry run into the development database, from `predictive_helpers/`:
      `FERRY_COVARIATES_DB=FERRY_DEV bash run_job.sh collect`, then `cat logs/collect.log`:
      bulletins 3 rows, weather 2, traffic 2 (or "skipped (outside service hours)"). Makes 2 real
      Google calls.
   5. (Claude) Check the rows in `FERRY_DEV`.
2. **As the scheduled task** (its user, paths and permissions differ from an SSH session)
   1. (owner) Create the scheduled task with `FERRY_COVARIATES_DB=FERRY_DEV` in front of the
      command; run it once by hand; check the log.
   2. (owner) Failure alert: temporarily use `FERRY_CONFIG=/nonexistent bash …/run_job.sh
      collect` and run it: exit code 1, logged as "collection not started", and the alert (e.g.
      email) arrives. Put the real command back.
3. **Go live:** (owner) remove `FERRY_COVARIATES_DB=FERRY_DEV`; schedule every 30 minutes,
   00:00–23:30.
4. **First day**
   1. (Claude) Every half-hour has its rows: bulletins 3 per run, weather 2 per run, traffic
      about 84 for the day and none between 1:30 and 4:30 AM.
   2. (owner) `logs/collect.log` has no "FAILED" lines; no `collect.lock` folder left behind.
      (Claude) `FERRY_RUNLOG`: every run "ok", and no `error` messages.
   3. (owner) Google Cloud's Routes request count for the day matches the traffic rows; billing
      shows $0 under Compute Routes Pro.
5. **After a week**
   1. (Claude) `events_weather.py gaps` for the week; no missing half-hours in bulletins or
      traffic.
   2. (owner) Log size reasonable; the server's resource monitor shows no lasting CPU or memory
      use from the task; Google billing still $0.

## Data source

WSDOT Traveler Information APIs, WSF section: https://wsdot.wa.gov/traffic/api/
Every call needs `?apiaccesscode=<apiKey>`. Dates come back as `/Date(ms-0700)/`
(see `parseWsdotDate` in `sailings/buildSailings.js`). APIs fail intermittently (e.g. occasional
HTTP 400 "TerminalID is not valid"); the module tolerates this.

Endpoints in use (base `https://www.wsdot.wa.gov/ferries/api`):

| Endpoint | Gives | Used by | When |
|---|---|---|---|
| `/schedule/rest/scheduletoday/{dep}/{arr}/false` | today's sailings for one direction of the route | sailing list | every refresh (logged to DB) |
| `/vessels/rest/vessellocations` | live position, heading, dock status, `LeftDock` / `ScheduledDeparture`, whole fleet | sailing list (delays, departures), map markers | every refresh (logged to DB) |
| `/terminals/rest/terminalsailingspace/{dep}` | drive-up space and cancellations for upcoming departures from the departing terminal | sailing list | every refresh (logged to DB); optional: on failure spaces show `N/A` |
| `/vessels/rest/vesselbasics` | vessel abbreviations (`VesselAbbrev`, e.g. `PUY`) | map marker labels | when the sailings entry registers, then daily (`map/referenceData.js`); not logged |
| `/terminals/rest/terminallocations` | terminal names and latitude/longitude | map terminal markers | when the sailings entry registers, then daily (`map/referenceData.js`); not logged |
| `/schedule/rest/activeseasons` → `/schedule/rest/routes/{date}/{dep}/{arr}` → `/schedule/rest/schedroutes/{ScheduleID}` → `/schedule/rest/sailings/{SchedRouteID}` | the season's published timetable for the route (`sailings`): every day type, with date ranges | sailing list (removed sailings = cancelled) | first fetch of each service day (`sailings/timetable.js`); only `sailings` is logged |

Notes on cancellations (checked against logged data):
- **WSF cancels most sailings by removing them from `scheduletoday`**, not by flagging them.
  `IsCancelled` (space feed) is set only sometimes (e.g. weather). Removals can happen before
  the day starts, and can be undone (a sailing removed for 30 min and then restored, all run
  by a swapped vessel). WSF has also removed a sailing that then ran 45 min late.
- `/schedule/{date}/{dep}/{arr}` for today is identical to `scheduletoday` (also changes);
  past dates are rejected (HTTP 400). Future dates already apply holidays.
- The timetable (`sailings`) doesn't change during the day. Times are times of day on a
  1900-01-01 placeholder date (Pacific standard offset); journeys are in sailing order, so a
  time earlier than the previous one is after midnight. There is no holiday list: groups say
  e.g. "Saturday, Sunday and Holidays", and several variants (2-boat/3-boat, "HOLIDAYS ONLY")
  can be active on the same dates.
- Multi-stop timetables (e.g. `f-v-s`) list only the departure terminal of each journey, not
  where it goes, so they can't be compared with one direction's schedule.

Notes on `terminalsailingspace`:
- A sailing drops off this feed ~1.5–6.5 min after its *scheduled* time, even if the boat
  is late.
- Pick the `SpaceForArrivalTerminals[]` entry whose `TerminalID` (or `ArrivalTerminalIDs`)
  matches the arriving terminal; use `DriveUpSpaceCount` and `MaxSpaceCount`. `IsCancelled`
  is one of two cancellation sources (see notes on cancellations above).
- While two sailings are both in the feed, the later one's count doesn't drop until the earlier
  one is full (41 days of logged data: 1 exception, by 2 cars). Once a sailing leaves the feed
  (~its scheduled time), the next sailing starts filling right away, full or not (91% within
  15 min, even with >20 spaces left on the earlier one). So when an earlier sailing has left the
  feed, the next one filling says nothing about whether it was full. Whether WSF still loads a
  late boat after it leaves the feed isn't in the data.
- Counts are often still falling fast (15–40 per snapshot) when a sailing drops off, so the
  last count seen is usually higher than what the boat actually sailed with.
- Matched to scheduled sailings on departure time only (WSF sometimes swaps vessels).

Reference only (not used by the module): `/terminals/rest/terminalbasics` (terminal ID →
name; some names have trailing whitespace, e.g. `"Coupeville "`). 3 = Bainbridge Island,
7 = Seattle.

## API calls

Every outside call the module and its collectors make, where it comes from, and how often
(counts per day, default settings). Keep this list current when adding or changing a call,
and note where calls could be cut.

**Mirror (`node_helper.js`, one sailings entry):** a refresh every `display.updateInterval`
(5 min) plus one a minute before each sailing from the departing terminal: ~310 refreshes/day.

| Call (WSDOT) | Code | When | ~Calls/day | Logged |
|---|---|---|---|---|
| `scheduletoday/{dep}/{arr}` | `node_helper.js` `fetchSchedule` | every refresh | 310 | yes |
| `vessellocations` (whole fleet) | same | every refresh | 310 | yes |
| `terminalsailingspace/{dep}` | same | every refresh | 310 | yes |
| `activeseasons` → `routes` → `schedroutes` → `sailings` | `sailings/timetable.js` | first fetch of each service day (retried hourly on failure) | 4 | `sailings` only |
| `vesselbasics`, `terminallocations` | `map/referenceData.js` | at registration, then daily | 2 | no |
| Route lanes: `scheduletoday` for the other legs (1 more on a two-terminal route, up to 3 on a triangle) | `map/legSchedules.js`, started by `fetchSchedule` alongside the three calls above | every refresh, while a map with `map.lanes` is registered | 310–930 | **no** |
| Route lanes: `schedule/{tomorrow}/{from}/{to}` (per leg) | `map/legSchedules.js` | once a leg has no sailing left today (cached per date) | 1–4 | no |
| Route lanes: `terminalmates/{date}/{dep}` | `map/legSchedules.js` | once per Seattle date (retried each refresh on failure) | 1 | no |

The three per-refresh calls run in parallel (`Promise.all`). Map pages make no calls of their
own. A development machine running MagicMirror with the same config makes the same calls again.

**Collection/database server (`predictive_helpers/`, every 30 min, 48 runs/day):**

| Call | Code | Per run | ~Calls/day |
|---|---|---|---|
| WSDOT `alerts` + `terminalbulletins/{id}` × 2 | `events_bulletins.py` | 3 | 144 |
| WSDOT `terminallocations` | `events_weather.py` | 1 | 48 |
| Open-Meteo current weather × 2 terminals | `events_weather.py` | 2 (+ up to 3 retries each) | 96+ |
| Google Routes `computeRoutes` × 2 | `events_traffic.py` | 2, within the free-tier guards | ~84 |
| Open-Meteo historical forecast | `events_weather.py backfill` | by hand only | — |

**Where calls could be cut** (ideas, none done):
- **Overnight refreshes:** between the last sailing (~1 AM) and the first (~4:45 AM) the mirror
  still refreshes every 5 min (~45 refreshes × 3 calls, soon 4+) with nothing changing. Could
  slow down while no sailing is due for hours.
- **Space feed at night:** `terminalsailingspace` returns HTTP 400 for every request from about
  midnight to 3 AM (see GPIO), ~36 failing calls/night. Could be skipped in that window
  (but STATUS intentionally reports every space failure; changing that is the owner's call).
- **Weather's `terminallocations`:** terminal coordinates almost never change, yet are fetched
  every run (48/day). Could be cached (e.g. daily), keeping the per-run fetch as fallback.
- **Lane legs:** on a triangle route, 3 extra calls each refresh; could be skipped
  overnight like the above. Kept every refresh by choice (cancellations and swaps).
- **Development runs:** a development MagicMirror duplicates the mirror's calls while running;
  stop it when not testing.

## Architecture

- `MMM-WaStateFerry.js`: browser side. Sends `REGISTER` **once** on start with its merged
  settings (weather-module pattern), renders `FERRY_SCHEDULE` / `FERRY_ERROR`, pulses the
  icon on `FETCH_STARTED`, turns it red on `DB_STATUS` problems, and shows a one-route notice
  for results with a different `routeKey`. No timer on the page. **Formats every time in
  Seattle time** (`America/Los_Angeles`, not configurable) from the helper's UTC timestamps.
- `node_helper.js`: Node side, **owns the fetch cycle** for the one route. The first
  `REGISTER` stores the settings and starts it; later registrations get the latest result
  immediately with no new fetch. `refresh(trigger)` runs one full cycle (callers: startup,
  timer, pre-departure as `"departure"`, and GPIO buttons as `"manual"`): overlapping
  triggers join the fetch in progress, button presses inside `gpio.buttonCooldown` of the
  last button refresh are ignored, and the timer restarts `updateInterval` after every refresh. `fetchSchedule()` only
  fetches the three feeds, logs them to the DB, calls `buildSailings`, and sends the result
  via `sendResult()` (caches it and tags it with `routeKey`, e.g. `"3-7"`). After each result
  it plans the next pre-departure refresh (`scheduleDepartureRefresh`). It also relays DB
  problems to pages as `DB_STATUS`, and map data as `MAP_READY` / `MAP_POSITIONS`.
- `sailings/`: the sailing list's processing, separate from fetching. `buildSailings.js` is a
  pure step (WSF responses + state + now → rows with **UTC timestamps**); `delays.js` tracks
  per-vessel delays and flushes them at the end of the day; `timetable.js` loads the season's
  timetable once per service day and picks today's expected sailings.
- `MMM-WaStateFerry.njk` + `.css`: template and styles. `MMM-WaStateFerry-map.njk`: the
  map view's template (chosen when `type: "map"`).
- `predictive_helpers/`: prediction-related code, JS and (future) Python side by side.
  `dbWriter.js` writes raw API responses to MariaDB.
- `map/`: the map view, called from node_helper.js (which stays thin). `mapBuilder.js`
  validates settings, computes the view, names cache files, and queues builds;
  `mapWorker.mjs` runs a build in a background thread (`worker_threads`); `renderSvg.mjs`
  draws the SVG; `referenceData.js` keeps vessel abbreviations and terminal locations;
  `vesselPositions.js` turns the vessel feed into marker data. Route lanes: `routeTracks.js`
  loads `map_data/route_tracks` and snaps positions to them, `legSchedules.js` fetches the other
  legs' schedules, `laneData.js` decides what each lane shows, and `laneMath.js` (shared with
  the page via `getScripts`) moves crossing boats between fetches. `map_data/`: the NOAA-derived
  map data and route tracks (see its README). `map_cache/`: generated SVGs (git-ignored).
- `gpio/`: optional LEDs and buttons. `gpioController.js` (Node) validates the settings and
  supervises one `gpio_helper.py` (Python, gpiozero) over stdin/stdout lines; node_helper.js
  tells it the STATUS mode and when refreshes start and finish, and gets button presses back.
- `package.json`: dependencies `mariadb` (DB logging), `@turf/bbox-clip` and `d3-geo`
  (map view); `node_modules/` is git-ignored.

## Design constraint: one route

One route per MagicMirror installation; an entry for a different route is ignored with a
log warning and an on-screen notice. The user-facing explanation and the fork workaround
for a second route are in README.md ("One route per MagicMirror"); keep them in sync.

Notes on the fork workaround: the copy's CSS classes (`MMM-WaStateFerry-*`) and log
prefixes keep the original name (harmless). The "mariadb not installed" message in
`predictive_helpers/dbWriter.js` names the original folder.

## How sailings are interpreted

The WSF APIs don't publish delays, actual departures, or "sailed with" counts; the module
infers them. State is **in memory only** (never on disk) and rebuilds from the next API
calls after a restart.
- **Delay** (`sailings/delays.js`): for a route vessel underway, `LeftDock −
  ScheduledDeparture` on its latest crossing (either direction), added to that vessel's later
  sailings. If `ScheduledDeparture` is missing, the nearest scheduled sailing is used.
  **Flushed** once every sailing of the day has departed, and when the schedule moves to a new
  service day (checked *before* estimates are computed); crossings from before a flush are
  ignored, except that a crossing already underway on the new day's schedule still counts.
  Delays (per vessel) and `sailingMemory` (per sailing on this route) are deliberately
  separate: a vessel's delay can come from a crossing in the other direction.
- **Actual departure** (`sailingMemory`): a vessel is running a sailing when its `VesselID`
  and `ScheduledDeparture` both match it; its `LeftDock` is that sailing's actual departure.
  If WSF swaps the vessel, the match fails and the estimate is used.
- **Departed:** the boat actually left. A boat still at the dock for its sailing stays
  upcoming even if late. With no real data (e.g. after a restart), the estimate decides.
- **Spaces after departure:** the last count seen before the sailing dropped off the space
  feed (i.e. before its scheduled time). The same last-seen count is shown for a **late sailing
  still at the dock** once it leaves the feed. It freezes while the next sailing's live count
  keeps dropping, so a late boat can show more open spaces than the boat after it. Known
  behavior, accepted (no display change).
- **Cancellations**, from two sources:
  - The space feed's `IsCancelled`, remembered once seen.
  - **Removed sailings:** a sailing in today's timetable but missing from `scheduletoday` is
    cancelled right away, and normal again if WSF restores it (recomputed every fetch, not
    remembered). Exception: if a vessel leaves this terminal with that sailing's
    `ScheduledDeparture` (any vessel, since WSF swaps them), it is a normal departure with that
    vessel's name. Today's timetable is the active group closest to `scheduletoday` (most
    matches, then fewest extras), so holidays need no list; with under 80% of today's sailings
    matched, or on multi-stop routes, no timetable is used. Times are matched by Seattle clock
    time (settles the repeated hour when daylight time ends). If the timetable fails to load,
    retried after an hour; meanwhile only `IsCancelled` applies.
  - Known gap: right after a restart, a removed sailing whose time has passed may show as
    cancelled even if a boat ran it late (the module didn't see it leave). Accepted.
- Memory entries are pruned 24 hours after their scheduled time.
- **Pre-departure refreshes:** besides the `updateInterval` timer, an extra refresh runs 1
  minute before the next upcoming (non-cancelled) sailing's scheduled and estimated
  departure; re-planned after every refresh, so only the next one is pending.

## Display rules

- **Rows:** every sailing that departed in the last 30 minutes (from the actual departure
  when known), or else the single most recent departure; then up to `maxSailings` upcoming
  sailings (departed rows don't count toward it). Before the first sailing of the day there
  may be no departed row.
- **Columns:** scheduled time | estimated/departed time | drive-up spaces | vessel.
- **Upcoming:** estimated time in italics (`Est:` when delayed), colored by delay: under
  5 min none, 5–30 yellow `#ffcc00`, over 30 to 60 red `#ff6b6b`, over 60 purple
  `#c77dff`. Spaces in italics with a car icon (`fa-car`), colored by percent left: 0%
  purple, up to 10% red, up to 50% yellow, otherwise none; `N/A` if unavailable.
- **Departed:** greyed row; `Dep: <actual time>` (estimate if unknown), not italic; spaces
  show the last count seen, uncolored, not italic.
- **Cancelled:** whole row struck through; estimated time, spaces, and vessel show `N/A`;
  the scheduled time places it in the departed or upcoming section, and it can be the
  "most recent departure".
- **Title:** ferry icon (`fa-ferry`) before the terminal names; it pulses for at least one
  full 2-second cycle during each refresh, and is **red** (`#ff6b6b`) while DB logging is
  configured but has a problem (writes failing or `mariadb` missing). Refreshes swap in
  without a fade (first load fades in).
- **Errors:** an error before any data shows the error message; after data has loaded, a
  failed update keeps the last data and the footer adds "(latest update failed)".
- **Times:** always Seattle time on screen; UTC everywhere in the backend and DB.
- **Fade:** rows fade toward the bottom like the calendar module (`fade`, `fadePoint`);
  the "last updated" line (75% size) is not faded.

## Map view

A display mode of this module: a config entry with `type: "map"` (like the weather
module's `type`). The user-facing description is in README.md ("Map view"); NOAA terms and
how the data was made are in `map_data/README.md`.

**Data:** `map_data/`, NOAA ENC-derived GeoJSON: water, land, coastline lines, and nested
depth layers 30–600 ft, at low/medium/high detail, covering lon −123.35…−122.15,
lat 47.00…48.80.

**Settings** (the entry's `map` group; validated; problems are listed on screen and in the
log; defaults are merged per group, so partial settings keep the rest):
- `map.upperLeft` / `map.lowerRight`: `{ lat, lon }` in decimal degrees, **required, no
  defaults**.
- `map.width` (px, default 400): MagicMirror doesn't tell modules their width, so the height
  follows the area's shape. The aspect ratio is limited to **5:1 … 1:5**, keeping the
  upper-left corner and trimming the right or bottom.
- `map.detail` (`auto` picks low/medium/high from metres per pixel), `map.layers` (depth,
  contours, coastline), `map.colors`, `map.lineWidths`, `map.edgeFade` (default 0.04 per side).
- `map.lanes` (`true`/`false`, default `true`): route lanes; see "Route lanes" below.
- `map.markers`: `size` (14), `labelSize` (11), `colors` (`otherBoat`, `dockedBoat`,
  `dockedBoatLabel`, `toDeparting`, `toArriving`, `departingTerminal`, `arrivingTerminal`,
  `otherTerminal`), `icons` (`underway`, `docked`, `terminal`: Font Awesome names).
- The page sends these to the helper under the helper's own names (`mapUpperLeft`, `mapWidth`,
  `mapMarkerColors`, …; see Configuration).

**Map image (Pi-friendly):** the helper builds the map **once as an SVG file**, in a
background thread (one build at a time), shown with `<img>` so the browser rasterizes it
once. The SVG is saved in `map_cache/`, named by a hash of everything that changes the
picture (area, size, detail, layers, colors, line widths, plus `DATA_VERSION` and
`BUILDER_VERSION` in `map/mapBuilder.js`); an existing file is reused, never rebuilt, and the
newest 5 are kept. Colors are baked into the SVG (an `<img>` SVG can't use page CSS).
- Default look: land `#333333`; water `#1f3a52`, darkening with depth (`#1a3247`, `#162b3d`,
  `#122433`, `#0e1d2a`, `#0a1620`, `#060f17` for 30→600 ft); contours `rgba(0,0,0,0.25)`
  at 0.5 px; coastline `#626e78` at 1 px.
- Outside the data's coverage: black with light cross-hatching plus an "outside map
  coverage" label (left out when the area is too small for it).
- Edge fade: all four edges fade **to black** via a CSS mask on the map container (so
  markers fade too), never to the land color. The route lanes sit outside that container and
  don't fade.

**Markers** (drawn by the page in an overlay over the image; only the overlay's HTML changes
on updates, never the image; markers outside the map are skipped; names are HTML-escaped):
- **Vessels:** in-service only, colored by state: other boats (faint `#3d3d3d`); route boats
  at dock (black `#000000` anchor, so it reads as a mark on its terminal's square; its label
  keeps a light `dockedBoatLabel` color, `#9a9a9a`, to stay readable on water), heading to the
  departing terminal (`#7fa7c9`), or heading to the arriving terminal (`#d8c8a0`). Underway: `fa-location-arrow` rotated to the heading (the
  icon points north-east, so rotate by heading − 45°); at dock: `fa-anchor`, not rotated.
  The vessel **abbreviation** goes **below** the icon.
- **Terminals:** `fa-square`, colored as departing (`#7fa7c9`), arriving (`#d8c8a0`), or
  other (`#666`), with the **full name above** (WSF's abbreviations are unclear, e.g.
  Seattle is `P52`). Overlapping labels at busy terminals are accepted.

**Data flow:**
- Map pages register as **viewers**: they never set the route or start the fetch cycle. The
  sailings entry drives the one fetch cycle, and markers update whenever the list refreshes
  (no separate map timer or map-only fetches).
- The helper replies to each map with `MAP_READY` (image file, size, lane height, and view
  bounds/scale, so the page projects lat/lon exactly as the SVG was drawn), addressed by the
  page's identifier, so several maps (different areas) can be on screen at once.
- After each fetch, once a map is shown, the helper broadcasts `MAP_POSITIONS` (vessels and
  terminals, from `map/vesselPositions.js`) and keeps the latest for maps that register
  later; it re-sends when reference data arrives. The static map draws first; markers
  appear after the first fetch result.
- **Map-only configs (no sailings entry) are unsupported:** the static map draws, and the
  helper logs once (about 60 s after a map registers with no sailings entry, since pages
  register in any order) that the map doesn't function without a sailings entry.

### Route lanes

Two straight lanes inside the map's configured size: **outbound** directly above the map image,
**inbound** directly below (user-facing description and limitations in README.md "Route lanes").

- **Size:** `LANE_HEIGHT` (52 px) each, taken from the map's height: `computeView` trims the area
  equally at top and bottom (same scale, width, and mid-latitude) and returns the image height
  plus `laneHeight`; the cache key follows the trimmed area. With lanes on, at least
  `MIN_MAP_HEIGHT_WITH_LANES` (40 px) of map must remain, else a validation error. Lanes off =
  exactly the map as before.
- **Which boats** (`map/laneData.js`): outbound = configured departing → arriving, always: every
  boat crossing that leg, arrived boats within `ARRIVAL_HOLD_MS` (5 min), and the next boat to
  leave the departing terminal (docked there, or `notHere`, dimmed, only while the lane is
  otherwise empty). Inbound = boats heading to the departing terminal whose next departure from
  there goes to the arriving terminal, crossing or docked at their origin as next to leave; its
  far end is their real origin (first to arrive wins on triangle routes; empty lane → the
  arriving terminal). The departing terminal is always on the left. An arrived boat shows on
  both lanes during its hold. "Next" comes from the schedules: the feed's `ScheduledDeparture`
  for a docked boat unless stale (`STALE_FEED_SAILING_MS`), removed or canceled, else the leg
  schedules (`LATE_DEPARTURE_MS` grace); multi-stop sailings prefer non-"via" entries. Canceled
  sailings (removed or `IsCancelled`) and out-of-service boats never show.
- **Position:** each crossing boat is snapped to its leg's track (nearest segment point) → a
  **fix**: time share there, the position's time, and the expected duration (ETA − `LeftDock`,
  else the track's `typicalDurationSeconds`). The page moves it every `laneTickMs` (15 s): time
  share = fix + elapsed ÷ expected, capped at 1.0, converted to a distance share via the track's
  table (`laneMath.js`). Share 0 = the origin dock point and 1.0 = the arrival dock point,
  `laneDockInset` (28 px) inside the terminal squares. A leg without a track uses a straight
  table and elapsed time. Docked boats don't move.
- **Times** (the lead boat: arrived, then crossing furthest along, then waiting): crossing →
  actual `LeftDock` and the ETA (or `LeftDock` + expected) as estimated; waiting → estimated
  departure (scheduled + the vessel's delay from `sailings/delays.js`, or now if docked and late)
  and estimated arrival = that + typical crossing time; arrived → both actual. Arrival time =
  the `TimeStamp` of the first fetch that sees the boat docked at its destination
  (`createLaneState`, in memory).
- **Data:** `map/legSchedules.js` runs in parallel with each refresh's three calls, only while a
  map has registered with lanes on; the main leg reuses the refresh's own `scheduletoday`. Never
  logged to the DB. Pages register in any order, so a map that asks for lanes after a fetch (or
  during one) gets them right away from that fetch's data plus the other legs' schedules
  (`lanesFromLatest`: no extra refresh, nothing logged), not at the next refresh. A failed fetch gives `unavailableLanes` (terminals, `N/A` times); the lanes
  ride in `MAP_POSITIONS` (`lanes: { outbound, inbound }`).
- **Page:** `laneHtml(name)` builds each lane; `renderLanes()` replaces only the lanes' content
  (no `updateDom`), on `MAP_POSITIONS` and every tick. The timer stops on `suspend()` and
  restarts on `resume()`. Styles follow the agreed mockup: terminal abbreviation above its
  square and times below, outer-aligned; boat names above icons; docked anchors `#ccc`; fill at
  45% opacity in the lane's color (`toArriving` outbound, `toDeparting` inbound); a small
  direction triangle beside a boat waiting at its origin; `OUTBOUND`/`INBOUND` centered below
  the line.

**Example map area** used in the README and for testing (not a default): upper-left
47.73803, −122.61430; lower-right 47.57325, −122.29558 (400 × 307 px at `map.width` 400; with lanes on, a 400 × 203 px image between two 52 px lanes).

## Prediction database

Optional raw logging via `predictive_helpers/dbWriter.js`. The module only **saves** raw
data; parsing, dedup, analysis, and prediction happen in post-processing on the DB side.
- **Enabled when all four keys exist** in the entry's `predictionDb` group (`host`, `user`,
  `password`, `database`), whatever their values. Any key missing → silently off. The page
  forwards only the keys that exist (as `predictionDbHost`, `predictionDbUser`,
  `predictionDbPass`, `predictionDbName`; `port` as `predictionDbPort`).
- Each fetch writes three rows (one per response, same `snapshot_utc`), including HTTP
  errors. Duplicates are fine. The route's timetable (`sailings`) is written once per service
  day, when it loads (one more row per retry if it fails with an HTTP error).
- DB problems are reported to the page (`DB_STATUS`, sent when the status changes) and turn the
  list's title icon red. Every `FERRY_SCHEDULE` / `FERRY_ERROR` (including replays to pages that
  register later) also carries the current `dbProblem`, so a page that missed a `DB_STATUS`
  (e.g. its connection dropped while the Pi was out of memory) corrects itself at the next refresh.
- Schema (created with `CREATE DATABASE/TABLE IF NOT EXISTS`, uncompressed):
  `api_snapshots(id, snapshot_utc DATETIME(3) UTC, endpoint, departing_terminal_id,
  arriving_terminal_id, http_status, body LONGTEXT)`. `endpoint` uses the API's names.
  `http_status`/`body` are NULL if a request got no response.
- `mariadb` is loaded lazily; if the keys are present but the package is missing, one
  clear error says to run `npm install`, and the display keeps working.
- Writes are not awaited and never throw. One connection per flush. If the DB is
  unreachable: an in-memory queue (cap 288 batches, about a day), retried oldest-first;
  one warning when failing starts, one info line on recovery.
- Known gap: a network-level failure (no response) on the schedule or vessels request
  abandons that fetch, so no rows are written for that cycle.
- Querying: bodies are valid JSON (`JSON_VALUE` / `JSON_LENGTH` / `JSON_TABLE`); WSF dates
  stay in `/Date(...)/` form.

## GPIO

Optional STATUS and REFRESH LEDs and refresh buttons on a Raspberry Pi (user-facing
description and wiring in README.md). Each part runs only if its setting is present.
- **STATUS:** off until the first result; then a slow pulse (fade in 5 s, out 5 s: 0.1 Hz) or,
  while any problem is active, a fast pulse (0.25 s each way: 2 Hz). Problems: the latest
  refresh failed, the space feed failed, the timetable failed to load, the DB is failing, or a
  map failed. Resolved by the next successful refresh, a recovered DB write, or a map built.
  - **Expected fast pulse from the space feed:** WSF's `terminalsailingspace` returns HTTP 400
    ("The provided TerminalID is not valid…") for every request from about midnight to 3 AM
    Seattle time, and for scattered single requests during the day (often around 5 AM). Each
    one makes STATUS fast-pulse until the next refresh, while the screen looks normal (space
    failures are never shown there). A button press clears it only because it runs a fresh
    refresh. Kept on purpose: STATUS reports every space-feed failure, with no filtering.
- **REFRESH:** blinks at 2 Hz (0.25 s on/off) during every refresh, at least 5 blinks
  (2.5 s); a longer refresh blinks until it ends, stopping at the end of a blink.
- **Buttons:** press only (not hold or release), switch to ground with the internal pull-up,
  50 ms debounce; each calls `refresh("manual")`.
- **Both LEDs off** at start and when the module stops.
- **Why Python:** Node GPIO packages (`onoff`, `opengpio`, `node-libgpiod`) are compiled at
  install and have repeatedly broken on Raspberry Pi OS Bookworm / kernel 6.6+ in other
  MagicMirror modules; gpiozero comes with the OS, gives a real fade (software PWM on any pin),
  and handles debounce.
- **Safeguards** (keep them): the helper holds no growing state and changes an LED only on a new
  mode; it exits with both LEDs off on stdin EOF, parent exit, or SIGTERM; setup failures
  (gpiozero missing, pin busy) exit with code 2 and aren't retried; other exits are restarted
  after 10 s, then 60 s, at most 5 in an hour; the controller checks the helper's memory every
  10 min (`/proc/<pid>/status`) and restarts it above 60 MB; stdout lines over 200 characters
  and unknown lines are ignored. GPIO problems never affect the display.
- **Testing:** `tests/gpio.test.js` covers the controller with a stand-in process, the Python
  helper against a stand-in gpiozero (`tests/gpio_stub/`), and node_helper's use of it. Real
  pins only on the Pi: check by hand, and soak-test changes for at least 48 hours with the
  helper's memory and CPU sampled (it should stay flat, about 20 MB; see "Soak test on the Pi").

## Prediction data (collection built; not yet scheduled)

Goal: collect and preprocess everything needed to predict sailing **delays** and how fast
sailings **fill**. Modeling itself is a separate, later step, run ad hoc on more powerful
machines. **Built for this one setup:** it doesn't need to be general or work for other users;
anyone else can adapt the code. **Keep this section complete:** every change to the prediction
work updates it in the same pull request (jobs, tables, sources, schedule, how to run and
backfill), and it's checked against the code before merging.

### Data to collect (beyond the WSF feeds the module already logs)

| Data | Why | Source | Limits / cost | Backfill |
|---|---|---|---|---|
| **Weather** at both terminals: hourly temperature, precipitation, cloud cover, WMO weather code | Good weather brings more riders at some times of year | **Open-Meteo** (by coordinates) | Free, no key, non-commercial use; ~10,000 calls/day allowed | Yes: archive back to 1940; the most recent days via the forecast API's past days |
| **Traffic** leaving each terminal (Seattle and Bainbridge, outbound only: unloading is the main factor) | Slow traffic leaving a terminal slows unloading and loading, causing backups | **Google Routes API**: traffic-aware vs. normal travel time (WSDOT's API doesn't have the road traffic needed) | Traffic-aware requests bill as Routes **Pro**: 5,000 free/month, then $10 per 1,000. **Must stay free** (see "Keeping traffic free"). Billing account required. | No (no historical traffic) |
| **WSF bulletins** | WSF posts notices when there are problems | **The WSDOT API already used**: `schedule/rest/alerts` (active alerts: ID, type, affected routes, publish date, text) and `terminals/rest/terminalbulletins/{id}` | Free, same key | No (only active alerts are listed); poll ~every 15 min, dedupe by bulletin ID in processing |

**Traffic is stored only as a score.** Google restricts caching or storing most Maps content
(lat/lng at most 30 days; stored travel times are a grey area). So raw traffic data isn't kept
beyond what processing needs: only a derived **score of general traffic conditions** leaving
each terminal is stored, never detailed data for specific routes or road segments.
Because nothing in `FERRY` can be deleted, raw traffic responses are **never written to
`FERRY`**: the collector computes the score in memory and writes only the score.

### Architecture

- **Runs on the collection/database server** (the machine that hosts the DB), not the Pi. The
  module on the Pi keeps logging only the WSF feeds it fetches for the display.
- **Code lives in this repo, in `predictive_helpers/`**, in Python wherever it doesn't run on
  the Pi. The server runs it from its own clone of the repo.
- **Scheduled jobs on the server** (its scheduler, e.g. cron, or a container): collectors (API calls and
  inserts, each source on its own interval), plus a **nightly processing job** after service
  ends that turns the day's raw data into derived tables: one row per sailing (scheduled and
  actual departure, delay, vessel, cancelled), each sailing's fill curve, and the matching
  weather, traffic, and bulletin features. These jobs need little CPU.
- **Raw data is kept; derived data goes in derived tables.** How derived data is written
  (inserted, versioned, or rebuilt) is still to be decided. Prefer doing processing as SQL
  inside MariaDB, including across databases (e.g. `INSERT INTO <derived db>.<table> SELECT
  ... FROM FERRY.api_snapshots ...`; MariaDB 10.11's `JSON_TABLE` can unpack the raw WSF
  JSON), so data never leaves the DB server. The never-delete rule applies to `FERRY`. The DB
  user can create and write further databases on the same server (as `FERRY_COVARIATES`
  shows), so derived tables can live in a database of their own.
- **Settings come from `config.js`**, copied to the server like any other machine. Python reads it
  as plain text and pulls out the few values it needs (API keys, DB settings, route IDs) with
  simple regex written for this config, failing clearly if a value isn't found. New collector
  settings (e.g. the Google Maps key) go in the sailings entry's `apiKeys`.
- **Order of work:** set up collection for all sources first; then backfill what can be
  backfilled (weather) to the start of logging (Oct 20, 2026).

### Collection (covariates)

- **Three signals are collected on a schedule:** bulletins, weather, and traffic.
- **Every ~30 minutes**, all three, into the **`FERRY_COVARIATES`** database (same server as
  `FERRY`). Insert-only, like `FERRY`: collectors never update or delete rows.
- **Scripts** (Python, in `predictive_helpers/`), all prefixed `events_`:
  - `events_collect.py`: the runner, the only scheduled task on the server. Runs each collector in
    turn (bulletins, traffic, then weather, which waits before calling Open-Meteo) and logs a
    failure without stopping the others.
  - `events_common.py`: shared code (read `config.js`, connect to the DB, insert rows, HTTP
    requests). Every request sends a `User-Agent`, as a courtesy to the APIs' operators: built at
    run time from the module's version (`package.json`) and Python's, e.g.
    `MMM-WaStateFerry/1.0.0 (Python 3.9)` (`default_user_agent`), or the sailings entry's
    `collectors.userAgent` when set (it replaces the default; contact details, if wanted, go
    there, never in the repo). MagicMirror's own top-level `userAgent` isn't used.
  - `runlog.py`: the run log (see "Run log"); not a collector, so the insert-only check
    doesn't cover it.
  - One collector per signal, each runnable on its own: `events_bulletins.py`,
    `events_weather.py`, `events_traffic.py`.
- **Bulletins** (`events_bulletins.py`): each run fetches `schedule/rest/alerts` (all routes'
  active alerts) and `terminals/rest/terminalbulletins/{id}` for both terminals on the route,
  and stores the **raw responses unchanged** (one row each: snapshot time, endpoint, terminal ID,
  HTTP status, raw JSON). Alerts for **all routes** are kept; filtering to the route, working
  out when each bulletin appeared and disappeared, deduplicating by bulletin ID, and tagging
  happen in processing. Table `FERRY_COVARIATES.bulletin_snapshots(id, snapshot_utc
  DATETIME(3) UTC, endpoint ("alerts" | "terminalbulletins"), terminal_id (NULL for alerts),
  http_status, body LONGTEXT)`; HTTP errors are stored too, and a request with no response
  stores NULL status and body. Each run writes 3 rows with the same `snapshot_utc`.
- **Weather** (`events_weather.py`): each run gets both terminals' coordinates from WSDOT's
  `terminals/rest/terminallocations` (so weather collection fails while WSDOT is down; backfill
  fills the gap), then Open-Meteo's **current** weather at each terminal: temperature,
  apparent temperature, precipitation, rain, showers, snowfall, weather code, cloud cover,
  humidity, visibility, is-day, wind speed, gusts, and direction; metric units (°C, mm, km/h,
  m). Open-Meteo's values are model data (updated every 15 min for those coordinates), not
  station readings. Table `FERRY_COVARIATES.weather_snapshots(id, snapshot_utc, source
  ("current" | "backfill"), terminal_id, latitude, longitude, range_start, range_end (Seattle
  dates, backfill only), http_status, body)`: one raw row per terminal per run.
  - **Start delay:** a normal run waits a random 8 to 14 minutes (`START_DELAY_RANGE_S`, whole
    seconds) before its requests, because Open-Meteo's free API is busiest after the full hour and
    half-hour (many scheduled jobs) and then drops connections (the TLS handshake times out). A
    fixed 4-minute wait wasn't enough: in the evenings (about 15:00–03:00 Seattle time) every try
    from :04 to :08 timed out and tries from about :10 worked. The random time also keeps runs
    off any one busy minute. The snapshot time is taken after the wait. That's why weather runs
    last in the runner.
  - **Retry:** a current-weather request that gets no response gets up to 3 retries, waiting
    30, 60, then 120 s, with a 10 s timeout each try (`RETRY_PAUSES_S`, `CURRENT_TIMEOUT_S`);
    the row keeps the first response, or NULL status and body if none came. Worst case (every
    try fails at both terminals, after the longest wait) the weather step takes about 23 minutes,
    and the whole run about 25 even if every earlier request also times out: inside the 30-minute
    schedule, so runs never overlap (a test checks this; keep it when changing the wait or retries). HTTP errors (e.g.
    429, 503) are stored as they are, not retried. Each try is its own line in the run log.
    Backfill isn't retried (it's run by hand).
  - **Backfill:** `events_weather.py backfill START END` (Seattle dates, inclusive) stores
    hourly weather for that range from Open-Meteo's **historical forecast** API (same models as
    "current", 2022 to today; UTC times; the request covers the UTC dates spanning the Seattle
    dates), one raw row per terminal (`source` "backfill"). Backfilling again adds rows;
    processing keeps the latest per hour.
  - **Gaps:** `events_weather.py gaps START END` lists, per terminal, the half-hours (Seattle
    time) with no successful current snapshot, up to now. Read-only.
- **One table per signal** in `FERRY_COVARIATES`, created by its collector on first run
  (`CREATE DATABASE/TABLE IF NOT EXISTS`). Only the owner deletes data there; collectors and
  any code Claude writes are insert-only (a test checks the collector code for delete, drop,
  truncate, update, replace, or alter statements).
- **Traffic** (`events_traffic.py`): one Google Routes `computeRoutes` call per terminal for a
  fixed **outbound** route, the first stretch cars drive when unloading (end points set by the
  owner in Google Maps, as coordinates in `ROUTES`): **Seattle** (terminal 7) Alaskan Wy &
  Marion St → S King St & Alaskan Way S; **Bainbridge** (terminal 3) the passenger terminal →
  WA-305 & Winslow Way E. The request asks only for `routes.duration,routes.staticDuration`
  (field mask), driving, `TRAFFIC_AWARE`, no departure time. **Score** = traffic-aware ÷
  no-traffic duration (1.0 = free-flowing), rounded to 3 decimals. Table
  `FERRY_COVARIATES.traffic_scores(id, snapshot_utc, terminal_id, direction ("out"), ratio
  (NULL on failure), http_status (NULL if no response), error (short message on failure))`: one
  row per call. Durations, geometry and raw responses are never stored. Calls happen only when
  the guards in "Keeping traffic free" allow; a skipped run logs why and writes nothing. Uses
  `apiKeys.google`; without it the collector fails clearly (the others still run).
- **Settings** (`events_common.read_settings`): from the MMM-WaStateFerry sailings entry in
  `config.js`: `apiKeys.wsdot`, `apiKeys.google` (traffic only), `route.departingTerminalID` / `arrivingTerminalID`, and
  `predictionDb.host` / `user` / `password` (optional `port`), and optional
  `collectors.userAgent` (see `events_common.py` above). Default path: the MagicMirror
  install the module sits in (`../../../config/config.js` from `predictive_helpers/`);
  `FERRY_CONFIG=/path/to/config.js` overrides it (e.g. on the server). A missing value stops the
  run with an error naming the setting. `FERRY_COVARIATES_DB=FERRY_DEV` writes to a separate
  development database instead (the owner may drop it), so test runs never add rows to the
  real tables.
- **Running:** Python 3.9+ with one package, PyMySQL. In a checkout, use a virtual environment
  in the module folder (git-ignored): `python3 -m venv .venv && .venv/bin/pip install PyMySQL`.
  Then from `predictive_helpers/`: `../.venv/bin/python events_collect.py` (all collectors;
  exit code 1 if any failed) or `../.venv/bin/python events_bulletins.py` (one collector).
- **Scheduling on the collection/database server** (`predictive_helpers/run_job.sh`; set up by
  the owner, running since 2026-12-01): `bash run_job.sh collect` runs the collectors. (The
  nightly processing job is on the `nightly-processing` branch, to be picked up now that
  collection runs on the server; it adds a `process` job here.) It uses the module's `.venv` Python if
  present, else `python3` (`PYTHON` overrides); appends all output to
  `predictive_helpers/logs/<job>.log` (git-ignored; past 5 MB moved to `<job>.log.1`;
  `FERRY_LOG_DIR` overrides the folder); skips a run while the same job is still running (a
  lock directory, taken over after 2 hours); and exits with the job's exit code. Tested in
  `tests/python/test_run_job.py` with a stand-in Python. Setup steps (generic; the exact steps
  for this setup's server are in CLAUDE.local.md):
  1. Clone the repo on the server (`<base>/MagicMirror/modules/MMM-WaStateFerry`, so `config.js`
     is found at `<base>/MagicMirror/config/config.js`), check out the branch, and copy
     `config.js` there; or set `FERRY_CONFIG` in the task. If the server can't resolve the
     database host name in `config.js` (e.g. a `.local` mDNS name) and the database runs on the
     same machine, use `127.0.0.1` in the server's copy, and redo that after copying it again.
  2. The code needs **Python 3.9+** (`zoneinfo`). If the system `python3` is older, install a
     newer Python (or use a container) and create the venv with it:
     `/path/to/python3.9 -m venv .venv && .venv/bin/pip install PyMySQL` in the module folder.
     `run_job.sh` uses `.venv`, so the task runs on that Python.
  3. Schedule `bash <base>/MagicMirror/modules/MMM-WaStateFerry/predictive_helpers/run_job.sh
     collect` every 30 minutes around the clock, as the user that owns the clone (not root),
     with an alert (e.g. email) when it exits with a non-zero code.

### Run log

What each scheduled run did and why anything failed, in its own database, **`FERRY_RUNLOG`**
(same server), so problems can be read with a query instead of from the server's log file.
`predictive_helpers/runlog.py`, used by `events_collect.py`.
- **Tables** (created on first use): `runs(id, job, host, started_utc, finished_utc, result
  ("running" | "ok" | "failed"), exit_code)`, one row per run; `messages(id, run_id,
  logged_utc, collector, level ("info" | "warning" | "error"), message, detail)`, one row per
  event. Times are UTC.
- **What's recorded:** every HTTP request each collector makes (`GET`/`POST`, host and path,
  HTTP status and seconds taken; never the query string, which holds the WSDOT key): `info`
  for a response, `warning` for an HTTP error status, `error` with the reason (e.g.
  `TimeoutError: timed out`) when no response came. Then each collector's result: `info`, or
  `warning` when some of its requests failed ("2 row(s) written; 2 of 3 request(s) failed"),
  or `error` with the traceback in `detail` when it failed. A run still "running" with no
  finish time stopped partway.
- **Short-lived:** every run deletes rows older than 14 days (`RETENTION_DAYS`). This is the
  only code allowed to update or delete: `runlog.write` refuses any statement that targets
  another database, or a database whose name doesn't contain `RUNLOG`.
- **Never stops collection:** if the run log can't be written, one line in the log file says
  so and the run continues without it. The log file still gets every result, plus a line for
  each request with no response.
- `FERRY_RUNLOG_DB` overrides the name for development runs (e.g. `FERRY_RUNLOG_DEV`);
  `FERRY_COVARIATES_DB` doesn't change it, so dev collection runs are logged in the real run
  log (their `host` shows where they ran).
- Example, the last day's problems:
  `SELECT logged_utc, collector, level, message FROM FERRY_RUNLOG.messages WHERE level <> 'info'
  AND logged_utc > UTC_TIMESTAMP() - INTERVAL 1 DAY ORDER BY id;`

### Keeping traffic free (owner's requirement)

Traffic collection must **always** stay inside Google's free tier. Every change to traffic
keeps all of these:
- **Google Cloud per-day quota** on Compute Routes is the hard backstop (requests past it fail
  for the rest of the day; it resets at midnight Pacific). Keep `DAILY_LIMIT` below it.
- **Guards in code**, checked before any call (`events_traffic.skip_reason`, read-only): service
  hours only (4:30 AM–1:30 AM Seattle time), at most one round per `INTERVAL`, at most
  `DAILY_LIMIT` calls per Pacific day and `MONTHLY_LIMIT` per month, counted from the rows in
  `traffic_scores` (each call writes one). The guards count per database, so `FERRY_DEV` runs
  aren't counted against `FERRY_COVARIATES`; the Google quota counts both.
- **Pro features only:** never tolls, two-wheeler or large-vehicle routing, or traffic on
  polylines (Enterprise SKU: 1,000 free/month). A test checks the exact request shape.
- **Phase 2 (now):** the owner verified in Billing → Reports that the calls bill as "Routes:
  Compute Routes Pro" (2026-12-01). Quota 150/day (and 5/min); `INTERVAL` 30 min,
  `DAILY_LIMIT` 90, `MONTHLY_LIMIT` 4,500 (Pro: 5,000 free/month). Expected use ≈ 84 calls/day,
  ~2,600/month. Phase 1 (before Pro was confirmed) was quota 32/day, `INTERVAL` 90 min,
  `DAILY_LIMIT` 28, `MONTHLY_LIMIT` 900: free even if billed as Enterprise.
- **Before any change in call volume** (limits, interval, routes, request fields), re-check
  Google's current pricing and SKU triggers, and keep 31 days × `DAILY_LIMIT` under the free cap.
- Free usage appears to be counted across the whole billing account: keep other Google Maps
  usage off it.

## Open work

- **Prediction data collection and processing:** see "Prediction data".
- **Delay prediction** and **fill prediction** (modeling): after the data is collected and
  processed; run ad hoc on more powerful machines, outside this module.
  - **Modeling backlog:** covariates that don't need collecting, built by the modeling code
    when it runs:
    - **Holidays:** Python `holidays` library (`US`, subdivision `WA`), including observed
      days; e.g. summer 3-day weekends bring more vehicles.
    - **School calendars:** school breaks change ridership. No calendar feeds exist
      (Bainbridge Island SD, Seattle Public Schools): a small hand-maintained file from the
      districts' yearly calendars (OSPI also lists statewide breaks), updated yearly.
    - **Events** at **Lumen Field** and **T-Mobile Park** (a short walk from Colman Dock): game
      and concert traffic delays sailings. Sports schedules are well documented, so they're
      looked up when the model runs, e.g. MLB's free Stats API (`statsapi.mlb.com`, no key) for
      Mariners home games, and the teams' published schedules for Seahawks, Sounders and Reign.
      A Ticketmaster collector was built and removed (2026-12-01): its key needs a company email.
## Rejected ideas

Ideas that were considered and rejected, with the reason, so they aren't proposed again.
Raise one again only if circumstances change (and say what changed).

- **Reusing the schedule via WSF's `cacheflushdate`:** the schedule's flush date changes
  every 5 minutes regardless of content, so skipping unchanged schedules saved almost
  nothing for the added complexity.
- **NWS api.weather.gov for weather data:** it keeps only 7 days of station observations, so
  it can't backfill; Open-Meteo is used instead.
- **A separate indicator for when a backed-up DB queue has been flushed:** not needed. While
  writes are failing (so the queue is backing up), the DB problem is active: red title icon and
  STATUS LED fast pulse. Both clear only on a successful flush, which empties the queue.
- **More than one route per MagicMirror installation:** unsupported by design; a second
  route is ignored with a warning, and the README describes a fork workaround (see
  "Design constraint: one route").
- **Letting a map entry drive the fetch cycle** (map-only configs): unsupported by design;
  keep a sailings entry. (Don't detect "no sailings entry" via MagicMirror's browser
  `config` object.)
- **A durable automated test of the DB write queue and recovery:** not pursued.
