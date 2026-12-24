// Pure JS tests for the Usage & Optimizations view model (formatting, series, rollups, ledger, states).
// Loads usage-model.js as source (same portable pattern as floor-tasks.test.mjs; no require/import).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const modelPath = new URL("../../studiodashboard/plugins/usage/static/usage-model.js", import.meta.url);
const modelSource = fs.readFileSync(modelPath, "utf8");
const moduleShim = { exports: {} };
const fakeGlobal = {};
const loadModel = new Function(
  "module",
  "exports",
  "globalThis",
  modelSource + "\nreturn module.exports;"
);
const U = loadModel(moduleShim, moduleShim.exports, fakeGlobal);
assert.equal(typeof U.describePayload, "function");
assert.equal(typeof fakeGlobal.StudioUsage.describePayload, "function");

function tokens(overrides = {}) {
  const base = {
    input: 302160636,
    output: 27618059,
    reasoning: 23136213,
    cache_read: 12266581324,
    cache_write: 29556543,
    total_input: 12598298503,
    total: 12649052775,
  };
  return Object.assign(base, overrides);
}

function payload(overrides = {}) {
  const base = {
    ok: true,
    available: true,
    status: "ok",
    error: null,
    generated_at: "2026-12-24T07:33:44Z",
    stale: false,
    last_success_at: "2026-12-24T07:33:44Z",
    ttl_seconds: 60,
    window: {
      id: "all",
      label: "All time",
      is_all: true,
      from: "2026-05-20T19:57:37Z",
      to: "2026-12-24T07:33:44Z",
      from_ms: 1779307057776,
      to_ms: 1798097624368,
    },
    sources: {
      stats: { ok: true, error: null },
      sessions: { ok: true, error: null, pages: 4, returned: 1032, partial: false },
      optimizations: { ok: true, present: false, error: null },
    },
    totals: {
      tokens: tokens(),
      cost: 152.4664,
      sessions: 344,
      subagents: 687,
      prompts: 5311,
      steps: 59986,
      tool_calls: { total: 82886, succeeded: 81239, failed: 1645, unfinished: 2 },
      active_days: 78,
      streak: 16,
      basis: "stats",
    },
    cache: {
      hit_ratio: 0.976,
      cache_read_share: 0.9698,
      cache_read: 12266581324,
      cache_write: 29556543,
      input_uncached: 302160636,
      estimated_input_saved_tokens: 12266581324,
    },
    by_agent: [
      { agent: "studio", name: "Ember", role: "Studio Master", icon: "flame", colour: "#ff8a4c", sessions: 120, cost: 120.5, tokens: tokens({ total: 1000000000 }) },
      { agent: "engineer", name: "Engineer", role: "Engineer", icon: "wrench", colour: "#4f8cff", sessions: 78, cost: 6.9, tokens: tokens() },
    ],
    by_project: [
      { project: "demo", label: "Demo", matched: true, sessions: 98, cost: 8.85, tokens: tokens({ total: 2000000000 }) },
      { project: null, label: "Unassigned", matched: false, sessions: 4, cost: 0.01, tokens: tokens({ total: 1200 }) },
    ],
    by_task: [
      { task_id: "T-20261224-101", title: "Usage & Optimizations: token usage panel", project: "studio-dash", project_label: "Studio Dashboard", sessions: 3, cost: 0.12, tokens: tokens({ total: 4000000 }) },
    ],
    top_sessions: [
      { id: "ses_a", title: "T-101 Usage plugin backend", agent: "engineer", name: "Engineer", role: "Engineer", icon: "wrench", colour: "#4f8cff", project: "studio-dash", project_label: "Studio Dashboard", task_id: "T-20261224-101", cost: 0.0143, tokens: tokens({ total: 500000 }), created_at: "2026-12-24T07:31:00Z", updated_at: "2026-12-24T07:33:00Z" },
      { id: "ses_b", title: null, agent: "studio", name: "Ember", role: "Studio Master", icon: "flame", colour: "#ff8a4c", project: null, project_label: "Unassigned", task_id: null, cost: 0.0, tokens: tokens({ total: 0 }), created_at: null, updated_at: null },
    ],
    series: [
      { date: "2026-12-23", steps: 2193 },
      { date: "2026-12-24", steps: 2965 },
      { date: "2026-12-22", steps: 800 },
    ],
    optimizations: { updated_at: null, entries: [], note: "no measured optimizations recorded yet" },
  };
  const out = Object.assign({}, base, overrides);
  if (overrides.totals) out.totals = Object.assign({}, base.totals, overrides.totals);
  if (overrides.sources) out.sources = Object.assign({}, base.sources, overrides.sources);
  if (overrides.cache) out.cache = Object.assign({}, base.cache, overrides.cache);
  return out;
}

