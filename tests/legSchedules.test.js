// Map view route lanes: the other legs' schedules (map/legSchedules.js). Stand-in fetch; no network.

const { test } = require("node:test");
const assert = require("node:assert");
const { createLegSchedules, parseSchedule, nextServiceDate } = require("../map/legSchedules");

// 2026-12-09 10:00 Seattle (UTC−8)
const NOW = Date.UTC(2026, 11, 9, 18, 0);
const MIN = 60000;
const wsdot = ms => `/Date(${ms}-0800)/`;
const schedule = (times, annotations = []) => ({
  TerminalCombos: [{ Annotations: annotations, Times: times.map(([ms, vesselID, notes = []]) => ({ DepartingTime: wsdot(ms), VesselID: vesselID, VesselName: `V${vesselID}`, AnnotationIndexes: notes })) }]
});

// Stand-in fetch: answers by path (without the query string), records every path asked for
function stubFetch(answers) {
  const calls = [];
  const fetchImpl = async url => {
    const pathName = url.replace("https://www.wsdot.wa.gov/ferries/api/schedule/rest/", "").split("?")[0];
    calls.push(pathName);
    assert.match(url, /\?apiaccesscode=KEY$/);
    const answer = answers[pathName];
    if (answer === undefined) return { ok: false, status: 404, json: async () => null };
    if (answer instanceof Error) throw answer;
    return { ok: true, status: 200, json: async () => answer };
  };
  return { fetchImpl, calls };
}
const logStub = () => ({ warnings: [], warn (m) { this.warnings.push(m); } });

test("parseSchedule: departure times, vessels, and 'Via' sailings", () => {
  const list = parseSchedule(schedule([[NOW + 30 * MIN, 19, [0]], [NOW + 10 * MIN, 1]], ["Via Southworth, crossing time 45 minutes."]));
  assert.deepStrictEqual(list.map(s => [s.depMs, s.vesselID, s.via]), [[NOW + 10 * MIN, 1, false], [NOW + 30 * MIN, 19, true]]);
  assert.deepStrictEqual(parseSchedule(null), []);
  assert.deepStrictEqual(parseSchedule({ TerminalCombos: [] }), []);
});

test("parseSchedule: other annotations don't count as 'Via'", () => {
  const list = parseSchedule(schedule([[NOW, 1, [0, 1]]], ["Direct route - does not stop at Vashon.", "Limited vehicle load."]));
  assert.strictEqual(list[0].via, false);
});

test("nextServiceDate: today's date before 3 AM Seattle, tomorrow's after", () => {
  assert.strictEqual(nextServiceDate(Date.UTC(2026, 11, 9, 9, 30)), "2026-12-09"); // 01:30 Seattle
  assert.strictEqual(nextServiceDate(NOW), "2026-12-10");
});

test("two-terminal route: fetches only the other direction; the main schedule isn't fetched again", async () => {
  const { fetchImpl, calls } = stubFetch({
    "terminalmates/2026-12-09/3": [{ TerminalID: 7, Description: "Seattle" }],
    "scheduletoday/7/3/false": schedule([[NOW + 20 * MIN, 32]])
  });
  const legs = createLegSchedules({ Log: logStub(), fetchImpl });
  const result = await legs.update({ apiKey: "KEY", departingTerminalID: 3, arrivingTerminalID: 7, mainSchedule: schedule([[NOW + 5 * MIN, 37]]), now: NOW });
  assert.deepStrictEqual(calls.sort(), ["scheduletoday/7/3/false", "terminalmates/2026-12-09/3"]);
  assert.deepStrictEqual(Object.keys(result.legs).sort(), ["3-7", "7-3"]);
  assert.strictEqual(result.legs["3-7"].today[0].vesselID, 37);
  assert.strictEqual(result.legs["7-3"].today[0].vesselID, 32);
  assert.deepStrictEqual(result.mates, [7]);
});

test("triangle route: every leg to and from the departing terminal except the main one", async () => {
  const { fetchImpl, calls } = stubFetch({
    "terminalmates/2026-12-09/9": [{ TerminalID: 20 }, { TerminalID: 22 }],
    "scheduletoday/9/20/false": schedule([[NOW + 5 * MIN, 1]]),
    "scheduletoday/20/9/false": schedule([[NOW + 5 * MIN, 19]]),
    "scheduletoday/22/9/false": schedule([[NOW + 5 * MIN, 15]])
  });
  const legs = createLegSchedules({ Log: logStub(), fetchImpl });
  const result = await legs.update({ apiKey: "KEY", departingTerminalID: 9, arrivingTerminalID: 22, mainSchedule: schedule([[NOW + 9 * MIN, 1]]), now: NOW });
  assert.deepStrictEqual(calls.sort(), ["scheduletoday/20/9/false", "scheduletoday/22/9/false", "scheduletoday/9/20/false", "terminalmates/2026-12-09/9"]);
  assert.deepStrictEqual(Object.keys(result.legs).sort(), ["20-9", "22-9", "9-20", "9-22"]);
});

