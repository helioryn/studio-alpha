// Pure JS tests for the IV drip model (S-016): clock/rate formulas, one-way pools, scene states,
// payload adapter fixtures, reduced-motion static frames, a11y sentences and honest fallbacks.
// Loads drip-model.js as source (same portable pattern as core/floor/usage tests; no require/import).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const modelPath = new URL("../../studiodashboard/plugins/drip/static/drip-model.js", import.meta.url);
const modelSource = fs.readFileSync(modelPath, "utf8");
const moduleShim = { exports: {} };
const fakeGlobal = {};
const loadModel = new Function("module", "exports", "globalThis", modelSource + "\nreturn module.exports;");
const M = loadModel(moduleShim, moduleShim.exports, fakeGlobal);
assert.equal(typeof M.dropIntervalMs, "function");
assert.equal(typeof fakeGlobal.IVDrip.dropIntervalMs, "function");
assert.equal(fakeGlobal.IVDrip, moduleShim.exports, "module exports and root.IVDrip share one API");

/* ---------------- fixtures (real payload shapes, fake values) ---------------- */
function agent(overrides = {}) {
  return Object.assign(
    {
      id: "ses_1",
      session_id: "ses_1",
      title: "Task session",
      agent: "engineer",
      name: "Engineer",
      role: "Engineer",
      icon: "wrench",
      colour: "#4f8cff",
      identity_source: "map",
      state: "working",
      active: true,
      listed: true,
      roster: true,
      outcome: null,
      parent_id: null,
      project: { id: "studio-dash", label: "Dashboard", matched: true, source: "title-alias" },
      task: null,
      activity: null,
      activity_error: null,
      timestamps: { updated_ms: 1000 },
      rev: 1,
    },
    overrides
  );
}

function rosterAgent(id, state = "idle", overrides = {}) {
  const names = {
    studio: ["Ember", "flame", "#ff8a4c"],
    chief: ["Chief", "compass", "#c792ea"],
    engineer: ["Engineer", "wrench", "#4f8cff"],
    webmaster: ["Webmaster", "globe", "#3fb6a8"],
    uiux: ["UI/UX", "palette", "#e879a6"],
    reviewer: ["Reviewer", "shield-check", "#f2a93b"],
    radar: ["Radar", "radar", "#86d9ae"],
    viz: ["Viz", "bot", "#5fd4f4"],
  };
  const [name, icon, colour] = names[id] || ["unknown", "bot", "#9a8f7d"];
  return agent({
    id: "ses_" + id,
    session_id: "ses_" + id,
    agent: id,
    name,
    role: name,
    icon,
    colour,
    state,
    active: state === "working" || state === "blocked" || state === "error",
    roster: true,
    timestamps: { updated_ms: 100 },
    ...overrides,
  });
}

function snapshot(overrides = {}) {
  return Object.assign(
    {
      ok: true,
      generated_at: "2026-12-24T10:24:00Z",
      revision: 100,
      available: true,
      status: "ok",
      stale: false,
      error: null,
      last_success_at: "2026-12-24T10:24:00Z",
      poll: { interval_ms: 1000 },
      agents: [],
      tasks: { ok: true, available: true, counts: { running: 1, waiting: 0, backlog: 0 }, groups: { running: [], waiting: [], backlog: [] } },
    },
    overrides
  );
}

function feedItem(base, overrides = {}) {
  return Object.assign(
    {},
    base,
    {
      delta: { appended: "", replaced: false, reason: "changed", ...(overrides.delta || {}) },
      state_changed: false,
    },
    overrides
  );
}

/* ---------------- ported reference tests (10) ---------------- */
test("drop interval follows 5000/sqrt(rate) and clamps", () => {
  assert.equal(M.dropIntervalMs(0), 6000);
  assert.equal(M.dropIntervalMs(null), 6000);
  assert.ok(Math.abs(M.dropIntervalMs(7) - 1889.8) < 0.5);
  assert.equal(M.dropIntervalMs(10000), 800);
  assert.equal(M.dropIntervalMs(0.2), 6000);
  assert.ok(M.dropIntervalMs(12) > 800 && M.dropIntervalMs(12) < 6000);
});

test("tube travel ties to rate and clamps", () => {
  assert.equal(M.tubeTravelMs(0), 3200);
  assert.ok(Math.abs(M.tubeTravelMs(7) - 1967.3) < 0.5);
  assert.ok(M.tubeTravelMs(7) < M.tubeTravelMs(1));
  assert.equal(M.tubeTravelMs(100000), 900);
});

test("rate smoothing converges and is bounded", () => {
  let r = null;
  for (let i = 0; i < 40; i++) r = M.smoothRate(r, 7, 1000);
  assert.ok(Math.abs(r - 7) < 0.1, "EMA converges within 40s to 7 ev/min");
  assert.ok(M.smoothRate(7, 0, 1000) < 7, "rate falls when events stop");
  assert.equal(M.rateFromRevisions(null, 60000), null);
  assert.equal(M.rateFromRevisions(7, 60000), 7);
  assert.equal(M.rateFromRevisions(3, 30000), 6);
});