function optEntry(overrides = {}) {
  return Object.assign(
    {
      id: "opt-20261224-floor-ttl",
      title: "Floor snapshot cache TTL 1s→30s",
      changed: "Floor collection cadence: 1 s live polling → 30 s snapshot reconcile",
      metric: "polls per minute",
      before: 60,
      after: 2,
      delta: -58,
      unit: "polls/min",
      date: "2026-12-23",
      receipt: "a1b2c3d (T-20261224-001)",
    },
    overrides
  );
}

test("fmtTokens compacts large token counts and never invents a value", () => {
  assert.equal(U.fmtTokens(0), "0");
  assert.equal(U.fmtTokens(999), "999");
  assert.equal(U.fmtTokens(5311), "5,311");
  assert.equal(U.fmtTokens(9999), "9,999");
  assert.equal(U.fmtTokens(10000), "10K");
  assert.equal(U.fmtTokens(74500), "74.5K");
  assert.equal(U.fmtTokens(302160636), "302.2M");
  assert.equal(U.fmtTokens(27618059), "27.6M");
  assert.equal(U.fmtTokens(500000), "500K");
  assert.equal(U.fmtTokens(1000000), "1M");
  assert.equal(U.fmtTokens(12266581324), "12.27B");
  assert.equal(U.fmtTokens(12649052775), "12.65B");
  assert.equal(U.fmtTokens(1264905277500), "1.26T");
  assert.equal(U.fmtTokens(null), "—");
  assert.equal(U.fmtTokens(undefined), "—");
  assert.equal(U.fmtTokens(-5), "—");
  assert.equal(U.fmtTokens("abc"), "—");
});

test("fmtCost formats USD from the OpenCode cost field only", () => {
  assert.equal(U.fmtCost(0), "$0.00");
  assert.equal(U.fmtCost(0.0043), "$0.0043");
  assert.equal(U.fmtCost(0.0143), "$0.01");
  assert.equal(U.fmtCost(0.5), "$0.50");
  assert.equal(U.fmtCost(1.9), "$1.90");
  assert.equal(U.fmtCost(152.4664), "$152.47");
  assert.equal(U.fmtCost(1234.5), "$1,234.50");
  assert.equal(U.fmtCost(null), "—");
  assert.equal(U.fmtCost(-1), "—");
});

test("fmtCount and fmtPct", () => {
  assert.equal(U.fmtCount(0), "0");
  assert.equal(U.fmtCount(344), "344");
  assert.equal(U.fmtCount(82886), "82,886");
  assert.equal(U.fmtCount(null), "—");
  assert.equal(U.fmtPct(0.976), "97.6%");
  assert.equal(U.fmtPct(0.9698), "97.0%");
  assert.equal(U.fmtPct(0.0234), "2.3%");
  assert.equal(U.fmtPct(0), "0.0%");
  assert.equal(U.fmtPct(1), "100.0%");
  assert.equal(U.fmtPct(null), "—");
});

