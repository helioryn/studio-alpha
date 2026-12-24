// Pure JS tests for The Floor model (feed merge, word-by-word streaming, layout, honesty).
// Loads floor-model.js as source (same portable pattern as core.test.mjs; no require/import of the UMD).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const modelPath = new URL("../../studiodashboard/plugins/floor/static/floor-model.js", import.meta.url);
const modelSource = fs.readFileSync(modelPath, "utf8");
const moduleShim = { exports: {} };
const fakeGlobal = {};
const loadModel = new Function(
  "module",
  "exports",
  "globalThis",
  modelSource + "\nreturn module.exports;"
);
const F = loadModel(moduleShim, moduleShim.exports, fakeGlobal);
assert.equal(typeof F.applyFeed, "function");
assert.equal(typeof fakeGlobal.StudioFloor.applyFeed, "function");

const particlesPath = new URL("../../studiodashboard/plugins/floor/static/floor-particles.js", import.meta.url);
const particlesSource = fs.readFileSync(particlesPath, "utf8");
const particleShim = { exports: {} };
const particleGlobal = {};
const loadParticles = new Function(
  "module",
  "exports",
  "globalThis",
  particlesSource + "\nreturn module.exports;"
);
const P = loadParticles(particleShim, particleShim.exports, particleGlobal);
assert.equal(typeof P.reconcileSystem, "function");
assert.equal(typeof particleGlobal.StudioFloorParticles.reconcileSystem, "function");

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
      outcome: null,
      parent_id: null,
      location: { directory: "~/Projects/Dashboard", project: { id: "studio-dash", label: "Dashboard", matched: true } },
      activity: {
        kind: "text",
        text: "",
        tool: null,
        tool_status: null,
        streaming: true,
        starting: false,
        truncated: false,
        at: "2026-12-23T14:00:00Z",
      },
      activity_error: null,
      activity_skipped: false,
      timestamps: { created_at: "2026-12-23T13:00:00Z", updated_at: "2026-12-23T14:00:00Z", busy_at: "2026-12-23T13:05:00Z", idle_at: null, updated_ms: 1000 },
      rev: 1,
    },
    overrides
  );
}

function idleAgent(overrides = {}) {
  return agent(
    Object.assign(
      {
        state: "idle",
        active: false,
        activity: null,
        timestamps: { created_at: "2026-12-23T10:00:00Z", updated_at: "2026-12-23T11:00:00Z", busy_at: null, idle_at: "2026-12-23T11:00:00Z", updated_ms: 500 },
      },
      overrides
    )
  );
}

function rosterAgent(overrides = {}) {
  return idleAgent(
    Object.assign(
      {
        id: "chief",
        session_id: "chief",
        title: "Chief — Studio coordination",
        agent: "chief",
        name: "Chief",
        role: "Coordinator",
        icon: "compass",
        colour: "#3fb6a8",
        roster: true,
        project: { id: "studio", label: "Studio", matched: false, source: "path-fallback" },
        task: { id: "T-20261223-901", title: "Chief coordination session", status: "in progress", source: "task" },
        timestamps: {
          created_at: "2026-12-22T18:00:00Z",
          updated_at: "2026-12-22T20:34:00Z",
          busy_at: null,
          idle_at: "2026-12-22T20:34:00Z",
          updated_ms: Date.parse("2026-12-22T20:34:00Z"),
        },
      },
      overrides
    )
  );
}

function snapshot(agents, extra = {}) {
  return Object.assign(
    {
      ok: true,
      generated_at: "2026-12-23T14:00:01Z",
      revision: 5,
      available: true,
      status: "ok",
      stale: false,
      degraded: false,
      error: null,
      last_success_at: "2026-12-23T14:00:01Z",
      sources: { session: { ok: true, pages: 1, returned: agents.length }, active: { ok: true, error: null }, messages: { ok: true, fetched: 1, errors: 0, error: null } },
      filters: { window_hours: 24, limit: 60, total_sessions: agents.length, included: agents.length, active: 1 },
      poll: { transport: "incremental-poll", endpoint: "/api/plugins/floor/feed", since_param: "since", interval_ms: 1000 },
      activity_limits: { max_chars: 160 },
      identity_version: 1,
      agents,
    },
    extra
  );
}

function feedPayload(agents, extra = {}) {
  return Object.assign(
    {
      ok: true,
      generated_at: "2026-12-23T14:00:02Z",
      revision: 6,
      since: 5,
      since_applied: true,
      reset: false,
      available: true,
      status: "ok",
      stale: false,
      degraded: false,
      error: null,
      last_success_at: "2026-12-23T14:00:02Z",
      sources: { session: { ok: true }, active: { ok: true }, messages: { ok: true } },
      interval_ms: 1000,
      agents,
      removed: [],
    },
    extra
  );
}

test("applySnapshot builds nodes with full real text, revision, poll interval and max chars", () => {
  const snap = snapshot([
    agent({ session_id: "ses_1", activity: { kind: "text", text: "Reading the ledger now", streaming: true } }),
    idleAgent({ session_id: "ses_2", name: "Lab", role: "Studio Master", agent: "studio" }),
  ]);
  const state = F.applySnapshot(null, snap, { nowMs: 100 });
  assert.equal(state.revision, 5);
  assert.equal(state.available, true);
  assert.equal(state.interval_ms, 1000);
  assert.equal(state.maxChars, 160);
  assert.deepEqual(Object.keys(state.nodes).sort(), ["ses_1", "ses_2"]);
  // Snapshot text is already real data: shown whole, nothing queued or invented.
  assert.equal(state.nodes.ses_1.stream.shown, "Reading the ledger now");
  assert.equal(state.nodes.ses_1.stream.buffer, "");
  assert.equal(F.hasPending(state), false);
  // First snapshot does not announce a wave of "is working" transitions for existing nodes.
  assert.deepEqual(state.transitions.map((t) => t.type), ["added"]);
});

test("applySnapshot drops local nodes absent from the new snapshot", () => {
  const first = F.applySnapshot(null, snapshot([agent({ session_id: "a" }), idleAgent({ session_id: "b" })]));
  const second = F.applySnapshot(first, snapshot([agent({ session_id: "b", state: "idle", active: false })]));
  assert.deepEqual(Object.keys(second.nodes), ["b"]);
  assert.equal(second.transitions.some((t) => t.type === "removed" && t.id === "a"), true);
});

test("applyFeed appends real delta text but reveals nothing until tickStreams advances whole words", () => {
  const start = F.applySnapshot(null, snapshot([agent({ session_id: "ses_1", activity: { kind: "text", text: "", streaming: true } })], { agents: [agent({ session_id: "ses_1", activity: { kind: "text", text: "", streaming: true } })] }));
  const nextAgent = agent({ session_id: "ses_1", rev: 2, activity: { kind: "text", text: "Hello world ", streaming: true } });
  const fed = F.applyFeed(start, feedPayload([Object.assign({}, nextAgent, { delta: { appended: "Hello world ", replaced: false, reason: "appended" }, state_changed: false })]), { nowMs: 1000 });
  assert.equal(fed.nodes.ses_1.stream.shown, "");
  assert.equal(fed.nodes.ses_1.stream.buffer, "Hello world ");
  assert.equal(F.activityView(fed.nodes.ses_1).text, "");
  assert.equal(F.activityView(fed.nodes.ses_1).cursor, true);
  assert.equal(F.hasPending(fed), true);

  // Before the word interval: nothing new.
  const early = F.tickStreams(fed, 1000, { wordMs: 60, holdMs: 700 });
  assert.equal(early.changedIds.length, 1);
  assert.equal(early.state.nodes.ses_1.stream.shown, "Hello ");
  assert.equal(early.state.nodes.ses_1.stream.buffer, "world ");
  // Not due yet at +30ms.
  const same = F.tickStreams(early.state, 1030, { wordMs: 60, holdMs: 700 });
  assert.deepEqual(same.changedIds, []);
  assert.equal(same.state.nodes.ses_1.stream.shown, "Hello ");
  // Due at +60ms: second word appears whole.
  const next = F.tickStreams(early.state, 1060, { wordMs: 60, holdMs: 700 });
  assert.equal(next.state.nodes.ses_1.stream.shown, "Hello world ");
  assert.equal(next.state.nodes.ses_1.stream.buffer, "");
  assert.equal(F.hasPending(next.state), false);
  // Canonical activity still matches the revealed text — never more than the server sent.
  assert.equal(F.activityText(next.state.nodes.ses_1.activity), "Hello world ");
  // Nothing left: ticking again invents nothing.
  const idle = F.tickStreams(next.state, 5000, { wordMs: 60, holdMs: 700 });
  assert.deepEqual(idle.changedIds, []);
  assert.equal(idle.state.nodes.ses_1.stream.shown, "Hello world ");
});

test("a partial trailing word waits for its whitespace instead of showing broken words", () => {
  const start = F.applySnapshot(null, snapshot([agent({ session_id: "s", activity: { kind: "text", text: "", streaming: true } })]));
  const half = F.applyFeed(start, feedPayload([
    Object.assign({}, agent({ session_id: "s", activity: { kind: "text", text: "Hel", streaming: true } }), { delta: { appended: "Hel", replaced: false, reason: "appended" } }),
  ]), { nowMs: 1000 });
  assert.equal(half.nodes.s.stream.buffer, "Hel");
  const held = F.tickStreams(half, 1100, { wordMs: 60, holdMs: 700 });
  assert.deepEqual(held.changedIds, []);

  const full = F.applyFeed(half, feedPayload([
    Object.assign({}, agent({ session_id: "s", activity: { kind: "text", text: "Hello ", streaming: true } }), { delta: { appended: "lo ", replaced: false, reason: "appended" } }),
  ]), { nowMs: 1500 });
  assert.equal(full.nodes.s.stream.buffer, "Hello ");
  const shown = F.tickStreams(full, 1500, { wordMs: 60, holdMs: 700 });
  assert.equal(shown.state.nodes.s.stream.shown, "Hello ");
  assert.equal(shown.state.nodes.s.stream.buffer, "");

  // A word that never gets a trailing space still appears after the tail hold (real text, not lost).
  const tail = F.applyFeed(F.applySnapshot(null, snapshot([agent({ session_id: "t", activity: { kind: "text", text: "", streaming: true } })])),
    feedPayload([Object.assign({}, agent({ session_id: "t", activity: { kind: "text", text: "done", streaming: true } }), { delta: { appended: "done", replaced: false, reason: "appended" } })]),
    { nowMs: 2000 });
  assert.deepEqual(F.tickStreams(tail, 2100, { wordMs: 60, holdMs: 700 }).changedIds, []);
  const afterHold = F.tickStreams(tail, 2700, { wordMs: 60, holdMs: 700 });
  assert.equal(afterHold.state.nodes.t.stream.shown, "done");
});

test("replaced deltas show the canonical text immediately; reasoning/kind changes replace too", () => {
  const start = F.applySnapshot(null, snapshot([agent({ session_id: "s", activity: { kind: "text", text: "Old tail", streaming: true } })]));
  const replaced = F.applyFeed(start, feedPayload([
    Object.assign({}, agent({ session_id: "s", activity: { kind: "text", text: "New tail", streaming: true } }), { delta: { appended: "New tail", replaced: true, reason: "changed" } }),
  ]), { nowMs: 1000 });
  assert.equal(replaced.nodes.s.stream.shown, "New tail");
  assert.equal(replaced.nodes.s.stream.buffer, "");
  assert.equal(F.hasPending(replaced), false);

  const tool = F.applyFeed(replaced, feedPayload([
    Object.assign({}, agent({ session_id: "s", activity: { kind: "tool", text: "read work/ledger.md", tool: "read", tool_status: "running", streaming: false } }), { delta: { appended: "read work/ledger.md", replaced: true, reason: "kind_changed" } }),
  ]), { nowMs: 1500 });
  assert.equal(tool.nodes.s.activity.kind, "tool");
  assert.equal(tool.nodes.s.stream.shown, "read work/ledger.md");
  const view = F.activityView(tool.nodes.s);
  assert.equal(view.kind, "tool");
  assert.equal(view.text, "read work/ledger.md");
  assert.equal(view.cursor, false);
  assert.equal(view.glyph, "tool");
});