test("drip cycle reaches form -> fall -> ripple and clamps drop in [0,1]", () => {
  const interval = M.dropIntervalMs(7);
  const seen = new Set();
  for (let t = 0; t < interval; t += 10) {
    const v = M.dripVisual(t, interval, false);
    seen.add(v.phase);
    assert.ok(v.drop >= 0 && v.drop <= 1, "drop size bounded");
    assert.ok(v.y >= 0 && v.y <= 1, "fall position bounded");
  }
  assert.ok(seen.has("form"));
  assert.ok(seen.has("fall"));
  assert.ok(seen.has("ripple"));
  const held = M.dripVisual(100, interval, true);
  assert.equal(held.phase, "held");
  assert.equal(held.y, 0);
  const min = M.dropIntervalMs(1000);
  assert.equal(min, 800);
  for (let t = 0; t < min; t += 5) {
    const v = M.dripVisual(t, min, false);
    if (v.phase === "ripple") assert.ok(v.ripple < 140, "ripple clamped at high rate");
    if (v.phase === "form") assert.ok(t >= 140);
    if (v.phase === "fall") assert.ok(t >= min - 320);
    assert.ok(v.rippleDur <= 140);
  }
  assert.equal(M.dripVisual(139, min, false).phase, "ripple");
  assert.equal(M.dripVisual(140, min, false).phase, "form");
  assert.equal(M.dripVisual(0, min, false).phase, "ripple");
});

test("interval change rescales phase instead of jumping the seam", () => {
  const oldI = 1890, newI = 1443;
  const p = M.rescalePhase(945, oldI, newI);
  assert.ok(Math.abs(p - newI / 2) < 1e-9);
  assert.ok(p >= 0 && p < newI);
  assert.equal(M.rescalePhase(100, 0, newI), 100);
});

test("hysteresis deadband and zero confirmation", () => {
  assert.equal(M.shouldRecomputeInterval(null, 5), true);
  assert.equal(M.shouldRecomputeInterval(12, 12.4), false, "4% flutter ignored at 12 ev/min");
  assert.equal(M.shouldRecomputeInterval(12, 13.5), true);
  assert.equal(M.shouldRecomputeInterval(3, 3.4), false, "inside the 0.5 ev/min floor");
  assert.equal(M.shouldRecomputeInterval(3, 3.6), true, "0.5 ev/min floor");
  assert.equal(M.zeroConfirmed(0, 0), true);
  assert.equal(M.zeroConfirmed(0, 3), false);
  assert.equal(M.zeroConfirmed(3, 0), false);
});

test("path sampler is arc-length parametrised and clamped", () => {
  const segs = [[0, 0, 0, 100, 100, 100, 100, 0]];
  const p = M.buildPathSampler(segs, 48);
  assert.equal(p.samples, 49, "one cubic segment: per+1 samples, no duplicate start");
  const out = {};
  assert.equal(p.at(0.5, out), out, "optional out object is reused");
  assert.ok(p.length > 100);
  const a = p.at(0), b = p.at(0.5), c = p.at(1);
  assert.deepEqual([a.x, a.y], [0, 0]);
  assert.deepEqual([c.x, c.y], [100, 0]);
  assert.ok(b.x > 30 && b.x < 70);
  assert.deepEqual(p.at(-1), a, "clamps below 0");
  assert.deepEqual(p.at(2), c, "clamps above 1");
  for (let i = 0; i <= 20; i++) {
    const q = p.at(i / 20);
    assert.ok(Number.isFinite(q.x) && Number.isFinite(q.y));
  }
  assert.deepEqual(p.at(1), c);
});

test("bubbles move one way only and are capped", () => {
  const sys = M.createBubbleSystem();
  assert.equal(sys.pool.length, 8 + 4 + 5 + 5);
  const b = M.spawn(sys, "tube", 2, 2000, 0);
  assert.ok(b);
  let prevU = 0;
  for (let i = 0; i < 18; i++) {
    M.advance(sys, 100);
    if (b.active) {
      assert.ok(b.u >= prevU, "u never decreases");
      prevU = b.u;
    }
  }
  assert.ok(b.active && b.u > 0.85 && b.u < 1);
  const arr = M.advance(sys, 300);
  assert.ok(arr.includes(b));
  assert.equal(b.active, false);
  assert.equal(arr, sys.arrivals, "arrivals buffer is reused, not reallocated");
  for (let i = 0; i < 20; i++) M.spawn(sys, "tube", 1, 1000, 0);
  assert.equal(sys.pool.filter((x) => x.active && x.stage === "tube").length, 5);
  assert.equal(sys.dropped, 15);
  const s2 = M.createBubbleSystem();
  const b2 = M.spawn(s2, "bag", 0, 1000, 0);
  M.advance(s2, -500);
  assert.equal(b2.u, 0);
});

test("envelopes are bounded and slow (no flashing)", () => {
  for (let t = 0; t < 5000; t += 37) {
    const p = M.contactPulse(t);
    assert.ok(p >= 0 && p <= 1);
    const w = M.wakeRipple(t);
    assert.ok(w === -1 || (w >= 0 && w < 1));
    const br = M.breathe(t, 0);
    assert.ok(br >= 0.9 && br <= 1.1);
  }
  assert.equal(M.contactPulse(-1), 0);
  assert.equal(M.contactPulse(5000), 0);
});

