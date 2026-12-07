# Map data

Land, water, coastline, and depth layers for the Puget Sound region, used by the module's map
view. Derived from NOAA Electronic Navigational Charts (ENCs) and simplified for display on a
MagicMirror.

> **NOT FOR NAVIGATION.** This data has been merged, simplified, and reformatted for a wall
> display. It is not an official NOAA ENC, is not current with NOAA chart updates, and must not
> be used for navigation or safety decisions.

## Source

- **NOAA Electronic Navigational Charts (ENC), S-57 format,** Washington state set, edition
  as of October 2026: https://www.charts.noaa.gov/ENCs/ENCs.shtml
- About 150 chart cells were merged. Where charts overlap, the most detailed chart is used.
- Use of NOAA ENCs is governed by the NOAA ENC User Agreement:
  https://www.charts.noaa.gov/ENCs/ENC_Agreement.shtml

Citation requested by NOAA:

> Office of Coast Survey. (2001). NOAA Electronic Navigational Charts (ENC) [Dataset].
> National Oceanic and Atmospheric Administration. Accessed October 2026.
> https://doi.org/10.25923/jyyk-j845

## NOAA terms and disclaimers

- NOAA permits ENCs to be used and redistributed without restriction or payment (User
  Agreement, "Permitted Use").
- Redistributed and modified ENC data is **not considered official NOAA ENC data** and does not
  meet federal chart carriage requirements. This data is a derived, simplified product; the
  producer of a derived product assumes full liability for it (User Agreement, "Limitations on
  Use").
- NOAA notes that much of the charted depth information comes from old surveys and that
  shoreline data can be decades old. Simplification here adds further error (see below).
- "NOAA" and "NOAA ENC" are registered trademarks of the National Oceanic and Atmospheric
  Administration. This project is not affiliated with or endorsed by NOAA.

## Coverage

Longitude −123.35 to −122.15, latitude 47.00 to 48.80: Olympia to the San Juan Islands and
Anacortes, Hood Canal to Everett and Seattle. Outside this box there is no data (the module
draws it black with cross-hatching and labels it "outside map coverage").

## Layers

One GeoJSON file per layer (WGS84 longitude/latitude, one feature per file):

| File | Contents |
|---|---|
| `water.geojson` | All charted water: salt water plus navigable lakes such as Lake Washington and Lake Union |
| `land.geojson` | Land within chart coverage (kept for completeness; the module draws land as the background) |
| `coastline.geojson` | **Lines**, not polygons: only true land/water edges (not the edges of chart coverage) |
| `depth_30ft.geojson` … `depth_600ft.geojson` | Water deeper than 30, 60, 120, 180, 300, and 600 ft |

The depth layers are **nested, not banded**: each deeper layer lies entirely inside the shallower
ones. Drawn shallow to deep, each paints over the previous one to form depth bands, and each
layer's edge is the contour line for that depth. Depths are chart depths relative to mean lower
low water (MLLW), taken from NOAA's fathom contours: 5, 10, 20, 30, 50, and 100 fathoms.

## Detail levels

| Folder | Simplification | Suited to | Size |
|---|---|---|---|
| `high/` | about 5 m | under 15 m per screen pixel (a harbor or one crossing) | ~13 MB |
| `medium/` | about 20 m | 15–60 m per pixel (a stretch of the Sound) | ~4.3 MB |
| `low/` | about 80 m | over 60 m per pixel (the whole region) | ~1.2 MB |

All layers were simplified together, so coastline and depth edges stay aligned.

## Limitations

- **Small inland lakes and rivers** aren't in nautical charts, so they appear as land.
- **Simplification** moves shorelines and contours by up to roughly the amount in the table above.
- **The data is a snapshot** of the October 2026 chart edition and isn't updated automatically.

## How this data was made (to recreate or update it)

Broad strokes; the build was done once on a desktop machine, not on the mirror.

1. **Download** the Washington ENC set from NOAA (link above) and unzip it. Each chart cell is an
   S-57 file (`*.000`), with update files applied on read.
2. **Read each cell's layers** (for example with Python using `pyogrio`/GDAL and `shapely`):
   - `M_COVR` with `CATCOV = 1`: the area the cell covers;
   - `LNDARE`: land areas;
   - `DEPARE` and `DRGARE`: depth areas, with their minimum and maximum depths (`DRVAL1`, `DRVAL2`).

   Keep only cells that overlap the coverage box.
3. **Merge with the most detailed chart winning:** sort cells from most to least detailed (the
   navigational-purpose band, the third character of the cell name) and take each cell's
   contribution only where no more detailed cell already covers.
4. **Land and water:** land = the merged `LNDARE`; water = the merged coverage minus land, both
   clipped to the coverage box.
5. **Depth layers:** for each depth (30, 60, 120, 180, 300, 600 ft = 9.1, 18.2, 36.5, 54.8, 91.4,
   182.8 m), take the depth areas whose minimum depth is at least that deep, using for each
   place the most detailed chart that resolves that depth, then limit the result to water.
6. **Save** full-resolution GeoJSON layers (one feature each).
7. **Simplify into the three detail levels together** (for example with `mapshaper`: combine the
   layers, snap shared vertices, simplify at about 5 m / 20 m / 80 m keeping shapes, and drop
   tiny islands and slivers), so shared edges stay aligned.
8. **Coastline:** derive lines only where land and water touch (for example `mapshaper -innerlines`
   on land + water), so the edges of chart coverage are not drawn as shoreline.

After replacing the data, **change `DATA_VERSION` in `map/mapBuilder.js`** so maps cached from the
old data are rebuilt.

# Route tracks

`route_tracks/` holds the path ferries actually take between two terminals, one file per
direction of travel, built from logged vessel positions (not from NOAA charts). Each point on a
track also says how far along the route it is, both by distance and by crossing time.

> **NOT FOR NAVIGATION** either: these are averages of past positions, drawn for a wall display.

## Files

One GeoJSON file per direction, named `<fromTerminalId>-<toTerminalId>.geojson` with WSF terminal
IDs (the IDs the WSDOT API uses, e.g. `7-3.geojson` is Seattle to Bainbridge Island and
`3-7.geojson` the way back). Each file is a FeatureCollection with one feature: a `LineString`
(WGS84 longitude/latitude) from the departing terminal to the arriving terminal, a point about every
100 m. The lists in `properties` line up with the coordinates: entry *i* belongs to point *i*.

| Property | Contents |
|---|---|
| `fromTerminalId`, `fromTerminalName` | Departing terminal |
| `toTerminalId`, `toTerminalName` | Arriving terminal |
| `distanceFraction` | Each point's distance along the track from the departing terminal, as a share of the track's length (0 to 1) |
| `timeFraction` | Typical share of the crossing time that has passed when a vessel is at that point (0 to 1, never decreasing) |
| `totalDistanceMeters` | Length of the track |
| `typicalDurationSeconds` | Median expected crossing time (departure to the last ETA before docking) of the crossings used |
| `crossingCount` | Number of crossings the track was built from |
| `longCrossingsRemoved` | Number of unusually long crossings left out (step 3 below) |
| `positionCount` | Number of logged positions the track was built from |
| `sourceDateRange` | First and last departure date (UTC) of those crossings |
| `generatedAt` | When the file was built (UTC) |

Example (shortened):

```json
{"type": "FeatureCollection", "features": [{"type": "Feature",
  "geometry": {"type": "LineString", "coordinates": [[-122.509107, 47.622425], [-122.507788, 47.62229], ...]},
  "properties": {"fromTerminalId": 3, "fromTerminalName": "Bainbridge Island",
    "toTerminalId": 7, "toTerminalName": "Seattle",
    "distanceFraction": [0, 0.0072, ...], "timeFraction": [0, 0.0167, ...],
    "totalDistanceMeters": 13806, "typicalDurationSeconds": 1919, "crossingCount": 1045,
    "longCrossingsRemoved": 3, ...}}]}
```

## How the tracks are built

`map/build_route_tracks.py` (Python 3.9+, standard library only) reads a CSV of vessel positions and
writes the files. It doesn't connect to anything; where the positions come from is up to you.

1. **Terminals:** each terminal's point is the median position of vessels at the dock there.
2. **Crossings:** a crossing is a vessel's run of under-way positions with the same departing
   terminal, arriving terminal and departure time. It is kept only if the vessel is next seen at
   the dock at the arriving terminal (so diverted runs and gaps in the data are left out) and it has
   an ETA. Its expected duration is the last ETA reported before docking minus the departure time.
   There is no minimum number of crossings per direction.
3. **Unusually long crossings are left out:** those expected to take more than 1.5 times the
   direction's median expected duration (exactly 1.5 times is kept). At most 10% of a direction's
   crossings (rounded down) are left out, the longest first. Both limits are set at the top of the
   script (`LONG_CROSSING_RATIO`, `LONG_CROSSING_MAX_SHARE`).
4. **Time share of each position:** time since departure divided by the expected duration (capped
   at 0 to 1).
5. **The line:** a first guess from the crossings' own paths (each crossing's path is marked at 100
   equal shares of its length, and the guess at each share is the geometric median of the marks),
   then a few rounds of moving the line sideways onto the middle of the cloud of positions (each
   track point moves by the median sideways distance of the positions within 300 m along the line
   and 400 m to the side, smoothed), then resampled to a point every 100 m. Both ends sit on the
   terminals.