test("window labels and date ranges", () => {
  assert.equal(U.windowLabel("all"), "All time");
  assert.equal(U.windowLabel("today"), "Today (UTC)");
  assert.equal(U.windowLabel("7d"), "Last 7 days");
  assert.equal(U.windowLabel("30d"), "Last 30 days");
  assert.equal(U.WINDOW_OPTIONS.length, 4);
  assert.deepEqual(U.WINDOW_OPTIONS.map((w) => w.id), ["all", "today", "7d", "30d"]);
  assert.equal(U.rangeLabel({ from: "2026-05-20T19:57:37Z", to: "2026-12-24T07:33:44Z" }), "May 20 – Dec 24, 2026");
  assert.equal(U.rangeLabel({ from: "2026-12-24T00:00:00Z", to: "2026-12-24T07:33:44Z" }), "Dec 24, 2026");
  assert.equal(U.rangeLabel({ from: "2025-12-20T00:00:00Z", to: "2026-01-03T00:00:00Z" }), "Dec 20, 2025 – Jan 3, 2026");
  assert.equal(U.rangeLabel({ from: null, to: null }), "");
  assert.equal(U.rangeLabel(null), "");
  assert.equal(U.fmtDay("2026-12-24"), "Dec 24");
  assert.equal(U.fmtDay("nope"), "—");
});

test("token rows compute shares across the five buckets", () => {
  const rows = U.tokenRows(tokens());
  assert.deepEqual(rows.map((r) => r.key), ["cache_read", "input", "cache_write", "output", "reasoning"]);
  assert.equal(rows[0].display, "12.27B");
  assert.equal(rows[0].shareLabel, "97.0%");
  assert.equal(rows[1].label, "Input (uncached)");
  assert.equal(rows[1].display, "302.2M");
  const totalShare = rows.reduce((acc, r) => acc + r.share, 0);
  assert.ok(Math.abs(totalShare - 1) < 1e-6);
  // Missing total falls back to summing the five buckets.
  const fallback = U.tokenRows({ input: 1, output: 1, reasoning: 0, cache_read: 2, cache_write: 0 });
  assert.equal(fallback[0].share, 0.5);
  const zero = U.tokenRows({});
  assert.equal(zero[0].display, "0");
  assert.equal(zero[0].shareLabel, "—");
});

test("token segments stay CSP-safe widths that sum to the bar width", () => {
  const seg = U.tokenSegments(tokens(), 100);
  assert.equal(seg.rects.length, 5);
  assert.equal(seg.rects[0].seg, "cache");
  const sum = seg.rects.reduce((acc, r) => acc + r.w, 0);
  assert.ok(Math.abs(sum - 100) < 1e-6);
  assert.ok(seg.rects[0].w > 95);
  assert.ok(seg.rects[4].w >= 0.199); // tiny bucket still visible
  assert.equal(U.tokenSegments({}, 100).rects.length, 0);
});

test("donut arc geometry clamps ratio and exposes stroke-dasharray", () => {
  const arc = U.donutArc(0.976, 34);
  const circ = 2 * Math.PI * 34;
  assert.ok(Math.abs(arc.circumference - circ) < 1e-6);
  assert.ok(Math.abs(arc.filled - circ * 0.976) < 1e-6);
  assert.equal(arc.dashArray, (circ * 0.976).toFixed(2) + " " + (circ - circ * 0.976).toFixed(2));
  assert.equal(U.donutArc(0, 34).filled, 0);
  assert.equal(U.donutArc(5, 34).filled, U.donutArc(1, 34).filled);
  assert.equal(U.donutArc(-1, 34).filled, 0);
});

test("cache view labels estimated tokens, never dollars", () => {
  const c = U.cacheView(payload());
  assert.equal(c.hitLabel, "97.6%");
  assert.equal(c.shareLabel, "97.0%");
  assert.equal(c.estimatedSavedLabel, "12.27B tokens");
  assert.equal(c.cacheReadLabel, "12.27B");
  assert.equal(c.cacheWriteLabel, "29.6M");
  assert.equal(c.uncachedLabel, "302.2M");
  assert.equal(c.active, true);
  assert.equal(c.emptyNote, "");
  const empty = U.cacheView({ cache: { hit_ratio: 0, cache_read: 0, cache_write: 0 } });
  assert.equal(empty.active, false);
  assert.equal(empty.hitLabel, "0.0%");
  assert.match(empty.emptyNote, /No cache activity/);
});