test("scene state maps real payloads with honest fallbacks", () => {
  assert.equal(M.sceneState(null).state, "unavailable");
  assert.equal(M.sceneState({ available: false }).state, "unavailable");
  assert.equal(M.sceneState({ available: false }).rate, null);
  assert.equal(M.sceneState({ available: false, stale: true }).state, "unavailable", "stale needs a prior model");
  assert.equal(M.sceneState({ available: false, stale: true, hasPrior: true }).state, "stale");
  assert.equal(M.sceneState({ boot: true }).state, "boot");
  assert.equal(M.sceneState({ available: false, boot: true }).state, "unavailable", "unavailable beats boot");
  assert.equal(M.sceneState({ available: true, quotaExhausted: true, bagMeasured: false }).bag, null, "quota does not invent a bag %");
  assert.equal(M.sceneState({ available: true, quotaExhausted: true, bagMeasured: true }).bag, 0);
  const blocked = M.sceneState({ available: true, blocked: 1, blockedAgent: "Engineer", error: 2, working: 4, waiting: 2, rate: 7, bag: 62 });
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.agent, "Engineer");
  const errored = M.sceneState({ available: true, blocked: 0, error: 1, errorAgent: "Webmaster", working: 4, rate: 7, bag: 62 });
  assert.equal(errored.state, "error");
  assert.equal(errored.agent, "Webmaster");
  assert.equal(M.sceneState({ available: true, working: 4, waiting: 3, blocked: 0, error: 0, rate: 7, bag: 62 }).state, "working", "working beats waiting");
  assert.equal(M.sceneState({ available: true, working: 0, waiting: 1, rate: 0, bag: 62 }).state, "waiting");
  const idle = M.sceneState({ available: true, working: 0, waiting: 0, rate: null, bag: null });
  assert.equal(idle.state, "idle");
  assert.equal(idle.rate, null, "idle does not force a measured 0");
  assert.equal(M.sceneState({ available: true, working: 0, waiting: 0, rate: 0, bag: 62 }).rate, 0);
  assert.equal(M.sceneState({ available: true, stale: true, hasPrior: true, working: 4, rate: 7, bag: 62 }).state, "stale");
});

/* ---------------- rate window ---------------- */
test("rate window publishes only after a 30 s span and clears on reset", () => {
  let samples = [];
  let scene = M.payloadToScene(snapshot({ revision: 100 }), null, undefined, { nowMs: 1000 });
  assert.equal(scene.rate, null, "unmeasured before the window spans 30 s");
  assert.equal(scene.rateDisplay, null);
  samples = scene.samples;
  // 30 s later with 4 revisions → 4 * 60000 / 30000 = 8 ev/min
  scene = M.payloadToScene(snapshot({ revision: 104 }), null, scene, { nowMs: 31000 });
  assert.ok(scene.rate > 0, "measured once the window spans 30 s");
  assert.ok(Math.abs(scene.rate - 8) < 0.01);
  // window still spans the earlier delta → rate eases down, not yet zero
  scene = M.payloadToScene(snapshot({ revision: 104 }), null, scene, { nowMs: 61000 });
  assert.ok(scene.rateDisplay >= 1, "window still contains the earlier revision delta");
  // zero rate needs two consecutive zero-delta samples once the old delta ages out
  scene = M.payloadToScene(snapshot({ revision: 104 }), null, scene, { nowMs: 91000 });
  assert.equal(scene.rateDisplay, null, "first zero sample is not yet confirmed");
  scene = M.payloadToScene(snapshot({ revision: 104 }), null, scene, { nowMs: 121000 });
  assert.equal(scene.rateDisplay, 0, "measured zero confirmed after two zero-delta samples");
  // feed reset clears the window and shows —
  const before = scene.rateDisplay;
  const resetFeed = { revision: 104, reset: true, since_applied: false, available: true, agents: [], removed: [] };
  scene = M.payloadToScene(snapshot({ revision: 104 }), resetFeed, scene, { nowMs: 122000 });
  assert.equal(scene.rateDisplay, null);
  assert.equal(scene.rate, null);
  assert.equal(before, 0);
  assert.deepEqual(scene.samples, []);
});

test("rate samples prune outside the 60 s window and ignore junk", () => {
  const list = M.pushRateSample([], 1, 0);
  M.pushRateSample(list, 2, 20000);
  M.pushRateSample(list, 5, 40000);
  M.pushRateSample(list, 100, 100000);
  assert.ok(list.every((s) => s.t >= 40000), "older than 60 s pruned");
  const win = M.rateFromWindow(list, 100000);
  // delta 95 revs over 60 s = 95 ev/min
  assert.ok(Math.abs(win.raw - 95) < 0.01);
  assert.equal(M.rateFromWindow([{ rev: 1, t: 0 }], 0).raw, null);
  assert.equal(M.pushRateSample(list, "x", "y"), list);
});