6. **`distanceFraction`:** distance along the line divided by its length.
7. **`timeFraction`:** each position is matched to its nearest track point; each track point gets
   the mean time share of its positions; the result is made never-decreasing (the closest such
   sequence, weighted by the number of positions), points with no positions are interpolated, and
   the ends are set to 0 and 1.

## Input

A CSV file with a header row. One row per vessel position; repeated rows (same vessel and time)
are ignored, so overlapping exports are fine.

| Column | Contents |
|---|---|
| `vessel_id` | Vessel ID |
| `timestamp` | Time of the position |
| `lat`, `lon` | Position |
| `departing_terminal_id`, `arriving_terminal_id` | Terminal IDs (empty when the vessel has none) |
| `departing_terminal_name`, `arriving_terminal_name` | Optional: terminal names, copied into the files |
| `at_dock` | `true` / `false` |
| `in_service` | Optional: rows with `false` are skipped |
| `left_dock` | Departure time of the current crossing (empty at the dock) |
| `eta` | Estimated arrival time (empty if none) |

Times are ISO 8601 (`2026-12-07T16:01:10Z`, or with an offset) or the WSF API's own form
(`/Date(1796657777000-0800)/`). The values are the fields of the same names in the WSDOT
Vessels API (`/vessels/rest/vessellocations`): `VesselID`, `TimeStamp`, `Latitude`, `Longitude`,
`DepartingTerminalID`, `ArrivingTerminalID`, `DepartingTerminalName`, `ArrivingTerminalName`,
`AtDock`, `InService`, `LeftDock`, `Eta`.

