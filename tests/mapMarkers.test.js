// Map view phase 2: vessel/terminal marker data, reference data, helper messages, and the page's markers.
// Stand-in API data and a mock clock; no network or DB.

const { test, mock } = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");
const path = require("node:path");
const { buildVesselPositions } = require("../map/vesselPositions");
const { createReferenceData, REFRESH_MS } = require("../map/referenceData");

// ---- Marker data (map/vesselPositions.js) ----

const vessel = (overrides = {}) => ({
  VesselID: 25, VesselName: "Puyallup", InService: true, AtDock: false, Latitude: 47.61, Longitude: -122.43,
  Heading: 100, ArrivingTerminalID: 7, ...overrides
});
const reference = {
  abbrevById: { 25: "PUY", 37: "WEN", 15: "ISS" },
  terminals: [
    { id: 3, name: "Bainbridge Island", lat: 47.622339, lon: -122.509617 },
    { id: 7, name: "Seattle", lat: 47.602501, lon: -122.340472 },
    { id: 12, name: "Kingston", lat: 47.796, lon: -122.496 }
  ]
};
const build = vessels => buildVesselPositions({
  vessels, routeVesselIDs: new Set([25, 37]), departingTerminalID: 3, arrivingTerminalID: 7, reference
});

test("vessel states: to departing, to arriving, docked, and other", () => {
  const { vessels } = build([
    vessel({ VesselID: 25, ArrivingTerminalID: 7 }),
    vessel({ VesselID: 37, VesselName: "Wenatchee", ArrivingTerminalID: 3 }),
    vessel({ VesselID: 37, VesselName: "Wenatchee", AtDock: true, ArrivingTerminalID: null }),
    vessel({ VesselID: 15, VesselName: "Issaquah", ArrivingTerminalID: 4 }),
    vessel({ VesselID: 25, ArrivingTerminalID: 4 }) // a route boat running some other trip
  ]);
  assert.deepStrictEqual(vessels.map(v => v.state), ["toArriving", "toDeparting", "docked", "other", "other"]);
});

test("out-of-service vessels and vessels without a position are not shown", () => {
  const { vessels } = build([
    vessel(), vessel({ VesselID: 37, InService: false }), vessel({ VesselID: 15, Latitude: null })
  ]);
  assert.deepStrictEqual(vessels.map(v => v.id), [25]);
});

test("vessel labels are abbreviations, falling back to the name", () => {
  const { vessels } = build([vessel(), vessel({ VesselID: 99, VesselName: "Newboat" })]);
  assert.deepStrictEqual(vessels.map(v => v.label), ["PUY", "Newboat"]);
});

test("terminals are marked departing, arriving, or other, with full names", () => {
  const { terminals } = build([]);
  assert.deepStrictEqual(terminals.map(t => [t.label, t.kind]),
    [["Bainbridge Island", "departing"], ["Seattle", "arriving"], ["Kingston", "other"]]);
});

// ---- Reference data (map/referenceData.js) ----

const API_BODIES = {
  vesselbasics: [{ VesselID: 25, VesselAbbrev: "PUY" }, { VesselID: 37, VesselAbbrev: "WEN" }],
  terminallocations: [{ TerminalID: 7, TerminalName: "Seattle ", TerminalAbbrev: "P52", Latitude: 47.6025, Longitude: -122.3405 }]
};
const stubFetch = (bodies, calls) => async url => {
  calls.push(url);
  const name = Object.keys(bodies).find(n => url.includes(n));
  const body = bodies[name];
  return body instanceof Error ? new Response("{}", { status: 500 }) : new Response(JSON.stringify(body), { status: 200 });
};

test("reference data: loads abbreviations and terminals (names trimmed), and notifies", async () => {
  const calls = [];
  global.fetch = stubFetch(API_BODIES, calls);
  let updates = 0;
  const ref = createReferenceData({ Log: { warn() {} }, onUpdate: () => updates++ });
  await ref.start("test-key");
  ref.stop();
  assert.deepStrictEqual(ref.get().abbrevById, { 25: "PUY", 37: "WEN" });
  assert.deepStrictEqual(ref.get().terminals, [{ id: 7, name: "Seattle", abbr: "P52", lat: 47.6025, lon: -122.3405 }]);
  assert.strictEqual(updates, 1);
  assert.strictEqual(calls.length, 2);
});

