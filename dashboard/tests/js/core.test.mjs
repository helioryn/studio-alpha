// Pure JS helper tests for the Studio Dashboard v2 frontend (node --test).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// Load core.js as source instead of require()/import: this works no matter what "type"
// the nearest package.json declares (e.g. a review checkout under an ancestor with
// "type": "module"), and keeps all returned objects in this realm for deepStrictEqual.
const corePath = new URL("../../studiodashboard/static/core.js", import.meta.url);
const coreSource = fs.readFileSync(corePath, "utf8");
const moduleShim = { exports: {} };
const fakeGlobal = {};
const loadCore = new Function(
  "module",
  "exports",
  "globalThis",
  coreSource + "\nreturn module.exports;"
);
const C = loadCore(moduleShim, moduleShim.exports, fakeGlobal);
assert.equal(typeof C.derivePresence, "function");
assert.equal(typeof fakeGlobal.StudioCore.derivePresence, "function");

function pr(number, state, extra = {}) {
  return Object.assign(
    {
      number,
      title: "PR " + number,
      author: "example-user",
      url: "https://github.com/example/demo/pull/" + number,
      updated_at: "2026-12-23T02:00:00Z",
      ci: { state, counts: { pass: state === "pass" ? 4 : 3, fail: state === "fail" ? 1 : 0, pending: state === "pending" ? 1 : 0 } },
    },
    extra
  );
}

function statusFixture(overrides = {}) {
  const demo = { id: "demo", name: "Demo", repo: "example/demo", status: "ok", open_prs: [pr(71, "pending")], latest_release: { tag: "v1.1.3", published_at: "2026-12-18T00:36:01Z" }, error: null };
  const site = { id: "site", name: "Site", repo: "example/site", status: "ok", open_prs: [pr(4, "fail", { author: "app/dependabot" })], latest_release: null, error: null };
  const base = {
    generated_at: "2026-12-23T05:00:00Z",
    cache: { ttl_seconds: 120, source: "live", stale: false, refresh_error: null },
    ledger: {
      status: "ok",
      last_updated: "2026-12-23 05:15Z — Owner said Go",
      active_tasks: [{ id: "T-1", task: "Do the thing", projects: "demo", owner: "engineer", status: "in progress", next_step: "Ship it" }],
      waiting_on_owner: [],
      error: null,
    },
    radar: {
      status: "ok",
      last_sweep: { sweep_utc: "2026-12-23 03:00", window: "since 01:00Z", incidents: "none", new_items: "none", action: "No action." },
      state_last_run: "2026-12-23T03:01:17Z",
      error: null,
    },
    demo,
    site,
    projects: [demo, site],
    appcast: { status: "ok", error: null, data: { version: "1.1.3", build: "11", pub_date: "Thu, 17 Dec 2026 15:47:28 -0900", enclosure_length: "78170555", signed: true, min_system: "14.0" } },
    deploy: { status: "ok", error: null, run: { name: "Deploy to Cloudflare Pages", display_title: "Security hardening", conclusion: "success", status: "completed", head_branch: "main", event: "push", updated_at: "2026-12-22T05:06:27Z", head_sha: "5cd90508f1a6", url: "https://github.com/example/site/actions/runs/1" } },
    disk: { status: "ok", root: { path: "/", total_gb: 220, used_gb: 85, free_gb: 135, used_percent: 38.7 }, tmp: { path: "/tmp", total_gb: 7.7, used_gb: 0.1, free_gb: 7.6, used_percent: 0.7 } },
  };
  return Object.assign(base, overrides);
}

function statsFixture() {
  return {
    generated_at: "2026-12-23T04:52:43Z",
    releases: {
      app: [
        { tag: "v1.0.0", version: "1.0.0", time: "2026-12-05T08:02:09-09:00", headline: "First release.", prs_merged: null, pr_numbers: [], url: "https://github.com/example/demo/releases/tag/v1.0.0", prerelease: false },
        { tag: "v1.1.3", version: "1.1.3", time: "2026-12-18T00:36:01Z", headline: "Turkish Sample.", prs_merged: 2, pr_numbers: [24, 29], url: "https://github.com/example/demo/releases/tag/v1.1.3", prerelease: false },
      ],
      packs: [{ tag: "packs-v2", time: "2026-12-17T00:00:00Z" }],
      cadence: {
        count: 2, first_tag: "v1.0.0", latest_tag: "v1.1.3", span_days: 12.32,
        gaps: [{ from: "v1.0.0", to: "v1.1.3", hours: 5.6, days: 0.23 }],
        median_gap_hours: 5.6, mean_gap_hours: 5.6, min_gap_hours: 5.6, max_gap_hours: 5.6, releases_per_week: 4.2,
      },
    },
    initial_release: { tag: "v1.0.0", time: "2026-12-05T08:02:09-09:00", readme: { platforms: ["macOS 14+"], translations: 41, bundled_translations: 4, one_click_packs: 37, verses_label: "1.19M", cross_references: 344000, features: [] }, code: { lines: 28925, files: 147 } },
    growth: {
      initial_code: { lines: 28925, files: 147, swift_files: 63, kotlin_files: 68 },
      current_code: { lines: 81263, files: 282, swift_files: 87, kotlin_files: 171 },
      lines_multiple: 2.81,
      diff_since_initial: { files_changed: 274, insertions: 63232, deletions: 1371 },
      translations: { initial: 41, current: 42, delta: 1 },
      new_translations: "Turkish | Yorumsuz Türkçe Çeviri",
    },
    current: { readme: { translations: 42, bundled_translations: 4, one_click_packs: 38, verses_label: "1.23M", cross_references: 344000 } },
    since_first_release: {
      merged_pr_count: 55,
      by_category: { features: 1, "desktop/linux parity": 15, "bug fixes": 6, dependencies: 10 },
      by_author: { "example-user": 45, dependabot: 9, aquanbeck: 1 },
      external_contributors: [{ number: 53, author: "aquanbeck", title: "Retry import", merged_at: "2026-12-23T01:27:57Z" }],
      prs: [
        { number: 24, title: "Bump version", author: "example-user", merged_at: "2026-12-18T00:00:00Z", category: "ci/release", url: "https://github.com/example/demo/pull/24" },
        { number: 29, title: "Linux menu entry", author: "example-user", merged_at: "2026-12-18T00:20:00Z", category: "desktop/linux parity", url: "https://github.com/example/demo/pull/29" },
      ],
    },
    bugs: {
      fix_prs_total: 10,
      fixes_by_platform: { macos: 2, android: 3, linux: 4 },
      issues: { total: 8, open: 3, closed: 5, by_label: { bug: 3, enhancement: 5 }, items: [{ number: 26, title: "Linux parity", state: "OPEN", labels: ["enhancement"], url: "https://github.com/example/demo/issues/26" }] },
    },
    since_latest: {
      latest_tag: "v1.1.3", latest_at: "2026-12-18T00:36:01Z", as_of: "2026-12-23T04:52:43Z", count: 2,
      by_category: { "desktop/linux parity": 1, "bug fixes": 1 },
      prs: [
        { number: 53, title: "Retry import", author: "aquanbeck", merged_at: "2026-12-23T01:27:57Z", category: "bug fixes", url: "https://github.com/example/demo/pull/53" },
        { number: 68, title: "tidy i18n", author: "example-user", merged_at: "2026-12-22T08:31:35Z", category: "i18n/localization", url: "https://github.com/example/demo/pull/68" },
      ],
    },
    next_release: { after_tag: "v1.1.3", after_at: "2026-12-18T00:36:01Z", label: "Since v1.1.3" },
    status: "ok",
  };
}

