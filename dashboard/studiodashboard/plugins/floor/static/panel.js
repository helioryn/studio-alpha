/* The Floor — live agent mesh panel backed by /api/plugins/floor (+ /feed).
 * Nodes: real sessions/agents from the read-only OpenCode snapshot; working nodes stream
 * their real activity word by word from `delta.appended`; idle sessions are clustered by
 * project; edges come only from real `parent_id`. Pure merge/layout/stream logic lives in
 * /plugins/floor/floor-model.js (shared with node --test). */
import * as ui from "/ui.js";
import { ensureStyle } from "/ui.js";
import "/plugins/floor/floor-model.js";
import "/plugins/floor/floor-tasks.js";
import "/plugins/floor/floor-particles.js";

const C = window.StudioCore;
const M = window.StudioFloor;
const T = window.StudioFloorTasks;
const FP = window.StudioFloorParticles;

const SNAPSHOT_MS = 30000;
const ANIM_MS = 40;
const WORD_MS = 60;
const HOLD_MS = 700;
const RETRY_MS = 2200;

// Particle overlay tuning (canvas draws in SVG user units; sprites are cached per colour).
const PARTICLE_MAX_DPR = 2;
const PARTICLE_SPRITE_SIZE = 48;
const PARTICLE_GLOW_SCALE = 6.2;
const PARTICLE_TRAIL_DOTS = 4;
const PARTICLE_TRAIL_PX = 16;

const particleSprites = new Map();
const particlePoint = { x: 0, y: 0 };

function hexRgb(hex) {
  const value = String(hex || "").replace("#", "");
  if (!/^[0-9a-f]{6}$/i.test(value)) return [154, 143, 125];
  return [parseInt(value.slice(0, 2), 16), parseInt(value.slice(2, 4), 16), parseInt(value.slice(4, 6), 16)];
}