test("reference data: a failed refresh keeps the previous data and logs a warning", async () => {
  const warnings = [];
  global.fetch = stubFetch(API_BODIES, []);
  const ref = createReferenceData({ Log: { warn: w => warnings.push(w) } });
  await ref.start("test-key");
  global.fetch = stubFetch({ vesselbasics: new Error("down"), terminallocations: new Error("down") }, []);
  await ref.refresh();
  ref.stop();
  assert.deepStrictEqual(ref.get().abbrevById, { 25: "PUY", 37: "WEN" });
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /not updated: HTTP 500/);
});

test("reference data: starts once, then refreshes daily", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const calls = [];
    global.fetch = stubFetch(API_BODIES, calls);
    const ref = createReferenceData({ Log: { warn() {} } });
    await ref.start("test-key");
    await ref.start("test-key"); // ignored
    assert.strictEqual(calls.length, 2);
    mock.timers.tick(REFRESH_MS);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(calls.length, 4);
    ref.stop();
  } finally {
    mock.timers.reset();
  }
});

// ---- Helper: MAP_POSITIONS ----

const HELPER_PATH = path.resolve(__dirname, "../node_helper.js");
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "node_helper") return { create: def => def };
  if (request === "logger") return { log() {}, info() {}, warn() {}, error() {}, debug() {} };
  return originalLoad.call(this, request, ...rest);
};
function loadHelper() {
  delete require.cache[HELPER_PATH];
  const helper = require(HELPER_PATH);
  helper.sent = [];
  helper.sendSocketNotification = (notification, payload) => helper.sent.push({ notification, payload });
  helper.start();
  helper.mapBuilder = { getOrBuildMap: async () => ({ file: "0123456789abcdef.svg", view: { west: 0, north: 0, east: 1, south: -1, k: 1, scale: 1, width: 1, height: 1 } }) };
  return helper;
}
const mapSettings = {
  type: "map", identifier: "module_9_MMM-WaStateFerry",
  mapUpperLeft: { lat: 47.73803, lon: -122.61430 }, mapLowerRight: { lat: 47.57325, lon: -122.29558 }, mapWidth: 400, mapDetail: "auto",
  mapLayers: { depth: true, contours: true, coastline: true },
  mapColors: { land: "#3a3a3a", water: "#1f3a52", depth: ["#1a3247", "#162b3d", "#122433", "#0e1d2a", "#0a1620", "#060f17"], contour: "rgba(0,0,0,0.25)", coastline: "#626e78" },
  mapLineWidths: { coastline: 1, contour: 0.5 }, mapEdgeFade: 0.06, mapMarkerSize: 14, mapLabelSize: 11,
  mapMarkerColors: { otherBoat: "#3d3d3d", dockedBoat: "#000000", dockedBoatLabel: "#9a9a9a", toDeparting: "#7fa7c9", toArriving: "#d8c8a0", departingTerminal: "#7fa7c9", arrivingTerminal: "#d8c8a0", otherTerminal: "#666" },
  mapIcons: { underway: "fa-location-arrow", docked: "fa-anchor", terminal: "fa-square" }
};
const names = helper => helper.sent.map(m => m.notification);

test("helper: no MAP_POSITIONS until a map is shown", () => {
  const helper = loadHelper();
  helper.recordVesselFeed([vessel()], new Set([25]), 3, 7);
  assert.deepStrictEqual(names(helper), []);
});

test("helper: a map gets MAP_READY with its view, then the latest positions", async () => {
  const helper = loadHelper();
  helper.recordVesselFeed([vessel()], new Set([25]), 3, 7);
  await helper.registerMap(mapSettings);
  assert.deepStrictEqual(names(helper), ["MAP_READY", "MAP_POSITIONS"]);
  assert.ok(helper.sent[0].payload.view, "MAP_READY carries the view");
  assert.strictEqual(helper.sent[1].payload.vessels[0].state, "toArriving");
});