// --- time & formatting ---------------------------------------------------
test("parseTime handles UTC ledger stamps, ISO offsets and junk", () => {
  assert.equal(C.parseTime("2026-12-23 03:00"), Date.parse("2026-12-23T03:00:00Z"));
  assert.equal(C.parseTime("2026-12-23 05:15Z — Owner said Go"), Date.parse("2026-12-23T05:15:00Z"));
  assert.equal(C.parseTime("2026-12-05T08:02:09-09:00"), Date.parse("2026-12-05T08:02:09-09:00"));
  assert.equal(C.parseTime("not a date"), null);
  assert.equal(C.parseTime(null), null);
});

test("formatting helpers stay honest on missing values", () => {
  assert.equal(C.fmtNum(null), "unavailable");
  assert.equal(C.fmtNum(81263), (81263).toLocaleString());
  assert.equal(C.fmtGap(0.47), "28 min");
  assert.equal(C.fmtGap(5.6), "5.6 h");
  assert.equal(C.fmtGap(49.24), "2.1 d");
  assert.equal(C.fmtBytes(78170555), "74.5 MB");
  assert.equal(C.fmtBytes(0), "—");
  assert.ok(C.truncate("one two three four five six", 14).endsWith("…"));
  assert.equal(C.plural(1, "decision"), "decision");
  assert.equal(C.plural(2, "decision"), "decisions");
});

// --- risk ----------------------------------------------------------------
test("riskInfo parses the ledger risk strings", () => {
  const amber = C.riskInfo("amber (GitHub settings) / question");
  assert.equal(amber.level, "amber");
  assert.equal(amber.title, "Amber");
  assert.match(amber.detail, /GitHub settings/);

  const q = C.riskInfo("question (owner factual confirmation)");
  assert.equal(q.level, "question");
  assert.equal(q.title, "Question");
  assert.equal(q.detail, "owner factual confirmation");

  assert.equal(C.riskInfo("red (deploy)").level, "red");
  assert.equal(C.riskInfo("green").level, "green");
  assert.equal(C.riskInfo("amber (licence/attribution docs)").level, "amber");
  assert.equal(C.riskInfo("").level, "unknown");
  assert.equal(C.riskInfo(null).title, "Risk not stated");
});

// --- waiting summary -----------------------------------------------------
test("waitingSummary counts the risk mix shown in the Your move header", () => {
  const items = [
    { risk: "amber (GitHub settings) / question" },
    { risk: "question (owner factual confirmation)" },
    { risk: "amber (widening helper permissions)" },
    { risk: "question" },
    { risk: "question" },
  ];
  const summary = C.waitingSummary(items);
  assert.equal(summary.count, 5);
  assert.equal(summary.counts.amber, 2);
  assert.equal(summary.counts.question, 3);
  assert.equal(summary.mix, "2 amber · 3 questions");
  assert.deepEqual(C.waitingSummary([]), { count: 0, counts: {}, mix: "" });
  assert.equal(C.waitingSummary([{ risk: "red (deploy)" }, { risk: "" }]).mix, "1 red · 1 unlabelled");
});

// --- presence ------------------------------------------------------------
test("derivePresence: loading and unknown states never pretend calm", () => {
  const loading = C.derivePresence(null, null);
  assert.equal(loading.state, "loading");
  assert.equal(loading.heading, "Reading status…");

  const down = C.derivePresence({ status: "unavailable", error: "gh timed out" }, null);
  assert.equal(down.state, "unknown");
  assert.equal(down.heading, "Status unavailable");
  assert.match(down.sentence, /gh timed out/);

  const ledgerDown = C.derivePresence(statusFixture({ ledger: { status: "unavailable", error: "ledger.md unreadable", active_tasks: [], waiting_on_owner: [] } }), null);
  assert.equal(ledgerDown.state, "unknown");
  assert.equal(ledgerDown.heading, "Can't read the ledger");
  assert.match(ledgerDown.sentence, /ledger\.md unreadable/);
  assert.doesNotMatch(ledgerDown.sentence, /Nothing needs you/);
});

test("derivePresence: idle when nothing is in flight and nothing waits", () => {
  const s = statusFixture();
  s.ledger.active_tasks = [];
  s.ledger.waiting_on_owner = [];
  s.demo.open_prs = [];
  s.site.open_prs = [];
  const p = C.derivePresence(s, statsFixture());
  assert.equal(p.state, "idle");
  assert.equal(p.heading, "All quiet");
  assert.match(p.sentence, /Nothing needs you right now/);
});

test("derivePresence: working quickens when active tasks exist (no failures, no waiting)", () => {
  const p = C.derivePresence(statusFixture(), statsFixture());
  assert.equal(p.state, "working");
  assert.equal(p.heading, "Studio is working");
  assert.match(p.sentence, /1 task/);
  assert.match(p.sentence, /Do the thing/);
  assert.match(p.sentence, /Nothing needs you right now/);
});

test("derivePresence: waiting is steady amber and wins over working", () => {
  const s = statusFixture();
  s.ledger.waiting_on_owner = [{ question: "Q?", risk: "amber", next_step: "A" }, { question: "Q2?", risk: "question", next_step: "B" }];
  const p = C.derivePresence(s, statsFixture());
  assert.equal(p.state, "waiting");
  assert.equal(p.heading, "Waiting on you");
  assert.match(p.sentence, /2 decisions are waiting on you/);
  assert.match(p.sentence, /1 task in flight/);
  assert.match(p.checksLine, /1 running/);
  assert.equal(p.checks.allGreen, false);
});

test("derivePresence: all-green state when every watched PR passes (dependabot failures ignored)", () => {
  const s = statusFixture();
  s.demo.open_prs = [pr(71, "pass"), pr(74, "pass")];
  const p = C.derivePresence(s, statsFixture());
  assert.equal(p.state, "green");
  assert.equal(p.heading, "All green");
  assert.match(p.sentence, /All checks passing on 2 open PRs\./);
  assert.match(p.sentence, /Studio has 1 task in flight; nothing needs you right now\./);
  assert.equal(p.checksLine, "");
  assert.equal(p.checks.allGreen, true);
  assert.equal(p.checks.totals.watched, 2);
  assert.equal(p.checks.totals.fail, 0);
});

test("derivePresence: all-green is steady and honest when nothing is in flight", () => {
  const s = statusFixture();
  s.demo.open_prs = [pr(71, "pass")];
  s.ledger.active_tasks = [];
  const p = C.derivePresence(s, statsFixture());
  assert.equal(p.state, "green");
  assert.equal(p.heading, "All green");
  assert.match(p.sentence, /All checks passing on 1 open PR\. Nothing needs you right now\./);
});

test("derivePresence: waiting on owner keeps the waiting state but adds the green checks line", () => {
  const s = statusFixture();
  s.demo.open_prs = [pr(71, "pass"), pr(74, "pass")];
  s.ledger.waiting_on_owner = [{ question: "Q?", risk: "amber", next_step: "A" }];
  const p = C.derivePresence(s, statsFixture());
  assert.equal(p.state, "waiting");
  assert.equal(p.heading, "Waiting on you");
  assert.equal(p.checksLine, "All checks passing on 2 open PRs");
  assert.equal(p.checksTone, "good");
  assert.equal(p.checks.allGreen, true);
});

