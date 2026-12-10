// Map view route lanes: the two straight lanes drawn above and below the map.
// Outbound: the configured departing → arriving terminals, always. Inbound: boats heading to the
// departing terminal whose next departure from there goes to the arriving terminal; its far end is
// those boats' real origin (on triangle routes not always the arriving terminal).
// Each lane shows the boats actively on it (crossing, or arrived within ARRIVAL_HOLD_MS), plus the
// next boat to leave its origin (docked there, or for outbound "not here yet"). Canceled sailings and
// out-of-service boats never show. Times belong to the boat furthest along.
// Pure apart from `createLaneState`, which remembers crossings between fetches to notice arrivals
// (in memory only). All times are UTC milliseconds.

const { snap } = require("./routeTracks");
const { parseWsdotDate } = require("../sailings/buildSailings");

// How long an arrived boat stays at the end of its lane (also shown as the next boat on the other lane)
const ARRIVAL_HOLD_MS = 5 * 60 * 1000;
// A docked boat's sailing may be this late and still be its next one (when the feed doesn't say)
const LATE_DEPARTURE_MS = 20 * 60 * 1000;
// The feed's ScheduledDeparture for a docked boat is ignored once it's this far in the past (stale)
const STALE_FEED_SAILING_MS = 60 * 60 * 1000;
// Track table used when a leg has no route track: distance share = time share
const STRAIGHT_TABLE = { timeFraction: [0, 1], distanceFraction: [0, 1] };