test("applyFeed tolerates empty/stale deltas and never advances beyond received text", () => {
  const start = F.applySnapshot(null, snapshot([agent({ session_id: "s", activity: { kind: "text", text: "steady", streaming: true } })]));
  const same = F.applyFeed(start, feedPayload([
    Object.assign({}, agent({ session_id: "s", activity: { kind: "text", text: "steady", streaming: true } }), { delta: { appended: "", replaced: false, reason: "appended" } }),
  ]), { nowMs: 100 });
  assert.equal(same.nodes.s.stream.shown, "steady");
  assert.equal(F.hasPending(same), false);

  // A lying/truncated delta that is not a suffix snaps to the canonical text (no fake typing).
  const bad = F.applyFeed(start, feedPayload([
    Object.assign({}, agent({ session_id: "s", activity: { kind: "text", text: "steady now", streaming: true } }), { delta: { appended: "XYZ", replaced: false, reason: "appended" } }),
  ]), { nowMs: 100 });
  assert.equal(bad.nodes.s.stream.buffer, "");
  assert.equal(bad.nodes.s.stream.shown, "steady now");
});

test("applyFeed merges metadata, removes vanished sessions, and keeps the last view on unavailable", () => {
  const start = F.applySnapshot(null, snapshot([
    agent({ session_id: "a" }),
    agent({ session_id: "b", name: "Lab", role: "Studio Master", state: "idle", active: false }),
  ]));
  const updated = F.applyFeed(start, feedPayload([
    Object.assign({}, agent({ session_id: "a", title: "Renamed", state: "blocked", active: true }), { delta: { appended: "", replaced: true, reason: "changed" }, state_changed: true }),
  ], { removed: ["b"] }), { nowMs: 200 });
  assert.equal(updated.nodes.a.title, "Renamed");
  assert.equal(updated.nodes.a.state, "blocked");
  assert.equal(updated.nodes.b, undefined);
  assert.equal(updated.revision, 6);
  assert.equal(updated.transitions.some((t) => t.type === "state" && t.from === "working" && t.to === "blocked"), true);
  assert.equal(updated.transitions.some((t) => t.type === "removed" && t.id === "b"), true);

  const unavailable = F.applyFeed(updated, {
    ok: true, generated_at: "2026-12-23T14:00:05Z", revision: 7, since: 6, since_applied: true, reset: false,
    available: false, status: "unavailable", stale: true, degraded: false, error: "OpenCode timed out",
    last_success_at: "2026-12-23T14:00:02Z", sources: {}, interval_ms: 1000, agents: [], removed: [],
  }, { nowMs: 300 });
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.stale, true);
  // Last view kept for context, but the model says unavailable (never calm green).
  assert.deepEqual(Object.keys(unavailable.nodes), ["a"]);
  assert.equal(F.statusSummary(unavailable).tone, "bad");
  assert.equal(F.bannerModel(unavailable).kind, "error");
  assert.match(F.bannerModel(unavailable).title, /unavailable/i);

  const recovered = F.applyFeed(unavailable, feedPayload([], { revision: 8, available: true, status: "ok", stale: false }), { nowMs: 400 });
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.available, true);
  assert.match(F.describeTransitions(recovered), /live again/i);
});

test("reset feed payload replaces the node set with the reset list", () => {
  const start = F.applySnapshot(null, snapshot([agent({ session_id: "old" })]));
  const reset = F.applyFeed(start, feedPayload([
    Object.assign({}, idleAgent({ session_id: "fresh" }), { delta: { appended: "", replaced: true, reason: "reset" }, state_changed: true }),
  ], { reset: true, since: 5 }), { nowMs: 200 });
  assert.deepEqual(Object.keys(reset.nodes), ["fresh"]);
  assert.equal(reset.transitions.some((t) => t.type === "removed" && t.id === "old"), true);
});

test("stream cap keeps the tail (<= max_chars) and snap streaming clamps honestly", () => {
  const long = "x".repeat(149) + " tail words";
  const start = F.applySnapshot(null, snapshot([agent({ session_id: "s", activity: { kind: "text", text: "", streaming: true } })], { activity_limits: { max_chars: 160 } }));
  const fed = F.applyFeed(start, feedPayload([
    Object.assign({}, agent({ session_id: "s", activity: { kind: "text", text: long.slice(0, 160), streaming: true } }), { delta: { appended: long.slice(0, 160), replaced: false, reason: "appended" } }),
  ]), { nowMs: 100 });
  const drained = F.drainStreams(fed);
  assert.equal(drained.nodes.s.stream.shown.length <= 160, true);
  assert.equal(drained.nodes.s.stream.shown.endsWith("tail words"), true);
  assert.equal(F.hasPending(drained), false);
});

test("activityView covers tool labels, starting, idle, skipped and errors honestly", () => {
  const toolNode = agent({ activity: { kind: "tool", text: "bash: blood test", tool: "bash", tool_status: "running", streaming: false } });
  assert.deepEqual(
    { kind: F.activityView(toolNode).kind, text: F.activityView(toolNode).text, glyph: F.activityView(toolNode).glyph, cursor: F.activityView(toolNode).cursor },
    { kind: "tool", text: "bash: blood test", glyph: "tool", cursor: false }
  );
  const starting = agent({ activity: { kind: "text", text: "starting…", starting: true, streaming: true } });
  assert.equal(F.activityView(starting).kind, "starting");
  assert.equal(F.activityView(starting).cursor, true);

  const idleWithLast = idleAgent({ activity: { kind: "text", text: "last thing written", streaming: false } });
  // Pod view says idle (no stale text); detail view still exposes the real last activity.
  assert.equal(F.podActivityView(idleWithLast).text, "idle");
  assert.equal(F.podActivityView(idleWithLast).cursor, false);
  assert.equal(F.activityView(idleWithLast).text, "last thing written");

  const erred = agent({ activity: null, activity_error: "messages timeout" });
  assert.equal(F.activityView(erred).kind, "error");
  assert.match(F.activityView(erred).note, /messages timeout/);
  const skipped = agent({ activity: null, activity_skipped: true });
  assert.equal(F.activityView(skipped).kind, "skipped");
  assert.match(F.activityView(skipped).text, /not fetched/i);
  const unknown = idleAgent({ state: "unknown" });
  assert.equal(F.podActivityView(unknown).kind, "unknown");
  assert.match(F.podActivityView(unknown).text, /unknown/i);
});

test("visualModel keeps active/live nodes first, clusters idle/unknown by project, and only uses real parent edges", () => {
  const state = F.applySnapshot(null, snapshot([
    idleAgent({ session_id: "i1", name: "Demo", agent: "studio", role: "Studio Master", location: { directory: "~/Projects/Demo", project: { id: "demo", label: "Demo", matched: true } } }),
    idleAgent({ session_id: "i2", name: "Lab", agent: "studio", role: "Studio Master", location: { directory: "~/Projects/Lab", project: { id: null, label: "Lab", matched: false } } }),
    agent({ session_id: "w1", name: "Ember", role: "Studio Master", agent: "studio", state: "working", active: true, parent_id: null, timestamps: { updated_ms: 900 } }),
    agent({ session_id: "w2", name: "Engineer", state: "blocked", active: true, parent_id: "w1", timestamps: { updated_ms: 800 } }),
    agent({ session_id: "w3", name: "Reviewer", state: "working", active: true, parent_id: "gone_parent", timestamps: { updated_ms: 700 } }),
    idleAgent({ session_id: "p1", name: "Chief", state: "idle", active: false, parent_id: null, timestamps: { updated_ms: 600 } }),
    agent({ session_id: "ctx", name: "Webmaster", state: "idle", active: false, parent_id: null, timestamps: { updated_ms: 500 } }),
  ]));
  // w3 has a real parent id, but that parent is not in the snapshot: no invented edge.
  const model = F.visualModel(state);
  // working nodes first (newest first), then blocked.
  assert.deepEqual(model.live.map((n) => n.session_id), ["w1", "w3", "w2"]);
  assert.deepEqual(model.graphNodes.map((n) => n.node.session_id), ["w1", "w3", "w2"]);
  assert.deepEqual(model.edges, [{ from: "w1", to: "w2", active: true }]);
  assert.equal(model.counts.working, 2);
  assert.equal(model.counts.blocked, 1);
  assert.equal(model.counts.idle, 4);
  assert.equal(model.groups.length >= 2, true);
  assert.equal(model.groups.every((g) => g.bucket === "idle"), true);
  const labels = model.groups.map((g) => g.label);
  assert.ok(labels.includes("Demo"));
  assert.ok(labels.includes("Lab"));
  assert.equal(model.groups.reduce((sum, g) => sum + g.count, 0), 4);
});

test("a parent that is idle but still present becomes a dim context node so the edge stays real", () => {
  const state = F.applySnapshot(null, snapshot([
    idleAgent({ session_id: "parent", name: "Ember", role: "Studio Master", timestamps: { updated_ms: 10 } }),
    agent({ session_id: "child", name: "Engineer", state: "working", active: true, parent_id: "parent" }),
  ]));
  const model = F.visualModel(state);
  assert.equal(model.live.length, 1);
  assert.equal(model.context.length, 1);
  assert.deepEqual(model.graphNodes.map((n) => [n.node.session_id, n.context]), [["child", false], ["parent", true]]);
  // T-158: the edge flows because the child is working, even though the parent is idle (waiting).
  assert.deepEqual(model.edges, [{ from: "parent", to: "child", active: true }]);
});

test("inactive errored sessions cluster under a distinct error bucket; active errors stay foreground", () => {
  const state = F.applySnapshot(null, snapshot([
    agent({ session_id: "e1", name: "UI/UX", state: "error", active: false, outcome: "failed", activity: null }),
    agent({ session_id: "e2", name: "Engineer", state: "error", active: false, outcome: "cancelled", activity: null }),
    agent({ session_id: "e3", name: "Reviewer", state: "error", active: true, outcome: null, activity: null }),
    idleAgent({ session_id: "i1", name: "Lab", state: "idle", active: false }),
  ]));
  const model = F.visualModel(state);
  assert.deepEqual(model.live.map((n) => n.session_id), ["e3"]);
  const errorGroup = model.groups.find((g) => g.bucket === "error");
  assert.ok(errorGroup);
  assert.equal(errorGroup.count, 2);
  assert.equal(F.bucketLabel("error", 2), "2 errors");
  assert.equal(F.bucketLabel("error", 1), "1 error");
  assert.equal(F.bucketLabel("idle", 3), "3 idle");
  assert.equal(F.bucketLabel("unknown", 2), "2 unknown");
  // Error groups sort before unknown/idle.
  assert.equal(model.groups[0].bucket, "error");
  // A block/error node with no activity says "no activity recorded", never "idle".
  const activeError = F.activityView(state.nodes.e3);
  assert.equal(activeError.kind, "muted");
  assert.match(activeError.text, /no activity/i);
  const blockedNoAct = F.activityView(agent({ state: "blocked", active: true, activity: null }));
  assert.equal(blockedNoAct.kind, "muted");
  // Pod view for clustered errored nodes says "error", never "idle".
  assert.equal(F.podActivityView(state.nodes.e1).kind, "error");
});

test("unknown state (active source down) is not treated as working and is never called idle", () => {
  const state = F.applySnapshot(null, snapshot([
    agent({ session_id: "u1", name: "Engineer", state: "unknown", active: false, timestamps: { updated_ms: 10 } }),
    agent({ session_id: "u2", name: "Chief", state: "unknown", active: false, timestamps: { updated_ms: 9 } }),
  ], { status: "degraded", degraded: true, sources: { session: { ok: true }, active: { ok: false, error: "active timeout" }, messages: { ok: true } }, error: "active timeout" }));
  const model = F.visualModel(state);
  assert.equal(model.live.length, 0);
  assert.equal(model.groups.length, 1);
  assert.equal(model.groups[0].bucket, "unknown");
  assert.equal(model.groups[0].count, 2);
  assert.equal(model.counts.idle, 0);
  assert.equal(model.counts.unknown, 2);
  assert.equal(F.statusSummary(state).tone, "warn");
  const banner = F.bannerModel(state);
  assert.equal(banner.kind, "warn");
  assert.match(banner.text, /active session states are unknown/);
});

