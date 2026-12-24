/* Studio Dashboard — pure logic helpers shared by the browser UI and Node tests.
 * No DOM, no network. UMD-ish: attaches window.StudioCore and module.exports.
 * Naming: presence states (all green / waiting / working / all quiet / CI red / unavailable). */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.StudioCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var PRESENCE = {
    LOADING: "loading",
    IDLE: "idle",
    WORKING: "working",
    WAITING: "waiting",
    GREEN: "green",
    CI_BROKEN: "ci_broken",
    UNKNOWN: "unknown",
  };

  var RISK_LEVELS = ["red", "amber", "green", "question"];

  // --- small utilities ---------------------------------------------------
  function plural(n, one, many) {
    return n === 1 ? one : (many || one + "s");
  }

  function truncate(text, limit) {
    var s = text === null || text === undefined ? "" : String(text).replace(/\s+/g, " ").trim();
    var max = limit || 80;
    if (s.length <= max) return s;
    var cut = s.slice(0, max - 1);
    var space = cut.lastIndexOf(" ");
    if (space > max * 0.55) cut = cut.slice(0, space);
    return cut.replace(/[\s.,;:—–-]+$/, "") + "…";
  }

  function parseTime(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    var s = String(value).trim();
    if (!s) return null;
    // "YYYY-MM-DD HH:MM" or "YYYY-MM-DD HH:MMZ" (no offset) are UTC in this payload.
    var m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?\s*(?:Z\b|\s|$)/);
    if (m && !/[+-]\d{2}:?\d{2}\s*$/.test(s.slice(0, 25))) {
      var iso = m[1] + "T" + m[2] + ":" + (m[3] || "00") + "Z";
      var t = Date.parse(iso);
      if (!Number.isNaN(t)) return t;
    }
    var parsed = Date.parse(s);
    return Number.isNaN(parsed) ? null : parsed;
  }

  function fmtTime(value) {
    var t = parseTime(value);
    if (t === null) return "—";
    var date = new Date(t);
    try {
      return date.toLocaleString(undefined, {
        year: "numeric", month: "short", day: "numeric",
        hour: "2-digit", minute: "2-digit", timeZoneName: "short",
      });
    } catch (_) {
      return date.toISOString();
    }
  }

  function fmtDate(value) {
    var t = parseTime(value);
    if (t === null) return "—";
    try {
      return new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
    } catch (_) {
      return new Date(t).toISOString().slice(0, 10);
    }
  }

  function fmtShortDate(value) {
    var t = parseTime(value);
    if (t === null) return "—";
    try {
      return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    } catch (_) {
      return new Date(t).toISOString().slice(5, 10);
    }
  }

  function fmtRel(value, nowMs) {
    var t = parseTime(value);
    if (t === null) return "—";
    var now = typeof nowMs === "number" ? nowMs : Date.now();
    var diff = Math.max(0, now - t);
    var min = Math.round(diff / 60000);
    if (min < 1) return "just now";
    if (min < 60) return min + " min ago";
    var hrs = Math.round(min / 60);
    if (hrs < 24) return hrs + " h ago";
    var days = Math.round(hrs / 24);
    if (days < 7) return days + " d ago";
    return fmtShortDate(t);
  }

  function fmtNum(value) {
    if (value === null || value === undefined || (typeof value === "number" && Number.isNaN(value))) return "unavailable";
    var n = Number(value);
    if (!Number.isFinite(n)) return String(value);
    return n.toLocaleString();
  }

  function fmtBytes(value) {
    var n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return "—";
    if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    if (n >= 1024) return Math.round(n / 1024) + " KB";
    return n + " B";
  }

  function fmtGap(hours) {
    if (hours === null || hours === undefined || Number.isNaN(Number(hours))) return "";
    var h = Number(hours);
    if (h < 1) return Math.round(h * 60) + " min";
    if (h < 24) return (Math.round(h * 10) / 10) + " h";
    return (Math.round((h / 24) * 10) / 10) + " d";
  }

  // --- risk parsing ------------------------------------------------------
  function riskInfo(raw) {
    var text = raw === null || raw === undefined ? "" : String(raw).trim();
    var lower = text.toLowerCase();
    var level = "unknown";
    var matched = "";
    for (var i = 0; i < RISK_LEVELS.length; i++) {
      var candidate = RISK_LEVELS[i];
      if (new RegExp("(^|[^a-z])" + candidate + "([^a-z]|$)").test(lower)) {
        level = candidate;
        matched = candidate;
        break;
      }
    }
    // "question" as the risk tier wins over a parenthetical mention of "amber"
    // only when it is the leading word.
    if (matched && matched !== "question" && lower.indexOf("question") !== -1) {
      var detail = text;
      var title = matched.charAt(0).toUpperCase() + matched.slice(1);
      var parts = detail
        .replace(new RegExp("^" + matched + "\\b", "i"), "")
        .replace(/^[\s:—–-]+/, "")
        .replace(/^\(([^)]*)\)/, "$1")
        .replace(/^[\s/·]+/, "");
      if (parts && parts.toLowerCase() !== "question") {
        return { level: level, title: title, detail: parts, raw: text };
      }
    }
    var title2 = level === "unknown" ? "Risk not stated" : level.charAt(0).toUpperCase() + level.slice(1);
    var detail2 = level === "unknown" ? text : text
      .replace(new RegExp("^" + level + "\\b", "i"), "")
      .replace(/^[\s:—–-]+/, "")
      .replace(/^\(([^)]*)\)/, "$1")
      .replace(/^[\s/·]+/, "");
    return { level: level, title: title2, detail: detail2 || "", raw: text };
  }

  // --- release copy helpers ----------------------------------------------
  // "1.19M verses" when the README label exists, else "1.19 million verses"; never doubled units.
  function versesText(readme) {
    if (!readme || typeof readme !== "object") return "";
    var label = readme.verses_label ? String(readme.verses_label).trim() : "";
    if (label) return label + " verses";
    var million = Number(readme.verses_million);
    if (Number.isFinite(million) && million > 0) return million + " million verses";
    return "";
  }

  // Short gold-star label derived from growth.new_translations ("Turkish | Yorumsuz…" -> "Turkish · new").
  function newTranslationLabel(text) {
    var s = text === null || text === undefined ? "" : String(text).trim();
    if (!s) return "New translation";
    var head = s.split(/[|·—–]/)[0].replace(/\s+/g, " ").trim();
    if (!head) head = s;
    return truncate(head, 20) + " · new";
  }

  // --- waiting-on-owner summary -----------------------------------------
  function waitingSummary(items) {
    var list = Array.isArray(items) ? items : [];
    var counts = {};
    list.forEach(function (item) {
      var level = riskInfo(item && item.risk).level;
      counts[level] = (counts[level] || 0) + 1;
    });
    var order = ["red", "amber", "question", "green", "unknown"];
    var parts = [];
    order.forEach(function (level) {
      if (!counts[level]) return;
      var n = counts[level];
      if (level === "question") parts.push(n + " " + plural(n, "question"));
      else if (level === "unknown") parts.push(n + " " + plural(n, "unlabelled"));
      else parts.push(n + " " + level);
    });
    return { count: list.length, counts: counts, mix: parts.join(" · ") };
  }

  // --- CI / presence -----------------------------------------------------
  // Managed repo status entries: new `status.projects` array, or legacy keys.
  function statusProjects(status) {
    if (!status || typeof status !== "object") return [];
    if (Array.isArray(status.projects)) return status.projects.filter(Boolean);
    return [];
  }

  function repoShortName(repo) {
    var s = String(repo || "");
    var idx = s.indexOf("/");
    return idx === -1 ? s : s.slice(idx + 1);
  }

  function isDependabot(pr) {
    var author = String((pr && pr.author) || "").toLowerCase();
    return author.indexOf("dependabot") !== -1;
  }

  // Classify one open PR for the checks strip / presence logic.
  // Watched PRs are open, non-draft and not Dependabot bumps (the same scope as the CI alarm).
  function prCheckState(pr) {
    var ci = (pr && pr.ci) || {};
    var state = ci.state || "none";
    if (pr && pr.draft) return "draft";
    if (isDependabot(pr)) return "dependabot";
    if (state === "pass" || state === "fail" || state === "pending") return state;
    return "none";
  }

  function findFailingCi(status) {
    var failing = [];
    if (!status || typeof status !== "object") return failing;
    var repos = statusProjects(status);
    for (var i = 0; i < repos.length; i++) {
      var repo = repos[i];
      if (!repo || !Array.isArray(repo.open_prs)) continue;
      for (var j = 0; j < repo.open_prs.length; j++) {
        var pr = repo.open_prs[j] || {};
        var ci = pr.ci || {};
        if (prCheckState(pr) !== "fail") continue;
        failing.push({
          repo: repo.repo || "repo",
          number: pr.number,
          label: repoShortName(repo.repo || "repo") + " #" + pr.number,
          title: pr.title || "",
          failed: ci.counts && ci.counts.fail ? ci.counts.fail : 0,
          url: pr.url || "",
        });
      }
    }
    var deploy = status.deploy;
    if (deploy && deploy.status === "ok" && deploy.run) {
      var conclusion = String(deploy.run.conclusion || "").toLowerCase();
      if (conclusion === "failure" || conclusion === "timed_out" || conclusion === "startup_failure") {
        failing.push({
          repo: deploy.repo || "deploy",
          number: null,
          label: "the deploy",
          title: deploy.run.display_title || deploy.run.name || "",
          failed: 0,
          url: deploy.run.url || "",
        });
      }
    }
    return failing;
  }

  function ciCounts(pr) {
    var ci = (pr && pr.ci) || {};
    var counts = ci.counts || {};
    var pass = Number(counts.pass) || 0;
    var fail = Number(counts.fail) || 0;
    var pending = Number(counts.pending) || 0;
    var checks = Array.isArray(ci.checks) ? ci.checks : [];
    var total = pass + fail + pending;
    if (!total && checks.length) {
      checks.forEach(function (c) {
        var st = c && c.state;
        if (st === "fail") fail += 1;
        else if (st === "pending") pending += 1;
        else if (st === "pass") pass += 1;
      });
      total = pass + fail + pending;
    }
    return { pass: pass, fail: fail, pending: pending, total: total };
  }

  var TONE_GLYPH = { pass: "check", fail: "cross", pending: "dots", none: "dash", dependabot: "pause", draft: "pause" };

  function prCheckText(pr) {
    var kind = prCheckState(pr);
    var counts = ciCounts(pr);
    if (kind === "dependabot") {
      var raw = (pr && pr.ci && pr.ci.state) || "none";
      return "dependabot · " + (raw === "fail" ? "failing" : raw) + " — not watched";
    }
    if (kind === "draft") return "draft — not watched";
    if (kind === "none" || !counts.total) return "no checks";
    if (counts.fail) return counts.pass + "/" + counts.total + " passing · " + counts.fail + " failing";
    if (counts.pending) return counts.pass + "/" + counts.total + " passing · " + counts.pending + " running";
    return counts.pass + "/" + counts.total + " passing";
  }

  function summarizeChecks(status) {
    var empty = {
      repos: [],
      totals: { open: 0, watched: 0, pass: 0, pending: 0, fail: 0, none: 0, dependabot: 0, draft: 0 },
      allGreen: false,
      hasChecks: false,
      hasFailures: false,
      deployFailed: false,
      partial: false,
      unavailableRepos: [],
      line: "No open PR checks to watch.",
      tone: "neutral",
      glyph: "dash",
    };
    if (!status || typeof status !== "object") return empty;

    var totals = { open: 0, watched: 0, pass: 0, pending: 0, fail: 0, none: 0, dependabot: 0, draft: 0 };
    var repos = [];
    var defs = statusProjects(status).map(function (repo) {
      return { key: repo.id || repo.repo || "repo", label: repo.name || repo.id || repo.repo || "Repo", repo: repo };
    });
    defs.forEach(function (def) {
      var repo = def.repo || {};
      var short = def.key; // short, stable chip prefix: "<project> #69"
      var info = {
        key: def.key,
        label: def.label,
        short: short,
        available: Array.isArray(repo.open_prs),
        error: repo.error || (repo.status === "unavailable" ? "unavailable" : ""),
        open: 0, watched: 0, pass: 0, pending: 0, fail: 0, none: 0, dependabot: 0, draft: 0,
        prs: [],
        summary: "",
      };
      if (info.available) {
        repo.open_prs.forEach(function (pr) {
          var kind = prCheckState(pr);
          var counts = ciCounts(pr);
          info.open += 1;
          if (kind === "pass" || kind === "fail" || kind === "pending" || kind === "none") {
            info.watched += 1;
            info[kind] += 1;
          } else {
            info[kind] += 1;
          }
          info.prs.push({
            repo: short,
            number: pr.number,
            title: pr.title || "",
            author: pr.author || "",
            url: pr.url || "",
            draft: Boolean(pr.draft),
            kind: kind,
            state: (pr.ci && pr.ci.state) || "none",
            counts: counts,
            text: short + " #" + pr.number,
            stateText: prCheckText(pr),
            tone: kind === "pass" ? "good" : kind === "fail" ? "bad" : kind === "pending" ? "amber" : "neutral",
            glyph: TONE_GLYPH[kind] || "dash",
          });
        });
        var bits = [info.open + " open " + plural(info.open, "PR")];
        if (info.pass) bits.push(info.pass + " green");
        if (info.pending) bits.push(info.pending + " running");
        if (info.fail) bits.push(info.fail + " failing");
        if (info.none) bits.push(info.none + " no checks");
        if (info.dependabot) bits.push(info.dependabot + " dependabot ignored");
        if (info.draft) bits.push(info.draft + " draft ignored");
        info.summary = bits.join(" · ");
      } else {
        info.summary = "unavailable" + (info.error ? " — " + info.error : "");
      }
      ["open", "watched", "pass", "pending", "fail", "none", "dependabot", "draft"].forEach(function (k) {
        totals[k] += info[k];
      });
      repos.push(info);
    });

    // Order chips: failures first, then running, then passing, then unwatched.
    var order = { fail: 0, pending: 1, pass: 2, none: 3, dependabot: 4, draft: 5 };
    repos.forEach(function (r) {
      r.prs.sort(function (a, b) {
        var d = (order[a.kind] === undefined ? 9 : order[a.kind]) - (order[b.kind] === undefined ? 9 : order[b.kind]);
        if (d) return d;
        return (Number(a.number) || 0) - (Number(b.number) || 0);
      });
    });

    var deploy = status.deploy;
    var deployFailed = false;
    if (deploy && deploy.status === "ok" && deploy.run) {
      var conclusion = String(deploy.run.conclusion || "").toLowerCase();
      deployFailed = conclusion === "failure" || conclusion === "timed_out" || conclusion === "startup_failure";
    }

    var unavailableRepos = repos.filter(function (r) { return !r.available; }).map(function (r) { return r.label.toLowerCase(); });
    var partial = unavailableRepos.length > 0;
    var hasChecks = totals.watched > 0;
    var hasFailures = totals.fail > 0 || deployFailed;
    // Honest all-green: both watched repos' PR data must be available, and every watched PR must pass.
    var allGreen = !hasFailures && !partial && totals.watched > 0 && totals.pass === totals.watched;

    var line;
    var tone;
    var glyph;
    if (hasFailures) {
      var bitsFail = [];
      if (totals.fail) bitsFail.push(totals.fail + " failing");
      if (deployFailed) bitsFail.push("deploy failed");
      if (totals.pending) bitsFail.push(totals.pending + " running");
      if (partial) bitsFail.push("checks partial — " + unavailableRepos.join(" and ") + " PRs unavailable");
      line = bitsFail.join(" · ") + " across open checks";
      tone = "bad";
      glyph = "cross";
    } else if (partial) {
      var bitsPartial = [totals.pass + " passing"];
      if (totals.pending) bitsPartial.push(totals.pending + " running");
      if (totals.none) bitsPartial.push(totals.none + " with no checks");
      line = "Checks partial — " + unavailableRepos.join(" and ") + " PRs unavailable" +
        (hasChecks ? ": " + bitsPartial.join(" · ") : "") + ".";
      tone = "amber";
      glyph = totals.pending ? "dots" : "dash";
    } else if (!hasChecks) {
      line = "No open PR checks to watch.";
      tone = "neutral";
      glyph = "dash";
    } else if (allGreen) {
      line = "All checks passing on " + totals.watched + " open " + plural(totals.watched, "PR") + ".";
      tone = "good";
      glyph = "check";
    } else {
      var bitsRun = [totals.pass + " passing"];
      if (totals.pending) bitsRun.push(totals.pending + " running");
      if (totals.none) bitsRun.push(totals.none + " with no checks");
      line = "Open PR checks: " + bitsRun.join(" · ") + ".";
      tone = totals.pending ? "amber" : "neutral";
      glyph = totals.pending ? "dots" : "dash";
    }

    return {
      repos: repos,
      totals: totals,
      allGreen: allGreen,
      hasChecks: hasChecks,
      hasFailures: hasFailures,
      deployFailed: deployFailed,
      partial: partial,
      unavailableRepos: unavailableRepos,
      line: line,
      tone: tone,
      glyph: glyph,
    };
  }

  function latestReleaseTag(snapshot) {
    if (!snapshot) return null;
    var status = snapshot.status || {};
    var stats = snapshot.stats || {};
    var fromStatus = null;
    statusProjects(status).forEach(function (repo) {
      if (!fromStatus && repo && repo.latest_release && repo.latest_release.tag) fromStatus = repo.latest_release.tag;
    });
    var fromStats = stats.releases && stats.releases.cadence && stats.releases.cadence.latest_tag;
    return fromStatus || fromStats || null;
  }

  function joinLabels(items) {
    var labels = items.map(function (f) { return f.label; });
    if (labels.length <= 1) return labels[0] || "";
    if (labels.length === 2) return labels[0] + " and " + labels[1];
    return labels.slice(0, -1).join(", ") + " and " + labels[labels.length - 1];
  }

  function ledgerStamp(status) {
    var raw = status && status.ledger && status.ledger.last_updated ? String(status.ledger.last_updated) : "";
    var m = raw.match(/^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?\s*(?:Z|[+-]\d{2}:?\d{2})?)/);
    return m ? m[1] : "";
  }

  function checksLineFor(checks) {
    if (!checks) return "";
    if (checks.hasFailures) return "";
    if (checks.partial) {
      var unavailable = checks.unavailableRepos || [];
      var note = "Checks partial — " + unavailable.join(" and ") + " PRs unavailable";
      if (checks.hasChecks) {
        var partialBits = [checks.totals.pass + " passing"];
        if (checks.totals.pending) partialBits.push(checks.totals.pending + " running");
        note += " (" + partialBits.join(" · ") + ")";
      }
      return note;
    }
    if (!checks.hasChecks) return "No open PR checks to watch.";
    if (checks.allGreen) {
      var n = checks.totals.watched;
      return "All checks passing on " + n + " open " + plural(n, "PR");
    }
    var bits = [checks.totals.pass + " passing"];
    if (checks.totals.pending) bits.push(checks.totals.pending + " running");
    if (checks.totals.none) bits.push(checks.totals.none + " with no checks");
    return "Open PR checks: " + bits.join(" · ");
  }

  function derivePresence(status, stats) {
    if (!status) {
      return {
        state: PRESENCE.LOADING,
        heading: "Reading status…",
        sentence: "Checking what Studio is doing.",
        meta: "",
        waiting: 0,
        active: 0,
        failing: [],
        checks: null,
        checksLine: "",
        checksTone: "neutral",
      };
    }
    if (status.status === "unavailable") {
      return {
        state: PRESENCE.UNKNOWN,
        heading: "Status unavailable",
        sentence: "Studio status is unavailable: " + (status.error || "unknown error") + ". Nothing below can be trusted until it recovers.",
        meta: "",
        waiting: 0,
        active: 0,
        failing: [],
        checks: null,
        checksLine: "",
        checksTone: "neutral",
      };
    }
    var ledger = status.ledger || {};
    var metaParts = [];
    var stamp = ledgerStamp(status);
    if (stamp) metaParts.push("Ledger updated " + stamp);
    if (status.cache && status.cache.stale) metaParts.push("cached copy");
    var meta = metaParts.join(" · ");
    var checks = summarizeChecks(status);
    var checksLine = checksLineFor(checks);

    if (ledger.status !== "ok") {
      return {
        state: PRESENCE.UNKNOWN,
        heading: "Can't read the ledger",
        sentence: "Studio can't tell what needs you: " + (ledger.error || "ledger unavailable") + ". The signals below are still live.",
        meta: meta,
        waiting: 0,
        active: 0,
        failing: findFailingCi(status),
        checks: checks,
        checksLine: checksLine,
        checksTone: checks.tone,
      };
    }

    var waitingItems = Array.isArray(ledger.waiting_on_owner) ? ledger.waiting_on_owner : [];
    var activeItems = Array.isArray(ledger.active_tasks) ? ledger.active_tasks : [];
    var failing = findFailingCi(status);
    var waiting = waitingItems.length;
    var active = activeItems.length;
    var state;
    var heading;
    var sentence;
    var checksTone = checks.tone;

    if (failing.length) {
      state = PRESENCE.CI_BROKEN;
      heading = "CI is red";
      sentence = "CI is red on " + joinLabels(failing) + ".";
      if (waiting) {
        sentence += " " + waiting + " " + plural(waiting, "item") + " also wait on you.";
      } else if (active) {
        sentence += " " + active + " " + plural(active, "task") + (active === 1 ? " is" : " are") + " in flight.";
      } else {
        sentence += " Nothing else is in flight.";
      }
    } else if (waiting) {
      state = PRESENCE.WAITING;
      heading = "Waiting on you";
      sentence = waiting + " " + plural(waiting, "decision") + (waiting === 1 ? " is" : " are") + " waiting on you.";
      if (active) {
        sentence += " Studio has " + active + " " + plural(active, "task") + " in flight; nothing else needs you right now.";
      } else {
        sentence += " Nothing else needs you right now.";
      }
    } else if (checks.allGreen) {
      state = PRESENCE.GREEN;
      heading = "All green";
      var passCount = checks.totals.watched;
      sentence = "All checks passing on " + passCount + " open " + plural(passCount, "PR") + ".";
      if (active) {
        sentence += " Studio has " + active + " " + plural(active, "task") + " in flight; nothing needs you right now.";
      } else {
        sentence += " Nothing needs you right now.";
      }
      checksLine = "";
    } else if (active) {
      state = PRESENCE.WORKING;
      heading = "Studio is working";
      var lead = activeItems[0] || {};
      var leadText = lead.task ? truncate(lead.task, 84) : "the next task";
      sentence = "Studio is working on " + active + " " + plural(active, "task") + ". Right now: " + leadText + ". Nothing needs you right now.";
    } else {
      state = PRESENCE.IDLE;
      heading = "All quiet";
      sentence = "No tasks in flight and nothing waiting on you. Nothing needs you right now.";
    }

    return {
      state: state,
      heading: heading,
      sentence: sentence,
      meta: meta,
      waiting: waiting,
      active: active,
      failing: failing,
      checks: checks,
      checksLine: checksLine,
      checksTone: checksTone,
    };
  }

  // --- the stream --------------------------------------------------------
  function ciTone(state) {
    if (state === "fail") return "bad";
    if (state === "pass") return "good";
    if (state === "pending") return "amber";
    return "neutral";
  }

  function buildStream(status, stats) {
    var entries = [];
    if (status && typeof status === "object") {
      var radar = status.radar || {};
      if (radar.last_sweep) {
        var sweep = radar.last_sweep;
        var incidents = sweep.incidents ? String(sweep.incidents) : "unknown";
        var newItems = sweep.new_items ? String(sweep.new_items) : "";
        var clean = incidents.toLowerCase() === "none" && /^none\b/i.test(newItems);
        var text = "Radar swept — " + (incidents.toLowerCase() === "none" ? "no incidents" : "incidents: " + truncate(incidents, 48));
        if (newItems && !/^none\b/i.test(newItems)) text += "; new items: " + truncate(newItems, 72);
        entries.push({
          id: "radar-" + (sweep.sweep_utc || "sweep"),
          kind: "radar",
          label: "Radar",
          tone: clean ? "amber" : "amber",
          ts: parseTime(sweep.sweep_utc),
          timeText: sweep.sweep_utc ? String(sweep.sweep_utc) + " UTC" : "",
          text: text,
          detail: [
            sweep.window ? { label: "Window", value: sweep.window } : null,
            { label: "Incidents", value: incidents },
            newItems ? { label: "New items", value: newItems } : null,
            sweep.action ? { label: "Action", value: sweep.action } : null,
          ].filter(Boolean),
          url: "",
        });
      } else if (radar.status === "unavailable" || radar.status === "partial") {
        entries.push({
          id: "radar-missing",
          kind: "radar",
          label: "Radar",
          tone: "neutral",
          ts: parseTime(radar.state_last_run),
          timeText: radar.state_last_run ? fmtTime(radar.state_last_run) : "",
          text: "Radar sweep unavailable" + (radar.error ? " — " + truncate(radar.error, 70) : ""),
          detail: [{ label: "Detail", value: radar.error || "No radar data in this snapshot." }],
          url: "",
        });
      }

      var repos = statusProjects(status);
      for (var r = 0; r < repos.length; r++) {
        var repo = repos[r] || {};
        var repoName = repo.repo || repo.id || "repo";
        var prs = Array.isArray(repo.open_prs) ? repo.open_prs : [];
        for (var p = 0; p < prs.length; p++) {
          var pr = prs[p] || {};
          var ci = pr.ci || {};
          var counts = ci.counts || {};
          var countText = [];
          if (counts.fail) countText.push(counts.fail + " fail");
          if (counts.pending) countText.push(counts.pending + " pending");
          if (counts.pass) countText.push(counts.pass + " pass");
          var checks = Array.isArray(ci.checks) ? ci.checks : [];
          var detail = [];
          detail.push({ label: "CI", value: (ci.state || "none") + (countText.length ? " — " + countText.join(", ") : "") });
          if (checks.length) {
            detail.push({ label: "Checks", value: checks.map(function (c) { return (c.name || "check") + ": " + (c.state || "?"); }).join(" · ") });
          }
          detail.push({ label: "By", value: (pr.author || "unknown") + (pr.draft ? " · draft" : "") });
          if (pr.head_ref) detail.push({ label: "Branch", value: pr.head_ref });
          if (pr.updated_at) detail.push({ label: "Updated", value: fmtTime(pr.updated_at) });
          entries.push({
            id: "pr-" + repoName + "-" + pr.number,
            kind: "pr",
            label: "PR",
            tone: ciTone(ci.state || "none"),
            ts: parseTime(pr.updated_at),
            timeText: pr.updated_at ? fmtRel(pr.updated_at) : "",
            text: repoShortName(repoName) + " #" + pr.number + " open — " + (pr.title || ""),
            detail: detail,
            url: pr.url || "",
            linkText: "#" + pr.number,
          });
        }
      }

      var deploy = status.deploy || {};
      if (deploy.status === "ok" && deploy.run) {
        var run = deploy.run;
        var conclusion = String(run.conclusion || run.status || "unknown").toLowerCase();
        var deployTone = conclusion === "success" ? "good" : /fail|error|timeout|cancel/.test(conclusion) ? "bad" : "amber";
        entries.push({
          id: "deploy-" + (run.updated_at || conclusion),
          kind: "deploy",
          label: "Deploy",
          tone: deployTone,
          ts: parseTime(run.updated_at),
          timeText: run.updated_at ? fmtRel(run.updated_at) : "",
          text: "Website deploy " + conclusion + " — " + (run.display_title || run.name || "run"),
          detail: [
            { label: "Workflow", value: run.name || "" },
            { label: "Title", value: run.display_title || "" },
            { label: "Branch / event", value: (run.head_branch || "—") + " · " + (run.event || "—") },
            { label: "Commit", value: (run.head_sha || "").slice(0, 7) || "—" },
            { label: "Finished", value: fmtTime(run.updated_at) },
          ],
          url: run.url || "",
          linkText: "Workflow run",
        });
      }

      var ledger = status.ledger || {};
      if (ledger.status === "ok" && ledger.last_updated) {
        var raw = String(ledger.last_updated);
        var m = raw.match(/^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?\s*(?:Z|[+-]\d{2}:?\d{2})?)\s*(?:[—–-]+\s*)?([\s\S]*)$/);
        var when = m ? m[1] : "";
        var rest = m ? m[2] : raw;
        entries.push({
          id: "ledger-" + when,
          kind: "ledger",
          label: "Ledger",
          tone: "neutral",
          ts: parseTime(when || raw),
          timeText: when || "",
          text: "Ledger updated" + (rest ? " — " + truncate(rest, 84) : ""),
          detail: [{ label: "Ledger note", value: rest || raw }],
          url: "",
        });
      }
    }

    if (stats && typeof stats === "object") {
      var app = (stats.releases && stats.releases.app) || [];
      for (var a = Math.max(0, app.length - 4); a < app.length; a++) {
        var rel = app[a] || {};
        entries.push({
          id: "release-" + rel.tag,
          kind: "release",
          label: "Release",
          tone: "gold",
          ts: parseTime(rel.time || rel.published_at),
          timeText: rel.time ? fmtRel(rel.time) : "",
          text: rel.tag + " released — " + (rel.headline || "no headline recorded"),
          detail: [
            { label: "Headline", value: rel.headline || "No headline recorded." },
            { label: "Released", value: fmtTime(rel.time) },
            rel.prs_merged !== null && rel.prs_merged !== undefined ? { label: "PRs in window", value: String(rel.prs_merged) } : null,
            rel.headline_source ? { label: "Headline source", value: rel.headline_source } : null,
          ].filter(Boolean),
          url: rel.url || "",
          linkText: rel.tag + " release",
        });
      }
      var sinceLatest = stats.since_latest || {};
      var merged = Array.isArray(sinceLatest.prs) ? sinceLatest.prs : [];
      for (var s = 0; s < merged.length; s++) {
        var mpr = merged[s] || {};
        entries.push({
          id: "merged-" + mpr.number,
          kind: "merged",
          label: "Merged",
          tone: "good",
          ts: parseTime(mpr.merged_at),
          timeText: mpr.merged_at ? fmtRel(mpr.merged_at) : "",
          text: "#" + mpr.number + " merged — " + (mpr.title || ""),
          detail: [
            { label: "PR", value: "#" + mpr.number + " " + (mpr.title || "") },
            { label: "Author", value: mpr.author || "unknown" },
            { label: "Category", value: mpr.category || "other" },
            { label: "Merged", value: fmtTime(mpr.merged_at) },
          ].filter(Boolean),
          url: mpr.url || "",
          linkText: "PR #" + mpr.number,
        });
      }
    }

    entries.sort(function (x, y) {
      var tx = x.ts === null ? -Infinity : x.ts;
      var ty = y.ts === null ? -Infinity : y.ts;
      if (ty !== tx) return ty - tx;
      return String(x.id).localeCompare(String(y.id));
    });
    return entries;
  }

  // --- releases ----------------------------------------------------------
  function buildWaypoints(stats) {
    if (!stats || typeof stats !== "object") return { waypoints: [], next: null };
    var app = (stats.releases && stats.releases.app) || [];
    var cadence = (stats.releases && stats.releases.cadence) || {};
    var gaps = {};
    (cadence.gaps || []).forEach(function (g) { if (g && g.to) gaps[g.to] = g; });
    var prByNumber = {};
    ((stats.since_first_release && stats.since_first_release.prs) || []).forEach(function (pr) { if (pr && pr.number !== undefined) prByNumber[pr.number] = pr; });
    ((stats.since_latest && stats.since_latest.prs) || []).forEach(function (pr) { if (pr && pr.number !== undefined && !prByNumber[pr.number]) prByNumber[pr.number] = pr; });

    var waypoints = app.map(function (rel, index) {
      var gap = gaps[rel.tag] || null;
      var numbers = Array.isArray(rel.pr_numbers) ? rel.pr_numbers : [];
      var prs = numbers.map(function (n) { return prByNumber[n]; }).filter(Boolean).sort(function (a, b) {
        return (parseTime(a.merged_at) || 0) - (parseTime(b.merged_at) || 0);
      });
      return {
        tag: rel.tag,
        version: rel.version || String(rel.tag || "").replace(/^v/, ""),
        time: rel.time || rel.published_at || "",
        dateLabel: fmtShortDate(rel.time || rel.published_at),
        fullDate: fmtDate(rel.time || rel.published_at),
        headline: rel.headline || "",
        headlineSource: rel.headline_source || "",
        prsMerged: rel.prs_merged,
        prNumbers: numbers,
        prs: prs,
        url: rel.url || "",
        prerelease: Boolean(rel.prerelease),
        gap: gap,
        gapLabel: gap ? "+" + fmtGap(gap.hours) : (index === 0 ? "start" : ""),
        isFirst: index === 0,
      };
    });

    var next = null;
    if (stats.since_latest && (stats.since_latest.latest_tag || stats.next_release)) {
      var since = stats.since_latest;
      var nextPrs = Array.isArray(since.prs) ? since.prs.slice() : [];
      nextPrs.sort(function (a, b) { return (parseTime(b.merged_at) || 0) - (parseTime(a.merged_at) || 0); });
      next = {
        label: (stats.next_release && stats.next_release.label) || ("Since " + (since.latest_tag || "latest release")),
        afterTag: (stats.next_release && stats.next_release.after_tag) || since.latest_tag || "",
        count: since.count !== undefined ? since.count : nextPrs.length,
        byCategory: since.by_category || {},
        prs: nextPrs,
        asOf: since.as_of || stats.generated_at || "",
      };
    }
    return { waypoints: waypoints, next: next };
  }

  function categoryClass(name) {
    var key = String(name || "other").toLowerCase();
    var map = {
      "features": "features",
      "desktop/linux parity": "parity",
      "bug fixes": "bugs",
      "security/hardening": "security",
      "i18n/localization": "i18n",
      "docs": "docs",
      "ci/release": "release",
      "dependencies": "deps",
      "design": "design",
      "other": "other",
    };
    if (map[key]) return map[key];
    return key.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "other";
  }

  function buildCategoryRows(counts) {
    var source = counts && typeof counts === "object" ? counts : {};
    var names = Object.keys(source).filter(function (k) { return Number(source[k]) > 0; });
    var total = names.reduce(function (sum, k) { return sum + Number(source[k]); }, 0);
    var rows = names.map(function (name) {
      var count = Number(source[name]);
      return {
        name: name,
        count: count,
        pct: total ? Math.round((count / total) * 100) : 0,
        cls: categoryClass(name),
      };
    });
    rows.sort(function (a, b) { return b.count - a.count || a.name.localeCompare(b.name); });
    return { rows: rows, total: total };
  }

  function constellationPoints(count, goldCount) {
    var total = Math.max(0, Math.floor(Number(count) || 0));
    var gold = Math.min(total, Math.max(0, Math.floor(Number(goldCount) || 0)));
    var points = [];
    var golden = Math.PI * (3 - Math.sqrt(5)); // ~2.39996 rad
    for (var i = 0; i < total; i++) {
      var t = total > 1 ? (i + 0.5) / total : 0.5;
      var radius = Math.sqrt(t);
      var angle = i * golden;
      var isGold = i >= total - gold;
      var x = 160 + Math.cos(angle) * radius * 128;
      var y = 70 + Math.sin(angle) * radius * 48;
      points.push({
        x: Math.round(x * 10) / 10,
        y: Math.round(y * 10) / 10,
        r: isGold ? 4.4 : (1.5 + (i % 3) * 0.35),
        gold: isGold,
        index: i,
      });
    }
    return points;
  }

  function terrainShape(initialLines, currentLines, width, height) {
    var w = width || 320;
    var h = height || 96;
    var a = Number(initialLines);
    var b = Number(currentLines);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
    // Two real anchors (v1.0.0 and main) joined by a presentational ridge.
    var x0 = 14, x1 = w - 14;
    var y0 = h - 24, y1 = 20;
    var line = "M " + x0 + " " + y0 +
      " C " + Math.round(w * 0.34) + " " + (y0 - 2) + ", " +
      Math.round(w * 0.62) + " " + Math.round(h * 0.42) + ", " +
      x1 + " " + y1;
    var area = line + " L " + x1 + " " + (h - 6) + " L " + x0 + " " + (h - 6) + " Z";
    return {
      line: line,
      area: area,
      anchors: [
        { x: x0, y: y0, value: a, label: "v1.0.0" },
        { x: x1, y: y1, value: b, label: "main" },
      ],
    };
  }

  // --- moments (flare / ripple) -----------------------------------------
  function snapshotKeys(snapshot) {
    var status = (snapshot && snapshot.status) || {};
    var stats = (snapshot && snapshot.stats) || {};
    var open = [];
    statusProjects(status).forEach(function (repo) {
      if (!repo || !Array.isArray(repo.open_prs)) return;
      repo.open_prs.forEach(function (pr) {
        open.push((repo.repo || "repo") + "#" + pr.number);
      });
    });
    var merged = [];
    var since = stats.since_latest || {};
    if (Array.isArray(since.prs)) {
      since.prs.forEach(function (pr) { merged.push(Number(pr.number)); });
    }
    return {
      release: latestReleaseTag(snapshot),
      open: open,
      merged: merged,
      mergedCount: since.count !== undefined ? Number(since.count) : merged.length,
    };
  }

  function detectMoments(previous, next) {
    if (!previous) {
      return { firstLoad: true, newRelease: null, newMerged: [], newOpenPrs: [] };
    }
    var a = snapshotKeys(previous);
    var b = snapshotKeys(next);
    var newRelease = null;
    if (a.release && b.release && a.release !== b.release) {
      var av = String(a.release).replace(/^v/, "").split(".").map(Number);
      var bv = String(b.release).replace(/^v/, "").split(".").map(Number);
      var newer = false;
      for (var i = 0; i < 3; i++) {
        var x = av[i] || 0, y = bv[i] || 0;
        if (y !== x) { newer = y > x; break; }
      }
      if (newer) newRelease = b.release;
    }
    var prevMerged = {};
    a.merged.forEach(function (n) { prevMerged[n] = true; });
    var newMerged = b.merged.filter(function (n) { return !prevMerged[n]; });
    if (!newMerged.length && b.mergedCount > a.mergedCount && b.mergedCount > 0) {
      newMerged = ["count:" + (b.mergedCount - a.mergedCount)];
    }
    var prevOpen = {};
    a.open.forEach(function (k) { prevOpen[k] = true; });
    var newOpenPrs = b.open.filter(function (k) { return !prevOpen[k]; });
    return { firstLoad: false, newRelease: newRelease, newMerged: newMerged, newOpenPrs: newOpenPrs };
  }

  // --- misc payload summaries -------------------------------------------
  function summarizeSources(sources) {
    var bad = [];
    var ok = [];
    if (sources && typeof sources === "object") {
      Object.keys(sources).forEach(function (name) {
        var src = sources[name] || {};
        if (src.status === "ok") ok.push(name);
        else bad.push({ name: name, error: src.error || "unavailable" });
      });
    }
    return { ok: ok, bad: bad };
  }

  function openPrCount(status) {
    if (!status) return null;
    var total = 0;
    var seen = false;
    statusProjects(status).forEach(function (repo) {
      if (repo && Array.isArray(repo.open_prs)) {
        seen = true;
        total += repo.open_prs.length;
      }
    });
    return seen ? total : null;
  }

  // --- plugin shell model -------------------------------------------------
  var PRIMARY_IDS = ["status", "releases", "ask"];
  var ROUTE_ALIASES = {
    status: "status",
    stats: "releases",
    road: "releases",
    releases: "releases",
    ask: "ask",
    chat: "ask",
    activity: "activity",
    stream: "activity",
    actions: "actions",
    settings: "settings",
    decisions: "decisions",
    moves: "decisions",
    "your-move": "decisions",
  };

  function pluginNavOrder(plugin) {
    var nav = (plugin && plugin.nav) || {};
    var order = Number(nav.order);
    return Number.isFinite(order) ? order : 999;
  }

  function pluginKind(plugin) {
    var panes = (plugin && plugin.panes) || [];
    return panes.length && panes[0] && panes[0].kind ? String(panes[0].kind) : "unknown";
  }

  // Build the nav/route model from GET /api/plugins (labels, icons, order, enabled).
  function shellModel(registry, opts) {
    var list = registry && Array.isArray(registry.plugins) ? registry.plugins.filter(Boolean) : [];
    var primaryIds = opts && Array.isArray(opts.primary) ? opts.primary : PRIMARY_IDS;
    var byId = {};
    var all = list.map(function (p) {
      var nav = p.nav || {};
      var entry = {
        id: String(p.id || ""),
        name: String(p.name || p.id || ""),
        description: String(p.description || ""),
        core: Boolean(p.core),
        enabled: p.enabled !== false,
        capabilities: Array.isArray(p.capabilities) ? p.capabilities.slice() : [],
        label: String(nav.label || p.name || p.id || ""),
        icon: String(nav.icon || "dot"),
        order: pluginNavOrder(p),
        kind: pluginKind(p),
        staticBase: typeof p.static_base === "string" && p.static_base ? p.static_base : null,
        routes: Array.isArray(p.routes) ? p.routes.slice() : [],
      };
      byId[entry.id] = entry;
      return entry;
    });
    all.sort(function (a, b) { return a.order - b.order || a.id.localeCompare(b.id); });
    var enabled = all.filter(function (p) { return p.enabled; });
    var primary = [];
    primaryIds.forEach(function (id) {
      if (byId[id] && byId[id].enabled) primary.push(byId[id]);
    });
    var primarySet = {};
    primary.forEach(function (p) { primarySet[p.id] = true; });
    var secondary = enabled.filter(function (p) { return !primarySet[p.id]; });
    return {
      all: all,
      enabled: enabled,
      disabled: all.filter(function (p) { return !p.enabled; }),
      primary: primary,
      secondary: secondary,
      byId: byId,
      loadErrors: registry && Array.isArray(registry.load_errors) ? registry.load_errors.slice() : [],
    };
  }

  function resolveRoute(hash, model) {
    var raw = String(hash || "").replace(/^#/, "").replace(/^\/+/, "").split("?")[0].toLowerCase();
    var id = ROUTE_ALIASES[raw] || raw;
    if (id && model && model.byId && model.byId[id]) return id;
    if (model && model.primary && model.primary.length) return model.primary[0].id;
    if (model && model.enabled && model.enabled.length) return model.enabled[0].id;
    return null;
  }

  function routeHash(pluginId) {
    return "#" + String(pluginId || "status");
  }

  function pluginEnabled(registry, id) {
    var list = registry && Array.isArray(registry.plugins) ? registry.plugins : [];
    var found = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) { found = list[i]; break; }
    }
    return Boolean(found && found.enabled !== false);
  }

  // --- Ask chat helpers ---------------------------------------------------
  function mergeMessages(previous, incoming, full) {
    var prev = Array.isArray(previous) ? previous : [];
    var next = Array.isArray(incoming) ? incoming : [];
    if (full || !prev.length) return next.slice();
    var order = [];
    var map = {};
    prev.forEach(function (m) {
      if (m && m.id) { order.push(m.id); map[m.id] = m; }
    });
    next.forEach(function (m) {
      if (!m || !m.id) return;
      if (!map[m.id]) order.push(m.id);
      map[m.id] = m;
    });
    return order.map(function (id) { return map[id]; });
  }

  function chatActivityText(activity) {
    var a = activity || {};
    if (a.running) {
      var current = a.current || {};
      var base = current.stop_requested ? "Stopping reply…" : "Replying…";
      if (a.queued) base += " · " + a.queued + " queued";
      return base;
    }
    if (a.queued) return a.queued + " queued";
    return "Ready";
  }

  function chatActivityTone(activity) {
    var a = activity || {};
    if (a.running) return a.current && a.current.stop_requested ? "amber" : "good";
    if (a.queued) return "amber";
    return "neutral";
  }

  // Speaker label for a chat message: server-side `speaker {name, role, icon, colour}` when present,
  // with a safe dashboard fallback (owner -> "You", master -> "Ember — Studio Master").
  function chatSpeaker(msg) {
    var m = msg || {};
    var sp = m.speaker && typeof m.speaker === "object" ? m.speaker : null;
    if (sp && sp.name) {
      return {
        name: String(sp.name),
        role: sp.role === null || sp.role === undefined ? "" : String(sp.role),
        icon: sp.icon ? String(sp.icon) : (m.role === "owner" ? "person" : "flame"),
        colour: sp.colour ? String(sp.colour) : "",
      };
    }
    if (m.role === "owner") return { name: "You", role: "Owner", icon: "person", colour: "#b7ac99" };
    return { name: "Ember", role: "Studio Master", icon: "flame", colour: "#ff8a4c" };
  }

  function chatSpeakerLabel(msg, speakers) {
    var m = msg || {};
    var sp = m.speaker && typeof m.speaker === "object" ? m.speaker : null;
    var fallback = speakers && typeof speakers === "object" && m.role && speakers[m.role] ? speakers[m.role] : null;
    var speaker = chatSpeaker(sp && sp.name ? m : (fallback ? { role: m.role, speaker: fallback } : m));
    if (speaker.name === "You") return "You";
    return speaker.role ? speaker.name + " — " + speaker.role : speaker.name;
  }

  function chatMessageView(msg) {
    var m = msg || {};
    var status = m.status || "done";
    var text = typeof m.text === "string" ? m.text : "";
    var partial = typeof m.partial === "string" ? m.partial : "";
    var view = {
      id: m.id,
      role: m.role === "owner" ? "owner" : "master",
      speaker: chatSpeaker(m),
      status: status,
      text: text,
      timestamp: m.finished_at || m.at || "",
      error: m.error || null,
      stopped: Boolean(m.stopped),
      truncated: Boolean(m.truncated),
      pending: false,
      streaming: false,
      placeholder: "",
      replyTo: m.reply_to || null,
      model: typeof m.model === "string" && m.model ? m.model : null,
      modelFailovers: Array.isArray(m.model_failovers)
        ? m.model_failovers.filter(function (f) { return f && typeof f.model === "string"; }).map(function (f) {
            return { model: f.model, error: typeof f.error === "string" ? f.error : "" };
          })
        : [],
    };
    if (view.role === "master") {
      if (status === "running") {
        if (partial) { view.text = partial; view.pending = true; view.streaming = true; }
        else if (!text) { view.pending = true; view.placeholder = "Thinking…"; }
      } else if (status === "queued" && !text) {
        view.pending = true;
        view.placeholder = "Queued";
      }
    }
    return view;
  }

  function chatStatusLabel(status) {
    var map = { queued: "Queued", running: "Replying…", done: "", error: "Error", stopped: "Stopped" };
    return map[status] || "";
  }

  // What the bubble body should show for a message view:
  // streamed/complete text when present; a single spinner/placeholder only while there is no text.
  function chatBubbleModel(view) {
    var v = view || {};
    var text = typeof v.text === "string" ? v.text : "";
    if (text) {
      return { kind: "text", text: text, streaming: Boolean(v.streaming || v.status === "running"), spinner: "" };
    }
    if (v.status === "queued") return { kind: "spinner", text: "", streaming: false, spinner: "Queued" };
    if (v.status === "running") return { kind: "spinner", text: "", streaming: false, spinner: v.placeholder || "Thinking…" };
    if (v.pending) return { kind: "spinner", text: "", streaming: false, spinner: v.placeholder || "Working…" };
    return { kind: "empty", text: "", streaming: false, spinner: "" };
  }

  // Cursor for delta polling: everything before the first pending (queued/running) message is immutable,
  // so poll from the message right before it; when nothing is pending, poll from the newest message.
  // Returns null when a full thread fetch is needed (no messages, or the first message is still pending).
  function chatPollSince(messages, latestId) {
    var list = Array.isArray(messages) ? messages : [];
    var firstPending = -1;
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (m && (m.status === "queued" || m.status === "running")) { firstPending = i; break; }
    }
    if (firstPending === 0) return null;
    if (firstPending > 0) return list[firstPending - 1] && list[firstPending - 1].id ? list[firstPending - 1].id : null;
    if (latestId) return latestId;
    if (list.length) {
      var last = list[list.length - 1];
      return last && last.id ? last.id : null;
    }
    return null;
  }

  function chatCanSend(text, maxChars) {
    var s = String(text === null || text === undefined ? "" : text).trim();
    var max = Number(maxChars) || 2000;
    return s.length > 0 && s.length <= max;
  }

  function chatErrorText(payload, status) {
    var p = payload || {};
    var code = p.error || (status === 429 ? "rate_limited" : status === 401 ? "pin_required" : "");
    if (code === "queue_full") return "Queue is full (" + (p.limit || 10) + " pending) — wait for a reply to finish.";
    if (code === "message_required") return "Type a message first.";
    if (code === "message_too_long") return "Message is too long (max " + (p.max || 2000) + " characters).";
    if (code === "invalid_message") return "Message contains unsupported control characters.";
    if (code === "message_not_found" || code === "invalid_message_id") return "That message is no longer in the thread.";
    if (code === "capability_denied") return "This dashboard isn't allowed to send messages (capability denied).";
    if (code === "plugin_disabled") return "Ask is disabled in Settings.";
    if (code === "rate_limited") return "Slow down — try again in " + (p.retry_after || 5) + " s.";
    if (code === "pin_required") return "PIN required — reload the page to unlock.";
    return p.message || p.error || "Request failed — check the connection and try again.";
  }

  // --- Your move / decisions helpers --------------------------------------
  var DECISION_ACTIONS = ["approve", "deny", "reply", "later"];

  function decisionActionLabel(action) {
    return { approve: "Approved", deny: "Denied", reply: "Replied", later: "Snoozed" }[action] || "Recorded";
  }

  function decisionActionButton(action) {
    return { approve: "Approve", deny: "Deny", reply: "Reply", later: "Later" }[action] || String(action || "");
  }

  function decisionActionTone(action) {
    return { approve: "good", deny: "bad", reply: "sky", later: "amber" }[action] || "neutral";
  }

  function decisionRecordSummary(record) {
    if (!record) return null;
    var action = record.action || "";
    var wake = record.wake || {};
    var base = decisionActionLabel(action);
    var tone = action === "approve" ? "good" : action === "deny" ? "bad" : action === "later" ? "amber" : "neutral";
    var text = base;
    if (action === "later") {
      text = record.snoozed_until ? "Snoozed until " + fmtTime(record.snoozed_until) : "Snoozed";
    } else if (wake.state === "notified") {
      text = base + " · Studio notified";
    } else if (wake.state === "failed") {
      text = base + " · wake failed" + (wake.error ? ": " + wake.error : "");
      tone = "bad";
    } else if (wake.state === "pending") {
      text = base + " · waking Studio…";
      tone = "amber";
    }
    return {
      text: text,
      tone: tone,
      action: action,
      wakeState: wake.state || null,
      revised: Boolean(record.revised_from),
      pending: wake.state === "pending",
      recordId: record.record_id || "",
    };
  }

  function decisionErrorText(payload, status) {
    var p = payload || {};
    var code = p.error || (status === 429 ? "rate_limited" : status === 401 ? "pin_required" : "");
    if (code === "rate_limited") return "Slow down — try again in " + (p.retry_after || 5) + " s.";
    if (code === "unknown_item") return "This item is no longer in the ledger.";
    if (code === "note_required") return "Add a note for a reply decision.";
    if (code === "note_too_long") return "Note is too long (max " + (p.max || 2000) + " characters).";
    if (code === "invalid_note") return "Note contains unsupported characters.";
    if (code === "invalid_action" || code === "invalid_item_id") return "That decision request was invalid.";
    if (code === "capability_denied") return "This dashboard can't submit decisions (capability denied).";
    if (code === "plugin_disabled") return "Your move is disabled in Settings.";
    if (code === "decisions_write_failed") return "Could not write the decision to Studio files — check disk and permissions.";
    if (code === "pin_required") return "PIN required — reload the page to unlock.";
    return p.message || p.error || "Decision could not be recorded — try again.";
  }

  // Stable signature of the ledger's Waiting-on-owner table for read-only card re-rendering.
  function movesSignature(ledger) {
    if (!ledger || typeof ledger !== "object") return "";
    var items = Array.isArray(ledger.waiting_on_owner) ? ledger.waiting_on_owner : [];
    return JSON.stringify({ status: ledger.status || null, error: ledger.error || null, items: items });
  }

  function decisionCounts(items) {
    var list = Array.isArray(items) ? items : [];
    var counts = { total: list.length, open: 0, answered: 0, snoozed: 0 };
    list.forEach(function (item) {
      if (!item) return;
      if (item.snooze_active) counts.snoozed += 1;
      else if (item.answered) counts.answered += 1;
      else counts.open += 1;
    });
    return counts;
  }

  function validateDecisionInput(action, note, maxNote) {
    var trimmed = String(note === null || note === undefined ? "" : note).trim();
    var max = Number(maxNote) || 2000;
    if (DECISION_ACTIONS.indexOf(action) === -1) return { ok: false, error: "invalid_action", note: trimmed };
    if (trimmed.length > max) return { ok: false, error: "note_too_long", note: trimmed };
    if (action === "reply" && !trimmed) return { ok: false, error: "note_required", note: trimmed };
    return { ok: true, error: null, note: trimmed };
  }

  // --- Studio actions helpers ---------------------------------------------
  function parseRunId(text) {
    var s = String(text === null || text === undefined ? "" : text).trim();
    if (!/^\d{1,12}$/.test(s)) return null;
    var value = parseInt(s, 10);
    return value > 0 ? value : null;
  }

  function isAllowedCiRepo(repo, allowedRepos) {
    var list = Array.isArray(allowedRepos) ? allowedRepos : [];
    return list.indexOf(String(repo || "")) !== -1;
  }

  function jobStateLabel(state) {
    return { queued: "Queued", running: "Running", done: "Done", error: "Failed" }[state] || "Unknown";
  }

  function actionErrorText(payload, status) {
    var p = payload || {};
    var code = p.error || (status === 429 ? "rate_limited" : status === 401 ? "pin_required" : "");
    if (code === "rate_limited") return "Slow down — try again in " + (p.retry_after || 5) + " s.";
    if (code === "script_missing") return "Action script not found in the Studio folder" + (p.detail ? ": " + p.detail : ".");
    if (code === "script_timeout") return "The action timed out — it kept running too long.";
    if (code === "script_failed") return "Action failed" + (p.returncode ? " (exit " + p.returncode + ")" : "") + (p.detail ? ": " + p.detail : ".");
    if (code === "repo_not_allowed") return "This repository is not allowlisted for CI retries.";
    if (code === "invalid_run_id") return "Enter a positive numeric workflow run id (up to 12 digits).";
    if (code === "not_failed_run") return "That run is not a failed run — only failed runs can be retried.";
    if (code === "verify_failed") return "Could not verify the run with gh" + (p.detail ? ": " + p.detail : ".");
    if (code === "rerun_failed") return "gh could not rerun the failed jobs" + (p.detail ? ": " + p.detail : ".");
    if (code === "capability_denied") return "This dashboard can't run that action (capability denied).";
    if (code === "plugin_disabled") return "Actions are disabled in Settings.";
    if (code === "job_not_found") return "That job is no longer in memory (the dashboard may have restarted).";
    if (code === "pin_required") return "PIN required — reload the page to unlock.";
    return p.message || p.error || "Action failed — try again.";
  }

  // --- Settings helpers ---------------------------------------------------
  function isAutoModel(value) {
    return typeof value === "string" && value.trim().toLowerCase() === "auto";
  }

  function settingsModelMode(value) {
    return isAutoModel(value) || value === null || value === undefined || String(value).trim() === "" ? "auto" : "manual";
  }

  function settingsDraft(values) {
    var v = values || {};
    var plugins = {};
    Object.keys(v.plugins || {}).forEach(function (id) { plugins[id] = v.plugins[id] !== false; });
    return {
      ask_model: v.ask_model === null || v.ask_model === undefined ? "" : String(v.ask_model),
      model_mode: settingsModelMode(v.ask_model),
      studio_agent: v.studio_agent === null || v.studio_agent === undefined ? "" : String(v.studio_agent),
      cache_ttl: v.cache_ttl === null || v.cache_ttl === undefined ? "" : String(v.cache_ttl),
      plugins: plugins,
    };
  }

  function settingsDiff(draft, values) {
    var d = draft || {};
    var v = values || {};
    var payload = {};
    var currentPlugins = v.plugins || {};
    var pluginDiff = {};
    var hasPluginDiff = false;
    Object.keys(d.plugins || {}).forEach(function (id) {
      if (currentPlugins[id] === undefined) return;
      var next = Boolean(d.plugins[id]);
      var prev = currentPlugins[id] !== false;
      if (next !== prev) { pluginDiff[id] = next; hasPluginDiff = true; }
    });
    if (hasPluginDiff) payload.plugins = pluginDiff;
    var model = String(d.ask_model === null || d.ask_model === undefined ? "" : d.ask_model).trim();
    var curModel = v.ask_model === null || v.ask_model === undefined ? "" : String(v.ask_model).trim();
    if (model !== curModel) payload.ask_model = model || null;
    var agent = String(d.studio_agent === null || d.studio_agent === undefined ? "" : d.studio_agent).trim();
    var curAgent = v.studio_agent === null || v.studio_agent === undefined ? "" : String(v.studio_agent).trim();
    if (agent !== curAgent) payload.studio_agent = agent || null;
    var ttlRaw = String(d.cache_ttl === null || d.cache_ttl === undefined ? "" : d.cache_ttl).trim();
    var curTtl = v.cache_ttl === null || v.cache_ttl === undefined ? "" : String(v.cache_ttl);
    if (ttlRaw !== curTtl) {
      payload.cache_ttl = ttlRaw === "" ? null : (/^-?\d+$/.test(ttlRaw) ? parseInt(ttlRaw, 10) : ttlRaw);
    }
    return payload;
  }

  function regexMatches(pattern, value) {
    if (!pattern) return true;
    try {
      return new RegExp(pattern).test(String(value));
    } catch (_) {
      return true;
    }
  }

  function validateSettingsPayload(payload, limits) {
    var errors = {};
    var lim = limits || {};
    if (Object.prototype.hasOwnProperty.call(payload, "ask_model") && payload.ask_model !== null) {
      var modelValue = typeof payload.ask_model === "string" ? payload.ask_model.trim() : "";
      var autoOk = isAutoModel(modelValue);
      if (!autoOk && (!modelValue || !regexMatches(lim.ask_model_pattern, modelValue))) {
        errors.ask_model = 'Use Auto (OpenCode default) or provider/model[#variant]. Leave blank for Auto.';
      }
    }
    if (Object.prototype.hasOwnProperty.call(payload, "studio_agent") && payload.studio_agent !== null) {
      if (typeof payload.studio_agent !== "string" || !payload.studio_agent || !regexMatches(lim.studio_agent_pattern, payload.studio_agent)) {
        errors.studio_agent = "Use a lowercase agent id (a–z, 0–9, -). Leave blank for the default.";
      }
    }
    if (Object.prototype.hasOwnProperty.call(payload, "cache_ttl") && payload.cache_ttl !== null) {
      var min = lim.cache_ttl && lim.cache_ttl.min !== undefined ? Number(lim.cache_ttl.min) : 5;
      var max = lim.cache_ttl && lim.cache_ttl.max !== undefined ? Number(lim.cache_ttl.max) : 3600;
      var value = payload.cache_ttl;
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        errors.cache_ttl = "Enter a whole number between " + min + " and " + max + " seconds.";
      }
    }
    return { ok: Object.keys(errors).length === 0, errors: errors };
  }

  function settingsChangeList(payload) {
    var out = [];
    if (payload.plugins) {
      Object.keys(payload.plugins).forEach(function (id) {
        out.push((payload.plugins[id] ? "Enabled " : "Disabled ") + id);
      });
    }
    if (Object.prototype.hasOwnProperty.call(payload, "ask_model")) {
      if (isAutoModel(payload.ask_model)) out.push("Ask model → Auto");
      else out.push(payload.ask_model ? "Ask model → " + payload.ask_model : "Ask model reset to default");
    }
    if (Object.prototype.hasOwnProperty.call(payload, "studio_agent")) out.push(payload.studio_agent ? "Studio agent → " + payload.studio_agent : "Studio agent reset to default");
    if (Object.prototype.hasOwnProperty.call(payload, "cache_ttl")) out.push(payload.cache_ttl === null ? "Cache TTL reset to default" : "Cache TTL → " + payload.cache_ttl + " s");
    return out;
  }

  // --- Model picker / Auto selection helpers -------------------------------
  function modelLabel(model) {
    if (!model) return "";
    if (typeof model === "string") return model;
    return String(model.label || model.name || model.id || "");
  }

  function autoModelKindLabel(auto) {
    if (!auto) return "";
    var id = String(auto.model || "");
    if (auto.free || /-free$/.test(id)) return "Free model";
    if (auto.kind === "default") return "OpenCode default";
    if (auto.kind === "fallback") return "Fallback";
    return "Model";
  }

  function modelMatchesQuery(model, query) {
    var q = String(query === null || query === undefined ? "" : query).trim().toLowerCase();
    if (!q) return true;
    if (!model || typeof model !== "object") return false;
    return [model.id, model.name, model.label, model.provider].some(function (part) {
      return part && String(part).toLowerCase().indexOf(q) !== -1;
    });
  }

  function providerRank(provider) {
    return 0;
  }

  function modelGroups(source, query) {
    var list = [];
    if (Array.isArray(source)) list = source.slice();
    else if (source && Array.isArray(source.models) && source.models.length) list = source.models.slice();
    else if (source && Array.isArray(source.providers)) {
      source.providers.forEach(function (p) { (p.models || []).forEach(function (m) { list.push(m); }); });
    }
    var byProvider = {};
    list.forEach(function (m) {
      if (!m || typeof m !== "object" || !m.id) return;
      if (!modelMatchesQuery(m, query)) return;
      var provider = String(m.provider || "other");
      if (!byProvider[provider]) byProvider[provider] = [];
      byProvider[provider].push(m);
    });
    return Object.keys(byProvider).sort(function (a, b) {
      return providerRank(a) - providerRank(b) || a.localeCompare(b);
    }).map(function (provider) {
      return {
        provider: provider,
        models: byProvider[provider].sort(function (a, b) {
          return String(a.name || a.id).localeCompare(String(b.name || b.id));
        }),
      };
    });
  }

  function settingsErrorText(payload, status) {
    var p = payload || {};
    var code = p.error || (status === 429 ? "rate_limited" : status === 401 ? "pin_required" : "");
    if (code === "rate_limited") return "Settings writes are rate limited — try again in " + (p.retry_after || 5) + " s.";
    if (code === "unknown_setting") return "Unknown setting" + (p.keys ? ": " + p.keys.join(", ") : "") + ".";
    if (code === "unknown_plugin") return "Unknown plugin" + (p.plugin ? ": " + p.plugin : "") + ".";
    if (code === "cannot_disable_core") return "Core plugins can't be disabled" + (p.plugin ? " (" + p.plugin + ")" : "") + ".";
    if (code === "invalid_value") return p.message || "Invalid value" + (p.key ? " for " + p.key : "") + ".";
    if (code === "nothing_to_update") return "No changes to save.";
    if (code === "capability_denied") return "This dashboard can't change settings (capability denied).";
    if (code === "plugin_disabled") return "Settings are disabled.";
    if (code === "pin_required") return "PIN required — reload the page to unlock.";
    return p.message || p.error || "Settings could not be saved — try again.";
  }

  return {
    PRESENCE: PRESENCE,
    plural: plural,
    truncate: truncate,
    parseTime: parseTime,
    fmtTime: fmtTime,
    fmtDate: fmtDate,
    fmtShortDate: fmtShortDate,
    fmtRel: fmtRel,
    fmtNum: fmtNum,
    fmtBytes: fmtBytes,
    fmtGap: fmtGap,
    riskInfo: riskInfo,
    waitingSummary: waitingSummary,
    versesText: versesText,
    newTranslationLabel: newTranslationLabel,
    repoShortName: repoShortName,
    prCheckState: prCheckState,
    prCheckText: prCheckText,
    ciCounts: ciCounts,
    summarizeChecks: summarizeChecks,
    findFailingCi: findFailingCi,
    latestReleaseTag: latestReleaseTag,
    derivePresence: derivePresence,
    buildStream: buildStream,
    buildWaypoints: buildWaypoints,
    categoryClass: categoryClass,
    buildCategoryRows: buildCategoryRows,
    constellationPoints: constellationPoints,
    terrainShape: terrainShape,
    snapshotKeys: snapshotKeys,
    detectMoments: detectMoments,
    summarizeSources: summarizeSources,
    openPrCount: openPrCount,
    PRIMARY_IDS: PRIMARY_IDS,
    ROUTE_ALIASES: ROUTE_ALIASES,
    shellModel: shellModel,
    resolveRoute: resolveRoute,
    routeHash: routeHash,
    pluginEnabled: pluginEnabled,
    mergeMessages: mergeMessages,
    chatActivityText: chatActivityText,
    chatActivityTone: chatActivityTone,
    chatSpeaker: chatSpeaker,
    chatSpeakerLabel: chatSpeakerLabel,
    chatMessageView: chatMessageView,
    chatStatusLabel: chatStatusLabel,
    chatBubbleModel: chatBubbleModel,
    chatPollSince: chatPollSince,
    chatCanSend: chatCanSend,
    chatErrorText: chatErrorText,
    DECISION_ACTIONS: DECISION_ACTIONS,
    decisionActionLabel: decisionActionLabel,
    decisionActionButton: decisionActionButton,
    decisionActionTone: decisionActionTone,
    decisionRecordSummary: decisionRecordSummary,
    decisionErrorText: decisionErrorText,
    movesSignature: movesSignature,
    decisionCounts: decisionCounts,
    validateDecisionInput: validateDecisionInput,
    parseRunId: parseRunId,
    isAllowedCiRepo: isAllowedCiRepo,
    jobStateLabel: jobStateLabel,
    actionErrorText: actionErrorText,
    isAutoModel: isAutoModel,
    settingsModelMode: settingsModelMode,
    settingsDraft: settingsDraft,
    settingsDiff: settingsDiff,
    validateSettingsPayload: validateSettingsPayload,
    settingsChangeList: settingsChangeList,
    settingsErrorText: settingsErrorText,
    modelLabel: modelLabel,
    autoModelKindLabel: autoModelKindLabel,
    modelMatchesQuery: modelMatchesQuery,
    modelGroups: modelGroups,
  };
});
