/* The Floor — pure particle-flow model for the graph canvas overlay (shared with Node tests).
 * No DOM, no timers, no network. UMD-ish: attaches window.StudioFloorParticles and module.exports.
 *
 * Particles travel along the existing quadratic bezier `parent_id` edges exposed by
 * layoutFloor() (`start` / `control` / `end`; the SVG `d` string is unchanged). Flow is real:
 *  - colour = the child agent's identity colour (fallback stone for unknown agents);
 *  - state = the child node's real state (working > waiting/blocked > idle > error/unknown);
 *  - forward (parent -> child) dominates; every 4th particle slot (index 3, 7, ...) travels
 *    child -> parent as a lighter "results back" flow;
 *  - phases/sizes/brightness/speed variations are deterministic (seeded from the edge key and
 *    slot index) so particles never jump or randomise mid-flight;
 *  - state changes ease speed and slot visibility over time instead of popping;
 *  - total slots are bounded (MAX_PARTICLES) and every edge always keeps at least one particle
 *    while the global cap allows it (idle/error connections stay visibly alive, just sparse/dim). */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.StudioFloorParticles = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var MAX_PARTICLES = 180;
  var MAX_SLOTS_PER_EDGE = 7;
  var MIN_SLOTS_PER_EDGE = 2;
  var SLOT_PIXELS = 45;          // one working particle slot per ~45px of curve
  var MIN_SPEED_LENGTH = 70;     // keeps short edges readable instead of blinking past
  var REVERSE_EVERY = 4;         // slot index % 4 === 3 travels child -> parent
  var MAX_DT_MS = 50;
  var SPEED_TAU = 0.45;          // seconds for speed transitions to ease
  var ALPHA_TAU = 0.28;          // seconds for slot visibility to ease
  var DEFAULT_COLOUR = "#9a8f7d";
  var HEX_RE = /^#[0-9a-f]{6}$/;

  // State-driven flow profiles. `density` scales slots per edge, `speedPx` is base pixels/s
  // (converted to curve-t per second per edge length), `alpha` scales brightness.
  var STATE_FLOW = {
    working: { density: 1.0, speedPx: 58, alpha: 1.0 },
    waiting: { density: 0.65, speedPx: 42, alpha: 0.88 },
    blocked: { density: 0.55, speedPx: 38, alpha: 0.82 },
    idle: { density: 0.32, speedPx: 24, alpha: 0.62 },
    error: { density: 0.2, speedPx: 16, alpha: 0.42 },
    unknown: { density: 0.2, speedPx: 15, alpha: 0.38 },
  };
  var STATE_KEYS = { working: true, waiting: true, blocked: true, idle: true, error: true, unknown: true };

  // Static reduced-motion markers along an edge (fixed curve fractions, no trail/motion).
  var STATIC_T = {
    3: [0.24, 0.5, 0.76],
    2: [0.34, 0.66],
    1: [0.5],
  };

  function str(value) {
    return value === null || value === undefined ? "" : String(value);
  }

  function finite(value, fallback) {
    var n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function clamp(value, min, max) {
    var n = finite(value, min);
    if (n < min) return min;
    if (n > max) return max;
    return n;
  }

  function fract(x) {
    var n = finite(x, 0);
    return n - Math.floor(n);
  }

  function wrap01(t) {
    var v = fract(finite(t, 0));
    return v < 0 ? v + 1 : v;
  }

  function hashString(text) {
    var s = str(text);
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }

  function hash01(seed, index) {
    var h = (Math.imul((seed >>> 0) ^ 0x9e3779b9, 0x85ebca6b) + Math.imul((index >>> 0) + 1, 0xc2b2ae35)) >>> 0;
    h ^= h >>> 15;
    h = Math.imul(h, 0x2c1b3c6d) >>> 0;
    h ^= h >>> 12;
    h = Math.imul(h, 0x297a2d39) >>> 0;
    h ^= h >>> 15;
    return (h >>> 0) / 4294967296;
  }

  function colourForNode(node) {
    if (!node) return DEFAULT_COLOUR;
    var colour = str(node.colour).trim().toLowerCase();
    return HEX_RE.test(colour) ? colour : DEFAULT_COLOUR;
  }

  function normalizeState(state) {
    var s = str(state).trim().toLowerCase();
    return STATE_KEYS[s] ? s : "unknown";
  }

  function flowProfile(state) {
    var key = normalizeState(state);
    var src = STATE_FLOW[key];
    return { state: key, density: src.density, speedPx: src.speedPx, alpha: src.alpha };
  }

  function edgeKey(edge) {
    return str(edge && edge.from) + "->" + str(edge && edge.to);
  }

  function edgeChildState(nodes, edge) {
    if (!nodes || !edge) return "unknown";
    var child = nodes[edge.to];
    return child ? normalizeState(child.state) : "unknown";
  }

  function edgeColour(nodes, edge) {
    if (!nodes || !edge) return DEFAULT_COLOUR;
    return colourForNode(nodes[edge.to]);
  }

  // Quadratic bezier point Q(t) into a reusable output object (no allocation in the hot loop).
  function bezierPointInto(edge, t, out) {
    var point = out || { x: 0, y: 0 };
    var start = (edge && edge.start) || null;
    var control = (edge && edge.control) || null;
    var end = (edge && edge.end) || null;
    var sx = finite(start && start.x, 0);
    var sy = finite(start && start.y, 0);
    var cx = finite(control && control.x, 0);
    var cy = finite(control && control.y, 0);
    var ex = finite(end && end.x, 0);
    var ey = finite(end && end.y, 0);
    var tt = clamp(t, 0, 1);
    var u = 1 - tt;
    point.x = u * u * sx + 2 * u * tt * cx + tt * tt * ex;
    point.y = u * u * sy + 2 * u * tt * cy + tt * tt * ey;
    return point;
  }

  function bezierPoint(edge, t) {
    return bezierPointInto(edge, t, { x: 0, y: 0 });
  }

  // Approximate curve length in user units (used for slots-per-edge and pixel speed).
  function bezierLength(edge, samples) {
    var n = clamp(Math.round(finite(samples, 10)), 2, 64);
    var ax = 0;
    var ay = 0;
    var total = 0;
    var point = { x: 0, y: 0 };
    for (var i = 0; i <= n; i++) {
      bezierPointInto(edge, i / n, point);
      if (i > 0) {
        var dx = point.x - ax;
        var dy = point.y - ay;
        total += Math.sqrt(dx * dx + dy * dy);
      }
      ax = point.x;
      ay = point.y;
    }
    return Number.isFinite(total) && total > 1e-9 ? total : 0;
  }

  function maxSlotsForEdge(length) {
    var len = Math.max(0, finite(length, 0));
    return clamp(Math.round(len / SLOT_PIXELS), MIN_SLOTS_PER_EDGE, MAX_SLOTS_PER_EDGE);
  }

  // Active particle count for a state (never 0: idle/error connections stay alive).
  function slotCount(length, state) {
    var max = maxSlotsForEdge(length);
    var profile = flowProfile(state);
    var count = Math.round(max * profile.density);
    return Math.min(max, Math.max(1, count));
  }

  function isReverseSlot(index) {
    var i = Math.max(0, Math.floor(finite(index, 0)));
    return i % REVERSE_EVERY === REVERSE_EVERY - 1;
  }

  function slotPhase(seed, index, totalSlots) {
    var total = Math.max(1, Math.floor(finite(totalSlots, 1)));
    var base = index / total;
    var jitter = hash01(seed, index * 31 + 11) * 0.65;
    return wrap01(base + jitter);
  }

  function buildSlot(seed, index, totalSlots) {
    var h1 = hash01(seed, index * 101 + 3);
    var h2 = hash01(seed, index * 211 + 17);
    var h3 = hash01(seed, index * 307 + 29);
    var reverse = isReverseSlot(index);
    return {
      index: index,
      t: slotPhase(seed, index, totalSlots),
      dir: reverse ? -1 : 1,
      reverse: reverse,
      r: 1.55 + h1 * 1.25,
      brightness: 0.62 + h2 * 0.38,
      speedVar: 0.78 + h3 * 0.46,
      vis: 0,
    };
  }

  function targetSpeedFor(state, length) {
    var profile = flowProfile(state);
    var len = Math.max(MIN_SPEED_LENGTH, finite(length, 0));
    return profile.speedPx / len;
  }

  function createSystem() {
    return { edges: {}, list: [], totalSlots: 0 };
  }

  function copyPoint(target, source, fallback) {
    var src = source || {};
    target.x = finite(src.x, fallback && fallback.x !== undefined ? fallback.x : 0);
    target.y = finite(src.y, fallback && fallback.y !== undefined ? fallback.y : 0);
    return target;
  }

  function trimSlots(runtime) {
    var desired = maxSlotsForEdge(runtime.length);
    if (runtime.slots.length > desired) runtime.slots.length = desired;
  }

  function applyCap(sys, maxParticles) {
    var max = Math.max(1, Math.floor(finite(maxParticles, MAX_PARTICLES)));
    var total = 0;
    var i;
    for (i = 0; i < sys.list.length; i++) total += sys.list[i].slots.length;
    // Restore previously capped slots (deterministic seeds, fading in) when budget allows.
    for (i = 0; i < sys.list.length && total < max; i++) {
      var grow = sys.list[i];
      var desired = maxSlotsForEdge(grow.length);
      while (grow.slots.length < desired && total < max) {
        var restored = buildSlot(grow.seed, grow.slots.length, desired);
        restored.vis = 0;
        grow.slots.push(restored);
        total++;
      }
    }
    while (total > max) {
      var best = null;
      for (i = 0; i < sys.list.length; i++) {
        var item = sys.list[i];
        if (item.slots.length > 1 && (!best || item.slots.length > best.slots.length)) best = item;
      }
      if (best) {
        best.slots.pop();
        total--;
        continue;
      }
      // Every edge has at most one slot: drop the trailing slots (still bounded).
      var any = null;
      for (i = sys.list.length - 1; i >= 0; i--) {
        if (sys.list[i].slots.length) { any = sys.list[i]; break; }
      }
      if (!any) break;
      any.slots.pop();
      total--;
    }
    for (i = 0; i < sys.list.length; i++) {
      var rt = sys.list[i];
      var profile = flowProfile(rt.state);
      rt.alpha = profile.alpha;
      rt.activeCount = Math.min(rt.slots.length, slotCount(rt.length, rt.state));
      for (var j = 0; j < rt.slots.length; j++) rt.slots[j].index = j;
    }
    sys.totalSlots = total;
  }

  // Reconcile the runtime particle system against the current layout edges + live nodes.
  // Kept edges keep their slot positions (no jump on state change); removed edges free slots.
  function reconcileSystem(sys, edges, nodes, opts) {
    var target = sys && sys.edges && sys.list ? sys : createSystem();
    var input = Array.isArray(edges) ? edges : [];
    var maxParticles = opts && opts.maxParticles !== undefined ? opts.maxParticles : MAX_PARTICLES;
    var prev = target.edges || {};
    var next = {};
    var list = [];
    var added = [];
    var updated = [];
    var kept = [];
    var removed = [];

    for (var i = 0; i < input.length; i++) {
      var edge = input[i];
      if (!edge || edge.from === undefined || edge.to === undefined) continue;
      var key = edgeKey(edge);
      if (next[key]) continue;
      var state = edgeChildState(nodes, edge);
      var profile = flowProfile(state);
      var length = bezierLength(edge);
      var colour = edgeColour(nodes, edge);
      var runtime = prev[key];
      if (runtime) {
        // copyPoint writes in place; compare explicitly to detect layout changes.
        var wasStartX = runtime.start.x;
        var wasStartY = runtime.start.y;
        var wasCtrlX = runtime.control.x;
        var wasCtrlY = runtime.control.y;
        var wasEndX = runtime.end.x;
        var wasEndY = runtime.end.y;
        copyPoint(runtime.start, edge.start, { x: 0, y: 0 });
        copyPoint(runtime.control, edge.control, { x: 0, y: 0 });
        copyPoint(runtime.end, edge.end, { x: 0, y: 0 });
        var geometryChanged = wasStartX !== runtime.start.x || wasStartY !== runtime.start.y ||
          wasCtrlX !== runtime.control.x || wasCtrlY !== runtime.control.y ||
          wasEndX !== runtime.end.x || wasEndY !== runtime.end.y;
        var oldState = runtime.state;
        var newLength = geometryChanged ? bezierLength(runtime) : runtime.length;
        runtime.length = newLength;
        runtime.state = state;
        runtime.alpha = profile.alpha;
        runtime.colour = colour;
        runtime.targetSpeed = targetSpeedFor(state, newLength);
        trimSlots(runtime);
        runtime.activeCount = Math.min(runtime.slots.length, slotCount(newLength, state));
        if (oldState !== state || geometryChanged) updated.push(key);
        else kept.push(key);
      } else {
        var start = copyPoint({ x: 0, y: 0 }, edge.start, { x: 0, y: 0 });
        var control = copyPoint({ x: 0, y: 0 }, edge.control, { x: 0, y: 0 });
        var end = copyPoint({ x: 0, y: 0 }, edge.end, { x: 0, y: 0 });
        var geom = { start: start, control: control, end: end };
        var len = bezierLength(geom);
        var seed = hashString(key);
        var slots = [];
        var count = maxSlotsForEdge(len);
        for (var s = 0; s < count; s++) slots.push(buildSlot(seed, s, count));
        runtime = {
          key: key,
          from: edge.from,
          to: edge.to,
          seed: seed,
          start: start,
          control: control,
          end: end,
          length: len,
          state: state,
          colour: colour,
          alpha: profile.alpha,
          targetSpeed: targetSpeedFor(state, len),
          speedNow: targetSpeedFor(state, len),
          activeCount: Math.min(count, slotCount(len, state)),
          slots: slots,
        };
        var initialActive = runtime.activeCount;
        for (var k = 0; k < slots.length; k++) {
          slots[k].vis = k < initialActive ? runtime.alpha * slots[k].brightness : 0;
        }
        added.push(key);
      }
      next[key] = runtime;
      list.push(runtime);
    }

    var prevKeys = Object.keys(prev);
    for (var r = 0; r < prevKeys.length; r++) {
      if (!next[prevKeys[r]]) removed.push(prevKeys[r]);
    }

    target.edges = next;
    target.list = list;
    applyCap(target, maxParticles);
    return { added: added, updated: updated, kept: kept, removed: removed };
  }

  // Clamp a frame delta (ms) to [0, MAX_DT_MS] and return seconds.
  function clampDt(dtMs) {
    var ms = finite(dtMs, 0);
    if (ms <= 0) return 0;
    if (ms > MAX_DT_MS) ms = MAX_DT_MS;
    return ms / 1000;
  }

  // Advance t along the curve by `speed` (t units/s) in `dir` (+1 / -1), wrapping at the ends.
  function advanceT(t, dir, speed, dt) {
    var step = finite(dir, 1) * finite(speed, 0) * finite(dt, 0);
    return wrap01(finite(t, 0) + step);
  }

  function advanceSystem(sys, dtMs) {
    if (!sys || !sys.list) return;
    var dt = clampDt(dtMs);
    if (dt <= 0) return;
    var kSpeed = 1 - Math.exp(-dt / SPEED_TAU);
    var kAlpha = 1 - Math.exp(-dt / ALPHA_TAU);
    for (var i = 0; i < sys.list.length; i++) {
      var runtime = sys.list[i];
      runtime.speedNow += (runtime.targetSpeed - runtime.speedNow) * kSpeed;
      var slots = runtime.slots;
      for (var j = 0; j < slots.length; j++) {
        var slot = slots[j];
        slot.t = advanceT(slot.t, slot.dir, runtime.speedNow * slot.speedVar, dt);
        var targetVis = j < runtime.activeCount ? runtime.alpha * slot.brightness : 0;
        slot.vis += (targetVis - slot.vis) * kAlpha;
        if (targetVis === 0 && slot.vis < 0.002) slot.vis = 0;
      }
    }
  }

  // Deterministic static frame for prefers-reduced-motion / stale views: no motion, no trail.
  function staticDots(sys) {
    var dots = [];
    if (!sys || !sys.list) return dots;
    var point = { x: 0, y: 0 };
    for (var i = 0; i < sys.list.length; i++) {
      var runtime = sys.list[i];
      var state = runtime.state;
      var count = state === "working" ? 3 : (state === "waiting" || state === "blocked" ? 2 : 1);
      var profile = flowProfile(state);
      var ts = STATIC_T[count] || STATIC_T[1];
      for (var k = 0; k < ts.length; k++) {
        bezierPointInto(runtime, ts[k], point);
        dots.push({
          key: runtime.key,
          x: point.x,
          y: point.y,
          r: 1.75 + (k === 1 ? 0.4 : 0),
          alpha: profile.alpha * 0.9,
          colour: runtime.colour,
          state: state,
        });
      }
    }
    return dots;
  }

  function summary(sys) {
    var out = { edges: 0, totalSlots: 0, activeSlots: 0, reverseSlots: 0, forwardSlots: 0 };
    if (!sys || !sys.list) return out;
    out.edges = sys.list.length;
    for (var i = 0; i < sys.list.length; i++) {
      var runtime = sys.list[i];
      out.totalSlots += runtime.slots.length;
      out.activeSlots += runtime.activeCount;
      for (var j = 0; j < runtime.slots.length; j++) {
        if (runtime.slots[j].reverse) out.reverseSlots++;
        else out.forwardSlots++;
      }
    }
    return out;
  }

  return {
    MAX_PARTICLES: MAX_PARTICLES,
    MAX_DT_MS: MAX_DT_MS,
    REVERSE_EVERY: REVERSE_EVERY,
    DEFAULT_COLOUR: DEFAULT_COLOUR,
    STATE_FLOW: STATE_FLOW,
    STATIC_T: STATIC_T,
    hashString: hashString,
    hash01: hash01,
    colourForNode: colourForNode,
    normalizeState: normalizeState,
    flowProfile: flowProfile,
    edgeKey: edgeKey,
    edgeChildState: edgeChildState,
    edgeColour: edgeColour,
    bezierPoint: bezierPoint,
    bezierPointInto: bezierPointInto,
    bezierLength: bezierLength,
    maxSlotsForEdge: maxSlotsForEdge,
    slotCount: slotCount,
    isReverseSlot: isReverseSlot,
    slotPhase: slotPhase,
    createSystem: createSystem,
    reconcileSystem: reconcileSystem,
    clampDt: clampDt,
    advanceT: advanceT,
    advanceSystem: advanceSystem,
    staticDots: staticDots,
    summary: summary,
  };
});