test("layoutFloor places pods and hubs in bounds without overlapping and builds curved edges", () => {
  const state = F.applySnapshot(null, snapshot([
    agent({ session_id: "p", name: "Ember", parent_id: null }),
    agent({ session_id: "c1", name: "Engineer", parent_id: "p" }),
    agent({ session_id: "c2", name: "Reviewer", parent_id: "p" }),
    idleAgent({ session_id: "i1", name: "Demo", location: { directory: "~/Projects/demo", project: { label: "Demo", matched: true } } }),
    idleAgent({ session_id: "i2", name: "Lab", location: { directory: "~/Projects/lab", project: { label: "Lab", matched: false } } }),
  ]));
  const model = F.visualModel(state);
  const layout = F.layoutFloor(model);
  assert.equal(layout.empty, false);
  assert.equal(Object.keys(layout.nodes).length, 3);
  assert.equal(layout.hubs.length, 2);
  assert.equal(layout.edges.length, 2);
  const boxes = [];
  Object.keys(layout.nodes).forEach((id) => {
    const pos = layout.nodes[id];
    assert.ok(pos.x >= 0 && pos.y >= 0, "node in bounds");
    assert.ok(pos.x + pos.width <= layout.width, "node x in stage");
    assert.ok(pos.y + pos.height <= layout.height, "node y in stage");
    boxes.push(pos);
  });
  layout.hubs.forEach((hub) => {
    assert.ok(hub.x >= 0 && hub.x + hub.width <= layout.width);
    assert.ok(hub.y >= 0 && hub.y + hub.height <= layout.height);
    boxes.push(hub);
  });
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const overlap = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
      assert.equal(overlap, false, "boxes must not overlap");
    }
  }
  layout.edges.forEach((edge) => {
    assert.match(edge.d, /^M .* Q .*$/);
    assert.equal(edge.active, true);
  });
  const empty = F.layoutFloor(F.visualModel(F.applySnapshot(null, snapshot([]))));
  assert.equal(empty.empty, true);
  assert.ok(empty.width >= 640);
});

test("fieldDots and takeWord are deterministic and pure", () => {
  const dotsA = F.fieldDots(800, 400, 12);
  const dotsB = F.fieldDots(800, 400, 12);
  assert.deepEqual(dotsA, dotsB);
  assert.equal(dotsA.length, 12);
  dotsA.forEach((dot) => {
    assert.ok(dot.x >= 0 && dot.x <= 800);
    assert.ok(dot.y >= 0 && dot.y <= 400);
  });
  assert.deepEqual(F.takeWord("one two", false), { word: "one ", rest: "two" });
  assert.equal(F.takeWord("one", false), null);
  assert.deepEqual(F.takeWord("one", true), { word: "one", rest: "" });
  assert.equal(F.takeWord("", false), null);
});

test("statusSummary and bannerModel stay honest for ok, degraded, stale, unavailable and fetch errors", () => {
  const ok = F.applySnapshot(null, snapshot([agent()]));
  assert.deepEqual(F.statusSummary(ok), { tone: "ok", label: "Live", detail: "" });
  assert.equal(F.bannerModel(ok), null);

  const stale = F.applyFeed(ok, feedPayload([], { available: false, status: "unavailable", stale: true, error: "timeout" }), { nowMs: 2 });
  assert.equal(F.statusSummary(stale).label, "Unavailable");
  assert.equal(F.bannerModel(stale).kind, "error");
  assert.match(F.bannerModel(stale).text, /timeout\. Showing the last-known/i);

  const fetchErr = Object.assign({}, ok, { fetchError: "Network error" });
  const banner = F.bannerModel(fetchErr);
  assert.equal(banner.kind, "error");
  assert.match(banner.title, /Connection problem/);
  assert.match(banner.text, /last loaded view/);
  assert.equal(F.statusSummary(fetchErr).tone, "bad");
});

test("transitions describe working/blocked/finished in plain words for polite announcements", () => {
  const start = F.applySnapshot(null, snapshot([agent({ session_id: "s", name: "Engineer", state: "idle", active: false })]));
  const working = F.applyFeed(start, feedPayload([
    Object.assign({}, agent({ session_id: "s", name: "Engineer", state: "working", active: true }), { delta: { appended: "", replaced: true, reason: "changed" }, state_changed: true }),
  ]), { nowMs: 10 });
  assert.match(F.describeTransitions(working), /Engineer is working\./);
  const finished = F.applyFeed(working, feedPayload([
    Object.assign({}, idleAgent({ session_id: "s", name: "Engineer" }), { delta: { appended: "", replaced: true, reason: "cleared" }, state_changed: true }),
  ]), { nowMs: 20 });
  assert.match(F.describeTransitions(finished), /Engineer finished\./);
});

test("colourKey maps identity colours to CSS classes and falls back to stone", () => {
  assert.equal(F.colourKey("#ff8a4c"), "ember");
  assert.equal(F.colourKey("#4F8CFF"), "blue");
  assert.equal(F.colourKey("#86d9ae"), "sage");
  // Viz identity cyan is its own class (not stone and not Webmaster's teal).
  assert.equal(F.colourKey("#5fd4f4"), "cyan");
  assert.equal(F.colourKey("#5FD4F4"), "cyan");
  assert.equal(F.colourKey("#3fb6a8"), "teal");
  assert.notEqual(F.colourKey("#5fd4f4"), "stone");
  assert.notEqual(F.colourKey("#5fd4f4"), "teal");
  const viz = rosterAgent({ session_id: "viz", name: "Viz", role: "Viz", icon: "bot", colour: "#5fd4f4" });
  assert.equal(F.cardModel(viz, { viz }).colour, "cyan");
  assert.equal(F.colourKey("#123456"), "stone");
  assert.equal(F.colourKey(null), "stone");
});

// --- T-157: project + task presentation helpers -----------------------------

function realNode(overrides = {}) {
  return agent(Object.assign({
    title: "T-146 Windows update hint fix",
    project: { id: "demo", label: "Demo", matched: true, source: "task" },
    task: {
      id: "T-20261223-146",
      title: "Demo desktop: stale Windows update hint",
      status: "done — PR [#79](https://github.com/example/demo/pull/79) squash-merged `ce6154f`",
      source: "title",
    },
  }, overrides));
}

test("taskLabel builds compact id · title labels and truncates long titles", () => {
  assert.equal(F.taskLabel({ id: "T-20261223-146", title: "Emit the hint fix" }), "T-20261223-146 · Emit the hint fix");
  assert.equal(F.taskLabel({ id: "T-1" }), "T-1");
  assert.equal(F.taskLabel({ title: "Only a title" }), "Only a title");
  assert.equal(F.taskLabel(null), "");
  assert.equal(F.taskLabel({ id: " ", title: "  " }), "");
  const long = "Demo desktop: stale Windows update hint (" + "very long explanation ".repeat(20) + ")";
  const short = F.taskLabel({ id: "T-20261223-146", title: long }, 32);
  assert.ok(short.startsWith("T-20261223-146 · "));
  assert.ok(short.endsWith("…"));
  assert.ok(short.length <= "T-20261223-146 · ".length + 32);
  const ctx = F.nodeContext(agent({
    title: "T-1 long",
    project: null,
    task: { id: "T-1", title: long, status: "x ".repeat(200), source: "title" },
  }));
  assert.ok(ctx.taskTitle.endsWith(")"));
  assert.ok(ctx.taskStatus.length <= 160);
  assert.ok(ctx.taskStatus.endsWith("…"));
});

test("cleanTaskStatus strips markdown links/code/emphasis, collapses space and caps", () => {
  const clean = F.cleanTaskStatus("slice 1 merged `1bea6ae` (PR [#9](https://github.com/example/studio-dash/pull/9)); **live** verified");
  assert.equal(clean, "slice 1 merged 1bea6ae (PR #9); live verified");
  assert.equal(F.cleanTaskStatus("[Review](https://example.test/x)   done"), "Review done");
  assert.equal(F.cleanTaskStatus("![alt](https://e/x.png) ok"), "alt ok");
  assert.equal(F.cleanTaskStatus("__bold__ and `code`"), "bold and code");
  assert.equal(F.cleanTaskStatus(null), "");
  assert.equal(F.cleanTaskStatus("   "), "");
  const capped = F.cleanTaskStatus("word ".repeat(80), 40);
  assert.ok(capped.length <= 40);
  assert.ok(capped.endsWith("…"));
  assert.equal(capped.endsWith(" …"), false);
});

test("nodeContext resolves project, task line, fallback title, dedupe and honest nulls", () => {
  const ctx = F.nodeContext(realNode());
  assert.equal(ctx.project, "Demo");
  assert.equal(ctx.projectSource, "task");
  assert.equal(ctx.projectNote, "from task");
  assert.equal(ctx.projectMatched, true);
  assert.equal(ctx.taskId, "T-20261223-146");
  assert.equal(ctx.taskTitle, "Demo desktop: stale Windows update hint");
  assert.equal(ctx.taskNote, "from session title");
  assert.equal(ctx.taskStatus, "done — PR #79 squash-merged ce6154f");
  assert.equal(ctx.kind, "task");
  assert.equal(ctx.line, "T-20261223-146 · Demo desktop: stale Windows update hint");
  assert.equal(ctx.taskTitleDup, false);

  // No task -> fall back to session title; no project -> show nothing (never the directory basename).
  const bare = agent({ title: "Lab S2 site generator", project: null, task: null });
  const bctx = F.nodeContext(bare);
  assert.equal(bctx.project, "");
  assert.equal(bctx.projectNote, "");
  assert.equal(bctx.kind, "title");
  assert.equal(bctx.taskId, "");
  assert.equal(bctx.line, "Lab S2 site generator");

  // Studio fallback stays honest: label shown, matched false, note says folder fallback.
  const studio = idleAgent({
    title: "Studio Deep Convo.",
    project: { id: "studio", label: "Studio", matched: false, source: "path-fallback" },
    task: null,
  });
  const sctx = F.nodeContext(studio);
  assert.equal(sctx.project, "Studio");
  assert.equal(sctx.projectMatched, false);
  assert.equal(sctx.projectNote, "folder fallback");
  assert.equal(sctx.line, "Studio Deep Convo.");

  // Parent-inherited project/task notes.
  const inherited = idleAgent({
    title: "Child session",
    project: { id: "lab", label: "Lab", matched: true, source: "parent" },
    task: { id: "T-1", title: "Parent task", status: "queued", source: "parent" },
  });
  const ictx = F.nodeContext(inherited);
  assert.equal(ictx.projectNote, "inherited from parent");
  assert.equal(ictx.taskNote, "inherited from parent");

  // Session title equal to task title -> dedupe flag for the sheet heading.
  const dup = agent({ title: "Emit the thing", task: { id: "T-1", title: "  Emit   the thing ", status: "", source: "title" } });
  assert.equal(F.nodeContext(dup).taskTitleDup, true);

  // Legacy payloads without a top-level project fall back to location.project.label only.
  const legacy = agent({ project: undefined, task: null });
  delete legacy.project;
  assert.equal(F.nodeContext(legacy).project, "Dashboard");
  const unknownDir = agent({
    title: "Mystery",
    project: null,
    task: null,
    location: { directory: "/tmp/some/folder", project: { id: null, label: null, matched: false } },
  });
  assert.equal(F.nodeContext(unknownDir).project, "");
  assert.equal(F.projectLabel(realNode()), "Demo");
  assert.equal(F.projectLabel(unknownDir), "folder");

  // Snapshot preserves task/project fields untouched.
  const snapState = F.applySnapshot(null, snapshot([realNode({ session_id: "rt" })]));
  assert.equal(snapState.nodes.rt.project.label, "Demo");
  assert.equal(snapState.nodes.rt.task.id, "T-20261223-146");
  assert.equal(F.nodeContext(null).line, "");
});

// --- T-158: waiting state, edge flow follows the working child --------------