/* ---------------- one-way flow + clamp ---------------- */
test("advanceFlow freezes fresh tube bubbles at the clamp and lets past ones finish forward", () => {
  const sys = M.createBubbleSystem();
  const fresh = M.spawn(sys, "tube", 1, 1000, 0); // u=0
  const past = M.spawn(sys, "tube", 2, 1000, 0);
  past.u = 0.65;
  const bag = M.spawn(sys, "bag", 0, 1000, 0);
  for (let i = 0; i < 10; i++) M.advanceFlow(sys, 100, { hold: true });
  assert.equal(fresh.u, 0, "u < 0.60 freezes in place, never reverses");
  assert.equal(fresh.active, true);
  assert.equal(past.active, false, "bubble past the clamp finishes forward");
  assert.equal(bag.u, 0, "bag cells freeze while held");
  // resume: frozen bubble continues forward from the same u
  const arr = M.advanceFlow(sys, 100, { hold: false });
  assert.equal(arr, sys.arrivals);
  assert.ok(Math.abs(fresh.u - 0.1) < 1e-9, "resumes forward from the same u");
  let last = fresh.u;
  for (let i = 0; i < 20; i++) {
    M.advanceFlow(sys, 50, { hold: false });
    if (fresh.active) assert.ok(fresh.u >= last, "u monotone one-way");
    last = fresh.u;
  }
  assert.equal(fresh.active, false, "arrives eventually");
});

test("clamp position is a constant at u = 0.60", () => {
  assert.equal(M.CLAMP_U, 0.6);
  assert.equal(M.BUBBLE_CAP.bag, 8);
  assert.equal(M.BUBBLE_CAP.chamber, 4);
  assert.equal(M.BUBBLE_CAP.tube, 5);
  assert.equal(M.BUBBLE_CAP.pulses, 5);
  assert.equal(M.CAPS.nodes, 220);
  assert.equal(M.CAPS.filters, 2);
  assert.equal(M.CAPS.orbs, 12);
});

/* ---------------- payloadToScene fixtures ---------------- */
test("payloadToScene boot -> working with honest rate and bag", () => {
  const boot = M.payloadToScene(null, null, undefined, { nowMs: 0 });
  assert.equal(boot.state, "boot");
  assert.equal(boot.rateDisplay, null);
  assert.deepEqual(boot.orbs, []);
  const snap = snapshot({ agents: [rosterAgent("studio", "working"), rosterAgent("engineer", "idle")] });
  const scene = M.payloadToScene(snap, null, undefined, { nowMs: 1000 });
  assert.equal(scene.state, "working");
  assert.equal(scene.counts.working, 1);
  assert.equal(scene.orbs.length, 2);
  const active = scene.orbs.filter((o) => o.lane === "active");
  assert.equal(active.length, 1);
  assert.equal(active[0].name, "Ember");
  assert.equal(active[0].state, "working");
  const rest = scene.orbs.filter((o) => o.lane === "rest");
  assert.equal(rest.length, 1);
  assert.equal(rest[0].name, "Engineer");
  assert.equal(rest[0].state, "resting", "idle roster orb is resting");
  assert.equal(scene.bag, null, "bag is not invented without a budget field");
  assert.equal(scene.bagMeasured, false);
  assert.equal(scene.rateDisplay, null, "rate is not measured on first poll");
  const sentence = M.sentenceFor(scene);
  assert.equal(sentence, "Live infusion: 1 agent working. Drip rate not measured. Bag not measured.");
});

test("payloadToScene waiting needs zero working plus owner/task wait", () => {
  const snap = snapshot({ agents: [rosterAgent("chief", "idle")], tasks: { available: true, counts: { running: 0, waiting: 2, backlog: 0 }, groups: { running: [], waiting: [], backlog: [] } } });
  const prev = M.payloadToScene(snapshot({ agents: [] }), null, undefined, { nowMs: 0 });
  const waiting = M.payloadToScene(snap, null, prev, { nowMs: 1000 });
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.waiting, 2);
  assert.equal(M.sentenceFor(waiting), "Drip held: waiting on 2 tasks.");
  const owner = M.payloadToScene(snapshot({ agents: [] }), null, prev, { nowMs: 1000, status: { ledger: { waiting_on_owner: [{ id: "w1" }] } } });
  assert.equal(owner.state, "waiting");
  assert.equal(M.sentenceFor(owner), "Drip held: waiting on the owner.");
  // working beats waiting
  const working = M.payloadToScene(snapshot({ agents: [rosterAgent("studio", "working")], tasks: { available: true, counts: { running: 1, waiting: 2, backlog: 0 }, groups: {} } }), null, prev, { nowMs: 1000 });
  assert.equal(working.state, "working");
});

test("payloadToScene blocked and error name the real agent; blocked beats error", () => {
  const prev = M.payloadToScene(snapshot({ agents: [] }), null, undefined, { nowMs: 0 });
  const blocked = M.payloadToScene(snapshot({ agents: [
    rosterAgent("studio", "working"),
    rosterAgent("engineer", "blocked"),
    rosterAgent("webmaster", "error", { outcome: "failed" }),
  ] }), null, prev, { nowMs: 1000 });
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.agent, "Engineer");
  assert.equal(M.sentenceFor(blocked), "Blocked: Engineer. Flow clamped.");
  assert.equal(M.chipLabel("blocked", blocked.agent), "◆ Blocked · Engineer");
  const errored = M.payloadToScene(snapshot({ agents: [
    rosterAgent("studio", "working"),
    rosterAgent("webmaster", "error", { outcome: "failed" }),
  ] }), null, prev, { nowMs: 1000 });
  assert.equal(errored.state, "error");
  assert.equal(errored.agent, "Webmaster");
  assert.equal(M.sentenceFor(errored), "Error: Webmaster. Flow clamped.");
  assert.equal(errored.orbs.find((o) => o.name === "Webmaster").state, "error");
});

