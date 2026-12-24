// Pure JS tests for The Floor Tasks rail model (ledger running / waiting / backlog).
// Loads floor-tasks.js as source (same portable pattern as floor.test.mjs; no require/import).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const tasksPath = new URL("../../studiodashboard/plugins/floor/static/floor-tasks.js", import.meta.url);
const tasksSource = fs.readFileSync(tasksPath, "utf8");
const moduleShim = { exports: {} };
const fakeGlobal = {};
const loadTasks = new Function(
  "module",
  "exports",
  "globalThis",
  tasksSource + "\nreturn module.exports;"
);
const T = loadTasks(moduleShim, moduleShim.exports, fakeGlobal);
assert.equal(typeof T.tasksRailModel, "function");
assert.equal(typeof fakeGlobal.StudioFloorTasks.tasksRailModel, "function");

function item(overrides = {}) {
  return Object.assign(
    {
      id: "T-20261224-160",
      title: "Studio (pre-alpha) distribution task",
      projects: ["studio-alpha"],
      owner: "engineer",
      status: "in progress — dispatched",
      section: "active",
    },
    overrides
  );
}

function tasksPayload(extra = {}) {
  return Object.assign(
    {
      ok: true,
      available: true,
      error: null,
      updated_at: "2026-12-24T03:26:59Z",
      counts: { running: 1, waiting: 1, backlog: 1 },
      groups: {
        running: [item()],
        waiting: [item({ id: "waiting-1", title: "Security question?", projects: ["demo"], owner: "owner", status: "amber (security)", section: "waiting" })],
        backlog: [item({ id: "T-20261223-120", title: "Queued task", projects: ["demo"], owner: "engineer/studio", status: "queued", section: "active" })],
      },
    },
    extra
  );
}

test("loading model when no snapshot has arrived yet", () => {
  const rail = T.tasksRailModel(null, {});
  assert.equal(rail.state, "loading");
  assert.equal(rail.loaded, false);
  assert.equal(rail.available, false);
  assert.equal(rail.total, 0);
  assert.deepEqual(rail.counts, { running: 0, waiting: 0, backlog: 0 });
  assert.deepEqual(rail.groups, []);
  assert.equal(rail.summaryLine, "Loading…");
  assert.equal(rail.summaryAria, "Tasks loading");
  assert.equal(T.tasksRailModel(undefined).state, "loading");
});

test("snapshot without a task list is honestly unavailable, not empty", () => {
  const rail = T.tasksRailModel(null, { loaded: true, error: "task list not in this snapshot" });
  assert.equal(rail.state, "unavailable");
  assert.equal(rail.ok, false);
  assert.equal(rail.available, false);
  assert.equal(rail.error, "task list not in this snapshot");
  assert.equal(rail.errorLine, "Tasks unavailable — task list not in this snapshot");
  assert.deepEqual(rail.groups, []);
  assert.equal(rail.empty, false);
});

test("missing ledger is unavailable with its real reason (never fake empty)", () => {
  const payload = {
    ok: false,
    available: false,
    error: "ledger not found",
    updated_at: "2026-12-24T03:26:59Z",
    counts: { running: 0, waiting: 0, backlog: 0 },
    groups: { running: [], waiting: [], backlog: [] },
  };
  const rail = T.tasksRailModel(payload, { loaded: true });
  assert.equal(rail.state, "unavailable");
  assert.equal(rail.ok, false);
  assert.equal(rail.available, false);
  assert.equal(rail.error, "ledger not found");
  assert.equal(rail.errorLine, "Tasks unavailable — ledger not found");
  assert.deepEqual(rail.groups, []);
  assert.equal(rail.empty, false);
  assert.equal(rail.summaryLine, "unavailable — ledger not found");
  assert.equal(rail.updatedAt, "2026-12-24T03:26:59Z");
});

test("ok:false with available:true is still shown as unavailable", () => {
  const rail = T.tasksRailModel(tasksPayload({ ok: false, available: true, error: "cannot read ledger" }));
  assert.equal(rail.state, "unavailable");
  assert.equal(rail.errorLine, "Tasks unavailable — cannot read ledger");
});