test("derivePresence: green is not claimed while checks are still running", () => {
  const s = statusFixture();
  s.demo.open_prs = [pr(71, "pass"), pr(74, "pending")];
  const p = C.derivePresence(s, statsFixture());
  assert.notEqual(p.state, "green");
  assert.equal(p.state, "working");
  assert.equal(p.checks.allGreen, false);
  assert.match(p.checksLine, /1 passing · 1 running/);
});

test("derivePresence: green is not claimed when the site deploy failed", () => {
  const s = statusFixture();
  s.demo.open_prs = [pr(71, "pass")];
  s.deploy.run.conclusion = "failure";
  const p = C.derivePresence(s, statsFixture());
  assert.equal(p.state, "ci_broken");
  assert.equal(p.checks.allGreen, false);
});

test("derivePresence: no checks to watch is said honestly, never green", () => {
  const s = statusFixture();
  s.demo.open_prs = [];
  s.site.open_prs = [{ number: 4, title: "Bump", author: "app/dependabot", url: "https://github.com/example/site/pull/4", ci: { state: "fail", counts: { fail: 1 } } }];
  s.ledger.active_tasks = [];
  const p = C.derivePresence(s, statsFixture());
  assert.equal(p.state, "idle");
  assert.equal(p.heading, "All quiet");
  assert.doesNotMatch(p.sentence, /All checks passing/);
  assert.equal(p.checksLine, "No open PR checks to watch.");
  assert.equal(p.checksTone, "neutral");
  assert.equal(p.checks.allGreen, false);
  assert.equal(p.checks.hasChecks, false);
});

test("derivePresence: working with zero open checks says there are no checks to watch", () => {
  const s = statusFixture();
  s.demo.open_prs = [];
  s.site.open_prs = [];
  const p = C.derivePresence(s, statsFixture());
  assert.equal(p.state, "working");
  assert.equal(p.checksLine, "No open PR checks to watch.");
  assert.doesNotMatch(p.sentence, /All checks passing/);
});

test("derivePresence: ember when a real PR's CI fails; dependabot failures are ignored", () => {
  // Fixture has only a failing dependabot PR + a passing PR -> not CI-broken.
  assert.equal(C.findFailingCi(statusFixture()).length, 0);
  const calm = C.derivePresence(statusFixture(), statsFixture());
  assert.notEqual(calm.state, "ci_broken");

  const s = statusFixture();
  s.demo.open_prs = [pr(69, "fail")];
  s.ledger.waiting_on_owner = [{ question: "Q?", risk: "amber" }];
  const p = C.derivePresence(s, statsFixture());
  assert.equal(p.state, "ci_broken");
  assert.equal(p.heading, "CI is red");
  assert.match(p.sentence, /demo #69/);
  assert.match(p.sentence, /1 item also wait/);
});

test("derivePresence: a failed site deploy also turns the presence amber-red", () => {
  const s = statusFixture();
  s.deploy.run.conclusion = "failure";
  const p = C.derivePresence(s, statsFixture());
  assert.equal(p.state, "ci_broken");
  assert.match(p.sentence, /deploy/);
});

test("derivePresence: draft PRs do not trigger the CI alarm", () => {
  const s = statusFixture();
  s.demo.open_prs = [pr(70, "fail", { draft: true })];
  assert.equal(C.findFailingCi(s).length, 0);
});

// --- stream ---------------------------------------------------------------
test("buildStream merges radar, PRs, deploy, ledger, releases and merged PRs newest-first", () => {
  const entries = C.buildStream(statusFixture(), statsFixture());
  const kinds = new Set(entries.map((e) => e.kind));
  for (const kind of ["radar", "pr", "deploy", "ledger", "release", "merged"]) {
    assert.ok(kinds.has(kind), "missing stream kind " + kind);
  }
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1].ts === null ? -Infinity : entries[i - 1].ts;
    const cur = entries[i].ts === null ? -Infinity : entries[i].ts;
    assert.ok(prev >= cur, "stream must be sorted newest first");
  }
  const radar = entries.find((e) => e.kind === "radar");
  assert.match(radar.text, /Radar swept — no incidents/);
  const detailLabels = radar.detail.map((d) => d.label);
  assert.ok(detailLabels.includes("Window"));
  assert.ok(detailLabels.includes("Action"));
  const failing = entries.find((e) => e.kind === "pr" && /#4 /.test(e.text));
  assert.equal(failing.tone, "bad");
  assert.ok(failing.detail.some((d) => d.label === "CI" && /fail/.test(d.value)));
});

test("buildStream reports a missing radar sweep instead of hiding it", () => {
  const s = statusFixture();
  s.radar = { status: "unavailable", last_sweep: null, state_last_run: null, error: "radar-state.json not found" };
  const entries = C.buildStream(s, null);
  const radar = entries.find((e) => e.kind === "radar");
  assert.ok(radar);
  assert.equal(radar.tone, "neutral");
  assert.match(radar.text, /unavailable/);
});

test("buildStream tolerates empty payloads", () => {
  assert.deepEqual(C.buildStream(null, null), []);
  assert.deepEqual(C.buildStream({}, {}), []);
});

// --- the road ------------------------------------------------------------
test("buildWaypoints maps releases, gaps and PR windows", () => {
  const model = C.buildWaypoints(statsFixture());
  assert.equal(model.waypoints.length, 2);
  const first = model.waypoints[0];
  const last = model.waypoints[1];
  assert.equal(first.tag, "v1.0.0");
  assert.equal(first.gapLabel, "start");
  assert.equal(first.isFirst, true);
  assert.equal(first.prsMerged, null);
  assert.equal(last.tag, "v1.1.3");
  assert.equal(last.gapLabel, "+5.6 h");
  assert.equal(last.prs.length, 2);
  assert.deepEqual(last.prs.map((p) => p.number), [24, 29]);
  assert.equal(model.next.label, "Since v1.1.3");
  assert.equal(model.next.count, 2);
  assert.deepEqual(model.next.prs.map((p) => p.number), [53, 68]);
});

test("buildWaypoints returns empty model when releases are missing", () => {
  assert.deepEqual(C.buildWaypoints(null), { waypoints: [], next: null });
  const model = C.buildWaypoints({ releases: { app: [] } });
  assert.equal(model.waypoints.length, 0);
  assert.equal(model.next, null);
});

test("buildCategoryRows sorts, totals and maps classes", () => {
  const model = C.buildCategoryRows({ features: 1, "desktop/linux parity": 15, "bug fixes": 6, dependencies: 10, other: 0 });
  assert.equal(model.total, 32);
  assert.equal(model.rows[0].name, "desktop/linux parity");
  assert.equal(model.rows[0].cls, "parity");
  assert.equal(model.rows[0].pct, 47);
  assert.equal(model.rows.find((r) => r.name === "dependencies").cls, "deps");
  assert.equal(model.rows.find((r) => r.name === "bug fixes").cls, "bugs");
  for (const row of model.rows) assert.ok(row.count > 0);
});