test("series geometry builds a sorted line + area and handles edges", () => {
  const geom = U.seriesGeometry(payload().series, { width: 640, height: 72 });
  assert.equal(geom.days, 3);
  assert.deepEqual(geom.points.map((p) => p.date), ["2026-12-22", "2026-12-23", "2026-12-24"]);
  assert.equal(geom.max, 2965);
  assert.equal(geom.total, 2193 + 2965 + 800);
  assert.deepEqual(geom.peak, { date: "2026-12-24", steps: 2965 });
  assert.equal(geom.firstDate, "2026-12-22");
  assert.equal(geom.lastDate, "2026-12-24");
  assert.ok(geom.line.startsWith("M0 "));
  assert.ok(geom.line.includes(" L"));
  assert.ok(geom.area.endsWith("Z"));
  assert.equal(geom.points[2].y, 6); // peak sits at top padding
  assert.equal(U.seriesGeometry([], {}), null);
  assert.equal(U.seriesGeometry(null), null);
  assert.equal(U.seriesGeometry([{ date: "bad", steps: 3 }]), null);
  const flat = U.seriesGeometry([{ date: "2026-12-24", steps: 0 }]);
  assert.equal(flat.max, 0);
  assert.equal(flat.single, true);
  assert.ok(flat.line.startsWith("M0 "));
  const single = U.seriesGeometry([{ date: "2026-12-24", steps: 10 }]);
  assert.equal(single.days, 1);
  assert.equal(single.points[0].x, 320);
  assert.match(U.seriesAria(geom), /3 days, peak 2,965 on Dec 24, 2026, total 5,958 steps/);
  assert.equal(U.seriesAria(null), "No daily activity available");
});

test("rollup rows normalise identity, sessions and bar ratios", () => {
  const agents = U.agentRows(payload().by_agent);
  assert.equal(agents[0].name, "Ember");
  assert.equal(agents[0].colour, "ember");
  assert.equal(agents[0].ratio, 1);
  assert.equal(agents[0].costLabel, "$120.50");
  assert.equal(agents[0].tokensLabel, "1B");
  assert.equal(agents[0].sub, "Studio Master · 120 sessions");
  assert.equal(agents[1].ratio, 6.9 / 120.5);
  const projects = U.projectRows(payload().by_project);
  assert.equal(projects[0].colour, "amber");
  assert.equal(projects[1].colour, "stone");
  assert.equal(projects[1].matched, false);
  assert.equal(projects[1].sub, "unassigned · 4 sessions");
  const tasks = U.taskRows(payload().by_task);
  assert.equal(tasks[0].taskId, "T-20261224-101");
  assert.match(tasks[0].subLine, /Usage & Optimizations/);
  assert.match(tasks[0].subLine, /Studio Dashboard/);
  assert.match(tasks[0].subLine, /3 sessions/);
  // Zero costs fall back to token ratios; all-zero stays 0.
  const rows = U.withBarRatios([
    { cost: 0, tokensTotal: 100 },
    { cost: 0, tokensTotal: 50 },
  ]);
  assert.equal(rows[0].ratio, 1);
  assert.equal(rows[1].ratio, 0.5);
  assert.equal(U.withBarRatios([{ cost: 0, tokensTotal: 0 }])[0].ratio, 0);
  assert.equal(U.barRatio(5, 0), 0);
});

test("session rows keep titles honest and truncate long ones via the title attribute", () => {
  const sessions = U.sessionRows(payload().top_sessions);
  assert.equal(sessions[0].rank, 1);
  assert.equal(sessions[0].title, "T-101 Usage plugin backend");
  assert.equal(sessions[0].hasTitle, true);
  assert.equal(sessions[0].costLabel, "$0.01");
  assert.equal(sessions[0].tokensLabel, "500K");
  assert.equal(sessions[0].projectLabel, "Studio Dashboard");
  assert.equal(sessions[0].taskId, "T-20261224-101");
  assert.equal(sessions[1].title, "Untitled session");
  assert.equal(sessions[1].hasTitle, false);
  assert.equal(sessions[1].projectLabel, "Unassigned");
  assert.equal(sessions[1].taskId, "");
  assert.equal(sessions[0].colour, "blue");
});