test("waiting: idle parent with a working child is waiting, counted separately from idle", () => {
  const state = F.applySnapshot(null, snapshot([
    idleAgent({ session_id: "parent", name: "Ember", role: "Studio Master", state: "idle", active: false }),
    agent({ session_id: "child", name: "Engineer", parent_id: "parent", state: "working", active: true }),
    idleAgent({ session_id: "rest", name: "Chief" }),
  ]));
  const nodes = state.nodes;
  assert.equal(F.isWaiting(nodes.parent, nodes), true);
  assert.equal(F.isWaiting(nodes.child, nodes), false);
  assert.equal(F.waitingLabel(nodes.parent, nodes), "waiting on Engineer");
  assert.equal(F.presentationState(nodes.parent, nodes), "waiting");
  const winfo = F.waitingInfo(nodes.parent, nodes);
  assert.deepEqual(winfo.names, ["Engineer"]);
  assert.equal(winfo.count, 1);

  const model = F.visualModel(state);
  assert.equal(model.counts.waiting, 1);
  assert.equal(model.counts.idle, 1);
  assert.equal(model.live.map((n) => n.session_id).includes("child"), true);
  assert.equal(model.context.map((n) => n.session_id).includes("parent"), true);
  assert.equal(model.groups.reduce((sum, g) => sum + g.count, 0), 1);
  assert.ok(model.waiting.parent && model.waiting.parent.label === "waiting on Engineer");

  const pills = F.summaryPills(model, state).map((p) => p[1]);
  assert.ok(pills.includes("1 waiting"));
  assert.ok(pills.includes("1 idle"));
  assert.equal(pills.includes("2 idle"), false);
  assert.ok(pills.includes("3 sessions"));

  const card = F.cardModel(nodes.parent, nodes);
  assert.equal(card.state, "waiting");
  assert.equal(card.stateText, "waiting on Engineer");
  assert.equal(card.waiting, true);
  assert.equal(card.shuttle.mode, "rest");
  assert.match(card.ariaLabel, /waiting on Engineer/);
});

test("waiting: several working children use count label; a working parent stays working", () => {
  const state = F.applySnapshot(null, snapshot([
    idleAgent({ session_id: "parent", name: "Ember" }),
    agent({ session_id: "c1", name: "Reviewer", parent_id: "parent", state: "working", active: true }),
    agent({ session_id: "c2", name: "Engineer", parent_id: "parent", state: "blocked", active: true }),
  ]));
  const nodes = state.nodes;
  const winfo = F.waitingInfo(nodes.parent, nodes);
  assert.equal(winfo.count, 2);
  assert.deepEqual(winfo.names, ["Engineer", "Reviewer"]);
  assert.equal(winfo.label, "waiting on 2 agents");
  assert.equal(F.cardModel(nodes.parent, nodes).stateText, "waiting on 2 agents");
  assert.equal(F.visualModel(state).counts.waiting, 1);

  const busyParent = F.applySnapshot(null, snapshot([
    agent({ session_id: "parent", name: "Ember", state: "working", active: true }),
    agent({ session_id: "c1", name: "Engineer", parent_id: "parent", state: "working", active: true }),
  ]));
  assert.equal(F.isWaiting(busyParent.nodes.parent, busyParent.nodes), false);
  assert.equal(F.presentationState(busyParent.nodes.parent, busyParent.nodes), "working");
  assert.equal(F.visualModel(busyParent).counts.waiting, 0);
  assert.equal(F.visualModel(busyParent).counts.working, 2);
});

test("edge flow follows the working child and stays stable across the parent's state flap", () => {
  function graphFor(parentState, parentActive) {
    return F.applySnapshot(null, snapshot([
      Object.assign(idleAgent({ session_id: "parent", name: "Ember" }), { state: parentState, active: parentActive }),
      agent({ session_id: "child", name: "Engineer", parent_id: "parent", state: "working", active: true }),
    ]));
  }
  const idleParent = graphFor("idle", false);
  const workingParent = graphFor("working", true);
  const mIdle = F.visualModel(idleParent);
  const mWork = F.visualModel(workingParent);
  assert.equal(mIdle.edges.length, 1);
  assert.equal(mIdle.edges[0].from, "parent");
  assert.equal(mIdle.edges[0].to, "child");
  assert.equal(mIdle.edges[0].active, true);
  assert.equal(mWork.edges[0].active, true);
  assert.equal(mIdle.edges[0].d, mWork.edges[0].d);
  // Reconcile plan: unchanged edge is kept untouched (its animation never restarts).
  const plan = F.edgeDiff(mIdle.edges, mWork.edges);
  assert.deepEqual(plan.kept, ["parent->child"]);
  assert.deepEqual(plan.updated, []);
  assert.deepEqual(plan.created, []);
  assert.equal(F.edgeFlowActive(workingParent.nodes.child, workingParent.nodes.parent), true);
  assert.equal(F.edgeFlowActive(idleAgent({ session_id: "c" }), workingParent.nodes.parent), false);

  // Not-foreground child shown as context (parent of a working grandchild): its incoming edge is static.
  const nested = F.applySnapshot(null, snapshot([
    agent({ session_id: "parent", name: "Ember", state: "working", active: true }),
    idleAgent({ session_id: "child", name: "Engineer", parent_id: "parent" }),
    agent({ session_id: "grand", name: "Reviewer", parent_id: "child", state: "working", active: true }),
  ]));
  const mNested = F.visualModel(nested);
  const edgeToChild = mNested.edges.find((e) => e.from === "parent" && e.to === "child");
  const edgeToGrand = mNested.edges.find((e) => e.from === "child" && e.to === "grand");
  assert.ok(edgeToChild);
  assert.equal(edgeToChild.active, false);
  assert.ok(edgeToGrand);
  assert.equal(edgeToGrand.active, true);

  // edgeDiff create/update/remove paths.
  assert.deepEqual(F.edgeDiff(mIdle.edges, []).removed, ["parent->child"]);
  assert.deepEqual(F.edgeDiff([], mIdle.edges).created, ["parent->child"]);
  const changed = [{ from: "parent", to: "child", d: mIdle.edges[0].d, active: false }];
  assert.deepEqual(F.edgeDiff(mIdle.edges, changed).updated, ["parent->child"]);
});

// --- T-159: word-driven shuttle, icon-first card model ----------------------

test("stream steps advance one per revealed word and drive a ping-pong shuttle", () => {
  const start = F.applySnapshot(null, snapshot([agent({ session_id: "s", activity: { kind: "text", text: "", streaming: true } })]));
  const fed = F.applyFeed(start, feedPayload([
    Object.assign({}, agent({ session_id: "s", activity: { kind: "text", text: "one two three four ", streaming: true } }),
      { delta: { appended: "one two three four ", replaced: false, reason: "appended" } }),
  ]), { nowMs: 1000 });
  assert.equal(fed.nodes.s.stream.steps, 0);
  let cur = fed;
  let t = 1000;
  for (let i = 0; i < 4; i++) {
    const res = F.tickStreams(cur, t, { wordMs: 60, holdMs: 700 });
    cur = res.state;
    t += 60;
  }
  assert.equal(cur.nodes.s.stream.steps, 4);
  assert.equal(cur.nodes.s.stream.buffer, "");
  const shuttle = F.shuttleModel(cur.nodes.s, cur.nodes);
  assert.equal(shuttle.mode, "bounce");
  assert.equal(shuttle.steps, 4);
  assert.equal(shuttle.pos, F.shuttlePosition(4));

  // Ping-pong boundaries: bounces off both ends and repeats deterministically.
  assert.equal(F.pingpong(0, 10), 0);
  assert.equal(F.pingpong(5, 10), 0.5);
  assert.equal(F.pingpong(10, 10), 1);
  assert.equal(F.pingpong(15, 10), 0.5);
  assert.equal(F.pingpong(20, 10), 0);
  assert.equal(F.shuttlePosition(0), 0);
  assert.equal(F.shuttlePosition(10), 10);
  assert.equal(F.shuttlePosition(11), 9);
  assert.equal(F.shuttlePosition(13), 7);
  assert.equal(F.shuttlePosition(20), 0);
  assert.equal(F.wordCount("  one  two\nthree "), 3);
  assert.equal(F.wordCount(""), 0);

  // Replaced delta resets the step count to the canonical word count.
  const replaced = F.applyFeed(cur, feedPayload([
    Object.assign({}, agent({ session_id: "s", activity: { kind: "text", text: "fresh words", streaming: true } }),
      { delta: { appended: "fresh words", replaced: true, reason: "changed" } }),
  ]), { nowMs: 2000 });
  assert.equal(replaced.nodes.s.stream.steps, 2);

  // Reduced-motion drain advances steps by the buffered real words (no invention).
  const buffered = F.applyFeed(replaced, feedPayload([
    Object.assign({}, agent({ session_id: "s", activity: { kind: "text", text: "fresh words plus more", streaming: true } }),
      { delta: { appended: " plus more", replaced: false, reason: "appended" } }),
  ]), { nowMs: 3000 });
  const drained = F.drainStreams(buffered);
  assert.equal(drained.nodes.s.stream.buffer, "");
  assert.ok(drained.nodes.s.stream.steps >= 4);
});

test("shuttle modes: tool sweep, starting sweep, idle/waiting rest, deterministic static fill", () => {
  const toolNode = agent({ activity: { kind: "tool", text: "", tool: "bash", tool_status: "running", streaming: false } });
  assert.equal(F.shuttleMode(toolNode, { ses_1: toolNode }), "sweep");
  assert.equal(F.shuttleModel(toolNode, { ses_1: toolNode }).sweep, true);
  const toolStreaming = agent({ activity: { kind: "tool", text: "", tool: "read", tool_status: "streaming", streaming: false } });
  assert.equal(F.shuttleModel(toolStreaming, { ses_1: toolStreaming }).mode, "sweep");
  const toolDone = agent({ activity: { kind: "tool", text: "", tool: "bash", tool_status: "completed", streaming: false } });
  assert.equal(F.shuttleModel(toolDone, { ses_1: toolDone }).mode, "sweep");
  const idleTool = idleAgent({ session_id: "ses_3", activity: { kind: "tool", text: "", tool: "bash", tool_status: "completed", streaming: false } });
  assert.equal(F.shuttleModel(idleTool, { ses_3: idleTool }).mode, "rest");
  const starting = agent({ activity: { kind: "text", text: "starting…", starting: true, streaming: true } });
  assert.equal(F.shuttleMode(starting, { ses_1: starting }), "sweep");
  const noActivity = agent({ state: "working", active: true, activity: null });
  assert.equal(F.shuttleMode(noActivity, { ses_1: noActivity }), "sweep");

  const idle = idleAgent({ session_id: "ses_2", activity: { kind: "text", text: "old text", streaming: false } });
  const idleShuttle = F.shuttleModel(idle, { ses_2: idle });
  assert.equal(idleShuttle.mode, "rest");
  assert.equal(idleShuttle.pos, 0);
  assert.equal(idleShuttle.fill, 0);

  // Waiting parent rests (no shuttle motion while waiting on a child).
  const nodes = {
    p: idleAgent({ session_id: "p" }),
    c: agent({ session_id: "c", parent_id: "p", state: "working", active: true }),
  };
  assert.equal(F.shuttleModel(nodes.p, nodes).mode, "rest");

  // Static fill fraction: bounded, deterministic, monotonic until the recent-word cap.
  for (let i = 0; i <= 20; i++) {
    const fill = F.shuttleFill(i);
    assert.ok(fill >= 0 && fill <= 10);
    assert.equal(fill, F.shuttleFill(i));
  }
  assert.equal(F.shuttleFill(0), 0);
  assert.ok(F.shuttleFill(1) >= 1);
  assert.equal(F.shuttleFill(6), 5);
  assert.equal(F.shuttleFill(12), 10);
  assert.equal(F.shuttleFill(50), 10);
});

