/* Studio usage plugin — pure view-model helpers for the Usage & Optimizations panel.
 * No DOM, no network, no timers. UMD-ish: attaches window.StudioUsage + module.exports.
 *
 * Honesty rules baked in here:
 *  - Cost is OpenCode's own `cost` field, never a price table. Cache savings are an
 *    *estimated* token count (1:1 cache-read tokens), never dollars.
 *  - `totals.basis === "sessions"` means the stats endpoint failed: steps/prompts/tool calls/
 *    streak are not derivable from session records, so they render "—", never a fake 0.
 *  - A failed source (stats/sessions/optimizations) is surfaced with its real error; an
 *    unavailable or partial view never pretends to be empty.
 *  - The optimizations ledger shows only measured before → after entries; its note is shown
 *    verbatim (capitalised for display) when empty.
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.StudioUsage = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var EMPTY_OPTIMIZATIONS_NOTE = "no measured optimizations recorded yet";
  var WINDOW_OPTIONS = [
    { id: "all", short: "All time", label: "All time" },
    { id: "today", short: "Today", label: "Today (UTC)" },
    { id: "7d", short: "7 days", label: "Last 7 days" },
    { id: "30d", short: "30 days", label: "Last 30 days" },
  ];
  var WINDOW_LABELS = {
    all: "All time",
    today: "Today (UTC)",
    "7d": "Last 7 days",
    "30d": "Last 30 days",
  };
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  // Identity hex colours from the backend map → token keys in /styles.css (--usage-id-*).
  var IDENTITY_COLOURS = {
    "#ff8a4c": "ember",
    "#ff8070": "ember",
    "#c792ea": "violet",
    "#4f8cff": "blue",
    "#3fb6a8": "teal",
    "#e879a6": "rose",
    "#f2a93b": "amber",
    "#86d9ae": "sage",
    "#5fd4f4": "cyan",
    "#9a8f7d": "stone",
    "#b7ac99": "sand",
  };

  var TOKEN_DEFS = [
    { key: "cache_read", label: "Cache read", seg: "cache" },
    { key: "input", label: "Input (uncached)", seg: "input" },
    { key: "cache_write", label: "Cache write", seg: "write" },
    { key: "output", label: "Output", seg: "output" },
    { key: "reasoning", label: "Reasoning", seg: "reasoning" },
  ];

  // --- tiny helpers -------------------------------------------------------
  function num(value) {
    if (typeof value === "number" && isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "" && isFinite(Number(value))) return Number(value);
    return 0;
  }

  function cleanText(value, fallback) {
    var s = value === null || value === undefined ? "" : String(value).replace(/\s+/g, " ").trim();
    return s || (fallback || "");
  }

  function groupInt(n) {
    var s = String(Math.round(Math.abs(n)));
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function trimFloat(n) {
    if (Number.isInteger(n)) return String(n);
    return n.toFixed(3).replace(/\.?0+$/, "");
  }

  function formatNumber(n, signed) {
    var sign = n < 0 ? "−" : signed && n > 0 ? "+" : "";
    var abs = Math.abs(n);
    if (Number.isInteger(abs)) return sign + groupInt(abs);
    if (abs >= 1000) {
      var fixed = abs.toFixed(2);
      var dot = fixed.indexOf(".");
      return sign + groupInt(Number(fixed.slice(0, dot))) + fixed.slice(dot).replace(/0+$/, "").replace(/\.$/, "");
    }
    return sign + trimFloat(abs);
  }

  function signedNumber(n) {
    return formatNumber(n, true);
  }

  function plainNumber(n) {
    return formatNumber(n, false);
  }

  // --- formatting ---------------------------------------------------------
  function fmtCount(value) {
    if (value === null || value === undefined || value === "") return "—";
    if (typeof value !== "number" && typeof value !== "string") return "—";
    var n = Number(value);
    if (!isFinite(n) || n < 0) return "—";
    return groupInt(n);
  }

  function groupDecimal(n, decimals) {
    var fixed = n.toFixed(decimals);
    var parts = fixed.split(".");
    return groupInt(Number(parts[0])) + "." + parts[1];
  }

  function compactUnit(n, divisor, suffix, digits) {
    var s = (n / divisor).toFixed(digits);
    if (s.indexOf(".") !== -1) s = s.replace(/\.?0+$/, "");
    return s + suffix;
  }

  function fmtTokens(value) {
    if (value === null || value === undefined || value === "") return "—";
    var n = Number(value);
    if (!isFinite(n) || n < 0) return "—";
    if (n < 1000) return String(Math.round(n));
    if (n < 10000) return groupInt(n);
    if (n < 1e6) return compactUnit(n, 1e3, "K", 1);
    if (n < 1e9) return compactUnit(n, 1e6, "M", 1);
    if (n < 1e12) return compactUnit(n, 1e9, "B", 2);
    return compactUnit(n, 1e12, "T", 2);
  }

  function fmtCost(value) {
    if (value === null || value === undefined || value === "") return "—";
    var n = Number(value);
    if (!isFinite(n) || n < 0) return "—";
    if (n === 0) return "$0.00";
    if (n < 0.01) return "$" + n.toFixed(4);
    if (n >= 1000) return "$" + groupDecimal(n, 2);
    return "$" + n.toFixed(2);
  }

  function fmtPct(ratio, digits) {
    if (ratio === null || ratio === undefined || ratio === "") return "—";
    var n = Number(ratio);
    if (!isFinite(n)) return "—";
    var d = typeof digits === "number" ? digits : 1;
    return (n * 100).toFixed(d) + "%";
  }

  function parseDay(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || "").trim());
    if (!m) return null;
    var year = Number(m[1]);
    var month = Number(m[2]);
    var day = Number(m[3]);
    if (!(month >= 1 && month <= 12) || !(day >= 1 && day <= 31)) return null;
    return { year: year, month: month, day: day };
  }

  function fmtDay(iso) {
    var p = parseDay(iso);
    if (!p) return "—";
    return MONTHS[p.month - 1] + " " + p.day;
  }

  function fmtDayYear(iso) {
    var p = parseDay(iso);
    if (!p) return "—";
    return MONTHS[p.month - 1] + " " + p.day + ", " + p.year;
  }

  function fmtTimestamp(iso) {
    // Deterministic UTC stamp for aria/title text; the panel uses the shell's locale formatter.
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(iso || "").trim());
    if (!m) return "";
    return m[1] + "-" + m[2] + "-" + m[3] + " " + m[4] + ":" + m[5] + " UTC";
  }

  function windowLabel(id) {
    if (WINDOW_LABELS[id]) return WINDOW_LABELS[id];
    return cleanText(id) || "Window";
  }

  function rangeLabel(win) {
    if (!win || typeof win !== "object") return "";
    var a = parseDay(win.from);
    var b = parseDay(win.to);
    if (!a && !b) return "";
    if (a && b) {
      if (a.year === b.year && a.month === b.month && a.day === b.day) return fmtDayYear(win.from);
      if (a.year === b.year) return fmtDay(win.from) + " – " + fmtDay(win.to) + ", " + b.year;
      return fmtDayYear(win.from) + " – " + fmtDayYear(win.to);
    }
    return fmtDayYear(a ? win.from : win.to);
  }

  // --- identity -----------------------------------------------------------
  function identityColour(colour) {
    var key = cleanText(colour).toLowerCase();
    return IDENTITY_COLOURS[key] || "stone";
  }

  // --- tokens -------------------------------------------------------------
  function rawTokenTotal(tokens) {
    var t = tokens && typeof tokens === "object" ? tokens : {};
    if (typeof t.total === "number" && isFinite(t.total)) return Math.max(0, t.total);
    var sum = 0;
    for (var i = 0; i < TOKEN_DEFS.length; i++) sum += Math.max(0, num(t[TOKEN_DEFS[i].key]));
    return sum;
  }

  function tokenRows(tokens) {
    var t = tokens && typeof tokens === "object" ? tokens : {};
    var total = rawTokenTotal(t);
    return TOKEN_DEFS.map(function (def) {
      var value = Math.max(0, num(t[def.key]));
      var share = total > 0 ? value / total : 0;
      return {
        key: def.key,
        label: def.label,
        seg: def.seg,
        value: value,
        display: fmtTokens(value),
        share: share,
        shareLabel: total > 0 ? fmtPct(share) : "—",
      };
    });
  }

  function tokenSegments(tokens, width) {
    var W = typeof width === "number" && width > 0 ? width : 100;
    var rows = tokenRows(tokens).filter(function (row) { return row.value > 0; });
    if (!rows.length) return { width: W, rects: [] };
    var raw = rows.map(function (row) { return row.share * W; });
    // Keep tiny segments visible (min 0.7 user units), then rescale to the full width.
    var bumped = raw.map(function (w) { return Math.max(w, 0.7); });
    var sum = bumped.reduce(function (acc, w) { return acc + w; }, 0);
    var scale = sum > 0 ? W / sum : 1;
    var x = 0;
    var rects = rows.map(function (row, i) {
      var w = i === rows.length - 1 ? Math.max(0, W - x) : bumped[i] * scale;
      var rect = { key: row.key, label: row.label, seg: row.seg, x: x, w: w, display: row.display, shareLabel: row.shareLabel };
      x += w;
      return rect;
    });
    return { width: W, rects: rects };
  }

  function donutArc(ratio, radius) {
    var r = typeof radius === "number" && radius > 0 ? radius : 34;
    var c = 2 * Math.PI * r;
    var clamped = Math.max(0, Math.min(1, num(ratio)));
    var filled = c * clamped;
    return {
      radius: r,
      circumference: c,
      filled: filled,
      rest: c - filled,
      dashArray: filled.toFixed(2) + " " + (c - filled).toFixed(2),
    };
  }

  function cacheView(payload) {
    var p = payload && typeof payload === "object" ? payload : {};
    var c = p.cache && typeof p.cache === "object" ? p.cache : {};
    var hit = num(c.hit_ratio);
    var active = num(c.cache_read) > 0 || num(c.cache_write) > 0 || hit > 0;
    return {
      hitRatio: hit,
      hitLabel: fmtPct(hit),
      shareLabel: fmtPct(c.cache_read_share),
      estimatedSavedLabel: fmtTokens(c.estimated_input_saved_tokens) + " tokens",
      cacheReadLabel: fmtTokens(c.cache_read),
      cacheWriteLabel: fmtTokens(c.cache_write),
      uncachedLabel: fmtTokens(c.input_uncached),
      arc: donutArc(hit, 34),
      active: active,
      emptyNote: active ? "" : "No cache activity recorded in this window yet.",
    };
  }

  // --- series -------------------------------------------------------------
  function seriesGeometry(series, opts) {
    var o = opts && typeof opts === "object" ? opts : {};
    var W = typeof o.width === "number" && o.width > 0 ? o.width : 640;
    var H = typeof o.height === "number" && o.height > 0 ? o.height : 72;
    var padY = 6;
    var list = [];
    (Array.isArray(series) ? series : []).forEach(function (item) {
      if (!item || typeof item.date !== "string") return;
      var day = parseDay(item.date);
      if (!day) return;
      list.push({ date: item.date.slice(0, 10), steps: Math.max(0, Math.round(num(item.steps))) });
    });
    if (!list.length) return null;
    list.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    var max = 0;
    var total = 0;
    var peak = null;
    list.forEach(function (p) {
      total += p.steps;
      if (p.steps > max) { max = p.steps; peak = p; }
      else if (p.steps === max && !peak) peak = p;
    });
    var n = list.length;
    var usable = H - padY * 2;
    var coords = list.map(function (p, i) {
      var x = n === 1 ? W / 2 : (i / (n - 1)) * W;
      var ratio = max > 0 ? p.steps / max : 0;
      var y = H - padY - ratio * usable;
      return { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100, date: p.date, steps: p.steps };
    });
    var line;
    if (n === 1) {
      var flat = coords[0].y;
      line = "M0 " + flat + " L" + W + " " + flat;
    } else {
      line = "M" + coords.map(function (c) { return c.x + " " + c.y; }).join(" L");
    }
    var firstX = n === 1 ? 0 : coords[0].x;
    var lastX = n === 1 ? W : coords[n - 1].x;
    var area = line + " L" + lastX + " " + H + " L" + firstX + " " + H + " Z";
    return {
      points: coords,
      line: line,
      area: area,
      width: W,
      height: H,
      max: max,
      total: total,
      days: n,
      firstDate: list[0].date,
      lastDate: list[n - 1].date,
      peak: peak ? { date: peak.date, steps: peak.steps } : null,
      single: n === 1,
    };
  }

  function seriesAria(geom) {
    if (!geom) return "No daily activity available";
    var days = geom.days + (geom.days === 1 ? " day" : " days");
    var peak = geom.peak ? "peak " + fmtCount(geom.peak.steps) + " on " + fmtDayYear(geom.peak.date) : "no steps";
    return days + ", " + peak + ", total " + fmtCount(geom.total) + " steps";
  }

  // --- rollups ------------------------------------------------------------
  function barRatio(value, max) {
    var v = num(value);
    var m = num(max);
    if (!(m > 0) || v <= 0) return 0;
    return Math.max(0, Math.min(1, v / m));
  }

  function withBarRatios(rows) {
    var maxCost = 0;
    var maxTokens = 0;
    rows.forEach(function (row) {
      maxCost = Math.max(maxCost, num(row.cost));
      maxTokens = Math.max(maxTokens, num(row.tokensTotal));
    });
    rows.forEach(function (row) {
      row.ratio = maxCost > 0 ? barRatio(row.cost, maxCost) : barRatio(row.tokensTotal, maxTokens);
    });
    return rows;
  }

  function tokenTotal(tokens) {
    return rawTokenTotal(tokens);
  }

  function agentRows(list) {
    var rows = (Array.isArray(list) ? list : []).filter(function (a) { return a && typeof a === "object"; }).map(function (a) {
      var name = cleanText(a.name, a.agent ? String(a.agent) : "unknown");
      var role = cleanText(a.role, "");
      var sessionsLabel = fmtCount(a.sessions) + (num(a.sessions) === 1 ? " session" : " sessions");
      return {
        key: cleanText(a.agent, name),
        name: name,
        role: role,
        icon: cleanText(a.icon, "bot"),
        colour: identityColour(a.colour),
        sessions: num(a.sessions),
        sessionsLabel: sessionsLabel,
        cost: num(a.cost),
        costLabel: fmtCost(a.cost),
        tokensTotal: tokenTotal(a.tokens),
        tokensLabel: fmtTokens(tokenTotal(a.tokens)),
        sub: [role || "agent", sessionsLabel].join(" · "),
      };
    });
    return withBarRatios(rows);
  }

  function projectRows(list) {
    var rows = (Array.isArray(list) ? list : []).filter(function (p) { return p && typeof p === "object"; }).map(function (p) {
      var matched = p.matched === true;
      var sessionsLabel = fmtCount(p.sessions) + (num(p.sessions) === 1 ? " session" : " sessions");
      return {
        key: cleanText(p.project, "unassigned"),
        label: cleanText(p.label, matched ? cleanText(p.project, "Project") : "Unassigned"),
        matched: matched,
        icon: "tag",
        colour: matched ? "amber" : "stone",
        sessions: num(p.sessions),
        sessionsLabel: sessionsLabel,
        cost: num(p.cost),
        costLabel: fmtCost(p.cost),
        tokensTotal: tokenTotal(p.tokens),
        tokensLabel: fmtTokens(tokenTotal(p.tokens)),
        sub: (matched ? "matched project" : "unassigned") + " · " + sessionsLabel,
      };
    });
    return withBarRatios(rows);
  }

  function taskRows(list) {
    var rows = (Array.isArray(list) ? list : []).filter(function (t) { return t && typeof t === "object"; }).map(function (t) {
      var title = cleanText(t.title, "");
      var projectLabel = cleanText(t.project_label, "Unassigned");
      return {
        key: cleanText(t.task_id, "task"),
        taskId: cleanText(t.task_id, "task"),
        title: title,
        projectLabel: projectLabel,
        icon: "gavel",
        colour: "sand",
        sessions: num(t.sessions),
        sessionsLabel: fmtCount(t.sessions) + (num(t.sessions) === 1 ? " session" : " sessions"),
        cost: num(t.cost),
        costLabel: fmtCost(t.cost),
        tokensTotal: tokenTotal(t.tokens),
        tokensLabel: fmtTokens(tokenTotal(t.tokens)),
        subLine: [title, projectLabel, fmtCount(t.sessions) + (num(t.sessions) === 1 ? " session" : " sessions")].filter(Boolean).join(" · "),
      };
    });
    return withBarRatios(rows);
  }

  function sessionTitle(item) {
    var title = cleanText(item && item.title, "");
    return title || "Untitled session";
  }

  function sessionRows(list) {
    return (Array.isArray(list) ? list : []).filter(function (s) { return s && typeof s === "object"; }).map(function (s, i) {
      var name = cleanText(s.name, s.agent ? String(s.agent) : "unknown");
      return {
        key: cleanText(s.id, "session-" + (i + 1)),
        rank: i + 1,
        title: sessionTitle(s),
        hasTitle: Boolean(cleanText(s.title, "")),
        agent: cleanText(s.agent, ""),
        name: name,
        role: cleanText(s.role, ""),
        icon: cleanText(s.icon, "bot"),
        colour: identityColour(s.colour),
        projectLabel: cleanText(s.project_label, "Unassigned"),
        taskId: cleanText(s.task_id, ""),
        updatedAt: s.updated_at || null,
        cost: num(s.cost),
        costLabel: fmtCost(s.cost),
        tokensLabel: fmtTokens(tokenTotal(s.tokens)),
      };
    });
  }

  // --- optimizations ledger -----------------------------------------------
  function optValue(value) {
    if (typeof value === "number" && isFinite(value)) return plainNumber(value);
    if (typeof value === "string" && value.trim()) return value.replace(/\s+/g, " ").trim();
    return "—";
  }

  function optimizationDelta(entry) {
    var e = entry && typeof entry === "object" ? entry : {};
    var unit = cleanText(e.unit, "");
    var text = null;
    if (typeof e.delta === "number" && isFinite(e.delta)) text = signedNumber(e.delta);
    else if (typeof e.delta === "string" && e.delta.trim()) text = e.delta.replace(/\s+/g, " ").trim();
    else if (typeof e.before === "number" && typeof e.after === "number" && isFinite(e.before) && isFinite(e.after)) text = signedNumber(e.after - e.before);
    if (text === null) return { text: "—", raw: "—", unit: unit };
    return { text: unit ? text + " " + unit : text, raw: text, unit: unit };
  }

  function optimizationsModel(payload) {
    var p = payload && typeof payload === "object" ? payload : {};
    var opt = p.optimizations && typeof p.optimizations === "object" ? p.optimizations : {};
    var src = p.sources && typeof p.sources === "object" && p.sources.optimizations && typeof p.sources.optimizations === "object" ? p.sources.optimizations : null;
    var sourceFailed = Boolean(src && src.ok === false);
    var entries = Array.isArray(opt.entries) ? opt.entries.filter(function (e) { return e && typeof e === "object"; }) : [];
    var rows = entries.map(function (e, i) {
      var delta = optimizationDelta(e);
      return {
        key: cleanText(e.id, "opt-" + (i + 1)),
        title: cleanText(e.title, "Untitled optimization"),
        changed: cleanText(e.changed, ""),
        metric: cleanText(e.metric, ""),
        before: optValue(e.before),
        after: optValue(e.after),
        delta: delta.text,
        unit: cleanText(e.unit, ""),
        date: cleanText(e.date, ""),
        receipt: cleanText(e.receipt, ""),
      };
    });
    var note = cleanText(opt.note, "");
    var displayNote = note ? note.charAt(0).toUpperCase() + note.slice(1) : "No measured optimizations recorded yet";
    return {
      updatedAt: opt.updated_at || null,
      rows: rows,
      empty: rows.length === 0,
      note: note,
      emptyNote: displayNote,
      sourceFailed: sourceFailed,
      error: sourceFailed ? (cleanText(src.error, "optimizations ledger unavailable")) : "",
      present: Boolean(src && src.present),
    };
  }

  // --- source health ------------------------------------------------------
  function sourceIssues(sources) {
    var src = sources && typeof sources === "object" ? sources : {};
    var issues = [];
    var stats = src.stats && typeof src.stats === "object" ? src.stats : null;
    if (stats && stats.ok === false) {
      issues.push({ key: "stats", label: "Session stats", error: cleanText(stats.error, "unavailable") });
    }
    var sess = src.sessions && typeof src.sessions === "object" ? src.sessions : null;
    if (sess && sess.ok === false) {
      var sessErr = cleanText(sess.error, "unavailable");
      if (sess.partial === true) {
        var returned = num(sess.returned);
        sessErr = "partial — " + sessErr + (returned > 0 ? "; " + fmtCount(returned) + " session records returned" : "");
      }
      issues.push({ key: "sessions", label: "Session list", error: sessErr });
    }
    var opt = src.optimizations && typeof src.optimizations === "object" ? src.optimizations : null;
    if (opt && opt.ok === false) {
      issues.push({ key: "optimizations", label: "Optimizations ledger", error: cleanText(opt.error, "unavailable") });
    }
    return issues;
  }

  // --- totals view --------------------------------------------------------
  function totalsView(totals, available, basis) {
    var t = totals && typeof totals === "object" ? totals : {};
    var tk = t.tokens && typeof t.tokens === "object" ? t.tokens : {};
    var tools = t.tool_calls && typeof t.tool_calls === "object" ? t.tool_calls : {};
    var statsBasis = basis === "stats";
    var toolTotal = num(tools.total);
    var toolFailed = num(tools.failed);
    var subagents = num(t.subagents);
    return {
      costLabel: available ? fmtCost(t.cost) : "—",
      costTitle: available ? "OpenCode cost: $" + num(t.cost).toFixed(4) : "",
      tokensLabel: available ? fmtTokens(rawTokenTotal(tk)) : "—",
      tokensTitle: available ? fmtCount(rawTokenTotal(tk)) + (rawTokenTotal(tk) === 1 ? " token total" : " tokens total") : "",
      tokensSub: available ? fmtTokens(tk.total_input) + " input incl. cache" : "",
      sessionsLabel: available ? fmtCount(t.sessions) : "—",
      sessionsSub: available ? (subagents > 0 ? "+" + fmtCount(subagents) + " subagents" : "no subagents") : "",
      sessionsTitle: available ? fmtCount(t.sessions) + " sessions · " + fmtCount(subagents) + " subagents" : "",
      stepsLabel: available ? (statsBasis ? fmtCount(t.steps) : "—") : "—",
      stepsSub: !available ? "" : statsBasis ? fmtCount(t.prompts) + " prompts" : "not derivable from session records",
      stepsTitle: statsBasis ? fmtCount(t.prompts) + " prompts" : "",
      toolCallsLabel: available ? (statsBasis ? fmtCount(tools.total) : "—") : "—",
      toolCallsOkLabel: fmtCount(tools.succeeded),
      toolCallsFailedLabel: fmtCount(toolFailed),
      toolCallsUnfinished: num(tools.unfinished),
      toolCallsFailedRate: statsBasis && toolTotal > 0 ? fmtPct(toolFailed / toolTotal) : "",
      toolCallsSub: !available ? "" : statsBasis ? "" : "not derivable from session records",
      toolCallsTitle: statsBasis
        ? fmtCount(tools.succeeded) + " succeeded · " + fmtCount(toolFailed) + " failed" +
          (toolTotal > 0 ? " (" + fmtPct(toolFailed / toolTotal) + ")" : "") +
          " · " + fmtCount(tools.unfinished) + " unfinished"
        : "",
      costSub: !available ? "" : statsBasis ? "OpenCode cost field" : "from session records",
      activeDaysLabel: available ? fmtCount(t.active_days) : "—",
      activeDaysSub: available ? (statsBasis ? (num(t.streak) > 0 ? fmtCount(t.streak) + "-day streak" : "no active streak") : "days with session records") : "",
      statsBasis: statsBasis,
      basis: basis || "none",
    };
  }

  // --- full payload view model -------------------------------------------
  function describePayload(payload) {
    var p = payload && typeof payload === "object" ? payload : {};
    var available = p.available === true && p.ok !== false;
    var stale = p.stale === true;
    var rawStatus = typeof p.status === "string" ? p.status : (available ? "ok" : "unavailable");
    var issues = sourceIssues(p.sources);
    var state;
    var stateLabel;
    var stateTone;
    if (!available && stale) { state = "stale"; stateLabel = "Last known"; stateTone = "warn"; }
    else if (!available) { state = "unavailable"; stateLabel = "Unavailable"; stateTone = "bad"; }
    else if (rawStatus === "degraded" || issues.length) { state = "degraded"; stateLabel = "Degraded"; stateTone = "warn"; }
    else { state = "ok"; stateLabel = "Live"; stateTone = "ok"; }

    var totals = p.totals && typeof p.totals === "object" ? p.totals : {};
    var rawBasis = typeof totals.basis === "string" ? totals.basis : "";
    var basis = rawBasis === "stats" || rawBasis === "sessions" ? rawBasis : (available ? "unknown" : "none");
    var statsFailed = Boolean(p.sources && p.sources.stats && p.sources.stats.ok === false);
    var sessSrc = p.sources && typeof p.sources === "object" && p.sources.sessions && typeof p.sources.sessions === "object" ? p.sources.sessions : null;
    var rollupsError = sessSrc && sessSrc.ok === false ? cleanText(sessSrc.error, "session list unavailable") : "";
    // A last-known snapshot keeps its saved rollups even though the live session list failed.
    var hasSavedRollups = [p.by_agent, p.by_project, p.by_task, p.top_sessions].some(function (list) {
      return Array.isArray(list) && list.length > 0;
    });
    var rollupsAvailable = !(sessSrc && sessSrc.ok === false && !(num(sessSrc.returned) > 0)) || hasSavedRollups;
    var rollupsPartial = "";
    if (rollupsAvailable && sessSrc && (sessSrc.partial === true || (sessSrc.ok === false && num(sessSrc.returned) > 0))) {
      rollupsPartial = cleanText(sessSrc.error, "some pages failed") +
        (num(sessSrc.returned) > 0 ? " · " + fmtCount(sessSrc.returned) + " session records returned" : "");
    }
    var basisNote = basis === "sessions"
      ? "Totals summed from session records — the session stats endpoint didn't answer, so steps, prompts, tool calls and streak aren't shown."
      : "";
    var win = p.window && typeof p.window === "object" ? p.window : {};
    var tokens = totals.tokens && typeof totals.tokens === "object" ? totals.tokens : {};
    var segments = tokenSegments(tokens, 100);
    var series = seriesGeometry(p.series);
    var empty = available && num(totals.sessions) === 0 && rawTokenTotal(tokens) === 0 && num(totals.cost) === 0;
    // Last-known (stale) snapshots still carry real saved numbers; only a fresh unavailable
    // payload has nothing to show (and the panel renders its unavailable card instead).
    var showNumbers = available || (stale && !empty);

    return {
      state: state,
      stateLabel: stateLabel,
      stateTone: stateTone,
      available: available,
      stale: stale,
      rawStatus: rawStatus,
      error: cleanText(p.error, ""),
      generatedAt: p.generated_at || null,
      lastSuccessAt: p.last_success_at || null,
      ttlSeconds: num(p.ttl_seconds),
      windowId: cleanText(win.id, "all"),
      windowLabel: cleanText(win.label, windowLabel(win.id)),
      rangeLabel: rangeLabel(win),
      window: win,
      issues: issues,
      basis: basis,
      basisNote: basisNote,
      statsFailed: statsFailed,
      rollupsAvailable: rollupsAvailable,
      rollupsError: rollupsError,
      rollupsPartial: rollupsPartial,
      empty: empty,
      totals: totalsView(totals, showNumbers, basis),
      tokenRows: tokenRows(tokens),
      tokenSegments: segments,
      tokenTotalLabel: showNumbers ? fmtTokens(rawTokenTotal(tokens)) : "—",
      tokenTotalExact: fmtCount(rawTokenTotal(tokens)) + " tokens",
      tokenInputLabel: showNumbers ? fmtTokens(tokens.total_input) : "—",
      tokenCompositionAria: tokenRows(tokens).filter(function (r) { return r.value > 0; }).map(function (r) { return r.label + " " + r.shareLabel; }).join(", "),
      cache: cacheView(p),
      series: series,
      seriesAria: seriesAria(series),
      seriesEmptyNote: statsFailed
        ? "Steps per day need the session stats endpoint — unavailable in this partial view."
        : "No daily activity recorded in this window yet.",
      agents: agentRows(p.by_agent),
      projects: projectRows(p.by_project),
      tasks: taskRows(p.by_task),
      sessions: sessionRows(p.top_sessions),
      optimizations: optimizationsModel(p),
    };
  }

  return {
    EMPTY_OPTIMIZATIONS_NOTE: EMPTY_OPTIMIZATIONS_NOTE,
    WINDOW_OPTIONS: WINDOW_OPTIONS,
    WINDOW_LABELS: WINDOW_LABELS,
    fmtCount: fmtCount,
    fmtTokens: fmtTokens,
    fmtCost: fmtCost,
    fmtPct: fmtPct,
    fmtDay: fmtDay,
    fmtDayYear: fmtDayYear,
    fmtTimestamp: fmtTimestamp,
    windowLabel: windowLabel,
    rangeLabel: rangeLabel,
    identityColour: identityColour,
    tokenRows: tokenRows,
    tokenSegments: tokenSegments,
    rawTokenTotal: rawTokenTotal,
    donutArc: donutArc,
    cacheView: cacheView,
    seriesGeometry: seriesGeometry,
    seriesAria: seriesAria,
    barRatio: barRatio,
    withBarRatios: withBarRatios,
    agentRows: agentRows,
    projectRows: projectRows,
    taskRows: taskRows,
    sessionRows: sessionRows,
    sessionTitle: sessionTitle,
    optValue: optValue,
    optimizationDelta: optimizationDelta,
    optimizationsModel: optimizationsModel,
    sourceIssues: sourceIssues,
    totalsView: totalsView,
    describePayload: describePayload,
  };
});
