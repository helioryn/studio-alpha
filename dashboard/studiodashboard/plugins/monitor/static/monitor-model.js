/* Monitor — pure formatting, state and sparkline helpers for the Monitor panel.
 * No DOM, no network, no timers. UMD-ish: attaches root.DashboardMonitor + module.exports.
 * Honest by default: missing/unavailable values render as "—" / "not measured", never invented. */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.DashboardMonitor = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var STATES = {
    good: { glyph: "✓", label: "Good", tone: "good" },
    warn: { glyph: "!", label: "Warning", tone: "warn" },
    bad: { glyph: "✕", label: "Issue", tone: "bad" },
    unavailable: { glyph: "○", label: "Unavailable", tone: "neutral" },
  };
  var OVERALL = {
    good: { glyph: "✓", label: "All good", tone: "good" },
    warn: { glyph: "!", label: "Needs attention", tone: "warn" },
    bad: { glyph: "✕", label: "Issue detected", tone: "bad" },
    unavailable: { glyph: "○", label: "Unavailable", tone: "neutral" },
  };
  var MISSING = "—";

  function stateMeta(state) {
    return STATES[state] || STATES.unavailable;
  }

  function overallMeta(state) {
    return OVERALL[state] || OVERALL.unavailable;
  }

  function finite(value) {
    if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
    var n = Number(value);
    return isFinite(n) ? n : null;
  }

  function groupInt(n) {
    var s = String(Math.round(Math.abs(n)));
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function fmtCount(value) {
    var n = finite(value);
    if (n === null || n < 0) return MISSING;
    return groupInt(n);
  }

  function fmtNumber(value, digits) {
    var n = finite(value);
    if (n === null) return MISSING;
    var d = typeof digits === "number" && digits >= 0 ? digits : 1;
    var s = n.toFixed(d);
    if (s.indexOf(".") !== -1) s = s.replace(/0+$/, "").replace(/\.$/, "");
    return s;
  }

  function fmtPercent(value, digits) {
    var n = finite(value);
    if (n === null) return MISSING;
    var d = typeof digits === "number" && digits >= 0 ? digits : 1;
    return n.toFixed(d) + "%";
  }

  function fmtBytes(value, digits) {
    var n = finite(value);
    if (n === null) return MISSING;
    var sign = n < 0 ? "−" : "";
    var abs = Math.abs(n);
    if (abs < 1024) return sign + Math.round(abs) + " B";
    var units = ["KB", "MB", "GB", "TB", "PB"];
    var v = abs / 1024;
    var i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    var d = typeof digits === "number" && digits >= 0 ? digits : 1;
    var s = v.toFixed(d);
    if (s.indexOf(".") !== -1) s = s.replace(/0+$/, "").replace(/\.$/, "");
    return sign + s + " " + units[i];
  }

  function fmtDuration(seconds) {
    var n = finite(seconds);
    if (n === null || n < 0) return MISSING;
    var s = Math.round(n);
    if (s < 60) return s + "s";
    var m = Math.floor(s / 60);
    if (m < 60) return m + "m";
    var h = Math.floor(m / 60);
    var rm = m % 60;
    if (h < 24) return rm ? h + "h " + rm + "m" : h + "h";
    var d = Math.floor(h / 24);
    var rh = h % 24;
    return rh ? d + "d " + rh + "h" : d + "d";
  }

  function fmtAge(seconds) {
    var n = finite(seconds);
    if (n === null || n < 0) return MISSING;
    return fmtDuration(n) + " ago";
  }

  function fmtClock(iso) {
    var s = String(iso || "").trim();
    var m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2})?Z?$/.exec(s);
    if (!m) return MISSING;
    return m[2] + " UTC";
  }

  function fmtDateTime(iso) {
    var s = String(iso || "").trim();
    var m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2})?Z?$/.exec(s);
    if (!m) return MISSING;
    return m[1] + " " + m[2] + " UTC";
  }

  function historyValues(history, key) {
    var out = [];
    (Array.isArray(history) ? history : []).forEach(function (sample) {
      if (!sample || typeof sample !== "object") return;
      out.push(finite(sample[key]));
    });
    return out;
  }

  function sparkGeometry(values, opts) {
    var o = opts && typeof opts === "object" ? opts : {};
    var W = typeof o.width === "number" && o.width > 0 ? o.width : 120;
    var H = typeof o.height === "number" && o.height > 0 ? o.height : 32;
    var pad = typeof o.pad === "number" && o.pad >= 0 ? o.pad : 3;
    var list = [];
    (Array.isArray(values) ? values : []).forEach(function (v) {
      var n = finite(v);
      if (n !== null) list.push(n);
    });
    if (list.length < 2) return null;
    var min = list[0];
    var max = list[0];
    list.forEach(function (v) { if (v < min) min = v; if (v > max) max = v; });
    if (max === min) {
      var bump = Math.max(Math.abs(max) * 0.05, 1);
      min -= bump;
      max += bump;
    }
    var span = max - min;
    var innerW = W - pad * 2;
    var innerH = H - pad * 2;
    var points = list.map(function (v, i) {
      var x = pad + (innerW * i) / (list.length - 1);
      var y = pad + innerH * (1 - (v - min) / span);
      return { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100, value: v };
    });
    var linePath = points.map(function (p, i) {
      return (i === 0 ? "M" : "L") + p.x.toFixed(2) + " " + p.y.toFixed(2);
    }).join(" ");
    var areaPath = linePath + " L" + points[points.length - 1].x.toFixed(2) + " " + (H - pad).toFixed(2) +
      " L" + points[0].x.toFixed(2) + " " + (H - pad).toFixed(2) + " Z";
    return {
      width: W, height: H, min: min, max: max, count: list.length,
      points: points, linePath: linePath, areaPath: areaPath, last: list[list.length - 1],
    };
  }

  function sparkAria(label, values, formatter) {
    var name = String(label || "Metric");
    var fmt = typeof formatter === "function" ? formatter : function (v) { return fmtNumber(v, 2); };
    var list = (Array.isArray(values) ? values : []).map(finite).filter(function (v) { return v !== null; });
    if (list.length < 2) return name + " trend: not enough samples yet.";
    var min = Math.min.apply(null, list);
    var max = Math.max.apply(null, list);
    return name + " trend over " + list.length + " samples, latest " + fmt(list[list.length - 1]) +
      ", range " + fmt(min) + " to " + fmt(max) + ".";
  }

  function statusList(payload) {
    var sections = payload && payload.sections && typeof payload.sections === "object" ? payload.sections : {};
    var keys = ["services", "server", "agents", "records", "surfaces"];
    return keys.map(function (key) {
      var section = sections[key] && typeof sections[key] === "object" ? sections[key] : { status: "unavailable" };
      return { key: key, status: section.status || "unavailable", section: section };
    });
  }

  function overallState(payload) {
    if (!payload || typeof payload !== "object") return "unavailable";
    if (payload.sections && typeof payload.sections === "object") {
      var states = statusList(payload).map(function (item) { return item.status; });
      if (states.indexOf("bad") !== -1) return "bad";
      if (states.indexOf("warn") !== -1) return "warn";
      if (states.indexOf("good") !== -1) return "good";
      return "unavailable";
    }
    return payload.status || "unavailable";
  }

  return {
    STATES: STATES,
    OVERALL: OVERALL,
    MISSING: MISSING,
    stateMeta: stateMeta,
    overallMeta: overallMeta,
    fmtCount: fmtCount,
    fmtNumber: fmtNumber,
    fmtPercent: fmtPercent,
    fmtBytes: fmtBytes,
    fmtDuration: fmtDuration,
    fmtAge: fmtAge,
    fmtClock: fmtClock,
    fmtDateTime: fmtDateTime,
    historyValues: historyValues,
    sparkGeometry: sparkGeometry,
    sparkAria: sparkAria,
    statusList: statusList,
    overallState: overallState,
  };
});
