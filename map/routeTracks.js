// Map view route lanes: the route tracks in map_data/route_tracks (one GeoJSON file per direction;
// see map_data/README.md "Route tracks"). Loads a direction's track once (read from disk only),
// and snaps a vessel position to it: the nearest point on the track's line, with its distance and
// time shares. Not every terminal pair has a track; those return null.

const fs = require("node:fs");
const path = require("node:path");

const TRACK_DIR = path.join(__dirname, "..", "map_data", "route_tracks");
const M_PER_DEG_LAT = 110540;
const M_PER_DEG_LON_EQUATOR = 111320;

function parseTrack(geojson) {
  const feature = geojson && Array.isArray(geojson.features) ? geojson.features[0] : null;
  const coords = feature && feature.geometry && feature.geometry.coordinates;
  const p = feature && feature.properties;
  if (!Array.isArray(coords) || coords.length < 2 || !p) return null;
  if (!Array.isArray(p.distanceFraction) || !Array.isArray(p.timeFraction)) return null;
  if (p.distanceFraction.length !== coords.length || p.timeFraction.length !== coords.length) return null;
  return {
    fromId: p.fromTerminalId,
    toId: p.toTerminalId,
    coords,
    distanceFraction: p.distanceFraction,
    timeFraction: p.timeFraction,
    typicalMs: Number.isFinite(p.typicalDurationSeconds) ? p.typicalDurationSeconds * 1000 : null
  };
}

// Nearest point on the track's line (not just the nearest track point, which are ~100 m apart)
function snap(track, lat, lon) {
  const kx = M_PER_DEG_LON_EQUATOR * Math.cos(lat * Math.PI / 180);
  let best = null;
  for (let i = 1; i < track.coords.length; i++) {
    const [x1, y1] = track.coords[i - 1];
    const [x2, y2] = track.coords[i];
    const ax = (x1 - lon) * kx, ay = (y1 - lat) * M_PER_DEG_LAT;
    const bx = (x2 - lon) * kx, by = (y2 - lat) * M_PER_DEG_LAT;
    const dx = bx - ax, dy = by - ay;
    const lengthSq = dx * dx + dy * dy;
    const s = lengthSq === 0 ? 0 : Math.min(1, Math.max(0, -(ax * dx + ay * dy) / lengthSq));
    const px = ax + s * dx, py = ay + s * dy;
    const distSq = px * px + py * py;
    if (!best || distSq < best.distSq) best = { distSq, i, s };
  }
  const { i, s } = best;
  const lerp = list => list[i - 1] + s * (list[i] - list[i - 1]);
  return { distanceShare: lerp(track.distanceFraction), timeShare: lerp(track.timeFraction), offMeters: Math.sqrt(best.distSq) };
}

function createRouteTracks({ Log, dir = TRACK_DIR }) {
  const cache = new Map(); // "from-to" → track, or null when there is none (asked once)

  function get(fromId, toId) {
    const key = `${fromId}-${toId}`;
    if (!cache.has(key)) {
      let track = null;
      try {
        track = parseTrack(JSON.parse(fs.readFileSync(path.join(dir, `${key}.geojson`), "utf8")));
        if (!track) Log.warn(`[MMM-WaStateFerry] Route track ${key} is not usable; that lane shows no boats`);
      } catch (error) {
        if (error.code !== "ENOENT") Log.warn(`[MMM-WaStateFerry] Route track ${key} could not be read: ${error.message}`);
      }
      cache.set(key, track);
    }
    return cache.get(key);
  }

  return { get };
}

module.exports = { createRouteTracks, parseTrack, snap, TRACK_DIR };