test("ready model: three labelled groups, counts, summary, totals", () => {
  const rail = T.tasksRailModel(tasksPayload(), { loaded: true });
  assert.equal(rail.state, "ready");
  assert.equal(rail.ok, true);
  assert.equal(rail.available, true);
  assert.equal(rail.error, "");
  assert.equal(rail.errorLine, "");
  assert.equal(rail.updatedAt, "2026-12-24T03:26:59Z");
  assert.deepEqual(rail.counts, { running: 1, waiting: 1, backlog: 1 });
  assert.equal(rail.total, 3);
  assert.equal(rail.totalLabel, "3 tasks");
  assert.equal(rail.summaryLine, "1 running · 1 waiting · 1 backlog");
  assert.equal(rail.summaryAria, "1 running, 1 waiting, 1 backlog");
  assert.deepEqual(rail.groups.map((g) => g.key), ["running", "waiting", "backlog"]);
  assert.deepEqual(rail.groups.map((g) => g.label), ["Running", "Waiting", "Backlog"]);
  assert.equal(rail.empty, false);
  // Item fields are normalised plain text.
  const running = rail.groups[0].items[0];
  assert.equal(running.id, "T-20261224-160");
  assert.equal(running.idText, "T-20261224-160");
  assert.equal(running.title, "Studio (pre-alpha) distribution task");
  assert.deepEqual(running.projectLabels, [{ id: "studio-alpha", label: "Studio Alpha" }]);
  assert.equal(running.projectText, "Studio Alpha");
  assert.equal(running.group, "running");
  assert.equal(running.sectionNote, "Active table in the Studio ledger");
  assert.equal(running.isGenerated, false);
  assert.equal(running.taskFileHint, "work/tasks/T-20261224-160.md");
});

test("empty ledger: ready with empty groups and per-group empty labels", () => {
  const rail = T.tasksRailModel({
    ok: true,
    available: true,
    error: null,
    updated_at: "2026-12-24T03:26:59Z",
    counts: { running: 0, waiting: 0, backlog: 0 },
    groups: { running: [], waiting: [], backlog: [] },
  });
  assert.equal(rail.state, "ready");
  assert.equal(rail.empty, true);
  assert.equal(rail.total, 0);
  assert.equal(rail.totalLabel, "0 tasks");
  assert.equal(rail.summaryLine, "0 running · 0 waiting · 0 backlog");
  assert.deepEqual(rail.groups.map((g) => g.empty), [true, true, true]);
  assert.deepEqual(rail.groups.map((g) => g.emptyLabel), ["No running tasks", "No waiting tasks", "No backlog tasks"]);
  assert.deepEqual(rail.groups.map((g) => g.items.length), [0, 0, 0]);
});

test("capped groups use counts for the true total and say showing X of Y", () => {
  const listed = [item({ id: "T-20261224-003" }), item({ id: "T-20261224-002" })];
  const rail = T.tasksRailModel({
    ok: true,
    available: true,
    error: null,
    updated_at: "2026-12-24T03:26:59Z",
    counts: { running: 63, waiting: 0, backlog: 0 },
    groups: { running: listed, waiting: [], backlog: [] },
  });
  const running = rail.groups[0];
  assert.equal(running.count, 63);
  assert.equal(running.listed, 2);
  assert.equal(running.capped, true);
  assert.equal(running.cappedLabel, "Showing 2 of 63");
  assert.equal(rail.total, 63);
  assert.equal(rail.summaryLine, "63 running · 0 waiting · 0 backlog");
  const waiting = rail.groups[1];
  assert.equal(waiting.count, 0);
  assert.equal(waiting.capped, false);
  assert.equal(waiting.cappedLabel, "");
});

test("counts never under-report the listed rows; missing counts fall back to listed length", () => {
  const payload = {
    ok: true,
    available: true,
    error: null,
    updated_at: "2026-12-24T03:26:59Z",
    groups: {
      running: [item({ id: "T-20261224-001" }), item({ id: "T-20261224-002" })],
      waiting: [],
      backlog: [],
    },
  };
  const rail = T.tasksRailModel(payload);
  assert.equal(rail.counts.running, 2);
  assert.equal(rail.groups[0].count, 2);
  assert.equal(rail.groups[0].capped, false);
  const under = T.tasksRailModel(tasksPayload({ counts: { running: 0, waiting: 1, backlog: 1 } }));
  assert.equal(under.counts.running, 1);
});

