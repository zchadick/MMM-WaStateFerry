// Map view route lanes: today's schedules for the route's other legs, which the lanes need to tell
// which boat goes where next (the live vessel feed gives only each boat's current destination).
// Legs: departing terminal → each terminal it connects to, and each of those → departing terminal
// (WSDOT `terminalmates`, once per Seattle date). Departing → arriving is the sailing list's own
// schedule and isn't fetched again (`mainSchedule` may be a promise, so these run alongside it).
// After a leg's last sailing of the day, tomorrow's schedule for it is fetched once (so the next
// boat still shows overnight). Fetched on every refresh, in memory only, never logged to the
// prediction DB.

const { parseWsdotDate } = require("../sailings/buildSailings");
const { seattleDate } = require("../sailings/timetable");

const API = "https://www.wsdot.wa.gov/ferries/api/schedule/rest";
// A Seattle service day runs from about 3 AM to 3 AM (sailings after midnight belong to the day before)
const SERVICE_DAY_START_HOUR = 3;

const hourFormat = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "2-digit", hourCycle: "h23" });

// Date of the next service day: today's date before 3 AM (Seattle), else tomorrow's
function nextServiceDate(now) {
  const hour = Number(hourFormat.format(new Date(now)));
  return hour < SERVICE_DAY_START_HOUR ? seattleDate(now) : seattleDate(now + 24 * 60 * 60 * 1000);
}

// One direction's sailings from a schedule response: departure time, vessel, and whether WSF marks it
// "Via <terminal>" (it stops somewhere else first, so it doesn't count for this leg's lane)
function parseSchedule(json) {
  const combo = json && Array.isArray(json.TerminalCombos) ? json.TerminalCombos[0] : null;
  if (!combo || !Array.isArray(combo.Times)) return [];
  const annotations = Array.isArray(combo.Annotations) ? combo.Annotations : [];
  return combo.Times.map(t => {
    const date = parseWsdotDate(t.DepartingTime);
    const notes = (Array.isArray(t.AnnotationIndexes) ? t.AnnotationIndexes : []).map(i => String(annotations[i] || ""));
    return {
      depMs: date ? date.getTime() : NaN,
      vesselID: t.VesselID || null,
      vesselName: t.VesselName || "",
      via: notes.some(n => /^\s*via\b/i.test(n))
    };
  }).filter(s => Number.isFinite(s.depMs)).sort((a, b) => a.depMs - b.depMs);
}

function createLegSchedules({ Log, fetchImpl = (...args) => fetch(...args) }) {
  let mates = null;            // { date, ids } for the departing terminal
  const tomorrow = new Map();  // "date:from-to" → sailings (successful fetches only)

  async function getJson(pathName, apiKey) {
    const res = await fetchImpl(`${API}/${pathName}?apiaccesscode=${apiKey}`, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${pathName.split("/")[0]}`);
    return res.json();
  }

  async function mateIds({ apiKey, departingTerminalID, arrivingTerminalID, now }) {
    const date = seattleDate(now);
    if (!mates || mates.date !== date) {
      try {
        const list = await getJson(`terminalmates/${date}/${departingTerminalID}`, apiKey);
        const ids = (Array.isArray(list) ? list : []).map(m => m.TerminalID).filter(Number.isFinite);
        mates = { date, ids };
      } catch (error) {
        Log.warn(`[MMM-WaStateFerry] Route lanes: connecting terminals not loaded (${error.message}); using the arriving terminal only`);
        if (!mates) return [arrivingTerminalID]; // retried on the next refresh
      }
    }
    return mates.ids.includes(arrivingTerminalID) ? mates.ids : [arrivingTerminalID, ...mates.ids];
  }

  // { legs: { "from-to": { today: sailings | null (failed), tomorrow: sailings | null } }, mates: [ids] }
  async function update({ apiKey, departingTerminalID, arrivingTerminalID, mainSchedule, now }) {
    const dep = departingTerminalID;
    const ids = await mateIds({ apiKey, departingTerminalID: dep, arrivingTerminalID, now });
    const pairs = [...ids.map(id => [dep, id]), ...ids.map(id => [id, dep])];

    const legs = {};
    await Promise.all(pairs.map(async ([from, to]) => {
      const key = `${from}-${to}`;
      if (from === dep && to === arrivingTerminalID) {
        const main = await mainSchedule;
        legs[key] = { today: main ? parseSchedule(main) : null, tomorrow: null };
        return;
      }
      try {
        legs[key] = { today: parseSchedule(await getJson(`scheduletoday/${from}/${to}/false`, apiKey)), tomorrow: null };
      } catch (error) {
        Log.warn(`[MMM-WaStateFerry] Route lanes: schedule ${key} not loaded (${error.message})`);
        legs[key] = { today: null, tomorrow: null };
      }
    }));

    // After a leg's last sailing today: tomorrow's schedule (fetched once per date and leg)
    const date = nextServiceDate(now);
    for (const key of [...tomorrow.keys()]) if (!key.startsWith(`${date}:`)) tomorrow.delete(key);
    await Promise.all(Object.entries(legs).map(async ([key, leg]) => {
      if (!leg.today || leg.today.some(s => s.depMs > now)) return;
      const cacheKey = `${date}:${key}`;
      if (!tomorrow.has(cacheKey)) {
        const [from, to] = key.split("-");
        try {
          tomorrow.set(cacheKey, parseSchedule(await getJson(`schedule/${date}/${from}/${to}`, apiKey)));
        } catch (error) {
          Log.warn(`[MMM-WaStateFerry] Route lanes: tomorrow's schedule ${key} not loaded (${error.message})`);
          return;
        }
      }
      leg.tomorrow = tomorrow.get(cacheKey);
    }));

    return { legs, mates: ids };
  }

  return { update };
}

module.exports = { createLegSchedules, parseSchedule, nextServiceDate };