test("helper: each fetch sends positions; reference data arriving later re-sends them", async () => {
  const helper = loadHelper();
  await helper.registerMap(mapSettings);
  helper.sent.length = 0;
  helper.recordVesselFeed([vessel()], new Set([25]), 3, 7);
  assert.deepStrictEqual(names(helper), ["MAP_POSITIONS"]);
  assert.strictEqual(helper.sent[0].payload.vessels[0].label, "Puyallup", "no abbreviations yet");

  global.fetch = stubFetch(API_BODIES, []);
  await helper.getReference().start("test-key");
  helper.getReference().stop();
  const last = helper.sent[helper.sent.length - 1];
  assert.strictEqual(last.notification, "MAP_POSITIONS");
  assert.strictEqual(last.payload.vessels[0].label, "PUY");
  assert.strictEqual(last.payload.terminals[0].label, "Seattle");
});

// ---- Page: marker HTML ----

let definition = null;
global.Module = { register: (name, def) => { definition = def; } };
require(path.resolve(__dirname, "../MMM-WaStateFerry.js"));
const mapPage = (configOverrides = {}) => {
  const m = Object.assign(Object.create(definition), { config: { ...definition.defaults, type: "map", ...configOverrides } });
  m.config = m.mergeDefaults(m.defaults, m.config); // as start() does
  m.identifier = "module_9_MMM-WaStateFerry";
  // A 100 x 100 px view covering lon -122.5…-122.4 (k = 1 for easy numbers) and lat 47.7…47.6
  m.map = { status: "ready", view: { west: -122.5, north: 47.7, east: -122.4, south: 47.6, k: 1, scale: 1000, width: 100, height: 100 } };
  return m;
};