test("icon-only model carries no visible text or card chrome; aria/title/sheet keep everything", () => {
  const node = realNode({
    session_id: "c1",
    name: "Engineer",
    role: "Engineer",
    state: "working",
    active: true,
    activity: { kind: "text", text: "Reading the ledger now and writing the test", streaming: true },
  });
  const nodes = { c1: node };
  const card = F.cardModel(node, nodes);
  // No visible text on the icon face, no card container motion.
  assert.equal(card.visibleText, "");
  assert.equal("name" in card, false);
  assert.equal("role" in card, false);
  assert.equal("project" in card, false);
  assert.equal("taskLine" in card, false);
  assert.equal("activity" in card, false);
  assert.equal(card.bob, false);
  assert.equal(card.state, "working");
  assert.equal(card.waiting, false);
  assert.equal(card.cue.ring, "solid");
  assert.equal(card.cue.pulse, true);
  assert.equal(card.cue.badge, "");
  assert.equal(card.iconBob, true);
  assert.equal(card.iconPos, card.shuttle.pos);
  const visible = JSON.stringify({ s: card.stateText, sh: card.shuttle, c: card.cue });
  assert.equal(visible.includes("Reading the ledger"), false);
  assert.equal(visible.includes("Demo"), false);
  // Accessible name + hover title still carry name, role, project, task, state and activity.
  assert.match(card.ariaLabel, /Engineer/);
  assert.match(card.ariaLabel, /Demo/);
  assert.match(card.ariaLabel, /T-20261223-146/);
  assert.match(card.ariaLabel, /Reading the ledger now/);
  assert.match(card.title, /Reading the ledger now/);
  // Detail sheet view still exposes the full activity text.
  assert.match(F.activityView(node).text, /Reading the ledger now/);
  // Tool activity: sweep mode + readable aria label.
  const tool = agent({ session_id: "t", state: "working", active: true, activity: { kind: "tool", text: "", tool: "bash", tool_status: "running", streaming: false } });
  const toolCard = F.cardModel(tool, { t: tool });
  assert.match(toolCard.ariaLabel, /tool: bash running/);
  assert.equal(toolCard.shuttle.mode, "sweep");
  assert.equal(toolCard.iconSweep, true);
  // State cues are shape/pulse based, never colour-only.
  const waitNodes = { p: idleAgent({ session_id: "p" }), c: agent({ session_id: "c", parent_id: "p", state: "working", active: true }) };
  const waitCard = F.cardModel(waitNodes.p, waitNodes);
  assert.equal(waitCard.state, "waiting");
  assert.equal(waitCard.cue.ring, "dashed");
  assert.equal(waitCard.cue.badge, "dots");
  assert.equal(waitCard.cue.pulse, false);
  assert.equal(waitCard.iconBob, false);
  assert.equal(waitCard.iconPos, 0);
  assert.equal(waitCard.shuttle.mode, "rest");
  assert.equal(waitCard.bob, false);
  const blockCard = F.cardModel(agent({ session_id: "b", state: "blocked", active: true }), { b: agent({ session_id: "b", state: "blocked", active: true }) });
  assert.equal(blockCard.cue.ring, "double");
  assert.equal(blockCard.cue.badge, "pause");
  const errNode = agent({ session_id: "e", state: "error", active: false, activity: null });
  const errCard = F.cardModel(errNode, { e: errNode });
  assert.equal(errCard.cue.badge, "alert");
  assert.equal(errCard.iconBob, false);
  const unk = idleAgent({ session_id: "u", state: "unknown" });
  const unkCard = F.cardModel(unk, { u: unk });
  assert.equal(unkCard.cue.ring, "dashed");
  assert.equal(unkCard.cue.badge, "dash");
  const idleCard = F.cardModel(idleAgent({ session_id: "i" }), { i: idleAgent({ session_id: "i" }) });
  assert.equal(idleCard.cue.ring, "none");
  assert.equal(idleCard.iconBob, false);
  assert.equal(idleCard.bob, false);
});

test("icon position model: ping-pong per step, rest, sweep and reduced-motion static", () => {
  const working = agent({
    session_id: "w",
    state: "working",
    active: true,
    stream: { shown: "a b c", buffer: "", nextAt: null, tailAt: null, steps: 3 },
  });
  const m = F.shuttleModel(working, { w: working });
  assert.equal(m.mode, "bounce");
  assert.equal(m.iconPos, F.shuttlePosition(3));
  assert.equal(m.iconPos, 3);
  assert.equal(m.iconBob, true);
  assert.equal(m.iconSweep, false);
  assert.equal(m.reducedPos, 0);
  assert.equal(m.reducedFill, m.fill);

  // Steps past the end bounce back (10 -> 9 -> 0) without leaving the lane.
  for (const step of [0, 5, 10, 11, 15, 20]) {
    const n = agent({ session_id: "n", state: "working", active: true, stream: { shown: "x", buffer: "", nextAt: null, tailAt: null, steps: step } });
    const sm = F.shuttleModel(n, { n });
    assert.equal(sm.iconPos, F.shuttlePosition(step));
    assert.ok(sm.iconPos >= 0 && sm.iconPos <= 10);
  }

  const rest = idleAgent({ session_id: "i" });
  const rm = F.shuttleModel(rest, { i: rest });
  assert.equal(rm.mode, "rest");
  assert.equal(rm.iconPos, 0);
  assert.equal(rm.iconBob, false);
  assert.equal(rm.iconSweep, false);
  assert.equal(rm.reducedPos, 0);

  const sweepNode = agent({
    session_id: "t",
    state: "working",
    active: true,
    activity: { kind: "tool", text: "", tool: "bash", tool_status: "running", streaming: false },
  });
  const sm = F.shuttleModel(sweepNode, { t: sweepNode });
  assert.equal(sm.mode, "sweep");
  assert.equal(sm.iconSweep, true);
  assert.equal(sm.iconBob, true);
});

// --- T-162: calm empty state, quota hint, focus helper, project match note --

test("floorEmptyModel: all-idle and zero sessions show the calm card; live/waiting/blocked do not", () => {
  const idleState = F.applySnapshot(null, snapshot([
    idleAgent({ session_id: "a" }),
    agent({ session_id: "e", state: "error", active: false, outcome: "failed", activity: null }),
  ]));
  const e1 = F.floorEmptyModel(idleState, F.visualModel(idleState));
  assert.equal(e1.calm, true);
  assert.equal(e1.healthy, true);
  assert.equal(e1.title, "No agents running at this time.");
  assert.match(e1.subline, /The Studio is idle\. Agents appear here when work is running\./);
  assert.equal(e1.quota, false);
  assert.equal(e1.quotaLine, "");
  assert.equal(e1.total, 2);
  assert.equal(e1.errors, 1);
  assert.equal(e1.idle, 1);
  assert.match(e1.countsLine, /2 sessions/);
  assert.match(e1.countsLine, /1 error/);

  const emptyState = F.applySnapshot(null, snapshot([]));
  const e0 = F.floorEmptyModel(emptyState, F.visualModel(emptyState));
  assert.equal(e0.calm, true);
  assert.equal(e0.total, 0);
  assert.equal(e0.errors, 0);
  assert.equal(e0.countsLine, "");
  assert.equal(e0.quota, false);

  const liveState = F.applySnapshot(null, snapshot([agent({ session_id: "w", state: "working", active: true })]));
  assert.equal(F.floorEmptyModel(liveState, F.visualModel(liveState)).calm, false);

  const waitState = F.applySnapshot(null, snapshot([
    idleAgent({ session_id: "p" }),
    agent({ session_id: "c", parent_id: "p", state: "working", active: true }),
  ]));
  assert.equal(F.floorEmptyModel(waitState, F.visualModel(waitState)).calm, false);

  const blockedState = F.applySnapshot(null, snapshot([agent({ session_id: "b", state: "blocked", active: true })]));
  assert.equal(F.floorEmptyModel(blockedState, F.visualModel(blockedState)).calm, false);
});

test("floorEmptyModel: unavailable/degraded/stale/connection never show the calm card", () => {
  const base = F.applySnapshot(null, snapshot([idleAgent({ session_id: "a" })]));
  const vm = F.visualModel(base);
  const uuid = "2026-12-24T10:00:00Z";
  const unavailable = F.applyFeed(base, {
    ok: true, generated_at: uuid, revision: 6, since: 5, since_applied: true, reset: false,
    available: false, status: "unavailable", stale: true, degraded: false, error: "OpenCode timed out",
    last_success_at: uuid, sources: {}, interval_ms: 1000, agents: [], removed: [],
  }, { nowMs: 1 });
  assert.equal(F.floorEmptyModel(unavailable, F.visualModel(unavailable)).calm, false);
  const degraded = Object.assign({}, base, { degraded: true, status: "degraded" });
  assert.equal(F.floorEmptyModel(degraded, F.visualModel(degraded)).calm, false);
  const stale = Object.assign({}, base, { stale: true });
  assert.equal(F.floorEmptyModel(stale, F.visualModel(stale)).calm, false);
  const fetchErr = Object.assign({}, base, { fetchError: "Network error" });
  assert.equal(F.floorEmptyModel(fetchErr, vm).calm, false);
  assert.equal(F.floorEmptyModel(null, vm).calm, false);
});

test("quotaLimitReached detects real quota/token-limit error text only", () => {
  assert.equal(F.quotaLimitReached({ e: agent({ state: "error", active: false, outcome: "failed", activity_error: "Workspace usage limit reached — try again later" }) }), true);
  assert.equal(F.quotaLimitReached({ o: agent({ state: "error", active: false, outcome: "insufficient quota" }) }), true);
  assert.equal(F.quotaLimitReached({ t: agent({ state: "error", active: false, outcome: "failed", activity_error: "token limit exceeded" }) }), true);

  const state = F.applySnapshot(null, snapshot([
    agent({ session_id: "q", state: "error", active: false, outcome: "failed", activity: { kind: "text", text: "Workspace usage limit reached", streaming: false } }),
  ]));
  const e = F.floorEmptyModel(state, F.visualModel(state));
  assert.equal(e.calm, true);
  assert.equal(e.quota, true);
  assert.equal(e.quotaLine, "Model quota or token limit reached — agents will reappear when usage resets.");

  // Positive phrasings kept: workspace usage limit, usage limit, token limit, quota exceeded.
  assert.equal(F.quotaLimitReached({ a: agent({ state: "error", outcome: "failed", activity_error: "Workspace usage limit reached" }) }), true);
  assert.equal(F.quotaLimitReached({ b: agent({ state: "error", outcome: "failed", activity_error: "usage limit reached" }) }), true);
  assert.equal(F.quotaLimitReached({ c: agent({ state: "error", outcome: "failed", activity_error: "token limit reached" }) }), true);
  assert.equal(F.quotaLimitReached({ d: agent({ state: "error", outcome: "failed", activity_error: "quota exceeded" }) }), true);
  assert.equal(F.quotaLimitReached({ e: agent({ state: "error", outcome: "failed", activity_error: "model quota reached" }) }), true);

  // Tightened regex: bare/disk quota or quota settings on a failed session is not a model limit.
  assert.equal(F.quotaLimitReached({ d1: agent({ state: "error", outcome: "failed", activity_error: "disk quota" }) }), false);
  assert.equal(F.quotaLimitReached({ d2: agent({ state: "error", outcome: "failed", activity_error: "quota settings" }) }), false);
  assert.equal(F.quotaLimitReached({ d3: agent({ state: "error", outcome: "failed", activity: { kind: "text", text: "please check disk quota", streaming: false } }) }), false);
  assert.equal(F.quotaLimitReached({ d4: agent({ state: "error", outcome: "interrupted", activity_error: "failed to read quota settings" }) }), false);
  assert.equal(F.quotaLimitReached({ d5: agent({ state: "error", outcome: "failed", activity_error: "could not inspect storage quota" }) }), false);

  // Non-error idle activity that merely mentions quota does not trigger the hint.
  const idleChat = {
    i: idleAgent({
      session_id: "i", state: "idle", active: false, outcome: "succeeded",
      activity: { kind: "text", text: "we should check the quota design", streaming: false },
    }),
  };
  assert.equal(F.quotaLimitReached(idleChat), false);
  // Generic errors without quota wording do not trigger it.
  assert.equal(F.quotaLimitReached({ g: agent({ state: "error", outcome: "failed", activity_error: "messages unavailable" }) }), false);
  assert.equal(F.quotaLimitReached({ p: agent({ state: "error", outcome: "failed", activity_error: "workspace quota" }) }), true);
  assert.equal(F.quotaLimitReached({}), false);
});

