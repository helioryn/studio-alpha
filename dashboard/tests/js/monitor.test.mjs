// Pure JS tests for the Monitor model (formatting, state metadata, sparkline geometry, status summary).
// Loads monitor-model.js as source (same portable pattern as core/floor/usage tests; no require/import).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const modelPath = new URL("../../studiodashboard/plugins/monitor/static/monitor-model.js", import.meta.url);
const modelSource = fs.readFileSync(modelPath, "utf8");
const moduleShim = { exports: {} };
const fakeGlobal = {};
const loadModel = new Function("module", "exports", "globalThis", modelSource + "\nreturn module.exports;");
const M = loadModel(moduleShim, moduleShim.exports, fakeGlobal);
assert.equal(typeof M.sparkGeometry, "function");
assert.equal(typeof fakeGlobal.DashboardMonitor.sparkGeometry, "function");
assert.equal(fakeGlobal.DashboardMonitor, moduleShim.exports, "module exports and root.DashboardMonitor share one API");

test("state metadata always carries glyph + label + tone", () => {
  for (const key of ["good", "warn", "bad", "unavailable"]) {
    const meta = M.stateMeta(key);
    assert.ok(meta.glyph && meta.label && meta.tone, key);
  }
  assert.equal(M.stateMeta("good").glyph, "✓");
  assert.equal(M.stateMeta("warn").glyph, "!");
  assert.equal(M.stateMeta("bad").glyph, "✕");
  assert.equal(M.stateMeta("unavailable").glyph, "○");
  assert.deepEqual(M.stateMeta("nonsense"), M.stateMeta("unavailable"));
  assert.equal(M.overallMeta("bad").label, "Issue detected");
  assert.equal(M.overallMeta("good").tone, "good");
});

test("number, count and percent formatting never invents values", () => {
  assert.equal(M.fmtCount(1234567), "1,234,567");
  assert.equal(M.fmtCount(null), "—");
  assert.equal(M.fmtCount(undefined), "—");
  assert.equal(M.fmtCount("not-a-number"), "—");
  assert.equal(M.fmtCount(-3), "—");
  assert.equal(M.fmtNumber(0.37, 2), "0.37");
  assert.equal(M.fmtNumber(4, 1), "4");
  assert.equal(M.fmtNumber("", 1), "—");
  assert.equal(M.fmtNumber(true, 1), "—");
  assert.equal(M.fmtPercent(42.25, 1), "42.3%");
  assert.equal(M.fmtPercent(null), "—");
  assert.equal(M.fmtPercent(0), "0.0%");
});

test("byte formatting scales and keeps signs", () => {
  assert.equal(M.fmtBytes(512), "512 B");
  assert.equal(M.fmtBytes(1024), "1 KB");
  assert.equal(M.fmtBytes(1536), "1.5 KB");
  assert.equal(M.fmtBytes(22659379200), "21.1 GB");
  assert.equal(M.fmtBytes(300 * 1024 * 1024), "300 MB");
  assert.equal(M.fmtBytes(-2048), "−2 KB");
  assert.equal(M.fmtBytes(null), "—");
  assert.equal(M.fmtBytes("x"), "—");
});

test("duration and age formatting", () => {
  assert.equal(M.fmtDuration(45), "45s");
  assert.equal(M.fmtDuration(90), "1m");
  assert.equal(M.fmtDuration(125), "2m");
  assert.equal(M.fmtDuration(5400), "1h 30m");
  assert.equal(M.fmtDuration(7200), "2h");
  assert.equal(M.fmtDuration(90000), "1d 1h");
  assert.equal(M.fmtDuration(null), "—");
  assert.equal(M.fmtAge(7200), "2h ago");
  assert.equal(M.fmtAge(-1), "—");
});