test("constellationPoints places every translation in bounds and marks the new stars gold", () => {
  const pts = C.constellationPoints(42, 1);
  assert.equal(pts.length, 42);
  const gold = pts.filter((p) => p.gold);
  assert.equal(gold.length, 1);
  assert.equal(gold[0].index, 41);
  for (const p of pts) {
    assert.ok(p.x >= 0 && p.x <= 320, "x in bounds");
    assert.ok(p.y >= 0 && p.y <= 140, "y in bounds");
    assert.ok(p.r > 0);
  }
  assert.equal(C.constellationPoints(0, 1).length, 0);
  assert.equal(C.constellationPoints(5, 10).filter((p) => p.gold).length, 5);
});

test("terrainShape builds a ridge from two real anchors and refuses missing data", () => {
  assert.equal(C.terrainShape(null, 100), null);
  assert.equal(C.terrainShape(0, 100), null);
  const shape = C.terrainShape(28925, 81263, 320, 96);
  assert.equal(shape.anchors.length, 2);
  assert.equal(shape.anchors[0].value, 28925);
  assert.equal(shape.anchors[1].value, 81263);
  assert.match(shape.line, /^M /);
  assert.match(shape.area, /Z$/);
});

// --- moments -------------------------------------------------------------
test("detectMoments: first load never fires a flare or ripple", () => {
  const m = C.detectMoments(null, { status: statusFixture(), stats: statsFixture() });
  assert.equal(m.firstLoad, true);
  assert.equal(m.newRelease, null);
  assert.deepEqual(m.newMerged, []);
  assert.deepEqual(m.newOpenPrs, []);
});

test("detectMoments: a newer release fires the flare; an older one does not", () => {
  const prev = { status: statusFixture(), stats: statsFixture() };
  const newerStatus = statusFixture();
  newerStatus.demo.latest_release = { tag: "v1.2.0", published_at: "2026-12-24T00:00:00Z" };
  const newer = C.detectMoments(prev, { status: newerStatus, stats: statsFixture() });
  assert.equal(newer.firstLoad, false);
  assert.equal(newer.newRelease, "v1.2.0");

  const olderStatus = statusFixture();
  olderStatus.demo.latest_release = { tag: "v1.1.2", published_at: "2026-12-17T00:00:00Z" };
  const older = C.detectMoments(prev, { status: olderStatus, stats: statsFixture() });
  assert.equal(older.newRelease, null);
});

test("detectMoments: new merged and open PRs are detected across refreshes", () => {
  const prev = { status: statusFixture(), stats: statsFixture() };
  const nextStatus = statusFixture();
  nextStatus.demo.open_prs.push(pr(75, "pending"));
  const nextStats = statsFixture();
  nextStats.since_latest.prs.push({ number: 75, title: "New thing", merged_at: "2026-12-23T05:30:00Z", category: "features" });
  nextStats.since_latest.count = 3;
  const m = C.detectMoments(prev, { status: nextStatus, stats: nextStats });
  assert.deepEqual(m.newMerged, [75]);
  assert.deepEqual(m.newOpenPrs, ["example/demo#75"]);
  assert.equal(m.newRelease, null);
});

// --- checks summary ------------------------------------------------------
test("summarizeChecks counts per repo, ignores dependabot/drafts, and orders chips", () => {
  const s = statusFixture();
  s.demo.open_prs = [pr(74, "pending"), pr(71, "pass"), pr(69, "fail"), pr(70, "none"), pr(65, "pass", { draft: true })];
  s.site.open_prs = [pr(4, "fail", { author: "app/dependabot" }), pr(3, "pass", { author: "app/dependabot" })];
  const c = C.summarizeChecks(s);
  assert.equal(c.totals.open, 7);
  assert.equal(c.totals.watched, 4);
  assert.equal(c.totals.pass, 1);
  assert.equal(c.totals.fail, 1);
  assert.equal(c.totals.pending, 1);
  assert.equal(c.totals.none, 1);
  assert.equal(c.totals.dependabot, 2);
  assert.equal(c.totals.draft, 1);
  assert.equal(c.allGreen, false);
  assert.equal(c.hasFailures, true);
  assert.equal(c.tone, "bad");
  const demo = c.repos.find((r) => r.key === "demo");
  const site = c.repos.find((r) => r.key === "site");
  assert.equal(demo.summary, "5 open PRs · 1 green · 1 running · 1 failing · 1 no checks · 1 draft ignored");
  assert.equal(site.summary, "2 open PRs · 2 dependabot ignored");
  assert.deepEqual(demo.prs.map((p) => p.number), [69, 74, 71, 70, 65]);
  const failing = demo.prs[0];
  assert.equal(failing.kind, "fail");
  assert.equal(failing.tone, "bad");
  assert.equal(failing.text, "demo #69");
  assert.equal(failing.stateText, "3/4 passing · 1 failing");
  const passing = demo.prs[2];
  assert.equal(passing.stateText, "4/4 passing");
  assert.equal(passing.tone, "good");
  const dependabot = site.prs.find((p) => p.number === 4);
  assert.equal(dependabot.kind, "dependabot");
  assert.match(dependabot.stateText, /dependabot · failing — not watched/);
  assert.equal(dependabot.tone, "neutral");
});

test("summarizeChecks: all green message and deploy failure handling", () => {
  const s = statusFixture();
  s.demo.open_prs = [pr(71, "pass"), pr(74, "pass")];
  const all = C.summarizeChecks(s);
  assert.equal(all.allGreen, true);
  assert.equal(all.line, "All checks passing on 2 open PRs.");
  assert.equal(all.tone, "good");
  assert.equal(all.glyph, "check");

  s.deploy.run.conclusion = "failure";
  const failed = C.summarizeChecks(s);
  assert.equal(failed.allGreen, false);
  assert.equal(failed.hasFailures, true);
  assert.equal(failed.deployFailed, true);
  assert.match(failed.line, /deploy failed/);
});

test("summarizeChecks: zero open PRs and unavailable repos are handled honestly", () => {
  const s = statusFixture();
  s.demo.open_prs = [];
  s.site.open_prs = null;
  s.site.status = "partial";
  s.site.error = "gh unreachable";
  const c = C.summarizeChecks(s);
  assert.equal(c.hasChecks, false);
  assert.equal(c.allGreen, false);
  assert.equal(c.partial, true);
  assert.deepEqual(c.unavailableRepos, ["site"]);
  assert.equal(c.line, "Checks partial — site PRs unavailable.");
  assert.equal(c.tone, "amber");
  const site = c.repos.find((r) => r.key === "site");
  assert.equal(site.available, false);
  assert.match(site.summary, /unavailable — gh unreachable/);
  const empty = C.summarizeChecks(null);
  assert.equal(empty.line, "No open PR checks to watch.");
  assert.equal(empty.partial, false);
  assert.equal(empty.allGreen, false);
});