test("deterministic natural id-descending sort within each group", () => {
  const rail = T.tasksRailModel({
    ok: true,
    available: true,
    error: null,
    updated_at: "2026-12-24T03:26:59Z",
    counts: { running: 5, waiting: 3, backlog: 2 },
    groups: {
      running: [
        item({ id: "T-20261224-99", title: "99" }),
        item({ id: "T-20261224-100", title: "100" }),
        item({ id: "T-20261224-169", title: "169" }),
        item({ id: "T-20261224-168", title: "168" }),
        item({ id: "T-20261224-100", title: "100b" }),
      ],
      waiting: [
        item({ id: "waiting-2", title: "w2" }),
        item({ id: "waiting-10", title: "w10" }),
        item({ id: "T-20261224-161", title: "real" }),
      ],
      backlog: [
        item({ id: "T-20261224-120", title: "backlog a" }),
        item({ id: "T-20261224-161", title: "backlog b" }),
      ],
    },
  });
  assert.deepEqual(rail.groups[0].items.map((i) => i.title), ["169", "168", "100", "100b", "99"]);
  // Lowercased natural descending: generated waiting-* rows sort above T-* (same as backend).
  assert.deepEqual(rail.groups[1].items.map((i) => i.id), ["waiting-10", "waiting-2", "T-20261224-161"]);
  assert.deepEqual(rail.groups[2].items.map((i) => i.id), ["T-20261224-161", "T-20261224-120"]);
});

test("duplicate id rows get unique stable keys", () => {
  const rail = T.tasksRailModel(tasksPayload({
    groups: {
      running: [item({ id: "T-20261224-001", title: "Same" }), item({ id: "T-20261224-001", title: "Same" })],
      waiting: [],
      backlog: [],
    },
    counts: { running: 2, waiting: 0, backlog: 0 },
  }));
  const keys = rail.groups[0].items.map((i) => i.key);
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
  const again = T.tasksRailModel(tasksPayload({
    groups: {
      running: [item({ id: "T-20261224-001", title: "Same" }), item({ id: "T-20261224-001", title: "Same" })],
      waiting: [],
      backlog: [],
    },
    counts: { running: 2, waiting: 0, backlog: 0 },
  }));
  assert.deepEqual(again.groups[0].items.map((i) => i.key), keys);
});

test("item label: id, title, project labels, owner, status (full title kept)", () => {
  const rail = T.tasksRailModel(tasksPayload());
  const running = rail.groups[0].items[0];
  assert.equal(
    running.ariaLabel,
    "T-20261224-160 — Studio (pre-alpha) distribution task — Studio Alpha — engineer — in progress — dispatched"
  );
  const waiting = rail.groups[1].items[0];
  assert.equal(waiting.idText, "waiting-1");
  assert.equal(waiting.isGenerated, true);
  assert.equal(waiting.taskFileHint, "");
  assert.equal(waiting.sectionNote, "Waiting on owner table in the Studio ledger");
  assert.equal(waiting.ariaLabel, "waiting-1 — Security question? — demo — owner — amber (security)");
  assert.equal(T.taskItemLabel(null), "Task");
  assert.equal(T.taskItemLabel({ id: "T-1", title: "  spaced   title  " }), "T-1 — spaced title");
});

test("plain text: whitespace collapsed, unknown project ids kept, duplicates dropped", () => {
  const rail = T.tasksRailModel({
    ok: true,
    available: true,
    error: null,
    updated_at: "",
    counts: { running: 1, waiting: 0, backlog: 0 },
    groups: {
      running: [item({
        title: "  Multi\nline   title  ",
        status: " in   progress —\nlong status ",
        owner: " engineer / reviewer ",
        projects: ["studio-dash", "studio", "studio-dash", "mystery", "", null],
      })],
      waiting: [],
      backlog: [],
    },
  });
  const row = rail.groups[0].items[0];
  assert.equal(row.title, "Multi line title");
  assert.equal(row.status, "in progress — long status");
  assert.equal(row.owner, "engineer / reviewer");
  assert.deepEqual(row.projects, ["studio-dash", "studio", "mystery"]);
  assert.deepEqual(row.projectLabels.map((p) => p.label), ["studio-dash", "Studio", "mystery"]);
  assert.equal(T.projectLabel("demo"), "demo");
  assert.equal(T.projectLabel("unknown-id"), "unknown-id");
});

test("section notes: active, waiting, blocked, fallback", () => {
  assert.equal(T.sectionNote("active"), "Active table in the Studio ledger");
  assert.equal(T.sectionNote("waiting"), "Waiting on owner table in the Studio ledger");
  assert.equal(T.sectionNote("blocked"), "Blocked table in the Studio ledger");
  assert.equal(T.sectionNote(""), "Studio ledger");
});