test("payloadToScene idle has zero sessions, honest rate, calm sentence", () => {
  const prev = M.payloadToScene(snapshot({ agents: [] }), null, undefined, { nowMs: 0 });
  const idle = M.payloadToScene(snapshot({ agents: [rosterAgent("chief", "idle")] }), null, prev, { nowMs: 1000 });
  assert.equal(idle.state, "idle");
  assert.equal(idle.rateDisplay, null, "unmeasured idle stays —");
  assert.equal(M.sentenceFor(idle), "No agents running at this time.");
  assert.equal(idle.orbs.length, 1);
  assert.equal(idle.orbs[0].state, "resting");
});

test("payloadToScene quota comes from agent error text and never invents a bag %", () => {
  const prev = M.payloadToScene(snapshot({ agents: [] }), null, undefined, { nowMs: 0 });
  const errAgent = rosterAgent("engineer", "error", {
    outcome: "failed",
    activity_error: "Workspace usage limit reached",
    activity: { kind: "text", text: "Workspace usage limit reached" },
  });
  const quota = M.payloadToScene(snapshot({ agents: [errAgent], error: null }), null, prev, { nowMs: 1000 });
  assert.equal(quota.state, "quota");
  assert.equal(quota.bag, null, "bag stays unmeasured without a budget field");
  assert.equal(quota.bagMeasured, false);
  assert.equal(M.sentenceFor(quota), "Quota reached. Agents will reappear when usage resets.");
  const measured = M.payloadToScene(snapshot({ agents: [errAgent], budget: { label: "context", used: 400, limit: 1000, unit: "ctx" } }), null, prev, { nowMs: 1000 });
  assert.equal(measured.state, "quota");
  assert.equal(measured.bagMeasured, true);
  assert.equal(measured.bag, 0, "quota drains a measured bag to 0");
  // transport error alone is not quota
  const plain = rosterAgent("engineer", "error", { outcome: "failed", activity_error: "network timeout" });
  const error = M.payloadToScene(snapshot({ agents: [plain], error: "OpenCode API unavailable" }), null, prev, { nowMs: 1000 });
  assert.equal(error.state, "error");
});

test("payloadToScene budget field drives bag level honestly", () => {
  const prev = M.payloadToScene(snapshot({ agents: [] }), null, undefined, { nowMs: 0 });
  const scene = M.payloadToScene(snapshot({ agents: [rosterAgent("studio", "working")], budget: { label: "context", used: 380, limit: 1000, unit: "ctx" } }), null, prev, { nowMs: 1000 });
  assert.equal(scene.bagMeasured, true);
  assert.ok(Math.abs(scene.bag - 0.62) < 1e-9);
  assert.equal(M.formatBag(scene.bag), "62%");
  assert.equal(M.sentenceFor(scene), "Live infusion: 1 agent working. Drip rate not measured. Bag 62 percent context left.");
  // malformed budget stays unmeasured
  const bad = M.payloadToScene(snapshot({ agents: [], budget: { used: "nope", limit: 0 } }), null, prev, { nowMs: 1000 });
  assert.equal(bad.bagMeasured, false);
  assert.equal(bad.bag, null);
});

test("payloadToScene stale needs a prior model; unavailable has no orbs", () => {
  const boot = M.payloadToScene(null, null, undefined, { nowMs: 0 });
  assert.equal(boot.state, "boot");
  const firstStale = M.payloadToScene(snapshot({ available: false, stale: true, status: "unavailable", last_success_at: "2026-12-24T10:21:00Z", agents: [rosterAgent("studio", "working")] }), null, boot, { nowMs: 1000 });
  assert.equal(firstStale.state, "unavailable", "stale without a prior model is unavailable");
  assert.deepEqual(firstStale.orbs, [], "unavailable shows no orbs");
  assert.equal(M.sentenceFor(firstStale), "Feed unavailable. No data.");
  assert.equal(firstStale.rateDisplay, null);
  const prior = M.payloadToScene(snapshot({ agents: [rosterAgent("studio", "working")], revision: 120 }), null, undefined, { nowMs: 1000 });
  assert.equal(prior.state, "working");
  const stale = M.payloadToScene(snapshot({ available: false, stale: true, status: "unavailable", revision: 120, last_success_at: "2026-12-24T10:21:00Z", agents: [rosterAgent("studio", "working")] }), null, prior, { nowMs: 61000 });
  assert.equal(stale.state, "stale");
  assert.equal(stale.rate, prior.rate, "stale keeps the last known number frozen");
  assert.equal(stale.lastKnownAt, "2026-12-24T10:21:00Z");
  assert.equal(M.sentenceFor(stale), "Last known state at 10:21. Live feed unavailable.");
  assert.equal(M.lastKnownLabel(stale), "last known 10:21");
  assert.equal(stale.orbs.length, 1, "stale keeps the last good scene orb");
});

test("payloadToScene fetch failure with prior keeps stale; without prior is unavailable", () => {
  const prior = M.payloadToScene(snapshot({ agents: [rosterAgent("studio", "working")] }), null, undefined, { nowMs: 1000 });
  const st = M.payloadToScene(null, null, prior, { nowMs: 2000, fetchError: true });
  assert.equal(st.state, "stale");
  assert.deepEqual(st.events, []);
  assert.equal(st.done, 0);
  assert.equal(st.orbs.length, 1);
  const fresh = M.payloadToScene(null, null, undefined, { nowMs: 2000, fetchError: true });
  assert.equal(fresh.state, "unavailable");
  assert.deepEqual(fresh.orbs, []);
});