test("honest all-green: a repo with unavailable PR data blocks green and shows partial", () => {
  const s = statusFixture();
  s.demo.open_prs = [pr(71, "pass"), pr(74, "pass")];
  s.site.status = "partial";
  s.site.open_prs = null;
  s.site.error = "gh unreachable";
  const c = C.summarizeChecks(s);
  assert.equal(c.partial, true);
  assert.deepEqual(c.unavailableRepos, ["site"]);
  assert.equal(c.allGreen, false);
  assert.equal(c.tone, "amber");
  assert.equal(c.line, "Checks partial — site PRs unavailable: 2 passing.");

  // With tasks in flight: working (not green), with the partial note in the banner chip.
  const p = C.derivePresence(s, statsFixture());
  assert.notEqual(p.state, "green");
  assert.equal(p.state, "working");
  assert.equal(p.heading, "Studio is working");
  assert.doesNotMatch(p.sentence, /All checks passing/);
  assert.match(p.checksLine, /^Checks partial — site PRs unavailable/);
  assert.equal(p.checksTone, "amber");
  assert.equal(p.checks.allGreen, false);

  // Idle with one passing PR on the available repo: still not green, partial chip shown.
  const idleStatus = statusFixture();
  idleStatus.demo.open_prs = [pr(71, "pass")];
  idleStatus.site.open_prs = null;
  idleStatus.ledger.active_tasks = [];
  const idle = C.derivePresence(idleStatus, statsFixture());
  assert.equal(idle.state, "idle");
  assert.equal(idle.heading, "All quiet");
  assert.equal(idle.checks.allGreen, false);
  assert.equal(idle.checksLine, "Checks partial — site PRs unavailable (1 passing)");
  assert.equal(idle.checksTone, "amber");

  // Both repos unavailable: no green claim, explicit partial line naming both.
  idleStatus.demo.open_prs = null;
  const both = C.summarizeChecks(idleStatus);
  assert.deepEqual(both.unavailableRepos, ["demo", "site"]);
  assert.equal(both.allGreen, false);
  assert.equal(both.line, "Checks partial — demo and site PRs unavailable.");

  // Failures plus partial data mention both in the checks line.
  const failStatus = statusFixture();
  failStatus.demo.open_prs = [pr(69, "fail")];
  failStatus.site.open_prs = null;
  const failed = C.summarizeChecks(failStatus);
  assert.equal(failed.allGreen, false);
  assert.equal(failed.tone, "bad");
  assert.match(failed.line, /1 failing/);
  assert.match(failed.line, /checks partial — site PRs unavailable/);
});

test("versesText never doubles the unit and newTranslationLabel derives from data", () => {
  assert.equal(C.versesText({ verses_label: "1.19M" }), "1.19M verses");
  assert.equal(C.versesText({ verses_label: "1.23M" }), "1.23M verses");
  assert.equal(C.versesText({ verses_million: 1.23 }), "1.23 million verses");
  assert.equal(C.versesText({ verses_label: "1.19M", verses_million: 1.19 }), "1.19M verses");
  assert.equal(C.versesText({}), "");
  assert.equal(C.versesText(null), "");
  assert.equal(C.newTranslationLabel("Turkish | Yorumsuz Türkçe Çeviri (YTC), CC BY-ND 4.0"), "Turkish · new");
  assert.equal(C.newTranslationLabel("Türkçe — new Sample"), "Türkçe · new");
  assert.equal(C.newTranslationLabel(""), "New translation");
  assert.equal(C.newTranslationLabel(null), "New translation");
  for (const label of [C.versesText({ verses_label: "1.19M" }), C.newTranslationLabel("Turkish | X")]) {
    assert.doesNotMatch(label, /M million|MM verses/);
  }
});

test("prCheckText handles pending, no checks and count fallbacks via checks[]", () => {
  const pendingPr = { number: 1, author: "example-user", ci: { state: "pending", counts: { pass: 3, pending: 1 }, checks: [] } };
  assert.equal(C.prCheckText(pendingPr), "3/4 passing · 1 running");
  const nonePr = { number: 2, author: "example-user", ci: { state: "none", counts: {} } };
  assert.equal(C.prCheckText(nonePr), "no checks");
  const fallback = { number: 3, author: "example-user", ci: { state: "pass", counts: {}, checks: [{ name: "a", state: "pass" }, { name: "b", state: "pass" }] } };
  assert.equal(C.prCheckText(fallback), "2/2 passing");
  assert.equal(C.prCheckState({ author: "app/dependabot", ci: { state: "fail" } }), "dependabot");
  assert.equal(C.prCheckState({ draft: true, ci: { state: "pass" } }), "draft");
});

// --- misc summaries ------------------------------------------------------
test("summarizeSources lists bad sources with their errors", () => {
  const summary = C.summarizeSources({ a: { status: "ok", error: null }, b: { status: "unavailable", error: "502" }, c: { status: "unavailable", error: null } });
  assert.deepEqual(summary.ok, ["a"]);
  assert.deepEqual(summary.bad, [{ name: "b", error: "502" }, { name: "c", error: "unavailable" }]);
});

test("openPrCount counts both repos and returns null when neither list exists", () => {
  assert.equal(C.openPrCount(statusFixture()), 2);
  assert.equal(C.openPrCount({ projects: [{ id: "demo", open_prs: null }, { id: "site", open_prs: [] }] }), 0);
  assert.equal(C.openPrCount({ projects: [{ id: "demo" }, { id: "site" }] }), null);
  assert.equal(C.openPrCount(null), null);
});

// --- plugin shell model --------------------------------------------------
test("shellModel builds primary/secondary nav from manifests and enabled flags", () => {
  const registry = {
    load_errors: ["broken: invalid manifest"],
    plugins: [
      { id: "settings", name: "Settings & access", nav: { label: "Settings", order: 90, icon: "settings" }, enabled: true, core: true, panes: [{ kind: "settings" }], static_base: "/plugins/settings/" },
      { id: "ask", name: "Ask the Master", nav: { label: "Ask", order: 50, icon: "channels" }, enabled: true, panes: [{ kind: "chat" }], static_base: "/plugins/ask/" },
      { id: "decisions", name: "Your move", nav: { label: "Your move", order: 10, icon: "gavel" }, enabled: true, panes: [{ kind: "cards" }], static_base: "/plugins/decisions/" },
      { id: "status", name: "Studio status", nav: { label: "Status", order: 20, icon: "gauge" }, enabled: true, panes: [{ kind: "status" }], static_base: "/plugins/status/" },
      { id: "releases", name: "Demo releases", nav: { label: "Releases", order: 40, icon: "tag" }, enabled: true, panes: [{ kind: "releases" }], static_base: "/plugins/releases/" },
      { id: "actions", name: "Studio actions", nav: { label: "Actions", order: 60, icon: "bolt" }, enabled: false, panes: [{ kind: "actions" }], static_base: "/plugins/actions/" },
      { id: "activity", name: "Activity", nav: { label: "Activity", order: 30, icon: "pulse" }, enabled: true, panes: [{ kind: "activity" }], static_base: null },
    ],
  };
  const model = C.shellModel(registry);
  assert.deepEqual(model.primary.map((p) => p.id), ["status", "releases", "ask"]);
  assert.deepEqual(model.secondary.map((p) => p.id), ["decisions", "activity", "settings"]);
  assert.deepEqual(model.disabled.map((p) => p.id), ["actions"]);
  assert.equal(model.byId.decisions.kind, "cards");
  assert.equal(model.byId.activity.staticBase, null);
  assert.equal(model.byId.settings.staticBase, "/plugins/settings/");
  assert.deepEqual(model.loadErrors, ["broken: invalid manifest"]);
  assert.equal(C.pluginEnabled(registry, "status"), true);
  assert.equal(C.pluginEnabled(registry, "actions"), false);
  assert.equal(C.pluginEnabled(registry, "nope"), false);
  assert.equal(C.shellModel(null).primary.length, 0);
});