test("task file hint only for real T- ids (no invented links)", () => {
  assert.equal(T.taskFileHint("T-20261224-169"), "work/tasks/T-20261224-169.md");
  assert.equal(T.taskFileHint("T-166"), "work/tasks/T-166.md");
  assert.equal(T.taskFileHint("T-157a"), "work/tasks/T-157a.md");
  assert.equal(T.taskFileHint("waiting-3"), "");
  assert.equal(T.taskFileHint("blocked-1"), "");
  assert.equal(T.taskFileHint(""), "");
  assert.equal(T.taskFileHint("T-../../etc/passwd"), "");
});

test("defensive normalisation skips empty rows and coerces non-string fields", () => {
  const rail = T.tasksRailModel({
    ok: true,
    available: true,
    error: null,
    updated_at: null,
    counts: { running: 3, waiting: 0, backlog: 0 },
    groups: {
      running: [null, {}, { id: "T-20261224-001", title: "ok" }, { id: "  ", title: "  " }, "nope"],
      waiting: "not-an-array",
      backlog: null,
    },
  });
  assert.equal(rail.groups[0].items.length, 1);
  assert.equal(rail.groups[0].items[0].title, "ok");
  assert.equal(rail.groups[0].count, 3);
  assert.equal(rail.groups[1].items.length, 0);
  assert.equal(rail.groups[2].items.length, 0);
  assert.equal(rail.updatedAt, "");
  const noTitle = T.tasksRailModel({
    ok: true, available: true, error: null, updated_at: "",
    counts: { running: 1, waiting: 0, backlog: 0 },
    groups: { running: [{ id: "T-1", title: "" }], waiting: [], backlog: [] },
  });
  assert.equal(noTitle.groups[0].items[0].title, "T-1");
});

test("stale flag flows through to the rail model", () => {
  const fresh = T.tasksRailModel(tasksPayload(), { loaded: true });
  const stale = T.tasksRailModel(tasksPayload(), { loaded: true, stale: true });
  assert.equal(fresh.stale, false);
  assert.equal(stale.stale, true);
  assert.equal(stale.state, "ready");
});

test("findTaskItem returns the matching item or null", () => {
  const rail = T.tasksRailModel(tasksPayload());
  const target = rail.groups[1].items[0];
  assert.equal(T.findTaskItem(rail, target.key), target);
  assert.equal(T.findTaskItem(rail, "task:nope"), null);
  assert.equal(T.findTaskItem(null, target.key), null);
  assert.equal(T.findTaskItem(rail, ""), null);
});

test("task sheet model: full plain fields, ledger note, file hint vs generated row", () => {
  const rail = T.tasksRailModel(tasksPayload());
  const running = T.taskSheetModel(rail.groups[0].items[0]);
  assert.equal(running.idText, "T-20261224-160");
  assert.equal(running.title, "Studio (pre-alpha) distribution task");
  assert.equal(running.groupLabel, "Running");
  assert.equal(running.status, "in progress — dispatched");
  assert.equal(running.projectsText, "Studio Alpha");
  assert.equal(running.owner, "engineer");
  assert.equal(running.sectionNote, "Active table in the Studio ledger");
  assert.equal(running.taskFileHint, "work/tasks/T-20261224-160.md");
  assert.equal(running.taskFileNote, "if the task file exists in the Studio folder");
  assert.equal(running.fileNote, "Path hint only; the dashboard does not link task files.");
  assert.ok(!("href" in running));

  const waiting = T.taskSheetModel(rail.groups[1].items[0]);
  assert.equal(waiting.groupLabel, "Waiting");
  assert.equal(waiting.taskFileHint, "");
  assert.equal(waiting.fileNote, "No task file — this row comes from the Waiting on owner table in the Studio ledger.");
  assert.equal(T.taskSheetModel(null), null);
});

test("count/aria helpers are plain and consistent", () => {
  assert.equal(T.taskCountsLine({ running: 12, waiting: 5, backlog: 10 }), "12 running · 5 waiting · 10 backlog");
  assert.equal(T.taskSummaryAria({ running: 12, waiting: 5, backlog: 10 }), "12 running, 5 waiting, 10 backlog");
  assert.equal(T.taskCountsLine(null), "0 running · 0 waiting · 0 backlog");
});
