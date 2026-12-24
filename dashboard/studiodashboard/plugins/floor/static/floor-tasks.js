/* The Floor — Tasks rail model (ledger tasks: running / waiting / backlog).
 * Pure, no DOM, no network, no timers. UMD-ish: attaches window.StudioFloorTasks + module.exports.
 *
 * Honesty rules baked in here:
 *  - `tasks.available === false` / `ok === false` is rendered as a quiet unavailable note with its
 *    real reason — never as empty groups.
 *  - Counts come from `tasks.counts` (true ledger totals); the backend lists at most 50 rows per
 *    group, so a capped group says "Showing X of Y" and never pretends the rows are the total.
 *  - No links are invented: the task-file hint is plain text derived only from a real `T-…` id. */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.StudioFloorTasks = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var GROUPS = ["running", "waiting", "backlog"];
  var GROUP_LABELS = { running: "Running", waiting: "Waiting", backlog: "Backlog" };
  var EMPTY_LABELS = {
    running: "No running tasks",
    waiting: "No waiting tasks",
    backlog: "No backlog tasks",
  };
  var SECTION_NOTES = {
    active: "Active table in the Studio ledger",
    waiting: "Waiting on owner table in the Studio ledger",
    blocked: "Blocked table in the Studio ledger",
  };
  // Display names for a few known project ids (the snapshot carries ids only);
  // project names come from the user's own registry, so unknown ids stay as-is.
  var PROJECT_LABELS = {
    studio: "Studio",
    "studio-alpha": "Studio Alpha",
  };
  var TASK_ID_RE = /^T-\d+(?:-\d+)?[a-z]?$/i;
  var GENERATED_ID_RE = /^(?:waiting|blocked)-\d+$/i;

  function str(value) {
    return value === null || value === undefined ? "" : String(value);
  }

  function cleanText(value) {
    return str(value).replace(/\s+/g, " ").trim();
  }

  function num(value, fallback) {
    var n = Number(value);
    if (!Number.isFinite(n) || n < 0) return fallback;
    return Math.floor(n);
  }

  function plural(n, one, many) {
    return n === 1 ? one : (many || one + "s");
  }

  function projectLabel(id) {
    var key = cleanText(id).toLowerCase();
    return PROJECT_LABELS[key] || cleanText(id);
  }

  // Small deterministic hash for a stable DOM key per (group, id, title) row.
  function hashText(text) {
    var h = 5381;
    var s = str(text);
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }

  // Natural-order key so numeric suffixes compare as numbers: T-…-100 before T-…-99,
  // waiting-10 before waiting-2 (the backend's raw lexical sort got these backwards).
  function naturalKey(id) {
    return cleanText(id).toLowerCase().replace(/\d+/g, function (digits) {
      var padded = digits;
      while (padded.length < 12) padded = "0" + padded;
      return padded;
    });
  }

  function compareIdsDesc(a, b) {
    var ka = naturalKey(a);
    var kb = naturalKey(b);
    if (ka === kb) return 0;
    return ka < kb ? 1 : -1;
  }

  function sectionNote(section) {
    return SECTION_NOTES[cleanText(section).toLowerCase()] || "Studio ledger";
  }

  // The task file path is only hinted for rows whose id really names a Studio task file.
  function taskFileHint(id) {
    var value = cleanText(id);
    return TASK_ID_RE.test(value) ? "work/tasks/" + value + ".md" : "";
  }

  function projectLabelsFor(item) {
    var out = [];
    if (!item || typeof item !== "object") return out;
    if (Array.isArray(item.projectLabels)) {
      item.projectLabels.forEach(function (entry) {
        if (entry && entry.label && out.indexOf(entry.label) === -1) out.push(str(entry.label));
      });
      return out;
    }
    var rawProjects = Array.isArray(item.projects) ? item.projects : [];
    rawProjects.forEach(function (pid) {
      var label = projectLabel(pid);
      if (label && out.indexOf(label) === -1) out.push(label);
    });
    return out;
  }

  // Full accessible/hover label for a task row: id — title — projects — owner — status.
  function taskItemLabel(item) {
    if (!item || typeof item !== "object") return "Task";
    var bits = [];
    var id = cleanText(item.id);
    var title = cleanText(item.title);
    if (id) bits.push(id);
    if (title) bits.push(title);
    var labels = projectLabelsFor(item);
    if (labels.length) bits.push(labels.join(", "));
    var owner = cleanText(item.owner);
    if (owner) bits.push(owner);
    var status = cleanText(item.status);
    if (status) bits.push(status);
    return bits.join(" — ") || "Task";
  }

  function normalizeItem(raw, group) {
    if (!raw || typeof raw !== "object") return null;
    var id = cleanText(raw.id);
    var title = cleanText(raw.title);
    if (!id && !title) return null;
    var projects = [];
    if (Array.isArray(raw.projects)) {
      raw.projects.forEach(function (entry) {
        var pid = cleanText(entry);
        if (pid && projects.indexOf(pid) === -1) projects.push(pid);
      });
    }
    var projectLabels = projects.map(function (pid) {
      return { id: pid, label: projectLabel(pid) };
    });
    var section = cleanText(raw.section) || (group === "waiting" ? "waiting" : "active");
    var item = {
      group: group,
      id: id,
      idText: id || "—",
      title: title || id,
      projects: projects,
      projectLabels: projectLabels,
      projectText: projectLabels.map(function (entry) { return entry.label; }).join(", "),
      owner: cleanText(raw.owner),
      status: cleanText(raw.status),
      section: section,
      sectionNote: sectionNote(section),
      isGenerated: !id || GENERATED_ID_RE.test(id),
      taskFileHint: taskFileHint(id),
    };
    item.ariaLabel = taskItemLabel(item);
    item.key = group + ":" + (id || "task") + ":" + hashText(item.title);
    return item;
  }

  function taskCountsLine(counts) {
    var c = counts || {};
    return GROUPS.map(function (group) {
      return Math.max(0, num(c[group], 0)) + " " + group;
    }).join(" · ");
  }

  function taskSummaryAria(counts) {
    var c = counts || {};
    return GROUPS.map(function (group) {
      return Math.max(0, num(c[group], 0)) + " " + group;
    }).join(", ");
  }

  function emptyGroups() {
    return { running: 0, waiting: 0, backlog: 0 };
  }

  function loadingModel() {
    return {
      state: "loading",
      loaded: false,
      ok: false,
      available: false,
      error: "",
      errorLine: "",
      updatedAt: "",
      stale: false,
      counts: emptyGroups(),
      total: 0,
      totalLabel: "0 tasks",
      summaryLine: "Loading…",
      summaryAria: "Tasks loading",
      groups: [],
      empty: false,
    };
  }

  function unavailableModel(error, options, updatedAt) {
    var message = cleanText(error) || "task list unavailable";
    var opts = options || {};
    return {
      state: "unavailable",
      loaded: true,
      ok: false,
      available: false,
      error: message,
      errorLine: "Tasks unavailable — " + message,
      updatedAt: cleanText(updatedAt),
      stale: Boolean(opts.stale),
      counts: emptyGroups(),
      total: 0,
      totalLabel: "0 tasks",
      // Phone collapsed summary stays honest without expanding: "unavailable — <reason>".
      summaryLine: "unavailable — " + message,
      summaryAria: "Tasks unavailable",
      groups: [],
      empty: false,
    };
  }

  function readyModel(tasks, options) {
    var opts = options || {};
    var rawGroups = tasks.groups && typeof tasks.groups === "object" ? tasks.groups : {};
    var rawCounts = tasks.counts && typeof tasks.counts === "object" ? tasks.counts : {};
    var counts = emptyGroups();
    var groups = GROUPS.map(function (group) {
      var list = Array.isArray(rawGroups[group]) ? rawGroups[group] : [];
      var items = [];
      list.forEach(function (raw) {
        var item = normalizeItem(raw, group);
        if (item) items.push(item);
      });
      items.sort(function (a, b) {
        return compareIdsDesc(a.id, b.id);
      });
      var seenKeys = {};
      items.forEach(function (item) {
        if (seenKeys[item.key] !== undefined) {
          seenKeys[item.key] += 1;
          item.key = item.key + "-" + seenKeys[item.key];
        } else {
          seenKeys[item.key] = 1;
        }
      });
      var listed = items.length;
      var count = Math.max(num(rawCounts[group], listed), listed);
      counts[group] = count;
      var capped = count > listed;
      return {
        key: group,
        label: GROUP_LABELS[group],
        count: count,
        listed: listed,
        capped: capped,
        cappedLabel: capped ? "Showing " + listed + " of " + count : "",
        empty: count === 0,
        emptyLabel: EMPTY_LABELS[group],
        items: items,
      };
    });
    var total = counts.running + counts.waiting + counts.backlog;
    return {
      state: "ready",
      loaded: true,
      ok: true,
      available: true,
      error: "",
      errorLine: "",
      updatedAt: cleanText(tasks.updated_at),
      stale: Boolean(opts.stale),
      counts: counts,
      total: total,
      totalLabel: total + " " + plural(total, "task"),
      summaryLine: taskCountsLine(counts),
      summaryAria: taskSummaryAria(counts),
      groups: groups,
      empty: total === 0,
    };
  }

  // Snapshot `tasks` object -> rail view model. `opts.loaded` distinguishes "snapshot not here
  // yet" (loading placeholder) from "snapshot arrived without a task list" (honest unavailable).
  function tasksRailModel(tasks, opts) {
    var options = opts || {};
    if (!tasks || typeof tasks !== "object") {
      if (options.loaded) {
        return unavailableModel(options.error || "task list not in this snapshot", options, "");
      }
      return loadingModel();
    }
    if (tasks.available === false || tasks.ok === false) {
      return unavailableModel(tasks.error || "task list unavailable", options, tasks.updated_at);
    }
    return readyModel(tasks, options);
  }

  function findTaskItem(rail, key) {
    if (!rail || !Array.isArray(rail.groups) || !key) return null;
    var wanted = str(key);
    for (var g = 0; g < rail.groups.length; g++) {
      var group = rail.groups[g];
      if (!group || !Array.isArray(group.items)) continue;
      for (var i = 0; i < group.items.length; i++) {
        if (group.items[i] && group.items[i].key === wanted) return group.items[i];
      }
    }
    return null;
  }

  // Detail sheet view model for a task row (plain text; no links are invented).
  function taskSheetModel(item) {
    if (!item || typeof item !== "object") return null;
    var id = cleanText(item.id);
    var hint = cleanText(item.taskFileHint) || taskFileHint(id);
    var labels = projectLabelsFor(item);
    var section = cleanText(item.section);
    return {
      key: str(item.key),
      id: id,
      idText: id || "—",
      title: cleanText(item.title) || "Untitled task",
      group: cleanText(item.group),
      groupLabel: GROUP_LABELS[cleanText(item.group)] || "Tasks",
      status: cleanText(item.status),
      projectsText: labels.length ? labels.join(", ") : "",
      owner: cleanText(item.owner),
      section: section,
      sectionNote: sectionNote(section),
      taskFileHint: hint,
      taskFileNote: hint ? "if the task file exists in the Studio folder" : "",
      fileNote: hint
        ? "Path hint only; the dashboard does not link task files."
        : "No task file — this row comes from the " + sectionNote(section) + ".",
      ariaLabel: taskItemLabel(item),
    };
  }

  return {
    GROUPS: GROUPS,
    GROUP_LABELS: GROUP_LABELS,
    EMPTY_LABELS: EMPTY_LABELS,
    SECTION_NOTES: SECTION_NOTES,
    PROJECT_LABELS: PROJECT_LABELS,
    projectLabel: projectLabel,
    cleanText: cleanText,
    hashText: hashText,
    naturalKey: naturalKey,
    compareIdsDesc: compareIdsDesc,
    sectionNote: sectionNote,
    taskFileHint: taskFileHint,
    taskItemLabel: taskItemLabel,
    taskCountsLine: taskCountsLine,
    taskSummaryAria: taskSummaryAria,
    tasksRailModel: tasksRailModel,
    findTaskItem: findTaskItem,
    taskSheetModel: taskSheetModel,
  };
});