test("payloadToScene done-burst requires tracked working -> idle + succeeded, coalesced per poll", () => {
  const a1 = rosterAgent("engineer", "working", { timestamps: { updated_ms: 10 } });
  const a2 = rosterAgent("webmaster", "working", { timestamps: { updated_ms: 11 } });
  let scene = M.payloadToScene(snapshot({ revision: 10, agents: [a1, a2] }), null, undefined, { nowMs: 1000 });
  assert.equal(scene.state, "working");
  // outcome alone while still working is not a burst
  const stillWorking = M.payloadToScene(snapshot({ revision: 11, agents: [rosterAgent("engineer", "working", { outcome: "succeeded" }), a2] }), { revision: 11, available: true, agents: [feedItem(rosterAgent("engineer", "working", { outcome: "succeeded" }), { delta: { appended: "x" } })] }, scene, { nowMs: 2000 });
  assert.equal(stillWorking.done, 0);
  // two sessions finish in one poll → coalesced count 2
  const nowIdle1 = rosterAgent("engineer", "idle", { active: false, outcome: "succeeded" });
  const nowIdle2 = rosterAgent("webmaster", "idle", { active: false, outcome: "succeeded" });
  const feed = {
    revision: 12,
    available: true,
    since_applied: true,
    reset: false,
    removed: [],
    agents: [
      feedItem(nowIdle1, { state_changed: true, delta: { reason: "changed", appended: "" } }),
      feedItem(nowIdle2, { state_changed: true, delta: { reason: "changed", appended: "" } }),
    ],
  };
  const done = M.payloadToScene(snapshot({ revision: 12, agents: [nowIdle1, nowIdle2] }), feed, stillWorking, { nowMs: 3000 });
  assert.equal(done.state, "idle");
  assert.equal(done.done, 2);
  assert.equal(M.sentenceFor(done, { done: done.done }), "Done: 2 sessions finished. Flow flush.");
  assert.equal(M.chipLabel("done", null, done.done), "✓ Done · 2");
  // a reset feed never bursts and never spawns events
  const resetFeed = { revision: 12, available: true, reset: true, since_applied: false, removed: [], agents: [feedItem(nowIdle1, { state_changed: true, delta: { reason: "reset", replaced: true } })] };
  const reset = M.payloadToScene(snapshot({ revision: 12, agents: [nowIdle1] }), resetFeed, done, { nowMs: 4000 });
  assert.equal(reset.done, 0);
  assert.deepEqual(reset.events, []);
  // no burst without a tracked prior working state
  const noPrior = M.payloadToScene(snapshot({ revision: 12, agents: [nowIdle1] }), feed, undefined, { nowMs: 3000 });
  assert.equal(noPrior.done, 0);
});

test("payloadToScene merges feed deltas and emits one event per live change", () => {
  const base = rosterAgent("engineer", "working", { timestamps: { updated_ms: 10 } });
  const snap = snapshot({ revision: 20, agents: [base] });
  let scene = M.payloadToScene(snap, null, undefined, { nowMs: 1000 });
  const updated = rosterAgent("engineer", "working", {
    timestamps: { updated_ms: 20 },
    activity: { kind: "text", text: "editing drip.css" },
  });
  const feed = {
    revision: 21,
    available: true,
    since_applied: true,
    reset: false,
    removed: [],
    agents: [feedItem(updated, { delta: { appended: "drip.css", reason: "appended" }, state_changed: false })],
  };
  // snapshot still carries the old revision/agents; the feed item must win
  scene = M.payloadToScene(snap, feed, scene, { nowMs: 2000 });
  assert.equal(scene.revision, 21);
  assert.equal(scene.events.length, 1);
  assert.equal(scene.events[0].name, "Engineer");
  assert.equal(scene.events[0].colour, "#4f8cff");
  assert.equal(scene.presentationState, undefined);
  // reset-flagged items are excluded
  const resetItem = feedItem(updated, { delta: { reason: "reset", replaced: true }, state_changed: true });
  const resetScene = M.payloadToScene(snap, { revision: 21, available: true, reset: true, since_applied: false, removed: [], agents: [resetItem] }, scene, { nowMs: 3000 });
  assert.deepEqual(resetScene.events, []);
  assert.equal(resetScene.done, 0);
  // removed ids drop from the merged list
  const removedScene = M.payloadToScene(snapshot({ revision: 22, agents: [] }), { revision: 22, available: true, agents: [], removed: ["ses_engineer"] }, scene, { nowMs: 4000 });
  assert.equal(removedScene.events.length, 0);
});

