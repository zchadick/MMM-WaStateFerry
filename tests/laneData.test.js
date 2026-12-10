// Map view route lanes: which boats show on each lane, where, and with which times (map/laneData.js).
// One test per agreed scene (the mockups) plus edge cases. Stand-in feed, schedules and tracks.

const { test } = require("node:test");
const assert = require("node:assert");
const { buildLanes, createLaneState, ARRIVAL_HOLD_MS } = require("../map/laneData");
const { parseTrack } = require("../map/routeTracks");

const MIN = 60000;
const at = (h, m) => Date.UTC(2026, 11, 9, h + 8, m); // Seattle time (UTC−8) on 2026-12-09
const wsdot = ms => (ms == null ? null : `/Date(${ms}-0800)/`);

// Terminals: 3 Bainbridge (BBI), 7 Seattle (P52); triangle 9 Fauntleroy, 22 Vashon, 20 Southworth
const reference = {
  abbrevById: { 37: "WEN", 32: "TAC", 38: "YAK", 1: "CAT", 19: "KIT", 15: "ISS" },
  terminals: [
    { id: 3, name: "Bainbridge Island", abbr: "BBI" }, { id: 7, name: "Seattle", abbr: "P52" },
    { id: 9, name: "Fauntleroy", abbr: "FAU" }, { id: 22, name: "Vashon Island", abbr: "VAI" }, { id: 20, name: "Southworth", abbr: "SOU" }
  ]
};
const POS = { 3: [47.62, -122.51], 7: [47.60, -122.34], 9: [47.52, -122.40], 22: [47.51, -122.46], 20: [47.51, -122.50] };
// Straight tracks between terminal points; time share = distance share, typical crossing 32 min (Fauntleroy legs 15)
function straightTrack(from, to) {
  const [la, lo] = POS[from], [lb, lob] = POS[to];
  const typical = from === 9 || to === 9 ? 15 * 60 : 32 * 60;
  return parseTrack({ features: [{ geometry: { coordinates: [[lo, la], [(lo + lob) / 2, (la + lb) / 2], [lob, lb]] },
    properties: { fromTerminalId: from, toTerminalId: to, distanceFraction: [0, 0.5, 1], timeFraction: [0, 0.5, 1], typicalDurationSeconds: typical } }] });
}
const tracks = { get: (from, to) => (POS[from] && POS[to] ? straightTrack(from, to) : null) };
const between = (from, to, share) => [POS[from][0] + share * (POS[to][0] - POS[from][0]), POS[from][1] + share * (POS[to][1] - POS[from][1])];

// Feed entries
function crossing(id, from, to, leftMs, etaMs, share, tsMs) {
  const [lat, lon] = between(from, to, share);
  return { VesselID: id, VesselName: `Vessel ${id}`, InService: true, AtDock: false, DepartingTerminalID: from, ArrivingTerminalID: to,
    LeftDock: wsdot(leftMs), Eta: wsdot(etaMs), TimeStamp: wsdot(tsMs), Latitude: lat, Longitude: lon };
}
function docked(id, at_, nextTo, schedMs, tsMs) {
  const [lat, lon] = POS[at_];
  return { VesselID: id, VesselName: `Vessel ${id}`, InService: true, AtDock: true, DepartingTerminalID: at_, ArrivingTerminalID: nextTo,
    ScheduledDeparture: wsdot(schedMs), LeftDock: null, Eta: null, TimeStamp: wsdot(tsMs), Latitude: lat, Longitude: lon };
}
// Schedules: { "from-to": [[ms, vesselID, via?], ...] }
const legsOf = spec => Object.fromEntries(Object.entries(spec).map(([k, list]) => [k, {
  today: list.map(([depMs, vesselID, via = false]) => ({ depMs, vesselID, via })), tomorrow: null }]));

const run = (args, state) => buildLanes({ departingTerminalID: 3, arrivingTerminalID: 7, tracks, reference, state, ...args });
const summary = lane => lane.boats.map(b => `${b.abbr}:${b.state}`).sort();
const hm = t => t && `${new Date(t.ms - 8 * 3600000).toISOString().slice(11, 16)}${t.actual ? "" : "~"}`;
const times = lane => lane.times && [hm(lane.times.from), hm(lane.times.to)];