test("identity colours map backend hexes to token keys", () => {
  assert.equal(U.identityColour("#4f8cff"), "blue");
  assert.equal(U.identityColour("#ff8a4c"), "ember");
  assert.equal(U.identityColour("#C792EA"), "violet");
  assert.equal(U.identityColour("#3fb6a8"), "teal");
  assert.equal(U.identityColour("#e879a6"), "rose");
  assert.equal(U.identityColour("#f2a93b"), "amber");
  assert.equal(U.identityColour("#86d9ae"), "sage");
  assert.equal(U.identityColour("#5fd4f4"), "cyan");
  assert.equal(U.identityColour("#b7ac99"), "sand");
  assert.equal(U.identityColour("#9a8f7d"), "stone");
  assert.equal(U.identityColour("#123456"), "stone");
  assert.equal(U.identityColour(null), "stone");
});

test("optimization value + delta formatting is sign-honest", () => {
  assert.equal(U.optValue(60), "60");
  assert.equal(U.optValue(1500), "1,500");
  assert.equal(U.optValue(0.5), "0.5");
  assert.equal(U.optValue(-3), "−3");
  assert.equal(U.optValue("30 s"), "30 s");
  assert.equal(U.optValue(null), "—");
  const entry = optEntry();
  const delta = U.optimizationDelta(entry);
  assert.equal(delta.text, "−58 polls/min");
  assert.equal(delta.raw, "−58");
  assert.equal(U.optimizationDelta({ before: 60, after: 2, unit: "polls/min" }).text, "−58 polls/min");
  assert.equal(U.optimizationDelta({ before: 2, after: 5, unit: "s" }).text, "+3 s");
  assert.equal(U.optimizationDelta({ delta: "−40%", unit: "" }).text, "−40%");
  assert.equal(U.optimizationDelta({ before: 2, after: 2 }).text, "0");
  assert.equal(U.optimizationDelta({}).text, "—");
});

test("optimizations model: measured entries render, empty uses the honest note, malformed source degrades", () => {
  const empty = U.optimizationsModel(payload());
  assert.equal(empty.empty, true);
  assert.equal(empty.rows.length, 0);
  assert.equal(empty.emptyNote, "No measured optimizations recorded yet");
  assert.equal(empty.note, "no measured optimizations recorded yet");
  assert.equal(empty.sourceFailed, false);

  const withEntry = U.optimizationsModel(payload({
    optimizations: { updated_at: "2026-12-24T01:00:00Z", entries: [optEntry()], note: null },
    sources: Object.assign({}, payload().sources, { optimizations: { ok: true, present: true, error: null } }),
  }));
  assert.equal(withEntry.empty, false);
  assert.equal(withEntry.rows.length, 1);
  assert.equal(withEntry.rows[0].before, "60");
  assert.equal(withEntry.rows[0].after, "2");
  assert.equal(withEntry.rows[0].delta, "−58 polls/min");
  assert.equal(withEntry.rows[0].receipt, "a1b2c3d (T-20261224-001)");
  assert.equal(withEntry.updatedAt, "2026-12-24T01:00:00Z");

  const malformed = U.optimizationsModel(payload({
    optimizations: { updated_at: null, entries: [], note: "optimizations ledger is not valid JSON" },
    sources: Object.assign({}, payload().sources, { optimizations: { ok: false, present: true, error: "optimizations ledger is not valid JSON" } }),
  }));
  assert.equal(malformed.sourceFailed, true);
  assert.equal(malformed.error, "optimizations ledger is not valid JSON");
  assert.equal(malformed.emptyNote, "Optimizations ledger is not valid JSON");
});