test("summaryPills are minimal and honest when nothing is live", () => {
  const state = F.applySnapshot(null, snapshot([
    idleAgent({ session_id: "a" }),
    idleAgent({ session_id: "b" }),
    agent({ session_id: "e", state: "error", active: false, outcome: "failed", activity: null }),
  ]));
  const pills = F.summaryPills(F.visualModel(state), state).map((p) => p[1]);
  assert.deepEqual(pills, ["3 sessions", "1 error", "2 idle"]);
  const zero = F.applySnapshot(null, snapshot([]));
  assert.deepEqual(F.summaryPills(F.visualModel(zero), zero), []);
});

// --- T-173: core roster always visible as distinct resting orbs -----------------

test("roster resting node keeps its own quiet orb, never buried in idle hubs", () => {
  const state = F.applySnapshot(null, snapshot([
    rosterAgent({ session_id: "chief", name: "Chief" }),
    idleAgent({ session_id: "hub1", name: "Demo", location: { directory: "~/Projects/Demo", project: { id: "demo", label: "Demo", matched: true } } }),
    idleAgent({ session_id: "hub2", name: "Lab", location: { directory: "~/Projects/Lab", project: { id: null, label: "Lab", matched: false } } }),
    agent({ session_id: "eng", name: "Engineer", role: "Engineer", agent: "engineer", state: "working", active: true, roster: true, colour: "#4f8cff" }),
    agent({ session_id: "rev", name: "Reviewer", role: "Reviewer", agent: "reviewer", state: "blocked", active: true, roster: true }),
  ]));
  const vm = F.visualModel(state);
  assert.deepEqual(vm.live.map((n) => n.session_id).sort(), ["eng", "rev"]);
  assert.deepEqual(vm.resting.map((n) => n.session_id), ["chief"]);
  assert.deepEqual(
    vm.graphNodes.map((e) => [e.node.session_id, e.resting, e.context]),
    [["eng", false, false], ["rev", false, false], ["chief", true, false]]
  );
  // Non-roster idle sessions still cluster by project; the roster rep is not in any hub.
  assert.equal(vm.groups.length, 2);
  assert.equal(vm.groups.every((g) => g.bucket === "idle"), true);
  assert.equal(vm.groups.some((g) => g.nodes.some((n) => n.session_id === "chief")), false);
  assert.equal(vm.groups.reduce((sum, g) => sum + g.count, 0), 2);
  assert.deepEqual(vm.groups.map((g) => g.label).sort(), ["Demo", "Lab"]);
  // Counts stay honest: roster idle/working/blocked count exactly once.
  assert.equal(vm.counts.total, 5);
  assert.equal(vm.counts.working, 1);
  assert.equal(vm.counts.blocked, 1);
  assert.equal(vm.counts.idle, 3);
  const pills = F.summaryPills(vm, state).map((p) => p[1]);
  assert.deepEqual(pills, ["1 working", "1 blocked", "3 idle", "5 sessions", "3 projects"]);
  assert.equal(F.isRoster(state.nodes.chief), true);
  assert.equal(F.isRoster(state.nodes.hub1), false);
  assert.equal(F.isRosterResting(state.nodes.chief, state.nodes), true);
  assert.equal(F.isRosterResting(state.nodes.eng, state.nodes), false);
  assert.equal(F.isForeground(state.nodes.eng), true);
  assert.equal(F.presentationState(state.nodes.chief, state.nodes), "resting");
  assert.equal(F.presentationState(state.nodes.eng, state.nodes), "working");

  const nowMs = Date.parse("2026-12-24T08:34:00Z");
  const card = F.cardModel(state.nodes.chief, state.nodes, { nowMs });
  assert.equal(card.state, "resting");
  assert.equal(card.stateText, "resting");
  assert.equal(card.resting, true);
  assert.equal(card.roster, true);
  assert.equal(card.cue.ring, "hollow");
  assert.equal(card.cue.pulse, false);
  assert.equal(card.cue.badge, "");
  assert.equal(card.shuttle.mode, "rest");
  assert.equal(card.iconBob, false);
  assert.match(card.ariaLabel, /Chief — Coordinator/);
  assert.match(card.ariaLabel, /resting/);
  assert.match(card.ariaLabel, /roster/);
  assert.match(card.ariaLabel, /last seen 2 d ago/);
  assert.match(card.ariaLabel, /Studio/);
  assert.match(card.ariaLabel, /T-20261223-901/);
  assert.match(card.title, /Chief/);
  // Without a reference now the pure model uses a deterministic absolute UTC stamp.
  const absCard = F.cardModel(state.nodes.chief, state.nodes);
  assert.match(absCard.ariaLabel, /last seen 2026-12-22 20:34 UTC/);
  assert.deepEqual(F.stateCue("resting"), { ring: "hollow", pulse: false, badge: "" });
  assert.equal(F.stateLabel("resting"), "resting");
});

test("roster working/waiting behave as foreground/waiting; resting roster edges stay without flow", () => {
  // Roster idle with a working child is waiting (context), not resting.
  const waitingState = F.applySnapshot(null, snapshot([
    rosterAgent({ session_id: "chief" }),
    agent({ session_id: "eng", name: "Engineer", roster: true, parent_id: "chief", state: "working", active: true }),
  ]));
  const wvm = F.visualModel(waitingState);
  assert.equal(wvm.resting.length, 0);
  assert.deepEqual(wvm.context.map((n) => n.session_id), ["chief"]);
  assert.equal(F.presentationState(waitingState.nodes.chief, waitingState.nodes), "waiting");
  assert.equal(wvm.counts.waiting, 1);
  assert.deepEqual(wvm.edges, [{ from: "chief", to: "eng", active: true }]);

  // Working parent -> resting roster child: edge is kept as a static target (no flow).
  const edgeState = F.applySnapshot(null, snapshot([
    agent({ session_id: "eng", name: "Engineer", roster: true, state: "working", active: true }),
    rosterAgent({ session_id: "chief", parent_id: "eng" }),
  ]));
  const evm = F.visualModel(edgeState);
  assert.deepEqual(evm.resting.map((n) => n.session_id), ["chief"]);
  assert.deepEqual(evm.edges, [{ from: "eng", to: "chief", active: false }]);
  assert.equal(evm.edges[0].active, false);
  // Both graph nodes are laid out; the resting node gets a roster-band cell below the main pod.
  const layout = F.layoutFloor(evm);
  assert.ok(layout.nodes.eng && layout.nodes.chief);
  assert.ok(layout.nodes.chief.y > layout.nodes.eng.y);
  assert.ok(layout.rosterLabel);
  assert.equal(layout.empty, false);

  // Inactive errored/unknown roster reps rest quietly but stay counted in the error/unknown pills.
  const errState = F.applySnapshot(null, snapshot([
    rosterAgent({ session_id: "chief", state: "error", active: false, outcome: "failed", activity: null }),
    rosterAgent({ session_id: "viz", name: "Viz", role: "Viz", agent: "viz", state: "unknown", active: false, icon: "palette", colour: "#e879a6" }),
  ]));
  const errVm = F.visualModel(errState);
  assert.deepEqual(errVm.resting.map((n) => n.session_id).sort(), ["chief", "viz"]);
  assert.equal(errVm.groups.length, 0);
  assert.equal(errVm.counts.error, 1);
  assert.equal(errVm.counts.unknown, 1);
  const errCard = F.cardModel(errState.nodes.chief, errState.nodes);
  assert.equal(errCard.state, "resting");
  assert.equal(errCard.stateText, "resting · error");
  assert.match(errCard.ariaLabel, /resting — error — roster/);
});

test("calm state keeps roster resting orbs; zero sessions invent nothing", () => {
  const calmState = F.applySnapshot(null, snapshot([
    rosterAgent({ session_id: "chief", name: "Chief" }),
    rosterAgent({ session_id: "radar", name: "Radar", role: "Radar", agent: "radar", icon: "radar", colour: "#f2a93b" }),
  ]));
  const vm = F.visualModel(calmState);
  assert.equal(vm.live.length, 0);
  assert.deepEqual(vm.resting.map((n) => n.name), ["Chief", "Radar"]);
  assert.equal(vm.groups.length, 0);
  const empty = F.floorEmptyModel(calmState, vm);
  assert.equal(empty.calm, true);
  assert.equal(empty.total, 2);
  assert.equal(empty.idle, 2);
  assert.equal(empty.title, "No agents running at this time.");
  assert.equal(empty.countsLine, "2 sessions · 2 idle");
  const pills = F.summaryPills(vm, calmState).map((p) => p[1]);
  assert.deepEqual(pills, ["2 sessions", "2 idle"]);

  // Calm + non-roster idle sessions: roster orb stays visible, other sessions stay grouped.
  const mixed = F.applySnapshot(null, snapshot([
    rosterAgent({ session_id: "chief" }),
    idleAgent({ session_id: "hub", name: "Demo", location: { directory: "~/Projects/Demo", project: { id: "demo", label: "Demo", matched: true } } }),
  ]));
  const mvm = F.visualModel(mixed);
  assert.deepEqual(mvm.resting.map((n) => n.session_id), ["chief"]);
  assert.equal(mvm.groups.length, 1);
  assert.equal(mvm.groups[0].count, 1);
  assert.equal(F.floorEmptyModel(mixed, mvm).calm, true);
  assert.deepEqual(F.summaryPills(mvm, mixed).map((p) => p[1]), ["2 sessions", "2 idle"]);

  // Zero-session install: calm card only, no resting roster nodes invented.
  const zero = F.applySnapshot(null, snapshot([]));
  const zvm = F.visualModel(zero);
  assert.equal(zvm.resting.length, 0);
  assert.equal(zvm.graphNodes.length, 0);
  const zempty = F.floorEmptyModel(zero, zvm);
  assert.equal(zempty.calm, true);
  assert.equal(zempty.total, 0);
  assert.equal(zempty.countsLine, "");
  assert.equal(F.layoutFloor(zvm).empty, true);
});

test("layoutFloor places the resting roster band without overlap and keeps hubs in bounds", () => {
  const state = F.applySnapshot(null, snapshot([
    agent({ session_id: "eng", name: "Engineer", roster: true, state: "working", active: true }),
    rosterAgent({ session_id: "chief" }),
    idleAgent({ session_id: "hub1", name: "Demo", location: { directory: "~/Projects/Demo", project: { id: "demo", label: "Demo", matched: true } } }),
    idleAgent({ session_id: "hub2", name: "Lab", location: { directory: "~/Projects/Lab", project: { id: null, label: "Lab", matched: false } } }),
  ]));
  const layout = F.layoutFloor(F.visualModel(state));
  assert.deepEqual(Object.keys(layout.nodes).sort(), ["chief", "eng"]);
  assert.ok(layout.rosterLabel);
  assert.equal(layout.hubs.length, 2);
  const boxes = [];
  Object.keys(layout.nodes).forEach((id) => {
    const pos = layout.nodes[id];
    assert.ok(pos.x >= 0 && pos.y >= 0, "node in bounds");
    assert.ok(pos.x + pos.width <= layout.width, "node x in stage");
    assert.ok(pos.y + pos.height <= layout.height, "node y in stage");
    boxes.push(pos);
  });
  layout.hubs.forEach((hub) => {
    assert.ok(hub.x >= 0 && hub.x + hub.width <= layout.width);
    assert.ok(hub.y >= 0 && hub.y + hub.height <= layout.height);
    boxes.push(hub);
  });
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const overlap = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
      assert.equal(overlap, false, "boxes must not overlap");
    }
  }
});

