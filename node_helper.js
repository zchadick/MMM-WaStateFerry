const path = require("node:path");
const NodeHelper = require("node_helper");
const Log = require("logger");
const { createDbWriter } = require("./predictive_helpers/dbWriter");
const { validateMapConfig, createMapBuilder } = require("./map/mapBuilder");
const { createReferenceData } = require("./map/referenceData");
const { buildVesselPositions } = require("./map/vesselPositions");
const { createRouteTracks } = require("./map/routeTracks");
const { createLegSchedules } = require("./map/legSchedules");
const { buildLanes, createLaneState, unavailableLanes } = require("./map/laneData");
const { buildSailings, parseWsdotDate } = require("./sailings/buildSailings");
const { createDelayTracker } = require("./sailings/delays");
const { createTimetable } = require("./sailings/timetable");
const { createGpio, validateGpioConfig } = require("./gpio/gpioController");

// A map needs a sailings entry to drive the fetch cycle; warn once if none registers within this time
const MAP_ONLY_WARNING_MS = 60 * 1000;

const API = "https://www.wsdot.wa.gov/ferries/api";

// Extra refreshes this long before each upcoming sailing's scheduled and estimated departure
const PRE_DEPARTURE_MS = 60 * 1000;

// Per-vessel delays, flushed after the day's last sailing (see sailings/delays.js)
const delayTracker = createDelayTracker();

// In-memory record per sailing: actual departure, last space count seen, cancellation.
// Never written to disk; rebuilt from the API after a restart. Keyed by "<departingTerminalID>:<scheduled ms>".
const sailingMemory = new Map();

// Writes raw API responses to the prediction DB (only if configured in config.js); reports DB problems
let dbStatusListener = () => {};
const dbWriter = createDbWriter(Log, { onStatusChange: problem => dbStatusListener(problem) });