test("source issues name each failed source with its real error", () => {
  assert.deepEqual(U.sourceIssues(payload().sources), []);
  const degraded = U.sourceIssues({
    stats: { ok: false, error: "opencode stats 500" },
    sessions: { ok: true, error: null, pages: 1, returned: 10, partial: false },
    optimizations: { ok: false, present: true, error: "optimizations ledger is not valid JSON" },
  });
  assert.deepEqual(degraded.map((i) => i.key), ["stats", "optimizations"]);
  assert.equal(degraded[0].label, "Session stats");
  assert.equal(degraded[1].label, "Optimizations ledger");
  const partial = U.sourceIssues({ sessions: { ok: false, error: "page 4 timed out", pages: 3, returned: 1200, partial: true } });
  assert.equal(partial.length, 1);
  assert.match(partial[0].error, /partial — page 4 timed out; 1,200 session records returned/);
});

test("describePayload: healthy payload maps every section", () => {
  const m = U.describePayload(payload());
  assert.equal(m.state, "ok");
  assert.equal(m.stateLabel, "Live");
  assert.equal(m.stateTone, "ok");
  assert.equal(m.available, true);
  assert.equal(m.stale, false);
  assert.equal(m.windowLabel, "All time");
  assert.equal(m.rangeLabel, "May 20 – Dec 24, 2026");
  assert.equal(m.empty, false);
  assert.equal(m.totals.costLabel, "$152.47");
  assert.equal(m.totals.tokensLabel, "12.65B");
  assert.equal(m.totals.tokensSub, "12.6B input incl. cache");
  assert.equal(m.totals.sessionsLabel, "344");
  assert.equal(m.totals.sessionsSub, "+687 subagents");
  assert.equal(m.totals.stepsLabel, "59,986");
  assert.equal(m.totals.stepsSub, "5,311 prompts");
  assert.equal(m.totals.toolCallsLabel, "82,886");
  assert.equal(m.totals.toolCallsOkLabel, "81,239");
  assert.equal(m.totals.toolCallsFailedLabel, "1,645");
  assert.equal(m.totals.toolCallsFailedRate, "2.0%");
  assert.match(m.totals.toolCallsTitle, /2\.0%\).*2 unfinished/);
  assert.equal(m.totals.activeDaysLabel, "78");
  assert.equal(m.totals.activeDaysSub, "16-day streak");
  assert.equal(m.basisNote, "");
  assert.equal(m.tokenTotalLabel, "12.65B");
  assert.equal(m.tokenInputLabel, "12.6B");
  assert.match(m.tokenCompositionAria, /Cache read 97\.0%/);
  assert.equal(m.cache.hitLabel, "97.6%");
  assert.equal(m.series.days, 3);
  assert.equal(m.agents.length, 2);
  assert.equal(m.projects.length, 2);
  assert.equal(m.tasks.length, 1);
  assert.equal(m.sessions.length, 2);
  assert.equal(m.optimizations.empty, true);
  assert.equal(m.rollupsAvailable, true);
  assert.deepEqual(m.issues, []);
});

test("describePayload: stats failure is degraded with session-basis totals (no fake zeros)", () => {
  const p = payload({
    status: "degraded",
    error: "session stats timeout",
    sources: {
      stats: { ok: false, error: "session stats timeout" },
      sessions: { ok: true, error: null, pages: 4, returned: 1032, partial: false },
      optimizations: { ok: true, present: false, error: null },
    },
    totals: {
      steps: 0,
      prompts: 0,
      streak: 0,
      tool_calls: { total: 0, succeeded: 0, failed: 0, unfinished: 0 },
      basis: "sessions",
    },
    series: [],
  });
  const m = U.describePayload(p);
  assert.equal(m.state, "degraded");
  assert.equal(m.stateLabel, "Degraded");
  assert.equal(m.stateTone, "warn");
  assert.equal(m.basis, "sessions");
  assert.match(m.basisNote, /Totals summed from session records/);
  assert.equal(m.totals.costLabel, "$152.47");
  assert.equal(m.totals.tokensLabel, "12.65B");
  assert.equal(m.totals.stepsLabel, "—");
  assert.equal(m.totals.stepsSub, "not derivable from session records");
  assert.equal(m.totals.toolCallsLabel, "—");
  assert.equal(m.totals.toolCallsSub, "not derivable from session records");
  assert.equal(m.totals.stepsTitle, "");
  assert.equal(m.totals.activeDaysSub, "days with session records");
  assert.equal(m.series, null);
  assert.match(m.seriesEmptyNote, /session stats endpoint/);
  assert.equal(m.issues.length, 1);
  assert.equal(m.issues[0].key, "stats");
  assert.equal(m.issues[0].error, "session stats timeout");
  assert.equal(m.rollupsAvailable, true);
});

