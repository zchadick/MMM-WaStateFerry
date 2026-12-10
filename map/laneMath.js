// Map view route lanes: where a crossing boat is drawn on its lane, from its last known position.
// Shared by the helper (Node) and the page (loaded with getScripts), so both use the same math.
// A boat's "fix" is its last position as a share of the crossing's typical time (`timeShare`, the
// track's timeFraction there), when that position was reported (`atMs`), and how long the crossing
// is expected to take (`expectedMs`). Between fetches the page moves it on as time passes.

(function (root) {
  // Distance share (0..1) at a time share, from a track's parallel lists (time shares never decrease).
  // Where several points share one time value, the first is used.
  function distanceAtTime(table, timeShare) {
    const t = table.timeFraction;
    const d = table.distanceFraction;
    if (!(timeShare > 0)) return 0;
    if (timeShare >= 1) return 1;
    let i = 1;
    while (i < t.length - 1 && t[i] < timeShare) i++;
    const span = t[i] - t[i - 1];
    const s = span > 0 ? (timeShare - t[i - 1]) / span : 0;
    return Math.min(1, Math.max(0, d[i - 1] + s * (d[i] - d[i - 1])));
  }

  // Time share now: the fix moved on by the time since it was reported, never past the arrival dock (1.0)
  function timeShareNow(fix, nowMs) {
    const elapsed = Math.max(0, nowMs - fix.atMs);
    const moved = fix.expectedMs > 0 ? elapsed / fix.expectedMs : 0;
    return Math.min(1, Math.max(0, fix.timeShare + moved));
  }

  // Distance share to draw a crossing boat at, now
  function shareNow(table, fix, nowMs) {
    return distanceAtTime(table, timeShareNow(fix, nowMs));
  }

  const api = { distanceAtTime, timeShareNow, shareNow };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.WaStateFerryLaneMath = api;
})(typeof window !== "undefined" ? window : globalThis);