const wsdotMs = value => {
  const date = value ? parseWsdotDate(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.getTime() : null;
};

// Remembers which boats were crossing which leg, to notice when they dock (= arrival) and keep
// them on their lane for ARRIVAL_HOLD_MS. Arrival time = the first fetch that sees the boat docked.
function createLaneState() {
  let crossing = new Map(); // vesselID → { from, to, leftMs }
  const arrivals = new Map(); // vesselID → { from, to, leftMs, arrivedMs }

  function observe(vessels, now) {
    const next = new Map();
    for (const v of vessels) {
      if (!v || !v.VesselID) continue;
      const leftMs = wsdotMs(v.LeftDock);
      if (!v.AtDock && v.DepartingTerminalID && v.ArrivingTerminalID && leftMs) {
        next.set(v.VesselID, { from: v.DepartingTerminalID, to: v.ArrivingTerminalID, leftMs });
        arrivals.delete(v.VesselID);
      } else if (v.AtDock) {
        const was = crossing.get(v.VesselID);
        if (was && v.DepartingTerminalID === was.to) {
          arrivals.set(v.VesselID, { ...was, arrivedMs: wsdotMs(v.TimeStamp) ?? now });
        }
      }
    }
    crossing = next;
    for (const [id, a] of arrivals) if (now - a.arrivedMs >= ARRIVAL_HOLD_MS) arrivals.delete(id);
  }

  return { observe, arrivals: () => arrivals };
}

// legs: { "from-to": { today, tomorrow } } from map/legSchedules.js
function sailingsFrom(legs, terminalID) {
  const list = [];
  for (const [key, leg] of Object.entries(legs || {})) {
    const [from, to] = key.split("-").map(Number);
    if (from !== terminalID || !leg) continue;
    for (const s of [...(leg.today || []), ...(leg.tomorrow || [])]) list.push({ ...s, from, to });
  }
  return list.sort((a, b) => a.depMs - b.depMs);
}

function buildLanes({ vessels, legs, departingTerminalID: dep, arrivingTerminalID: arr, cancelledDepMs = new Set(),
  delayMs = () => 0, tracks, reference, state, now }) {
  const inService = (Array.isArray(vessels) ? vessels : []).filter(v => v && v.VesselID && v.InService !== false);
  const byId = new Map(inService.map(v => [v.VesselID, v]));
  const arrivals = state ? state.arrivals() : new Map();
  const terminals = new Map((reference && reference.terminals || []).map(t => [t.id, t]));
  const abbrOf = id => (reference && reference.abbrevById && reference.abbrevById[id]) || (byId.get(id) && byId.get(id).VesselName) || "";

  const cancelled = s => s.from === dep && s.to === arr && cancelledDepMs.has(s.depMs);
  // A vessel's next departure from a terminal after a time; where one sailing is listed for several
  // legs (multi-stop), its first stop is the leg not marked "Via"
  function nextFrom(vesselID, terminalID, afterMs) {
    const list = sailingsFrom(legs, terminalID).filter(s => s.vesselID === vesselID && s.depMs > afterMs && !cancelled(s));
    if (list.length === 0) return null;
    const first = list[0].depMs;
    const same = list.filter(s => s.depMs === first);
    const direct = same.find(s => !s.via) || same[0];
    return { depMs: first, to: direct.to, via: direct.via };
  }
  const goesTo = (sailing, to) => Boolean(sailing && sailing.to === to && !sailing.via);
  const isDockedAt = (v, t) => v.AtDock && v.DepartingTerminalID === t;
  const isCrossing = (v, from, to) => !v.AtDock && v.DepartingTerminalID === from && v.ArrivingTerminalID === to && wsdotMs(v.LeftDock);

  // A docked boat's next sailing: the feed's own (where it's going next, when) if it has one, else the schedules
  // (ignored when stale, e.g. a boat tied up overnight, or when WSF removed that sailing from the schedule,
  // which is how it cancels; matched on time only, since WSF swaps vessels)
  function nextFromDock(v, terminalID) {
    const feedMs = wsdotMs(v.ScheduledDeparture);
    if (feedMs && feedMs > now - STALE_FEED_SAILING_MS && v.ArrivingTerminalID && v.DepartingTerminalID === terminalID) {
      const leg = legs && legs[`${terminalID}-${v.ArrivingTerminalID}`];
      const listed = leg && leg.today ? [...leg.today, ...(leg.tomorrow || [])].filter(s => s.depMs === feedMs) : null;
      const removed = listed !== null && listed.length === 0;
      const isCancelled = removed || (terminalID === dep && v.ArrivingTerminalID === arr && cancelledDepMs.has(feedMs));
      if (!isCancelled) return { depMs: feedMs, to: v.ArrivingTerminalID, via: Boolean(listed && listed.some(s => s.via)) };
    }
    return nextFrom(v.VesselID, terminalID, now - LATE_DEPARTURE_MS);
  }

  function trackFor(from, to) {
    const t = tracks ? tracks.get(from, to) : null;
    return t ? { table: { timeFraction: t.timeFraction, distanceFraction: t.distanceFraction }, typicalMs: t.typicalMs, track: t } : { table: STRAIGHT_TABLE, typicalMs: null, track: null };
  }

  function crossingBoat(v, leg) {
    const leftMs = wsdotMs(v.LeftDock);
    const etaMs = wsdotMs(v.Eta);
    const atMs = wsdotMs(v.TimeStamp) ?? now;
    const expectedMs = etaMs && etaMs > leftMs ? etaMs - leftMs : leg.typicalMs;
    let timeShare;
    if (leg.track && Number.isFinite(v.Latitude) && Number.isFinite(v.Longitude)) {
      timeShare = snap(leg.track, v.Latitude, v.Longitude).timeShare;
    } else {
      timeShare = expectedMs ? Math.min(1, Math.max(0, (atMs - leftMs) / expectedMs)) : 0.5;
    }
    return {
      id: v.VesselID, abbr: abbrOf(v.VesselID), state: "crossing",
      fix: { timeShare, atMs, expectedMs: expectedMs || 0 },
      times: { from: { ms: leftMs, actual: true }, to: etaMs ? { ms: etaMs, actual: false } : (expectedMs ? { ms: leftMs + expectedMs, actual: false } : null) }
    };
  }

  function waitingBoat(v, sailing, leg, state) {
    const estDep = Math.max(sailing.depMs + delayMs(v.VesselID), state === "docked" ? now : sailing.depMs);
    return {
      id: v.VesselID, abbr: abbrOf(v.VesselID), state,
      times: { from: { ms: estDep, actual: false }, to: leg.typicalMs ? { ms: estDep + leg.typicalMs, actual: false } : null }
    };
  }

  function arrivedBoats(from, to) {
    const list = [];
    for (const [id, a] of arrivals) {
      const v = byId.get(id);
      if (a.from === from && a.to === to && v && isDockedAt(v, to)) {
        list.push({ id, abbr: abbrOf(id), state: "arrived", times: { from: { ms: a.leftMs, actual: true }, to: { ms: a.arrivedMs, actual: true } } });
      }
    }
    return list;
  }

  const end = (id, kind) => {
    const t = terminals.get(id);
    return { id, abbr: (t && (t.abbr || t.name)) || String(id), kind };
  };
  function finishLane(from, to, kindFrom, kindTo, leg, boats) {
    // Furthest along first: arrived, then crossing by share, then waiting
    const rank = b => b.state === "arrived" ? 2 : b.state === "crossing" ? 1 + b.fix.timeShare / 2 : 0;
    const lead = boats.length ? boats.reduce((a, b) => (rank(b) > rank(a) ? b : a)) : null;
    return {
      from: end(from, kindFrom), to: end(to, kindTo), table: leg.table,
      boats: boats.map(({ times, ...b }) => b),
      times: lead ? lead.times : null
    };
  }

  // ---- Outbound: departing → arriving
  const outLeg = trackFor(dep, arr);
  const outBoats = [];
  for (const v of inService) if (isCrossing(v, dep, arr)) outBoats.push(crossingBoat(v, outLeg));
  outBoats.push(...arrivedBoats(dep, arr));
  // Next boat to leave the departing terminal for the arriving terminal: each boat's next departure from there
  let nextOut = null;
  for (const v of inService) {
    let sailing = null;
    if (isDockedAt(v, dep)) sailing = nextFromDock(v, dep);
    else if (!v.AtDock && v.ArrivingTerminalID === dep && wsdotMs(v.LeftDock)) sailing = nextFrom(v.VesselID, dep, wsdotMs(v.LeftDock));
    else if (v.AtDock) {
      const before = nextFromDock(v, v.DepartingTerminalID);
      if (goesTo(before, dep)) sailing = nextFrom(v.VesselID, dep, before.depMs);
    }
    if (goesTo(sailing, arr) && (!nextOut || sailing.depMs < nextOut.sailing.depMs)) nextOut = { v, sailing };
  }
  const busyOut = outBoats.length > 0;
  if (nextOut && isDockedAt(nextOut.v, dep)) {
    outBoats.push(waitingBoat(nextOut.v, nextOut.sailing, outLeg, "docked"));
  } else if (nextOut && !busyOut) {
    outBoats.push(waitingBoat(nextOut.v, nextOut.sailing, outLeg, "notHere"));
  }
  const outbound = finishLane(dep, arr, "departing", "arriving", outLeg, outBoats);

  // ---- Inbound: boats heading to the departing terminal whose next departure from there goes to the arriving terminal
  const candidates = [];
  for (const v of inService) {
    if (!v.AtDock && v.ArrivingTerminalID === dep && v.DepartingTerminalID && wsdotMs(v.LeftDock)) {
      const after = nextFrom(v.VesselID, dep, wsdotMs(v.LeftDock));
      if (goesTo(after, arr)) candidates.push({ v, origin: v.DepartingTerminalID, state: "crossing", reachMs: wsdotMs(v.Eta) ?? wsdotMs(v.LeftDock) });
    } else if (v.AtDock && v.DepartingTerminalID && v.DepartingTerminalID !== dep) {
      const leave = nextFromDock(v, v.DepartingTerminalID);
      if (!goesTo(leave, dep)) continue;
      const after = nextFrom(v.VesselID, dep, leave.depMs);
      if (goesTo(after, arr)) candidates.push({ v, origin: v.DepartingTerminalID, state: "docked", sailing: leave, reachMs: leave.depMs });
    }
  }
  const held = [...arrivals.entries()].filter(([id, a]) => a.to === dep && byId.get(id) && isDockedAt(byId.get(id), dep));
  // The lane's origin: of the boats coming, the one reaching the departing terminal first (crossing before docked)
  candidates.sort((a, b) => (a.state === b.state ? a.reachMs - b.reachMs : a.state === "crossing" ? -1 : 1));
  const origin = candidates.length ? candidates[0].origin : held.length ? held[0][1].from : arr;
  const inLeg = trackFor(origin, dep);
  const inBoats = [];
  for (const c of candidates.filter(c => c.origin === origin && c.state === "crossing")) inBoats.push(crossingBoat(c.v, inLeg));
  inBoats.push(...arrivedBoats(origin, dep));
  const firstDocked = candidates.filter(c => c.origin === origin && c.state === "docked").sort((a, b) => a.reachMs - b.reachMs)[0];
  if (firstDocked) inBoats.push(waitingBoat(firstDocked.v, firstDocked.sailing, inLeg, "docked"));
  const inbound = finishLane(origin, dep, origin === arr ? "arriving" : "other", "departing", inLeg, inBoats);

  return { outbound, inbound };
}

// When the vessel feed or schedule failed: both lanes with their terminals only, and "N/A" for the times
function unavailableLanes({ departingTerminalID: dep, arrivingTerminalID: arr, reference }) {
  const terminals = new Map((reference && reference.terminals || []).map(t => [t.id, t]));
  const end = (id, kind) => ({ id, abbr: (terminals.get(id) && (terminals.get(id).abbr || terminals.get(id).name)) || String(id), kind });
  const lane = (from, to, kindFrom, kindTo) => ({ from: end(from, kindFrom), to: end(to, kindTo), table: STRAIGHT_TABLE, boats: [], times: null, unavailable: true });
  return { outbound: lane(dep, arr, "departing", "arriving"), inbound: lane(arr, dep, "arriving", "departing") };
}

module.exports = { buildLanes, createLaneState, unavailableLanes, ARRIVAL_HOLD_MS, LATE_DEPARTURE_MS };