test("connecting terminals: loaded once per Seattle date", async () => {
  const answers = { "terminalmates/2026-12-09/3": [{ TerminalID: 7 }], "terminalmates/2026-12-10/3": [{ TerminalID: 7 }], "scheduletoday/7/3/false": schedule([[NOW + 60 * MIN, 32]]) };
  const { fetchImpl, calls } = stubFetch(answers);
  const legs = createLegSchedules({ Log: logStub(), fetchImpl });
  const args = { apiKey: "KEY", departingTerminalID: 3, arrivingTerminalID: 7, mainSchedule: schedule([[NOW + 60 * MIN, 37]]) };
  await legs.update({ ...args, now: NOW });
  await legs.update({ ...args, now: NOW + 5 * MIN });
  answers["scheduletoday/7/3/false"] = schedule([[NOW + 26 * 60 * MIN, 32]]);
  await legs.update({ ...args, mainSchedule: schedule([[NOW + 26 * 60 * MIN, 37]]), now: NOW + 24 * 60 * MIN });
  assert.deepStrictEqual(calls.filter(c => c.startsWith("terminalmates")), ["terminalmates/2026-12-09/3", "terminalmates/2026-12-10/3"]);
});

test("connecting terminals fail: arriving terminal only, retried on the next refresh", async () => {
  const answers = { "scheduletoday/7/3/false": schedule([[NOW + 20 * MIN, 32]]) };
  const { fetchImpl, calls } = stubFetch(answers);
  const log = logStub();
  const legs = createLegSchedules({ Log: log, fetchImpl });
  const args = { apiKey: "KEY", departingTerminalID: 3, arrivingTerminalID: 7, mainSchedule: schedule([[NOW + 5 * MIN, 37]]) };
  const first = await legs.update({ ...args, now: NOW });
  assert.deepStrictEqual(first.mates, [7]);
  assert.match(log.warnings[0], /connecting terminals not loaded/);
  answers["terminalmates/2026-12-09/3"] = [{ TerminalID: 7 }];
  await legs.update({ ...args, now: NOW + 5 * MIN });
  assert.strictEqual(calls.filter(c => c.startsWith("terminalmates")).length, 2);
});

test("a leg that fails is null (that lane can't place boats); the others still load", async () => {
  const { fetchImpl } = stubFetch({
    "terminalmates/2026-12-09/9": [{ TerminalID: 20 }, { TerminalID: 22 }],
    "scheduletoday/9/20/false": schedule([[NOW + 5 * MIN, 1]]),
    "scheduletoday/20/9/false": new Error("socket hang up")
    // 22/9 answers 404
  });
  const log = logStub();
  const legs = createLegSchedules({ Log: log, fetchImpl });
  const result = await legs.update({ apiKey: "KEY", departingTerminalID: 9, arrivingTerminalID: 22, mainSchedule: schedule([[NOW + 9 * MIN, 1]]), now: NOW });
  assert.strictEqual(result.legs["20-9"].today, null);
  assert.strictEqual(result.legs["22-9"].today, null);
  assert.strictEqual(result.legs["9-20"].today.length, 1);
  assert.strictEqual(log.warnings.length, 2);
});

test("tomorrow: fetched once a leg has no sailings left today, and reused", async () => {
  const answers = {
    "terminalmates/2026-12-09/3": [{ TerminalID: 7 }],
    "scheduletoday/7/3/false": schedule([[NOW + 20 * MIN, 32]]),
    "schedule/2026-12-10/3/7": schedule([[NOW + 19 * 60 * MIN, 37]])
  };
  const { fetchImpl, calls } = stubFetch(answers);
  const legs = createLegSchedules({ Log: logStub(), fetchImpl });
  const args = { apiKey: "KEY", departingTerminalID: 3, arrivingTerminalID: 7, mainSchedule: schedule([[NOW - 30 * MIN, 37]]) };
  const first = await legs.update({ ...args, now: NOW });
  assert.strictEqual(first.legs["3-7"].tomorrow[0].vesselID, 37, "3-7 has nothing left today");
  assert.strictEqual(first.legs["7-3"].tomorrow, null, "7-3 still has a sailing today");
  await legs.update({ ...args, now: NOW + 5 * MIN });
  assert.strictEqual(calls.filter(c => c.startsWith("schedule/")).length, 1);
});

test("tomorrow: a failed fetch isn't kept, so it's tried again next refresh", async () => {
  const answers = { "terminalmates/2026-12-09/3": [{ TerminalID: 7 }], "scheduletoday/7/3/false": schedule([[NOW + 20 * MIN, 32]]) };
  const { fetchImpl, calls } = stubFetch(answers);
  const log = logStub();
  const legs = createLegSchedules({ Log: log, fetchImpl });
  const args = { apiKey: "KEY", departingTerminalID: 3, arrivingTerminalID: 7, mainSchedule: schedule([[NOW - 30 * MIN, 37]]) };
  const first = await legs.update({ ...args, now: NOW });
  assert.strictEqual(first.legs["3-7"].tomorrow, null);
  assert.match(log.warnings[0], /tomorrow's schedule 3-7 not loaded/);
  answers["schedule/2026-12-10/3/7"] = schedule([[NOW + 19 * 60 * MIN, 37]]);
  const second = await legs.update({ ...args, now: NOW + 5 * MIN });
  assert.strictEqual(second.legs["3-7"].tomorrow.length, 1);
  assert.strictEqual(calls.filter(c => c.startsWith("schedule/")).length, 2);
});