test("describePayload: sessions failure degrades with stats totals and unavailable rollups", () => {
  const p = payload({
    status: "degraded",
    error: "session list 503",
    sources: {
      stats: { ok: true, error: null },
      sessions: { ok: false, error: "session list 503", pages: 0, returned: 0, partial: false },
      optimizations: { ok: true, present: false, error: null },
    },
    by_agent: [],
    by_project: [],
    by_task: [],
    top_sessions: [],
  });
  const m = U.describePayload(p);
  assert.equal(m.state, "degraded");
  assert.equal(m.rollupsAvailable, false);
  assert.equal(m.rollupsError, "session list 503");
  assert.equal(m.rollupsPartial, "");
  assert.equal(m.totals.stepsLabel, "59,986");
  assert.equal(m.series.days, 3);
  assert.equal(m.issues[0].key, "sessions");
});

test("describePayload: partial session pages keep the rows that were fetched and say so", () => {
  const p = payload({
    status: "degraded",
    error: "session list page 4 timed out",
    sources: {
      stats: { ok: true, error: null },
      sessions: { ok: false, error: "session list page 4 timed out", pages: 3, returned: 673, partial: true },
      optimizations: { ok: true, present: true, error: null },
    },
  });
  const m = U.describePayload(p);
  assert.equal(m.state, "degraded");
  assert.equal(m.rollupsAvailable, true);
  assert.match(m.rollupsPartial, /session list page 4 timed out · 673 session records returned/);
  assert.equal(m.agents.length, 2);
  assert.equal(m.sessions.length, 2);
  assert.equal(m.issues[0].key, "sessions");
  assert.match(m.issues[0].error, /partial — session list page 4 timed out; 673 session records returned/);
});

test("describePayload: optimizations ledger failure alone degrades", () => {
  const p = payload({
    status: "degraded",
    error: "optimizations ledger is not valid JSON",
    sources: {
      stats: { ok: true, error: null },
      sessions: { ok: true, error: null, pages: 1, returned: 10, partial: false },
      optimizations: { ok: false, present: true, error: "optimizations ledger is not valid JSON" },
    },
  });
  const m = U.describePayload(p);
  assert.equal(m.state, "degraded");
  assert.equal(m.optimizations.sourceFailed, true);
  assert.equal(m.optimizations.error, "optimizations ledger is not valid JSON");
  assert.equal(m.issues.length, 1);
  assert.equal(m.issues[0].key, "optimizations");
});