test("scene 1: one boat crossing each way", () => {
  const now = at(8, 22);
  const lanes = run({
    now,
    vessels: [crossing(37, 3, 7, at(8, 2), at(8, 37), 0.6, now), crossing(32, 7, 3, at(8, 10), at(8, 45), 0.35, now)],
    legs: legsOf({ "3-7": [[at(8, 2), 37], [at(8, 50), 32]], "7-3": [[at(8, 10), 32], [at(8, 40), 37]] })
  });
  assert.deepStrictEqual(summary(lanes.outbound), ["WEN:crossing"], "TAC is next from Bainbridge but not there yet, and WEN is crossing");
  assert.deepStrictEqual(times(lanes.outbound), ["08:02", "08:37~"]);
  assert.deepStrictEqual([lanes.outbound.from.abbr, lanes.outbound.to.abbr], ["BBI", "P52"]);
  assert.deepStrictEqual(summary(lanes.inbound), ["TAC:crossing"]);
  assert.deepStrictEqual([lanes.inbound.from.abbr, lanes.inbound.to.abbr, lanes.inbound.from.kind], ["P52", "BBI", "arriving"]);
  assert.deepStrictEqual(times(lanes.inbound), ["08:10", "08:45~"]);
  const wen = lanes.outbound.boats[0];
  assert.ok(Math.abs(wen.fix.timeShare - 0.6) < 0.01, "snapped to the track");
  assert.strictEqual(wen.fix.atMs, now);
  assert.strictEqual(wen.fix.expectedMs, 35 * MIN, "ETA − departure");
});

test("scene 2: both boats loading at opposite ends; estimated arrival = estimated departure + typical crossing", () => {
  const now = at(8, 40);
  const lanes = run({
    now,
    vessels: [docked(37, 3, 7, at(8, 45), now), docked(32, 7, 3, at(8, 50), now)],
    legs: legsOf({ "3-7": [[at(8, 45), 37], [at(9, 25), 32]], "7-3": [[at(8, 50), 32], [at(9, 30), 37]] })
  });
  assert.deepStrictEqual(summary(lanes.outbound), ["WEN:docked"]);
  assert.deepStrictEqual(times(lanes.outbound), ["08:45~", "09:17~"]);
  assert.deepStrictEqual(summary(lanes.inbound), ["TAC:docked"]);
  assert.deepStrictEqual(times(lanes.inbound), ["08:50~", "09:22~"]);
});

test("scene 2: a delayed boat's estimated departure adds its delay; one already late leaves 'now'", () => {
  const now = at(8, 40);
  const vessels = [docked(37, 3, 7, at(8, 45), now), docked(32, 7, 3, at(8, 30), now)];
  const legs = legsOf({ "3-7": [[at(8, 45), 37], [at(9, 25), 32]], "7-3": [[at(8, 30), 32], [at(9, 30), 37]] });
  const lanes = run({ now, vessels, legs, delayMs: id => (id === 37 ? 7 * MIN : 0) });
  assert.deepStrictEqual(times(lanes.outbound), ["08:52~", "09:24~"]);
  assert.deepStrictEqual(times(lanes.inbound), ["08:40~", "09:12~"], "scheduled 8:30, still docked at 8:40");
});

test("scene 3: an arrived boat holds the end of its lane for 5 minutes and is also next on the other lane", () => {
  const state = createLaneState();
  const legs = legsOf({ "3-7": [[at(8, 2), 37], [at(8, 45), 32], [at(9, 25), 37]], "7-3": [[at(8, 10), 32], [at(8, 50), 37]] });
  const before = [crossing(37, 3, 7, at(8, 2), at(8, 36), 0.9, at(8, 32)), docked(32, 3, 7, at(8, 45), at(8, 32))];
  state.observe(before, at(8, 32));
  const vessels = [docked(37, 7, 3, at(8, 50), at(8, 36)), docked(32, 3, 7, at(8, 45), at(8, 37))];
  state.observe(vessels, at(8, 37));
  const lanes = run({ now: at(8, 37), vessels, legs }, state);
  assert.deepStrictEqual(summary(lanes.outbound), ["TAC:docked", "WEN:arrived"]);
  assert.deepStrictEqual(times(lanes.outbound), ["08:02", "08:36"], "the arrived boat's actual times");
  assert.deepStrictEqual(summary(lanes.inbound), ["WEN:docked"], "WEN is also the next boat to leave Seattle");
  assert.deepStrictEqual(times(lanes.inbound), ["08:50~", "09:22~"]);

  state.observe(vessels, at(8, 36) + ARRIVAL_HOLD_MS);
  const later = run({ now: at(8, 36) + ARRIVAL_HOLD_MS, vessels, legs }, state);
  assert.deepStrictEqual(summary(later.outbound), ["TAC:docked"], "hold over");
  assert.deepStrictEqual(times(later.outbound), ["08:45~", "09:17~"]);
});

test("scene 3: a boat that leaves again ends its hold early", () => {
  const state = createLaneState();
  state.observe([crossing(37, 3, 7, at(8, 2), at(8, 36), 0.9, at(8, 32))], at(8, 32));
  state.observe([docked(37, 7, 3, at(8, 38), at(8, 36))], at(8, 37));
  assert.ok(state.arrivals().has(37));
  state.observe([crossing(37, 7, 3, at(8, 39), at(9, 11), 0.05, at(8, 40))], at(8, 40));
  assert.ok(!state.arrivals().has(37));
});