module.exports = NodeHelper.create({
  // The prediction-DB writer (a property so tests can observe what gets logged)
  dbWriter,

  start() {
    Log.log(`Starting node helper for: ${this.name}`);
    // One route per installation (see README): settings come from the first page to register
    this.settings = null;
    this.routeKey = null;
    this.latestResult = null;
    this.refreshTimer = null;
    this.inFlight = null;
    this.lastManualAt = -Infinity; // last refresh started by a button (for its cooldown)
    this.warnedRoutes = new Set();
    // Map view: built lazily; a map never sets the route or starts fetching
    this.mapBuilder = null;
    this.sailingsRegistered = false;
    this.mapWarningTimer = null;
    // Map markers: reference data (abbreviations, terminals), the latest vessel feed, and whether any map is shown
    this.reference = null;
    this.latestVesselFeed = null;
    this.latestPositions = null;
    this.mapRegistered = false;
    // Route lanes (map.lanes): wanted once any map asks for them; built after each fetch (map/laneData.js)
    this.lanesWanted = false;
    this.routeTracks = null;
    this.legSchedules = null;
    this.laneState = null;
    this.latestLanes = null;
    this.laneInputs = null; // the latest successful fetch's data, so a map that asks for lanes later gets them right away
    // Pre-departure refreshes and the DB status for the title icon
    this.departureTimer = null;
    this.dbProblem = false;
    dbStatusListener = problem => this.setDbProblem(problem);
    this.timetable = null;
    // Optional GPIO LEDs and buttons (gpio/gpioController.js), and the active problems STATUS shows:
    // the latest refresh, the sailing-space feed, the timetable, the DB, and any map that failed
    this.gpio = null;
    this.problems = null;
    this.mapProblems = new Set();
  },

  stop() {
    clearTimeout(this.refreshTimer);
    clearTimeout(this.departureTimer);
    clearTimeout(this.mapWarningTimer);
    if (this.reference) this.reference.stop();
    if (this.gpio) this.gpio.stop(); // both LEDs off
  },

  socketNotificationReceived(notification, payload) {
    if (notification === "CONFIG_ERROR") {
      // A page found old setting names in config.js (it shows the same message on screen)
      Log.error(`[MMM-WaStateFerry] ${payload && payload.message}`);
    } else if (notification === "REGISTER") {
      if (payload && payload.type === "map") {
        this.registerMap(payload);
      } else {
        this.register(payload);
      }
    }
  },

  // Each page registers once with its merged settings (weather-module pattern); the helper runs the fetch cycle
  register(settings) {
    this.sailingsRegistered = true;
    const routeKey = `${settings.departingTerminalID}-${settings.arrivingTerminalID}`;

    if (!this.settings) {
      this.settings = settings;
      this.routeKey = routeKey;
      this.getReference().start(settings.apiKey);
      this.startGpio(settings);
      this.refresh("startup");
      return;
    }

    if (routeKey !== this.routeKey && !this.warnedRoutes.has(routeKey)) {
      this.warnedRoutes.add(routeKey);
      Log.warn(`[MMM-WaStateFerry] Only one route is supported per MagicMirror. Ignoring an entry for route ${routeKey} `
        + `(departing-arriving terminal IDs); the active route is ${this.routeKey}. See the README.`);
    }

    // Reloads, extra pages, and other entries reuse the one cycle: send the latest result right away.
    // A page for a different route sees the active routeKey and shows a notice instead of sailings.
    if (this.latestResult) this.sendLatestResult();
    if (this.dbProblem) this.sendSocketNotification("DB_STATUS", { problem: true, routeKey: this.routeKey });
  },

  // An active prediction-DB problem starts or clears: the list's title icon turns red while it lasts
  setDbProblem(problem) {
    this.dbProblem = problem;
    this.sendSocketNotification("DB_STATUS", { problem, routeKey: this.routeKey });
    this.setProblem("db", problem);
  },

  // GPIO LEDs and buttons, only if any GPIO setting is in config.js (sailings entry)
  startGpio(settings) {
    const { pins, errors } = validateGpioConfig(settings);
    if (errors.length > 0) Log.warn(`[MMM-WaStateFerry] GPIO turned off, invalid settings: ${errors.join("; ")}`);
    if (!pins) return;
    this.gpio = createGpio({ Log, pins, onPress: () => this.refresh("manual") });
    this.gpio.start();
    this.updateGpioStatus();
  },

  getProblems() {
    if (!this.problems) this.problems = { refresh: false, space: false, timetable: false, db: false };
    return this.problems;
  },

  setProblem(name, active) {
    this.getProblems()[name] = active;
    this.updateGpioStatus();
  },

  // STATUS LED: off until the first result, then a slow pulse, or a fast pulse while any problem is active
  updateGpioStatus() {
    if (!this.gpio) return;
    const problem = Object.values(this.getProblems()).some(Boolean) || this.mapProblems.size > 0;
    this.gpio.setStatus(!this.latestResult ? "off" : problem ? "error" : "ok");
  },

  setMapProblem(identifier, active) {
    if (active) this.mapProblems.add(identifier); else this.mapProblems.delete(identifier);
    this.updateGpioStatus();
  },

  // Map pages register once with their merged map settings and get back their own map
  // (replies carry the page's identifier, so several maps can be on screen at once)
  registerMap(settings) {
    const { identifier } = settings;
    this.warnIfMapOnly();

    const errors = validateMapConfig(settings);
    if (errors.length > 0) {
      Log.warn(`[MMM-WaStateFerry] Invalid map settings (${identifier}): ${errors.join("; ")}`);
      this.sendSocketNotification("MAP_ERROR", { identifier, errors });
      this.setMapProblem(identifier, true);
      return Promise.resolve();
    }

    this.mapRegistered = true;
    if (settings.mapLanes === true && !this.lanesWanted) {
      this.lanesWanted = true;
      // A fetch already ran without lanes (pages register in any order): build them now, not at the next refresh.
      // A fetch in progress builds them when it finishes (see fetchSchedule).
      if (this.laneInputs && !this.inFlight) this.lanesFromLatest();
    }
    return this.getMapBuilder().getOrBuildMap(settings)
      .then(({ file, view }) => {
        // The view lets the page place markers with the same projection the SVG was drawn with
        const { west, north, east, south, k, scale, width, height } = view;
        this.sendSocketNotification("MAP_READY", { identifier, file, width, height, laneHeight: view.laneHeight || 0, view: { west, north, east, south, k, scale, width, height } });
        this.setMapProblem(identifier, false);
        if (this.latestPositions) this.sendSocketNotification("MAP_POSITIONS", this.latestPositions);
      })
      .catch(error => {
        Log.error(`[MMM-WaStateFerry] Map could not be built (${identifier}): ${error.message}`);
        this.sendSocketNotification("MAP_ERROR", { identifier, errors: [`Map could not be built: ${error.message}`] });
        this.setMapProblem(identifier, true);
      });
  },

  getMapBuilder() {
    if (!this.mapBuilder) {
      this.mapBuilder = createMapBuilder({
        dataDir: path.join(this.path, "map_data"),
        cacheDir: path.join(this.path, "map_cache"),
        Log
      });
    }
    return this.mapBuilder;
  },

  getReference() {
    if (!this.reference) {
      this.reference = createReferenceData({ Log, onUpdate: () => this.publishPositions() });
    }
    return this.reference;
  },

  // Route lanes: the route tracks (read from disk once), the other legs' schedules, and arrivals between fetches
  getLaneParts() {
    if (!this.routeTracks) this.routeTracks = createRouteTracks({ Log });
    if (!this.legSchedules) this.legSchedules = createLegSchedules({ Log });
    if (!this.laneState) this.laneState = createLaneState();
    return { tracks: this.routeTracks, legSchedules: this.legSchedules, state: this.laneState };
  },

  // Called by fetchSchedule() after a successful fetch (before the markers are sent, which carry the lanes)
  updateLanes({ vessels, legs, departingTerminalID, arrivingTerminalID, cancelledDepMs }) {
    const { tracks, state } = this.getLaneParts();
    const now = Date.now();
    const reference = this.reference ? this.reference.get() : { abbrevById: {}, terminals: [] };
    state.observe(Array.isArray(vessels) ? vessels : [], now);
    this.latestLanes = buildLanes({ vessels, legs, departingTerminalID, arrivingTerminalID, cancelledDepMs,
      delayMs: delayTracker.delayMs, tracks, reference, state, now });
  },

  // Lanes from the latest fetch's data plus the other legs' schedules (no full refresh, nothing logged)
  async lanesFromLatest() {
    const input = this.laneInputs;
    if (!input) return;
    const { apiKey, departingTerminalID, arrivingTerminalID, scheduleData, vessels, cancelledDepMs } = input;
    const result = await this.getLaneParts().legSchedules.update({ apiKey, departingTerminalID, arrivingTerminalID,
      now: Date.now(), mainSchedule: scheduleData })
      .catch(error => { Log.warn(`[MMM-WaStateFerry] Route lanes: schedules not loaded (${error.message})`); return null; });
    if (this.laneInputs !== input) return; // a newer fetch has replaced this data (and built its own lanes)
    this.updateLanes({ vessels, legs: result ? result.legs : {}, departingTerminalID, arrivingTerminalID, cancelledDepMs });
    this.publishPositions();
  },

  // The season's timetable, to spot sailings WSF removed from today's schedule (sailings/timetable.js)
  getTimetable() {
    if (!this.timetable) this.timetable = createTimetable({ Log });
    return this.timetable;
  },

  // Called by fetchSchedule() after each successful fetch: keep the vessel feed for the map markers
  recordVesselFeed(vessels, routeVesselIDs, departingTerminalID, arrivingTerminalID) {
    this.latestVesselFeed = { vessels, routeVesselIDs, departingTerminalID, arrivingTerminalID };
    this.publishPositions();
  },

  // Send marker data to map pages (only once a map is shown; also re-sent when reference data arrives)
  publishPositions() {
    if (!this.latestVesselFeed) return;
    const reference = this.reference ? this.reference.get() : { abbrevById: {}, terminals: [] };
    this.latestPositions = buildVesselPositions({ ...this.latestVesselFeed, reference });
    if (this.lanesWanted && this.latestLanes) this.latestPositions.lanes = this.latestLanes;
    if (this.mapRegistered) this.sendSocketNotification("MAP_POSITIONS", this.latestPositions);
  },

  // Pages register in any order, so only warn if no sailings entry has registered a while after a map did
  warnIfMapOnly() {
    if (this.sailingsRegistered || this.mapWarningTimer) return;
    this.mapWarningTimer = setTimeout(() => {
      if (!this.sailingsRegistered) {
        Log.warn("[MMM-WaStateFerry] The map does not function without a sailings entry: add an MMM-WaStateFerry "
          + "entry without type \"map\" (or with type \"sailings\") to config.js. Ferries and terminals won't appear until then.");
      }
    }, MAP_ONLY_WARNING_MS);
    // Only a log message: never keeps the process running on its own
    if (this.mapWarningTimer.unref) this.mapWarningTimer.unref();
  },

  // One full fetch cycle. Callers: startup, timer, pre-departure ("departure"), and later GPIO ("manual").
  refresh(trigger) {
    if (!this.settings) return Promise.resolve();

    // Overlapping triggers join the fetch in progress
    if (this.inFlight) return this.inFlight;

    // Button presses within the cooldown of the last button refresh are ignored (timer and
    // pre-departure refreshes don't count toward it, so a press can always pull the latest data)
    if (trigger === "manual") {
      if (Date.now() - this.lastManualAt < this.settings.manualRefreshCooldown) {
        Log.debug("[MMM-WaStateFerry] Refresh button ignored (cooldown)");
        return Promise.resolve();
      }
      this.lastManualAt = Date.now();
    }

    clearTimeout(this.refreshTimer);
    this.sendSocketNotification("FETCH_STARTED", { routeKey: this.routeKey });
    if (this.gpio) this.gpio.refreshStarted();

    // Timer settings stay with the helper; the rest are fetch settings (route, API key, DB keys if present)
    const { updateInterval, manualRefreshCooldown, gpioStatusLed, gpioRefreshLed, gpioButtons, ...fetchSettings } = this.settings;
    this.inFlight = this.fetchSchedule(fetchSettings).finally(() => {
      this.inFlight = null;
      if (this.gpio) this.gpio.refreshFinished();
      // The countdown restarts after every refresh, whatever triggered it
      this.refreshTimer = setTimeout(() => this.refresh("timer"), updateInterval);
    });
    return this.inFlight;
  },

  // Send a result to every page (tagged with its route) and keep it for pages that register later
  sendResult(notification, payload, routeKey) {
    this.latestResult = { notification, payload: { ...payload, routeKey } };
    this.sendLatestResult();
    this.setProblem("refresh", notification === "FERRY_ERROR");
  },

  // The latest result with the DB status as of now (also on replays, so a page never gets a stale status)
  sendLatestResult() {
    const { notification, payload } = this.latestResult;
    this.sendSocketNotification(notification, { ...payload, dbProblem: this.dbProblem });
  },

  // Extra refreshes 1 minute before the next upcoming sailing's scheduled and estimated departures.
  // Each refresh re-plans this, so only the next one is ever pending.
  scheduleDepartureRefresh(rows) {
    clearTimeout(this.departureTimer);
    if (!this.settings) return;
    const now = Date.now();
    const targets = rows
      .filter(row => !row.hasDeparted && !row.isCancelled)
      .flatMap(row => [row.departingTimestamp, row.estDeptTimestamp])
      .map(departure => departure - PRE_DEPARTURE_MS)
      .filter(target => target > now + 5000);
    if (targets.length === 0) return;
    const next = Math.min(...targets);
    this.departureTimer = setTimeout(() => this.refresh("departure"), next - now);
  },

  // Any remaining payload keys are the prediction DB settings (present only if set in config.js)
  async fetchSchedule({ departingTerminalID, arrivingTerminalID, apiKey, maxSailings, ...dbConfig }) {
    const routeKey = `${departingTerminalID}-${arrivingTerminalID}`;
    // Note: OnlyRemainingTimes is set to 'false' to pull the entire day's schedule
    const scheduleUrl = `${API}/schedule/rest/scheduletoday/${departingTerminalID}/${arrivingTerminalID}/false?apiaccesscode=${apiKey}`;
    const vesselsUrl = `${API}/vessels/rest/vessellocations?apiaccesscode=${apiKey}`;
    // Sailing space is per departing terminal; filtered to arriving terminal below
    const spaceUrl = `${API}/terminals/rest/terminalsailingspace/${departingTerminalID}?apiaccesscode=${apiKey}`;

    // Route lanes: the other legs' schedules load alongside the three calls below (never logged)
    let resolveMain = () => {};
    const lanesLegs = this.lanesWanted
      ? this.getLaneParts().legSchedules.update({ apiKey, departingTerminalID, arrivingTerminalID, now: Date.now(),
        mainSchedule: new Promise(resolve => { resolveMain = resolve; }) })
        .catch(error => { Log.warn(`[MMM-WaStateFerry] Route lanes: schedules not loaded (${error.message})`); return null; })
      : null;

    try {
      // Sailing space is optional: a failed request resolves to null instead of rejecting
      const [scheduleRes, vesselsRes, spaceRes] = await Promise.all([
        fetch(scheduleUrl, { headers: { Accept: "application/json" } }),
        fetch(vesselsUrl, { headers: { Accept: "application/json" } }),
        fetch(spaceUrl, { headers: { Accept: "application/json" } }).catch(() => null)
      ]);

      // Read each response once as raw text: stored as-is in the prediction DB, parsed below for display
      const scheduleText = await scheduleRes.text();
      const vesselsText = await vesselsRes.text();
      const spaceText = spaceRes ? await spaceRes.text().catch(() => null) : null;

      // Send raw responses (including HTTP errors) to the prediction DB; not awaited so it never delays the display
      const snapshotTime = new Date();
      this.dbWriter.write(dbConfig, [
        { snapshotTime, endpoint: "scheduletoday", departingTerminalID, arrivingTerminalID, httpStatus: scheduleRes.status, body: scheduleText },
        { snapshotTime, endpoint: "vessellocations", departingTerminalID, arrivingTerminalID, httpStatus: vesselsRes.status, body: vesselsText },
        { snapshotTime, endpoint: "terminalsailingspace", departingTerminalID, arrivingTerminalID, httpStatus: spaceRes ? spaceRes.status : null, body: spaceText }
      ]);

      if (!scheduleRes.ok) throw new Error(`HTTP ${scheduleRes.status} on schedule`);
      if (!vesselsRes.ok) throw new Error(`HTTP ${vesselsRes.status} on vessel locations`);

      const scheduleData = JSON.parse(scheduleText);
      resolveMain(scheduleData);
      const vesselsData = JSON.parse(vesselsText);

      // Sailing space failures are logged but never shown on screen; space fields fall back to null
      let spaceData = null;
      try {
        if (!spaceRes) throw new Error("request failed on sailing space");
        if (!spaceRes.ok) throw new Error(`HTTP ${spaceRes.status} on sailing space`);
        spaceData = JSON.parse(spaceText);
      } catch (spaceError) {
        Log.warn(`[MMM-WaStateFerry] ${spaceError.message}`);
      }
      this.getProblems().space = spaceData === null; // shown by the STATUS LED with this refresh's result

      // Today's timetable sailings (loaded on the first fetch of each service day; its response is logged
      // to the DB then). Null if unavailable: only WSF's cancelled flag marks cancellations.
      const combo = Array.isArray(scheduleData.TerminalCombos) ? scheduleData.TerminalCombos[0] : null;
      const scheduledMs = (combo && Array.isArray(combo.Times) ? combo.Times : [])
        .map(t => parseWsdotDate(t.DepartingTime)).filter(Boolean).map(d => d.getTime());
      const expected = await this.getTimetable().expectedFor({
        apiKey, departingTerminalID, arrivingTerminalID, scheduledMs,
        onResponse: (httpStatus, body) => this.dbWriter.write(dbConfig, [
          { snapshotTime: new Date(), endpoint: "sailings", departingTerminalID, arrivingTerminalID, httpStatus, body }
        ])
      });
      this.getProblems().timetable = this.getTimetable().isFailing(); // shown with this refresh's result

      // Rows for the display (see sailings/buildSailings.js); all times are UTC timestamps
      const built = buildSailings({
        scheduleData, vesselsData, spaceData, departingTerminalID, arrivingTerminalID, maxSailings,
        now: Date.now(), delays: delayTracker, sailingMemory, expected
      });
      Log.debug(`[MMM-WaStateFerry] Vessel delays (ms): ${JSON.stringify(delayTracker.snapshot())}`);

      // Route lanes (sent with the markers below); canceled sailings never show on them
      const cancelledDepMs = new Set(built.sailings.filter(s => s.isCancelled).map(s => s.departingTimestamp));
      this.laneInputs = { apiKey, departingTerminalID, arrivingTerminalID, scheduleData, vessels: vesselsData, cancelledDepMs };
      if (lanesLegs) {
        const legsResult = await lanesLegs;
        this.updateLanes({ vessels: vesselsData, legs: legsResult ? legsResult.legs : {}, departingTerminalID, arrivingTerminalID, cancelledDepMs });
      }

      // Map view: hand the vessel feed to the helper for ferry markers
      this.recordVesselFeed(vesselsData, built.routeVesselIDs, departingTerminalID, arrivingTerminalID);

      this.sendResult("FERRY_SCHEDULE", {
        sailings: built.sailings,
        departingTerminalName: built.departingTerminalName,
        arrivingTerminalName: built.arrivingTerminalName,
        lastUpdatedTimestamp: Date.now()
      }, routeKey);
      this.scheduleDepartureRefresh(built.sailings);

      // A map asked for lanes while this fetch was running: build them now (after the list has its result)
      if (this.lanesWanted && !lanesLegs) await this.lanesFromLatest();

    } catch (error) {
      Log.error(`[MMM-WaStateFerry] ${error.message}`);
      this.sendResult("FERRY_ERROR", { message: error.message }, routeKey);
      // Route lanes: terminals only, "N/A" for the times (the map's markers keep their last positions)
      resolveMain(null);
      if (lanesLegs) {
        await lanesLegs;
        const reference = this.reference ? this.reference.get() : { abbrevById: {}, terminals: [] };
        this.latestLanes = unavailableLanes({ departingTerminalID, arrivingTerminalID, reference });
        this.publishPositions();
      }
    }
  }
});
