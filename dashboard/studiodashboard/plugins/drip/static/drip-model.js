/* IV drip motion + data model — pure, DOM-free, CSP-safe (S-016). Units: ms, SVG user units, u in [0,1].
 * UMD: sets module.exports and root.IVDrip unconditionally. */
(function (root) {
  'use strict';
  var ROSTER = [
    { id: 'ember', name: 'Ember', colour: '#ff8a4c' }, { id: 'chief', name: 'Chief', colour: '#c792ea' },
    { id: 'engineer', name: 'Engineer', colour: '#4f8cff' }, { id: 'webmaster', name: 'Webmaster', colour: '#3fb6a8' },
    { id: 'uiux', name: 'UI/UX', colour: '#e879a6' }, { id: 'reviewer', name: 'Reviewer', colour: '#f2a93b' },
    { id: 'radar', name: 'Radar', colour: '#86d9ae' }, { id: 'viz', name: 'Viz', colour: '#5fd4f4' },
    { id: 'stone', name: 'unknown', colour: '#9a8f7d' }
  ];
  var ROSTER_ID = { studio: 0, ember: 0, chief: 1, engineer: 2, webmaster: 3, uiux: 4, reviewer: 5, radar: 6, viz: 7 };
  var ICONS = { flame: 1, compass: 1, wrench: 1, globe: 1, palette: 1, 'shield-check': 1, radar: 1, bot: 1, pulse: 1, network: 1, clock: 1, gauge: 1, bolt: 1 };
  var CAPS = { nodes: 220, filters: 2, gradients: 10, clipPaths: 4, patterns: 1, bubbles: 22, orbActive: 8, orbRest: 4, orbs: 12, edges: 7, ambientEdges: 14, rateDisplayMax: 99 };
  var CLAMP_U = 0.60;
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function smooth(t) { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); }
  function easeOut(t) { t = clamp(t, 0, 1); return 1 - (1 - t) * (1 - t); }
  function numOr(v, d) { var n = Number(v); return Number.isFinite(n) ? n : d; }
  function numOrNull(v) { if (v === null || v === undefined || v === '') return null; var n = Number(v); return Number.isFinite(n) ? n : null; }
  function str(v) { return v === null || v === undefined ? '' : String(v); }
  var DRIP = {
    minIntervalMs: 800, idleIntervalMs: 6000, k: 5000, formMs: 300, releaseMs: 60, fallMs: 340, rippleMs: 650,
    travelMinMs: 900, travelMaxMs: 3200, rateTauMs: 8000, rateWindowMs: 60000, rateHysteresis: 0.08,
    ratePublishMs: 30000, rateMaxSamples: 64
  };
  function dropIntervalMs(rate) { return !(rate > 0) ? DRIP.idleIntervalMs : clamp(DRIP.k / Math.sqrt(rate), DRIP.minIntervalMs, DRIP.idleIntervalMs); }
  function tubeTravelMs(rate) { return clamp(DRIP.travelMaxMs / Math.pow(Math.max(rate || 0, 1), 0.25), DRIP.travelMinMs, DRIP.travelMaxMs); }
  function smoothRate(prev, raw, dtMs) {
    if (prev === null || prev === undefined) return raw;
    return prev + (raw - prev) * (1 - Math.exp(-Math.max(dtMs, 0) / DRIP.rateTauMs));
  }
  function rateFromRevisions(deltaRevs, windowMs) {
    if (typeof deltaRevs !== 'number' || !(windowMs > 0)) return null;
    return Math.max(0, deltaRevs) * 60000 / windowMs;
  }
  function pushRateSample(samples, rev, nowMs) {
    var list = Array.isArray(samples) ? samples : [];
    var r = numOrNull(rev), t = numOrNull(nowMs);
    if (r === null || t === null) return list;
    list.push({ rev: r, t: t });
    while (list.length > DRIP.rateMaxSamples) list.shift();
    while (list.length > 2 && list[0].t < t - DRIP.rateWindowMs) list.shift();
    return list;
  }
  function rateFromWindow(samples, nowMs) {
    if (!Array.isArray(samples) || samples.length < 2) return { raw: null, spanMs: 0, deltaRevs: 0 };
    var last = samples[samples.length - 1], now = numOrNull(nowMs);
    if (now === null) now = last.t;
    var oldest = samples[0];
    for (var i = 0; i < samples.length; i++) if (samples[i].t >= now - DRIP.rateWindowMs) { oldest = samples[i]; break; }
    var span = last.t - oldest.t;
    if (!(span >= DRIP.ratePublishMs)) return { raw: null, spanMs: Math.max(0, span), deltaRevs: 0 };
    return { raw: rateFromRevisions(last.rev - oldest.rev, span), spanMs: span, deltaRevs: last.rev - oldest.rev };
  }
  function formatRate(value) {
    var n = numOrNull(value);
    if (n === null) return '—';
    n = Math.round(n);
    return n < 0 ? '0' : n > CAPS.rateDisplayMax ? '99+' : String(n);
  }
  function formatBag(fraction) { var n = numOrNull(fraction); return n === null ? '—' : Math.round(clamp(n, 0, 1) * 100) + '%'; }
  function dripVisual(phase, intervalMs, held) {
    var form = Math.min(DRIP.formMs, intervalMs * 0.35), fall = Math.min(DRIP.fallMs, intervalMs * 0.4), rel = DRIP.releaseMs;
    var formStart = intervalMs - fall - rel - form, rippleEnd = Math.max(0, Math.min(DRIP.rippleMs, formStart));
    if (held) return { phase: 'held', drop: 0.55, y: 0, opacity: 1, ripple: -1, rippleDur: 0 };
    if (phase < rippleEnd) return { phase: 'ripple', drop: 0, y: 1, opacity: 0, ripple: phase, rippleDur: rippleEnd };
    if (phase >= formStart && phase < formStart + form) return { phase: 'form', drop: easeOut((phase - formStart) / form), y: 0, opacity: 1, ripple: -1, rippleDur: rippleEnd };
    if (phase >= formStart + form && phase < formStart + form + rel) return { phase: 'release', drop: 1, y: 0.5, opacity: 1, ripple: -1, rippleDur: rippleEnd };
    if (phase >= intervalMs - fall) { var f = (phase - (intervalMs - fall)) / fall; return { phase: 'fall', drop: 1, y: f * f, opacity: 1, ripple: -1, rippleDur: rippleEnd }; }
    return { phase: 'hold', drop: 0, y: 1, opacity: 0, ripple: -1, rippleDur: rippleEnd };
  }
  function rippleFrame(ripple, rippleDur) {
    var out = { surface: 0, ripples: [] };
    if (!(ripple >= 0) || !(rippleDur > 0)) return out;
    if (ripple < Math.min(200, rippleDur)) { var ts = ripple / 1000; out.surface = 2 * Math.sin(ts * 34) * Math.exp(-9 * ts); }
    var u1 = clamp(ripple / rippleDur, 0, 1);
    out.ripples.push({ rx: 3 + 15 * easeOut(u1), ry: 0.9 + 3.6 * easeOut(u1), opacity: (1 - u1) * (1 - u1) });
    if (rippleDur > 100 && ripple >= 100) {
      var u2 = clamp((ripple - 100) / (rippleDur - 100), 0, 1);
      out.ripples.push({ rx: 3 + 12 * easeOut(u2), ry: 0.9 + 2.8 * easeOut(u2), opacity: 0.7 * (1 - u2) * (1 - u2) });
    }
    return out;
  }
  function rescalePhase(phase, oldIntervalMs, newIntervalMs) {
    if (!(oldIntervalMs > 0) || !(newIntervalMs > 0)) return phase;
    return ((((phase % oldIntervalMs) + oldIntervalMs) % oldIntervalMs) / oldIntervalMs) * newIntervalMs;
  }
  function shouldRecomputeInterval(lastRate, nextRate) {
    if (lastRate === null || lastRate === undefined) return true;
    return Math.abs(nextRate - lastRate) > Math.max(0.08 * lastRate, 0.5);
  }
  function zeroConfirmed(prevRaw, raw) { return prevRaw === 0 && raw === 0; }
  function cubicPoint(seg, t) {
    var mt = 1 - t, a = mt * mt * mt, b = 3 * mt * mt * t, c = 3 * mt * t * t, d = t * t * t;
    return { x: a * seg[0] + b * seg[2] + c * seg[4] + d * seg[6], y: a * seg[1] + b * seg[3] + c * seg[5] + d * seg[7] };
  }
  function buildPathSampler(segs, samples) {
    samples = samples || 64;
    var total = 0, pts = [], per = Math.max(2, Math.ceil(samples / Math.max(segs.length, 1)));
    for (var s = 0; s < segs.length; s++) {
      var prev = cubicPoint(segs[s], 0);
      for (var i = s === 0 ? 0 : 1; i <= per; i++) {
        var p = cubicPoint(segs[s], i / per), dx = p.x - prev.x, dy = p.y - prev.y;
        total += Math.sqrt(dx * dx + dy * dy);
        pts.push({ s: total, x: p.x, y: p.y });
        prev = p;
      }
    }
    return {
      length: total, samples: pts.length,
      at: function (u, out) {
        var s = clamp(u, 0, 1) * total, lo = 0, hi = pts.length - 1;
        while (lo < hi - 1) { var mid = (lo + hi) >> 1; if (pts[mid].s <= s) lo = mid; else hi = mid; }
        var a = pts[lo], b = pts[hi], k = (s - a.s) / (b.s - a.s || 1), o = out || {};
        o.x = lerp(a.x, b.x, k); o.y = lerp(a.y, b.y, k);
        o.angle = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
        return o;
      }
    };
  }
  var BUBBLE_CAP = { bag: 8, chamber: 4, tube: 5, pulses: 5 };
  var STAGE_MS = { bag: 2600, chamber: 700, tube: 2000, pulses: 420 };
  function createBubbleSystem(caps) {
    caps = caps || BUBBLE_CAP;
    var pool = [];
    for (var s in caps) if (Object.prototype.hasOwnProperty.call(caps, s)) for (var i = 0; i < caps[s]; i++) pool.push({ stage: s, slot: i, active: false, u: 0, dur: 1000, colour: 8, born: 0 });
    return { pool: pool, caps: caps, spawned: 0, absorbed: 0, dropped: 0, arrivals: [] };
  }
  function spawn(sys, stage, colourIndex, durMs, nowMs) {
    for (var i = 0; i < sys.pool.length; i++) {
      var b = sys.pool[i];
      if (!b.active && b.stage === stage) {
        b.active = true; b.u = 0; b.dur = Math.max(durMs, 1); b.colour = colourIndex; b.born = nowMs; sys.spawned++;
        return b;
      }
    }
    sys.dropped++;
    return null;
  }
  function stepBubble(b, dtMs) { var du = dtMs / b.dur; if (du < 0) du = 0; b.u = Math.min(1, b.u + du); return b.u >= 1; }
  function advance(sys, dtMs) {
    var arrivals = sys.arrivals; arrivals.length = 0;
    if (!(dtMs > 0)) return arrivals;
    for (var i = 0; i < sys.pool.length; i++) {
      var b = sys.pool[i];
      if (b.active && stepBubble(b, dtMs)) { b.active = false; sys.absorbed++; arrivals.push(b); }
    }
    return arrivals;
  }
  function advanceFlow(sys, dtMs, opts) {
    opts = opts || {};
    var arrivals = sys.arrivals, hold = Boolean(opts.hold), clampU = opts.clampU === undefined ? CLAMP_U : opts.clampU;
    arrivals.length = 0;
    if (!(dtMs > 0)) return arrivals;
    for (var i = 0; i < sys.pool.length; i++) {
      var b = sys.pool[i];
      if (!b.active) continue;
      if (hold && ((b.stage === 'tube' && b.u < clampU) || b.stage === 'bag' || b.stage === 'chamber')) continue;
      if (stepBubble(b, dtMs)) { b.active = false; sys.absorbed++; arrivals.push(b); }
    }
    return arrivals;
  }
  function contactPulse(ageMs) {
    var d = 420;
    if (ageMs < 0 || ageMs >= d) return 0;
    var u = ageMs / d;
    return Math.sin(Math.PI * Math.min(u / 0.7, 1)) * (1 - u * 0.4);
  }
  function wakeRipple(ageMs) { return ageMs < 0 || ageMs >= 450 ? -1 : ageMs / 450; }
  function breathe(nowMs, phase) { return 1 + 0.10 * Math.sin(((nowMs / 3200) + (phase || 0)) * Math.PI * 2); }
  function sceneState(input) {
    if (!input) return { state: 'unavailable', label: 'Unavailable', rate: null, bag: null };
    var bag = input.bag === undefined ? null : input.bag, rate = input.rate === undefined ? null : input.rate;
    if (input.available === false) {
      if (input.stale && input.hasPrior) return { state: 'stale', label: 'Stale', rate: rate, bag: bag };
      return { state: 'unavailable', label: 'Unavailable', rate: null, bag: null };
    }
    if (input.stale && input.hasPrior) return { state: 'stale', label: 'Last known', rate: rate, bag: bag };
    if (input.boot || input.available === undefined) return { state: 'boot', label: 'Priming', rate: null, bag: bag };
    if (input.quotaExhausted) return { state: 'quota', label: 'Quota reached', rate: 0, bag: input.bagMeasured ? 0 : null };
    if (input.blocked > 0) return { state: 'blocked', label: 'Blocked', rate: rate, bag: bag, agent: input.blockedAgent || null };
    if (input.error > 0) return { state: 'error', label: 'Error', rate: rate, bag: bag, agent: input.errorAgent || null };
    if (input.working > 0) return { state: 'working', label: 'Working', rate: rate, bag: bag };
    if (input.waiting > 0) return { state: 'waiting', label: 'Waiting', rate: rate, bag: bag };
    return { state: 'idle', label: 'Resting', rate: rate, bag: bag };
  }
  var STATE_META = {
    working: { label: 'Working', glyph: '●', tone: 'good', hud: 'flowing', pump: 'INFUSION · LIVE' },
    waiting: { label: 'Waiting', glyph: '◌', tone: 'warn', hud: 'held', pump: 'HELD' },
    blocked: { label: 'Blocked', glyph: '◆', tone: 'bad', hud: 'clamped', pump: 'CLAMPED' },
    error: { label: 'Error', glyph: '✕', tone: 'bad', hud: 'error', pump: 'ERROR' },
    idle: { label: 'Resting', glyph: '○', tone: 'neutral', hud: 'primed', pump: 'PRIMED' },
    done: { label: 'Done', glyph: '✓', tone: 'good', hud: 'flush', pump: 'FLUSH' },
    quota: { label: 'Quota reached', glyph: '✕', tone: 'bad', hud: 'empty', pump: 'EMPTY' },
    stale: { label: 'Stale cache', glyph: '!', tone: 'warn', hud: 'last known', pump: 'STALE' },
    unavailable: { label: 'Unavailable', glyph: '○', tone: 'neutral', hud: '—', pump: 'NO SIGNAL' },
    boot: { label: 'Priming', glyph: '◌', tone: 'neutral', hud: 'priming', pump: 'PRIMING' },
    reduced: { label: 'Reduced motion', glyph: '▬', tone: 'neutral', hud: 'static', pump: 'PRIMED' }
  };
  function stateMeta(state) { return STATE_META[state] || STATE_META.boot; }
  function chipLabel(state, agent, doneCount) {
    var m = stateMeta(state);
    if (state === 'blocked' || state === 'error') return m.glyph + ' ' + m.label + (agent ? ' · ' + agent : '');
    if (state === 'done' && doneCount > 1) return m.glyph + ' ' + m.label + ' · ' + doneCount;
    return m.glyph + ' ' + m.label;
  }
  function hexColour(value, fallback) {
    var s = str(value).trim();
    return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : (fallback || ROSTER[8].colour);
  }
  function colourIndexFor(colour, name) {
    var raw = str(colour).trim(), hex = /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : '';
    if (hex) for (var i = 0; i < ROSTER.length; i++) if (ROSTER[i].colour === hex) return i;
    var key = str(name).toLowerCase().replace(/[^a-z]/g, '');
    if (key === 'studio' || key === 'ember' || key === 'studiomaster') return 0;
    if (key === 'uiux') return 4;
    for (var j = 0; j < ROSTER.length; j++) if (ROSTER[j].id === key || ROSTER[j].name.toLowerCase().replace(/[^a-z]/g, '') === key) return j;
    return 8;
  }
  function validateIcon(name) { return ICONS[str(name)] ? str(name) : 'bot'; }
  var QUOTA_RE = /(?:\bworkspace\s+usage\s+limit\b|\busage\s+limit\b|\btoken\s+limit\b|\bout\s+of\s+tokens?\b|\btokens?\s+exhausted\b|\binsufficient\s+(?:quota|credits?)\b|\b(?:usage|model|token|api|account|workspace)\b[^\n]{0,30}\bquota\b|\bquota\b[^\n]{0,30}\b(?:reached|exceeded|limit|exhausted)\b)/i;
  function errorTextsFor(node) {
    var texts = [];
    if (!node || typeof node !== 'object') return texts;
    if (node.activity_error) texts.push(str(node.activity_error));
    if (node.outcome) texts.push(str(node.outcome));
    var isError = node.state === 'error' || Boolean(node.activity_error) || /fail|error|interrupt|cancel/i.test(str(node.outcome));
    if (isError && node.activity && typeof node.activity === 'object' && node.activity.text) texts.push(str(node.activity.text));
    return texts;
  }
  function quotaLimitReached(nodes) {
    if (!nodes || typeof nodes !== 'object') return false;
    var ids = Array.isArray(nodes) ? nodes.map(function (_, i) { return i; }) : Object.keys(nodes);
    return ids.some(function (id) { return errorTextsFor(nodes[id]).some(function (t) { return QUOTA_RE.test(t); }); });
  }
  function formatClock(iso) { var m = /T(\d{2}:\d{2})/.exec(str(iso)) || /(\d{2}:\d{2})/.exec(str(iso)); return m ? m[1] : ''; }
  function lastKnownLabel(scene) { return 'last known ' + (formatClock(scene && scene.lastKnownAt) || '—'); }
  function agentId(a) { return str(a && (a.session_id || a.id)); }
  function agentName(a) { return str(a && (a.name || a.agent || a.role)).trim() || 'unknown'; }
  function isForeground(n) { return Boolean(n && (n.state === 'working' || n.state === 'blocked' || n.state === 'error')); }
  function childrenOf(agents) {
    var byParent = {};
    for (var i = 0; i < agents.length; i++) {
      var p = agents[i] && agents[i].parent_id;
      if (p) (byParent[p] = byParent[p] || []).push(agents[i]);
    }
    return byParent;
  }
  function isWaitingNode(node, byParent) {
    if (!node || node.state !== 'idle' || isForeground(node)) return false;
    var kids = (byParent && byParent[agentId(node)]) || [];
    for (var i = 0; i < kids.length; i++) if (isForeground(kids[i]) && agentId(kids[i]) !== agentId(node)) return true;
    return false;
  }
  function presentationState(node, byParent) {
    if (!node) return 'unknown';
    if (isWaitingNode(node, byParent)) return 'waiting';
    if (node.roster === true && !isForeground(node)) return 'resting';
    return str(node.state) || 'unknown';
  }
  function isLiveEvent(item) {
    if (!item || typeof item !== 'object') return false;
    var d = item.delta;
    if (d && d.reason === 'reset') return false;
    if (d && (str(d.appended) !== '' || d.replaced === true || d.reason === 'new' || d.reason === 'appended' || d.reason === 'changed' || d.reason === 'kind_changed')) return true;
    return Boolean(item.state_changed);
  }
  function coreRank(agent) {
    var id = str(agent && agent.agent).toLowerCase();
    if (ROSTER_ID[id] !== undefined && id !== 'ember') return ROSTER_ID[id];
    var n = agentName(agent).toLowerCase();
    for (var i = 0; i < ROSTER.length - 1; i++) if (ROSTER[i].name.toLowerCase() === n) return i;
    return 90;
  }
  function activeRank(agent) {
    var s = str(agent && agent.state);
    return s === 'blocked' ? 0 : s === 'error' ? 1 : s === 'working' ? 2 : 3;
  }
  function makeOrb(agent, byParent, lane) {
    var colour = hexColour(agent.colour, ROSTER[8].colour), ts = agent.timestamps && typeof agent.timestamps === 'object' ? agent.timestamps : {};
    return {
      id: agentId(agent), name: agentName(agent), role: str(agent.role), icon: validateIcon(agent.icon), colour: colour,
      colourIndex: colourIndexFor(colour, agent.agent || agent.name), state: presentationState(agent, byParent),
      payloadState: str(agent.state) || 'unknown', lane: lane, roster: agent.roster === true,
      project: agent.project && agent.project.label ? str(agent.project.label) : null,
      taskId: agent.task && agent.task.id ? str(agent.task.id) : null,
      taskTitle: agent.task && agent.task.title ? str(agent.task.title) : null,
      parentId: agent.parent_id ? str(agent.parent_id) : null, updatedMs: numOr(ts.updated_ms, 0)
    };
  }
  function buildOrbs(agents) {
    var byParent = childrenOf(agents), active = agents.filter(function (a) { return a && (a.active === true || a.state === 'blocked' || a.state === 'error'); }).slice();
    active.sort(function (a, b) {
      return activeRank(a) - activeRank(b)
        || numOr(b.timestamps && b.timestamps.updated_ms, 0) - numOr(a.timestamps && a.timestamps.updated_ms, 0)
        || agentName(a).localeCompare(agentName(b));
    });
    var shown = {}, orbs = [], activeSlots = [], i;
    for (i = 0; i < active.length && activeSlots.length < CAPS.orbActive; i++) {
      var id = agentId(active[i]);
      if (!id || shown[id]) continue;
      shown[id] = true;
      activeSlots.push(active[i]);
      orbs.push(makeOrb(active[i], byParent, 'active'));
    }
    var restCandidates = agents.filter(function (a) {
      var aid = agentId(a);
      return a && a.roster === true && aid && !shown[aid] && !isForeground(a) && a.state === 'idle';
    }).sort(function (a, b) { return coreRank(a) - coreRank(b) || agentName(a).localeCompare(agentName(b)); });
    var restCount = 0;
    for (i = 0; i < restCandidates.length && restCount < CAPS.orbRest; i++) {
      orbs.push(makeOrb(restCandidates[i], byParent, 'rest'));
      restCount++;
    }
    var index = {};
    for (i = 0; i < activeSlots.length; i++) index[agentId(activeSlots[i])] = i;
    var edges = [], ambient = 0;
    for (i = 0; i < activeSlots.length; i++) {
      var p = activeSlots[i].parent_id ? index[str(activeSlots[i].parent_id)] : undefined;
      if (p === undefined || p === i) continue;
      var child = orbs[i], isActive = child.state === 'working' || child.state === 'blocked' || child.state === 'error';
      if (!isActive && ambient >= CAPS.ambientEdges) continue;
      edges.push({ from: p, to: i, active: isActive, colourIndex: child.colourIndex });
      if (!isActive) ambient++;
    }
    edges.sort(function (a, b) { return (b.active ? 1 : 0) - (a.active ? 1 : 0); });
    if (edges.length > CAPS.edges) edges = edges.slice(0, CAPS.edges);
    return {
      orbs: orbs.slice(0, CAPS.orbs), edges: edges, activeCount: activeSlots.length, restCount: restCount,
      activeOverflow: Math.max(0, active.length - activeSlots.length), restOverflow: Math.max(0, restCandidates.length - restCount)
    };
  }
  function bagFromSnapshot(snap) {
    var out = { bag: null, measured: false, label: 'ctx' };
    if (!snap || !snap.budget || typeof snap.budget !== 'object') return out;
    var used = numOrNull(snap.budget.used), limit = numOrNull(snap.budget.limit);
    if (used === null || limit === null || !(limit > 0)) return out;
    out.bag = clamp(1 - used / limit, 0, 1);
    out.measured = true;
    out.label = str(snap.budget.unit || snap.budget.label || 'ctx').slice(0, 12) || 'ctx';
    return out;
  }
  function emptyScene(state, prev, nowMs) {
    return {
      state: state, label: stateMeta(state).label, rate: null, bag: null, bagMeasured: false, bagLabel: 'ctx', agent: null,
      rateDisplay: null, rateEma: null, rateRaw: null, samples: [], lastRateAt: null, nowMs: nowMs || 0,
      orbs: [], edges: [], activeCount: 0, restCount: 0, activeOverflow: 0, restOverflow: 0,
      counts: { working: 0, blocked: 0, error: 0, idle: 0, unknown: 0, total: 0 },
      quotaExhausted: false, waiting: 0, waitingOnOwner: 0, waitingTasks: 0, events: [], done: 0,
      hasPrior: false, lastKnownAt: null, lastSuccessAt: null, generatedAt: null, revision: prev && prev.revision !== undefined ? prev.revision : null,
      tasks: prev && prev.tasks ? prev.tasks : null, agents: {}, stale: false, available: false
    };
  }
  function staleCopy(prev, nowMs) {
    var s = {};
    for (var k in prev) if (Object.prototype.hasOwnProperty.call(prev, k)) s[k] = prev[k];
    s.state = 'stale'; s.label = stateMeta('stale').label; s.rate = prev.rate === undefined ? null : prev.rate;
    s.stale = true; s.events = []; s.done = 0; s.samples = []; s.rateRaw = null; s.nowMs = nowMs || prev.nowMs || 0;
    return s;
  }
  function payloadToScene(snapshot, feed, prev, context) {
    prev = prev || {}; context = context || {};
    var nowMs = numOr(context.nowMs, numOr(prev.nowMs, 0)), snap = snapshot && typeof snapshot === 'object' ? snapshot : null;
    var hasPrior = Boolean(prev.hasPrior), reset = Boolean(feed && (feed.reset === true || feed.since_applied === false));
    var fetchError = Boolean(context.fetchError);
    if (!snap) {
      if ((fetchError || !hasPrior) && !hasPrior) return emptyScene(fetchError ? 'unavailable' : 'boot', prev, nowMs);
      if (fetchError || hasPrior) return staleCopy(prev, nowMs);
      return emptyScene('boot', prev, nowMs);
    }
    var snapAvailable = snap.available !== false, stale = snap.stale === true;
    if (snapAvailable) hasPrior = true;
    var lastKnownAt = snap.last_success_at || snap.generated_at || prev.lastKnownAt || null;
    var merged = [], byId = {}, i;
    if (Array.isArray(snap.agents)) {
      for (i = 0; i < snap.agents.length; i++) { var aid = agentId(snap.agents[i]); if (!aid) continue; byId[aid] = snap.agents[i]; merged.push(snap.agents[i]); }
    }
    var prevTracked = prev.agents && typeof prev.agents === 'object' ? prev.agents : null, tracked = {};
    if (prevTracked) for (var tk in prevTracked) if (Object.prototype.hasOwnProperty.call(prevTracked, tk)) tracked[tk] = prevTracked[tk];
    var events = [], doneCount = 0;
    if (feed && Array.isArray(feed.agents)) {
      for (i = 0; i < feed.agents.length; i++) {
        var item = feed.agents[i], fid = agentId(item);
        if (!fid) continue;
        if (byId[fid]) { for (var mi = 0; mi < merged.length; mi++) if (agentId(merged[mi]) === fid) { merged[mi] = item; break; } }
        else merged.push(item);
        byId[fid] = item;
      }
    }
    if (feed && Array.isArray(feed.removed)) {
      for (i = 0; i < feed.removed.length; i++) {
        var rid = str(feed.removed[i]);
        if (!rid || !byId[rid]) continue;
        delete byId[rid];
        merged = merged.filter(function (a) { return agentId(a) !== rid; });
      }
    }
    if (feed && !reset && feed.available !== false && Array.isArray(feed.agents)) {
      var doneSeen = {};
      for (i = 0; i < feed.agents.length; i++) {
        var fi = feed.agents[i], fiId = agentId(fi), tr = prevTracked && fiId ? prevTracked[fiId] : null;
        if (tr && tr.state === 'working' && fi.state === 'idle' && fi.outcome === 'succeeded' && !doneSeen[fiId]) { doneSeen[fiId] = true; doneCount++; }
        if (isLiveEvent(fi)) {
          var evColour = hexColour(fi.colour, ROSTER[8].colour);
          events.push({ id: fiId, name: agentName(fi), colour: evColour, colourIndex: colourIndexFor(evColour, fi.agent || fi.name) });
        }
      }
    }
    for (i = 0; i < merged.length; i++) { var mid = agentId(merged[i]); if (mid) tracked[mid] = { state: str(merged[i].state) || 'unknown', outcome: merged[i].outcome || null }; }
    var samples = Array.isArray(prev.samples) ? prev.samples.slice() : [];
    var rateEma = numOrNull(prev.rateEma), rateRaw = numOrNull(prev.rateRaw), rateDisplay = numOrNull(prev.rateDisplay), lastRateAt = numOrNull(prev.lastRateAt);
    if (reset) { samples = []; rateEma = null; rateRaw = null; rateDisplay = null; lastRateAt = null; events = []; doneCount = 0; }
    else if (snapAvailable) {
      var sRev = feed && feed.available !== false && numOrNull(feed.revision) !== null ? Number(feed.revision) : numOrNull(snap.revision);
      if (sRev !== null) {
        samples = pushRateSample(samples, sRev, nowMs);
        var win = rateFromWindow(samples, nowMs);
        if (win.raw !== null) {
          rateEma = smoothRate(rateEma, win.raw, lastRateAt !== null ? Math.max(0, nowMs - lastRateAt) : 1000);
          var confirmed = zeroConfirmed(prev.rateRaw === undefined ? null : prev.rateRaw, win.raw);
          rateDisplay = win.raw === 0 ? (confirmed ? 0 : null) : Math.max(1, Math.round(rateEma));
          rateRaw = win.raw; lastRateAt = nowMs;
        }
      }
    }
    var counts = { working: 0, blocked: 0, error: 0, idle: 0, unknown: 0, total: merged.length }, blockedAgent = null, errorAgent = null;
    for (i = 0; i < merged.length; i++) {
      var ag = merged[i], st = str(ag.state) || 'unknown';
      if (st === 'working') counts.working++;
      else if (st === 'blocked') { counts.blocked++; if (!blockedAgent) blockedAgent = agentName(ag); }
      else if (st === 'error') { counts.error++; if (!errorAgent) errorAgent = agentName(ag); }
      else if (st === 'idle') counts.idle++;
      else counts.unknown++;
    }
    var quota = snap.quota_exhausted === true || quotaLimitReached(byId);
    var waitingOnOwner = numOr(context.waitingOnOwner, numOr(prev.waitingOnOwner, 0));
    if (context.status && context.status.ledger && Array.isArray(context.status.ledger.waiting_on_owner)) waitingOnOwner = context.status.ledger.waiting_on_owner.length;
    var waitingTasks = snap.tasks && snap.tasks.available !== false && snap.tasks.counts ? Math.max(0, numOr(snap.tasks.counts.waiting, 0)) : numOr(prev.waitingTasks, 0);
    var waiting = counts.working === 0 && (waitingOnOwner > 0 || waitingTasks > 0) ? Math.max(waitingOnOwner, waitingTasks, 1) : 0;
    var bagInfo = bagFromSnapshot(snap);
    var out = sceneState({
      available: snapAvailable, stale: stale, hasPrior: hasPrior, boot: false, quotaExhausted: quota,
      blocked: counts.blocked, blockedAgent: blockedAgent, error: counts.error, errorAgent: errorAgent,
      working: counts.working, waiting: waiting, rate: rateDisplay, bag: bagInfo.bag, bagMeasured: bagInfo.measured
    });
    var built = out.state === 'unavailable' ? { orbs: [], edges: [], activeCount: 0, restCount: 0, activeOverflow: 0, restOverflow: 0 } : buildOrbs(merged);
    var revision = feed && numOrNull(feed.revision) !== null ? Number(feed.revision) : (numOrNull(snap.revision) !== null ? Number(snap.revision) : (prev.revision === undefined ? null : prev.revision));
    var sceneRate = out.state === 'quota' ? 0 : (out.rate === undefined ? null : out.rate);
    return {
      state: out.state, label: out.label, rate: sceneRate, bag: out.bag, bagMeasured: bagInfo.measured, bagLabel: bagInfo.label,
      agent: out.agent || null, rateDisplay: out.state === 'unavailable' ? null : rateDisplay, rateEma: rateEma, rateRaw: rateRaw,
      samples: samples, lastRateAt: lastRateAt, nowMs: nowMs, orbs: built.orbs, edges: built.edges,
      activeCount: built.activeCount, restCount: built.restCount, activeOverflow: built.activeOverflow, restOverflow: built.restOverflow,
      counts: counts, quotaExhausted: quota, waiting: waiting, waitingOnOwner: waitingOnOwner, waitingTasks: waitingTasks,
      events: events, done: doneCount, hasPrior: hasPrior, lastKnownAt: lastKnownAt,
      lastSuccessAt: snap.last_success_at || prev.lastSuccessAt || null, generatedAt: snap.generated_at || null,
      revision: revision, tasks: snap.tasks && typeof snap.tasks === 'object' ? snap.tasks : (prev.tasks || null),
      agents: tracked, stale: out.state === 'stale', available: out.state !== 'unavailable'
    };
  }
  function staticColour(scene) {
    var orbs = scene && Array.isArray(scene.orbs) ? scene.orbs : [];
    for (var i = 0; i < orbs.length; i++) if (orbs[i].lane === 'active') return orbs[i].colourIndex;
    return 8;
  }
  function staticFrame(state, scene) {
    var s = state || (scene && scene.state) || 'boot';
    if (s === 'reduced') s = scene && scene.state && scene.state !== 'reduced' ? scene.state : 'working';
    var frame = {
      state: s, opacity: 1, ghost: false, panelDashed: false, clamp: false, alertRing: 0,
      drop: { opacity: 0, drop: 0, y: 1, ripple: -1, rippleDur: 0 }, pool: 1, tube: [], plugPulse: 0, plugRing: 'open',
      portDim: false, halo: 0, bag: null, burst: null, staticOrbs: false, colour: staticColour(scene), skeleton: false
    };
    if (s === 'working' || s === 'stale') {
      var I = 6000, fall = Math.min(DRIP.fallMs, 0.4 * I);
      frame.drop = dripVisual(I - fall + 0.55 * fall, I, false);
      frame.tube = [0.35, 0.65]; frame.plugPulse = 0.4; frame.halo = 0.32;
      if (s === 'stale') { frame.opacity = 0.72; frame.panelDashed = true; }
    } else if (s === 'waiting') { frame.drop = dripVisual(0, 6000, true); frame.tube = [0.45]; frame.plugRing = 'dashed'; }
    else if (s === 'blocked' || s === 'error') { frame.drop = dripVisual(0, 6000, true); frame.tube = [0.32, 0.48]; frame.clamp = true; frame.alertRing = 0.6; }
    else if (s === 'idle') { frame.drop = { phase: 'held', drop: 0.55, y: 0, opacity: 1, ripple: -1, rippleDur: 0 }; frame.portDim = true; frame.staticOrbs = true; }
    else if (s === 'done') { frame.drop = { phase: 'hold', drop: 0.3, y: 1, opacity: 0.9, ripple: -1, rippleDur: 0 }; frame.tube = [0.5]; frame.burst = { sparkU: 0.5, ring: 0.5 }; frame.plugPulse = 0.6; }
    else if (s === 'quota') { frame.clamp = true; frame.panelDashed = true; frame.bag = 'empty'; }
    else if (s === 'unavailable') { frame.opacity = 0.5; frame.ghost = true; frame.portDim = true; frame.bag = 'ghost'; }
    else if (s === 'boot') { frame.pool = 0.5; frame.skeleton = true; }
    return frame;
  }
  function sentenceFor(scene, opts) {
    opts = opts || {};
    var s = scene || {}, state = opts.done ? 'done' : (s.state || 'boot'), c = s.counts || {};
    if (state === 'working') {
      var text = 'Live infusion: ' + (c.working || 0) + (c.working === 1 ? ' agent working.' : ' agents working.');
      text += s.rateDisplay !== null && s.rateDisplay !== undefined ? ' Drip ' + formatRate(s.rateDisplay) + ' events per minute.' : ' Drip rate not measured.';
      text += s.bagMeasured && s.bag !== null && s.bag !== undefined ? ' Bag ' + Math.round(s.bag * 100) + ' percent ' + (s.bagLabel === 'ctx' ? 'context' : s.bagLabel) + ' left.' : ' Bag not measured.';
      return text;
    }
    if (state === 'waiting') return s.waitingOnOwner > 0 ? 'Drip held: waiting on the owner.' : 'Drip held: waiting on ' + (s.waitingTasks || 0) + (s.waitingTasks === 1 ? ' task.' : ' tasks.');
    if (state === 'blocked') return 'Blocked: ' + (s.agent || 'agent') + '. Flow clamped.';
    if (state === 'error') return 'Error: ' + (s.agent || 'agent') + '. Flow clamped.';
    if (state === 'idle') return 'No agents running at this time.';
    if (state === 'done') { var n = opts.done || 1; return 'Done: ' + n + (n === 1 ? ' session finished.' : ' sessions finished.') + ' Flow flush.'; }
    if (state === 'quota') return 'Quota reached. Agents will reappear when usage resets.';
    if (state === 'stale') return 'Last known state at ' + (formatClock(s.lastKnownAt) || '—') + '. Live feed unavailable.';
    if (state === 'unavailable') return 'Feed unavailable. No data.';
    return 'Connecting to the drip.';
  }
  var API = {
    ROSTER: ROSTER, DRIP: DRIP, CAPS: CAPS, BUBBLE_CAP: BUBBLE_CAP, STAGE_MS: STAGE_MS, CLAMP_U: CLAMP_U,
    STATE_META: STATE_META, QUOTA_RE: QUOTA_RE,
    clamp: clamp, lerp: lerp, smooth: smooth, easeOut: easeOut,
    dropIntervalMs: dropIntervalMs, tubeTravelMs: tubeTravelMs, smoothRate: smoothRate, rateFromRevisions: rateFromRevisions,
    pushRateSample: pushRateSample, rateFromWindow: rateFromWindow, formatRate: formatRate, formatBag: formatBag,
    dripVisual: dripVisual, rippleFrame: rippleFrame, rescalePhase: rescalePhase,
    shouldRecomputeInterval: shouldRecomputeInterval, zeroConfirmed: zeroConfirmed,
    cubicPoint: cubicPoint, buildPathSampler: buildPathSampler,
    createBubbleSystem: createBubbleSystem, spawn: spawn, advance: advance, advanceFlow: advanceFlow,
    contactPulse: contactPulse, wakeRipple: wakeRipple, breathe: breathe,
    sceneState: sceneState, stateMeta: stateMeta, chipLabel: chipLabel,
    hexColour: hexColour, colourIndexFor: colourIndexFor, validateIcon: validateIcon,
    quotaLimitReached: quotaLimitReached, errorTextsFor: errorTextsFor, formatClock: formatClock, lastKnownLabel: lastKnownLabel,
    presentationState: presentationState, isWaitingNode: isWaitingNode, isLiveEvent: isLiveEvent,
    buildOrbs: buildOrbs, payloadToScene: payloadToScene, staticFrame: staticFrame, sentenceFor: sentenceFor
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  if (root) root.IVDrip = API;
})(typeof window !== 'undefined' ? window : globalThis);
