/* The Floor — live agent mesh panel backed by /api/plugins/floor (+ /feed).
 * Nodes: real sessions/agents from the read-only OpenCode snapshot; working nodes stream
 * their real activity word by word from `delta.appended`; idle sessions are clustered by
 * project; edges come only from real `parent_id`. Pure merge/layout/stream logic lives in
 * /plugins/floor/floor-model.js (shared with node --test). */
import * as ui from "/ui.js";
import { ensureStyle } from "/ui.js";
import "/plugins/floor/floor-model.js";

const C = window.StudioCore;
const M = window.StudioFloor;

const SNAPSHOT_MS = 30000;
const ANIM_MS = 40;
const WORD_MS = 60;
const HOLD_MS = 700;
const RETRY_MS = 2200;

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
  const card = M.cardModel(node, nodes);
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

export function createPanel(ctx) {
  let root = null;
  const el = {};
  let active = false;
  let feedTimer = null;
  let animTimer = null;
  let phoneMq = null;
  let motionMq = null;
  let visibilityHandler = null;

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
    el.stageHost = ui.h("div", { class: "floor-stage-host" });
    el.content.append(el.empty, el.stageHost);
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
    const nodeG = ui.svgEl("g", { class: "floor-nodes" });
    const hubG = ui.svgEl("g", { class: "floor-hubs" });
    svg.append(dotsG, edgeG, nodeG, hubG);
    const quiet = ui.h("p", { class: "floor-quiet", hidden: true });
    stage.append(quiet, svg);
    el.stageHost.appendChild(stage);
    return { stage, svg, dotsG, edgeG, nodeG, hubG, quiet, dotsKey: "", edgeEls: new Map(), edges: [] };
  }

  function renderGraph(vm) {
    const layout = M.layoutFloor(vm);
    if (layout.empty) {
      st.graph = null;
      ui.clear(el.stageHost);
      return;
    }
    let g = st.graph;
    if (!g || !g.stage || !el.stageHost.contains(g.stage)) {
      ui.clear(el.stageHost);
      g = buildGraphShell();
      st.graph = g;
    }
    const quietText = !vm.live.length && !vm.context.length
      ? "No one is working right now — resting sessions are grouped by project."
      : "";
    g.quiet.textContent = quietText;
    g.quiet.hidden = !quietText;
    const viewBox = "0 0 " + layout.width + " " + layout.height;
    if (g.svg.getAttribute("viewBox") !== viewBox) g.svg.setAttribute("viewBox", viewBox);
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

    ui.clear(g.nodeG);
    vm.graphNodes.forEach((entry) => {
      const pos = layout.nodes[entry.node.session_id];
      if (!pos) return;
      const fo = ui.svgEl("foreignObject", { x: pos.x, y: pos.y, width: pos.width, height: pos.height });
      const built = buildNodeButton(entry.node, { context: entry.context, nodes: st.model.nodes });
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

  function renderList(vm) {
    const list = ui.h("div", { class: "floor-list" });
    if (!vm.live.length && !vm.context.length && !vm.groups.length) {
      el.stageHost.appendChild(list);
      return;
    }
    if (!vm.live.length && !vm.context.length) {
      list.appendChild(ui.h("p", {
        class: "floor-quiet",
        text: "No one is working right now.",
      }));
    }
    vm.graphNodes.forEach((entry) => {
      const built = buildNodeButton(entry.node, { context: entry.context, nodes: st.model.nodes });
      built.button.addEventListener("click", () => openNode(entry.node.session_id));
      st.refs.set(entry.node.session_id, built);
      list.appendChild(built.button);
    });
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
    const card = M.cardModel(node, nodes);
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

  function structureSignature(model, mode, vm) {
    if (!model) return "";
    const nodes = model.nodes || {};
    return JSON.stringify({
      mode: mode,
      available: model.available,
      status: model.status,
      stale: model.stale,
      nodes: vm.graphNodes.map((entry) => {
        const n = entry.node;
        const act = M.activityView(n);
        const ctx = M.nodeContext(n);
        const pstate = M.presentationState(n, nodes);
        const wait = pstate === "waiting" ? M.waitingLabel(n, nodes) : "";
        const shuttle = M.shuttleMode(n, nodes);
        return [
          n.session_id, entry.context ? 1 : 0, pstate, wait, n.active ? 1 : 0, n.name, n.role, n.title, n.icon,
          n.colour, ctx.project, ctx.projectNote, ctx.line, ctx.kind, n.parent_id, act.kind, act.starting ? 1 : 0,
          n.activity ? (n.activity.tool_status || "") : "", n.activity_error ? 1 : 0, n.activity_skipped ? 1 : 0, shuttle,
        ];
      }),
      groups: vm.groups.map((g) => [g.key, g.label, g.bucket, g.count]),
      edges: vm.edges.map((e) => [e.from, e.to, e.active ? 1 : 0]),
    });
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
    const calmSig = "calm|" + emptyModel.total + "|" + emptyModel.errors + "|" + emptyModel.unknown + "|" + emptyModel.idle + "|" + (emptyModel.quota ? 1 : 0);
    const sig = (calm ? calmSig : structureSignature(st.model, mode, vm)) + (stale ? "|stale" : "|fresh");
    if (sig !== st.sig) {
      st.sig = sig;
      if (calm) renderCalm(emptyModel);
      else renderStage(vm, mode);
    } else if (!calm) {
      updateLive();
    }
    const hideToggle = calm || Boolean(effective.fetchError) || effective.available === false || effective.status === "unavailable";
    if (el.viewSeg) el.viewSeg.dataset.hidden = hideToggle ? "true" : "false";
    updateHeader(effective);
    updateBanners(effective);
    updateSummary(vm, effective);
    updateSheet();
    updateEmpty(effective, vm, emptyModel);
    if (st.model.generated_at) ctx.setAsOf(st.model.generated_at);
    announceChanges(effective, options, emptyModel);
    manageAnim();
  }

  function renderCalm(empty) {
    st.graph = null;
    st.refs = new Map();
    el.stageHost.dataset.mode = "calm";
    ui.clear(el.stageHost);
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
    el.stageHost.appendChild(section);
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

  // Resolve the opening control by id after any re-render (pods/hubs/calm link may be new nodes).
  function resolveFocusTarget(id) {
    if (!id) return null;
    const ref = st.refs.get(id);
    if (ref && ref.button) return ref.button;
    const byId = Array.from(el.stageHost.querySelectorAll("[data-id]")).find((node) => node.dataset.id === id);
    if (byId) return byId;
    const hubs = Array.from(el.stageHost.querySelectorAll(".floor-hub[data-key]"));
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
      node.activity ? node.activity.kind : null, node.activity_error, node.activity_skipped,
      node.parent_id, loc.directory, proj.label, node.timestamps ? node.timestamps.updated_at : null,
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
      if (!vm.groups.length) {
        closeSheet();
        return;
      }
      const sig = "resting|" + vm.groups.map((g) => g.key + ":" + g.count).join(",");
      if (st.sheetSig === sig) return;
      st.sheetSig = sig;
      renderRestingSheet(vm.groups);
    }
  }

  function renderRestingSheet(groups) {
    el.sheetTitle.textContent = "Resting sessions";
    ui.clear(el.sheetBody);
    st.sheetActivity = null;
    const total = groups.reduce((sum, g) => sum + g.count, 0);
    el.sheetBody.appendChild(ui.h("p", {
      class: "floor-sheet-note",
      text: "Nothing is running right now. " + total + " resting " + plural(total, "session") + " grouped by project and state.",
    }));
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

  function renderNodeSheet(node) {
    const name = M.nodeName(node);
    const role = M.nodeRole(node);
    const nodes = (st.model && st.model.nodes) || {};
    const ctx = M.nodeContext(node);
    const pstate = M.presentationState(node, nodes);
    const winfo = M.waitingInfo(node, nodes);
    const stateText = pstate === "waiting"
      ? (winfo.label || "waiting")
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
    addKvRow(dl, "State", pstate === "waiting" ? (winfo.label || "waiting") : M.stateLabel(node.state));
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
        if (!document.hidden && active) scheduleFeed(60);
      };
      document.addEventListener("visibilitychange", visibilityHandler);
      await loadSnapshot({ initial: true });
      if (active) scheduleFeed();
    },
    onShow() {
      active = true;
      if (st.model && Date.now() - st.lastSnapshotAt > 5000) loadSnapshot({ periodic: true });
      scheduleFeed(200);
      manageAnim();
    },
    onHide() {
      active = false;
      if (feedTimer) { window.clearTimeout(feedTimer); feedTimer = null; }
      stopAnim();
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
      detachMedia();
      if (visibilityHandler) document.removeEventListener("visibilitychange", visibilityHandler);
      document.removeEventListener("keydown", onSheetKey);
      visibilityHandler = null;
    },
  };
}