test("payloadToScene orbs: active cap 8, rest cap 4, overflow counts, edges from parent_id cap 7", () => {
  const list = [];
  for (let i = 0; i < 10; i++) {
    list.push(agent({
      id: "ses_w" + i, session_id: "ses_w" + i, agent: "agent" + i, name: "Worker " + i, icon: "wrench",
      colour: "#4f8cff", state: "working", active: true, roster: false, parent_id: i === 9 ? null : "ses_w9",
      timestamps: { updated_ms: 100 + i },
    }));
  }
  for (const id of ["studio", "chief", "engineer", "webmaster", "uiux", "reviewer", "radar", "viz"]) list.push(rosterAgent(id, "idle"));
  const scene = M.payloadToScene(snapshot({ agents: list }), null, undefined, { nowMs: 1000 });
  assert.equal(scene.orbs.filter((o) => o.lane === "active").length, 8, "active lanes capped at 8");
  assert.equal(scene.orbs.filter((o) => o.lane === "rest").length, 4, "resting roster cells capped at 4");
  assert.equal(scene.orbs.length, 12, "total orbs capped at 12");
  assert.equal(scene.activeOverflow, 2);
  assert.equal(scene.restOverflow, 4);
  assert.ok(scene.edges.length <= 7, "edges capped at 7");
  assert.ok(scene.edges.length >= 1);
  assert.ok(scene.edges.every((e) => e.active === true && e.from !== e.to));
  assert.ok(scene.edges.every((e) => e.active), "working children produce active arrows");
  // rest slots follow roster order (Ember, Chief, Engineer, Webmaster)
  assert.deepEqual(scene.orbs.filter((o) => o.lane === "rest").map((o) => o.name), ["Ember", "Chief", "Engineer", "Webmaster"]);
  // unknown agent colour/icon fall back honestly
  // an error/blocked session that is not flagged active still gets an active lane (foreground)
  const failing = M.payloadToScene(snapshot({ agents: [rosterAgent("studio", "working"), rosterAgent("webmaster", "error", { active: false, roster: false, outcome: "failed" })] }), null, undefined, { nowMs: 1000 });
  assert.equal(failing.orbs.filter((o) => o.lane === "active").length, 2, "error lane is shown even when active=false");
  assert.equal(failing.orbs.find((o) => o.name === "Webmaster").state, "error");
  const odd = M.payloadToScene(snapshot({ agents: [agent({ id: "ses_x", session_id: "ses_x", name: "director", agent: "director", colour: "#bad!", icon: "nope" })] }), null, undefined, { nowMs: 1000 });
  const orb = odd.orbs.find((o) => o.name === "director");
  assert.equal(orb.colour, "#9a8f7d");
  assert.equal(orb.icon, "bot");
  assert.equal(orb.colourIndex, 8);
});

test("payloadToScene waiting presentation state on an idle parent with a foreground child", () => {
  const parent = rosterAgent("chief", "idle", { active: false });
  const child = agent({ id: "ses_c", session_id: "ses_c", name: "Engineer", state: "working", active: true, parent_id: "ses_chief", roster: false });
  const scene = M.payloadToScene(snapshot({ agents: [parent, child] }), null, undefined, { nowMs: 1000 });
  assert.equal(scene.state, "working", "waiting-on-child never overrides the scene working state");
  const pOrb = scene.orbs.find((o) => o.name === "Chief");
  assert.equal(pOrb.state, "waiting");
  assert.equal(scene.edges.length, 0, "edges draw between visible active-lane cells only; the waiting parent rests in the roster strip");
});

/* ---------------- reduced-motion static frames ---------------- */
test("staticFrame returns a composed frame for every data state + done-burst + reduced", () => {
  const states = ["working", "waiting", "blocked", "error", "idle", "quota", "stale", "unavailable", "boot", "done"];
  const scene = { state: "working", orbs: [{ lane: "active", colourIndex: 2, state: "working" }] };
  for (const st of states) {
    const frame = M.staticFrame(st, scene);
    assert.equal(frame.state, st);
    assert.ok(frame.drop && typeof frame.drop.drop === "number");
    assert.ok(Array.isArray(frame.tube));
    assert.ok(frame.opacity >= 0 && frame.opacity <= 1);
  }
  const working = M.staticFrame("working", scene);
  assert.deepEqual(working.tube, [0.35, 0.65], "2 tube bubbles at 0.35 & 0.65");
  assert.ok(Math.abs(working.plugPulse - 0.4) < 1e-9);
  assert.equal(working.halo, 0.32);
  assert.equal(working.drop.phase, "fall");
  assert.ok(working.drop.y > 0.2 && working.drop.y < 0.4, "drop frozen at 55% fall");
  const waiting = M.staticFrame("waiting", scene);
  assert.equal(waiting.drop.phase, "held");
  assert.equal(waiting.plugRing, "dashed");
  const blocked = M.staticFrame("blocked", scene);
  assert.equal(blocked.clamp, true);
  assert.equal(blocked.alertRing, 0.6);
  const error = M.staticFrame("error", scene);
  assert.equal(error.clamp, true);
  const idle = M.staticFrame("idle", scene);
  assert.equal(idle.drop.phase, "held");
  assert.deepEqual(idle.tube, []);
  assert.equal(idle.portDim, true);
  const quota = M.staticFrame("quota", scene);
  assert.equal(quota.clamp, true);
  assert.equal(quota.bag, "empty");
  const stale = M.staticFrame("stale", scene);
  assert.equal(stale.opacity, 0.72);
  assert.equal(stale.panelDashed, true);
  const unavailable = M.staticFrame("unavailable", scene);
  assert.equal(unavailable.opacity, 0.5);
  assert.equal(unavailable.ghost, true);
  const boot = M.staticFrame("boot", scene);
  assert.equal(boot.pool, 0.5);
  assert.equal(boot.skeleton, true);
  const done = M.staticFrame("done", scene);
  assert.deepEqual(done.tube, [0.5]);
  assert.equal(done.burst.sparkU, 0.5);
  assert.equal(done.burst.ring, 0.5);
  const reduced = M.staticFrame("reduced", scene);
  assert.equal(reduced.state, "working", "reduced frame matches the current data state");
  assert.equal(M.staticFrame(undefined, scene).state, "working");
});

