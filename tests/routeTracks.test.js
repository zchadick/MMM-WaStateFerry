// Map view route lanes: route tracks (map/routeTracks.js) and the lane math shared with the page
// (map/laneMath.js). A tiny made-up track, plus a check on the real Bainbridge → Seattle track.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRouteTracks, parseTrack, snap } = require("../map/routeTracks");
const { distanceAtTime, timeShareNow, shareNow } = require("../map/laneMath");

// A straight east-west track along latitude 47.6: three points, the middle one 40% of the way
// by distance but 50% of the way by time (slow start)
const geojson = (props = {}) => ({
  type: "FeatureCollection",
  features: [{
    type: "Feature",
    geometry: { type: "LineString", coordinates: [[-122.5, 47.6], [-122.46, 47.6], [-122.4, 47.6]] },
    properties: { fromTerminalId: 1, toTerminalId: 2, distanceFraction: [0, 0.4, 1], timeFraction: [0, 0.5, 1], typicalDurationSeconds: 600, ...props }
  }]
});
const track = parseTrack(geojson());
const silentLog = () => ({ warnings: [], warn (message) { this.warnings.push(message); } });

test("parseTrack: reads the line, both share lists and the typical time", () => {
  assert.deepStrictEqual([track.fromId, track.toId], [1, 2]);
  assert.strictEqual(track.coords.length, 3);
  assert.strictEqual(track.typicalMs, 600000);
});

test("parseTrack: rejects files without a usable line or matching share lists", () => {
  assert.strictEqual(parseTrack(null), null);
  assert.strictEqual(parseTrack({ features: [] }), null);
  assert.strictEqual(parseTrack(geojson({ distanceFraction: [0, 1] })), null);
  assert.strictEqual(parseTrack(geojson({ timeFraction: undefined })), null);
  const noTypical = parseTrack(geojson({ typicalDurationSeconds: undefined }));
  assert.strictEqual(noTypical.typicalMs, null);
});

test("snap: a position on the line gets the shares interpolated between its two track points", () => {
  const onLine = snap(track, 47.6, -122.48); // halfway between the first two points
  assert.ok(Math.abs(onLine.distanceShare - 0.2) < 1e-9);
  assert.ok(Math.abs(onLine.timeShare - 0.25) < 1e-9);
  assert.ok(onLine.offMeters < 0.01);
});

test("snap: a position off the line snaps sideways onto it and reports how far off it was", () => {
  const off = snap(track, 47.6045, -122.43); // ~500 m north of the second segment's middle
  assert.ok(Math.abs(off.distanceShare - 0.7) < 1e-9);
  assert.ok(Math.abs(off.timeShare - 0.75) < 1e-9);
  assert.ok(off.offMeters > 450 && off.offMeters < 550, off.offMeters);
});

test("snap: positions beyond either end snap to that end", () => {
  assert.strictEqual(snap(track, 47.6, -122.6).distanceShare, 0);
  assert.strictEqual(snap(track, 47.6, -122.3).distanceShare, 1);
});

test("snap: the real Bainbridge → Seattle track starts at 0 and ends at 1 at the terminals", () => {
  const tracks = createRouteTracks({ Log: silentLog() });
  const real = tracks.get(3, 7);
  assert.ok(real, "map_data/route_tracks/3-7.geojson should load");
  const [startLon, startLat] = real.coords[0];
  const [endLon, endLat] = real.coords[real.coords.length - 1];
  assert.ok(snap(real, startLat, startLon).distanceShare < 0.001);
  assert.ok(snap(real, endLat, endLon).distanceShare > 0.999);
  const middle = snap(real, 47.6106, -122.4318); // mid-Sound, on the usual path
  assert.ok(middle.distanceShare > 0.3 && middle.distanceShare < 0.7, middle.distanceShare);
});

test("createRouteTracks: loads each direction once; a missing pair is null with no warning", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tracks-"));
  try {
    fs.writeFileSync(path.join(dir, "1-2.geojson"), JSON.stringify(geojson()));
    const log = silentLog();
    const tracks = createRouteTracks({ Log: log, dir });
    const first = tracks.get(1, 2);
    fs.rmSync(path.join(dir, "1-2.geojson"));
    assert.strictEqual(tracks.get(1, 2), first, "cached, not read again");
    assert.strictEqual(tracks.get(2, 1), null);
    assert.deepStrictEqual(log.warnings, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createRouteTracks: a broken or unusable file is null with a warning", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tracks-"));
  try {
    fs.writeFileSync(path.join(dir, "1-2.geojson"), "{ not json");
    fs.writeFileSync(path.join(dir, "2-1.geojson"), JSON.stringify({ features: [] }));
    const log = silentLog();
    const tracks = createRouteTracks({ Log: log, dir });
    assert.strictEqual(tracks.get(1, 2), null);
    assert.strictEqual(tracks.get(2, 1), null);
    assert.strictEqual(log.warnings.length, 2);
    assert.match(log.warnings[0], /1-2 could not be read/);
    assert.match(log.warnings[1], /2-1 is not usable/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Lane math (map/laneMath.js), shared with the page ----

test("distanceAtTime: converts a time share to a distance share along the track", () => {
  assert.strictEqual(distanceAtTime(track, 0), 0);
  assert.strictEqual(distanceAtTime(track, 0.5), 0.4);
  assert.ok(Math.abs(distanceAtTime(track, 0.25) - 0.2) < 1e-9);
  assert.ok(Math.abs(distanceAtTime(track, 0.75) - 0.7) < 1e-9);
  assert.strictEqual(distanceAtTime(track, 1), 1);
});

test("distanceAtTime: clamps out-of-range and missing values; flat runs use their first point", () => {
  assert.strictEqual(distanceAtTime(track, -0.2), 0);
  assert.strictEqual(distanceAtTime(track, 1.3), 1);
  assert.strictEqual(distanceAtTime(track, NaN), 0);
  const flat = { timeFraction: [0, 0.5, 0.5, 1], distanceFraction: [0, 0.3, 0.6, 1] };
  assert.strictEqual(distanceAtTime(flat, 0.5), 0.3);
});

test("timeShareNow: moves the fix on with elapsed time, capped at the arrival dock", () => {
  const fix = { timeShare: 0.5, atMs: 1000000, expectedMs: 600000 };
  assert.strictEqual(timeShareNow(fix, 1000000), 0.5);
  assert.strictEqual(timeShareNow(fix, 1000000 + 60000), 0.6);
  assert.strictEqual(timeShareNow(fix, 1000000 + 3600000), 1);
  assert.strictEqual(timeShareNow(fix, 1000000 - 60000), 0.5, "a clock before the fix doesn't move it back");
  assert.strictEqual(timeShareNow({ ...fix, expectedMs: 0 }, 1000000 + 60000), 0.5, "no expected time: stays put");
});

test("shareNow: the distance share to draw a crossing boat at", () => {
  const fix = { timeShare: 0.25, atMs: 0, expectedMs: 600000 };
  assert.ok(Math.abs(shareNow(track, fix, 0) - 0.2) < 1e-9);
  assert.strictEqual(shareNow(track, fix, 150000), 0.4); // 0.25 + 0.25 = time share 0.5
  assert.strictEqual(shareNow(track, fix, 10 * 600000), 1);
});