test("clock formatting is deterministic UTC", () => {
  assert.equal(M.fmtClock("2026-12-24T13:08:11Z"), "13:08 UTC");
  assert.equal(M.fmtClock("2026-12-24T13:08:11-09:00"), "—");
  assert.equal(M.fmtDateTime("2026-12-24T13:08:11Z"), "2026-12-24 13:08 UTC");
  assert.equal(M.fmtClock("", null), "—");
});

test("historyValues extracts numeric samples and keeps gaps", () => {
  const history = [
    { load1: 0.1, mem_used_pct: 42 },
    { load1: null, mem_used_pct: 43.5 },
    { load1: 0.4 },
    null,
  ];
  assert.deepEqual(M.historyValues(history, "load1"), [0.1, null, 0.4]);
  assert.deepEqual(M.historyValues(history, "mem_used_pct"), [42, 43.5, null]);
  assert.deepEqual(M.historyValues(undefined, "load1"), []);
  assert.deepEqual(M.historyValues(history, "missing"), [null, null, null]);
});

test("sparkGeometry returns null until two finite samples exist", () => {
  assert.equal(M.sparkGeometry([]), null);
  assert.equal(M.sparkGeometry([null, undefined]), null);
  assert.equal(M.sparkGeometry([1]), null);
  assert.equal(M.sparkGeometry([1, null]), null);
  const geo = M.sparkGeometry([1, 2, 3], { width: 120, height: 32, pad: 3 });
  assert.equal(geo.count, 3);
  assert.equal(geo.last, 3);
  assert.equal(geo.points.length, 3);
  assert.equal(geo.points[0].x, 3);
  assert.equal(geo.points[2].x, 117);
  assert.equal(geo.points[0].y, 29);
  assert.equal(geo.points[2].y, 3);
  assert.ok(geo.linePath.startsWith("M3.00 29.00"));
  assert.ok(geo.areaPath.endsWith("Z"));
  assert.ok(geo.areaPath.includes("L117.00 29.00 L3.00 29.00 Z"));
});

test("sparkGeometry pads a flat series and tolerates missing points", () => {
  const flat = M.sparkGeometry([5, 5, 5]);
  assert.ok(flat);
  assert.equal(flat.last, 5);
  assert.ok(flat.max > flat.min);
  for (const point of flat.points) {
    assert.ok(point.x >= 0 && point.x <= 120);
    assert.ok(point.y >= 0 && point.y <= 32);
  }
  const gappy = M.sparkGeometry([2, null, 4]);
  assert.equal(gappy.count, 2);
  assert.equal(gappy.last, 4);
});

test("sparkAria describes samples, range and latest honestly", () => {
  assert.equal(M.sparkAria("Load", []), "Load trend: not enough samples yet.");
  assert.equal(M.sparkAria("Load", [1]), "Load trend: not enough samples yet.");
  const text = M.sparkAria("Load (1m)", [0.1, 0.5, 0.3], (v) => M.fmtNumber(v, 2));
  assert.equal(text, "Load (1m) trend over 3 samples, latest 0.3, range 0.1 to 0.5.");
});

test("statusList and overallState resolve worst-state priority", () => {
  const payload = {
    sections: {
      services: { status: "bad" },
      server: { status: "good" },
      agents: { status: "warn" },
      records: { status: "unavailable" },
      surfaces: { status: "good" },
    },
  };
  const list = M.statusList(payload);
  assert.deepEqual(list.map((x) => x.key), ["services", "server", "agents", "records", "surfaces"]);
  assert.equal(M.overallState(payload), "bad");
  assert.equal(M.overallState({ sections: { services: { status: "good" }, server: { status: "warn" } } }), "warn");
  assert.equal(M.overallState({ sections: { services: { status: "good" }, server: { status: "unavailable" } } }), "good");
  assert.equal(M.overallState({ sections: { services: { status: "unavailable" } } }), "unavailable");
  assert.equal(M.overallState({ sections: {} }), "unavailable");
  assert.equal(M.overallState({ status: "warn" }), "warn");
  assert.equal(M.overallState(null), "unavailable");
});