test("scene 4: three boats; the next boat docked at the departing terminal shows alongside a crossing one", () => {
  const now = at(8, 20);
  const lanes = run({
    now,
    vessels: [crossing(37, 3, 7, at(8, 2), at(8, 37), 0.55, now), docked(38, 3, 7, at(8, 35), now), crossing(32, 7, 3, at(8, 10), at(8, 45), 0.15, now)],
    legs: legsOf({ "3-7": [[at(8, 2), 37], [at(8, 35), 38], [at(9, 0), 32]], "7-3": [[at(8, 10), 32], [at(8, 45), 37]] })
  });
  assert.deepStrictEqual(summary(lanes.outbound), ["WEN:crossing", "YAK:docked"]);
  assert.deepStrictEqual(times(lanes.outbound), ["08:02", "08:37~"], "times of the boat furthest along");
  assert.deepStrictEqual(summary(lanes.inbound), ["TAC:crossing"]);
});

test("scene 5: a late boat: two boats crossing one lane; times of the one furthest along", () => {
  const now = at(8, 20);
  const lanes = run({
    now,
    vessels: [crossing(37, 3, 7, at(8, 12), at(8, 46), 0.25, now), crossing(32, 3, 7, at(7, 55), at(8, 31), 0.75, now)],
    legs: legsOf({ "3-7": [[at(7, 35), 32], [at(8, 10), 37]], "7-3": [[at(8, 50), 32], [at(9, 25), 37]] })
  });
  assert.deepStrictEqual(summary(lanes.outbound), ["TAC:crossing", "WEN:crossing"]);
  assert.deepStrictEqual(times(lanes.outbound), ["07:55", "08:31~"]);
  assert.deepStrictEqual(summary(lanes.inbound), [], "nobody heading to Bainbridge");
  assert.strictEqual(lanes.inbound.times, null);
});

test("scene 6: next boat not at the departing terminal yet: 'notHere' once the lane is free", () => {
  const now = at(8, 50);
  const lanes = run({
    now,
    vessels: [docked(37, 7, 3, at(9, 0), at(8, 49))],
    legs: legsOf({ "3-7": [[at(9, 35), 37]], "7-3": [[at(9, 0), 37]] })
  });
  assert.deepStrictEqual(summary(lanes.outbound), ["WEN:notHere"]);
  assert.deepStrictEqual(times(lanes.outbound), ["09:35~", "10:07~"]);
  assert.deepStrictEqual(summary(lanes.inbound), ["WEN:docked"]);
});

test("scene 6: 'notHere' waits while a boat is crossing or holding the lane", () => {
  const now = at(8, 20);
  const lanes = run({
    now,
    vessels: [crossing(37, 3, 7, at(8, 2), at(8, 37), 0.5, now), docked(32, 7, 3, at(8, 30), now)],
    legs: legsOf({ "3-7": [[at(8, 2), 37], [at(9, 10), 32]], "7-3": [[at(8, 30), 32], [at(8, 50), 37]] })
  });
  assert.deepStrictEqual(summary(lanes.outbound), ["WEN:crossing"]);
});

test("scene 7: triangle; the inbound lane starts at the boat's real origin; the first to arrive wins", () => {
  const now = at(8, 25);
  const lanes = buildLanes({
    departingTerminalID: 9, arrivingTerminalID: 22, tracks, reference, now,
    vessels: [
      docked(1, 9, 22, at(8, 40), now),
      crossing(19, 20, 9, at(8, 15), at(8, 36), 0.5, now),
      crossing(15, 22, 9, at(8, 20), at(8, 50), 0.2, now)
    ],
    legs: legsOf({
      "9-22": [[at(8, 40), 1], [at(9, 10), 19], [at(9, 30), 15]], "9-20": [[at(9, 50), 1]],
      "20-9": [[at(8, 15), 19]], "22-9": [[at(8, 20), 15]]
    })
  });
  assert.deepStrictEqual(summary(lanes.outbound), ["CAT:docked"]);
  assert.deepStrictEqual(times(lanes.outbound), ["08:40~", "08:55~"]);
  assert.deepStrictEqual([lanes.inbound.from.abbr, lanes.inbound.from.kind, lanes.inbound.to.abbr], ["SOU", "other", "FAU"]);
  assert.deepStrictEqual(summary(lanes.inbound), ["KIT:crossing"], "ISS (from Vashon) waits until KIT arrives");
});