test("page: markers are placed by projection, with arrows rotated to the heading", () => {
  const m = mapPage();
  m.positions = { terminals: [], vessels: [{ id: 25, label: "PUY", lat: 47.65, lon: -122.45, heading: 100, state: "toArriving" }] };
  const html = m.markersHtml();
  assert.match(html, /left: 50\.0px; top: 50\.0px;/);
  assert.match(html, /fa-location-arrow" style="transform: rotate\(55deg\);"/);
  assert.match(html, /color: #d8c8a0/);
  assert.match(html, /map-label below[^>]*>PUY</);
});

test("page: docked boats use the docked icon without rotation; colors follow the state", () => {
  const m = mapPage();
  m.positions = { terminals: [], vessels: [
    { id: 37, label: "WEN", lat: 47.65, lon: -122.45, heading: 300, state: "docked" },
    { id: 15, label: "ISS", lat: 47.65, lon: -122.45, heading: 10, state: "other" },
    { id: 25, label: "PUY", lat: 47.65, lon: -122.45, heading: 10, state: "toDeparting" }
  ] };
  const html = m.markersHtml();
  assert.match(html, /color: #000000;[^>]*><i class="fa-solid fa-anchor"><\/i>/, "dark anchor by default");
  assert.match(html, /map-label below" style="font-size: 11px; color: #9a9a9a;">WEN</, "its label stays light");
  assert.match(html, /color: #3d3d3d/);
  assert.match(html, /color: #7fa7c9/);
  assert.match(html, /map-label below" style="font-size: 11px;">PUY</, "underway labels take the icon's color");
});

test("page: the docked colors can be set separately for the icon and the label", () => {
  const m = mapPage({ map: { markers: { colors: { dockedBoat: "#222", dockedBoatLabel: "#ccc" } } } });
  m.positions = { terminals: [], vessels: [{ id: 37, label: "WEN", lat: 47.65, lon: -122.45, heading: 300, state: "docked" }] };
  const html = m.markersHtml();
  assert.match(html, /color: #222;[^>]*><i class="fa-solid fa-anchor">/);
  assert.match(html, /color: #ccc;">WEN</);
});

test("page: terminals show a square with the name above; names are escaped", () => {
  const m = mapPage();
  m.positions = { vessels: [], terminals: [
    { id: 7, label: "Seattle <Pier 52>", lat: 47.65, lon: -122.45, kind: "arriving" },
    { id: 12, label: "Kingston", lat: 47.65, lon: -122.42, kind: "other" }
  ] };
  const html = m.markersHtml();
  assert.match(html, /fa-square/);
  assert.match(html, /map-label above[^>]*>Seattle &lt;Pier 52&gt;</);
  assert.match(html, /color: #666/);
});

test("page: markers outside the map are skipped; nothing before the map and positions are ready", () => {
  const m = mapPage();
  m.positions = { terminals: [], vessels: [{ id: 25, label: "PUY", lat: 47.9, lon: -122.45, heading: 0, state: "other" }] };
  assert.strictEqual(m.markersHtml(), "");
  const loading = mapPage();
  loading.map = { status: "loading" };
  loading.positions = { terminals: [], vessels: [] };
  assert.strictEqual(loading.markersHtml(), "");
});

test("page: sizes and partial color/icon settings are applied", () => {
  const m = mapPage({ map: { markers: { size: 22, labelSize: 15, colors: { toArriving: "#ff0000" }, icons: { underway: "fa-ship" } } } });
  m.positions = { terminals: [], vessels: [{ id: 25, label: "PUY", lat: 47.65, lon: -122.45, heading: 45, state: "toArriving" }] };
  const html = m.markersHtml();
  assert.match(html, /color: #ff0000; font-size: 22px;/);
  assert.match(html, /fa-ship" style="transform: rotate\(0deg\);"/);
  assert.match(html, /font-size: 15px;/);
});

test("page: MAP_POSITIONS updates only the marker overlay", () => {
  const m = mapPage();
  const overlay = { innerHTML: "" };
  global.document = { querySelector: selector => (selector.includes(".MMM-WaStateFerry-map-markers") ? overlay : null) };
  let domUpdates = 0;
  m.updateDom = () => domUpdates++;
  m.socketNotificationReceived("MAP_POSITIONS", { terminals: [], vessels: [{ id: 25, label: "PUY", lat: 47.65, lon: -122.45, heading: 0, state: "toArriving" }] });
  assert.match(overlay.innerHTML, /PUY/);
  assert.strictEqual(domUpdates, 0, "the map is not re-rendered");
  delete global.document;
});

// ---- Page: route lanes ----

global.WaStateFerryLaneMath = require("../map/laneMath"); // loaded with getScripts on the page

const STRAIGHT = { timeFraction: [0, 1], distanceFraction: [0, 1] };
const NOW = Date.UTC(2026, 11, 9, 16, 10); // 8:10 AM in Seattle
const end = (id, abbr, kind) => ({ id, abbr, kind });
// A 400 px lane: squares centered 24 px from each side, dock points (shares 0 and 1) at 52 and 348… px
const lanePage = (lanes, configOverrides) => {
  const m = mapPage(configOverrides);
  m.map = { ...m.map, width: 400, laneHeight: 52 };
  m.positions = { terminals: [], vessels: [], lanes };
  return m;
};
const outboundLane = (boats, times = null) => ({ from: end(3, "BBI", "departing"), to: end(7, "P52", "arriving"), table: STRAIGHT, boats, times });
const inboundLane = (boats, times = null) => ({ from: end(7, "P52", "arriving"), to: end(3, "BBI", "departing"), table: STRAIGHT, boats, times });
const crossing = (timeShare, atMs = NOW) => ({ id: 25, abbr: "PUY", state: "crossing", fix: { timeShare, atMs, expectedMs: 30 * MIN } });
const MIN = 60 * 1000;
const boatLeft = html => Number(/lane-boat [^"]*" style="left: ([\d.]+)px/.exec(html)[1]);

test("lanes page: a crossing boat outbound sits at its share, with the fill, arrow, name and times", () => {
  const m = lanePage({ outbound: outboundLane([crossing(0.5)], { from: { ms: Date.UTC(2026, 11, 9, 16, 2), actual: true }, to: { ms: Date.UTC(2026, 11, 9, 16, 34), actual: false } }), inbound: inboundLane([]) });
  const html = m.laneHtml("outbound", NOW);
  assert.strictEqual(boatLeft(html), 200, "halfway between the dock points 52 and 348");
  assert.match(html, /lane-line traveled" style="left: 31\.0px; width: 169\.0px; border-color: #d8c8a0;"/);
  assert.match(html, /lane-boat-name">PUY<\/div><i class="fa-solid fa-location-arrow" style="color: #d8c8a0; transform: rotate\(45deg\);"/);
  assert.match(html, /lane-terminal left" style="color: #7fa7c9;"><div class="lane-abbr">BBI<\/div>/);
  assert.match(html, /lane-terminal right" style="color: #d8c8a0;"><div class="lane-abbr">P52<\/div>/);
  assert.match(html, /left[^]*class="actual">8:02 AM <span class="tag">\(actual\)/);
  assert.match(html, /right[^]*class="estimated">8:34 AM <span class="tag">\(estimated\)/);
  assert.match(html, /lane-label">OUTBOUND</);
});

test("lanes page: between fetches a crossing boat moves on with time, capped at the arrival dock", () => {
  const m = lanePage({ outbound: outboundLane([crossing(0.25)]), inbound: inboundLane([]) });
  assert.strictEqual(boatLeft(m.laneHtml("outbound", NOW)), 126);
  assert.strictEqual(boatLeft(m.laneHtml("outbound", NOW + 15 * MIN)), 274, "0.25 + 15/30 = 0.75");
  assert.strictEqual(boatLeft(m.laneHtml("outbound", NOW + 120 * MIN)), 348, "never past 1.0");
});

test("lanes page: inbound runs right to left; a waiting boat gets a direction mark, not-here is dimmed, no fill", () => {
  const m = lanePage({ outbound: outboundLane([]), inbound: inboundLane([{ id: 37, abbr: "WEN", state: "notHere" }]) });
  const html = m.laneHtml("inbound", NOW);
  assert.strictEqual(boatLeft(html), 348, "at the origin's dock point, on the right");
  assert.match(html, /lane-direction left not-here" style="left: 333\.0px;"/);
  assert.match(html, /lane-boat state-notHere/);
  assert.match(html, /fa-anchor/);
  assert.doesNotMatch(html, /traveled/);
  assert.match(html, /lane-terminal left[^>]*><div class="lane-abbr">BBI/, "the departing terminal stays on the left");
  assert.match(html, /lane-label">INBOUND</);
});

test("lanes page: an arrived boat sits at the arrival dock with a full fill", () => {
  const m = lanePage({ outbound: outboundLane([{ id: 25, abbr: "PUY", state: "arrived" }]), inbound: inboundLane([]) });
  const html = m.laneHtml("outbound", NOW);
  assert.strictEqual(boatLeft(html), 348);
  assert.match(html, /traveled" style="left: 31\.0px; width: 338\.0px;/);
  assert.doesNotMatch(html, /lane-direction/);
});

test("lanes page: unavailable lanes show terminals and N/A only; names are escaped", () => {
  const lane = { ...outboundLane([]), from: end(3, "<B>", "departing"), unavailable: true };
  const html = lanePage({ outbound: lane, inbound: inboundLane([]) }).laneHtml("outbound", NOW);
  assert.strictEqual((html.match(/N\/A/g) || []).length, 2);
  assert.doesNotMatch(html, /lane-boat/);
  assert.match(html, /&lt;B&gt;/);
});

test("lanes page: nothing without lanes (lanes off, or no data yet)", () => {
  const m = lanePage(undefined);
  assert.strictEqual(m.laneHtml("outbound", NOW), "");
  const off = lanePage({ outbound: outboundLane([crossing(0.5)]), inbound: inboundLane([]) });
  off.map.laneHeight = 0;
  assert.strictEqual(off.laneHtml("outbound", NOW), "");
});

test("lanes page: MAP_POSITIONS updates only the lanes and markers; the timer stops while hidden", () => {
  const m = lanePage({ outbound: outboundLane([crossing(0.5)]), inbound: inboundLane([]) });
  const elements = { outbound: { innerHTML: "" }, inbound: { innerHTML: "" }, markers: { innerHTML: "" } };
  global.document = { querySelector: s => (s.endsWith(".outbound") ? elements.outbound : s.endsWith(".inbound") ? elements.inbound : elements.markers) };
  let domUpdates = 0;
  m.updateDom = () => domUpdates++;
  m.socketNotificationReceived("MAP_POSITIONS", m.positions);
  assert.match(elements.outbound.innerHTML, /PUY/);
  assert.match(elements.inbound.innerHTML, /INBOUND/);
  assert.strictEqual(domUpdates, 0);

  m.startLaneTimer();
  assert.ok(m.laneTimer, "ticking");
  m.suspend();
  assert.strictEqual(m.laneTimer, null);
  m.resume();
  assert.ok(m.laneTimer);
  m.stopLaneTimer();
  delete global.document;
});