/* ---------------- a11y sentences + naming + format helpers ---------------- */
test("sentenceFor covers each state and never leaks retired product names", () => {
  const scene = {
    state: "working", counts: { working: 6 }, rateDisplay: 7, bagMeasured: true, bag: 0.62, bagLabel: "ctx",
  };
  assert.equal(M.sentenceFor(scene), "Live infusion: 6 agents working. Drip 7 events per minute. Bag 62 percent context left.");
  assert.equal(M.sentenceFor({ state: "waiting", waitingOnOwner: 1 }), "Drip held: waiting on the owner.");
  assert.equal(M.sentenceFor({ state: "waiting", waitingTasks: 2 }), "Drip held: waiting on 2 tasks.");
  assert.equal(M.sentenceFor({ state: "blocked", agent: "Engineer" }), "Blocked: Engineer. Flow clamped.");
  assert.equal(M.sentenceFor({ state: "error", agent: "Webmaster" }), "Error: Webmaster. Flow clamped.");
  assert.equal(M.sentenceFor({ state: "idle" }), "No agents running at this time.");
  assert.equal(M.sentenceFor({ state: "done" }, { done: 1 }), "Done: 1 session finished. Flow flush.");
  assert.equal(M.sentenceFor({ state: "quota" }), "Quota reached. Agents will reappear when usage resets.");
  assert.equal(M.sentenceFor({ state: "stale", lastKnownAt: "2026-12-24T10:21:00Z" }), "Last known state at 10:21. Live feed unavailable.");
  assert.equal(M.sentenceFor({ state: "unavailable" }), "Feed unavailable. No data.");
  assert.equal(M.sentenceFor({ state: "boot" }), "Connecting to the drip.");
  const copy = [
    ...Object.values(M.STATE_META).map((m) => m.label + " " + m.hud + " " + m.pump),
    ...["working", "waiting", "blocked", "error", "idle", "quota", "stale", "unavailable", "boot"].map((s) => M.sentenceFor({ state: s, agent: "Engineer", lastKnownAt: "2026-12-24T10:21:00Z", rateDisplay: 7, counts: { working: 1 }, bagMeasured: true, bag: 0.5 })),
  ].join(" | ");
  assert.equal(/\b(studio|floor)\b/i.test(copy), false, "IV-only copy (no retired product names)");
});

test("format helpers: rate/bag/clock/chip/colour/icon", () => {
  assert.equal(M.formatRate(null), "—");
  assert.equal(M.formatRate(0), "0");
  assert.equal(M.formatRate(7), "7");
  assert.equal(M.formatRate(99), "99");
  assert.equal(M.formatRate(130), "99+");
  assert.equal(M.formatBag(null), "—");
  assert.equal(M.formatBag(0), "0%");
  assert.equal(M.formatBag(0.62), "62%");
  assert.equal(M.formatBag(1.7), "100%");
  assert.equal(M.formatClock("2026-12-24T10:21:00Z"), "10:21");
  assert.equal(M.formatClock(""), "");
  assert.equal(M.chipLabel("working"), "● Working");
  assert.equal(M.chipLabel("waiting"), "◌ Waiting");
  assert.equal(M.chipLabel("blocked", "Engineer"), "◆ Blocked · Engineer");
  assert.equal(M.chipLabel("error", "Webmaster"), "✕ Error · Webmaster");
  assert.equal(M.chipLabel("idle"), "○ Resting");
  assert.equal(M.chipLabel("done"), "✓ Done");
  assert.equal(M.chipLabel("quota"), "✕ Quota reached");
  assert.equal(M.chipLabel("stale"), "! Stale cache");
  assert.equal(M.chipLabel("unavailable"), "○ Unavailable");
  assert.equal(M.chipLabel("boot"), "◌ Priming");
  assert.equal(M.hexColour("#4F8CFF"), "#4f8cff");
  assert.equal(M.hexColour("<script>", "#9a8f7d"), "#9a8f7d");
  assert.equal(M.colourIndexFor("#ff8a4c", "Ember"), 0);
  assert.equal(M.colourIndexFor("nope", "director"), 8);
  assert.equal(M.validateIcon("wrench"), "wrench");
  assert.equal(M.validateIcon("bot"), "bot");
});

test("rippleFrame bounds and clamps the floor ripple", () => {
  const r = M.rippleFrame(50, 650);
  assert.equal(r.ripples.length, 1);
  assert.ok(r.ripples[0].rx >= 3 && r.ripples[0].rx <= 18);
  assert.ok(r.ripples[0].ry >= 0.9 && r.ripples[0].ry <= 4.5);
  assert.ok(r.surface >= -2 && r.surface <= 2);
  const late = M.rippleFrame(250, 650);
  assert.equal(late.ripples.length, 2);
  assert.ok(late.ripples[1].opacity <= 0.7);
  const floor = M.rippleFrame(100, 140);
  assert.equal(floor.ripples.length, 2);
  assert.ok(floor.ripples[0].rx <= 18);
  assert.deepEqual(M.rippleFrame(-1, 650).ripples, []);
});