test("resolveRoute maps hashes and aliases, falling back to the first primary plugin", () => {
  const model = C.shellModel({
    plugins: [
      { id: "status", nav: { order: 20 }, enabled: true },
      { id: "releases", nav: { order: 40 }, enabled: true },
      { id: "ask", nav: { order: 50 }, enabled: true },
      { id: "actions", nav: { order: 60 }, enabled: false },
      { id: "activity", nav: { order: 30 }, enabled: true },
      { id: "decisions", nav: { order: 10 }, enabled: true },
    ],
  });
  assert.equal(C.resolveRoute("#status", model), "status");
  assert.equal(C.resolveRoute("#releases", model), "releases");
  assert.equal(C.resolveRoute("#road", model), "releases");
  assert.equal(C.resolveRoute("#stats", model), "releases");
  assert.equal(C.resolveRoute("#stream", model), "activity");
  assert.equal(C.resolveRoute("#moves", model), "decisions");
  assert.equal(C.resolveRoute("#/ask", model), "ask");
  assert.equal(C.resolveRoute("#actions", model), "actions"); // disabled plugin resolves so the shell can show its disabled state
  assert.equal(C.resolveRoute("#nonsense", model), "status");
  assert.equal(C.routeHash("releases"), "#releases");
});

// --- ask chat helpers ----------------------------------------------------
test("mergeMessages merges deltas by id and replaces on full snapshots", () => {
  const a = { id: "m1", role: "owner", text: "hi", status: "done" };
  const r1 = { id: "m2", role: "master", reply_to: "m1", text: "", partial: "", status: "queued" };
  const prev = [a, r1];
  const delta = [{ ...r1, status: "running", partial: "Hel" }];
  const merged = C.mergeMessages(prev, delta, false);
  assert.equal(merged.length, 2);
  assert.equal(merged[1].partial, "Hel");
  assert.equal(merged[1].status, "running");
  const appended = C.mergeMessages(prev, [{ id: "m3", role: "owner", text: "again", status: "queued" }], false);
  assert.deepEqual(appended.map((m) => m.id), ["m1", "m2", "m3"]);
  assert.deepEqual(C.mergeMessages(prev, [{ id: "only" }], true).map((m) => m.id), ["only"]);
});

test("chat helpers derive activity, message views and error copy", () => {
  assert.equal(C.chatActivityText({ running: false, queued: 0, pending: 0 }), "Ready");
  assert.equal(C.chatActivityText({ running: true, current: { stop_requested: false }, queued: 2 }), "Replying… · 2 queued");
  assert.equal(C.chatActivityText({ running: true, current: { stop_requested: true }, queued: 0 }), "Stopping reply…");
  assert.equal(C.chatActivityText({ running: false, queued: 3 }), "3 queued");
  assert.equal(C.chatActivityTone({ running: true, current: {} }), "good");
  assert.equal(C.chatActivityTone({ running: false, queued: 1 }), "amber");
  assert.equal(C.chatActivityTone({ running: false, queued: 0 }), "neutral");

  const streaming = C.chatMessageView({ id: "r", role: "master", status: "running", partial: "Half a reply", text: "" });
  assert.equal(streaming.text, "Half a reply");
  assert.equal(streaming.pending, true);
  assert.equal(streaming.streaming, true);
  const thinking = C.chatMessageView({ id: "r", role: "master", status: "running", partial: "", text: "" });
  assert.equal(thinking.placeholder, "Thinking…");
  const queued = C.chatMessageView({ id: "r", role: "master", status: "queued", text: "" });
  assert.equal(queued.placeholder, "Queued");
  const done = C.chatMessageView({ id: "r", role: "master", status: "done", text: "Full reply", partial: "" });
  assert.equal(done.text, "Full reply");
  assert.equal(done.pending, false);
  assert.equal(C.chatMessageView({ id: "o", role: "owner", status: "done", text: "Q" }).role, "owner");
  assert.equal(C.chatStatusLabel("running"), "Replying…");
  assert.equal(C.chatStatusLabel("done"), "");
  assert.equal(C.chatStatusLabel("error"), "Error");

  assert.equal(C.chatCanSend("  ", 2000), false);
  assert.equal(C.chatCanSend("hello", 2000), true);
  assert.equal(C.chatCanSend("x".repeat(2001), 2000), false);
  assert.match(C.chatErrorText({ error: "queue_full", limit: 10 }, 429), /Queue is full \(10 pending\)/);
  assert.match(C.chatErrorText({ error: "message_too_long", max: 2000 }, 400), /max 2000/);
  assert.match(C.chatErrorText({ error: "plugin_disabled" }, 404), /disabled in Settings/);
  assert.match(C.chatErrorText({ error: "rate_limited", retry_after: 7 }, 429), /7 s/);
  assert.equal(C.chatErrorText({ message: "boom" }, 500), "boom");
});

// --- decisions helpers ---------------------------------------------------
test("decision record summaries cover wake states and snooze", () => {
  const base = { record_id: "r1", action: "approve", wake: { state: "notified" }, revised_from: null };
  const notified = C.decisionRecordSummary(base);
  assert.equal(notified.text, "Approved · Studio notified");
  assert.equal(notified.tone, "good");
  assert.equal(notified.pending, false);

  const pending = C.decisionRecordSummary({ ...base, wake: { state: "pending" } });
  assert.equal(pending.text, "Approved · waking Studio…");
  assert.equal(pending.pending, true);
  assert.equal(pending.tone, "amber");

  const failed = C.decisionRecordSummary({ ...base, action: "deny", wake: { state: "failed", error: "session busy" } });
  assert.equal(failed.text, "Denied · wake failed: session busy");
  assert.equal(failed.tone, "bad");

  const snoozed = C.decisionRecordSummary({ record_id: "r2", action: "later", snoozed_until: "2026-12-24T08:00:00Z", wake: { state: "skipped" } });
  assert.match(snoozed.text, /^Snoozed until /);
  assert.equal(snoozed.tone, "amber");
  assert.equal(C.decisionRecordSummary({ ...base, revised_from: "r0" }).revised, true);
  assert.equal(C.decisionRecordSummary(null), null);
  assert.equal(C.decisionActionLabel("reply"), "Replied");
  assert.equal(C.decisionActionButton("later"), "Later");
});

test("decision input validation and error copy", () => {
  assert.equal(C.validateDecisionInput("approve", "", 2000).ok, true);
  assert.equal(C.validateDecisionInput("reply", "  ", 2000).error, "note_required");
  assert.equal(C.validateDecisionInput("reply", " Ship it ", 2000).note, "Ship it");
  assert.equal(C.validateDecisionInput("approve", "x".repeat(2001), 2000).error, "note_too_long");
  assert.equal(C.validateDecisionInput("bogus", "", 2000).error, "invalid_action");

  const items = [
    { item_id: "a", answered: false, snooze_active: false },
    { item_id: "b", answered: true, snooze_active: false },
    { item_id: "c", answered: true, snooze_active: true },
    { item_id: "d", answered: false, snooze_active: false },
  ];
  assert.deepEqual(C.decisionCounts(items), { total: 4, open: 2, answered: 1, snoozed: 1 });
  assert.match(C.decisionErrorText({ error: "unknown_item" }, 404), /no longer in the ledger/);
  assert.match(C.decisionErrorText({ error: "rate_limited", retry_after: 4 }, 429), /4 s/);
  assert.match(C.decisionErrorText({ error: "note_required" }, 400), /Add a note/);
  assert.match(C.decisionErrorText({ error: "plugin_disabled" }, 404), /disabled in Settings/);
  assert.equal(C.decisionErrorText({ message: "nope" }, 500), "nope");
});