function particleSprite(colour) {
  const key = String(colour || "");
  let sprite = particleSprites.get(key);
  if (sprite) return sprite;
  const canvas = document.createElement("canvas");
  canvas.width = PARTICLE_SPRITE_SIZE;
  canvas.height = PARTICLE_SPRITE_SIZE;
  const g = canvas.getContext("2d");
  if (!g) return null;
  const rgb = hexRgb(key);
  const r = PARTICLE_SPRITE_SIZE / 2;
  const grad = g.createRadialGradient(r, r, 0, r, r, r);
  const c = rgb[0] + "," + rgb[1] + "," + rgb[2];
  grad.addColorStop(0, "rgba(255,255,255,0.95)");
  grad.addColorStop(0.16, "rgba(" + c + ",0.95)");
  grad.addColorStop(0.38, "rgba(" + c + ",0.5)");
  grad.addColorStop(0.68, "rgba(" + c + ",0.14)");
  grad.addColorStop(1, "rgba(" + c + ",0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, PARTICLE_SPRITE_SIZE, PARTICLE_SPRITE_SIZE);
  sprite = canvas;
  particleSprites.set(key, sprite);
  return sprite;
}

function drawGlow(ctx, sprite, x, y, radius, alpha) {
  if (!sprite || !(alpha > 0.004)) return;
  const a = alpha > 1 ? 1 : alpha;
  ctx.globalAlpha = a;
  const d = radius * PARTICLE_GLOW_SCALE;
  ctx.drawImage(sprite, x - d / 2, y - d / 2, d, d);
}

function drawMovingParticles(ctx, system) {
  const list = system.list;
  for (let i = 0; i < list.length; i++) {
    const edge = list[i];
    const sprite = particleSprite(edge.colour);
    if (!sprite) continue;
    const slots = edge.slots;
    const invLen = 1 / Math.max(edge.length, 1);
    const trailPx = Math.min(PARTICLE_TRAIL_PX, edge.length * 0.35);
    const stepT = trailPx * invLen / PARTICLE_TRAIL_DOTS;
    for (let j = 0; j < slots.length; j++) {
      const slot = slots[j];
      if (slot.vis <= 0.004) continue;
      for (let k = PARTICLE_TRAIL_DOTS; k >= 1; k--) {
        const tt = slot.t - slot.dir * stepT * k;
        if (tt < 0 || tt > 1) continue;
        FP.bezierPointInto(edge, tt, particlePoint);
        const fade = 1 - k / (PARTICLE_TRAIL_DOTS + 1);
        drawGlow(ctx, sprite, particlePoint.x, particlePoint.y, slot.r * (1 - k * 0.13), slot.vis * fade * 0.42);
      }
      FP.bezierPointInto(edge, slot.t, particlePoint);
      drawGlow(ctx, sprite, particlePoint.x, particlePoint.y, slot.r, slot.vis);
    }
  }
  ctx.globalAlpha = 1;
}

function drawStaticParticleDots(ctx, system) {
  const dots = FP.staticDots(system);
  for (let i = 0; i < dots.length; i++) {
    const dot = dots[i];
    drawGlow(ctx, particleSprite(dot.colour), dot.x, dot.y, dot.r * 1.15, dot.alpha);
  }
  ctx.globalAlpha = 1;
}

const SIGN_ICONS = {
  flame: "flame",
  compass: "compass",
  wrench: "wrench",
  globe: "globe",
  palette: "palette",
  "shield-check": "shield-check",
  radar: "radar",
  bot: "bot",
  person: "person",
};

const ACTIVITY_ICONS = { tool: "wrench", error: "alert", skipped: "dash", thinking: "dots" };

function nowMs() {
  return window.performance && typeof window.performance.now === "function" ? window.performance.now() : Date.now();
}

function clockTime(iso) {
  const t = C.parseTime(iso);
  if (t === null) return "";
  try {
    return new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch (_) {
    return "";
  }
}

function roleIcon(node) {
  const key = node && node.icon ? String(node.icon) : "";
  return SIGN_ICONS[key] || "bot";
}

function clampInterval(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return 1000;
  return Math.max(500, Math.min(5000, Math.round(n)));
}

function plural(n, one, many) {
  return n === 1 ? one : (many || one + "s");
}

function setBadge(badge, name) {
  if (!badge) return;
  ui.clear(badge);
  if (!name) {
    badge.hidden = true;
    return;
  }
  badge.hidden = false;
  badge.appendChild(ui.icon(name, 10));
}

function shuttleParts(node, card) {
  const wrap = ui.h("span", {
    class: "floor-shuttle",
    dataset: { mode: "rest", pos: "0", fill: "0" },
    attrs: { "aria-hidden": "true" },
  });
  const rail = ui.h("span", { class: "floor-shuttle-rail" });
  const fill = ui.h("span", { class: "floor-shuttle-fill" });
  const orb = ui.h("span", {
    class: "floor-orb floor-shuttle-orb",
    dataset: { colour: card.colour, state: card.state, ring: card.cue.ring },
  });
  orb.appendChild(ui.icon(roleIcon(node), 16));
  orb.appendChild(ui.h("span", { class: "floor-orb-pulse", attrs: { "aria-hidden": "true" } }));
  const badge = ui.h("span", { class: "floor-orb-badge", attrs: { "aria-hidden": "true" } });
  setBadge(badge, card.cue.badge);
  orb.appendChild(badge);
  rail.append(fill, orb);
  wrap.appendChild(rail);
  return { wrap: wrap, orb: orb, badge: badge, sig: "" };
}

function applyShuttle(ref, model) {
  if (!ref) return;
  const m = model || { mode: "rest", pos: 0, fill: 0 };
  const sig = m.mode + "|" + m.pos + "|" + m.fill;
  if (ref.sig === sig) return;
  ref.sig = sig;
  ref.wrap.dataset.mode = m.mode;
  ref.wrap.dataset.pos = String(m.pos);
  ref.wrap.dataset.fill = String(m.fill);
}

function activityParts(limit) {
  const wrap = ui.h("span", { class: "floor-activity" });
  const glyph = ui.h("span", { class: "floor-activity-glyph", attrs: { "aria-hidden": "true" } });
  const text = ui.h("span", { class: "floor-activity-text" });
  const body = ui.h("span", { class: "floor-activity-body" });
  const cursor = ui.h("span", { class: "floor-cursor", attrs: { "aria-hidden": "true" } });
  text.append(body, cursor);
  wrap.append(glyph, text);
  return { wrap, glyph, text, body, cursor, limit: Number(limit) || 0, glyphKey: "", kind: "" };
}

function setActivityGlyph(ref, view) {
  let key = "";
  if (view.kind === "thinking") key = "thinking";
  else if (view.glyph && ACTIVITY_ICONS[view.glyph]) key = view.glyph;
  else if (ACTIVITY_ICONS[view.kind]) key = view.kind;
  if (ref.glyphKey === key) return;
  ref.glyphKey = key;
  ui.clear(ref.glyph);
  if (key && ACTIVITY_ICONS[key]) ref.glyph.appendChild(ui.icon(ACTIVITY_ICONS[key], 12));
}

function applyActivity(ref, view) {
  if (!ref) return;
  ref.wrap.dataset.kind = view.kind || "idle";
  setActivityGlyph(ref, view);
  let shown = view.text || "";
  if (ref.limit && shown.length > ref.limit) shown = "…" + shown.slice(shown.length - ref.limit);
  ref.body.textContent = shown;
  ref.cursor.hidden = !view.cursor;
}

function buildNodeButton(node, opts) {
  const options = opts || {};
  const nodes = options.nodes || {};
  const context = Boolean(options.context);
  const card = M.cardModel(node, nodes, { nowMs: Date.now() });
  const colour = card.colour || M.colourKey(node.colour);
  const missingTitle = !M.nodeName(node) || M.nodeName(node) === "unknown" ? "Untitled session" : M.nodeName(node);
  const button = ui.h("button", {
    type: "button",
    class: "floor-node-btn floor-lane" + (context ? " is-context" : ""),
    dataset: { id: node.session_id, state: card.state, colour: colour },
    attrs: { "aria-haspopup": "dialog", "aria-label": card.ariaLabel || missingTitle, title: card.title || missingTitle },
  });
  const shuttle = shuttleParts(node, card);
  applyShuttle(shuttle, card.shuttle);
  button.appendChild(shuttle.wrap);
  return { button, shuttle, orb: shuttle.orb, badge: shuttle.badge, cardSig: card.state + "|" + card.stateText + "|" + card.ariaLabel, node, context };
}

function withStale(view, stale) {
  if (!stale || !view || !view.cursor) return view;
  return Object.assign({}, view, { cursor: false });
}

function buildHubButton(hub) {
  const bucket = hub.bucket === "error" || hub.bucket === "unknown" ? hub.bucket : "idle";
  const countText = M.bucketLabel(bucket, hub.count);
  const button = ui.h("button", {
    type: "button",
    class: "floor-hub",
    dataset: { key: hub.key, bucket: bucket },
    attrs: {
      "aria-haspopup": "dialog",
      "aria-label": hub.label + " — " + countText + "; show sessions",
    },
  });
  const orb = ui.h("span", { class: "floor-hub-orb", attrs: { "aria-hidden": "true" } });
  orb.appendChild(ui.icon(bucket === "error" ? "alert" : "dots", 16));
  button.appendChild(orb);
  const copy = ui.h("span", { class: "floor-hub-copy" });
  copy.appendChild(ui.h("strong", { class: "floor-hub-label", text: hub.label }));
  copy.appendChild(ui.h("span", { class: "floor-hub-count", text: countText }));
  button.appendChild(copy);
  button.appendChild(ui.icon("right", 14));
  return button;
}

// Quiet resting orb for a core roster node (Chief etc.): identity-colour hollow ring, role icon,
// name caption, no pulse, no rail motion. Same button/ref shape as buildNodeButton so focus
// restore and live state updates share one path.
function buildRosterButton(node, opts) {
  const options = opts || {};
  const nodes = options.nodes || {};
  const card = M.cardModel(node, nodes, { nowMs: Date.now() });
  const colour = card.colour || M.colourKey(node.colour);
  const label = !M.nodeName(node) || M.nodeName(node) === "unknown" ? "Untitled session" : M.nodeName(node);
  const button = ui.h("button", {
    type: "button",
    class: "floor-roster-btn",
    dataset: { id: node.session_id, state: card.state, colour: colour, roster: "resting" },
    attrs: { "aria-haspopup": "dialog", "aria-label": card.ariaLabel || label, title: card.title || label },
  });
  const orb = ui.h("span", {
    class: "floor-orb floor-roster-orb",
    dataset: { colour: colour, state: card.state, ring: card.cue.ring },
    attrs: { "aria-hidden": "true" },
  });
  orb.appendChild(ui.icon(roleIcon(node), 18));
  orb.appendChild(ui.h("span", { class: "floor-orb-pulse", attrs: { "aria-hidden": "true" } }));
  const badge = ui.h("span", { class: "floor-orb-badge", attrs: { "aria-hidden": "true" } });
  setBadge(badge, card.cue.badge);
  orb.appendChild(badge);
  button.append(orb, ui.h("span", { class: "floor-roster-name", text: label, attrs: { "aria-hidden": "true" } }));
  return {
    button,
    shuttle: null,
    orb,
    badge,
    cardSig: card.state + "|" + card.stateText + "|" + card.ariaLabel,
    node,
    context: false,
    resting: true,
  };
}

export function createPanel(ctx) {
  let root = null;
  const el = {};
  let active = false;
  let feedTimer = null;
  let animTimer = null;
  let phoneMq = null;
  let motionMq = null;
  let visibilityHandler = null;
  let particleRaf = null;
  let particleGraph = null;
  let particleLast = 0;
  let particleResizeObs = null;
  let particleResizeHandler = null;

  const st = {
    model: null,
    ready: false,
    loading: true,
    loadError: null,
    fetchError: null,
    view: "graph",
    selected: null,
    lastFocusId: "",
    refs: new Map(),
    sig: "",
    statusSig: "",
    summarySig: "",
    bannerSig: "",
    sheetSig: "",
    sheetActivity: null,
    graph: null,
    announceKey: "",
    intervalMs: 1000,
    lastSnapshotAt: 0,
    reducedMotion: false,
    initialDone: false,
    // Tasks rail: null = default per viewport (phone collapsed, desktop expanded).
    railCollapsed: null,
    railSig: "",
    railAnnounceKey: "",
    railIconName: "",
  };

  // --- construction --------------------------------------------------------
  function build() {
    ensureStyle("/plugins/floor/panel.css");
    root = ui.h("div", { class: "view floor-panel" });

    const head = ui.h("header", { class: "view-head floor-head" });
    const copy = ui.h("div");
    copy.appendChild(ui.h("p", { class: "kicker", text: "Studio floor" }));
    copy.appendChild(ui.h("h1", { id: "floor-title", text: "The Floor" }));
    copy.appendChild(ui.h("p", {
      class: "panel-lead",
      text: "Live sessions on the Studio floor — each agent is an icon on its task rail; open one for its project, task and real activity from OpenCode.",
    }));
    head.appendChild(copy);
    const actions = ui.h("div", { class: "floor-head-actions" });
    el.statusChip = ui.h("span", { class: "floor-status-chip", attrs: { role: "status", "aria-live": "polite" } });
    el.statusDot = ui.h("span", { class: "floor-status-dot", attrs: { "aria-hidden": "true" } });
    el.statusText = ui.h("span");
    el.statusChip.append(el.statusDot, el.statusText);
    el.updated = ui.h("span", { class: "floor-updated" });
    actions.append(el.statusChip, el.updated);
    head.appendChild(actions);
    root.appendChild(head);

    el.alertBanner = ui.h("div", { class: "banner banner-error floor-banner", role: "alert", hidden: true });
    el.warnBanner = ui.h("div", { class: "banner banner-warn floor-banner", role: "status", hidden: true });
    root.append(el.alertBanner, el.warnBanner);

    const bar = ui.h("div", { class: "floor-bar" });
    el.summary = ui.h("div", { class: "floor-summary", attrs: { "aria-label": "Floor summary" } });
    bar.appendChild(el.summary);
    el.viewSeg = ui.h("div", { class: "seg floor-viewseg", attrs: { role: "group", "aria-label": "Floor view" } });
    el.graphBtn = ui.h("button", { type: "button", text: "Graph" });
    el.listBtn = ui.h("button", { type: "button", text: "List" });
    el.graphBtn.addEventListener("click", () => setView("graph"));
    el.listBtn.addEventListener("click", () => setView("list"));
    el.viewSeg.append(el.graphBtn, el.listBtn);
    bar.appendChild(el.viewSeg);
    root.appendChild(bar);

    el.loading = ui.skeleton(4, true);
    root.appendChild(el.loading);

    el.content = ui.h("div", { class: "floor-content", hidden: true });
    el.empty = ui.h("div", { class: "floor-empty", hidden: true });
    // The rail lives outside the SVG stage (and its particle canvas), in its own column on
    // desktop and below the stage on phones — clicks never cross the canvas region.
    el.workspace = ui.h("div", { class: "floor-workspace", dataset: { collapsed: "false", railMode: "desktop" } });
    el.stageHost = ui.h("div", { class: "floor-stage-host floor-main" });
    buildRail();
    el.workspace.append(el.stageHost, el.rail);
    el.content.append(el.empty, el.workspace);
    root.appendChild(el.content);

    // Detail / cluster sheet (modal dialog with focus trap + Escape).
    el.sheetBackdrop = ui.h("div", { class: "floor-sheet-backdrop", hidden: true });
    el.sheet = ui.h("div", { class: "floor-sheet", attrs: { role: "dialog", "aria-modal": "true", "aria-labelledby": "floor-sheet-title" } });
    const sheetHead = ui.h("div", { class: "floor-sheet-head" });
    el.sheetTitle = ui.h("h2", { id: "floor-sheet-title", text: "Session" });
    el.sheetClose = ui.h("button", { type: "button", class: "icon-btn", attrs: { "aria-label": "Close details" } });
    el.sheetClose.appendChild(ui.icon("close", 16));
    el.sheetClose.addEventListener("click", closeSheet);
    sheetHead.append(el.sheetTitle, el.sheetClose);
    el.sheetBody = ui.h("div", { class: "floor-sheet-body" });
    el.sheet.append(sheetHead, el.sheetBody);
    el.sheetBackdrop.appendChild(el.sheet);
    el.sheetBackdrop.addEventListener("click", (e) => { if (e.target === el.sheetBackdrop) closeSheet(); });
    root.appendChild(el.sheetBackdrop);
  }

  // --- tasks rail (ledger: running / waiting / backlog) ---------------------
  function buildRail() {
    el.rail = ui.h("aside", {
      class: "floor-rail",
      dataset: { collapsed: "false", state: "loading", mode: "desktop" },
      attrs: { "aria-labelledby": "floor-rail-title" },
    });
    const head = ui.h("div", { class: "floor-rail-head" });
    el.railHeading = ui.h("div", { class: "floor-rail-heading" });
    el.railTitle = ui.h("h2", { id: "floor-rail-title", class: "floor-rail-title", text: "Tasks" });
    el.railTotal = ui.h("span", { class: "floor-rail-total", attrs: { "aria-hidden": "true" } });
    el.railHeading.append(el.railTitle, el.railTotal);
    el.railToggle = ui.h("button", {
      type: "button",
      class: "floor-rail-toggle",
      dataset: { id: "rail-toggle", collapsed: "false" },
      attrs: { "aria-expanded": "true", "aria-controls": "floor-rail-body" },
    });
    el.railToggleIcon = ui.h("span", { class: "floor-rail-toggle-icon", attrs: { "aria-hidden": "true" } });
    el.railToggleIcon.appendChild(ui.icon("tag", 16));
    el.railToggleSummary = ui.h("span", { class: "floor-rail-toggle-summary" });
    el.railToggleTab = ui.h("span", { class: "floor-rail-tab-label", text: "Tasks", attrs: { "aria-hidden": "true" } });
    el.railToggleCount = ui.h("span", { class: "floor-rail-tab-count", attrs: { "aria-hidden": "true" } });
    el.railToggleChev = ui.h("span", { class: "floor-rail-toggle-chev", attrs: { "aria-hidden": "true" } });
    el.railToggle.append(el.railToggleIcon, el.railToggleSummary, el.railToggleTab, el.railToggleCount, el.railToggleChev);
    el.railToggle.addEventListener("click", toggleRail);
    head.append(el.railHeading, el.railToggle);
    el.railBody = ui.h("div", { id: "floor-rail-body", class: "floor-rail-body" });
    el.railFoot = ui.h("p", { class: "floor-rail-foot" });
    el.rail.append(head, el.railBody, el.railFoot);
  }

  function railCollapsed() {
    if (st.railCollapsed === null) return isPhone();
    return Boolean(st.railCollapsed);
  }

  function toggleRail() {
    st.railCollapsed = !railCollapsed();
    updateRail({ silent: true });
  }

  function currentRailModel() {
    if (!st.model) {
      if (st.loadError || st.fetchError) {
        return T.tasksRailModel(null, { loaded: true, error: st.loadError || st.fetchError, stale: true });
      }
      return T.tasksRailModel(null, {});
    }
    const stale = Boolean(st.model.available === false || st.model.stale || st.fetchError);
    return T.tasksRailModel(st.model.tasks || null, {
      loaded: true,
      stale: stale,
      error: "task list not in this snapshot",
    });
  }

  function setRailIcon(name) {
    if (st.railIconName === name) return;
    st.railIconName = name;
    ui.clear(el.railToggleChev);
    el.railToggleChev.appendChild(ui.icon(name, 15));
  }

  function railFootText(rail) {
    if (rail.state !== "ready") return "";
    let text = "From work/ledger.md";
    const when = rail.updatedAt ? clockTime(rail.updatedAt) : "";
    if (when) text += " · updated " + when;
    if (rail.stale) text += " · last known";
    return text;
  }

  function railSignature(rail, collapsed, phone) {
    return JSON.stringify([
      collapsed ? 1 : 0,
      phone ? 1 : 0,
      rail.state,
      rail.error,
      rail.updatedAt,
      rail.stale ? 1 : 0,
      rail.counts,
      rail.total,
      rail.summaryLine,
      rail.groups.map((group) => [
        group.key,
        group.label,
        group.count,
        group.listed,
        group.cappedLabel,
        group.emptyLabel,
        group.items.map((item) => [
          item.key, item.idText, item.title, item.owner, item.status,
          item.projectLabels.map((p) => p.label).join("/"),
        ]),
      ]),
    ]);
  }

  function updateRail(options) {
    if (!el.rail || !el.workspace) return;
    const opts = options || {};
    const phone = isPhone();
    const collapsed = railCollapsed();
    const rail = currentRailModel();
    el.workspace.dataset.collapsed = collapsed ? "true" : "false";
    el.workspace.dataset.railMode = phone ? "phone" : "desktop";
    el.rail.dataset.collapsed = collapsed ? "true" : "false";
    el.rail.dataset.state = rail.state;
    el.rail.dataset.mode = phone ? "phone" : "desktop";

    const totalText = rail.state === "ready" ? String(rail.total) : "";
    if (el.railTotal.textContent !== totalText) el.railTotal.textContent = totalText;
    el.railTotal.hidden = !totalText;
    if (el.railToggleCount.textContent !== totalText) el.railToggleCount.textContent = totalText;
    el.railToggleCount.hidden = !totalText;

    el.railToggle.dataset.collapsed = collapsed ? "true" : "false";
    el.railToggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
    const label = (collapsed ? "Expand tasks" : "Collapse tasks") +
      (rail.state === "ready" ? " — " + rail.summaryAria : (rail.state === "unavailable" ? " — tasks unavailable" : ""));
    if (el.railToggle.getAttribute("aria-label") !== label) el.railToggle.setAttribute("aria-label", label);
    el.railToggle.setAttribute("title", collapsed ? "Show tasks" : "Hide tasks");
    if (el.railToggleSummary.textContent !== rail.summaryLine) el.railToggleSummary.textContent = rail.summaryLine;
    setRailIcon(phone ? "chev" : (collapsed ? "left" : "right"));

    const sig = railSignature(rail, collapsed, phone);
    if (st.railSig !== sig) {
      st.railSig = sig;
      rebuildRailBody(rail);
    }
    const foot = railFootText(rail);
    if (el.railFoot.textContent !== foot) el.railFoot.textContent = foot;
    el.railFoot.hidden = !foot;

    announceRailChange(rail);
  }

  function rebuildRailBody(rail) {
    const activeEl = document.activeElement;
    const hadFocus = Boolean(activeEl && el.railBody.contains(activeEl));
    const focusId = hadFocus && activeEl.dataset ? activeEl.dataset.id || "" : "";
    ui.clear(el.railBody);

    if (rail.state === "loading") {
      const loading = ui.h("div", { class: "floor-rail-skel", attrs: { "aria-hidden": "true" } });
      for (let i = 0; i < 4; i++) loading.appendChild(ui.h("div", { class: "skel skel-line" + (i === 3 ? " short" : "") }));
      el.railBody.appendChild(loading);
      el.railBody.appendChild(ui.h("p", { class: "sr-only", text: "Loading tasks…" }));
    } else if (rail.state === "unavailable") {
      el.railBody.appendChild(ui.h("p", { class: "floor-rail-note", text: rail.errorLine }));
    } else {
      rail.groups.forEach((group) => {
        const section = ui.h("section", {
          class: "floor-task-group",
          dataset: { group: group.key },
          attrs: { "aria-labelledby": "floor-rail-group-" + group.key },
        });
        const head = ui.h("h3", { id: "floor-rail-group-" + group.key, class: "floor-task-group-head" });
        head.appendChild(ui.h("span", { class: "floor-task-group-dot", dataset: { group: group.key }, attrs: { "aria-hidden": "true" } }));
        head.appendChild(ui.h("span", { class: "floor-task-group-label", text: group.label }));
        head.appendChild(ui.h("span", { class: "floor-task-group-count", text: String(group.count), attrs: { "aria-hidden": "true" } }));
        head.appendChild(ui.h("span", { class: "sr-only", text: " " + plural(group.count, "task") }));
        section.appendChild(head);
        if (group.capped) section.appendChild(ui.h("p", { class: "floor-rail-capped", text: group.cappedLabel }));
        if (!group.items.length) {
          section.appendChild(ui.h("p", { class: "floor-rail-empty", text: group.emptyLabel }));
        } else {
          const ul = ui.h("ul", { class: "floor-task-list" });
          group.items.forEach((item) => {
            const li = ui.h("li", { class: "floor-task-row" });
            const button = ui.h("button", {
              type: "button",
              class: "floor-task-item",
              dataset: { id: "task:" + item.key, group: group.key },
              attrs: { "aria-haspopup": "dialog", "aria-label": item.ariaLabel, title: item.ariaLabel },
            });
            button.appendChild(ui.h("span", { class: "floor-task-mark", dataset: { group: group.key }, attrs: { "aria-hidden": "true" } }));
            const copy = ui.h("span", { class: "floor-task-copy" });
            const top = ui.h("span", { class: "floor-task-top" });
            top.appendChild(ui.h("span", { class: "floor-task-id", text: item.idText }));
            item.projectLabels.forEach((project) => {
              top.appendChild(ui.h("span", { class: "floor-task-chip", attrs: { title: project.label }, text: project.label }));
            });
            copy.appendChild(top);
            copy.appendChild(ui.h("span", { class: "floor-task-title", text: item.title }));
            if (item.owner || item.status) {
              const meta = ui.h("span", { class: "floor-task-meta" });
              if (item.owner) meta.appendChild(ui.h("span", { class: "floor-task-owner", text: item.owner }));
              if (item.status) meta.appendChild(ui.h("span", { class: "floor-task-status", text: item.status }));
              copy.appendChild(meta);
            }
            button.appendChild(copy);
            button.addEventListener("click", () => openTask(item.key));
            li.appendChild(button);
            ul.appendChild(li);
          });
          section.appendChild(ul);
        }
        el.railBody.appendChild(section);
      });
    }

    if (focusId) {
      const target = Array.from(el.railBody.querySelectorAll("[data-id]")).find((node) => node.dataset.id === focusId);
      if (target) { try { target.focus(); } catch (_) { /* ignore */ } }
    }
  }

  // Announce only when the task counts/state actually change (first render stays quiet).
  function announceRailChange(rail) {
    const key = rail.state + "|" + rail.counts.running + "|" + rail.counts.waiting + "|" + rail.counts.backlog;
    if (st.railAnnounceKey === "") {
      st.railAnnounceKey = key;
      return;
    }
    if (st.railAnnounceKey === key) return;
    st.railAnnounceKey = key;
    if (rail.state === "ready") ctx.announce("Tasks updated: " + rail.summaryAria + ".");
    else if (rail.state === "unavailable") ctx.announce("Tasks unavailable.");
  }

  // --- responsive queries --------------------------------------------------
  function setReducedFromMedia() {
    st.reducedMotion = Boolean(motionMq && motionMq.matches);
    if (st.reducedMotion && st.model && M.hasPending(st.model)) {
      st.model = M.drainStreams(st.model);
    }
  }

  function isPhone() {
    return Boolean(phoneMq && phoneMq.matches);
  }

  function currentMode() {
    if (isPhone()) return "list";
    return st.view === "list" ? "list" : "graph";
  }

  function syncViewButtons() {
    if (!el.graphBtn || !el.listBtn) return;
    const mode = currentMode();
    el.graphBtn.setAttribute("aria-pressed", mode === "graph" ? "true" : "false");
    el.listBtn.setAttribute("aria-pressed", mode === "list" ? "true" : "false");
  }

  function onMotionChange() {
    setReducedFromMedia();
    if (!st.model) return;
    if (st.reducedMotion) {
      if (M.hasPending(st.model)) st.model = M.drainStreams(st.model);
      stopAnim();
      updateLive();
      updateSheetActivity();
    } else {
      manageAnim();
    }
    manageParticles();
  }

  function onViewportChange() {
    syncViewButtons();
    if (st.model) afterUpdate({ silent: true });
  }

  function setView(view) {
    if (st.view === view) return;
    st.view = view;
    syncViewButtons();
    if (st.model) afterUpdate({ silent: true });
  }

  // --- rendering -----------------------------------------------------------
  function isStaleView() {
    return Boolean(st.model && (st.model.available === false || st.model.stale || st.fetchError));
  }

  function renderStage(vm, mode) {
    const hadFocus = el.stageHost.contains(document.activeElement);
    const focusId = hadFocus && document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.id : null;
    const focusKey = hadFocus && document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null;
    st.refs = new Map();
    el.stageHost.dataset.mode = mode;
    if (mode === "graph") {
      renderGraph(vm);
    } else {
      teardownGraphParticles();
      st.graph = null;
      ui.clear(el.stageHost);
      renderList(vm);
    }
    if (focusId) {
      const ref = st.refs.get(focusId);
      if (ref) { try { ref.button.focus(); } catch (_) { /* ignore */ } }
    } else if (focusKey) {
      const hub = el.stageHost.querySelector('.floor-hub[data-key="' + String(focusKey).replace(/"/g, "") + '"]');
      if (hub) { try { hub.focus(); } catch (_) { /* ignore */ } }
    }
  }

  function buildGraphShell() {
    const stage = ui.h("div", { class: "floor-stage" });
    const svg = ui.svgEl("svg", {
      class: "floor-graph-svg",
      role: "group",
      "aria-label": "Live agent graph",
    });
    const defs = ui.svgEl("defs");
    [["floor-arrow", "#7f9db3"], ["floor-arrow-hot", "#ffd07a"]].forEach((pair) => {
      const marker = ui.svgEl("marker", {
        id: pair[0],
        viewBox: "0 0 10 10",
        refX: "8.5",
        refY: "5",
        markerWidth: "6",
        markerHeight: "6",
        orient: "auto-start-reverse",
      });
      marker.appendChild(ui.svgEl("path", { d: "M 0 1 L 9 5 L 0 9 z", fill: pair[1] }));
      defs.appendChild(marker);
    });
    svg.appendChild(defs);
    const dotsG = ui.svgEl("g", { class: "floor-dots", "aria-hidden": "true" });
    const edgeG = ui.svgEl("g", { class: "floor-edges", "aria-hidden": "true" });
    const rosterLabel = ui.svgEl("text", { class: "floor-roster-heading", "aria-hidden": "true" });
    const nodeG = ui.svgEl("g", { class: "floor-nodes" });
    const hubG = ui.svgEl("g", { class: "floor-hubs" });
    svg.append(dotsG, edgeG, rosterLabel, nodeG, hubG);
    const quiet = ui.h("p", { class: "floor-quiet", hidden: true });
    const canvas = ui.h("canvas", { class: "floor-particles", attrs: { "aria-hidden": "true" } });
    stage.append(quiet, svg, canvas);
    el.stageHost.appendChild(stage);
    if (particleResizeObs) {
      particleResizeObs.disconnect();
      particleResizeObs = null;
    }
    if (typeof ResizeObserver === "function") {
      particleResizeObs = new ResizeObserver(() => onParticleResize());
      particleResizeObs.observe(stage);
    }
    return {
      stage, svg, dotsG, edgeG, rosterLabel, nodeG, hubG, quiet, canvas, pctx: canvas.getContext("2d"),
      particles: FP.createSystem(), pWidth: 0, pHeight: 0, dotsKey: "", edgeEls: new Map(), edges: [],
    };
  }

  function renderGraph(vm) {
    const layout = M.layoutFloor(vm);
    if (layout.empty) {
      teardownGraphParticles();
      st.graph = null;
      ui.clear(el.stageHost);
      return;
    }
    let g = st.graph;
    if (!g || !g.stage || !el.stageHost.contains(g.stage)) {
      teardownGraphParticles();
      ui.clear(el.stageHost);
      g = buildGraphShell();
      st.graph = g;
    }
    let quietText = "";
    if (!vm.live.length && !vm.context.length) {
      if (vm.resting && vm.resting.length && vm.groups.length) {
        quietText = "No one is working right now — the roster is resting below; other sessions are grouped by project.";
      } else if (vm.resting && vm.resting.length) {
        quietText = "No one is working right now — the roster is resting below.";
      } else {
        quietText = "No one is working right now — resting sessions are grouped by project.";
      }
    }
    g.quiet.textContent = quietText;
    g.quiet.hidden = !quietText;
    const viewBox = "0 0 " + layout.width + " " + layout.height;
    if (g.svg.getAttribute("viewBox") !== viewBox) g.svg.setAttribute("viewBox", viewBox);
    if (layout.rosterLabel) {
      g.rosterLabel.setAttribute("x", layout.rosterLabel.x);
      g.rosterLabel.setAttribute("y", layout.rosterLabel.y);
      g.rosterLabel.textContent = "Roster · resting";
    } else {
      g.rosterLabel.textContent = "";
    }
    const dotsKey = layout.width + "x" + layout.height;
    if (g.dotsKey !== dotsKey) {
      g.dotsKey = dotsKey;
      ui.clear(g.dotsG);
      M.fieldDots(layout.width, layout.height, 28).forEach((dot) => {
        g.dotsG.appendChild(ui.svgEl("circle", { cx: dot.x, cy: dot.y, r: dot.r, class: "floor-dot" }));
      });
    }

    // Edges are reconciled in place from the model's edgeDiff plan: untouched paths keep
    // their dash animation, only changed geometry/classes are touched.
    const nextByKey = {};
    layout.edges.forEach((edge) => { nextByKey[M.edgeKey(edge.from, edge.to)] = edge; });
    const plan = M.edgeDiff(g.edges || [], layout.edges);
    const applyEdge = (key, edge) => {
      const item = g.edgeEls.get(key);
      if (!item || !edge) return;
      if (item.d !== edge.d) {
        item.path.setAttribute("d", edge.d);
        item.d = edge.d;
      }
      const active = Boolean(edge.active);
      if (item.active !== active) {
        item.path.setAttribute("class", "floor-edge" + (active ? " is-flow" : ""));
        item.path.setAttribute("marker-end", active ? "url(#floor-arrow-hot)" : "url(#floor-arrow)");
        item.active = active;
      }
    };
    plan.created.forEach((key) => {
      const path = ui.svgEl("path", {});
      g.edgeG.appendChild(path);
      g.edgeEls.set(key, { path: path, d: null, active: null });
      applyEdge(key, nextByKey[key]);
    });
    plan.updated.forEach((key) => applyEdge(key, nextByKey[key]));
    plan.removed.forEach((key) => {
      const item = g.edgeEls.get(key);
      if (item && item.path && item.path.parentNode) item.path.parentNode.removeChild(item.path);
      g.edgeEls.delete(key);
    });
    g.edges = layout.edges;
    g.pWidth = layout.width;
    g.pHeight = layout.height;
    FP.reconcileSystem(g.particles, layout.edges, (st.model && st.model.nodes) || {});

    ui.clear(g.nodeG);
    vm.graphNodes.forEach((entry) => {
      const pos = layout.nodes[entry.node.session_id];
      if (!pos) return;
      const fo = ui.svgEl("foreignObject", { x: pos.x, y: pos.y, width: pos.width, height: pos.height });
      const built = entry.resting
        ? buildRosterButton(entry.node, { nodes: st.model.nodes })
        : buildNodeButton(entry.node, { context: entry.context, nodes: st.model.nodes });
      built.button.addEventListener("click", () => openNode(entry.node.session_id));
      st.refs.set(entry.node.session_id, built);
      fo.appendChild(built.button);
      g.nodeG.appendChild(fo);
    });

    ui.clear(g.hubG);
    layout.hubs.forEach((hubPos) => {
      const fo = ui.svgEl("foreignObject", { x: hubPos.x, y: hubPos.y, width: hubPos.width, height: hubPos.height });
      const button = buildHubButton(hubPos);
      button.addEventListener("click", () => openCluster(hubPos.key));
      fo.appendChild(button);
      g.hubG.appendChild(fo);
    });
  }

  // Quiet resting roster row (list mode + calm card): dim identity orbs with name captions.
  function buildRosterStrip(vm) {
    const nodes = (vm && Array.isArray(vm.resting)) ? vm.resting : [];
    if (!nodes.length) return null;
    const section = ui.h("section", { class: "floor-roster", attrs: { "aria-labelledby": "floor-roster-title" } });
    const head = ui.h("div", { class: "floor-roster-head" });
    head.appendChild(ui.h("h2", { id: "floor-roster-title", class: "floor-roster-title", text: "Roster" }));
    head.appendChild(ui.h("span", { class: "floor-roster-count", text: nodes.length + " resting" }));
    section.appendChild(head);
    const list = ui.h("div", { class: "floor-roster-list" });
    const allNodes = (st.model && st.model.nodes) || {};
    nodes.forEach((node) => {
      const built = buildRosterButton(node, { nodes: allNodes });
      built.button.addEventListener("click", () => openNode(node.session_id));
      st.refs.set(node.session_id, built);
      list.appendChild(built.button);
    });
    section.appendChild(list);
    return section;
  }

  function renderList(vm) {
    const list = ui.h("div", { class: "floor-list" });
    const restingRoster = (vm.resting && vm.resting.length) || 0;
    if (!vm.live.length && !vm.context.length && !vm.groups.length && !restingRoster) {
      el.stageHost.appendChild(list);
      return;
    }
    if (!vm.live.length && !vm.context.length) {
      list.appendChild(ui.h("p", {
        class: "floor-quiet",
        text: restingRoster ? "No one is working right now — the roster is resting below." : "No one is working right now.",
      }));
    }
    vm.graphNodes.forEach((entry) => {
      if (entry.resting) return;
      const built = buildNodeButton(entry.node, { context: entry.context, nodes: st.model.nodes });
      built.button.addEventListener("click", () => openNode(entry.node.session_id));
      st.refs.set(entry.node.session_id, built);
      list.appendChild(built.button);
    });
    const roster = buildRosterStrip(vm);
    if (roster) list.appendChild(roster);
    if (vm.groups.length) {
      const total = vm.groups.reduce((sum, g) => sum + g.count, 0);
      const rest = ui.h("section", { class: "floor-resting", attrs: { "aria-labelledby": "floor-resting-title" } });
      rest.appendChild(ui.h("h2", { id: "floor-resting-title", class: "floor-resting-title", text: "Resting floor · " + total + " " + plural(total, "session") }));
      const rows = ui.h("div", { class: "floor-resting-list" });
      vm.groups.forEach((group) => {
        const bucket = group.bucket === "error" || group.bucket === "unknown" ? group.bucket : "idle";
        const countText = M.bucketLabel(bucket, group.count);
        const row = ui.h("button", {
          type: "button",
          class: "floor-cluster-row",
          dataset: { key: group.key, bucket: bucket },
          attrs: {
            "aria-haspopup": "dialog",
            "aria-label": group.label + " — " + countText + "; show sessions",
          },
        });
        const orb = ui.h("span", { class: "floor-cluster-orb", attrs: { "aria-hidden": "true" } });
        orb.appendChild(ui.icon(bucket === "error" ? "alert" : "dots", 15));
        row.appendChild(orb);
        row.appendChild(ui.h("span", { class: "floor-cluster-label", text: group.label }));
        row.appendChild(ui.h("span", { class: "floor-cluster-count", text: countText }));
        row.appendChild(ui.icon("right", 15));
        row.addEventListener("click", () => openCluster(group.key));
        rows.appendChild(row);
      });
      rest.appendChild(rows);
      list.appendChild(rest);
    }
    el.stageHost.appendChild(list);
  }

  function updateRefActivity(id) {
    const ref = st.refs.get(id);
    const node = st.model && st.model.nodes[id];
    if (!ref || !node) return;
    const nodes = st.model.nodes || {};
    const card = M.cardModel(node, nodes, { nowMs: Date.now() });
    applyShuttle(ref.shuttle, card.shuttle);
    const sig = card.state + "|" + card.stateText + "|" + card.ariaLabel;
    if (ref.cardSig === sig) return;
    ref.cardSig = sig;
    if (ref.button.dataset.state !== card.state) ref.button.dataset.state = card.state;
    if (ref.orb) {
      ref.orb.dataset.state = card.state;
      ref.orb.dataset.ring = card.cue.ring;
    }
    if (ref.badge) setBadge(ref.badge, card.cue.badge);
    ref.button.setAttribute("aria-label", card.ariaLabel);
    ref.button.setAttribute("title", card.title);
  }

  function updateLive() {
    if (!st.model) return;
    st.refs.forEach((_ref, id) => updateRefActivity(id));
  }

  function updateLiveFor(ids) {
    if (!ids || !ids.length) return;
    ids.forEach((id) => updateRefActivity(id));
  }

  function updateHeader(model) {
    let status;
    if (!model) {
      status = { tone: "bad", label: st.fetchError ? "Connection problem" : "Loading…", detail: st.fetchError || "" };
    } else {
      status = M.statusSummary(model);
    }
    const sig = status.tone + "|" + status.label;
    if (st.statusSig !== sig) {
      st.statusSig = sig;
      el.statusChip.dataset.tone = status.tone;
      el.statusText.textContent = status.label;
      if (status.detail) el.statusChip.setAttribute("title", status.detail);
      else el.statusChip.removeAttribute("title");
    }
    let updated = "";
    if (model && model.generated_at) updated = "Updated " + clockTime(model.generated_at);
    if (el.updated.textContent !== updated) el.updated.textContent = updated;
  }

  function updateBanners(model) {
    const banner = model ? M.bannerModel(model) : (st.fetchError ? { kind: "error", title: "Connection problem", text: st.fetchError + " — retrying." } : null);
    if (!banner) {
      if (st.bannerSig !== "") {
        st.bannerSig = "";
        el.alertBanner.hidden = true;
        el.warnBanner.hidden = true;
      }
      return;
    }
    const sig = banner.kind + "|" + banner.title + "|" + banner.text + "|" + (banner.lastSuccess || "");
    if (st.bannerSig === sig) return;
    st.bannerSig = sig;
    const target = banner.kind === "error" ? el.alertBanner : el.warnBanner;
    const other = banner.kind === "error" ? el.warnBanner : el.alertBanner;
    other.hidden = true;
    ui.clear(target);
    target.appendChild(ui.h("strong", { text: banner.title + ": " }));
    target.appendChild(ui.h("span", { text: banner.text }));
    if (banner.lastSuccess) {
      target.appendChild(ui.h("span", { class: "floor-banner-meta", text: " Last success: " + C.fmtTime(banner.lastSuccess) }));
    }
    target.hidden = false;
  }

  function updateSummary(vm, model) {
    const pills = model ? M.summaryPills(vm, model) : [];
    const sig = model ? JSON.stringify(pills) : "";
    if (st.summarySig === sig) return;
    st.summarySig = sig;
    ui.clear(el.summary);
    if (!model) return;
    pills.forEach((pair) => {
      const pill = ui.h("span", { class: "floor-pill", dataset: { tone: pair[0] } });
      pill.appendChild(ui.h("span", { class: "floor-pill-dot", attrs: { "aria-hidden": "true" } }));
      pill.appendChild(ui.h("span", { text: pair[1] }));
      el.summary.appendChild(pill);
    });
  }

  function restingSignature(resting) {
    return (resting || []).map((n) => {
      const ctx = M.nodeContext(n);
      return [
        n.session_id, n.name, n.role, n.title, n.state, n.colour, n.icon, ctx.project, ctx.line,
        n.timestamps ? n.timestamps.updated_ms : 0, n.parent_id || "",
      ].join(":");
    }).join(",");
  }

  function afterUpdate(opts) {
    const options = opts || {};
    if (!st.model) {
      updateHeader(null);
      updateBanners(null);
      return;
    }
    el.loading.hidden = true;
    el.content.hidden = false;
    const effective = st.fetchError ? Object.assign({}, st.model, { fetchError: st.fetchError }) : st.model;
    const stale = Boolean(effective.available === false || effective.stale || effective.fetchError);
    root.dataset.available = effective.available === false ? "0" : "1";
    root.dataset.stale = stale ? "true" : "false";
    const mode = currentMode();
    const vm = M.visualModel(st.model);
    const emptyModel = M.floorEmptyModel(effective, vm);
    const calm = emptyModel.calm;
    const calmSig = "calm|" + emptyModel.total + "|" + emptyModel.errors + "|" + emptyModel.unknown + "|" + emptyModel.idle + "|" + (emptyModel.quota ? 1 : 0) + "|" + restingSignature(vm.resting);
    const sig = (calm ? calmSig : M.structureSignature(st.model, mode, vm)) + (stale ? "|stale" : "|fresh");
    if (sig !== st.sig) {
      st.sig = sig;
      if (calm) renderCalm(emptyModel, vm);
      else renderStage(vm, mode);
    } else if (!calm) {
      updateLive();
    }
    const hideToggle = calm || Boolean(effective.fetchError) || effective.available === false || effective.status === "unavailable";
    if (el.viewSeg) el.viewSeg.dataset.hidden = hideToggle ? "true" : "false";
    updateHeader(effective);
    updateBanners(effective);
    updateSummary(vm, effective);
    updateRail();
    updateSheet();
    updateEmpty(effective, vm, emptyModel);
    if (st.model.generated_at) ctx.setAsOf(st.model.generated_at);
    announceChanges(effective, options, emptyModel);
    manageAnim();
    manageParticles();
  }

  function renderCalm(empty, vm) {
    teardownGraphParticles();
    st.graph = null;
    st.refs = new Map();
    el.stageHost.dataset.mode = "calm";
    ui.clear(el.stageHost);
    const view = ui.h("div", { class: "floor-calm-view" });
    const section = ui.h("section", { class: "floor-calm", attrs: { "aria-labelledby": "floor-calm-title" } });
    const orb = ui.h("span", { class: "floor-calm-orb", attrs: { "aria-hidden": "true" } });
    orb.appendChild(ui.icon("pause", 18));
    section.appendChild(orb);
    const copy = ui.h("div", { class: "floor-calm-copy", attrs: { role: "status", "aria-live": "polite" } });
    copy.appendChild(ui.h("h2", { id: "floor-calm-title", class: "floor-calm-title", text: empty.title }));
    copy.appendChild(ui.h("p", { class: "floor-calm-sub", text: empty.subline }));
    if (empty.quotaLine) {
      const quota = ui.h("p", { class: "floor-calm-quota" });
      quota.appendChild(ui.icon("alert", 13));
      quota.appendChild(ui.h("span", { text: empty.quotaLine }));
      copy.appendChild(quota);
    }
    section.appendChild(copy);
    if (empty.countsLine) {
      const foot = ui.h("div", { class: "floor-calm-foot" });
      foot.appendChild(ui.h("span", { class: "floor-calm-counts", text: empty.countsLine }));
      if (empty.total > 0) {
        const restingBtn = ui.h("button", {
          type: "button",
          class: "floor-calm-link",
          dataset: { id: "calm-resting" },
          text: "View resting sessions",
        });
        restingBtn.addEventListener("click", () => openResting());
        foot.appendChild(restingBtn);
      }
      section.appendChild(foot);
    }
    view.appendChild(section);
    // Roster resting orbs stay visible under the calm card (Chief is always on the floor).
    const roster = buildRosterStrip(vm);
    if (roster) view.appendChild(roster);
    el.stageHost.appendChild(view);
    el.empty.hidden = true;
  }

  // Polite live-region updates only when something genuinely changed (never on every 1 s poll).
  function announceChanges(effective, options, emptyModel) {
    if (options.silent) return;
    const status = M.statusSummary(effective);
    const transitions = (st.model.transitions || []).map((t) => t.type + ":" + t.id + ":" + t.to).join(",");
    const calmKey = emptyModel && emptyModel.calm
      ? "calm|" + emptyModel.total + "|" + emptyModel.errors + "|" + (emptyModel.quota ? 1 : 0)
      : "";
    const key = (calmKey || (status.tone + "|" + status.label + "|" + transitions + "|" + (st.model.recovered ? "1" : "0")));
    if (key === st.announceKey) return;
    st.announceKey = key;
    // Calm state announces through its own role="status" card copy (single path; no duplicate).
    if (calmKey) return;
    const text = M.describeTransitions(st.model);
    if (text) ctx.announce(text);
    else if (options.initial && status.tone !== "ok") {
      ctx.announce(status.label + " — " + (status.detail || "OpenCode API"));
    }
  }

  function updateEmpty(model, vm, emptyModel) {
    const total = Object.keys(st.model.nodes).length;
    if (emptyModel && emptyModel.calm) {
      el.empty.hidden = true;
      return;
    }
    if (total > 0) {
      el.empty.hidden = true;
      return;
    }
    el.empty.hidden = false;
    ui.clear(el.empty);
    const unavailable = model && (model.available === false || model.status === "unavailable");
    el.empty.appendChild(ui.emptyState({
      title: unavailable ? "No sessions to show" : "The floor is quiet",
      text: unavailable
        ? "OpenCode API hasn't answered yet, so there are no sessions to show."
        : "No sessions in the last 24 hours. New work will appear here as OpenCode reports it.",
      action: unavailable ? ui.button({ label: "Try again", kind: "secondary", onClick: () => retryInitial() }) : null,
    }));
    el.stageHost.dataset.mode = "empty";
  }

  function renderInitialError(message) {
    el.loading.hidden = true;
    el.content.hidden = false;
    el.empty.hidden = true;
    root.dataset.available = "0";
    root.dataset.stale = "true";
    if (el.viewSeg) el.viewSeg.dataset.hidden = "true";
    teardownGraphParticles();
    st.graph = null;
    ui.clear(el.stageHost);
    el.stageHost.dataset.mode = "error";
    el.stageHost.appendChild(ui.errorState({
      title: "Can't reach the Floor",
      text: message || "The Floor endpoint didn't respond.",
      retryLabel: "Try again",
      onRetry: () => retryInitial(),
    }));
    updateHeader(null);
    updateBanners(null);
    updateRail();
    ui.clear(el.summary);
    st.summarySig = "";
    st.sig = "";
  }

  // --- animations ----------------------------------------------------------
  function manageAnim() {
    if (!st.model) { stopAnim(); return; }
    if (st.reducedMotion) {
      if (M.hasPending(st.model)) {
        st.model = M.drainStreams(st.model);
        updateLive();
        updateSheetActivity();
      }
      stopAnim();
      return;
    }
    if (M.hasPending(st.model)) startAnim();
    else stopAnim();
  }

  function startAnim() {
    if (animTimer || !active) return;
    animTimer = window.setInterval(animStep, ANIM_MS);
  }

  function stopAnim() {
    if (animTimer) {
      window.clearInterval(animTimer);
      animTimer = null;
    }
  }

  function animStep() {
    if (!active || !st.model || st.reducedMotion || document.hidden) return;
    const res = M.tickStreams(st.model, nowMs(), { wordMs: WORD_MS, holdMs: HOLD_MS });
    if (res.changedIds.length) {
      st.model = res.state;
      updateLiveFor(res.changedIds);
      updateSheetActivity();
    }
    if (!M.hasPending(st.model)) stopAnim();
  }

  // --- particle overlay (graph only) --------------------------------------
  function isStaleModel() {
    return Boolean(st.model && (st.model.available === false || st.model.stale || st.fetchError));
  }

  function syncParticleCanvas(g) {
    if (!g || !g.canvas) return false;
    const cw = g.canvas.clientWidth;
    const ch = g.canvas.clientHeight;
    if (!cw || !ch) return false;
    const rawDpr = Number(window.devicePixelRatio) || 1;
    const dpr = Math.max(1, Math.min(PARTICLE_MAX_DPR, rawDpr));
    const w = Math.max(1, Math.round(cw * dpr));
    const h = Math.max(1, Math.round(ch * dpr));
    if (g.canvas.width !== w) g.canvas.width = w;
    if (g.canvas.height !== h) g.canvas.height = h;
    return true;
  }

  function clearParticleCanvas(g) {
    if (!g || !g.canvas || !g.pctx) return;
    const ctx = g.pctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, g.canvas.width, g.canvas.height);
  }

  function drawParticles(g, animate) {
    const canvas = g && g.canvas;
    const ctx = g && g.pctx;
    if (!canvas || !ctx) return;
    if (!syncParticleCanvas(g)) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!g.pWidth || !g.pHeight) return;
    ctx.setTransform(canvas.width / g.pWidth, 0, 0, canvas.height / g.pHeight, 0, 0);
    const system = g.particles;
    if (!system || !system.list.length) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      return;
    }
    if (animate) drawMovingParticles(ctx, system);
    else drawStaticParticleDots(ctx, system);
  }

  function stopParticleLoop() {
    if (particleRaf !== null) {
      window.cancelAnimationFrame(particleRaf);
      particleRaf = null;
    }
    particleGraph = null;
    particleLast = 0;
  }

  function startParticleLoop(g) {
    particleGraph = g;
    particleLast = 0;
    const step = (now) => {
      particleRaf = null;
      if (particleGraph !== g || !active || document.hidden || st.reducedMotion || isStaleModel() || st.graph !== g) return;
      if (!g.particles || !g.particles.list.length) {
        clearParticleCanvas(g);
        return;
      }
      const dt = particleLast ? now - particleLast : 0;
      particleLast = now;
      if (dt > 0) FP.advanceSystem(g.particles, dt);
      drawParticles(g, true);
      particleRaf = window.requestAnimationFrame(step);
    };
    particleRaf = window.requestAnimationFrame(step);
  }

  function manageParticles() {
    const g = st.graph;
    const reduceOrStale = st.reducedMotion || isStaleModel();
    const hasCanvas = Boolean(active && g && g.canvas && g.pctx && !document.hidden);
    if (!hasCanvas) {
      stopParticleLoop();
      if (active && g && g.canvas && g.pctx && (!g.particles || !g.particles.list.length)) clearParticleCanvas(g);
      return;
    }
    if (!g.particles || !g.particles.list.length) {
      stopParticleLoop();
      clearParticleCanvas(g);
      return;
    }
    if (reduceOrStale) {
      stopParticleLoop();
      drawParticles(g, false);
      return;
    }
    if (particleRaf !== null && particleGraph === g) return;
    stopParticleLoop();
    startParticleLoop(g);
  }

  function onParticleResize() {
    const g = st.graph;
    if (!g || !g.canvas || !g.pctx) return;
    if (particleRaf !== null) {
      syncParticleCanvas(g);
      return;
    }
    if (active && !document.hidden && g.particles && g.particles.list.length && (st.reducedMotion || isStaleModel())) {
      drawParticles(g, false);
    } else if (!g.particles || !g.particles.list.length) {
      clearParticleCanvas(g);
    }
  }

  function teardownGraphParticles() {
    stopParticleLoop();
    if (particleResizeObs) {
      particleResizeObs.disconnect();
      particleResizeObs = null;
    }
    const g = st.graph;
    if (g) {
      if (g.particles) g.particles = FP.createSystem();
      clearParticleCanvas(g);
    }
  }

  // --- sheet (detail / cluster) -------------------------------------------
  function onSheetKey(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeSheet();
      return;
    }
    if (e.key === "Tab") {
      const focusables = Array.from(el.sheet.querySelectorAll("button:not([disabled])")).filter((node) => !node.hidden);
      if (!focusables.length) return;
      const idx = focusables.indexOf(document.activeElement);
      if (e.shiftKey && idx <= 0) { e.preventDefault(); focusables[focusables.length - 1].focus(); }
      else if (!e.shiftKey && idx === focusables.length - 1) { e.preventDefault(); focusables[0].focus(); }
    }
  }

  function focusSheet() {
    window.setTimeout(() => {
      try { el.sheetClose.focus(); } catch (_) { /* ignore */ }
    }, 30);
  }

  function openSheet() {
    el.sheetBackdrop.hidden = false;
    document.addEventListener("keydown", onSheetKey);
    focusSheet();
  }

  function focusedKey() {
    const active = document.activeElement;
    return M.focusKeyFromDataset(active && active.dataset ? active.dataset : null);
  }

  // Resolve the opening control by id after any re-render (pods/hubs/calm link/task rows may
  // be new nodes; the rail lives outside the stage, so search the whole panel root).
  function resolveFocusTarget(id) {
    if (!id || !root) return null;
    const ref = st.refs.get(id);
    if (ref && ref.button) return ref.button;
    const byId = Array.from(root.querySelectorAll("[data-id]")).find((node) => node.dataset.id === id);
    if (byId) return byId;
    const hubs = Array.from(root.querySelectorAll(".floor-hub[data-key]"));
    return hubs.find((node) => node.dataset.key === id) || null;
  }

  function closeSheet() {
    if (el.sheetBackdrop.hidden) return;
    el.sheetBackdrop.hidden = true;
    document.removeEventListener("keydown", onSheetKey);
    st.selected = null;
    st.sheetSig = "";
    st.sheetActivity = null;
    const id = st.lastFocusId;
    st.lastFocusId = "";
    const target = resolveFocusTarget(id);
    if (target && target.focus) { try { target.focus(); } catch (_) { /* ignore */ } }
  }

  function openNode(id) {
    if (!st.model || !st.model.nodes[id]) return;
    const alreadyOpen = !el.sheetBackdrop.hidden;
    if (!alreadyOpen) st.lastFocusId = focusedKey();
    st.selected = { type: "node", id: id };
    st.sheetSig = "";
    renderSheet();
    if (alreadyOpen) focusSheet();
    else openSheet();
  }

  function openCluster(key) {
    const vm = M.visualModel(st.model);
    const group = vm.groups.find((g) => g.key === key);
    if (!group) return;
    const alreadyOpen = !el.sheetBackdrop.hidden;
    if (!alreadyOpen) st.lastFocusId = focusedKey();
    st.selected = { type: "cluster", key: key };
    st.sheetSig = "";
    renderSheet();
    if (alreadyOpen) focusSheet();
    else openSheet();
  }

  function openResting() {
    if (!st.model) return;
    const alreadyOpen = !el.sheetBackdrop.hidden;
    if (!alreadyOpen) st.lastFocusId = focusedKey();
    st.selected = { type: "resting" };
    st.sheetSig = "";
    renderSheet();
    if (alreadyOpen) focusSheet();
    else openSheet();
  }

  function openTask(key) {
    const item = T.findTaskItem(currentRailModel(), key);
    if (!item) return;
    const alreadyOpen = !el.sheetBackdrop.hidden;
    if (!alreadyOpen) st.lastFocusId = focusedKey();
    st.selected = { type: "task", key: item.key };
    st.sheetSig = "";
    renderSheet();
    if (alreadyOpen) focusSheet();
    else openSheet();
  }

  function addKvRow(dl, label, value, note) {
    if (value === null || value === undefined || value === "") return;
    dl.appendChild(ui.h("dt", { text: label }));
    const dd = ui.h("dd", { text: String(value) });
    if (note) dd.appendChild(ui.h("span", { class: "floor-kv-note", text: " · " + note }));
    dl.appendChild(dd);
  }

  function nodeSheetSig(node) {
    const loc = node.location || {};
    const proj = loc.project || {};
    const nodes = (st.model && st.model.nodes) || {};
    const pstate = M.presentationState(node, nodes);
    const wait = pstate === "waiting" ? M.waitingInfo(node, nodes) : null;
    return JSON.stringify([
      node.session_id, node.name, node.role, node.title, node.state, pstate, node.active, node.outcome,
      node.roster ? 1 : 0, node.icon, node.colour,
      node.activity ? node.activity.kind : null, node.activity_error, node.activity_skipped,
      node.parent_id, loc.directory, proj.label, node.timestamps ? node.timestamps.updated_at : null,
      node.timestamps ? node.timestamps.updated_ms : null,
      node.listed,
      node.project ? [node.project.id, node.project.label, node.project.matched, node.project.source] : null,
      node.task ? [node.task.id, node.task.title, node.task.status, node.task.source] : null,
      wait ? [wait.count, wait.names, wait.label] : null,
    ]);
  }

  function renderSheet() {
    if (!st.selected || !st.model) {
      el.sheetBackdrop.hidden = true;
      return;
    }
    if (st.selected.type === "node") {
      const node = st.model.nodes[st.selected.id];
      if (!node) {
        closeSheet();
        return;
      }
      const sig = "node|" + nodeSheetSig(node);
      if (st.sheetSig === sig) return;
      st.sheetSig = sig;
      renderNodeSheet(node);
    } else if (st.selected.type === "cluster") {
      const vm = M.visualModel(st.model);
      const group = vm.groups.find((g) => g.key === st.selected.key);
      if (!group) {
        closeSheet();
        return;
      }
      const nodes = (st.model && st.model.nodes) || {};
      const sig = "cluster|" + group.key + "|" + group.nodes.map((n) => {
        const ctx = M.nodeContext(n);
        return [n.session_id, n.state, M.presentationState(n, nodes), ctx.project, ctx.line].join(":");
      }).join(",");
      if (st.sheetSig === sig) return;
      st.sheetSig = sig;
      renderClusterSheet(group);
    } else if (st.selected.type === "resting") {
      const vm = M.visualModel(st.model);
      const resting = vm.resting || [];
      if (!vm.groups.length && !resting.length) {
        closeSheet();
        return;
      }
      const sig = "resting|" + resting.map((n) => [n.session_id, n.state, n.name, n.title].join(":")).join(",") +
        "|" + vm.groups.map((g) => g.key + ":" + g.count).join(",");
      if (st.sheetSig === sig) return;
      st.sheetSig = sig;
      renderRestingSheet(vm.groups, resting);
    } else if (st.selected.type === "task") {
      const item = T.findTaskItem(currentRailModel(), st.selected.key);
      if (!item) {
        closeSheet();
        return;
      }
      const sig = "task|" + item.key + "|" + JSON.stringify([
        item.title, item.status, item.owner, item.projects, item.section, item.taskFileHint,
      ]);
      if (st.sheetSig === sig) return;
      st.sheetSig = sig;
      renderTaskSheet(item);
    }
  }

  function renderTaskSheet(item) {
    const sheet = T.taskSheetModel(item);
    if (!sheet) return;
    el.sheetTitle.textContent = sheet.title;
    ui.clear(el.sheetBody);
    st.sheetActivity = null;

    const ident = ui.h("div", { class: "floor-sheet-ident floor-task-sheet-ident" });
    const badge = ui.h("span", { class: "floor-task-badge", dataset: { group: sheet.group } });
    badge.appendChild(ui.h("span", { class: "floor-task-mark", dataset: { group: sheet.group }, attrs: { "aria-hidden": "true" } }));
    badge.appendChild(ui.h("span", { class: "floor-task-badge-label", text: sheet.groupLabel }));
    ident.appendChild(badge);
    ident.appendChild(ui.h("span", { class: "floor-task-id floor-task-sheet-id", text: sheet.idText }));
    el.sheetBody.appendChild(ident);

    const statusBox = ui.h("div", { class: "floor-sheet-task-box" });
    statusBox.appendChild(ui.h("p", { class: "floor-sheet-label", text: "Status" }));
    statusBox.appendChild(ui.h("p", { class: "floor-sheet-task-status", text: sheet.status || "No status given" }));
    el.sheetBody.appendChild(statusBox);

    const dl = ui.h("dl", { class: "floor-sheet-kv" });
    addKvRow(dl, "Task id", sheet.idText);
    addKvRow(dl, "Projects", sheet.projectsText || "Not set");
    addKvRow(dl, "Owner", sheet.owner || "—");
    addKvRow(dl, "Ledger", sheet.sectionNote);
    if (sheet.taskFileHint) addKvRow(dl, "Task file", sheet.taskFileHint, sheet.taskFileNote);
    el.sheetBody.appendChild(dl);
    el.sheetBody.appendChild(ui.h("p", { class: "floor-sheet-note", text: sheet.fileNote }));
  }

  function renderRestingSheet(groups, resting) {
    el.sheetTitle.textContent = "Resting sessions";
    ui.clear(el.sheetBody);
    st.sheetActivity = null;
    const rosterNodes = Array.isArray(resting) ? resting : [];
    const groupedTotal = groups.reduce((sum, g) => sum + g.count, 0);
    const total = groupedTotal + rosterNodes.length;
    const noteText = rosterNodes.length
      ? "Nothing is running right now. " + total + " resting " + plural(total, "session") +
        " — roster reps shown individually, other sessions grouped by project and state."
      : "Nothing is running right now. " + total + " resting " + plural(total, "session") + " grouped by project and state.";
    el.sheetBody.appendChild(ui.h("p", { class: "floor-sheet-note", text: noteText }));
    const allNodes = (st.model && st.model.nodes) || {};
    if (rosterNodes.length) {
      el.sheetBody.appendChild(ui.h("h3", { class: "floor-sheet-subhead", text: "Roster" }));
      const rosterList = ui.h("div", { class: "floor-cluster-list" });
      rosterNodes.forEach((node) => {
        const ctx = M.nodeContext(node);
        const pstate = M.presentationState(node, allNodes);
        const item = ui.h("button", {
          type: "button",
          class: "floor-cluster-item",
          dataset: { id: node.session_id, roster: "resting" },
          attrs: { "aria-haspopup": "dialog", "aria-label": M.cardAriaLabel(node, allNodes, { nowMs: Date.now() }) },
        });
        const orb = ui.h("span", {
          class: "floor-orb floor-cluster-item-orb",
          dataset: { colour: M.colourKey(node.colour), state: pstate, ring: "hollow" },
          attrs: { "aria-hidden": "true" },
        });
        orb.appendChild(ui.icon(roleIcon(node), 16));
        item.appendChild(orb);
        const copy = ui.h("span", { class: "floor-cluster-item-copy" });
        const role = M.nodeRole(node);
        const name = M.nodeName(node);
        copy.appendChild(ui.h("strong", { text: name + (role && role !== name ? " — " + role : "") }));
        const titleText = ctx.kind === "task" ? ctx.line : (ctx.title || M.sessionLabel(node));
        copy.appendChild(ui.h("span", { class: "floor-cluster-item-title", text: titleText }));
        const metaBits = [];
        if (ctx.project) metaBits.push(ctx.project);
        metaBits.push(pstate === "resting" ? "resting" : M.stateLabel(node.state));
        const seenMs = M.lastSeenMs(node);
        if (seenMs !== null) metaBits.push("last seen " + C.fmtRel(seenMs));
        copy.appendChild(ui.h("span", { class: "floor-cluster-item-meta", text: metaBits.join(" · ") }));
        item.appendChild(copy);
        item.appendChild(ui.icon("right", 14));
        item.addEventListener("click", () => openNode(node.session_id));
        rosterList.appendChild(item);
      });
      el.sheetBody.appendChild(rosterList);
    }
    if (groups.length) {
      if (rosterNodes.length) el.sheetBody.appendChild(ui.h("h3", { class: "floor-sheet-subhead", text: "Grouped by project" }));
      const list = ui.h("div", { class: "floor-cluster-list" });
      groups.forEach((group) => {
        const bucket = group.bucket === "error" || group.bucket === "unknown" ? group.bucket : "idle";
        const countText = M.bucketLabel(bucket, group.count);
        const row = ui.h("button", {
          type: "button",
          class: "floor-cluster-item",
          dataset: { id: "group:" + group.key, key: group.key, bucket: bucket },
          attrs: { "aria-haspopup": "dialog", "aria-label": group.label + " — " + countText + "; show sessions" },
        });
        const orb = ui.h("span", {
          class: "floor-orb floor-cluster-item-orb",
          dataset: { colour: "stone", state: bucket === "error" ? "error" : bucket === "unknown" ? "unknown" : "idle", ring: bucket === "error" ? "solid" : "dashed" },
          attrs: { "aria-hidden": "true" },
        });
        orb.appendChild(ui.icon(bucket === "error" ? "alert" : "dots", 15));
        row.appendChild(orb);
        const copy = ui.h("span", { class: "floor-cluster-item-copy" });
        copy.appendChild(ui.h("strong", { text: group.label }));
        copy.appendChild(ui.h("span", { class: "floor-cluster-item-meta", text: countText }));
        row.appendChild(copy);
        row.appendChild(ui.icon("right", 15));
        row.addEventListener("click", () => openCluster(group.key));
        list.appendChild(row);
      });
      el.sheetBody.appendChild(list);
    }
  }

  function renderNodeSheet(node) {
    const name = M.nodeName(node);
    const role = M.nodeRole(node);
    const nodes = (st.model && st.model.nodes) || {};
    const ctx = M.nodeContext(node);
    const pstate = M.presentationState(node, nodes);
    const winfo = M.waitingInfo(node, nodes);
    const restingText = pstate === "resting"
      ? "resting" + (node.state && node.state !== "idle" ? " · " + M.stateLabel(node.state) : "")
      : "";
    const stateText = pstate === "waiting"
      ? (winfo.label || "waiting")
      : pstate === "resting"
        ? restingText
        : M.stateLabel(node.state) + (node.active ? " · active" : "");
    el.sheetTitle.textContent = M.sessionLabel(node);
    ui.clear(el.sheetBody);

    const ident = ui.h("div", { class: "floor-sheet-ident" });
    const cue = M.stateCue(pstate);
    const orb = ui.h("span", {
      class: "floor-orb floor-sheet-orb",
      dataset: { colour: M.colourKey(node.colour), state: pstate, ring: cue.ring },
      attrs: { "aria-hidden": "true" },
    });
    orb.appendChild(ui.icon(roleIcon(node), 20));
    const sheetBadge = ui.h("span", { class: "floor-orb-badge", attrs: { "aria-hidden": "true" } });
    setBadge(sheetBadge, cue.badge);
    orb.appendChild(sheetBadge);
    ident.appendChild(orb);
    const identCopy = ui.h("div", { class: "floor-sheet-ident-copy" });
    identCopy.appendChild(ui.h("p", { class: "floor-sheet-name", text: name + (role && role !== name ? " — " + role : "") }));
    if (ctx.project) identCopy.appendChild(ui.h("p", { class: "floor-sheet-sub", text: ctx.project }));
    if (node.roster === true) {
      const seenMs = M.lastSeenMs(node);
      const seenBits = [];
      if (seenMs !== null) {
        seenBits.push(C.fmtRel(seenMs));
        seenBits.push(C.fmtTime(seenMs));
      }
      identCopy.appendChild(ui.h("p", {
        class: "floor-sheet-sub floor-sheet-roster",
        text: "roster · last seen " + (seenBits.length ? seenBits.join(" · ") : "unknown"),
      }));
    }
    const stateChip = ui.h("span", { class: "floor-state floor-sheet-state", dataset: { state: pstate } });
    stateChip.appendChild(ui.h("span", { class: "floor-state-dot", attrs: { "aria-hidden": "true" } }));
    stateChip.appendChild(ui.h("span", { text: stateText }));
    identCopy.appendChild(stateChip);
    ident.appendChild(identCopy);
    el.sheetBody.appendChild(ident);

    const taskBox = ui.h("div", { class: "floor-sheet-task-box" });
    taskBox.appendChild(ui.h("p", { class: "floor-sheet-label", text: "Task" }));
    if (ctx.kind === "task") {
      const taskHead = ui.h("p", { class: "floor-sheet-task-head" });
      taskHead.appendChild(ui.h("span", { class: "floor-task-id", text: ctx.taskId || "Task" }));
      if (ctx.taskNote) taskHead.appendChild(ui.h("span", { class: "floor-sheet-source", text: ctx.taskNote }));
      taskBox.appendChild(taskHead);
      if (ctx.taskTitle && !ctx.taskTitleDup) {
        taskBox.appendChild(ui.h("p", { class: "floor-sheet-task-title", text: ctx.taskTitle }));
      }
      if (ctx.taskStatus) taskBox.appendChild(ui.h("p", { class: "floor-sheet-task-status", text: ctx.taskStatus }));
    } else {
      taskBox.appendChild(ui.h("p", { class: "floor-sheet-task-title is-fallback", text: ctx.title || "Untitled session" }));
      taskBox.appendChild(ui.h("p", { class: "floor-sheet-note", text: "No task linked — showing the session title." }));
    }
    el.sheetBody.appendChild(taskBox);

    const actBox = ui.h("div", { class: "floor-sheet-activity-box" });
    const actLabel = node.state === "working" ? "Current activity" : "Last activity";
    actBox.appendChild(ui.h("p", { class: "floor-sheet-label", text: actLabel }));
    const refs = activityParts(160);
    refs.wrap.classList.add("floor-sheet-activity");
    actBox.appendChild(refs.wrap);
    if (node.activity && node.activity.kind === "tool") {
      const tbits = ["tool: " + (node.activity.tool || "tool")];
      if (node.activity.tool_status) tbits.push(node.activity.tool_status);
      actBox.appendChild(ui.h("p", { class: "floor-sheet-tool", text: tbits.join(" · ") }));
    }
    if (node.activity_error) {
      actBox.appendChild(ui.h("p", { class: "floor-sheet-note is-error", text: "Activity unavailable: " + node.activity_error }));
    } else if (node.activity_skipped) {
      actBox.appendChild(ui.h("p", { class: "floor-sheet-note", text: "Activity was not fetched for this session during the last refresh." }));
    }
    el.sheetBody.appendChild(actBox);
    st.sheetActivity = refs;
    applyActivity(refs, withStale(M.activityView(node), isStaleView()));

    const dl = ui.h("dl", { class: "floor-sheet-kv" });
    const loc = node.location || {};
    addKvRow(dl, "Role", role || "—");
    addKvRow(dl, "Project", ctx.project || "Not resolved", ctx.project ? ctx.projectNote : "");
    if (loc.directory) addKvRow(dl, "Directory", loc.directory);
    addKvRow(dl, "Roster", node.roster === true ? "core agent" : "");
    addKvRow(dl, "State", pstate === "waiting"
      ? (winfo.label || "waiting")
      : pstate === "resting"
        ? restingText
        : M.stateLabel(node.state));
    if (node.roster === true) {
      const seenMs = M.lastSeenMs(node);
      if (seenMs !== null) addKvRow(dl, "Last seen", C.fmtRel(seenMs) + " · " + C.fmtTime(seenMs));
    }
    if (pstate === "waiting" && winfo.names.length) addKvRow(dl, "Waiting on", winfo.names.join(", "));
    addKvRow(dl, "Outcome", node.outcome || "—");
    if (node.parent_id) addKvRow(dl, "Parent session", node.parent_id);
    if (node.activity && node.activity.at) addKvRow(dl, "Activity at", C.fmtTime(node.activity.at));
    addKvRow(dl, "Created", C.fmtTime(node.timestamps && node.timestamps.created_at));
    addKvRow(dl, "Updated", C.fmtTime(node.timestamps && node.timestamps.updated_at));
    addKvRow(dl, "Busy since", node.timestamps && node.timestamps.busy_at ? C.fmtTime(node.timestamps.busy_at) : "");
    addKvRow(dl, "Idle since", node.timestamps && node.timestamps.idle_at ? C.fmtTime(node.timestamps.idle_at) : "");
    if (node.listed === false) addKvRow(dl, "Listed", "not in the session list (active session merged directly)");
    const matchNote = M.projectMatchNote(node);
    if (matchNote) addKvRow(dl, "Project match", matchNote);
    addKvRow(dl, "Session id", node.session_id);
    el.sheetBody.appendChild(dl);
  }

  function renderClusterSheet(group) {
    const bucket = group.bucket === "error" || group.bucket === "unknown" ? group.bucket : "idle";
    el.sheetTitle.textContent = group.label + " — " + M.bucketLabel(bucket, group.count);
    ui.clear(el.sheetBody);
    st.sheetActivity = null;
    const noteText = bucket === "unknown"
      ? "State could not be verified for these sessions (active-session source unavailable)."
      : bucket === "error"
        ? "These sessions ended with an error (failed, interrupted or cancelled) and are not active right now."
        : "These sessions are not active right now. Select one for its details and last activity.";
    const note = ui.h("p", { class: "floor-sheet-note", text: noteText });
    el.sheetBody.appendChild(note);
    const list = ui.h("div", { class: "floor-cluster-list" });
    const nodes = (st.model && st.model.nodes) || {};
    group.nodes.forEach((node) => {
      const ctx = M.nodeContext(node);
      const pstate = M.presentationState(node, nodes);
      const item = ui.h("button", { type: "button", class: "floor-cluster-item", dataset: { id: node.session_id } });
      const orb = ui.h("span", {
        class: "floor-orb floor-cluster-item-orb",
        dataset: { colour: M.colourKey(node.colour), state: pstate },
        attrs: { "aria-hidden": "true" },
      });
      orb.appendChild(ui.icon(roleIcon(node), 16));
      item.appendChild(orb);
      const copy = ui.h("span", { class: "floor-cluster-item-copy" });
      copy.appendChild(ui.h("strong", { text: M.nodeName(node) + (M.nodeRole(node) && M.nodeRole(node) !== M.nodeName(node) ? " — " + M.nodeRole(node) : "") }));
      const titleText = ctx.kind === "task" ? ctx.line : (ctx.title || M.sessionLabel(node));
      copy.appendChild(ui.h("span", { class: "floor-cluster-item-title", text: titleText }));
      const when = node.timestamps && node.timestamps.updated_at ? C.fmtRel(node.timestamps.updated_at) : "";
      const metaBits = [];
      if (ctx.project) metaBits.push(ctx.project);
      metaBits.push(pstate === "waiting" ? (M.waitingLabel(node, nodes) || "waiting") : M.stateLabel(node.state));
      if (when) metaBits.push(when);
      copy.appendChild(ui.h("span", { class: "floor-cluster-item-meta", text: metaBits.join(" · ") }));
      item.appendChild(copy);
      item.appendChild(ui.icon("right", 14));
      item.addEventListener("click", () => openNode(node.session_id));
      list.appendChild(item);
    });
    el.sheetBody.appendChild(list);
  }

  function updateSheetActivity() {
    if (!st.sheetActivity || !st.selected || st.selected.type !== "node" || !st.model) return;
    const node = st.model.nodes[st.selected.id];
    if (!node) return;
    applyActivity(st.sheetActivity, withStale(M.activityView(node), isStaleView()));
  }

  function updateSheet() {
    if (!st.selected) return;
    if (st.selected.type === "node") {
      const node = st.model && st.model.nodes[st.selected.id];
      if (!node) {
        closeSheet();
        return;
      }
      renderSheet();
      updateSheetActivity();
    } else {
      renderSheet();
    }
  }

  // --- data loading --------------------------------------------------------
  function retryInitial() {
    st.fetchError = null;
    st.loadError = null;
    el.loading.hidden = false;
    el.content.hidden = true;
    ui.clear(el.stageHost);
    updateHeader(null);
    loadSnapshot({ initial: true }).then(() => {
      if (st.model) {
        active = true;
        scheduleFeed(300);
      }
    });
  }

  async function loadSnapshot(opts) {
    const options = opts || {};
    try {
      const snap = await ui.api.get("/api/plugins/floor");
      st.fetchError = null;
      st.loadError = null;
      st.model = M.applySnapshot(st.model, snap, {
        nowMs: nowMs(),
        immediate: st.reducedMotion,
        wordMs: WORD_MS,
        holdMs: HOLD_MS,
      });
      st.lastSnapshotAt = Date.now();
      if (snap && snap.poll && snap.poll.interval_ms) st.intervalMs = clampInterval(snap.poll.interval_ms);
      st.ready = true;
      el.loading.hidden = true;
      afterUpdate({ initial: Boolean(options.initial) && !st.initialDone, silent: Boolean(options.periodic) });
      st.initialDone = true;
    } catch (err) {
      handleFetchError(err);
    }
  }

  function handleFetchError(err) {
    const msg = (err && err.message) || "Request failed";
    const first = !st.fetchError;
    st.fetchError = msg;
    if (!st.model) {
      st.loadError = msg;
      renderInitialError(msg);
      return;
    }
    afterUpdate({ silent: true });
    if (first) {
      const text = "Could not refresh the Floor — " + msg;
      ctx.announce(text);
    }
  }

  async function runPoll() {
    feedTimer = null;
    if (!active) return;
    if (document.hidden) {
      scheduleFeed();
      return;
    }
    if (!st.model) {
      await loadSnapshot({});
      scheduleFeed();
      return;
    }
    if (st.model.revision === null || st.model.revision === undefined) {
      await loadSnapshot({ periodic: true });
      scheduleFeed();
      return;
    }
    try {
      const feed = await ui.api.get("/api/plugins/floor/feed?since=" + encodeURIComponent(String(st.model.revision)));
      const wasUnavailable = st.model.available === false || st.model.status === "unavailable";
      st.fetchError = null;
      if (feed && feed.reset) {
        await loadSnapshot({ periodic: true });
      } else {
        st.model = M.applyFeed(st.model, feed, {
          nowMs: nowMs(),
          immediate: st.reducedMotion,
          wordMs: WORD_MS,
          holdMs: HOLD_MS,
        });
        if (feed && feed.interval_ms) st.intervalMs = clampInterval(feed.interval_ms);
        afterUpdate({});
        if (wasUnavailable && feed && feed.available) {
          // recovered: full snapshot reconcile per the feed contract
          await loadSnapshot({ periodic: true });
        }
      }
    } catch (err) {
      handleFetchError(err);
    }
    if (active && st.model && !st.fetchError && Date.now() - st.lastSnapshotAt >= SNAPSHOT_MS) {
      await loadSnapshot({ periodic: true });
    }
    if (active) scheduleFeed();
  }

  function scheduleFeed(delay) {
    if (feedTimer) {
      window.clearTimeout(feedTimer);
      feedTimer = null;
    }
    if (!active) return;
    const wait = delay !== undefined ? delay : (st.fetchError ? Math.max(st.intervalMs, RETRY_MS) : st.intervalMs);
    feedTimer = window.setTimeout(runPoll, wait);
  }

  // --- lifecycle -----------------------------------------------------------
  function attachMedia() {
    if (window.matchMedia) {
      phoneMq = window.matchMedia("(max-width: 760px)");
      motionMq = window.matchMedia("(prefers-reduced-motion: reduce)");
      if (phoneMq.addEventListener) phoneMq.addEventListener("change", onViewportChange);
      else if (phoneMq.addListener) phoneMq.addListener(onViewportChange);
      if (motionMq.addEventListener) motionMq.addEventListener("change", onMotionChange);
      else if (motionMq.addListener) motionMq.addListener(onMotionChange);
      setReducedFromMedia();
    }
  }

  function detachMedia() {
    if (phoneMq) {
      if (phoneMq.removeEventListener) phoneMq.removeEventListener("change", onViewportChange);
      else if (phoneMq.removeListener) phoneMq.removeListener(onViewportChange);
    }
    if (motionMq) {
      if (motionMq.removeEventListener) motionMq.removeEventListener("change", onMotionChange);
      else if (motionMq.removeListener) motionMq.removeListener(onMotionChange);
    }
  }

  return {
    async mount(container) {
      build();
      attachMedia();
      container.appendChild(root);
      syncViewButtons();
      active = true;
      if (root) root.dataset.paused = document.hidden ? "true" : "false";
      visibilityHandler = () => {
        if (root) root.dataset.paused = document.hidden ? "true" : "false";
        if (document.hidden) {
          stopParticleLoop();
        } else if (active) {
          scheduleFeed(60);
          manageParticles();
        }
      };
      document.addEventListener("visibilitychange", visibilityHandler);
      particleResizeHandler = () => onParticleResize();
      window.addEventListener("resize", particleResizeHandler);
      await loadSnapshot({ initial: true });
      if (active) scheduleFeed();
    },
    onShow() {
      active = true;
      if (st.model && Date.now() - st.lastSnapshotAt > 5000) loadSnapshot({ periodic: true });
      scheduleFeed(200);
      manageAnim();
      manageParticles();
    },
    onHide() {
      active = false;
      if (feedTimer) { window.clearTimeout(feedTimer); feedTimer = null; }
      stopAnim();
      stopParticleLoop();
    },
    async onRefresh() {
      await loadSnapshot({ periodic: true });
    },
    async refresh() {
      await loadSnapshot({ periodic: true });
    },
    unmount() {
      active = false;
      if (feedTimer) { window.clearTimeout(feedTimer); feedTimer = null; }
      stopAnim();
      teardownGraphParticles();
      detachMedia();
      if (visibilityHandler) document.removeEventListener("visibilitychange", visibilityHandler);
      if (particleResizeHandler) window.removeEventListener("resize", particleResizeHandler);
      document.removeEventListener("keydown", onSheetKey);
      visibilityHandler = null;
      particleResizeHandler = null;
    },
  };
}
