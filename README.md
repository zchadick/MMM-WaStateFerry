# MMM-WaStateFerry

A [MagicMirror²](https://magicmirror.builders/) module that shows the live state of one
[Washington State Ferries](https://wsdot.wa.gov/travel/washington-state-ferries) route:
upcoming and recently departed sailings, estimated departure times based on live vessel
data, drive-up vehicle space, cancellations, and the vessel on each sailing.

![Screenshot](screenshot.png)

## Features

- Upcoming sailings with **estimated departure times** inferred from live vessel positions
  (WSF doesn't publish delays), colored by how late they're running.
- **Drive-up spaces left** on each sailing, colored as boats fill up.
- The most recent departure stays on screen with its **actual departure time** and the
  last space count seen.
- **Cancelled** sailings are shown struck through, including sailings WSF quietly removes from
  the day's schedule (the usual way WSF cancels a sailing), found by comparing against the
  season's published timetable.
- Refreshes in the background without the display flickering, plus extra refreshes one minute
  before each departure (scheduled and estimated) to catch the latest status and space count.
- All times are shown in Seattle (Pacific) time, whatever the mirror's own time zone.
- Optional **map view** of Puget Sound (land, water, and depth bands from NOAA charts), with
  **route lanes** showing where the boats on your route are between their terminals.
- Optional: log raw WSF API data to a **MariaDB** database for your own analysis.

## Installation

```bash
cd ~/MagicMirror/modules
git clone https://github.com/zchadick/MMM-WaStateFerry.git
cd MMM-WaStateFerry
npm install   # needed for the map view and the optional database logging
```

You need a free WSDOT Traveler Information API access code. Request one at
<https://wsdot.wa.gov/traffic/api/>.

## Update

```bash
cd ~/MagicMirror/modules/MMM-WaStateFerry
git pull
npm install
```

## Configuration

Add the module to the `modules` array in `config/config.js`:

```js
{
    module: "MMM-WaStateFerry",
    position: "bottom_right",
    config: {
        apiKeys: { wsdot: "YOUR-WSDOT-ACCESS-CODE" },
        route: { departingTerminalID: 3, arrivingTerminalID: 7 } // Bainbridge Island → Seattle
    }
},
```

### Options

Settings are grouped by what they do. You only need to list the settings you want to change;
anything left out of a group keeps its default.

| Group | Setting | Description | Default |
|---|---|---|---|
| — | `type` | What this entry shows: `"sailings"` (the list) or `"map"`. See [Map view](#map-view). | `"sailings"` |
| `apiKeys` | `wsdot` | **Required.** Your WSDOT Traveler Information API access code. | `""` |
| `route` | `departingTerminalID` | Terminal the route departs from (see [Terminal IDs](#terminal-ids)). | `3` (Bainbridge Island) |
| | `arrivingTerminalID` | Terminal the route arrives at. | `7` (Seattle) |
| `display` | `maxSailings` | Number of upcoming sailings to show. Recently departed sailings are shown in addition. | `5` |
| | `updateInterval` | Time between data refreshes, in milliseconds. | `300000` (5 min) |
| | `animationSpeed` | Fade-in speed on first load, in milliseconds. | `1000` |
| | `fade` | Fade rows toward the bottom of the list. | `true` |
| | `fadePoint` | Where the fade starts, as a fraction of the list (0–1). | `0.25` |
| `map` | *(see [Map options](#map-options))* | Map entries only. | |
| `predictionDb` | `host`, `user`, `password`, `database`, `port` | Optional MariaDB logging. See [Database logging](#optional-database-logging). | *(not set)*; `port` `3306` |
| `gpio` | `statusLed`, `refreshLed`, `buttons` | Optional LEDs and refresh buttons on a Raspberry Pi. See [GPIO](#optional-gpio-leds-and-buttons-raspberry-pi). | *(not set: off)* |
| | `buttonCooldown` | Presses within this time (milliseconds) of the last button refresh are ignored. | `30000` |

**Updating from an older version:** settings used to be one flat list (e.g. `apiKey`,
`mapWidth`, `predictionDbPass`). Those names no longer work: if any are still in `config.js`,
the module shows each old name and where it moved (e.g. `apiKey → apiKeys.wsdot`) instead of
running.

### Full example

A sailing list with database logging and GPIO, plus a map. Replace the placeholder values with
your own. Only `apiKeys.wsdot` (sailing list) and the map's two corners are required; every
other setting is optional and shown here with its default unless noted, so leave out any you
don't change.

```js
{
    module: "MMM-WaStateFerry",
    position: "bottom_right",
    config: {
        type: "sailings",
        apiKeys: { wsdot: "YOUR-WSDOT-ACCESS-CODE" },
        route: {
            departingTerminalID: 3,         // Bainbridge Island
            arrivingTerminalID: 7           // Seattle
        },
        display: {
            maxSailings: 5,
            updateInterval: 5 * 60 * 1000,  // 5 minutes
            animationSpeed: 1000,
            fade: true,
            fadePoint: 0.25
        },
        predictionDb: {                     // optional: leave out to turn database logging off
            host: "your-db-host",
            port: 3306,
            user: "your-db-user",
            password: "YOUR-DB-PASSWORD",
            database: "FERRY"
        },
        gpio: {                             // optional, Raspberry Pi only: leave out the pins you don't use
            statusLed: 12,                  // GPIO (BCM) numbers; no defaults
            refreshLed: 7,
            buttons: [24, 23],
            buttonCooldown: 30 * 1000
        }
    }
},
{
    module: "MMM-WaStateFerry",
    position: "bottom_left",
    config: {
        type: "map",
        map: {
            upperLeft: { lat: 47.75825, lon: -122.61430 },   // required, no default
            lowerRight: { lat: 47.53778, lon: -122.29558 },  // required, no default
            width: 410,                                      // default 400
            detail: "auto",
            edgeFade: 0.04,
            lanes: true,
            layers: { depth: true, contours: true, coastline: true },
            colors: {
                land: "#333333",
                water: "#1f3a52",
                depth: ["#1a3247", "#162b3d", "#122433", "#0e1d2a", "#0a1620", "#060f17"],
                contour: "rgba(0,0,0,0.25)",
                coastline: "#626e78"
            },
            lineWidths: { coastline: 1, contour: 0.5 },
            markers: {
                size: 14,
                labelSize: 11,
                colors: {
                    otherBoat: "#3d3d3d",
                    dockedBoat: "#000000",
                    dockedBoatLabel: "#9a9a9a",
                    toDeparting: "#7fa7c9",
                    toArriving: "#d8c8a0",
                    departingTerminal: "#7fa7c9",
                    arrivingTerminal: "#d8c8a0",
                    otherTerminal: "#666"
                },
                icons: { underway: "fa-location-arrow", docked: "fa-anchor", terminal: "fa-square" }
            }
        }
    }
},
```

### Terminal IDs

| ID | Terminal | ID | Terminal |
|---|---|---|---|
| 1 | Anacortes | 13 | Lopez Island |
| 3 | Bainbridge Island | 14 | Mukilteo |
| 4 | Bremerton | 15 | Orcas Island |
| 5 | Clinton | 16 | Point Defiance |
| 7 | Seattle | 17 | Port Townsend |
| 8 | Edmonds | 18 | Shaw Island |
| 9 | Fauntleroy | 19 | Sidney B.C. |
| 10 | Friday Harbor | 20 | Southworth |
| 11 | Coupeville | 21 | Tahlequah |
| 12 | Kingston | 22 | Vashon Island |

Source: the WSF `terminalbasics` API.

## Reading the display

| Column | Shows |
|---|---|
| 1 | Scheduled departure time |
| 2 | Estimated departure (*italic*), or `Dep:` and the actual departure time for a sailing that has left |
| 3 | 🚗 Drive-up spaces left (*italic* while live), or the last count seen for a departed sailing |
| 4 | Vessel |

- **Delay colors** (estimated time): 5–30 min late yellow, 31–60 red, over 60 purple.
- **Space colors**: 50% or less left yellow, 10% or less red, full purple.
- **Departed** sailings are dimmed. Every sailing that left in the last 30 minutes is shown,
  or else the single most recent one.
- **Cancelled** sailings are struck through. A sailing in the season's timetable that WSF has
  removed from today's schedule counts as cancelled as soon as it disappears, and returns to
  normal if WSF puts it back. If a boat still leaves on a removed sailing, it shows as departed.
- The ferry icon in the title pulses while new data is loading, and turns **red** while the
  optional database logging is configured but not working (see [Database logging](#optional-database-logging)).
- If an update fails, the last good data stays on screen and the footer says "(latest update
  failed)".

## Map view

Add a second entry with `type: "map"` to show a map of Puget Sound, drawn from NOAA chart
data: land, water, depth bands, contour lines, and the coastline, with live ferry and terminal
markers on top. The map itself is drawn once and saved (in the module's `map_cache/` folder), so
it's quick to show on later starts and costs the mirror almost nothing to display. It is rebuilt
only when map settings change; the markers update with each data refresh.

**Markers:**
- **Ferries** (in-service only) show as an arrow pointing in the direction of travel, or an
  anchor when docked, with the vessel's abbreviation (e.g. `PUY` for Puyallup) below.
  Colors: boats on your route heading to your departing terminal, heading to your arriving
  terminal, or docked; other boats are drawn faintly.
- **Terminals** show as a square with the terminal's name above, colored as your departing
  terminal, your arriving terminal, or other.
- Labels can overlap at busy terminals.

```js
{
    module: "MMM-WaStateFerry",
    position: "top_left",
    config: {
        type: "map",
        map: {
            upperLeft: { lat: 47.73803, lon: -122.61430 },  // Kingston area
            lowerRight: { lat: 47.57325, lon: -122.29558 }, // Seattle and Lake Union
            width: 400
        }
    }
},
```

- **The map needs a sailings entry.** Keep your regular `MMM-WaStateFerry` entry (with
  `apiKeys` and the route); the map uses the same route and doesn't need them repeated. A map
  without a sailings entry still draws, but without ferry or terminal markers, and a warning
  is logged.
- You can show **several maps** at once (for example a close-up and an overview).
- Requires `npm install` in the module folder.

### Route lanes

Above and below the map, two straight lines show where the boats on your route are between
their terminals. They're on by default (`map.lanes`).

- **Outbound** (above the map): your departing terminal on the left, your arriving terminal
  on the right. It shows every boat crossing that way, plus the next boat to leave your
  departing terminal: docked there, or dimmed if it hasn't arrived yet.
- **Inbound** (below the map): boats heading to your departing terminal whose next sailing
  from there goes to your arriving terminal ("the boat I might leave on: when will it get
  here?"). Its right end is where that boat is really coming from, which on a triangle route
  (e.g. Fauntleroy, Vashon, Southworth) isn't always your arriving terminal. Your departing
  terminal is always on the left.
- **Boats** use the map's icons and colors, with the vessel's abbreviation above: an arrow
  while crossing, a light grey anchor at a dock. A boat waiting to leave has a small triangle
  beside it pointing the way it will go. A boat that has just arrived stays at the end of its
  lane for 5 minutes, and at the same time shows as the next boat on the other lane.
- **The line** fills in, in the boat's color, up to the boat furthest along.
- **Times** for the boat furthest along: below its origin terminal the departure, below the
  other end the arrival, each marked `(actual)` (upright) or `(estimated)` (italic, grey).
  Before a boat leaves, its estimated arrival is its estimated departure plus the route's
  typical crossing time.
- **Terminals** show WSF's abbreviations (e.g. `BBI` Bainbridge Island, `P52` Seattle).
- Between data refreshes, crossing boats move along every 15 seconds, based on how far they
  were and how long the crossing is expected to take. They can jump (even backwards) when the
  next refresh disagrees, and the lanes and the map markers can differ by up to one refresh.
- If a refresh fails, the lanes show the terminals with `N/A` for the times.

**The lanes fit inside the map's size.** Each lane takes 52 px of the map's height, so with
lanes on the map image covers a little less from north to south (the same width and scale,
trimmed equally top and bottom). To keep the area you had, move `upperLeft.lat` north and
`lowerRight.lat` south by 52 px each (the map's height in px ÷ its latitude span gives px per
degree). An area too short to leave at least 40 px of map is reported on screen; make it
taller or set `lanes: false`.

**Extra data:** with lanes on, each refresh also fetches today's schedule for the route's
other legs (one more on a two-terminal route, up to three on a triangle). Once a day it asks
WSDOT which terminals your departing terminal serves, and after a leg's last sailing of the
day, tomorrow's schedule for it. These are never written to the database.

**Lanes limitations:**
- Boats are placed by snapping their reported position to the route's typical track
  (`map_data/route_tracks`). A boat off the usual path (rerouted, or where WSF's reported leg
  doesn't match the path it takes) can show in the wrong spot. On Bainbridge Island ↔ Seattle
  under 1% of positions are more than 800 m off the track; the San Juan inter-island legs are
  much worse. A leg without a track uses elapsed time instead.
- On triangle routes, a sailing that goes "via" another terminal first counts only once its
  next stop is your terminal.
- A boat's actual arrival time is when the module first sees it docked, so it can be up to one
  refresh late.
- If the very first refresh after a restart fails, the lanes stay empty until one works.

### Map options

All inside the entry's `map` group:

| Setting | Description | Default |
|---|---|---|
| `upperLeft` | **Required.** Upper-left (north-west) corner, `{ lat, lon }` in decimal degrees. | *(none)* |
| `lowerRight` | **Required.** Lower-right (south-east) corner. | *(none)* |
| `width` | Map width in pixels (1–2000). The height follows the area's shape. | `400` |
| `detail` | `"auto"`, `"low"`, `"medium"`, or `"high"`. `"auto"` picks from the map's scale. | `"auto"` |
| `edgeFade` | Share of each side that fades to black (`0` to `0.5`; `0` turns it off). The lanes don't fade. | `0.04` |
| `lanes` | Route lanes above and below the map (`true` or `false`); see "Route lanes". They take 52 px each from the map's height. | `true` |
| `layers` | `{ depth, contours, coastline }`, each `true` or `false`. | all `true` |
| `colors` | `land`, `water`, `contour`, `coastline`, and `depth` (six colors, 30 ft to 600 ft). | dark grey land, blue water darkening with depth |
| `lineWidths` | `{ coastline, contour }` in pixels. | `{ coastline: 1, contour: 0.5 }` |
| `markers.size` | Ferry and terminal icon size in pixels (4–64). Adjust to suit your screen. | `14` |
| `markers.labelSize` | Label text size in pixels (4–64). | `11` |
| `markers.colors` | `otherBoat`, `dockedBoat`, `dockedBoatLabel`, `toDeparting`, `toArriving`, `departingTerminal`, `arrivingTerminal`, `otherTerminal`. A docked boat's anchor (`dockedBoat`) is black, so it marks its terminal's square as "boat docked"; its abbreviation (`dockedBoatLabel`) stays light grey. | black, muted greys, blue, and sand |
| `markers.icons` | Font Awesome icon names: `underway`, `docked`, `terminal`. | `fa-location-arrow`, `fa-anchor`, `fa-square` |

You only need to list the colors, icons, layers, or line widths you want to change; the rest
keep their defaults (e.g. `map: { markers: { colors: { toArriving: "#ffffff" } } }`). Coordinates must be decimal degrees (to convert degrees-minutes-seconds:
degrees + minutes/60 + seconds/3600, negative for west longitudes and south latitudes).
`upperLeft` and `lowerRight` have no defaults; if either is missing, or any map setting is
invalid, the problems are listed on the mirror in place of the map.

**Map shape:** the width is fixed by `width` and the height follows the area you choose.
Very wide or very tall areas are limited to between 5:1 and 1:5; the upper-left corner is kept
and the right or bottom is trimmed.

**Coverage:** the map data covers longitude −123.35 to −122.15 and latitude 47.00 to 48.80
(Olympia to the San Juan Islands, Hood Canal to Everett). Parts of the map outside that area
are shown black with cross-hatching and labelled "outside map coverage". Small inland lakes and
rivers aren't in nautical charts and appear as land.

### Map data and NOAA

The map is derived from NOAA Electronic Navigational Charts, merged and simplified for display.
**It is not an official NOAA chart and is not for navigation.** This project is not affiliated
with or endorsed by NOAA. See [`map_data/README.md`](map_data/README.md) for the source, NOAA's
terms and citation, the data's limitations, and how it was made.

## One route per MagicMirror

This module shows a single route. You can add it to your config more than once (for
example, to show the same route in two places), but every entry must use the same
`route` (`departingTerminalID` and `arrivingTerminalID`). An entry with a different route is
ignored, and a warning is written to the MagicMirror log.

**Need a second route?** Install a renamed copy of the module. MagicMirror treats it as a
separate module with its own background process:

1. Copy the folder, e.g. `modules/MMM-WaStateFerry` → `modules/MMM-WaStateFerry2`.
2. In the copy, rename `MMM-WaStateFerry.js`, `MMM-WaStateFerry.njk`, and
   `MMM-WaStateFerry.css` to `MMM-WaStateFerry2.*`.
3. In `MMM-WaStateFerry2.js`, change `Module.register("MMM-WaStateFerry", ...)` to
   `Module.register("MMM-WaStateFerry2", ...)`, and update the file names returned by
   `getTemplate()` and `getStyles()`.
4. In the copy's `package.json`, change `"main"` to `MMM-WaStateFerry2.js`.
5. Run `npm install` in the copy if you use database logging.
6. In `config/config.js`, add an entry with `module: "MMM-WaStateFerry2"` and the second
   route's terminal IDs.

Both copies can log to the same database; rows are distinguished by their
`departing_terminal_id` / `arriving_terminal_id` columns.

## Optional: database logging

If the entry has a `predictionDb` group with all four of `host`, `user`, `password`, and
`database` (and optionally `port`, default 3306), the module saves every raw WSF API response
to MariaDB for later analysis (for example, predicting delays or how fast sailings fill).
Leave them out and the module works without a database.

- Requires `npm install` in the module folder (installs the `mariadb` package).
- The database and an `api_snapshots` table are created automatically if they don't exist.
- Each refresh writes three rows: one per API response (schedule, vessel locations, sailing
  space), with a shared UTC timestamp, the route, the HTTP status, and the raw JSON body.
- Once a day, the season's timetable for the route is saved as one more row (`sailings`).
- The module only ever **inserts** rows; it never updates or deletes data.
- If the database is unreachable, writes are queued in memory (up to about a day) and
  retried; the display is never affected.
- **Red title icon:** while logging is configured but not working (writes failing, or the
  `mariadb` package not installed), the ferry icon in the list's title turns red. It returns
  to normal once writes succeed again; details are in the MagicMirror log.

```js
config: {
    // ...
    predictionDb: {
        host: "db.local",
        user: "ferry_logger",
        password: "your-password",
        database: "FERRY"
    }
}
```

## Optional: GPIO LEDs and buttons (Raspberry Pi)

Two status LEDs and any number of refresh buttons wired to the Pi's GPIO pins. Each part is
off unless its setting is present, and the module works the same without them.

```js
config: {
    // ...
    gpio: {
        statusLed: 12,      // GPIO (BCM) numbers, not physical pin numbers
        refreshLed: 7,
        buttons: [24, 23]   // every button triggers a refresh
    }
}
```

- **STATUS LED:** off until the first update arrives. Then it fades slowly in and out (once
  every 10 seconds) while everything works, and pulses quickly (twice a second) while any
  problem is active: the latest update failed, the sailing-space feed failed, the season's
  timetable couldn't be loaded, database logging is failing, or a map couldn't be built. It
  returns to the slow pulse once the next update succeeds or the database recovers.
- **REFRESH LED:** blinks twice a second while data is being refreshed (every refresh, not
  only button presses), for at least 5 blinks.
- **Buttons:** a press refreshes right away and restarts the 5-minute countdown. Presses within
  `gpio.buttonCooldown` (30 seconds) of the last button refresh are ignored.
- **Wiring:** each LED from its GPIO pin through a resistor (e.g. 330 Ω) to ground; each button
  between its GPIO pin and ground (the Pi's internal pull-up is used, so no resistor is needed).
- **Requirements:** Python 3 and gpiozero, both included with Raspberry Pi OS. If gpiozero is
  missing, the log says so; install it with `sudo apt install python3-gpiozero`.
- Both LEDs turn off when MagicMirror stops.
- Put these settings in the sailing-list entry, not a `type: "map"` entry.

How it runs: the module starts one small Python helper (`gpio/gpio_helper.py`) that drives the
pins with gpiozero. If the helper stops unexpectedly it's restarted (at most 5 times an hour),
and it's restarted if its memory grows past 60 MB. A GPIO problem never affects the display;
details are in the MagicMirror log.

## Limitations

- WSF doesn't publish delays, so estimated times are inferred from where each vessel is
  and how late it left on its last crossing. Delays start fresh each day: once the day's last
  sailing has left, and when the schedule moves to a new day.
- A departed sailing's space count is the last one seen before its scheduled departure.
  For a late boat, more cars may have boarded after that. A late boat still at the dock also
  shows that frozen count, while the next sailing's count keeps dropping, so it can show more
  open spaces than the boat after it.
- Actual departures, last space counts, and cancellations are kept in memory, so
  immediately after a MagicMirror restart, sailings that already left show estimates.
- Removed sailings are detected only on simple two-terminal routes (e.g. Bainbridge Island ↔
  Seattle): WSF's timetables for multi-stop routes don't say where each departure goes. On
  those routes, and on days WSF runs a special schedule that doesn't match the timetable,
  only sailings WSF flags as cancelled are shown struck through.
- After a restart, a removed sailing whose time has already passed may show as cancelled even if
  a boat ran it late (the module didn't see it leave).
- The WSDOT APIs occasionally return errors; the module keeps showing the last good data
  where it can.

## Security notes

MagicMirror sends each module's config to the browser, so your WSDOT access code and any
database password are visible to anyone who can open your mirror's web page (for example
in the browser's developer tools). That's normal for MagicMirror modules and fine on a
home network, but don't expose your mirror's port to the internet.

## Development

Tests use Node's built-in test runner:

```bash
cd ~/MagicMirror/modules/MMM-WaStateFerry
node --test
```

The database test is skipped unless the database options are set in `config/config.js`.

## Disclaimer

Not affiliated with or endorsed by the Washington State Department of Transportation,
Washington State Ferries, or NOAA. Sailing data comes from the public WSDOT Traveler
Information API; map data is derived from NOAA Electronic Navigational Charts and is not for
navigation.

## License

[MIT](LICENSE.md)
