/* The Floor — pure feed/layout/streaming logic shared by the browser panel and Node tests.
 * No DOM, no network, no timers. UMD-ish: attaches window.StudioFloor and module.exports.
 *
 * Honesty rules baked in here:
 *  - Only server text is ever revealed; words are advanced from real `delta.appended` data.
 *  - Words appear whole: a partial trailing word waits until its whitespace arrives (or a short
 *    tail hold passes with no new data), and nothing is typed while the buffer is empty.
 *  - Reset/snapshot replaces the node list wholesale (absent sessions are dropped).
 *  - Edges come only from real `parent_id` values; no delegation edges are invented. */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.StudioFloor = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var DEFAULT_INTERVAL_MS = 1000;
  var DEFAULT_MAX_CHARS = 160;
  var DEFAULT_WORD_MS = 60;
  var DEFAULT_HOLD_MS = 700;

  var STATE_ORDER = { working: 0, blocked: 1, error: 2, unknown: 3, idle: 4 };
  var STATE_LABELS = {
    working: "working",
    blocked: "blocked",
    error: "error",
    unknown: "unknown",
    idle: "idle",
    resting: "resting",
  };

  // Identity colours the backend maps (identity.py) -> CSS classes (no inline styles under CSP).
  var COLOUR_KEYS = {
    "#ff8a4c": "ember",
    "#c792ea": "violet",
    "#4f8cff": "blue",
    "#3fb6a8": "teal",
    "#5fd4f4": "cyan",
    "#e879a6": "rose",
    "#f2a93b": "amber",
    "#86d9ae": "sage",
    "#9a8f7d": "stone",
  };

  function str(value) {
    return value === null || value === undefined ? "" : String(value);
  }

  function num(value, fallback) {
    var n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function clampInt(value, min, max, fallback) {
    var n = Math.round(num(value, fallback));
    if (n < min) n = min;
    if (n > max) n = max;
    return n;
  }

  function colourKey(colour) {
    var key = str(colour).toLowerCase();
    return COLOUR_KEYS[key] || "stone";
  }

  function stateLabel(state) {
    return STATE_LABELS[state] || "unknown";
  }

  function capTail(text, maxChars) {
    var s = str(text);
    var max = num(maxChars, DEFAULT_MAX_CHARS) > 0 ? num(maxChars, DEFAULT_MAX_CHARS) : DEFAULT_MAX_CHARS;
    return s.length <= max ? s : s.slice(s.length - max);
  }

  function activityText(activity) {
    return activity && typeof activity === "object" ? str(activity.text) : "";
  }

  function sessionLabel(node) {
    if (!node) return "Untitled session";
    var title = str(node.title).trim();
    return title || "Untitled session";
  }

  function nodeName(node) {
    if (!node) return "unknown";
    return str(node.name) || str(node.role) || str(node.agent) || "unknown";
  }

  function nodeRole(node) {
    if (!node) return "";
    return str(node.role) || str(node.agent) || "";
  }

  function projectLabel(node) {
    if (!node) return "Unassigned";
    var top = node.project && typeof node.project === "object" ? node.project : null;
    if (top) {
      if (str(top.label).trim()) return str(top.label).trim();
      if (str(top.id).trim()) return str(top.id).trim();
    }
    var location = node.location && typeof node.location === "object" ? node.location : {};
    var project = location.project && typeof location.project === "object" ? location.project : {};
    if (str(project.label).trim()) return str(project.label).trim();
    if (str(project.id).trim()) return str(project.id).trim();
    var dir = str(location.directory).trim();
    if (dir) {
      var parts = dir.split(/[\\/]+/).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
    return "Unassigned";
  }

  // Honest project for display: only the derived top-level `project.label` (or a legacy
  // `location.project.label`); never a bare directory basename and never invented.
  function nodeProject(node) {
    if (!node || typeof node !== "object") return "";
    if (node.project === null) return "";
    var top = node.project && typeof node.project === "object" ? node.project : null;
    if (top) return str(top.label).trim();
    var location = node.location && typeof node.location === "object" ? node.location : {};
    var legacy = location.project && typeof location.project === "object" ? location.project : {};
    return str(legacy.label).trim();
  }

  function projectMatched(node) {
    if (!node || typeof node !== "object") return null;
    var src = node.project && typeof node.project === "object"
      ? node.project
      : (node.location && node.location.project && typeof node.location.project === "object" ? node.location.project : null);
    if (!src || typeof src.matched !== "boolean") return null;
    return src.matched;
  }

  function projectSource(node) {
    if (!node || typeof node !== "object" || !node.project || typeof node.project !== "object") return "";
    return str(node.project.source).trim();
  }

  var PROJECT_SOURCE_NOTES = {
    "title-session": "project session",
    "task": "from task",
    "title-alias": "from session title",
    "worktree-path": "from path",
    "parent": "inherited from parent",
    "path-fallback": "folder fallback",
  };
  var TASK_SOURCE_NOTES = {
    "title": "from session title",
    "parent": "inherited from parent",
  };

  function projectSourceNote(source) {
    return PROJECT_SOURCE_NOTES[str(source).trim()] || "";
  }

  function taskSourceNote(source) {
    return TASK_SOURCE_NOTES[str(source).trim()] || "";
  }

  function truncateText(text, maxChars) {
    var s = str(text);
    var max = num(maxChars, 0);
    if (!(max > 0) || s.length <= max) return s;
    if (max === 1) return "…";
    var cut = s.slice(0, max - 1).replace(/[\s,;:.·/—-]+$/, "");
    return cut + "…";
  }

  // Clean a raw task-file status line for display: strip markdown links/images/code/emphasis,
  // collapse whitespace, and cap the result with an end ellipsis.
  function cleanTaskStatus(text, maxChars) {
    var s = str(text);
    if (!s.trim()) return "";
    var max = num(maxChars, 0) > 0 ? Math.round(num(maxChars, 0)) : 160;
    s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
    s = s.replace(/`+/g, "");
    s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
    s = s.replace(/__([^_]+)__/g, "$1");
    s = s.replace(/\s+/g, " ").trim();
    return truncateText(s, max);
  }

  // Compact task label: "T-YYYYMMDD-NNN · title" (id only, title only, or "" when no task).
  function taskLabel(task, maxChars) {
    if (!task || typeof task !== "object") return "";
    var id = str(task.id).trim();
    var title = str(task.title).replace(/\s+/g, " ").trim();
    if (maxChars !== undefined && maxChars !== null) title = truncateText(title, maxChars);
    if (id && title) return id + " · " + title;
    return id || title;
  }

  function normalizeLabel(text) {
    return str(text).replace(/\s+/g, " ").trim().toLowerCase();
  }

  // What a pod/card/sheet should show about a node's project and task. Task line falls back
  // to the session title when no task is linked; nothing is invented when both are missing.
  function nodeContext(node) {
    var ctx = {
      project: "",
      projectSource: "",
      projectNote: "",
      projectMatched: null,
      taskId: "",
      taskTitle: "",
      taskStatus: "",
      taskSource: "",
      taskNote: "",
      title: "",
      line: "",
      kind: "none",
      taskTitleDup: false,
    };
    if (!node || typeof node !== "object") return ctx;
    ctx.title = str(node.title).replace(/\s+/g, " ").trim();
    ctx.project = nodeProject(node);
    ctx.projectSource = projectSource(node);
    ctx.projectNote = projectSourceNote(ctx.projectSource);
    ctx.projectMatched = projectMatched(node);
    var task = node.task && typeof node.task === "object" ? node.task : null;
    if (task) {
      ctx.taskId = str(task.id).trim();
      ctx.taskTitle = str(task.title).replace(/\s+/g, " ").trim();
      ctx.taskStatus = cleanTaskStatus(task.status, 160);
      ctx.taskSource = str(task.source).trim();
      ctx.taskNote = taskSourceNote(ctx.taskSource);
    }
    if (ctx.taskId || ctx.taskTitle) {
      ctx.kind = "task";
      ctx.line = taskLabel(task);
      ctx.taskTitleDup = Boolean(ctx.taskTitle && ctx.title && normalizeLabel(ctx.taskTitle) === normalizeLabel(ctx.title));
    } else if (ctx.title) {
      ctx.kind = "title";
      ctx.line = ctx.title;
    }
    return ctx;
  }

  // --- waiting state + edge helpers (T-158) ---------------------------------

  function childNodesFor(node, nodes) {
    if (!node || !nodes || typeof nodes !== "object") return [];
    var id = node.session_id;
    if (!id) return [];
    return Object.keys(nodes)
      .map(function (key) { return nodes[key]; })
      .filter(function (child) { return child && child.parent_id === id && child.session_id !== id; });
  }

  function foregroundChildren(node, nodes) {
    return childNodesFor(node, nodes).filter(isForeground).sort(function (a, b) {
      return nodeName(a).localeCompare(nodeName(b)) || str(a.session_id).localeCompare(str(b.session_id));
    });
  }

  // A waiting node is a parent that isn't itself working/blocked/error (or unknown) but has at
  // least one foreground child: it is waiting on delegated work, not idle.
  function isWaiting(node, nodes) {
    if (!node || typeof node !== "object") return false;
    if (node.state !== "idle") return false;
    if (isForeground(node)) return false;
    return foregroundChildren(node, nodes).length > 0;
  }

  function waitingInfo(node, nodes) {
    var kids = foregroundChildren(node, nodes);
    var names = kids.map(function (child) { return nodeName(child); });
    var count = names.length;
    var label = "";
    if (count === 1) label = "waiting on " + names[0];
    else if (count > 1) label = "waiting on " + count + " agents";
    return { waiting: Boolean(isWaiting(node, nodes)), count: count, names: names, label: label };
  }

  function waitingLabel(node, nodes) {
    return waitingInfo(node, nodes).label;
  }

  // Core roster nodes (backend `roster: true`): the latest session per core agent id, always
  // included even when older than the window. A roster node that is not foreground (idle/error/
  // unknown) rests as its own quiet orb on the Floor instead of being bucketed into project hubs.
  function isRoster(node) {
    return Boolean(node && typeof node === "object" && node.roster === true);
  }

  function isRosterResting(node, nodes) {
    if (!isRoster(node)) return false;
    if (isForeground(node)) return false;
    if (isWaiting(node, nodes)) return false;
    return true;
  }

  // Last-seen time comes from real timestamps only (`updated_ms`, falling back to `updated_at`).
  function lastSeenMs(node) {
    var ts = node && node.timestamps && typeof node.timestamps === "object" ? node.timestamps : null;
    if (!ts) return null;
    var ms = Number(ts.updated_ms);
    if (Number.isFinite(ms) && ms > 0) return ms;
    var iso = str(ts.updated_at).trim();
    if (iso) {
      var parsed = Date.parse(iso);
      if (!Number.isNaN(parsed)) return parsed;
    }
    return null;
  }

  // Deterministic absolute UTC stamp (no locale dependence in the pure model).
  function utcStamp(ms) {
    var n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return "";
    var d = new Date(n);
    if (Number.isNaN(d.getTime())) return "";
    return d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }

  // Relative label when a reference "now" is supplied; otherwise the absolute UTC stamp.
  function relativeTime(ms, nowMs) {
    var n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return "";
    var now = Number(nowMs);
    if (!Number.isFinite(now) || now <= 0) return utcStamp(n);
    var diff = Math.max(0, now - n);
    var min = Math.round(diff / 60000);
    if (min < 1) return "just now";
    if (min < 60) return min + " min ago";
    var hrs = Math.round(min / 60);
    if (hrs < 24) return hrs + " h ago";
    var days = Math.round(hrs / 24);
    if (days < 7) return days + " d ago";
    return utcStamp(n).slice(0, 10);
  }

  function lastSeenLabel(node, nowMs) {
    var ms = lastSeenMs(node);
    if (ms === null) return "";
    return "last seen " + relativeTime(ms, nowMs);
  }

  // Presentation state adds "waiting" and the roster "resting" state (never mutates the node).
  function presentationState(node, nodes) {
    if (!node) return "unknown";
    if (isWaiting(node, nodes)) return "waiting";
    if (isRosterResting(node, nodes)) return "resting";
    return str(node.state) || "unknown";
  }

  // Edge flow follows the working child (delegation is in progress), not the parent's own
  // momentary state: parent idle/waiting while the child works still flows.
  function edgeKey(from, to) {
    return str(from) + "->" + str(to);
  }

  function edgeFlowActive(child, parent) {
    return Boolean(parent && child && isForeground(child));
  }

  // Pure reconciliation plan for SVG edge elements keyed by from->to: `kept` paths are not
  // touched at all (their dash animation keeps running without restarting).
  function edgeDiff(prevEdges, nextEdges) {
    var prev = {};
    var next = {};
    (Array.isArray(prevEdges) ? prevEdges : []).forEach(function (edge) {
      if (edge && edge.from !== undefined && edge.to !== undefined) prev[edgeKey(edge.from, edge.to)] = edge;
    });
    (Array.isArray(nextEdges) ? nextEdges : []).forEach(function (edge) {
      if (edge && edge.from !== undefined && edge.to !== undefined) next[edgeKey(edge.from, edge.to)] = edge;
    });
    var created = [];
    var updated = [];
    var kept = [];
    var removed = [];
    Object.keys(next).forEach(function (key) {
      if (!prev[key]) {
        created.push(key);
      } else if (str(prev[key].d) !== str(next[key].d) || Boolean(prev[key].active) !== Boolean(next[key].active)) {
        updated.push(key);
      } else {
        kept.push(key);
      }
    });
    Object.keys(prev).forEach(function (key) {
      if (!next[key]) removed.push(key);
    });
    return { created: created, updated: updated, kept: kept, removed: removed };
  }

  // --- word-driven shuttle + card model (T-159) -----------------------------

  var SHUTTLE_STOPS = 10;

  function wordCount(text) {
    var s = str(text).trim();
    if (!s) return 0;
    return s.split(/\s+/).filter(Boolean).length;
  }

  // Ping-pong position 0..1: step advances one stop and bounces off both ends.
  function pingpong(step, stops) {
    var s = Math.max(0, Math.floor(Number(step) || 0));
    var n = Math.max(1, Math.floor(Number(stops) || SHUTTLE_STOPS));
    var period = n * 2;
    var m = s % period;
    return m <= n ? m / n : (period - m) / n;
  }

  function shuttlePosition(step) {
    return Math.round(pingpong(step, SHUTTLE_STOPS) * SHUTTLE_STOPS);
  }

  // Deterministic static fill (0..10) derived from the recent received word count; used as the
  // reduced-motion bar fill (no animation, honest to the real stream).
  function shuttleFill(step) {
    var s = Math.max(0, Math.floor(Number(step) || 0));
    if (!s) return 0;
    return Math.min(SHUTTLE_STOPS, Math.max(1, Math.round(Math.min(s, 12) / 12 * SHUTTLE_STOPS)));
  }

  // rest = no motion (idle/error/unknown/waiting/blocked); sweep = slow continuous sweep
  // (tool work / starting / working with no text yet); bounce = word-driven shuttle.
  function shuttleMode(node, nodes) {
    if (!node) return "rest";
    if (isWaiting(node, nodes)) return "rest";
    if (!isForeground(node)) return "rest";
    if (node.state !== "working") return "rest";
    var activity = node.activity;
    if (!activity || activity.starting) return "sweep";
    var kind = str(activity.kind) || "text";
    if (kind === "tool") return "sweep";
    if (kind === "text" || kind === "thinking") {
      var shown = node.stream ? str(node.stream.shown) : activityText(activity);
      var buffered = Boolean(node.stream && node.stream.buffer);
      return wordCount(shown) > 0 || buffered ? "bounce" : "sweep";
    }
    return "sweep";
  }

  function shuttleModel(node, nodes) {
    var mode = shuttleMode(node, nodes);
    var shown = node && node.stream ? str(node.stream.shown) : activityText(node && node.activity);
    var steps = 0;
    if (node && node.stream && typeof node.stream.steps === "number") steps = Math.max(0, Math.floor(node.stream.steps));
    else steps = wordCount(shown);
    if (mode === "rest") {
      return {
        mode: "rest", steps: 0, pos: 0, fill: 0, sweep: false, reducedFill: 0,
        iconPos: 0, iconBob: false, iconSweep: false, reducedPos: 0,
      };
    }
    var pos = mode === "sweep" ? 0 : shuttlePosition(steps);
    var fill = shuttleFill(steps);
    return {
      mode: mode, steps: steps, pos: pos, fill: fill, sweep: mode === "sweep", reducedFill: fill,
      iconPos: pos, iconBob: true, iconSweep: mode === "sweep", reducedPos: 0,
    };
  }

  // Shape/pulse cue so state is legible from the icon alone (never colour-only).
  var STATE_CUES = {
    working: { ring: "solid", pulse: true, badge: "" },
    blocked: { ring: "double", pulse: false, badge: "pause" },
    waiting: { ring: "dashed", pulse: false, badge: "dots" },
    error: { ring: "solid", pulse: false, badge: "alert" },
    unknown: { ring: "dashed", pulse: false, badge: "dash" },
    idle: { ring: "none", pulse: false, badge: "" },
    resting: { ring: "hollow", pulse: false, badge: "" },
  };

  function stateCue(state) {
    return STATE_CUES[str(state)] || STATE_CUES.unknown;
  }

  function activityAriaText(node) {
    if (!node) return "";
    if (node.activity_error) return "activity unavailable";
    if (node.activity_skipped) return "activity not fetched";
    var activity = node.activity;
    if (!activity) return "";
    if (activity.starting) return "starting";
    var kind = str(activity.kind) || "text";
    var text = capTail(activityText(activity), 240);
    if (kind === "tool") {
      var bits = ["tool: " + (str(activity.tool) || text || "tool")];
      if (activity.tool_status) bits.push(str(activity.tool_status));
      return bits.join(" ");
    }
    return text;
  }

  // Full accessible text (also the hover title): name, role, state, project, task, activity.
  // Resting roster nodes also carry roster + last-seen (from real timestamps) so the state is
  // never carried by colour alone.
  function cardAriaLabel(node, nodes, opts) {
    if (!node) return "unknown";
    var options = opts || {};
    var bits = [];
    var name = nodeName(node);
    var role = nodeRole(node);
    bits.push(name);
    if (role && role !== name) bits.push(role);
    var pstate = presentationState(node, nodes);
    if (pstate === "waiting") bits.push(waitingLabel(node, nodes) || "waiting");
    else if (pstate === "resting") {
      bits.push("resting");
      if (node.state && node.state !== "idle") bits.push(stateLabel(node.state));
      bits.push("roster");
      var seen = lastSeenLabel(node, options.nowMs);
      if (seen) bits.push(seen);
    } else bits.push(stateLabel(node.state));
    var ctx = nodeContext(node);
    if (ctx.project) bits.push(ctx.project);
    if (ctx.line) bits.push((ctx.kind === "title" ? "session: " : "") + ctx.line);
    var activity = activityAriaText(node);
    if (activity) bits.push(activity);
    return bits.join(" — ");
  }

  function cardTitle(node, nodes, opts) {
    return truncateText(cardAriaLabel(node, nodes, opts), 260);
  }

  // Icon-only face model (no card chrome, no visible text): the bare agent icon + task rail.
  // Name/role/project/task/state/activity live in ariaLabel/title and the detail sheet.
  function cardModel(node, nodes, opts) {
    var pstate = presentationState(node, nodes);
    var winfo = pstate === "waiting" ? waitingInfo(node, nodes) : { waiting: false, count: 0, names: [], label: "" };
    var stateText = pstate === "waiting"
      ? (winfo.label || "waiting")
      : pstate === "resting"
        ? "resting" + (node && node.state && node.state !== "idle" ? " · " + stateLabel(node.state) : "")
        : stateLabel(node && node.state);
    var shuttle = shuttleModel(node, nodes);
    return {
      id: str(node && node.session_id),
      colour: colourKey(node && node.colour),
      state: pstate,
      stateText: stateText,
      waiting: pstate === "waiting",
      waitingCount: winfo.count,
      resting: pstate === "resting",
      roster: isRoster(node),
      cue: stateCue(pstate),
      shuttle: shuttle,
      iconPos: shuttle.mode === "rest" ? 0 : shuttle.pos,
      iconBob: shuttle.mode !== "rest",
      iconSweep: shuttle.sweep,
      reducedPos: 0,
      // The card/lane container itself never moves or shows text or borders.
      bob: false,
      visibleText: "",
      ariaLabel: cardAriaLabel(node, nodes, opts),
      title: cardTitle(node, nodes, opts),
    };
  }

  // --- calm "nothing running" state (T-162) ---------------------------------

  // Bare "quota" is not enough (e.g. "disk quota", "quota settings"): require usage/model/token
  // context or an exhaustion verb next to quota. Real messages like "Workspace usage limit
  // reached" and "token limit reached" stay detected.
  var QUOTA_RE = /(?:\bworkspace\s+usage\s+limit\b|\busage\s+limit\b|\btoken\s+limit\b|\bout\s+of\s+tokens?\b|\btokens?\s+exhausted\b|\binsufficient\s+(?:quota|credits?)\b|\b(?:usage|model|token|api|account|workspace)\b[^\n]{0,30}\bquota\b|\bquota\b[^\n]{0,30}\b(?:reached|exceeded|limit|exhausted)\b)/i;

  function errorTextsFor(node) {
    var texts = [];
    if (!node || typeof node !== "object") return texts;
    if (node.activity_error) texts.push(str(node.activity_error));
    if (node.outcome) texts.push(str(node.outcome));
    var isError = node.state === "error" || Boolean(node.activity_error) || /fail|error|interrupt|cancel/i.test(str(node.outcome));
    if (isError && node.activity && typeof node.activity === "object" && node.activity.text) {
      texts.push(str(node.activity.text));
    }
    return texts;
  }

  // True only when real session error data carries a usage/quota/token-limit message.
  function quotaLimitReached(nodes) {
    if (!nodes || typeof nodes !== "object") return false;
    return Object.keys(nodes).some(function (id) {
      return errorTextsFor(nodes[id]).some(function (text) { return QUOTA_RE.test(text); });
    });
  }

  function summaryCountsLine(counts) {
    var c = counts || {};
    var bits = [];
    var total = Number(c.total) || 0;
    if (!total) return "";
    bits.push(total + (total === 1 ? " session" : " sessions"));
    if (c.error) bits.push(c.error + (c.error === 1 ? " error" : " errors"));
    if (c.unknown) bits.push(c.unknown + " unknown");
    if (c.idle) bits.push(c.idle + " idle");
    return bits.join(" · ");
  }

  // Nothing live (no working/blocked/active/waiting node) and the source is healthy -> the
  // Floor shows only this calm card. Unavailable/degraded/stale/connection states never qualify.
  function floorEmptyModel(model, vm) {
    var nodes = (model && model.nodes) || {};
    var ids = Object.keys(nodes);
    var counts = (vm && vm.counts) || {};
    var live = vm && Array.isArray(vm.live) ? vm.live.length : 0;
    var status = statusSummary(model);
    var healthy = Boolean(model) && status.tone === "ok" && !model.fetchError;
    var calm = healthy && live === 0;
    var errors = Number(counts.error) || 0;
    var idle = Number(counts.idle) || 0;
    var unknown = Number(counts.unknown) || 0;
    var quota = calm ? quotaLimitReached(nodes) : false;
    return {
      calm: calm,
      healthy: healthy,
      total: ids.length,
      errors: errors,
      idle: idle,
      unknown: unknown,
      quota: quota,
      title: "No agents running at this time.",
      subline: "The Studio is idle. Agents appear here when work is running.",
      quotaLine: quota ? "Model quota or token limit reached — agents will reappear when usage resets." : "",
      countsLine: summaryCountsLine({ total: ids.length, error: errors, unknown: unknown, idle: idle }),
    };
  }

  // Focus restore key captured from the active element's dataset (pod data-id or hub data-key).
  function focusKeyFromDataset(dataset) {
    if (!dataset || typeof dataset !== "object") return "";
    if (dataset.id) return str(dataset.id);
    if (dataset.key) return str(dataset.key);
    return "";
  }

  // Honest project-match note: the Studio fallback is not a registered project and is skipped;
  // other unmatched directories get a plain "not a registered project" note.
  function projectMatchNote(node) {
    if (!node || typeof node !== "object") return "";
    var project = node.project && typeof node.project === "object" ? node.project : null;
    var legacy = node.location && node.location.project && typeof node.location.project === "object" ? node.location.project : null;
    var src = project || legacy;
    if (!src) return "";
    if (src.matched !== false) return "";
    if (str(src.id).trim() === "studio" || str(src.label).trim().toLowerCase() === "studio") return "";
    if (!str(src.label).trim() && !str(src.id).trim()) return "";
    return "not a registered project";
  }

  function summaryPills(vm, model) {
    var counts = (vm && vm.counts) || {};
    var pills = [];
    function plural(n, one, many) { return n === 1 ? one : (many || one + "s"); }
    var live = (counts.working || 0) + (counts.blocked || 0) + (counts.waiting || 0);
    if (!live) {
      // Calm: minimal honest counts only (no working/blocked zeros, no project count).
      if (counts.total) pills.push(["total", counts.total + " " + plural(counts.total, "session")]);
      if (counts.error) pills.push(["error", counts.error + " " + plural(counts.error, "error")]);
      if (counts.unknown) pills.push(["unknown", counts.unknown + " unknown"]);
      if (counts.idle) pills.push(["idle", counts.idle + " idle"]);
      if (model && (model.available === false || model.stale || model.fetchError)) {
        pills.unshift(["unknown", "last known view"]);
      }
      return pills;
    }
    if (counts.working) pills.push(["working", counts.working + " working"]);
    if (counts.blocked) pills.push(["blocked", counts.blocked + " blocked"]);
    if (counts.waiting) pills.push(["waiting", counts.waiting + " waiting"]);
    if (counts.error) pills.push(["error", counts.error + " " + plural(counts.error, "error")]);
    if (counts.unknown) pills.push(["unknown", counts.unknown + " unknown"]);
    if (counts.idle) pills.push(["idle", counts.idle + " idle"]);
    var groups = (vm && Array.isArray(vm.groups)) ? vm.groups : [];
    var labels = {};
    groups.forEach(function (group) { labels[group.label] = true; });
    // Resting roster reps are resting sessions too: their projects still count in the pill
    // exactly as they did when they were grouped in hubs.
    var resting = (vm && Array.isArray(vm.resting)) ? vm.resting : [];
    resting.forEach(function (node) {
      var label = projectLabel(node);
      if (label) labels[label] = true;
    });
    var projectCount = Object.keys(labels).length;
    if (counts.total) {
      pills.push(["total", counts.total + " " + plural(counts.total, "session")]);
      if (projectCount) pills.push(["total", projectCount + " " + plural(projectCount, "project")]);
    }
    if (model && (model.available === false || model.stale || model.fetchError)) {
      pills.unshift(["unknown", "last known view"]);
    }
    return pills;
  }

  // --- streaming reducer ----------------------------------------------------

  function freshStream(agent, maxChars) {
    var shown = capTail(activityText(agent && agent.activity), maxChars);
    return {
      shown: shown,
      buffer: "",
      nextAt: null,
      tailAt: null,
      steps: wordCount(shown),
    };
  }

  function streamFor(agent, prevStream, delta, maxChars, nowMs) {
    var nextText = activityText(agent && agent.activity);
    if (!agent || !agent.activity) {
      return { shown: "", buffer: "", nextAt: null, tailAt: null, steps: 0 };
    }
    if (!prevStream) {
      // Snapshot / newly seen node: its current text is already real data — show it whole.
      var fresh = capTail(nextText, maxChars);
      return { shown: fresh, buffer: "", nextAt: null, tailAt: null, steps: wordCount(fresh) };
    }
    if (!delta || delta.replaced || delta.reason === "reset" || delta.reason === "cleared") {
      var replaced = capTail(nextText, maxChars);
      return { shown: replaced, buffer: "", nextAt: null, tailAt: null, steps: wordCount(replaced) };
    }
    var appended = str(delta.appended);
    if (!appended) {
      return {
        shown: capTail(prevStream.shown, maxChars),
        buffer: str(prevStream.buffer),
        nextAt: prevStream.nextAt === undefined ? null : prevStream.nextAt,
        tailAt: prevStream.tailAt === undefined ? null : prevStream.tailAt,
        steps: typeof prevStream.steps === "number" ? prevStream.steps : wordCount(prevStream.shown),
      };
    }
    // Only trust an append when the server's canonical text really ends with it.
    if (nextText.length < appended.length || !nextText.endsWith(appended)) {
      var snapped = capTail(nextText, maxChars);
      return { shown: snapped, buffer: "", nextAt: null, tailAt: null, steps: wordCount(snapped) };
    }
    var buffer = str(prevStream.buffer) + appended;
    var shown = str(prevStream.shown);
    var steps = typeof prevStream.steps === "number" ? prevStream.steps : wordCount(shown);
    // If the canonical text and our revealed tail + buffer disagree (e.g. the 160-char tail slid
    // before we finished revealing), snap to the canonical tail rather than invent text.
    if (nextText.length <= maxChars) {
      if (shown + buffer !== nextText) {
        if (nextText.indexOf(shown) === 0) buffer = nextText.slice(shown.length);
        else {
          var snapA = capTail(nextText, maxChars);
          return { shown: snapA, buffer: "", nextAt: null, tailAt: null, steps: wordCount(snapA) };
        }
      }
    } else if (!nextText.endsWith(buffer)) {
      var snapB = capTail(nextText, maxChars);
      return { shown: snapB, buffer: "", nextAt: null, tailAt: null, steps: wordCount(snapB) };
    }
    return {
      shown: shown,
      buffer: buffer,
      nextAt: prevStream.nextAt === null || prevStream.nextAt === undefined ? 0 : prevStream.nextAt,
      tailAt: nowMs,
      steps: steps,
    };
  }

  // Take one whole word (plus its trailing whitespace) from the front of the buffer.
  // A trailing token without whitespace is only taken when allowTail is true.
  function takeWord(buffer, allowTail) {
    var s = str(buffer);
    if (!s) return null;
    var match = /^\s*\S+(\s+|$)/.exec(s);
    if (!match) return null;
    if (match[1] === "" && !allowTail) return null;
    return { word: match[0], rest: s.slice(match[0].length) };
  }

  function cloneNodeStreams(node) {
    return Object.assign({}, node, {
      stream: {
        shown: node.stream.shown,
        buffer: node.stream.buffer,
        nextAt: node.stream.nextAt,
        tailAt: node.stream.tailAt,
        steps: typeof node.stream.steps === "number" ? node.stream.steps : 0,
      },
    });
  }

  function makeStateMeta(state, payload, maxChars, intervalMs) {
    state.available = payload.available !== false;
    state.status = str(payload.status) || (state.available ? "ok" : "unavailable");
    state.stale = Boolean(payload.stale);
    state.degraded = Boolean(payload.degraded || state.status === "degraded");
    state.error = payload.error === undefined ? null : payload.error;
    state.last_success_at = payload.last_success_at || state.last_success_at || null;
    state.generated_at = payload.generated_at || state.generated_at || null;
    if (payload.revision !== undefined && payload.revision !== null) state.revision = payload.revision;
    state.sources = payload.sources && typeof payload.sources === "object" ? payload.sources : state.sources || null;
    if (intervalMs !== null && intervalMs !== undefined) state.interval_ms = intervalMs;
    state.maxChars = maxChars;
    return state;
  }

  function diffTransitions(prevNodes, nextNodes) {
    var events = [];
    Object.keys(nextNodes).forEach(function (id) {
      var next = nextNodes[id];
      var prev = prevNodes ? prevNodes[id] : null;
      if (!prev) {
        if (next.active || next.state !== "idle") {
          events.push({ type: "added", id: id, name: nodeName(next), from: null, to: next.state });
        }
        return;
      }
      if (prev.state !== next.state) {
        events.push({ type: "state", id: id, name: nodeName(next), from: prev.state, to: next.state });
      }
    });
    if (prevNodes) {
      Object.keys(prevNodes).forEach(function (id) {
        if (!nextNodes[id]) events.push({ type: "removed", id: id, name: nodeName(prevNodes[id]), from: prevNodes[id].state, to: null });
      });
    }
    return events;
  }

  function baseState() {
    return {
      nodes: {},
      revision: null,
      available: true,
      status: "ok",
      stale: false,
      degraded: false,
      error: null,
      last_success_at: null,
      generated_at: null,
      sources: null,
      filters: null,
      interval_ms: DEFAULT_INTERVAL_MS,
      maxChars: DEFAULT_MAX_CHARS,
      wordMs: DEFAULT_WORD_MS,
      holdMs: DEFAULT_HOLD_MS,
      immediate: false,
      transitions: [],
      recovered: false,
      lastChanged: [],
      // Snapshot-only ledger task list (the incremental feed never carries it; it is preserved
      // across feed merges and replaced wholesale by each snapshot).
      tasks: null,
      tasks_rev: null,
    };
  }

  function applySnapshot(prevState, snapshot, opts) {
    var options = opts || {};
    var base = baseState();
    if (prevState && typeof prevState === "object") {
      base.wordMs = num(options.wordMs, num(prevState.wordMs, DEFAULT_WORD_MS));
      base.holdMs = num(options.holdMs, num(prevState.holdMs, DEFAULT_HOLD_MS));
      base.viewMode = prevState.viewMode;
    } else {
      base.wordMs = num(options.wordMs, DEFAULT_WORD_MS);
      base.holdMs = num(options.holdMs, DEFAULT_HOLD_MS);
    }
    base.immediate = Boolean(options.immediate);
    var maxChars = clampInt(snapshot && snapshot.activity_limits && snapshot.activity_limits.max_chars, 20, 4000, DEFAULT_MAX_CHARS);
    var interval = snapshot && snapshot.poll && snapshot.poll.interval_ms;
    makeStateMeta(base, snapshot || {}, maxChars, interval === undefined ? null : clampInt(interval, 400, 10000, DEFAULT_INTERVAL_MS));
    base.filters = snapshot && snapshot.filters ? snapshot.filters : null;
    base.tasks = snapshot && snapshot.tasks && typeof snapshot.tasks === "object" ? snapshot.tasks : null;
    base.tasks_rev = snapshot && snapshot.tasks_rev ? String(snapshot.tasks_rev) : null;
    var list = snapshot && Array.isArray(snapshot.agents) ? snapshot.agents : [];
    var nodes = {};
    list.forEach(function (agent) {
      if (!agent || !agent.session_id) return;
      var copy = Object.assign({}, agent);
      copy.stream = freshStream(copy, maxChars);
      nodes[agent.session_id] = copy;
    });
    base.nodes = nodes;
    base.recovered = Boolean(prevState && prevState.available === false && base.available);
    base.transitions = diffTransitions(prevState ? prevState.nodes : null, nodes);
    base.lastChanged = Object.keys(nodes);
    return base;
  }

  function applyFeed(prevState, payload, opts) {
    var options = opts || {};
    var state = prevState && typeof prevState === "object" ? prevState : baseState();
    var nowMs = num(options.nowMs, 0);
    var immediate = options.immediate !== undefined ? Boolean(options.immediate) : Boolean(state.immediate);
    var maxChars = state.maxChars || DEFAULT_MAX_CHARS;
    var interval = payload && payload.interval_ms !== undefined ? clampInt(payload.interval_ms, 400, 10000, state.interval_ms || DEFAULT_INTERVAL_MS) : state.interval_ms || DEFAULT_INTERVAL_MS;
    var prevNodes = state.nodes || {};
    var wasAvailable = state.available !== false && state.status !== "unavailable";
    var next = Object.assign({}, state, {
      nodes: prevNodes,
      transitions: [],
      recovered: false,
      lastChanged: [],
      immediate: immediate,
    });
    makeStateMeta(next, payload || {}, maxChars, interval);

    if (payload && payload.reset) {
      // Reset list: full node list with reset deltas — replace node set, drop what is absent.
      var resetNodes = {};
      var resetList = Array.isArray(payload.agents) ? payload.agents : [];
      resetList.forEach(function (agent) {
        if (!agent || !agent.session_id) return;
        var copy = Object.assign({}, agent);
        copy.stream = freshStream(copy, maxChars);
        resetNodes[agent.session_id] = copy;
      });
      next.nodes = resetNodes;
      next.transitions = diffTransitions(prevNodes, resetNodes);
      next.lastChanged = Object.keys(resetNodes);
      next.recovered = Boolean(!wasAvailable && next.available);
      return next;
    }

    if (payload && payload.available === false) {
      // Keep the last view; availability/banner state is updated above. Never claim idle.
      next.recovered = false;
      return next;
    }

    var nodes = Object.assign({}, prevNodes);
    var changed = [];
    var list = payload && Array.isArray(payload.agents) ? payload.agents : [];
    list.forEach(function (agent) {
      if (!agent || !agent.session_id) return;
      var id = agent.session_id;
      var prev = nodes[id];
      var copy = Object.assign({}, agent);
      delete copy.delta;
      delete copy.state_changed;
      copy.stream = streamFor(copy, prev ? prev.stream : null, agent.delta, maxChars, nowMs);
      if (immediate && copy.stream.buffer) {
        copy.stream.shown = capTail(copy.stream.shown + copy.stream.buffer, maxChars);
        copy.stream.buffer = "";
        copy.stream.nextAt = null;
        copy.stream.tailAt = null;
      }
      nodes[id] = copy;
      changed.push(id);
    });
    var removed = payload && Array.isArray(payload.removed) ? payload.removed : [];
    removed.forEach(function (id) {
      if (id && nodes[id]) {
        delete nodes[id];
        changed.push(id);
      }
    });
    next.nodes = nodes;
    next.transitions = diffTransitions(prevNodes, nodes);
    next.lastChanged = changed;
    next.recovered = Boolean(!wasAvailable && next.available);
    return next;
  }

  // Advance queued words using only already-received text. Pure: returns a new state + changed ids.
  function tickStreams(state, nowMs, opts) {
    var options = opts || {};
    var at = num(nowMs, 0);
    var wordMs = num(options.wordMs, state.wordMs || DEFAULT_WORD_MS);
    var holdMs = num(options.holdMs, state.holdMs || DEFAULT_HOLD_MS);
    var maxChars = state.maxChars || DEFAULT_MAX_CHARS;
    var nodes = state.nodes || {};
    var changedIds = [];
    var nextNodes = nodes;
    Object.keys(nodes).forEach(function (id) {
      var node = nodes[id];
      var stream = node.stream;
      if (!stream || !stream.buffer) return;
      var shown = stream.shown;
      var buffer = stream.buffer;
      var nextAt = stream.nextAt;
      var tailAt = stream.tailAt;
      var steps = typeof stream.steps === "number" ? stream.steps : 0;
      var moved = false;
      var revealed = 0;
      // A null/0 nextAt means "due now" — anchor it to this tick, never to timestamp 0.
      var due = nextAt === null || nextAt === undefined || nextAt === 0 ? at : nextAt;
      while (revealed < 12) {
        if (due > at) break;
        var allowTail = tailAt !== null && tailAt !== undefined && at - tailAt >= holdMs;
        var word = takeWord(buffer, allowTail);
        if (!word) break;
        shown = capTail(shown + word.word, maxChars);
        buffer = word.rest;
        steps += 1;
        due += wordMs;
        moved = true;
        revealed += 1;
      }
      if (!moved) return;
      if (!nextNodes || nextNodes === nodes) nextNodes = Object.assign({}, nodes);
      var copy = cloneNodeStreams(node);
      copy.stream.shown = shown;
      copy.stream.buffer = buffer;
      copy.stream.nextAt = buffer ? due : null;
      copy.stream.tailAt = buffer ? tailAt : null;
      copy.stream.steps = steps;
      nextNodes[id] = copy;
      changedIds.push(id);
    });
    if (!changedIds.length) return { state: state, changedIds: [] };
    return { state: Object.assign({}, state, { nodes: nextNodes }), changedIds: changedIds };
  }

  function drainStreams(state) {
    var nodes = state.nodes || {};
    var nextNodes = {};
    var changed = false;
    Object.keys(nodes).forEach(function (id) {
      var node = nodes[id];
      var stream = node.stream;
      if (stream && stream.buffer) {
        changed = true;
        var copy = cloneNodeStreams(node);
        var drainedBuffer = copy.stream.buffer;
        copy.stream.shown = capTail(copy.stream.shown + drainedBuffer, state.maxChars || DEFAULT_MAX_CHARS);
        copy.stream.buffer = "";
        copy.stream.nextAt = null;
        copy.stream.tailAt = null;
        copy.stream.steps = (copy.stream.steps || 0) + wordCount(drainedBuffer);
        nextNodes[id] = copy;
      } else {
        nextNodes[id] = node;
      }
    });
    if (!changed) return state;
    return Object.assign({}, state, { nodes: nextNodes });
  }

  function hasPending(state) {
    var nodes = (state && state.nodes) || {};
    return Object.keys(nodes).some(function (id) {
      var stream = nodes[id] && nodes[id].stream;
      return Boolean(stream && stream.buffer);
    });
  }

  // --- node presentation model ---------------------------------------------

  // Foreground = something happening right now (active session, working, blocked/awaiting).
  // Inactive errored sessions are real but not live on the floor: they cluster under an
  // "error" bucket (distinct hub styling), never mixed into "idle".
  function isForeground(node) {
    if (!node) return false;
    if (node.active) return true;
    return node.state === "working" || node.state === "blocked";
  }

  function isClusterBucket(node) {
    return node && !isForeground(node) && !isRoster(node);
  }

  function bucketFor(node) {
    if (!node) return "idle";
    if (node.state === "unknown") return "unknown";
    if (node.state === "error") return "error";
    return "idle";
  }

  function bucketLabel(bucket, count) {
    var n = Math.max(0, Number(count) || 0);
    if (bucket === "error") return n + (n === 1 ? " error" : " errors");
    if (bucket === "unknown") return n + " unknown";
    return n + " idle";
  }

  function activityView(node) {
    if (!node) return { kind: "idle", text: "idle", cursor: false, note: "", glyph: "" };
    if (node.activity_error) {
      return {
        kind: "error",
        text: "Activity unavailable",
        note: str(node.activity_error),
        cursor: false,
        glyph: "alert",
      };
    }
    if (node.activity_skipped) {
      return {
        kind: "skipped",
        text: "Activity not fetched",
        note: "Over the per-refresh fetch cap.",
        cursor: false,
        glyph: "dash",
      };
    }
    var activity = node.activity;
    if (!activity) {
      if (node.state === "working") {
        return { kind: "none", text: "", cursor: true, note: "", glyph: "" };
      }
      if (node.state === "blocked" || node.state === "error") {
        return { kind: "muted", text: "no activity recorded", cursor: false, note: "", glyph: "" };
      }
      return { kind: "idle", text: "idle", cursor: false, note: "", glyph: "" };
    }
    if (activity.starting) {
      return { kind: "starting", text: "starting…", cursor: true, note: "", glyph: "", streaming: true };
    }
    var shown = node.stream ? str(node.stream.shown) : activityText(activity);
    var buffered = Boolean(node.stream && node.stream.buffer);
    var working = node.state === "working";
    var kind = str(activity.kind) || "text";
    var streaming = Boolean(working && (activity.streaming || buffered) && (kind === "text" || kind === "thinking"));
    var cursor = Boolean(working && (activity.streaming || buffered) && (kind === "text" || kind === "thinking"));
    return {
      kind: kind,
      text: shown,
      fullText: activityText(activity),
      pending: buffered,
      streaming: streaming,
      cursor: cursor,
      truncated: Boolean(activity.truncated),
      tool: activity.tool || null,
      toolStatus: activity.tool_status || null,
      glyph: kind === "tool" ? "tool" : "",
      note: "",
    };
  }

  // For idle/context pods we only say "idle" (or a quiet note); the detail sheet keeps the last text.
  function podActivityView(node) {
    if (!node) return { kind: "idle", text: "idle", cursor: false, note: "", glyph: "" };
    if (!isForeground(node) && !node.activity_error && !node.activity_skipped) {
      if (node.state === "unknown") return { kind: "unknown", text: "state unknown", cursor: false, note: "", glyph: "" };
      if (node.state === "error") return { kind: "error", text: "error", cursor: false, note: "", glyph: "" };
      return { kind: "idle", text: "idle", cursor: false, note: "", glyph: "" };
    }
    return activityView(node);
  }

  function visualModel(state) {
    var nodes = (state && state.nodes) || {};
    var ids = Object.keys(nodes);
    var live = [];
    var resting = [];
    var idleBuckets = {};
    var parentRefs = {};
    var waitingMap = {};

    ids.forEach(function (id) {
      var node = nodes[id];
      if (isForeground(node) && node.parent_id && nodes[node.parent_id]) parentRefs[node.parent_id] = true;
    });

    ids.forEach(function (id) {
      var node = nodes[id];
      if (isWaiting(node, nodes)) waitingMap[id] = waitingInfo(node, nodes);
    });

    var context = [];
    ids.forEach(function (id) {
      var node = nodes[id];
      if (isForeground(node)) {
        live.push(node);
      } else if (isRosterResting(node, nodes)) {
        // Roster reps (Chief etc.) keep their own quiet resting orb — never buried in a hub.
        resting.push(node);
      } else if (parentRefs[id]) {
        context.push(node);
      } else {
        var project = projectLabel(node);
        var bucket = bucketFor(node);
        var key = project + "|" + bucket;
        if (!idleBuckets[key]) {
          idleBuckets[key] = { key: key, label: project, bucket: bucket, nodes: [], count: 0 };
        }
        idleBuckets[key].nodes.push(node);
      }
    });

    function order(a, b) {
      var sa = STATE_ORDER[a.state] === undefined ? 9 : STATE_ORDER[a.state];
      var sb = STATE_ORDER[b.state] === undefined ? 9 : STATE_ORDER[b.state];
      if (sa !== sb) return sa - sb;
      var ua = (a.timestamps && a.timestamps.updated_ms) || 0;
      var ub = (b.timestamps && b.timestamps.updated_ms) || 0;
      if (ub !== ua) return ub - ua;
      return nodeName(a).localeCompare(nodeName(b)) || str(a.session_id).localeCompare(str(b.session_id));
    }
    // Roster rest order is stable by role name (Chief first), then real updated time.
    function rosterOrder(a, b) {
      var sa = STATE_ORDER[a.state] === undefined ? 9 : STATE_ORDER[a.state];
      var sb = STATE_ORDER[b.state] === undefined ? 9 : STATE_ORDER[b.state];
      if (sa !== sb) return sa - sb;
      var byName = nodeName(a).localeCompare(nodeName(b));
      if (byName !== 0) return byName;
      return str(a.session_id).localeCompare(str(b.session_id));
    }
    live.sort(order);
    context.sort(order);
    resting.sort(rosterOrder);
    var graphNodeIds = {};
    live.forEach(function (n) { graphNodeIds[n.session_id] = true; });
    context.forEach(function (n) { graphNodeIds[n.session_id] = true; });
    resting.forEach(function (n) { graphNodeIds[n.session_id] = true; });

    var groups = Object.keys(idleBuckets).map(function (key) {
      var group = idleBuckets[key];
      group.nodes.sort(order);
      group.count = group.nodes.length;
      return group;
    });
    var BUCKET_ORDER = { error: 0, unknown: 1, idle: 2 };
    groups.sort(function (a, b) {
      var ba = BUCKET_ORDER[a.bucket] === undefined ? 9 : BUCKET_ORDER[a.bucket];
      var bb = BUCKET_ORDER[b.bucket] === undefined ? 9 : BUCKET_ORDER[b.bucket];
      if (ba !== bb) return ba - bb;
      if (b.count !== a.count) return b.count - a.count;
      return a.label.localeCompare(b.label);
    });

    var edges = [];
    live.concat(context, resting).forEach(function (node) {
      var pid = node.parent_id;
      if (!pid || !graphNodeIds[pid] || !nodes[pid]) return;
      var parent = nodes[pid];
      edges.push({
        from: pid,
        to: node.session_id,
        active: edgeFlowActive(node, parent),
      });
    });

    var counts = { working: 0, blocked: 0, waiting: 0, error: 0, unknown: 0, idle: 0, total: ids.length };
    ids.forEach(function (id) {
      var st = waitingMap[id] ? "waiting" : nodes[id].state;
      if (counts[st] === undefined) counts[st] = 0;
      counts[st] += 1;
    });

    var graphNodes = live.map(function (n) { return { node: n, context: false, resting: false }; })
      .concat(context.map(function (n) { return { node: n, context: true, resting: false }; }))
      .concat(resting.map(function (n) { return { node: n, context: false, resting: true }; }));

    return {
      graphNodes: graphNodes,
      live: live,
      context: context,
      resting: resting,
      groups: groups,
      edges: edges,
      counts: counts,
      waiting: waitingMap,
      idleTotal: counts.idle + counts.unknown,
    };
  }

  // Structural graph signature used by the panel to decide whether to rebuild the stage.
  // Live nodes update their title/aria/shuttle in place (updateRefActivity), so their moving
  // updated_ms must NOT force a full graph rebuild; resting roster entries keep updated_ms
  // because their quiet last-seen/time is part of the structural resting orb treatment.
  function structureSignature(model, mode, vm) {
    if (!model) return "";
    var nodes = model.nodes || {};
    var graphNodes = (vm && vm.graphNodes) || [];
    var groups = (vm && vm.groups) || [];
    var edges = (vm && vm.edges) || [];
    return JSON.stringify({
      mode: mode,
      available: model.available,
      status: model.status,
      stale: model.stale,
      nodes: graphNodes.map(function (entry) {
        var n = entry.node;
        var act = activityView(n);
        var ctx = nodeContext(n);
        var pstate = presentationState(n, nodes);
        var wait = pstate === "waiting" ? waitingLabel(n, nodes) : "";
        var shuttle = shuttleMode(n, nodes);
        return [
          n.session_id, entry.context ? 1 : 0, entry.resting ? 1 : 0, pstate, wait, n.active ? 1 : 0,
          n.roster ? 1 : 0, n.name, n.role, n.title, n.icon, n.colour, ctx.project, ctx.projectNote, ctx.line,
          ctx.kind, n.parent_id, act.kind, act.starting ? 1 : 0,
          n.activity ? (n.activity.tool_status || "") : "", n.activity_error ? 1 : 0, n.activity_skipped ? 1 : 0,
          entry.resting && n.timestamps ? n.timestamps.updated_ms : 0, shuttle,
        ];
      }),
      groups: groups.map(function (g) { return [g.key, g.label, g.bucket, g.count]; }),
      edges: edges.map(function (e) { return [e.from, e.to, e.active ? 1 : 0]; }),
    });
  }

  // --- deterministic graph layout ------------------------------------------

  // Bare icon lanes (icon travels along its task rail inside this box; no card chrome).
  var POD_W = 140;
  var POD_H = 78;
  var ROSTER_W = 92;
  var ROSTER_H = 86;
  var ROSTER_GAP = 12;
  var ROSTER_MAX_COLS = 8;
  var ROSTER_HEAD = 20;
  var HUB_W = 232;
  var HUB_H = 88;
  var POD_GAP = 26;
  var HUB_GAP = 16;
  var SECTION_GAP = 34;
  var PAD = 24;

  function rectEdge(cx, cy, w, h, tx, ty) {
    var dx = tx - cx;
    var dy = ty - cy;
    if (!dx && !dy) return { x: cx, y: cy };
    var hw = w / 2;
    var hh = h / 2;
    var scaleX = dx ? hw / Math.abs(dx) : Infinity;
    var scaleY = dy ? hh / Math.abs(dy) : Infinity;
    var scale = Math.min(scaleX, scaleY);
    return { x: cx + dx * scale, y: cy + dy * scale };
  }

  function layoutFloor(model) {
    var graphNodes = (model && model.graphNodes) || [];
    var groups = (model && model.groups) || [];
    var edgesModel = (model && model.edges) || [];
    var mainNodes = [];
    var rosterNodes = [];
    graphNodes.forEach(function (entry) {
      if (entry && entry.resting) rosterNodes.push(entry);
      else mainNodes.push(entry);
    });
    var liveCount = mainNodes.length;
    var cols = liveCount <= 1 ? 1 : liveCount <= 4 ? 2 : liveCount <= 9 ? 3 : liveCount <= 14 ? 4 : 5;
    var rows = liveCount ? Math.ceil(liveCount / cols) : 0;
    var gridW = liveCount ? cols * POD_W + (cols - 1) * POD_GAP : 0;
    var gridH = liveCount ? rows * POD_H + (rows - 1) * POD_GAP : 0;

    var rosterCount = rosterNodes.length;
    var rosterCols = rosterCount ? Math.min(ROSTER_MAX_COLS, rosterCount) : 0;
    var rosterRows = rosterCount ? Math.ceil(rosterCount / rosterCols) : 0;
    var rosterGridW = rosterCount ? rosterCols * ROSTER_W + (rosterCols - 1) * ROSTER_GAP : 0;
    var rosterGridH = rosterCount ? rosterRows * ROSTER_H + (rosterRows - 1) * ROSTER_GAP : 0;

    var hubCount = groups.length;
    var hubCols = hubCount ? Math.min(4, hubCount) : 0;
    var hubRows = hubCount ? Math.ceil(hubCount / hubCols) : 0;
    var hubGridW = hubCount ? hubCols * HUB_W + (hubCols - 1) * HUB_GAP : 0;
    var hubGridH = hubCount ? hubRows * HUB_H + (hubRows - 1) * HUB_GAP : 0;

    var width = Math.max(640, gridW, rosterGridW, hubGridW) + PAD * 2;

    // Vertical stack: main pods, then a quiet resting-roster band, then project hubs.
    var cursorY = PAD;
    var mainTop = cursorY;
    if (liveCount) cursorY += gridH;
    var rosterLabelY = 0;
    var rosterTop = 0;
    if (rosterCount) {
      if (liveCount) cursorY += SECTION_GAP;
      rosterLabelY = cursorY + 10;
      rosterTop = cursorY + ROSTER_HEAD;
      cursorY = rosterTop + rosterGridH;
    }
    if (hubCount && (liveCount || rosterCount)) cursorY += SECTION_GAP;
    var hubTop = cursorY;
    if (hubCount) cursorY += hubGridH;
    var height = liveCount || rosterCount || hubCount ? cursorY + PAD : 260;
    width = Math.round(width);
    height = Math.round(height);

    var nodePositions = {};
    var liveOffsetX = Math.round((width - gridW) / 2);
    mainNodes.forEach(function (entry, index) {
      var row = Math.floor(index / cols);
      var col = index % cols;
      var x = liveOffsetX + col * (POD_W + POD_GAP);
      var y = mainTop + row * (POD_H + POD_GAP);
      nodePositions[entry.node.session_id] = {
        id: entry.node.session_id,
        x: x,
        y: y,
        width: POD_W,
        height: POD_H,
        cx: x + POD_W / 2,
        cy: y + POD_H / 2,
      };
    });

    var rosterOffsetX = Math.round((width - rosterGridW) / 2);
    rosterNodes.forEach(function (entry, index) {
      var row = Math.floor(index / rosterCols);
      var col = index % rosterCols;
      var x = rosterOffsetX + col * (ROSTER_W + ROSTER_GAP);
      var y = rosterTop + row * (ROSTER_H + ROSTER_GAP);
      nodePositions[entry.node.session_id] = {
        id: entry.node.session_id,
        x: x,
        y: y,
        width: ROSTER_W,
        height: ROSTER_H,
        cx: x + ROSTER_W / 2,
        cy: y + ROSTER_H / 2,
      };
    });

    var rosterLabel = rosterCount
      ? { x: rosterOffsetX, y: rosterLabelY, width: rosterGridW }
      : null;

    var hubPositions = [];
    var hubOffsetX = Math.round((width - hubGridW) / 2);
    groups.forEach(function (group, index) {
      var row = Math.floor(index / hubCols);
      var col = index % hubCols;
      var x = hubOffsetX + col * (HUB_W + HUB_GAP);
      var y = hubTop + row * (HUB_H + HUB_GAP);
      hubPositions.push({
        key: group.key,
        label: group.label,
        bucket: group.bucket,
        count: group.count,
        x: x,
        y: y,
        width: HUB_W,
        height: HUB_H,
        cx: x + HUB_W / 2,
        cy: y + HUB_H / 2,
      });
    });

    var edges = [];
    edgesModel.forEach(function (edge) {
      var from = nodePositions[edge.from];
      var to = nodePositions[edge.to];
      if (!from || !to) return;
      var start = rectEdge(from.cx, from.cy, from.width, from.height, to.cx, to.cy);
      var end = rectEdge(to.cx, to.cy, to.width, to.height, from.cx, from.cy);
      var dx = to.cx - from.cx;
      var dy = to.cy - from.cy;
      var dist = Math.sqrt(dx * dx + dy * dy) || 1;
      var bend = edge.active ? 16 : 8;
      var mx = (start.x + end.x) / 2 - (dy / dist) * bend;
      var my = (start.y + end.y) / 2 + (dx / dist) * bend;
      var sx = Math.round(start.x);
      var sy = Math.round(start.y);
      var cx = Math.round(mx);
      var cy = Math.round(my);
      var ex = Math.round(end.x);
      var ey = Math.round(end.y);
      edges.push({
        from: edge.from,
        to: edge.to,
        active: Boolean(edge.active),
        d: "M " + sx + " " + sy + " Q " + cx + " " + cy + " " + ex + " " + ey,
        // Additive curve coordinates for the particle overlay (same rounded points as `d`).
        start: { x: sx, y: sy },
        control: { x: cx, y: cy },
        end: { x: ex, y: ey },
      });
    });

    return {
      width: width,
      height: height,
      nodes: nodePositions,
      rosterLabel: rosterLabel,
      hubs: hubPositions,
      edges: edges,
      empty: !liveCount && !rosterCount && !hubCount,
    };
  }

  // Deterministic decorative constellation dots for the graph field.
  function fieldDots(width, height, count) {
    var w = Math.max(0, Number(width) || 0);
    var h = Math.max(0, Number(height) || 0);
    var n = Math.max(0, Math.min(80, Math.floor(Number(count) || 0)));
    var dots = [];
    for (var i = 0; i < n; i++) {
      var x = ((i * 197 + 53) % 997) / 997;
      var y = ((i * 331 + 89) % 991) / 991;
      dots.push({
        x: Math.round(x * w * 10) / 10,
        y: Math.round(y * h * 10) / 10,
        r: i % 5 === 0 ? 1.7 : 1.1,
      });
    }
    return dots;
  }

  // --- status / honesty helpers --------------------------------------------

  function statusSummary(state) {
    if (!state) return { tone: "neutral", label: "Loading…", detail: "" };
    if (state.fetchError) return { tone: "bad", label: "Connection problem", detail: str(state.fetchError) };
    if (state.available === false || state.status === "unavailable") {
      return { tone: "bad", label: "Unavailable", detail: str(state.error) || "OpenCode API unavailable" };
    }
    if (state.degraded || state.status === "degraded") {
      return { tone: "warn", label: "Partial data", detail: str(state.error) || "Some sources did not respond" };
    }
    if (state.stale) return { tone: "warn", label: "Last known data", detail: "Cached floor snapshot" };
    return { tone: "ok", label: "Live", detail: "" };
  }

  function bannerModel(state) {
    if (!state) return null;
    if (state.fetchError) {
      var hasNodes = Object.keys(state.nodes || {}).length > 0;
      return {
        kind: "error",
        title: "Connection problem",
        text: str(state.fetchError) + " — retrying" + (hasNodes ? "; showing the last loaded view." : "."),
      };
    }
    if (state.available === false || state.status === "unavailable") {
      var staleNote = state.stale ? " Showing the last-known sessions, marked stale." : "";
      var errText = str(state.error) || "The Floor can't read sessions right now.";
      if (!/[.!?]$/.test(errText)) errText += ".";
      return {
        kind: "error",
        title: "OpenCode API unavailable",
        text: errText + staleNote,
        lastSuccess: state.last_success_at || null,
      };
    }
    if (state.degraded || state.status === "degraded") {
      var reasons = [];
      var sources = state.sources || {};
      if (sources.active && sources.active.ok === false) reasons.push("active session states are unknown");
      if (sources.messages && sources.messages.ok === false) reasons.push("some activity could not be fetched");
      if (sources.session && (sources.session.ok === false || sources.session.partial)) reasons.push("the session list is partial");
      var reasonText = reasons.length ? reasons.join("; ") : "some sources did not respond";
      var detail = state.error ? " — " + str(state.error).replace(/[.]+$/, "") : "";
      return {
        kind: "warn",
        title: "Partial data",
        text: reasonText + detail + ".",
      };
    }
    if (state.stale) {
      return { kind: "warn", title: "Last known data", text: "OpenCode did not refresh; this view may be behind." };
    }
    return null;
  }

  function describeTransitions(state) {
    if (!state) return "";
    var events = Array.isArray(state.transitions) ? state.transitions : [];
    var bits = [];
    events.forEach(function (ev) {
      if (!ev) return;
      if (ev.type === "added" && ev.to === "working") bits.push(ev.name + " is working.");
      else if (ev.type === "state") {
        if (ev.to === "working") bits.push(ev.name + " is working.");
        else if (ev.to === "blocked") bits.push(ev.name + " is blocked.");
        else if (ev.to === "error") bits.push(ev.name + " has an error.");
        else if (ev.to === "idle") bits.push(ev.name + " finished.");
        else if (ev.to === "unknown") bits.push(ev.name + " state is unknown.");
      }
    });
    if (state.recovered) bits.unshift("The Floor is live again.");
    if (state.available === false && state.status === "unavailable") bits.unshift("OpenCode API unavailable.");
    if (state.degraded && state.available !== false) bits.unshift("The Floor has partial data.");
    return bits.slice(0, 3).join(" ");
  }

  return {
    DEFAULT_INTERVAL_MS: DEFAULT_INTERVAL_MS,
    DEFAULT_MAX_CHARS: DEFAULT_MAX_CHARS,
    DEFAULT_WORD_MS: DEFAULT_WORD_MS,
    DEFAULT_HOLD_MS: DEFAULT_HOLD_MS,
    COLOUR_KEYS: COLOUR_KEYS,
    colourKey: colourKey,
    stateLabel: stateLabel,
    activityText: activityText,
    capTail: capTail,
    takeWord: takeWord,
    sessionLabel: sessionLabel,
    nodeName: nodeName,
    nodeRole: nodeRole,
    projectLabel: projectLabel,
    nodeProject: nodeProject,
    projectMatched: projectMatched,
    projectSource: projectSource,
    projectSourceNote: projectSourceNote,
    taskSourceNote: taskSourceNote,
    truncateText: truncateText,
    cleanTaskStatus: cleanTaskStatus,
    taskLabel: taskLabel,
    nodeContext: nodeContext,
    childNodesFor: childNodesFor,
    foregroundChildren: foregroundChildren,
    isWaiting: isWaiting,
    waitingInfo: waitingInfo,
    waitingLabel: waitingLabel,
    presentationState: presentationState,
    edgeKey: edgeKey,
    edgeFlowActive: edgeFlowActive,
    edgeDiff: edgeDiff,
    SHUTTLE_STOPS: SHUTTLE_STOPS,
    wordCount: wordCount,
    pingpong: pingpong,
    shuttlePosition: shuttlePosition,
    shuttleFill: shuttleFill,
    shuttleMode: shuttleMode,
    shuttleModel: shuttleModel,
    cardAriaLabel: cardAriaLabel,
    cardTitle: cardTitle,
    cardModel: cardModel,
    stateCue: stateCue,
    quotaLimitReached: quotaLimitReached,
    floorEmptyModel: floorEmptyModel,
    focusKeyFromDataset: focusKeyFromDataset,
    projectMatchNote: projectMatchNote,
    summaryPills: summaryPills,
    isForeground: isForeground,
    isRoster: isRoster,
    isRosterResting: isRosterResting,
    lastSeenMs: lastSeenMs,
    utcStamp: utcStamp,
    relativeTime: relativeTime,
    lastSeenLabel: lastSeenLabel,
    isClusterBucket: isClusterBucket,
    bucketFor: bucketFor,
    bucketLabel: bucketLabel,
    activityView: activityView,
    podActivityView: podActivityView,
    visualModel: visualModel,
    structureSignature: structureSignature,
    layoutFloor: layoutFloor,
    fieldDots: fieldDots,
    statusSummary: statusSummary,
    bannerModel: bannerModel,
    describeTransitions: describeTransitions,
    applySnapshot: applySnapshot,
    applyFeed: applyFeed,
    tickStreams: tickStreams,
    drainStreams: drainStreams,
    hasPending: hasPending,
  };
});