// --- actions helpers -----------------------------------------------------
test("action helpers validate run ids and map errors", () => {
  assert.equal(C.parseRunId(" 123456 "), 123456);
  assert.equal(C.parseRunId("0"), null);
  assert.equal(C.parseRunId("12a"), null);
  assert.equal(C.parseRunId("1234567890123"), null);
  assert.equal(C.parseRunId(""), null);
  assert.equal(C.isAllowedCiRepo("example/demo", ["example/demo", "example/site"]), true);
  assert.equal(C.isAllowedCiRepo("example/site", ["example/demo", "example/site"]), true);
  assert.equal(C.isAllowedCiRepo("other/repo", ["example/demo", "example/site"]), false);
  assert.equal(C.jobStateLabel("done"), "Done");
  assert.equal(C.jobStateLabel("error"), "Failed");
  assert.match(C.actionErrorText({ error: "not_failed_run" }, 409), /not a failed run/);
  assert.match(C.actionErrorText({ error: "rate_limited", retry_after: 9 }, 429), /9 s/);
  assert.match(C.actionErrorText({ error: "script_timeout" }, 504), /timed out/);
  assert.match(C.actionErrorText({ error: "invalid_run_id" }, 400), /numeric workflow run id/);
  assert.match(C.actionErrorText({ error: "plugin_disabled" }, 404), /disabled in Settings/);
  assert.equal(C.actionErrorText({ message: "oops" }, 500), "oops");
});

// --- settings helpers ----------------------------------------------------
test("settingsDraft/settingsDiff only send changed values and reset overrides with null", () => {
  const values = { ask_model: "example/default-chat", studio_agent: "studio", cache_ttl: 120, plugins: { status: true, actions: true, settings: true } };
  const draft = C.settingsDraft(values);
  assert.equal(draft.cache_ttl, "120");
  assert.deepEqual(C.settingsDiff(draft, values), {});

  const edited = {
    ask_model: "",
    studio_agent: "engineer",
    cache_ttl: "300",
    plugins: { status: true, actions: false, settings: true },
  };
  const payload = C.settingsDiff(edited, values);
  assert.deepEqual(payload, { plugins: { actions: false }, ask_model: null, studio_agent: "engineer", cache_ttl: 300 });

  const whitespace = C.settingsDraft({ ask_model: "  m  ", studio_agent: null, cache_ttl: null, plugins: {} });
  assert.equal(whitespace.ask_model, "  m  ");
  assert.equal(whitespace.studio_agent, "");
  assert.equal(whitespace.cache_ttl, "");
});

test("validateSettingsPayload checks patterns and TTL bounds; errors/history are readable", () => {
  const limits = { ask_model_pattern: "^[a-z0-9-]+/[A-Za-z0-9._#-]+$", studio_agent_pattern: "^[a-z][a-z0-9-]{1,30}$", cache_ttl: { min: 5, max: 3600 } };
  assert.equal(C.validateSettingsPayload({ ask_model: "example/default-chat", studio_agent: "studio", cache_ttl: 120 }, limits).ok, true);
  assert.equal(C.validateSettingsPayload({ ask_model: null, studio_agent: null, cache_ttl: null }, limits).ok, true);
  const bad = C.validateSettingsPayload({ ask_model: "not a model", studio_agent: "Studio Agent", cache_ttl: 2 }, limits);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.ask_model && bad.errors.studio_agent && bad.errors.cache_ttl);
  const notNumber = C.validateSettingsPayload({ cache_ttl: "abc" }, limits);
  assert.match(notNumber.errors.cache_ttl, /between 5 and 3600/);

  assert.deepEqual(C.settingsChangeList({ plugins: { actions: false }, ask_model: null, cache_ttl: 300 }), ["Disabled actions", "Ask model reset to default", "Cache TTL → 300 s"]);
  assert.match(C.settingsErrorText({ error: "rate_limited", retry_after: 6 }, 429), /6 s/);
  assert.match(C.settingsErrorText({ error: "cannot_disable_core", plugin: "settings" }, 403), /core plugins can't be disabled \(settings\)/i);
  assert.match(C.settingsErrorText({ error: "invalid_value", key: "cache_ttl", message: "cache_ttl must be an integer between 5 and 3600" }, 400), /cache_ttl/);
  assert.match(C.settingsErrorText({ error: "unknown_plugin", plugin: "x" }, 400), /Unknown plugin: x/);
  assert.equal(C.settingsErrorText({ error: "nothing_to_update" }, 400), "No changes to save.");
});

// --- review follow-ups (v2 shell) ---------------------------------------
test("chatBubbleModel renders streamed text as text and only shows a spinner when text is empty", () => {
  const streaming = C.chatMessageView({ id: "r", role: "master", status: "running", partial: "Half a reply", text: "" });
  const body = C.chatBubbleModel(streaming);
  assert.equal(body.kind, "text");
  assert.equal(body.text, "Half a reply");
  assert.equal(body.streaming, true);
  assert.equal(body.spinner, "");

  const emptyRunning = C.chatBubbleModel(C.chatMessageView({ id: "r", role: "master", status: "running", partial: "", text: "" }));
  assert.deepEqual(emptyRunning, { kind: "spinner", text: "", streaming: false, spinner: "Thinking…" });

  const queued = C.chatBubbleModel(C.chatMessageView({ id: "r", role: "master", status: "queued", text: "" }));
  assert.deepEqual(queued, { kind: "spinner", text: "", streaming: false, spinner: "Queued" });

  const done = C.chatBubbleModel(C.chatMessageView({ id: "r", role: "master", status: "done", text: "Final answer" }));
  assert.equal(done.kind, "text");
  assert.equal(done.text, "Final answer");
  assert.equal(done.streaming, false);

  const emptyDone = C.chatBubbleModel(C.chatMessageView({ id: "r", role: "master", status: "done", text: "" }));
  assert.equal(emptyDone.kind, "empty");
});

test("chatPollSince uses the message before the first pending reply, else the newest message", () => {
  const done1 = { id: "m1", status: "done" };
  const done2 = { id: "m2", status: "done" };
  assert.equal(C.chatPollSince([done1, done2], "m2"), "m2");
  const run3 = { id: "m3", status: "running" };
  const queued4 = { id: "m4", status: "queued" };
  // Pending starts after m2 -> poll from m2 (returns m3 partial + m4 and any new messages).
  assert.equal(C.chatPollSince([done1, done2, run3, queued4], "m4"), "m2");
  // Only pending after m1.
  assert.equal(C.chatPollSince([done1, run3], "m3"), "m1");
  // First message pending -> full fetch.
  assert.equal(C.chatPollSince([run3, queued4], "m4"), null);
  // Empty / no cursor -> full fetch.
  assert.equal(C.chatPollSince([], null), null);
  assert.equal(C.chatPollSince([done1], null), "m1");
});