test("describePayload: unavailable with no cache is honest — no numbers invented", () => {
  const p = payload({
    available: false,
    status: "unavailable",
    error: "OpenCode API unavailable: connect ECONNREFUSED",
    stale: false,
    last_success_at: null,
    sources: {
      stats: { ok: false, error: "connect ECONNREFUSED" },
      sessions: { ok: false, error: "connect ECONNREFUSED", pages: 0, returned: 0, partial: false },
      optimizations: { ok: true, present: false, error: null },
    },
    totals: {
      tokens: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, total_input: 0, total: 0 },
      cost: 0,
      sessions: 0,
      subagents: 0,
      prompts: 0,
      steps: 0,
      tool_calls: { total: 0, succeeded: 0, failed: 0, unfinished: 0 },
      active_days: 0,
      streak: 0,
      basis: "none",
    },
    cache: { hit_ratio: 0, cache_read_share: 0, cache_read: 0, cache_write: 0, input_uncached: 0, estimated_input_saved_tokens: 0 },
    by_agent: [],
    by_project: [],
    by_task: [],
    top_sessions: [],
    series: [],
  });
  const m = U.describePayload(p);
  assert.equal(m.state, "unavailable");
  assert.equal(m.stateLabel, "Unavailable");
  assert.equal(m.stateTone, "bad");
  assert.equal(m.available, false);
  assert.equal(m.stale, false);
  assert.equal(m.error, "OpenCode API unavailable: connect ECONNREFUSED");
  assert.equal(m.totals.costLabel, "—");
  assert.equal(m.totals.tokensLabel, "—");
  assert.equal(m.totals.sessionsLabel, "—");
  assert.equal(m.totals.stepsLabel, "—");
  assert.equal(m.empty, false);
  assert.equal(m.optimizations.empty, true); // the local ledger is still read
  assert.equal(m.issues.length, 2);
  assert.equal(U.describePayload(payload({ ok: false })).state, "unavailable");
});

test("describePayload: stale last-known snapshot still shows saved numbers and is labelled", () => {
  const p = payload({
    available: false,
    status: "unavailable",
    error: "OpenCode API unavailable: connect ECONNREFUSED",
    stale: true,
    last_success_at: "2026-12-24T07:00:00Z",
    generated_at: "2026-12-24T08:10:00Z",
    sources: {
      stats: { ok: false, error: "connect ECONNREFUSED" },
      sessions: { ok: false, error: "connect ECONNREFUSED", pages: 0, returned: 0, partial: false },
      optimizations: { ok: true, present: false, error: null },
    },
  });
  const m = U.describePayload(p);
  assert.equal(m.state, "stale");
  assert.equal(m.stateLabel, "Last known");
  assert.equal(m.stateTone, "warn");
  assert.equal(m.stale, true);
  assert.equal(m.lastSuccessAt, "2026-12-24T07:00:00Z");
  assert.equal(m.totals.costLabel, "$152.47");
  assert.equal(m.totals.tokensLabel, "12.65B");
  assert.equal(m.totals.sessionsLabel, "344");
  assert.equal(m.cache.hitLabel, "97.6%");
  assert.equal(m.series.days, 3);
  // The saved last-known snapshot keeps its rollups even though the live session list failed.
  assert.equal(m.rollupsAvailable, true);
  assert.equal(m.rollupsPartial, "");
  assert.equal(m.agents.length, 2);
  assert.equal(m.sessions.length, 2);
});

test("describePayload: fresh install with zero data is honestly empty", () => {
  const p = payload({
    status: "ok",
    window: { id: "today", label: "Today (UTC)", is_all: false, from: "2026-12-24T00:00:00Z", to: "2026-12-24T07:33:44Z" },
    totals: {
      tokens: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, total_input: 0, total: 0 },
      cost: 0,
      sessions: 0,
      subagents: 0,
      prompts: 0,
      steps: 0,
      tool_calls: { total: 0, succeeded: 0, failed: 0, unfinished: 0 },
      active_days: 0,
      streak: 0,
      basis: "stats",
    },
    cache: { hit_ratio: 0, cache_read_share: 0, cache_read: 0, cache_write: 0, input_uncached: 0, estimated_input_saved_tokens: 0 },
    by_agent: [],
    by_project: [],
    by_task: [],
    top_sessions: [],
    series: [],
  });
  const m = U.describePayload(p);
  assert.equal(m.state, "ok");
  assert.equal(m.empty, true);
  assert.equal(m.totals.costLabel, "$0.00");
  assert.equal(m.totals.tokensLabel, "0");
  assert.equal(m.totals.stepsLabel, "0");
  assert.equal(m.totals.sessionsSub, "no subagents");
  assert.equal(m.totals.activeDaysSub, "no active streak");
  assert.equal(m.series, null);
  assert.match(m.seriesEmptyNote, /No daily activity/);
  assert.equal(m.cache.active, false);
  assert.equal(m.basisNote, "");
});