test("structureSignature skips live updated_ms churn but keeps resting roster time", () => {
  const live = (updatedMs, extra = {}) => agent(Object.assign({
    session_id: "eng", name: "Engineer", role: "Engineer", roster: true, state: "working", active: true,
    timestamps: {
      created_at: "2026-12-24T07:00:00Z",
      updated_at: new Date(updatedMs).toISOString(),
      busy_at: "2026-12-24T07:00:00Z",
      idle_at: null,
      updated_ms: updatedMs,
    },
  }, extra));
  const resting = (updatedMs) => rosterAgent({
    session_id: "chief",
    timestamps: {
      created_at: "2026-12-22T18:00:00Z",
      updated_at: new Date(updatedMs).toISOString(),
      busy_at: null,
      idle_at: new Date(updatedMs).toISOString(),
      updated_ms: updatedMs,
    },
  });
  const stateA = F.applySnapshot(null, snapshot([live(1000), resting(500)]));
  const stateB = F.applySnapshot(null, snapshot([live(9000), resting(500)]));
  const sigA = F.structureSignature(stateA, "graph", F.visualModel(stateA));
  const sigB = F.structureSignature(stateB, "graph", F.visualModel(stateB));
  // Live timestamps advance on every activity update: the graph structure must not rebuild.
  assert.equal(sigA, sigB);
  // A resting roster entry's timestamp is structural (quiet time/last-seen): still changes.
  const stateC = F.applySnapshot(null, snapshot([live(9000), resting(8000)]));
  assert.notEqual(sigA, F.structureSignature(stateC, "graph", F.visualModel(stateC)));
  // Real state changes still rebuild.
  const stateD = F.applySnapshot(null, snapshot([live(9000, { state: "blocked" }), resting(500)]));
  assert.notEqual(sigA, F.structureSignature(stateD, "graph", F.visualModel(stateD)));
  assert.equal(F.structureSignature(null, "graph", null), "");
});

test("roster last-seen helpers read real timestamps only", () => {
  const node = rosterAgent({ session_id: "chief" });
  const ms = F.lastSeenMs(node);
  assert.equal(ms, Date.parse("2026-12-22T20:34:00Z"));
  assert.equal(F.utcStamp(ms), "2026-12-22 20:34 UTC");
  assert.equal(F.relativeTime(ms, ms + 20 * 1000), "just now");
  assert.equal(F.relativeTime(ms, ms + 12 * 60 * 1000), "12 min ago");
  assert.equal(F.relativeTime(ms, ms + 3 * 3600 * 1000), "3 h ago");
  assert.equal(F.relativeTime(ms, ms + 2 * 86400 * 1000), "2 d ago");
  assert.equal(F.relativeTime(ms, ms + 30 * 86400 * 1000), "2026-12-22");
  assert.equal(F.relativeTime(ms), "2026-12-22 20:34 UTC");
  assert.equal(F.lastSeenLabel(node, ms + 3600 * 1000), "last seen 1 h ago");
  // Falls back to updated_at when updated_ms is absent; nothing invented when both are absent.
  const isoOnly = rosterAgent({ session_id: "iso", timestamps: { updated_at: "2026-12-22T20:34:00Z" } });
  assert.equal(F.lastSeenMs(isoOnly), Date.parse("2026-12-22T20:34:00Z"));
  const none = rosterAgent({ session_id: "none", timestamps: {} });
  assert.equal(F.lastSeenMs(none), null);
  assert.equal(F.lastSeenLabel(none), "");
  assert.equal(F.cardModel(none, { none }).ariaLabel.includes("last seen"), false);
});

test("focus key and project-match note helpers stay honest", () => {
  assert.equal(F.focusKeyFromDataset({ id: "ses_1" }), "ses_1");
  assert.equal(F.focusKeyFromDataset({ key: "Demo|idle" }), "Demo|idle");
  assert.equal(F.focusKeyFromDataset({ id: "calm-resting" }), "calm-resting");
  assert.equal(F.focusKeyFromDataset({}), "");
  assert.equal(F.focusKeyFromDataset(null), "");

  const studio = idleAgent({ project: { id: "studio", label: "Studio", matched: false, source: "path-fallback" } });
  assert.equal(F.projectMatchNote(studio), "");
  const unmatched = idleAgent({ project: { id: null, label: "Blood", matched: false, source: "path-fallback" } });
  assert.equal(F.projectMatchNote(unmatched), "not a registered project");
  const matched = agent({ project: { id: "demo", label: "Demo", matched: true, source: "task" } });
  assert.equal(F.projectMatchNote(matched), "");
  assert.equal(F.projectMatchNote(idleAgent({ project: null })), "");
  assert.equal(F.projectMatchNote(null), "");
});

// --- T-167: particle overlay model (bezier flow along real parent_id edges) -------------

function curveEdge(from, to, sx, sy, cx, cy, ex, ey) {
  return {
    from,
    to,
    active: true,
    d: `M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}`,
    start: { x: sx, y: sy },
    control: { x: cx, y: cy },
    end: { x: ex, y: ey },
  };
}

test("layoutFloor exposes additive bezier coordinates matching the SVG d path", () => {
  const state = F.applySnapshot(null, snapshot([
    agent({ session_id: "p", name: "Ember", parent_id: null }),
    agent({ session_id: "c1", name: "Engineer", parent_id: "p" }),
    agent({ session_id: "c2", name: "Reviewer", parent_id: "p" }),
  ]));
  const layout = F.layoutFloor(F.visualModel(state));
  assert.equal(layout.edges.length, 2);
  for (const edge of layout.edges) {
    assert.ok(edge.start && edge.control && edge.end, "additive curve points present");
    assert.equal(edge.d, `M ${edge.start.x} ${edge.start.y} Q ${edge.control.x} ${edge.control.y} ${edge.end.x} ${edge.end.y}`);
    for (const point of [edge.start, edge.control, edge.end]) {
      assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y));
    }
    // t=0 / t=1 sit exactly on the rounded SVG endpoints.
    assert.deepEqual(P.bezierPoint(edge, 0), edge.start);
    assert.deepEqual(P.bezierPoint(edge, 1), edge.end);
  }
});

test("particles: quadratic bezier evaluation and zero-length edges stay finite", () => {
  const edge = curveEdge("a", "b", 0, 0, 50, -40, 100, 0);
  assert.deepEqual(P.bezierPoint(edge, 0), { x: 0, y: 0 });
  assert.deepEqual(P.bezierPoint(edge, 0.5), { x: 50, y: -20 });
  assert.deepEqual(P.bezierPoint(edge, 1), { x: 100, y: 0 });
  assert.ok(Math.abs(P.bezierLength(edge) - 109.73964629863505) < 1e-6);

  const zero = curveEdge("a", "b", 10, 10, 10, 10, 10, 10);
  const mid = P.bezierPoint(zero, 0.5);
  assert.ok(Number.isFinite(mid.x) && Number.isFinite(mid.y));
  assert.deepEqual(mid, { x: 10, y: 10 });
  assert.equal(P.bezierLength(zero), 0);

  // Missing/garbage geometry never yields NaN coordinates.
  const missing = { from: "a", to: "b", start: null, control: { x: "x" }, end: undefined };
  const p = P.bezierPoint(missing, 0.5);
  assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
});

test("particles: t advance is delta-time frame-rate independent, wraps and clamps dt", () => {
  const t0 = P.advanceT(0.2, 1, 0.5, 0.1);
  assert.ok(Math.abs(t0 - 0.25) < 1e-12);
  const twice = P.advanceT(P.advanceT(0.2, 1, 0.5, 0.1), 1, 0.5, 0.1);
  const big = P.advanceT(0.2, 1, 0.5, 0.2);
  assert.ok(Math.abs(twice - big) < 1e-12, "two dt steps equal one 2*dt step");
  assert.ok(Math.abs(P.advanceT(0.9, 1, 0.5, 0.2)) < 1e-9, "wraps at the forward end");
  assert.ok(Math.abs(P.advanceT(0.9, 1, 1, 0.2) - 0.1) < 1e-12);
  assert.ok(Math.abs(P.advanceT(0.05, -1, 1, 0.2) - 0.85) < 1e-12);
  assert.equal(P.advanceT(0.3, 1, 0.5, 0), 0.3);
  assert.equal(P.clampDt(16), 0.016);
  assert.equal(P.clampDt(500), P.MAX_DT_MS / 1000);
  assert.equal(P.clampDt(-10), 0);
  assert.equal(P.clampDt("nope"), 0);
});

test("particles: state profiles order density and speed working > waiting > idle > error", () => {
  const w = P.flowProfile("working");
  const wait = P.flowProfile("waiting");
  const block = P.flowProfile("blocked");
  const idle = P.flowProfile("idle");
  const err = P.flowProfile("error");
  const unknown = P.flowProfile("unknown");
  for (const key of ["density", "speedPx", "alpha"]) {
    assert.ok(w[key] > wait[key], `working ${key} > waiting ${key}`);
    assert.ok(wait[key] > block[key], `waiting ${key} > blocked ${key}`);
    assert.ok(block[key] > idle[key], `blocked ${key} > idle ${key}`);
    assert.ok(idle[key] > err[key], `idle ${key} > error ${key}`);
    assert.ok(err[key] >= unknown[key], `error ${key} >= unknown ${key}`);
  }
  assert.equal(P.flowProfile("bogus").state, "unknown");
  assert.equal(P.flowProfile(null).state, "unknown");

  // Longer edge gives room for the full density spread; every state keeps >= 1 particle.
  const length = 300;
  const counts = {
    working: P.slotCount(length, "working"),
    waiting: P.slotCount(length, "waiting"),
    blocked: P.slotCount(length, "blocked"),
    idle: P.slotCount(length, "idle"),
    error: P.slotCount(length, "error"),
    unknown: P.slotCount(length, "unknown"),
  };
  assert.ok(counts.working > counts.waiting);
  assert.ok(counts.waiting > counts.idle);
  assert.ok(counts.blocked > counts.idle);
  assert.ok(counts.idle > counts.error);
  assert.ok(counts.idle > counts.unknown);
  for (const state of ["working", "waiting", "blocked", "idle", "error", "unknown"]) {
    assert.ok(P.slotCount(20, state) >= 1, `${state} stays alive on short edges`);
  }
});

test("particles: slots are deterministic, staggered and varied; reverse flow is one slot in four", () => {
  const edge = curveEdge("parent", "child", 0, 0, 100, 20, 200, 0);
  const nodes = { child: { state: "working", colour: "#4f8cff" } };
  const sysA = P.createSystem();
  const sysB = P.createSystem();
  P.reconcileSystem(sysA, [edge], nodes);
  P.reconcileSystem(sysB, [edge], nodes);
  const slotsA = sysA.list[0].slots;
  const slotsB = sysB.list[0].slots;
  assert.equal(slotsA.length, P.maxSlotsForEdge(P.bezierLength(edge)));
  assert.ok(slotsA.length >= 4, "long working edge gets a reverse slot");
  const phases = new Set();
  for (let i = 0; i < slotsA.length; i++) {
    assert.equal(slotsA[i].t, slotsB[i].t, "phase determinism");
    assert.ok(slotsA[i].t >= 0 && slotsA[i].t < 1);
    assert.ok(slotsA[i].r >= 1.5 && slotsA[i].r <= 2.9);
    assert.ok(slotsA[i].brightness >= 0.6 && slotsA[i].brightness <= 1);
    assert.ok(slotsA[i].speedVar >= 0.75 && slotsA[i].speedVar <= 1.3);
    phases.add(slotsA[i].t.toFixed(6));
  }
  assert.ok(phases.size > 1, "phases are staggered, not synchronized");
  assert.ok(new Set(slotsA.map((s) => s.r.toFixed(3))).size > 1, "varied sizes");
  // Forward parent->child dominant; every 4th slot (index 3, 7, ...) returns child->parent.
  assert.equal(slotsA[0].dir, 1);
  assert.equal(slotsA[0].reverse, false);
  assert.equal(slotsA[3].dir, -1);
  assert.equal(slotsA[3].reverse, true);
  assert.equal(P.isReverseSlot(7), true);
  assert.equal(P.isReverseSlot(4), false);
  // 4-slot edges across the system give a 25% reverse ratio.
  const edges = [];
  const many = { };
  for (let i = 0; i < 10; i++) {
    const key = `p${i}`;
    edges.push(curveEdge(key, `c${i}`, 0, 0, 60, 10, 180, 0));
    many[`c${i}`] = { state: "working", colour: "#4f8cff" };
  }
  const sys = P.createSystem();
  P.reconcileSystem(sys, edges, many);
  const sum = P.summary(sys);
  assert.equal(sum.totalSlots, 40);
  assert.equal(sum.reverseSlots, 10);
  assert.equal(sum.forwardSlots, 30);
  assert.ok(sum.reverseSlots / sum.totalSlots <= 0.25, "reverse flow stays lighter than forward");
});