## Rebuilding

Rebuild whenever there is more data or the routes may have shifted. Every file is rewritten from
the input; a file for a direction no longer in the input is left as it is.

1. Export the positions to a CSV file as above.
2. From the module directory: `python3 map/build_route_tracks.py <positions.csv> map_data/route_tracks`.
   It prints each direction's crossings (and how many long ones were left out), length and typical time (about a minute for ~250,000
   positions).
3. Check the tracks on a map before committing them (e.g. drop a file onto geojson.io).

**If you use the module's database logging** (the `predictionDb` option), every logged
`vessellocations` response holds the whole fleet's positions. This query (MariaDB 10.6 or later),
run in the logging database, returns the input columns; save its result as CSV with a header row:

```sql
SELECT j.vessel_id, j.timestamp, j.lat, j.lon,
       j.departing_terminal_id, j.departing_terminal_name,
       j.arriving_terminal_id, j.arriving_terminal_name,
       j.at_dock, j.in_service, j.left_dock, j.eta
FROM api_snapshots s,
JSON_TABLE(s.body, '$[*]' COLUMNS(
  vessel_id INT PATH '$.VesselID', timestamp VARCHAR(40) PATH '$.TimeStamp',
  lat DOUBLE PATH '$.Latitude', lon DOUBLE PATH '$.Longitude',
  departing_terminal_id INT PATH '$.DepartingTerminalID',
  departing_terminal_name VARCHAR(80) PATH '$.DepartingTerminalName',
  arriving_terminal_id INT PATH '$.ArrivingTerminalID',
  arriving_terminal_name VARCHAR(80) PATH '$.ArrivingTerminalName',
  at_dock VARCHAR(8) PATH '$.AtDock', in_service VARCHAR(8) PATH '$.InService',
  left_dock VARCHAR(40) PATH '$.LeftDock', eta VARCHAR(40) PATH '$.Eta')) j
WHERE s.endpoint = 'vessellocations' AND s.http_status = 200;
```

## Limitations

- **Positions are logged every few minutes** (each refresh), so a single crossing has only a few
  points; the tracks come from many crossings together. Directions with few crossings are rougher.
- **ETAs are WSF's estimates.** Crossings with a far too long ETA are mostly left out (step 3);
  one with a too-short ETA still counts (its positions get time shares near 1). With many
  crossings per direction, one has little effect.
- **Where vessels take different paths** (e.g. around different sides of an island), the track
  follows the main one, or runs between them if they are close.
- **Multi-stop runs** count only as the legs WSF reports (e.g. Fauntleroy–Vashon and
  Vashon–Southworth); a short stop missed between two logged positions drops that crossing.
