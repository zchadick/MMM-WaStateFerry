Module.register("MMM-WaStateFerry", {
    // Settings are grouped by function; each group's defaults are merged in by mergeDefaults()
    // (MagicMirror only merges top-level defaults), so a partial group keeps its other defaults
    defaults: {
        type: "sailings", // what this entry shows: "sailings" (the list) or "map"
        apiKeys: { wsdot: "" }, // WSDOT Traveler Information API access code
        route: { departingTerminalID: 3, arrivingTerminalID: 7 }, // Bainbridge Island → Seattle
        display: {
            maxSailings: 5,
            updateInterval: 5 * 60 * 1000,
            animationSpeed: 1000,
            fade: true,
            fadePoint: 0.25 // Start fading 1/4 of the way down the list (same as calendar/weather)
        },

        // Map view (type: "map"). Required in config.js, no defaults: map.upperLeft and map.lowerRight
        // ({ lat, lon } in decimal degrees). The height follows the area's aspect ratio
        map: {
            width: 400,
            detail: "auto", // "auto" | "low" | "medium" | "high"
            edgeFade: 0.04, // share of each side faded to black; 0 = off
            lanes: true, // route lanes: outbound above the map, inbound below, inside the map's size (see the README)
            layers: { depth: true, contours: true, coastline: true },
            colors: {
                land: "#333333",
                water: "#1f3a52",
                depth: ["#1a3247", "#162b3d", "#122433", "#0e1d2a", "#0a1620", "#060f17"], // 30, 60, 120, 180, 300, 600 ft
                contour: "rgba(0,0,0,0.25)",
                coastline: "#626e78"
            },
            lineWidths: { coastline: 1, contour: 0.5 },
            // Ferry and terminal markers (sizes in px; the mirror's screen size dictates the right values)
            markers: {
                size: 14,
                labelSize: 11,
                colors: {
                    otherBoat: "#3d3d3d",   // boats not on this route (deliberately faint)
                    dockedBoat: "#000000",  // route boats at a dock: dark, so the terminal square under it reads as "boat docked"
                    dockedBoatLabel: "#9a9a9a", // their abbreviation (light, to stay readable on dark water)
                    toDeparting: "#7fa7c9", // route boats heading to the departing terminal
                    toArriving: "#d8c8a0",  // route boats heading to the arriving terminal
                    departingTerminal: "#7fa7c9",
                    arrivingTerminal: "#d8c8a0",
                    otherTerminal: "#666"
                },
                icons: { underway: "fa-location-arrow", docked: "fa-anchor", terminal: "fa-square" } // Font Awesome names
            }
        },

        // Optional prediction DB logging: on only when predictionDb has host, user, password and database
        // (port optional, default 3306). No defaults.

        // Optional GPIO (Raspberry Pi), by GPIO/BCM number; pins have no defaults, so nothing runs unless set:
        // gpio: { statusLed: 12, refreshLed: 7, buttons: [24, 23] }
        gpio: { buttonCooldown: 30 * 1000 } // button presses within this time of the last button refresh are ignored
    },

    // Settings from before they were grouped, and where each one moved (old names are reported, not used)
    oldSettings: {
        departingTerminalID: "route.departingTerminalID", arrivingTerminalID: "route.arrivingTerminalID",
        apiKey: "apiKeys.wsdot",
        maxSailings: "display.maxSailings", updateInterval: "display.updateInterval",
        animationSpeed: "display.animationSpeed", fade: "display.fade", fadePoint: "display.fadePoint",
        manualRefreshCooldown: "gpio.buttonCooldown",
        gpioStatusLed: "gpio.statusLed", gpioRefreshLed: "gpio.refreshLed", gpioButtons: "gpio.buttons",
        mapUpperLeft: "map.upperLeft", mapLowerRight: "map.lowerRight", mapWidth: "map.width",
        mapDetail: "map.detail", mapLayers: "map.layers", mapColors: "map.colors",
        mapLineWidths: "map.lineWidths", mapEdgeFade: "map.edgeFade", mapMarkerSize: "map.markers.size",
        mapLabelSize: "map.markers.labelSize", mapMarkerColors: "map.markers.colors", mapIcons: "map.markers.icons",
        predictionDbUser: "predictionDb.user", predictionDbPass: "predictionDb.password",
        predictionDbHost: "predictionDb.host", predictionDbName: "predictionDb.database", predictionDbPort: "predictionDb.port"
    },

    // Defaults merged into the settings at every level (plain objects only; lists and values replace)
    mergeDefaults (defaults, settings) {
        const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
        const merged = { ...defaults };
        for (const [key, value] of Object.entries(settings || {})) {
            merged[key] = isObject(value) && isObject(defaults[key]) ? this.mergeDefaults(defaults[key], value) : value;
        }
        return merged;
    },

    // Old (flat) setting names still in config.js, as "old → new" lines; empty when the config is current
    oldSettingNames () {
        return Object.keys(this.config).filter(key => key in this.oldSettings).map(key => `${key} → ${this.oldSettings[key]}`);
    },

    // One full cycle of the title icon pulse; must match the CSS animation duration
    pulseCycleMs: 2000,

    // All times arrive from the helper as UTC timestamps and are always shown in Seattle time
    timeZone: "America/Los_Angeles",

    start () {
        this.config = this.mergeDefaults(this.defaults, this.config);

        // A config.js still using the old flat names would quietly fall back to defaults: stop and say what moved
        const oldNames = this.oldSettingNames();
        if (oldNames.length > 0) {
            const message = `The module's settings are now grouped; update config.js: ${oldNames.join("; ")}. See the README.`;
            Log.error(`[MMM-WaStateFerry] ${message}`);
            this.sendSocketNotification("CONFIG_ERROR", { message });
            if (this.config.type === "map") {
                this.map = { status: "error", errors: oldNames.map(line => `${line} (setting renamed; see the README)`) };
            } else {
                this.sailings = [];
                this.loaded = true;
                this.error = message;
            }
            return;
        }

        if (this.config.type === "map") {
            this.map = { status: "loading" };
            this.positions = null;
            this.registerMap();
            return;
        }

        this.sailings = [];
        this.loaded = false;
        this.error = null;
        this.departingTerminalName = "";
        this.arrivingTerminalName = "";
        this.lastUpdatedTimestamp = null;
        this.dbProblem = false;
        this.fetching = false;
        this.pulseUntil = 0;
        this.routeKey = `${this.config.route.departingTerminalID}-${this.config.route.arrivingTerminalID}`;
        this.register();
    },

    getTemplate () {
        return this.config.type === "map" ? "MMM-WaStateFerry-map.njk" : "MMM-WaStateFerry.njk";
    },

    getTemplateData () {
        if (this.config.type === "map") {
            return { map: this.map, edgeFadePercent: Math.round(this.config.map.edgeFade * 1000) / 10, markersHtml: this.markersHtml(),
                outboundHtml: this.laneHtml("outbound"), inboundHtml: this.laneHtml("inbound") };
        }


        // Add display-only fields: Seattle-time text, color classes, and bottom-fade opacity
        const sailings = this.sailings.map((sailing, index) => ({
            ...sailing,
            departingTime: this.formatTime(sailing.departingTimestamp),
            estDeptTime: this.formatTime(sailing.estDeptTimestamp),
            departedTime: this.formatTime(sailing.departedTimestamp),
            delayClass: this.delayClass(sailing.delayMinutes),
            // Space colors only for upcoming, non-cancelled sailings (departed counts are uncolored)
            spaceClass: sailing.hasDeparted || sailing.isCancelled ? "" : this.spaceClass(sailing.driveUpSpaceCount, sailing.maxSpaceCount),
            // Fade multiplies with the departed-row dimming (0.4) instead of overriding it
            opacity: this.config.display.fade
                ? Math.round(this.fadeOpacity(index, this.sailings.length) * (sailing.hasDeparted ? 0.4 : 1) * 100) / 100
                : null
        }));

        return {
            loaded: this.loaded,
            error: this.error,
            sailings: sailings,
            departingTerminalName: this.departingTerminalName,
            arrivingTerminalName: this.arrivingTerminalName,
            lastUpdated: this.lastUpdatedTimestamp ? this.formatLastUpdated(this.lastUpdatedTimestamp) : "",
            fetching: this.fetching,
            dbProblem: this.dbProblem
        };
    },

    // Time of day in Seattle, e.g. "3:50 PM"
    formatTime (timestamp) {
        if (!Number.isFinite(timestamp)) return "N/A";
        return new Date(timestamp).toLocaleTimeString("en-US", { timeZone: this.timeZone, hour: "numeric", minute: "2-digit" });
    },

    // "Last updated" in Seattle time: DD-MMM-YYYY @ h:mm am/pm
    formatLastUpdated (timestamp) {
        const date = new Date(timestamp);
        const part = options => date.toLocaleString("en-US", { timeZone: this.timeZone, ...options });
        const day = part({ day: "2-digit" });
        const time = part({ hour: "numeric", minute: "2-digit", hour12: true }).toLowerCase();
        return `${day}-${part({ month: "short" })}-${part({ year: "numeric" })} @ ${time}`;
    },

    // Color class for the estimated departure time, by delay in minutes
    delayClass (delayMinutes) {
        if (delayMinutes == null || delayMinutes < 5) return "";
        if (delayMinutes <= 30) return "delay-yellow";
        if (delayMinutes <= 60) return "delay-red";
        return "delay-purple";
    },

    // Color class for drive-up spaces, by percentage of spaces left
    spaceClass (spaceCount, maxSpaceCount) {
        if (spaceCount == null || !maxSpaceCount) return "";
        const percentLeft = (spaceCount / maxSpaceCount) * 100;
        if (percentLeft <= 0) return "space-purple";
        if (percentLeft <= 10) return "space-red";
        if (percentLeft <= 50) return "space-yellow";
        return "";
    },

    // Row opacity for the bottom fade (same formula as the default calendar/weather modules)
    fadeOpacity (index, count) {
        if (!this.config.display.fade || this.config.display.fadePoint >= 1) return 1;
        const startingPoint = count * Math.max(this.config.display.fadePoint, 0);
        if (index < startingPoint) return 1;
        return 1 - (index - startingPoint) / (count - startingPoint);
    },

    getStyles () {
        return ["MMM-WaStateFerry.css"];
    },

    // Route lanes: the same lane math as the helper (map/laneMath.js, global WaStateFerryLaneMath)
    getScripts () {
        return [this.file("map/laneMath.js")];
    },

    socketNotificationReceived (notification, payload) {
        if (this.config.type === "map") {
            this.mapNotificationReceived(notification, payload);
            return;
        }

        // One route per installation: the helper broadcasts to every page, so check the route first
        if (payload && payload.routeKey && payload.routeKey !== this.routeKey) {
            const notice = `Only one ferry route is supported per MagicMirror. This entry's route (${this.routeKey}, `
                + `departing-arriving terminal IDs) is ignored; the active route is ${payload.routeKey}. See the README.`;
            if (this.error !== notice) {
                this.error = notice;
                this.loaded = true;
                this.updateDom(0);
            }
            return;
        }

        if (notification === "FETCH_STARTED") {
            // Pulse the title icon while fetching; toggled on the existing element so data stays on screen
            if (this.loaded) {
                this.fetching = true;
                this.pulseUntil = Date.now() + this.pulseCycleMs;
                const icon = document.querySelector(`#${this.identifier} .ferry-icon`);
                if (icon) icon.classList.add("pulsing");
            }
        }

        // Every result also carries the current DB status, so a missed DB_STATUS (e.g. after the page's
        // connection dropped) corrects itself at the next refresh; applied when the result renders
        if ((notification === "FERRY_SCHEDULE" || notification === "FERRY_ERROR") && typeof payload.dbProblem === "boolean") {
            this.dbProblem = payload.dbProblem;
        }

        if (notification === "FERRY_SCHEDULE") {
            this.sailings = payload.sailings;
            this.departingTerminalName = payload.departingTerminalName;
            this.arrivingTerminalName = payload.arrivingTerminalName;
            this.lastUpdatedTimestamp = payload.lastUpdatedTimestamp;
            // Fade in on first load only; later refreshes swap in without the fade-out/in
            const firstLoad = !this.loaded;
            this.loaded = true;
            this.error = null;
            this.finishFetch(firstLoad ? this.config.display.animationSpeed : 0);
        } else if (notification === "FERRY_ERROR") {
            // Keep showing the last good data (the footer notes the failed update); with no data yet, show the error
            this.error = payload.message;
            this.finishFetch(this.sailings.length > 0 ? 0 : this.config.display.animationSpeed);
        } else if (notification === "DB_STATUS") {
            // Prediction DB problem (configured but failing): red title icon; toggled in place, no re-render
            this.dbProblem = payload.problem === true;
            const icon = document.querySelector(`#${this.identifier} .ferry-icon`);
            if (icon) icon.classList.toggle("db-problem", this.dbProblem);
        }
    },

    // Stop the icon pulse (after at least one full cycle) and render the latest data
    finishFetch (speed) {
        clearTimeout(this.finishTimer);
        this.finishTimer = setTimeout(() => {
            this.fetching = false;
            this.updateDom(speed);
        }, Math.max(0, this.pulseUntil - Date.now()));
    },

    // Map pages register once with their map settings; the helper builds (or reuses) the map SVG.
    // The grouped settings (defaults already merged in) are sent under the helper's own names.
    registerMap () {
        const map = this.config.map;
        this.sendSocketNotification("REGISTER", {
            type: "map",
            identifier: this.identifier,
            mapUpperLeft: map.upperLeft,
            mapLowerRight: map.lowerRight,
            mapWidth: map.width,
            mapDetail: map.detail,
            mapLayers: map.layers,
            mapColors: map.colors,
            mapLineWidths: map.lineWidths,
            mapEdgeFade: map.edgeFade,
            mapMarkerSize: map.markers.size,
            mapLabelSize: map.markers.labelSize,
            mapMarkerColors: map.markers.colors,
            mapIcons: map.markers.icons,
            mapLanes: map.lanes
        });
    },

    // Map replies are for this map only (several maps can be on screen); positions are for every map
    mapNotificationReceived (notification, payload) {
        if (!payload) return;
        if (notification === "MAP_POSITIONS") {
            this.positions = payload;
            this.renderMarkers();
            this.renderLanes();
            return;
        }
        if (payload.identifier !== this.identifier) return;
        if (notification === "MAP_READY") {
            this.map = { status: "ready", src: this.file(`map_cache/${payload.file}`), width: payload.width, height: payload.height,
                laneHeight: payload.laneHeight || 0, view: payload.view };
            this.updateDom(this.config.display.animationSpeed);
            this.startLaneTimer();
        } else if (notification === "MAP_ERROR") {
            this.map = { status: "error", errors: payload.errors };
            this.updateDom(this.config.display.animationSpeed);
        }
    },

    // Update only the marker overlay, so position updates never re-render the map image
    renderMarkers () {
        const overlay = document.querySelector(`#${this.identifier} .MMM-WaStateFerry-map-markers`);
        if (overlay) overlay.innerHTML = this.markersHtml();
    },

    // Route lanes: crossing boats move on every laneTickMs between fetches (lanes only; the markers stay put)
    laneTickMs: 15 * 1000,

    startLaneTimer () {
        if (this.laneTimer || !this.map || !this.map.laneHeight) return;
        this.laneTimer = setInterval(() => this.renderLanes(), this.laneTickMs);
    },

    stopLaneTimer () {
        clearInterval(this.laneTimer);
        this.laneTimer = null;
    },

    // MagicMirror hides and shows modules (e.g. other pages): no lane updates while hidden
    suspend () {
        this.stopLaneTimer();
    },

    resume () {
        this.startLaneTimer();
        this.renderLanes();
    },

    // Update only the two lanes, like the marker overlay
    renderLanes () {
        for (const name of ["outbound", "inbound"]) {
            const element = document.querySelector(`#${this.identifier} .MMM-WaStateFerry-lane.${name}`);
            if (element) element.innerHTML = this.laneHtml(name);
        }
    },

    // HTML for one lane (see the README, "Route lanes"). The departing terminal is always on the left:
    // outbound runs left to right, inbound right to left. Share 0 is the origin's dock point and 1.0 the
    // arrival's, each laneDockInset px inside its terminal's square.
    laneSquareInset: 24, // terminal square centers, px from each side
    laneDockInset: 28,
    laneHtml (name, now = Date.now()) {
        if (!this.map || this.map.status !== "ready" || !this.map.laneHeight || !this.positions || !this.positions.lanes) return "";
        const lane = this.positions.lanes[name];
        if (!lane) return "";
        const { colors, icons } = this.config.map.markers;
        const escape = text => String(text).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);
        const outbound = name === "outbound";
        const width = this.map.width;
        const left = this.laneSquareInset, right = width - this.laneSquareInset;
        const lineStart = left + 7, lineEnd = right - 7; // the line runs between the squares' edges
        const dockStart = left + this.laneDockInset, dockEnd = right - this.laneDockInset;
        const xAt = share => outbound ? dockStart + share * (dockEnd - dockStart) : dockEnd - share * (dockEnd - dockStart);
        const laneColor = outbound ? colors.toArriving : colors.toDeparting;
        const terminalColor = end => end.kind === "departing" ? colors.departingTerminal : end.kind === "arriving" ? colors.arrivingTerminal : colors.otherTerminal;

        // Each boat's share: crossing boats move on from their fix; arrived ones sit at 1.0, the others at their origin
        const math = typeof WaStateFerryLaneMath !== "undefined" ? WaStateFerryLaneMath : null;
        const boats = (lane.boats || []).map(b => ({
            ...b,
            share: b.state === "arrived" ? 1 : b.state === "crossing" && b.fix && math ? math.shareNow(lane.table, b.fix, now) : 0
        }));
        const moving = boats.filter(b => b.state === "crossing" || b.state === "arrived");
        const lead = moving.length ? Math.max(...moving.map(b => b.share)) : 0;

        const parts = [`<div class="lane-line remaining" style="left: ${lineStart}px; width: ${lineEnd - lineStart}px;"></div>`];
        if (lead > 0) {
            const leadX = lead >= 1 ? (outbound ? lineEnd : lineStart) : xAt(lead);
            const [a, b] = outbound ? [lineStart, leadX] : [leadX, lineEnd];
            parts.push(`<div class="lane-line traveled" style="left: ${a.toFixed(1)}px; width: ${(b - a).toFixed(1)}px; border-color: ${laneColor};"></div>`);
        }

        // Terminals: abbreviation above the square, its time below, both aligned to the outer edge
        const time = t => lane.unavailable ? "<span class=\"na\">N/A</span>"
            : t ? `<span class="${t.actual ? "actual" : "estimated"}">${this.formatTime(t.ms)} <span class="tag">(${t.actual ? "actual" : "estimated"})</span></span>` : "";
        const times = lane.times || {};
        const [leftEnd, rightEnd] = outbound ? [lane.from, lane.to] : [lane.to, lane.from];
        const [leftTime, rightTime] = outbound ? [times.from, times.to] : [times.to, times.from];
        const terminal = (end, side, t) => `<div class="lane-terminal ${side}" style="color: ${terminalColor(end)};">`
            + `<div class="lane-abbr">${escape(end.abbr || "")}</div><i class="fa-solid ${icons.terminal}"></i>`
            + `<div class="lane-time">${time(t)}</div></div>`;
        parts.push(terminal(leftEnd, "left", leftTime), terminal(rightEnd, "right", rightTime));

        // Boats: name above the icon. Crossing: arrow along the lane (the icon points north-east). At a dock: a
        // light anchor; one waiting at its origin gets a small mark showing the way it will go; not here yet: dimmed.
        for (const b of boats) {
            const x = xAt(b.share);
            const waiting = b.state === "docked" || b.state === "notHere";
            if (waiting) {
                parts.push(`<div class="lane-direction ${outbound ? "right" : "left"}${b.state === "notHere" ? " not-here" : ""}" `
                    + `style="left: ${(x + (outbound ? 15 : -15)).toFixed(1)}px;"></div>`);
            }
            const crossing = b.state === "crossing";
            const icon = crossing ? `<i class="fa-solid ${icons.underway}" style="color: ${laneColor}; transform: rotate(${outbound ? 45 : 225}deg);"></i>`
                : `<i class="fa-solid ${icons.docked}"></i>`;
            parts.push(`<div class="lane-boat state-${b.state}" style="left: ${x.toFixed(1)}px;">`
                + `<div class="lane-boat-name">${escape(b.abbr || "")}</div>${icon}</div>`);
        }

        parts.push(`<div class="lane-label">${outbound ? "OUTBOUND" : "INBOUND"}</div>`);
        return parts.join("");
    },

    // HTML for ferry and terminal markers, placed with the same projection the map SVG was drawn with
    markersHtml () {
        if (!this.map || this.map.status !== "ready" || !this.map.view || !this.positions) return "";
        const { west, north, k, scale, width, height } = this.map.view;
        const { colors, icons, size: iconSize, labelSize } = this.config.map.markers;
        const escape = text => String(text).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);
        const place = (lon, lat) => [(lon - west) * k * scale, (north - lat) * scale];
        const visible = ([x, y]) => x >= 0 && x <= width && y >= 0 && y <= height;
        // The label takes the icon's color unless labelColor is given
        const marker = (x, y, cls, color, icon, rotate, label, labelPos, labelColor = null) => `<div class="map-marker ${cls}" `
            + `style="left: ${x.toFixed(1)}px; top: ${y.toFixed(1)}px; color: ${color}; font-size: ${iconSize}px;">`
            + `<i class="fa-solid ${icon}"${rotate === null ? "" : ` style="transform: rotate(${rotate}deg);"`}></i>`
            + `<span class="map-label ${labelPos}" style="font-size: ${labelSize}px;${labelColor ? ` color: ${labelColor};` : ""}">${escape(label)}</span></div>`;

        const parts = [];
        // Terminals: square marker, full name above
        for (const t of this.positions.terminals || []) {
            const xy = place(t.lon, t.lat);
            if (!visible(xy)) continue;
            const color = t.kind === "departing" ? colors.departingTerminal : t.kind === "arriving" ? colors.arrivingTerminal : colors.otherTerminal;
            parts.push(marker(xy[0], xy[1], "map-terminal", color, icons.terminal, null, t.label, "above"));
        }
        // Vessels: arrow rotated to the heading (the icon points north-east, so subtract 45°), anchor at a dock; abbreviation below.
        // A docked boat's dark anchor sits on its terminal's square; its label keeps a light color of its own.
        const vesselColor = { other: colors.otherBoat, docked: colors.dockedBoat, toDeparting: colors.toDeparting, toArriving: colors.toArriving };
        for (const v of this.positions.vessels || []) {
            const xy = place(v.lon, v.lat);
            if (!visible(xy)) continue;
            const docked = v.state === "docked";
            parts.push(marker(xy[0], xy[1], `map-vessel state-${v.state}`, vesselColor[v.state] || colors.otherBoat,
                docked ? icons.docked : icons.underway, docked ? null : Math.round(v.heading - 45), v.label, "below",
                docked ? colors.dockedBoatLabel : null));
        }
        return parts.join("");
    },

    // Register once with the helper, which runs the fetch cycle for every page (weather-module pattern)
    register () {
        // The grouped settings are sent under the helper's own names
        const { route, display, gpio } = this.config;
        const settings = {
            departingTerminalID: route.departingTerminalID,
            arrivingTerminalID: route.arrivingTerminalID,
            apiKey: this.config.apiKeys.wsdot,
            maxSailings: display.maxSailings,
            updateInterval: display.updateInterval,
            manualRefreshCooldown: gpio.buttonCooldown
        };

        // Pass prediction DB settings only if present in config.js (presence enables DB logging)
        const db = this.config.predictionDb || {};
        const dbNames = { user: "predictionDbUser", password: "predictionDbPass", host: "predictionDbHost", database: "predictionDbName", port: "predictionDbPort" };
        Object.entries(dbNames).forEach(([key, name]) => {
            if (key in db) settings[name] = db[key];
        });
        // Likewise GPIO pins (presence turns each part on)
        const gpioNames = { statusLed: "gpioStatusLed", refreshLed: "gpioRefreshLed", buttons: "gpioButtons" };
        Object.entries(gpioNames).forEach(([key, name]) => {
            if (key in gpio) settings[name] = gpio[key];
        });

        this.sendSocketNotification("REGISTER", settings);
    }
});