test("chatSpeaker uses server speaker labels and falls back to Ember / You", () => {
  const master = C.chatSpeaker({ id: "r", role: "master", speaker: { name: "Ember", role: "Studio Master", icon: "flame", colour: "#ff8a4c" } });
  assert.equal(master.name, "Ember");
  assert.equal(master.role, "Studio Master");
  assert.equal(master.icon, "flame");
  assert.equal(C.chatSpeakerLabel({ role: "master", speaker: master }), "Ember — Studio Master");

  const owner = C.chatSpeaker({ id: "o", role: "owner", speaker: { name: "You", role: "Owner", icon: "person", colour: "#b7ac99" } });
  assert.equal(owner.name, "You");
  assert.equal(C.chatSpeakerLabel({ role: "owner", speaker: owner }), "You");

  // No server speaker: readable fallback, never the raw agent id "studio".
  assert.equal(C.chatSpeakerLabel({ role: "master" }), "Ember — Studio Master");
  assert.equal(C.chatSpeakerLabel({ role: "owner" }), "You");
  assert.equal(C.chatSpeakerLabel({ role: "master" }, { master: { name: "Ember", role: "Studio Master" } }), "Ember — Studio Master");
  assert.notEqual(C.chatSpeakerLabel({ role: "master" }), "Studio Master");
  const view = C.chatMessageView({ id: "r", role: "master", status: "done", text: "hi", speaker: master });
  assert.equal(view.speaker.name, "Ember");
  assert.equal(view.speaker.role, "Studio Master");
});

test("movesSignature changes when Waiting-on-owner items change", () => {
  const ledgerA = { status: "ok", error: null, waiting_on_owner: [{ question: "Q1", risk: "amber" }] };
  const ledgerB = { status: "ok", error: null, waiting_on_owner: [{ question: "Q1", risk: "amber" }, { question: "Q2", risk: "question" }] };
  assert.equal(C.movesSignature(ledgerA), C.movesSignature(JSON.parse(JSON.stringify(ledgerA))));
  assert.notEqual(C.movesSignature(ledgerA), C.movesSignature(ledgerB));
  assert.notEqual(C.movesSignature(ledgerA), C.movesSignature({ status: "unavailable", error: "gone", waiting_on_owner: [] }));
  assert.equal(C.movesSignature(null), "");
});

// --- model selection helpers (Auto default + manual picker) -------------
test("settings auto default: mode, draft, diff, validation and change list", () => {
  assert.equal(C.settingsModelMode(null), "auto");
  assert.equal(C.settingsModelMode(""), "auto");
  assert.equal(C.settingsModelMode("auto"), "auto");
  assert.equal(C.settingsModelMode("  AUTO  "), "auto");
  assert.equal(C.settingsModelMode("opencode/flint-v1.1-free"), "manual");
  assert.equal(C.isAutoModel("auto"), true);
  assert.equal(C.isAutoModel(" Auto "), true);
  assert.equal(C.isAutoModel("opencode/auto"), false);
  assert.equal(C.isAutoModel(null), false);

  const values = {
    ask_model: "auto",
    ask_model_effective: "opencode/default-chat-free",
    studio_agent: "studio",
    cache_ttl: 120,
    plugins: { settings: true },
  };
  const draft = C.settingsDraft(values);
  assert.equal(draft.model_mode, "auto");
  assert.equal(draft.ask_model, "auto");
  assert.deepEqual(C.settingsDiff(draft, values), {});

  const manual = Object.assign({}, draft, { model_mode: "manual", ask_model: "opencode/flint-v1.1-free" });
  assert.deepEqual(C.settingsDiff(manual, values), { ask_model: "opencode/flint-v1.1-free" });

  const manualValues = Object.assign({}, values, { ask_model: "opencode/flint-v1.1-free" });
  assert.equal(C.settingsDraft(manualValues).model_mode, "manual");
  assert.deepEqual(C.settingsDiff(Object.assign({}, draft, { model_mode: "manual", ask_model: "auto" }), manualValues), { ask_model: "auto" });
  // Empty selection sends null = back to the default (Auto).
  assert.deepEqual(C.settingsDiff(Object.assign({}, draft, { model_mode: "manual", ask_model: "" }), manualValues), { ask_model: null });

  const limits = { ask_model_pattern: "^[a-z0-9-]+/[A-Za-z0-9._#:-]+$" };
  for (const value of ["auto", "AUTO", " auto ", "opencode/flint-v1.1-free", null]) {
    assert.equal(C.validateSettingsPayload({ ask_model: value }, limits).ok, true, String(value));
  }
  for (const value of ["not a model", "auto model", 42, ""]) {
    const res = C.validateSettingsPayload({ ask_model: value }, limits);
    assert.equal(res.ok, false, String(value));
    assert.match(res.errors.ask_model, /Auto/);
  }

  assert.deepEqual(C.settingsChangeList({ ask_model: "auto" }), ["Ask model → Auto"]);
  assert.deepEqual(C.settingsChangeList({ ask_model: null }), ["Ask model reset to default"]);
  assert.deepEqual(C.settingsChangeList({ ask_model: "opencode/flint-v1.1-free" }), ["Ask model → opencode/flint-v1.1-free"]);
});

test("model picker groups by provider alphabetically, filters by search and keeps free flags", () => {
  const payload = {
    providers: [
      { id: "example", models: [{ id: "example/demo-free", provider: "example", name: "demo-free", free: true }] },
      { id: "other", models: [{ id: "other/foo", provider: "other", name: "foo", free: false }] },
      { id: "opencode", models: [
        { id: "opencode/chat-free", provider: "opencode", name: "chat-free", label: "Chat Free", free: true },
        { id: "opencode/chat", provider: "opencode", name: "chat", free: false },
      ] },
    ],
  };
  const groups = C.modelGroups(payload, "");
  assert.deepEqual(groups.map((g) => g.provider), ["example", "opencode", "other"]);
  const opencode = groups.find((g) => g.provider === "opencode");
  assert.deepEqual(opencode.models.map((m) => m.id), ["opencode/chat", "opencode/chat-free"]);
  assert.equal(opencode.models.find((m) => m.id === "opencode/chat-free").free, true);
  assert.equal(opencode.models.find((m) => m.id === "opencode/chat").free, false);
  const freeOnly = C.modelGroups(payload, "free");
  assert.deepEqual(freeOnly.map((g) => g.provider), ["example", "opencode"]);
  const byLabel = C.modelGroups(payload, "chat free");
  assert.equal(byLabel.length, 1);
  assert.deepEqual(byLabel[0].models.map((m) => m.id), ["opencode/chat-free"]);
  assert.deepEqual(C.modelGroups(payload, "no-such-model"), []);
  assert.equal(C.modelLabel({ id: "a/b", name: "b", label: "Nice Label" }), "Nice Label");
  assert.equal(C.modelLabel("a/b"), "a/b");
  assert.equal(C.autoModelKindLabel({ model: "opencode/x-free", free: true }), "Free model");
  assert.equal(C.autoModelKindLabel({ model: "opencode/x", free: false, kind: "default" }), "OpenCode default");
  assert.equal(C.autoModelKindLabel({ model: "opencode/chat", free: false, kind: "fallback" }), "Fallback");
});

test("chatMessageView carries the answering model and failover trail", () => {
  const view = C.chatMessageView({
    id: "r", role: "master", status: "done", text: "hi",
    model: "opencode/flint-v1.1-free",
    model_failovers: [{ model: "opencode/default-chat-free", error: "usage limit" }],
  });
  assert.equal(view.model, "opencode/flint-v1.1-free");
  assert.deepEqual(view.modelFailovers, [{ model: "opencode/default-chat-free", error: "usage limit" }]);
  const plain = C.chatMessageView({ id: "r", role: "master", status: "done", text: "hi" });
  assert.equal(plain.model, null);
  assert.deepEqual(plain.modelFailovers, []);
  const owner = C.chatMessageView({ id: "o", role: "owner", status: "done", text: "q", model: "x/y" });
  assert.equal(owner.model, "x/y");
});