test("particles: reconciliation keeps slot positions on state change and eases speed/visibility", () => {
  const edge = curveEdge("parent", "child", 0, 0, 80, 25, 180, 0);
  const nodes = { child: { state: "working", colour: "#4f8cff" } };
  const sys = P.createSystem();
  const plan1 = P.reconcileSystem(sys, [edge], nodes);
  assert.deepEqual(plan1.added, ["parent->child"]);
  const rt = sys.list[0];
  const workingSpeed = rt.targetSpeed;
  const workingSlots = rt.slots.length;
  assert.ok(rt.activeCount >= 4);
  P.advanceSystem(sys, 500);
  const beforeT = rt.slots.map((s) => s.t);
  const beforeVis = rt.slots.map((s) => s.vis);

  // Same edge, child state changes working -> idle: no teleport, speed glides down,
  // fewer slots stay visible (fading out smoothly rather than popping).
  const idleNodes = { child: { state: "idle", colour: "#4f8cff" } };
  const plan2 = P.reconcileSystem(sys, [edge], idleNodes);
  assert.deepEqual(plan2.updated, ["parent->child"]);
  assert.equal(plan2.added.length, 0);
  assert.equal(plan2.removed.length, 0);
  assert.equal(sys.list[0], rt, "runtime and slots are kept");
  assert.deepEqual(rt.slots.map((s) => s.t), beforeT, "no reposition on state change");
  assert.ok(rt.activeCount < workingSlots);
  assert.ok(rt.targetSpeed < workingSpeed);
  assert.equal(rt.speedNow, workingSpeed, "speed target changes, current speed eases");
  assert.equal(rt.slots[workingSlots - 1].vis, beforeVis[workingSlots - 1]);
  P.advanceSystem(sys, 16);
  assert.ok(rt.speedNow < workingSpeed && rt.speedNow > rt.targetSpeed, "speed glides between old and new");
  assert.ok(rt.slots[workingSlots - 1].vis > 0 && rt.slots[workingSlots - 1].vis < beforeVis[workingSlots - 1], "hidden slot fades out gradually");
  for (let i = 0; i < 120; i++) P.advanceSystem(sys, 16);
  assert.ok(rt.speedNow < workingSpeed * 0.6, "speed converges toward idle target");
  assert.ok(rt.slots[workingSlots - 1].vis <= 0.004, "inactive slots fade out");

  // Removing the edge drops its runtime; re-adding creates a fresh deterministic one.
  const plan3 = P.reconcileSystem(sys, [], idleNodes);
  assert.deepEqual(plan3.removed, ["parent->child"]);
  assert.equal(sys.list.length, 0);
  assert.equal(P.summary(sys).totalSlots, 0);
  const plan4 = P.reconcileSystem(sys, [edge], idleNodes);
  assert.deepEqual(plan4.added, ["parent->child"]);
  assert.equal(sys.list.length, 1);
  assert.equal(P.staticDots(sys).length, 1, "idle edge keeps one static marker");
});

test("particles: advanceSystem matches frame-rate for constant speed and respects the dt clamp", () => {
  const edge = curveEdge("a", "b", 0, 0, 50, 10, 100, 0);
  const nodes = { b: { state: "working", colour: "#4f8cff" } };
  function fresh() {
    const sys = P.createSystem();
    P.reconcileSystem(sys, [edge], nodes);
    // Freeze the speed ramp so only delta-time integration is measured.
    sys.list[0].speedNow = sys.list[0].targetSpeed;
    return sys;
  }
  const a = fresh();
  const b = fresh();
  for (let i = 0; i < 2; i++) {
    a.list[0].speedNow = a.list[0].targetSpeed;
    P.advanceSystem(a, 16);
  }
  b.list[0].speedNow = b.list[0].targetSpeed;
  P.advanceSystem(b, 32);
  for (let i = 0; i < a.list[0].slots.length; i++) {
    assert.ok(Math.abs(a.list[0].slots[i].t - b.list[0].slots[i].t) < 1e-12, "2 x 16ms equals 32ms");
  }
  const slow = fresh();
  const clamped = fresh();
  P.advanceSystem(slow, 50);
  P.advanceSystem(clamped, 400);
  for (let i = 0; i < slow.list[0].slots.length; i++) {
    assert.ok(Math.abs(slow.list[0].slots[i].t - clamped.list[0].slots[i].t) < 1e-12, "dt clamped to 50ms");
  }
});

test("particles: colours follow the child identity colour with stone fallback", () => {
  assert.equal(P.colourForNode({ colour: "#4f8cff" }), "#4f8cff");
  assert.equal(P.colourForNode({ colour: "#E879A6" }), "#e879a6");
  assert.equal(P.colourForNode({ colour: "not-a-colour" }), P.DEFAULT_COLOUR);
  assert.equal(P.colourForNode({}), P.DEFAULT_COLOUR);
  assert.equal(P.colourForNode(null), P.DEFAULT_COLOUR);
  const edges = [
    curveEdge("p1", "engineer", 0, 0, 40, 10, 90, 0),
    curveEdge("p2", "mystery", 0, 40, 40, 50, 90, 40),
  ];
  const nodes = {
    engineer: { state: "working", colour: "#4f8cff" },
    mystery: { state: "idle" },
  };
  const sys = P.createSystem();
  P.reconcileSystem(sys, edges, nodes);
  const byKey = Object.fromEntries(sys.list.map((rt) => [rt.key, rt]));
  assert.equal(byKey["p1->engineer"].colour, "#4f8cff");
  assert.equal(byKey["p2->mystery"].colour, P.DEFAULT_COLOUR);
  assert.equal(P.edgeChildState(nodes, edges[0]), "working");
  assert.equal(P.edgeChildState({}, edges[0]), "unknown");
});

test("particles: static reduced-motion dots are deterministic, on-curve and state-scaled", () => {
  const working = curveEdge("p", "w", 0, 0, 60, 30, 120, 0);
  const idle = curveEdge("p", "i", 0, 40, 60, 70, 120, 40);
  const nodes = {
    w: { state: "working", colour: "#ff8a4c" },
    i: { state: "idle", colour: "#3fb6a8" },
  };
  const sys = P.createSystem();
  P.reconcileSystem(sys, [working, idle], nodes);
  const dotsA = P.staticDots(sys);
  const dotsB = P.staticDots(sys);
  assert.deepEqual(dotsA, dotsB, "static frame is deterministic");
  const workingDots = dotsA.filter((d) => d.key === "p->w");
  const idleDots = dotsA.filter((d) => d.key === "p->i");
  assert.equal(workingDots.length, 3);
  assert.equal(idleDots.length, 1);
  for (const dot of workingDots) {
    assert.ok(Number.isFinite(dot.x) && Number.isFinite(dot.y));
    assert.equal(dot.colour, "#ff8a4c");
    assert.ok(dot.alpha >= P.flowProfile("idle").alpha);
  }
  assert.equal(idleDots[0].colour, "#3fb6a8");
  assert.ok(workingDots[0].alpha > idleDots[0].alpha, "working dots brighter than idle");
  // Static dot at fraction 0.5 sits exactly on the quadratic midpoint.
  const zero = curveEdge("z", "z2", 5, 5, 5, 5, 5, 5);
  const sysZero = P.createSystem();
  P.reconcileSystem(sysZero, [zero], { z2: { state: "error", colour: "#f2a93b" } });
  const zdots = P.staticDots(sysZero);
  assert.equal(zdots.length, 1);
  assert.ok(Number.isFinite(zdots[0].x) && Number.isFinite(zdots[0].y));
});

test("particles: global particle cap bounds slots while every edge keeps a particle", () => {
  assert.equal(P.MAX_PARTICLES, 180);
  const edges = [];
  const nodes = {};
  for (let i = 0; i < 80; i++) {
    edges.push(curveEdge(`p${i}`, `c${i}`, 0, 0, 150, 40, 420, 0));
    nodes[`c${i}`] = { state: "working", colour: "#4f8cff" };
  }
  const sys = P.createSystem();
  P.reconcileSystem(sys, edges, nodes);
  const sum = P.summary(sys);
  assert.equal(sum.edges, 80);
  assert.ok(sum.totalSlots <= P.MAX_PARTICLES, `capped at ${P.MAX_PARTICLES}, got ${sum.totalSlots}`);
  assert.ok(sum.totalSlots >= 80, "cap trimming leaves each edge at least one particle");
  for (const rt of sys.list) {
    assert.ok(rt.slots.length >= 1);
    assert.ok(rt.activeCount <= rt.slots.length);
  }
  // Advancing stays bounded and finite even at the cap.
  P.advanceSystem(sys, 16);
  for (const rt of sys.list) {
    for (const slot of rt.slots) assert.ok(Number.isFinite(slot.t));
  }
});

test("particles: zero-length and malformed edges produce no NaN in slots or dots", () => {
  const zero = curveEdge("a", "b", 42, 42, 42, 42, 42, 42);
  const weird = { from: "x", to: "y", start: null, control: {}, end: { x: "bad", y: null } };
  const nodes = { b: { state: "working" }, y: { state: "idle" } };
  const sys = P.createSystem();
  P.reconcileSystem(sys, [zero, weird], nodes);
  P.advanceSystem(sys, 250);
  for (const rt of sys.list) {
    assert.ok(Number.isFinite(rt.length));
    for (const slot of rt.slots) {
      assert.ok(Number.isFinite(slot.t) && Number.isFinite(slot.vis));
    }
  }
  for (const dot of P.staticDots(sys)) {
    assert.ok(Number.isFinite(dot.x) && Number.isFinite(dot.y) && Number.isFinite(dot.r));
  }
});

test("snapshot carries tasks + tasks_rev; feed merges preserve them; snapshots replace them", () => {
  const tasks = {
    ok: true,
    available: true,
    error: null,
    updated_at: "2026-12-24T03:26:59Z",
    counts: { running: 1, waiting: 0, backlog: 0 },
    groups: {
      running: [{ id: "T-20261224-166", title: "Floor tasks rail", projects: ["studiodashboard"], owner: "uiux", status: "in progress", section: "active" }],
      waiting: [],
      backlog: [],
    },
  };
  const snap = snapshot([agent()], { tasks_rev: "abc123def456", tasks });
  const st0 = F.applySnapshot(null, snap, {});
  assert.equal(st0.tasks_rev, "abc123def456");
  assert.deepEqual(st0.tasks, tasks);
  // Feed responses never carry tasks: the snapshot data survives incremental merges/resets.
  const feed = feedPayload([agent({ activity: { kind: "text", text: "more words", streaming: true, at: "2026-12-23T14:00:03Z" } })], { reset: false });
  const st1 = F.applyFeed(st0, feed, { nowMs: 1000 });
  assert.equal(st1.tasks_rev, "abc123def456");
  assert.deepEqual(st1.tasks, tasks);
  const resetFeed = feedPayload([agent()], { reset: true });
  const stReset = F.applyFeed(st1, resetFeed, { nowMs: 2000 });
  assert.equal(stReset.tasks_rev, "abc123def456");
  assert.deepEqual(stReset.tasks, tasks);
  // A later snapshot replaces the task list wholesale (e.g. ledger became unavailable).
  const nextTasks = {
    ok: false, available: false, error: "ledger not found", updated_at: "2026-12-24T03:27:00Z",
    counts: { running: 0, waiting: 0, backlog: 0 },
    groups: { running: [], waiting: [], backlog: [] },
  };
  const st2 = F.applySnapshot(st1, snapshot([], { tasks_rev: "ffffffffffff", tasks: nextTasks }), {});
  assert.equal(st2.tasks_rev, "ffffffffffff");
  assert.deepEqual(st2.tasks, nextTasks);
  // A snapshot without a task list is null (the panel shows "not in this snapshot", never empty).
  const st3 = F.applySnapshot(st1, snapshot([], {}), {});
  assert.equal(st3.tasks, null);
  assert.equal(st3.tasks_rev, null);
});