test("'Via' sailings: a boat whose next sailing stops elsewhere first doesn't count for the lanes", () => {
  const now = at(8, 25);
  const lanes = buildLanes({
    departingTerminalID: 9, arrivingTerminalID: 22, tracks, reference, now,
    vessels: [crossing(19, 20, 9, at(8, 15), at(8, 36), 0.5, now), docked(1, 9, 20, at(8, 40), now)],
    legs: legsOf({ "9-22": [[at(8, 40), 1, true], [at(9, 10), 19, true]], "9-20": [[at(8, 40), 1], [at(9, 10), 19]], "20-9": [[at(8, 15), 19]] })
  });
  assert.deepStrictEqual(summary(lanes.outbound), [], "CAT goes to Southworth first");
  assert.deepStrictEqual(summary(lanes.inbound), [], "KIT's next sailing from Fauntleroy goes via Southworth");
});

test("canceled sailings are skipped: flagged by WSF or removed from the schedule", () => {
  const now = at(8, 40);
  const legs = legsOf({ "3-7": [[at(8, 45), 37], [at(9, 25), 37]], "7-3": [] });
  const flagged = run({ now, legs, vessels: [docked(37, 3, 7, at(8, 45), now)], cancelledDepMs: new Set([at(8, 45)]) });
  assert.deepStrictEqual(times(flagged.outbound), ["09:25~", "09:57~"]);
  const removed = run({ now, legs: legsOf({ "3-7": [[at(9, 25), 37]], "7-3": [] }), vessels: [docked(37, 3, 7, at(8, 45), now)] });
  assert.deepStrictEqual(times(removed.outbound), ["09:25~", "09:57~"]);
});

test("out-of-service boats never show", () => {
  const now = at(8, 20);
  const lanes = run({
    now,
    vessels: [{ ...crossing(37, 3, 7, at(8, 2), at(8, 37), 0.5, now), InService: false }],
    legs: legsOf({ "3-7": [[at(8, 2), 37]], "7-3": [] })
  });
  assert.deepStrictEqual(summary(lanes.outbound), []);
});

test("overnight: the next boat comes from tomorrow's schedule; a stale feed sailing is ignored", () => {
  const now = at(1, 30) + 24 * 60 * MIN; // 1:30 AM on Dec 10
  const legs = { "3-7": { today: [{ depMs: at(0, 55) + 24 * 60 * MIN, vesselID: 37, via: false }], tomorrow: [{ depMs: at(4, 45) + 24 * 60 * MIN, vesselID: 37, via: false }] }, "7-3": { today: [], tomorrow: [] } };
  const lanes = run({ now, legs, vessels: [docked(37, 3, 7, at(23, 55), now)] });
  assert.deepStrictEqual(summary(lanes.outbound), ["WEN:docked"]);
  assert.deepStrictEqual(times(lanes.outbound), ["04:45~", "05:17~"]);
});

test("empty lanes: no boats, no times; an empty inbound lane runs from the arriving terminal", () => {
  const lanes = run({ now: at(8, 0), vessels: [], legs: legsOf({ "3-7": [], "7-3": [] }) });
  assert.deepStrictEqual(lanes.outbound.boats, []);
  assert.strictEqual(lanes.outbound.times, null);
  assert.deepStrictEqual([lanes.inbound.from.id, lanes.inbound.to.id], [7, 3]);
});

test("a leg without a route track: straight table, position from elapsed time", () => {
  const now = at(8, 19);
  const lanes = run({
    now, tracks: { get: () => null },
    vessels: [crossing(37, 3, 7, at(8, 2), at(8, 36), 0.9, now)],
    legs: legsOf({ "3-7": [[at(8, 2), 37]], "7-3": [] })
  });
  assert.deepStrictEqual(lanes.outbound.table, { timeFraction: [0, 1], distanceFraction: [0, 1] });
  assert.strictEqual(lanes.outbound.boats[0].fix.timeShare, 0.5, "17 of 34 minutes");
});

test("names: vessel abbreviation, else the vessel's name; terminal abbreviation, else its name or ID", () => {
  const now = at(8, 20);
  const lanes = buildLanes({
    departingTerminalID: 3, arrivingTerminalID: 7, tracks, now, state: null,
    reference: { abbrevById: {}, terminals: [{ id: 3, name: "Bainbridge Island" }] },
    vessels: [crossing(37, 3, 7, at(8, 2), at(8, 37), 0.5, now)],
    legs: legsOf({ "3-7": [[at(8, 2), 37]], "7-3": [] })
  });
  assert.strictEqual(lanes.outbound.boats[0].abbr, "Vessel 37");
  assert.deepStrictEqual([lanes.outbound.from.abbr, lanes.outbound.to.abbr], ["Bainbridge Island", "7"]);
});
