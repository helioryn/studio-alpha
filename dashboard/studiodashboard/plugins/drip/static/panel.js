/* The Drip — IV live infusion panel (S-016). Inline SVG scene (<= 220 nodes) + one rAF loop.
 * Reads the existing read-only feed (/api/plugins/floor + /feed, /api/plugins/status/status);
 * pure clock/rate/state logic lives in /plugins/drip/drip-model.js. IV copy only. */
import * as ui from "/ui.js";
import { ensureStyle } from "/ui.js";
import "/plugins/drip/drip-model.js";

const M = window.IVDrip;
const SNAPSHOT_MS = 30000;
const RETRY_MS = 5000;
const DONE_MS = 2400;
const COLOURS = ["ember", "violet", "blue", "teal", "rose", "amber", "sage", "cyan", "stone"];
const TONE_CLASS = { good: "chip-good", warn: "chip-amber", bad: "chip-bad", neutral: "chip-neutral" };
const ORB_WORD = { working: "● Working", waiting: "◌ Waiting", blocked: "◆ Blocked", error: "✕ Error", resting: "○ Resting", idle: "○ Idle", unknown: "? Unknown" };
const DROP_BLOOD = "#ff8070";
const BAG_D = "M22 70 L118 70 Q128 70 130 84 L138 206 Q140 234 120 250 L86 268 Q70 274 54 268 L20 250 Q0 234 2 206 L10 84 Q12 70 22 70 Z";
const POLE_D = "M52 596 L52 82 Q52 38 96 38 L110 38 Q148 38 148 58 Q148 72 134 72 Q123 72 123 62";
const TUBE_D = "M 132 395.76 C 132 441.76 146 469.76 188 471.76 C 236 473.76 232 425.76 240 351.76 C 244 309.76 242 346 250 332";
const PHONE_TUBE_D = "M 44 106 C 44 116 56 122 72 118 C 94 112 108 100 116 88";
const TUBE_SEGS = [
  [132, 395.76, 132, 441.76, 146, 469.76, 188, 471.76],
  [188, 471.76, 236, 473.76, 232, 425.76, 240, 351.76],
  [240, 351.76, 244, 309.76, 242, 346, 250, 332],
];
const PHONE_SEGS = [[44, 106, 44, 116, 56, 122, 72, 118], [72, 118, 94, 112, 108, 100, 116, 88]];
const ORB_POS = [[690, 350], [500, 200], [690, 200], [880, 200], [880, 350], [880, 500], [690, 500], [500, 500]];
const PHONE_POS = [[190, 60], [244, 38], [292, 60], [244, 84]];
const BADGE_D = {
  working: "M-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0",
  waiting: "M-5 0a5 5 0 0 1 10 0z",
  blocked: "M-6 -6h12v12h-12zM-3 -3l6 6M3 -3l-6 6",
  error: "M-6 -6h12v12h-12zM-3 -3l6 6M3 -3l-6 6",
};

function clampPoll(v) { return M.clamp(Number(v) || 1000, 1000, 5000); }
function sv(tag, attrs, parent, kids) {
  const n = ui.svgEl(tag, attrs, kids);
  if (parent) parent.appendChild(n);
  return n;
}
function tr(x, y) { return "translate(" + x + " " + y + ")"; }
function sa(node, name, value) {
  if (!node) return;
  const m = node.__iv || (node.__iv = {});
  const v = typeof value === "number" ? String(Math.round(value * 100) / 100) : String(value);
  if (m[name] === v) return;
  m[name] = v;
  node.setAttribute(name, v);
}
function stext(node, text) {
  if (!node) return;
  const m = node.__iv || (node.__iv = {});
  const t = String(text);
  if (m.t === t) return;
  m.t = t;
  node.textContent = t;
}

/* ---------------- scene build ---------------- */
function buildDefs(defs, phone) {
  const grad = (id, stops, radial) => {
    const g = sv(radial ? "radialGradient" : "linearGradient", radial ? { id, cx: "0.5", cy: "0.5", r: "0.5" } : { id, x1: "0", y1: "0", x2: "0", y2: "1" }, defs);
    stops.forEach((s) => sv("stop", { offset: s[0], "stop-color": s[1], "stop-opacity": s[2] === undefined ? null : s[2] }, g));
    return g;
  };
  grad("iv-g-glow", [[0, "#ff8070", 0.16], [0.55, "#ff8070", 0.05], [1, "#ff8070", 0]], true);
  grad("iv-g-port", [[0, "#ffd07a", 0.85], [0.55, "#f2a93b", 0.38], [1, "#f2a93b", 0]], true);
  grad("iv-g-amber", [[0, "#f2a93b", 0.32], [0.55, "#f2a93b", 0.14], [1, "#f2a93b", 0]], true);
  grad("iv-g-blood", [[0, "#b3242f"], [0.55, "#8e1424"], [1, "#5c0d18"]], false);
  grad("iv-g-screen", [[0, "#13171b"], [0.55, "#0b0d0f"], [1, "#080a0b"]], false);
  const gl = sv("linearGradient", { id: "iv-g-glint", x1: "0", y1: "0", x2: "1", y2: "0" }, defs);
  sv("stop", { offset: "0", "stop-color": "#ffd07a", "stop-opacity": "0" }, gl);
  sv("stop", { offset: "1", "stop-color": "#ffd07a", "stop-opacity": "0.85" }, gl);
  if (!phone) {
    [["iv-f-bag", 4, "-40%", "180%"], ["iv-f-tab", 5, "-20%", "140%"]].forEach((f) => {
      const fl = sv("filter", { id: f[0], x: f[2], y: f[2], width: f[3], height: f[3] }, defs);
      sv("feGaussianBlur", { stdDeviation: f[1] }, fl);
    });
  }
  const clip = sv("clipPath", { id: "iv-c-body" }, defs);
  sv("path", { d: BAG_D }, clip);
  const clip2 = sv("clipPath", { id: "iv-c-chamber" }, defs);
  sv("rect", { x: 14, y: 22, width: 28, height: 86, rx: 12 }, clip2);
  const pat = sv("pattern", { id: "iv-p-dots", width: 26, height: 26, patternUnits: "userSpaceOnUse" }, defs);
  sv("circle", { cx: 3, cy: 3, r: 1.3, fill: "#93c5ea", opacity: "0.2" }, pat);
}

function buildOrb(parent, x, y, radius, haloR, iconSize, badgeOff) {
  const g = sv("g", { class: "i-orb", transform: tr(x, y), "data-state": "resting" }, parent);
  const halo = sv("circle", { class: "i-orb-halo", r: haloR, fill: "url(#iv-g-amber)", opacity: 0 }, g);
  const ring = sv("circle", { class: "i-orb-ring", r: radius, stroke: "#9a8f7d" }, g);
  const use = sv("use", { href: "#i-bot", x: -iconSize, y: -iconSize, width: iconSize * 2, height: iconSize * 2, color: "#9a8f7d" }, g);
  const badge = sv("path", { class: "i-orb-badge", d: "", transform: tr(badgeOff, -badgeOff) }, g);
  return { g, halo, ring, use, badge, haloR, key: "", state: "" };
}
function buildRestOrb(parent, x, y) {
  const g = sv("g", { class: "i-orb i-orb-rest", transform: tr(x, y), opacity: 0, "data-state": "resting" }, parent);
  const ring = sv("circle", { class: "i-orb-ring", r: 16, stroke: "#9a8f7d" }, g);
  const use = sv("use", { href: "#i-bot", x: -7, y: -7, width: 14, height: 14, color: "#9a8f7d" }, g);
  return { g, ring, use, key: "", state: "" };
}

function buildScene() {
  const host = st.dom.sceneHost;
  ui.clear(host);
  const phone = st.phone;
  const refs = { view: phone ? "phone" : "desktop", phone };
  const root = sv("svg", { class: "dp-scene", viewBox: phone ? "0 0 358 118" : "0 0 1024 700", preserveAspectRatio: "xMinYMid meet", "aria-hidden": "true", focusable: "false" }, host);
  refs.root = root;
  const defs = sv("defs", {}, root);
  buildDefs(defs, phone);
  const art = sv("g", { class: "i-art" }, root);
  sv("circle", { cx: phone ? 44 : 150, cy: phone ? 60 : 300, r: phone ? 80 : 300, fill: "url(#iv-g-glow)" }, root);
  if (!phone) {
    sv("circle", { cx: 132, cy: 190, r: 118, fill: "none", stroke: "rgba(242,169,59,0.12)", "stroke-width": 1.3 }, root);
    sv("circle", { cx: 132, cy: 190, r: 140, fill: "none", stroke: "rgba(242,169,59,0.09)", "stroke-width": 1.3, "stroke-dasharray": "2 10" }, root);
  }
  sv("path", { class: "i-pole", d: phone ? "M 18 108 L 18 20 Q 18 9 29 9 L 38 9 Q 46 9 46 17 Q 46 23 42 23" : POLE_D, "stroke-width": phone ? 3 : null }, art);
  if (!phone) {
    const base = sv("g", {}, art);
    [[56, 600, 8, 640], [56, 600, 148, 648], [56, 600, 34, 676], [56, 600, 98, 676]].forEach((l) =>
      sv("path", { class: "i-base", d: "M " + l[0] + " " + l[1] + " L " + l[2] + " " + l[3] }, base));
    [[8, 642], [150, 650], [36, 678], [100, 678]].forEach((w) => sv("circle", { class: "i-wheel", cx: w[0], cy: w[1], r: 7 }, base));
    sv("rect", { x: 48, y: 588, width: 16, height: 22, rx: 5, fill: "#0b0d0f", stroke: "#b7ac99", "stroke-width": 3 }, base);
  }
  // bag
  const bag = sv("g", { transform: phone ? "translate(24.05 10) scale(0.28)" : "translate(65.99 46) scale(0.94)" }, art);
  sv("path", { class: "i-bag-halo", d: BAG_D, filter: phone ? null : "url(#iv-f-bag)" }, bag);
  sv("path", { class: "i-bag-body", d: BAG_D }, bag);
  const bagClip = sv("g", { "clip-path": "url(#iv-c-body)" }, bag);
  refs.bagLiquid = sv("rect", { class: "i-bag-liquid", x: 0, y: 150, width: 140, height: 130, fill: "url(#iv-g-blood)" }, bagClip);
  refs.bagMenu = sv("line", { class: "i-meniscus", x1: 4, x2: 136, y1: 150, y2: 150 }, bagClip);
  refs.bagCells = [];
  for (let i = 0; i < 8; i++) refs.bagCells.push(sv("circle", { class: "i-bubble", r: 2.8, cx: 0, cy: 0, fill: "#9a8f7d", opacity: 0 }, bag));
  if (!phone) {
    const lab = sv("g", { transform: "rotate(-4 70 108)" }, bag);
    sv("rect", { class: "i-bag-label", x: 30, y: 86, width: 80, height: 42, rx: 3.5 }, lab);
    sv("rect", { class: "i-bag-strip", x: 30, y: 86, width: 5, height: 42, rx: 2 }, lab);
    stext(sv("text", { class: "i-bag-iv", x: 54, y: 119 }, lab), "IV");
    sv("rect", { class: "i-bag-line", x: 78, y: 97, width: 26, height: 4.6, rx: 2 }, lab);
    sv("rect", { class: "i-bag-line", x: 78, y: 106, width: 20, height: 3.2, rx: 1.6 }, lab);
  }
  // chamber
  const ch = sv("g", { transform: phone ? "translate(38.12 92) scale(0.21)" : "translate(108.48 300) scale(0.84)" }, art);
  sv("rect", { class: "i-chamber-body", x: 14, y: 22, width: 28, height: 86, rx: 12 }, ch);
  const chClip = sv("g", { "clip-path": "url(#iv-c-chamber)" }, ch);
  refs.chFluid = sv("rect", { class: "i-chamber-fluid", x: 14, y: 88, width: 28, height: 22 }, chClip);
  refs.chMenu = sv("line", { class: "i-meniscus i-meniscus-h", x1: 14, x2: 42, y1: 88, y2: 88 }, chClip);
  refs.drop = sv("circle", { class: "i-drop", cx: 28, cy: 52, r: 0, fill: DROP_BLOOD, opacity: 0 }, ch);
  refs.rip1 = sv("ellipse", { class: "i-ripple", cx: 28, cy: 88, rx: 3, ry: 0.9, opacity: 0 }, ch);
  refs.rip2 = sv("ellipse", { class: "i-ripple", cx: 28, cy: 88, rx: 3, ry: 0.9, opacity: 0 }, ch);
  refs.chCells = [];
  for (let i = 0; i < 4; i++) refs.chCells.push(sv("circle", { class: "i-bubble", r: 2.4, cx: 0, cy: 0, fill: "#9a8f7d", opacity: 0 }, ch));
  // tube + clamp + bubbles
  const tube = sv("g", {}, art);
  const d = phone ? PHONE_TUBE_D : TUBE_D;
  sv("path", { class: "i-tube-casing", d }, tube);
  sv("path", { class: "i-tube-core", d }, tube);
  sv("path", { class: "i-tube-flow", d }, tube);
  st.sampler = M.buildPathSampler(phone ? PHONE_SEGS : TUBE_SEGS, 72);
  st._pt = { x: 0, y: 0 };
  const cp = st.sampler.at(M.CLAMP_U, {});
  refs.clamp = sv("g", { class: "i-clamp", transform: "translate(" + cp.x.toFixed(1) + " " + cp.y.toFixed(1) + ") rotate(-24)" }, tube);
  sv("circle", { class: "i-clamp-wheel", r: 6 }, refs.clamp);
  sv("path", { class: "i-clamp-x", d: "M-2.6 -2.6L2.6 2.6M2.6 -2.6L-2.6 2.6" }, refs.clamp);
  refs.bubbles = [];
  for (let i = 0; i < 5; i++) {
    const b = sv("g", { opacity: 0 }, tube);
    sv("circle", { r: phone ? 5 : 7, fill: "url(#iv-g-amber)" }, b);
    const core = sv("circle", { class: "i-bub-core", r: phone ? 2.3 : 3.2, fill: "#ffd07a" }, b);
    refs.bubbles.push({ g: b, core });
  }
  // plug + port + pulses
  const pg = sv("g", { transform: phone ? "translate(116 72) scale(0.55)" : "translate(250 308)" }, art);
  sv("rect", { class: "i-plug-shape", x: 0, y: 14, width: 22, height: 16, rx: 5 }, pg);
  sv("rect", { class: "i-plug-shape", x: 20, y: 8, width: 9, height: 28, rx: 3 }, pg);
  sv("rect", { class: "i-plug-shape", x: 29, y: 10, width: 15, height: 24, rx: 2.5 }, pg);
  sv("path", { class: "i-plug-shape", d: "M44 15 L60 18 L60 26 L44 29 Z" }, pg);
  const port = sv("g", { transform: phone ? "translate(150 84)" : "translate(312 330)" }, art);
  refs.portHalo = sv("circle", { class: "i-port-glow", r: phone ? 16.5 : 28.6, fill: "url(#iv-g-port)", opacity: 0.45 }, port);
  sv("rect", { class: "i-port-plate", x: phone ? -6.75 : -11.7, y: phone ? -9 : -15.6, width: phone ? 13.5 : 23.4, height: phone ? 18 : 31.2, rx: phone ? 4.5 : 7.8 }, port);
  refs.portRing = sv("circle", { class: "i-port-ring", r: phone ? 4.65 : 8.06, "stroke-width": 2.6 }, port);
  sv("circle", { class: "i-port-core", r: phone ? 1.5 : 2.6 }, port);
  refs.pulses = [];
  for (let i = 0; i < 5; i++) refs.pulses.push(sv("circle", { class: "i-pulse", r: 8, opacity: 0 }, port));
  // pump HUD (desktop); phone shows the HTML HUD row below the scene
  if (!phone) {
    const p = sv("g", { transform: "translate(14 430)" }, art);
    sv("rect", { class: "i-pump-bg", x: 0, y: 0, width: 236, height: 96, rx: 11 }, p);
    sv("rect", { class: "i-pump-tint", x: 1, y: 1, width: 234, height: 18, rx: 10 }, p);
    sv("circle", { class: "i-led", cx: 18, cy: 17, r: 4.6 }, p);
    refs.pumpHead = sv("text", { class: "i-pump-head", x: 30, y: 21.5 }, p);
    sv("line", { x1: 14, y1: 31, x2: 222, y2: 31, stroke: "#293138", "stroke-width": 1.2 }, p);
    stext(sv("text", { class: "i-pump-k", x: 14, y: 55 }, p), "RATE");
    refs.rateV = sv("text", { class: "i-pump-v", x: 62, y: 57 }, p);
    stext(sv("text", { class: "i-pump-u", x: 98, y: 55 }, p), "ev/min");
    stext(sv("text", { class: "i-pump-k", x: 14, y: 83 }, p), "BAG");
    refs.bagV = sv("text", { class: "i-pump-v is-bag", x: 62, y: 85 }, p);
    refs.bagU = sv("text", { class: "i-pump-u", x: 122, y: 83 }, p);
    refs.pumpLine = sv("text", { class: "i-pump-state", x: 160, y: 56 }, p);
    refs.bagTrack = sv("rect", { class: "i-bag-track", x: 160, y: 74, width: 62, height: 7, rx: 3.5 }, p);
    refs.bagFill = sv("rect", { class: "i-bag-fill", x: 160, y: 74, width: 0, height: 7, rx: 3.5 }, p);
  }
  // glints
  (phone ? [[96, 30, 1.4], [132, 100, 1.3]] : [[206, 118, 2], [92, 336, 1.6], [248, 470, 2.2], [44, 250, 1.5]]).forEach((s, i) =>
    sv("circle", { class: "i-spark", cx: s[0], cy: s[1], r: s[2], "data-i": i }, art));
  // tablet + orbs + edges
  refs.orbs = [];
  refs.restOrbs = [];
  refs.edges = [];
  refs.edgePulses = [];
  if (!phone) {
    sv("rect", { class: "i-tab-glow", x: 372, y: 86, width: 636, height: 560, rx: 28, fill: "#f2a93b", opacity: 0.12, filter: "url(#iv-f-tab)" }, art);
    sv("rect", { class: "i-tab-frame", x: 372, y: 40, width: 636, height: 620, rx: 26, fill: "url(#iv-g-screen)" }, art);
    sv("rect", { class: "i-tab-dots", x: 388, y: 56, width: 604, height: 588, rx: 14, fill: "url(#iv-p-dots)" }, art);
    [[430, 230, 260], [430, 390, 380], [430, 550, 200]].forEach((s, i) =>
      sv("rect", { class: "i-skel", x: s[0], y: s[1], width: s[2], height: 26, rx: 8, "data-i": i }, art));
    ORB_POS.forEach((pos) => refs.orbs.push(buildOrb(art, pos[0], pos[1], 30, 56, 13, 26)));
    [480, 600, 720, 840].forEach((x) => refs.restOrbs.push(buildRestOrb(art, x, 600)));
    for (let i = 0; i < 7; i++) {
      refs.edges.push(sv("line", { class: "i-edge", x1: 0, y1: 0, x2: 0, y2: 0, opacity: 0 }, art));
      refs.edgePulses.push(sv("circle", { class: "i-edge-pulse", r: 2.6, cx: 0, cy: 0, opacity: 0 }, art));
    }
    refs.panelRing = sv("rect", { class: "i-panel-ring", x: 366, y: 34, width: 648, height: 632, rx: 30, opacity: 0 }, art);
    refs.spark = sv("g", { opacity: 0 }, art);
    sv("circle", { r: 7, fill: "url(#iv-g-amber)" }, refs.spark);
    sv("circle", { r: 3.4, fill: "#ffd07a" }, refs.spark);
  } else {
    const tab = sv("g", { transform: "translate(150 10)" }, art);
    sv("rect", { class: "i-tab-frame", x: 0, y: 0, width: 196, height: 98, rx: 16, fill: "url(#iv-g-screen)" }, tab);
    sv("rect", { x: 11, y: 11, width: 174, height: 76, rx: 8, fill: "none", stroke: "#293138", "stroke-width": 1.6 }, tab);
    sv("rect", { class: "i-tab-dots", x: 22, y: 22, width: 152, height: 54, rx: 2, fill: "url(#iv-p-dots)", opacity: 0.9 }, tab);
    PHONE_POS.forEach((pos) => refs.orbs.push(buildOrb(art, pos[0], pos[1], 12, 21, 6, 16)));
    for (let i = 0; i < 3; i++) refs.edges.push(sv("line", { class: "i-edge", x1: 0, y1: 0, x2: 0, y2: 0, opacity: 0 }, art));
    refs.panelRing = sv("rect", { class: "i-panel-ring", x: 146, y: 6, width: 204, height: 106, rx: 20, opacity: 0 }, art);
  }
  st.refs = refs;
  st.wakeAt = [];
  st.orbPos = phone ? PHONE_POS : ORB_POS;
}

/* ---------------- drawing ---------------- */
function placeBag(refs, scene) {
  let y = 150;
  if (scene.state === "quota" && scene.bagMeasured) y = 256;
  else if (scene.bagMeasured && scene.bag !== null) y = 256 - 150 * M.clamp(scene.bag, 0, 1);
  sa(refs.bagLiquid, "y", y);
  sa(refs.bagLiquid, "height", 280 - y);
  sa(refs.bagMenu, "y1", y);
  sa(refs.bagMenu, "y2", y);
}
function placePool(refs, level, wobble) {
  const y = 110 - 22 * M.clamp(level, 0, 1) + (wobble || 0);
  sa(refs.chFluid, "y", y);
  sa(refs.chFluid, "height", 112 - y);
  sa(refs.chMenu, "y1", y);
  sa(refs.chMenu, "y2", y);
}
function placeDrop(refs, vis) {
  const held = vis.phase === "held";
  const drop = held ? 0.55 : vis.drop || 0;
  const y = held ? 0 : vis.y || 0;
  sa(refs.drop, "r", 5.8 * drop);
  sa(refs.drop, "cy", 52 + 42 * y);
  sa(refs.drop, "opacity", vis.opacity || 0);
}
function applyRip(el, r) {
  if (!r) { sa(el, "opacity", 0); return; }
  sa(el, "rx", r.rx);
  sa(el, "ry", r.ry);
  sa(el, "opacity", r.opacity);
}
function placeRipple(refs, vis) {
  if (vis.ripple >= 0) {
    const rf = M.rippleFrame(vis.ripple, vis.rippleDur);
    applyRip(refs.rip1, rf.ripples[0]);
    applyRip(refs.rip2, rf.ripples[1]);
    return rf.surface;
  }
  applyRip(refs.rip1, null);
  applyRip(refs.rip2, null);
  return 0;
}
function placeBubbles(refs, scene, now) {
  const pt = st._pt;
  let bi = 0, ci = 0, ti = 0, pi = 0, env = 0;
  for (let i = 0; i < st.sys.pool.length; i++) {
    const b = st.sys.pool[i];
    if (b.stage === "bag") {
      const n = refs.bagCells[bi++];
      if (!n) continue;
      if (!b.active) { sa(n, "opacity", 0); continue; }
      const sx = 24 + ((b.slot * 17) % 88), sy = 160 + (b.slot % 3) * 6;
      sa(n, "cx", M.lerp(sx, 70, b.u));
      sa(n, "cy", M.lerp(sy, 260, b.u));
      sa(n, "fill", M.ROSTER[b.colour].colour);
      sa(n, "opacity", Math.sin(Math.PI * b.u) * 0.85);
    } else if (b.stage === "chamber") {
      const n = refs.chCells[ci++];
      if (!n) continue;
      if (!b.active) { sa(n, "opacity", 0); continue; }
      sa(n, "cx", 28 + 4 * Math.sin(b.u * 5));
      sa(n, "cy", 30 + 76 * b.u);
      sa(n, "fill", M.ROSTER[b.colour].colour);
      sa(n, "opacity", Math.sin(Math.PI * b.u) * 0.95);
    } else if (b.stage === "tube") {
      const nb = refs.bubbles[ti++];
      if (!nb) continue;
      if (!b.active) { sa(nb.g, "opacity", 0); continue; }
      st.sampler.at(b.u, pt);
      sa(nb.g, "transform", "translate(" + pt.x.toFixed(2) + " " + pt.y.toFixed(2) + ")");
      sa(nb.g, "opacity", 1);
      sa(nb.core, "fill", M.ROSTER[b.colour].colour);
    } else if (b.stage === "pulses") {
      const n = refs.pulses[pi++];
      if (!n) continue;
      if (!b.active) { sa(n, "opacity", 0); continue; }
      sa(n, "r", (st.phone ? 3 : 8) + 26 * b.u);
      sa(n, "opacity", (1 - b.u) * 0.7);
      env = Math.max(env, M.contactPulse(b.u * 420));
    }
  }
  return env;
}
function placePort(refs, scene, env, pulseEnv) {
  const dim = scene.state === "idle" || scene.state === "stale" || scene.state === "unavailable";
  const p = Math.max(env || 0, pulseEnv || 0);
  sa(refs.portHalo, "r", (st.phone ? 16.5 : 28.6) + 8 * p);
  sa(refs.portHalo, "opacity", (dim ? 0.26 : 0.45) + 0.5 * p);
  sa(refs.portRing, "stroke-width", 2.6 + 1.2 * p);
}
function bindOrb(r, o, animate, now, i, small) {
  const key = o.id + o.state + o.colour + o.icon;
  if (r.key === key) return;
  const prev = r.state;
  r.key = key;
  r.state = o.state;
  sa(r.g, "opacity", small ? 0.85 : 1);
  sa(r.g, "data-state", o.state);
  sa(r.ring, "stroke", o.colour);
  sa(r.use, "href", "#i-" + o.icon);
  sa(r.use, "color", o.colour);
  if (r.badge) {
    sa(r.badge, "d", BADGE_D[o.state] || "");
    if (animate && o.state === "working" && prev && prev !== "working") st.wakeAt[i] = now + Math.trunc(i / 3) * 130;
    if (o.state !== "working") st.wakeAt[i] = 0;
  }
}
function orbHalo(r, o, now, animate, i) {
  if (o.state === "working") {
    if (!animate) {
      sa(r.halo, "fill", "url(#iv-g-amber)");
      sa(r.halo, "stroke", "none");
      sa(r.halo, "r", r.haloR);
      sa(r.halo, "opacity", 0.32);
    } else if (st.wakeAt[i] && now >= st.wakeAt[i] && now - st.wakeAt[i] < 450) {
      const u = (now - st.wakeAt[i]) / 450;
      sa(r.halo, "fill", "none");
      sa(r.halo, "stroke", o.colour);
      sa(r.halo, "stroke-width", 2);
      sa(r.halo, "r", r.haloR * (0.9 + 0.7 * u));
      sa(r.halo, "opacity", 0.7 * (1 - u));
    } else {
      const s = Math.sin((now / 3200 + i * 0.13) * Math.PI * 2);
      sa(r.halo, "fill", "url(#iv-g-amber)");
      sa(r.halo, "stroke", "none");
      sa(r.halo, "r", r.haloR * (1 + 0.1 * s));
      sa(r.halo, "opacity", Math.max(0, 0.32 + 0.1 * s));
    }
  } else if (o.state === "blocked" || o.state === "error") {
    sa(r.halo, "fill", "none");
    sa(r.halo, "stroke", "none");
    sa(r.halo, "r", r.haloR * 0.8);
    sa(r.halo, "opacity", 0.9);
  } else sa(r.halo, "opacity", 0);
}
function placeOrbs(refs, scene, now, animate) {
  const all = scene.orbs || [];
  const active = refs.phone ? all : all.filter((o) => o.lane === "active");
  for (let i = 0; i < refs.orbs.length; i++) {
    const r = refs.orbs[i], o = active[i];
    if (!o) { sa(r.g, "opacity", 0); continue; }
    bindOrb(r, o, animate, now, i, false);
    orbHalo(r, o, now, animate, i);
  }
  if (refs.restOrbs) {
    const rest = all.filter((o) => o.lane === "rest");
    for (let i = 0; i < refs.restOrbs.length; i++) {
      const r = refs.restOrbs[i], o = rest[i];
      if (!o) { sa(r.g, "opacity", 0); continue; }
      bindOrb(r, o, false, 0, i, true);
    }
  }
}
function placeEdges(refs, scene, now, animate) {
  const pos = st.orbPos;
  const edges = scene.edges || [];
  const orbs = refs.phone ? (scene.orbs || []) : (scene.orbs || []).filter((o) => o.lane === "active");
  const hide = scene.state === "unavailable" || scene.state === "idle" || scene.state === "boot";
  for (let i = 0; i < refs.edges.length; i++) {
    const e = edges[i], line = refs.edges[i], dot = refs.edgePulses && refs.edgePulses[i];
    if (!e || hide || !pos[e.from] || !pos[e.to]) {
      sa(line, "opacity", 0);
      if (dot) sa(dot, "opacity", 0);
      continue;
    }
    const a = pos[e.from], b = pos[e.to], child = orbs[e.to];
    const flow = e.active ? (child && (child.state === "blocked" || child.state === "error") ? "bad" : "active") : "ambient";
    sa(line, "x1", a[0]);
    sa(line, "y1", a[1]);
    sa(line, "x2", b[0]);
    sa(line, "y2", b[1]);
    sa(line, "data-flow", flow);
    sa(line, "opacity", flow === "ambient" ? 0.7 : 0.95);
    if (dot) {
      if (animate && flow === "active") {
        const u = ((now / 1400) + i * 0.23) % 1;
        sa(dot, "cx", M.lerp(a[0], b[0], u));
        sa(dot, "cy", M.lerp(a[1], b[1], u));
        sa(dot, "opacity", Math.sin(Math.PI * u) * 0.9);
      } else sa(dot, "opacity", 0);
    }
  }
}
function placePumpText(refs, scene, effState) {
  if (!refs.pumpHead) return;
  const meta = M.stateMeta(effState);
  stext(refs.pumpHead, meta.pump);
  stext(refs.pumpLine, effState === "stale" ? (M.formatClock(scene.lastKnownAt) || "last known") : meta.hud);
  stext(refs.rateV, M.formatRate(scene.state === "unavailable" ? null : scene.rate));
  stext(refs.bagV, scene.bagMeasured ? M.formatBag(scene.bag) : "—");
  stext(refs.bagU, scene.bagMeasured ? scene.bagLabel : "not measured");
  sa(refs.bagTrack, "opacity", scene.bagMeasured ? 1 : 0);
  sa(refs.bagFill, "width", scene.bagMeasured ? 62 * M.clamp(scene.bag, 0, 1) : 0);
}
function setSceneFlags(refs, state, clamp, dim, burst) {
  sa(refs.root, "data-state", state);
  sa(refs.root, "data-burst", burst ? "true" : "false");
  sa(refs.root, "data-clamp", clamp ? "true" : "false");
  sa(refs.root, "data-dim", dim ? "true" : "false");
}

function drawFrame(now, burst) {
  const refs = st.refs, scene = st.scene;
  if (!refs || !scene) return;
  const state = scene.state;
  setSceneFlags(refs, state, state === "blocked" || state === "error" || state === "quota", state === "idle" || state === "stale" || state === "unavailable", burst);
  placeBag(refs, scene);
  const env = placeBubbles(refs, scene, now);
  if (refs.spark) sa(refs.spark, "opacity", 0);
  if (burst) {
    const age = now - st.burstStart;
    let vis;
    if (age < 200) vis = { phase: "form", drop: M.easeOut(age / 200), y: 0, opacity: 1, ripple: -1 };
    else if (age < 540) { const u = (age - 200) / 340; vis = { phase: "fall", drop: 1, y: u * u, opacity: 1, ripple: -1 }; }
    else vis = { phase: "hold", drop: 0, y: 1, opacity: 0.9, ripple: -1 };
    sa(refs.drop, "fill", DROP_BLOOD);
    placeDrop(refs, vis);
    placeRipple(refs, { ripple: -1 });
    placePool(refs, 1, 0);
    const su = Math.min(1, age / 700);
    st.sampler.at(su, st._pt);
    if (refs.spark) {
      sa(refs.spark, "transform", tr(st._pt.x, st._pt.y));
      sa(refs.spark, "opacity", 1);
    }
    placePort(refs, scene, env, 1 - su);
  } else if (state === "boot") {
    const vis = M.dripVisual(st.phase, 1020, false);
    sa(refs.drop, "fill", DROP_BLOOD);
    placeDrop(refs, vis);
    placeRipple(refs, vis);
    placePool(refs, 0.5, 0);
    placePort(refs, scene, env, 0);
  } else {
    const vis = M.dripVisual(st.phase, st.interval, state !== "working" && state !== "idle");
    const shown = Object.assign({}, vis, { opacity: state === "quota" ? 0 : vis.opacity });
    sa(refs.drop, "fill", state === "working" ? M.ROSTER[lastColour(scene)].colour : DROP_BLOOD);
    placeDrop(refs, shown);
    const wobble = state === "working" || state === "idle" ? placeRipple(refs, vis) : (placeRipple(refs, { ripple: -1 }), 0);
    placePool(refs, 1, wobble);
    placePort(refs, scene, env, 0);
  }
  placeOrbs(refs, scene, now, true);
  placeEdges(refs, scene, now, true);
  if (refs.panelRing) {
    let op = 0;
    if (burst) op = 0.5;
    else if (state === "blocked" || state === "error") {
      const age = st.alertStart == null ? 0 : now - st.alertStart;
      op = age >= 0 && age < 1600 ? 1 - age / 1600 : 0;
    }
    sa(refs.panelRing, "opacity", op);
  }
  placePumpText(refs, scene, burst ? "done" : state);
}

function staticBubbles(refs, frame) {
  refs.bagCells.forEach((n) => sa(n, "opacity", 0));
  refs.chCells.forEach((n) => sa(n, "opacity", 0));
  refs.pulses.forEach((n) => sa(n, "opacity", 0));
  refs.bubbles.forEach((nb, i) => {
    if (frame.burst || i >= frame.tube.length) { sa(nb.g, "opacity", 0); return; }
    st.sampler.at(frame.tube[i], st._pt);
    sa(nb.g, "transform", "translate(" + st._pt.x.toFixed(2) + " " + st._pt.y.toFixed(2) + ")");
    sa(nb.g, "opacity", 1);
    sa(nb.core, "fill", M.ROSTER[frame.colour].colour);
  });
}
function drawStaticNow() {
  const refs = st.refs, scene = st.scene;
  if (!refs || !scene) return;
  const doneActive = st.doneUntil && Date.now() < st.doneUntil;
  const fState = doneActive ? "done" : scene.state;
  const frame = M.staticFrame(fState, scene);
  setSceneFlags(refs, fState, frame.clamp, fState === "idle" || fState === "stale" || fState === "unavailable", Boolean(frame.burst));
  placeBag(refs, scene);
  placePool(refs, frame.pool, 0);
  placeRipple(refs, { ripple: -1 });
  sa(refs.drop, "fill", fState === "working" ? M.ROSTER[frame.colour].colour : DROP_BLOOD);
  placeDrop(refs, frame.drop);
  staticBubbles(refs, frame);
  placePort(refs, scene, 0, frame.plugPulse);
  if (refs.spark) {
    if (frame.burst) {
      st.sampler.at(frame.burst.sparkU, st._pt);
      sa(refs.spark, "transform", tr(st._pt.x, st._pt.y));
      sa(refs.spark, "opacity", 1);
    } else sa(refs.spark, "opacity", 0);
  }
  placeOrbs(refs, scene, 0, false);
  placeEdges(refs, scene, 0, false);
  if (refs.panelRing) sa(refs.panelRing, "opacity", frame.burst ? frame.burst.ring : frame.alertRing || 0);
  placePumpText(refs, scene, fState);
}
function lastColour(scene) {
  if (st.lastColour !== null && st.lastColour !== undefined) return st.lastColour;
  for (const o of scene.orbs || []) if (o.lane === "active") return o.colourIndex;
  return 8;
}
function onImpact(now) {
  if (st.scene.state !== "working") return;
  const c = lastColour(st.scene);
  M.spawn(st.sys, "chamber", c, M.STAGE_MS.chamber, now);
  if (!st.eventSinceImpact) M.spawn(st.sys, "tube", c, st.travel, now);
  st.eventSinceImpact = false;
}

/* ---------------- rAF loop + degrade ---------------- */
function tick(now) {
  st.raf = 0;
  if (!st.active || !st.visible || document.hidden || st.reduced) return;
  const scene = st.scene;
  if (!scene) return;
  if (st.doneUntil && Date.now() >= st.doneUntil) { st.doneUntil = 0; st.doneCount = 0; renderUi(scene, scene.state); }
  if (scene.state === "stale" || scene.state === "unavailable") { drawStaticNow(); return; }
  const dt = st.lastNow ? Math.min(Math.max(now - st.lastNow, 0), 100) : 0;
  st.lastNow = now;
  const w0 = performance.now();
  const state = scene.state;
  const held = state === "waiting" || state === "blocked" || state === "error" || state === "quota";
  const burst = st.burstStart != null && now - st.burstStart < 700;
  if (!burst && dt > 0) {
    if (state === "boot") st.phase = (st.phase + dt) % 1020;
    else {
      const before = st.phase;
      st.phase = (st.phase + dt) % st.interval;
      if (st.phase < before && state === "working") onImpact(now);
    }
    const arrivals = M.advanceFlow(st.sys, dt, { hold: held || state === "boot" });
    for (let i = 0; i < arrivals.length; i++) if (arrivals[i].stage === "tube") M.spawn(st.sys, "pulses", arrivals[i].colour, M.STAGE_MS.pulses, now);
  } else if (burst && dt > 0) M.advanceFlow(st.sys, dt, { hold: true });
  st.workCount++;
  if (!(st.fps30 && st.workCount % 2 === 1)) drawFrame(now, burst);
  const w = performance.now() - w0;
  st.workEma = st.workEma * 0.9 + w * 0.1;
  st.over8 = w > 8 ? st.over8 + 1 : 0;
  st.over14 = w > 14 ? st.over14 + 1 : 0;
  if (st.over8 >= 5) st.fps30 = true;
  if (st.fps30 && st.workEma < 4) st.fps30 = false;
  if (st.over14 >= 5) { drawStaticNow(); return; }
  st.raf = requestAnimationFrame(tick);
}
function ensureLoop() {
  if (st.reduced || !st.active || !st.visible || document.hidden || !st.scene || st.raf) return;
  if (st.scene.state === "stale" || st.scene.state === "unavailable") return;
  st.lastNow = 0;
  st.raf = requestAnimationFrame(tick);
}
function stopLoop() {
  if (st.raf) { cancelAnimationFrame(st.raf); st.raf = 0; }
  st.lastNow = 0;
}

/* ---------------- DOM ---------------- */
function buildDom(container) {
  const chipGlyph = ui.h("span", { class: "dp-chip-glyph", attrs: { "aria-hidden": "true" } });
  const chipLabel = ui.h("span", {});
  const chip = ui.h("span", { class: "chip dp-chip" }, chipGlyph, chipLabel);
  const updated = ui.h("span", { class: "dp-updated", text: "Connecting…" });
  const head = ui.h("header", { class: "view-head dp-head" },
    ui.h("div", {},
      ui.h("p", { class: "kicker", text: "IV · live" }),
      ui.h("h1", { text: "The Drip" }),
      ui.h("p", { class: "panel-lead", text: "Live infusion — drip rate, bag level, cells and their real states from the read-only feed." })),
    ui.h("div", { class: "dp-head-actions" }, chip, updated));
  const bannerTitle = ui.h("strong", {});
  const bannerSub = ui.h("span", {});
  const bannerBtn = ui.button({ label: "Check now", kind: "secondary", onClick: () => { refreshNow(); } });
  const banner = ui.h("div", { class: "banner dp-banner", hidden: true }, ui.h("div", {}, bannerTitle, bannerSub), bannerBtn);
  const rateV = ui.h("b", { class: "dp-hud-v", text: "—" });
  const bagV = ui.h("b", { class: "dp-hud-v is-bag", text: "—" });
  const bagU = ui.h("span", { class: "dp-hud-u", text: "not measured" });
  const lineV = ui.h("b", { class: "dp-hud-line", text: "priming" });
  const hud = ui.h("div", { class: "dp-hud", attrs: { role: "group", "aria-label": "Live readout" } },
    ui.h("span", { class: "dp-hud-item" }, ui.h("span", { class: "dp-hud-k", text: "RATE" }), rateV, ui.h("span", { class: "dp-hud-u", text: "ev/min" })),
    ui.h("span", { class: "dp-hud-sep", attrs: { "aria-hidden": "true" } }),
    ui.h("span", { class: "dp-hud-item" }, ui.h("span", { class: "dp-hud-k", text: "BAG" }), bagV, bagU),
    ui.h("span", { class: "dp-hud-sep", attrs: { "aria-hidden": "true" } }),
    ui.h("span", { class: "dp-hud-item dp-hud-state" }, ui.h("span", { class: "dp-hud-k", text: "LINE" }), lineV));
  const sceneHost = ui.h("div", { class: "dp-scene-host" });
  const stage = ui.h("div", { class: "dp-stage" }, sceneHost, hud);
  const summary = ui.h("div", { class: "dp-summary", attrs: { "aria-label": "State counts" } });
  const cellsCount = ui.h("span", { class: "dp-cells-count", text: "—" });
  const cellList = ui.h("ul", { class: "dp-cell-list" });
  const restCount = ui.h("span", { class: "dp-rest-count" });
  const restRow = ui.h("div", { class: "dp-rest-row" });
  const cells = ui.h("section", { class: "dp-cells", attrs: { "aria-labelledby": "dp-cells-title" } },
    ui.h("div", { class: "dp-cells-head" }, ui.h("h2", { id: "dp-cells-title", text: "Cells" }), cellsCount),
    cellList,
    ui.h("div", { class: "dp-rest" }, ui.h("div", { class: "dp-rest-head" }, ui.h("h3", { text: "Resting cells" }), restCount), restRow));
  const main = ui.h("div", { class: "dp-main" }, stage, summary, cells);
  const railTotal = ui.h("span", { class: "dp-rail-total", text: "—" });
  const railToggleLabel = ui.h("span", { class: "dp-rail-toggle-label", text: "Collapse" });
  const railToggle = ui.h("button", { type: "button", class: "dp-rail-toggle", attrs: { "aria-expanded": "true", "aria-controls": "dp-rail-body", "aria-label": "Collapse tasks" } }, railToggleLabel, ui.icon("chev", 14));
  const railBody = ui.h("div", { class: "dp-rail-body", id: "dp-rail-body" }, ui.h("p", { class: "dp-rail-note", text: "Waiting for tasks…" }));
  const rail = ui.h("aside", { class: "dp-rail", attrs: { "aria-labelledby": "dp-tasks-title" } },
    ui.h("div", { class: "dp-rail-head" },
      ui.h("div", { class: "dp-rail-heading" }, ui.h("h2", { id: "dp-tasks-title", class: "dp-rail-title", text: "Tasks" }), railTotal),
      railToggle),
    railBody);
  const workspace = ui.h("div", { class: "dp-workspace" }, main, rail);
  const live = ui.h("p", { class: "sr-only", attrs: { role: "status", "aria-live": "polite" } });
  const rootEl = ui.h("div", { class: "dp-panel" }, head, banner, workspace, live);
  container.appendChild(rootEl);
  st.dom = { rootEl, chip, chipGlyph, chipLabel, updated, banner, bannerTitle, bannerSub, bannerBtn, rateV, bagV, bagU, lineV, sceneHost, summary, cellsCount, cellList, restCount, restRow, rail, railTotal, railToggle, railToggleLabel, railBody, live };
  railToggle.addEventListener("click", () => {
    const collapsed = rail.dataset.collapsed !== "true";
    setRailCollapsed(collapsed);
  });
  setRailCollapsed(st.phone);
}
function setRailCollapsed(collapsed) {
  const dom = st.dom;
  if (!dom) return;
  dom.rail.dataset.collapsed = collapsed ? "true" : "false";
  dom.rail.dataset.mode = st.phone ? "phone" : "desktop";
  dom.railToggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
  dom.railToggle.setAttribute("aria-label", collapsed ? "Expand tasks" : "Collapse tasks");
  dom.railToggleLabel.textContent = collapsed ? "Expand" : "Collapse";
}

function renderBanner(scene, effState) {
  const dom = st.dom, b = dom.banner;
  let tone = "neutral", title = "", sub = "", check = false, show = true;
  if (effState === "done") {
    tone = "good";
    title = "✓ Done: " + st.doneCount + (st.doneCount === 1 ? " session finished." : " sessions finished.");
    sub = "Flow flush.";
  } else if (effState === "working") show = false;
  else if (effState === "waiting") { tone = "warn"; title = "◌ Drip held"; sub = scene.waitingOnOwner > 0 ? "Waiting on the owner." : "Waiting on " + scene.waitingTasks + (scene.waitingTasks === 1 ? " task." : " tasks."); }
  else if (effState === "blocked") { tone = "bad"; title = "◆ Blocked: " + (scene.agent || "agent"); sub = "Flow clamped."; }
  else if (effState === "error") { tone = "bad"; title = "✕ Error: " + (scene.agent || "agent"); sub = "Flow clamped."; }
  else if (effState === "quota") { tone = "bad"; title = "✕ Quota reached"; sub = "Model quota or token limit reached — agents will reappear when usage resets."; }
  else if (effState === "idle") { title = "No agents running at this time."; sub = "The line is primed — a drop falls, and the drip resumes when an agent starts."; check = true; }
  else if (effState === "stale") { tone = "warn"; title = "! " + M.lastKnownLabel(scene).replace(/^l/, "L") + " · live feed unavailable"; sub = "Numbers frozen; no new drops or cells."; check = true; }
  else if (effState === "unavailable") { title = "○ Feed unavailable"; sub = "No data."; check = true; }
  else { title = "◌ Connecting to the drip…"; sub = ""; }
  b.hidden = !show;
  if (!show) return;
  b.className = "banner dp-banner" + (tone === "warn" ? " banner-warn" : tone === "bad" ? " banner-error" : "");
  b.setAttribute("data-tone", tone);
  stext(dom.bannerTitle, title);
  stext(dom.bannerSub, sub);
  dom.bannerBtn.hidden = !check;
}
function renderSummary(scene) {
  const dom = st.dom, c = scene.counts || {};
  const sig = [scene.state, c.working, c.blocked, c.error, c.idle, c.unknown, c.total, scene.waiting, scene.stale].join(",");
  if (sig === st.summarySig) return;
  st.summarySig = sig;
  ui.clear(dom.summary);
  const hide = scene.state === "unavailable" || scene.state === "boot";
  dom.summary.hidden = hide;
  if (hide) return;
  const add = (tone, text) => dom.summary.appendChild(ui.h("span", { class: "chip dp-pill " + TONE_CLASS[tone], text }));
  if (c.working) add("good", "● " + c.working + " working");
  if (c.blocked) add("bad", "◆ " + c.blocked + " blocked");
  if (c.error) add("bad", "✕ " + c.error + (c.error === 1 ? " error" : " errors"));
  if (scene.state === "waiting") add("warn", "◌ " + (scene.waitingOnOwner > 0 ? "waiting on owner" : scene.waitingTasks + " tasks waiting"));
  if (c.idle) add("neutral", "○ " + c.idle + " idle");
  if (c.unknown) add("neutral", "? " + c.unknown + " unknown");
  add("neutral", c.total + (c.total === 1 ? " session" : " sessions"));
  if (scene.stale) add("warn", "! last known");
}
function orbEl(o, small) {
  return ui.h("span", {
    class: "dp-orb" + (small ? " dp-orb-small" : ""),
    dataset: { colour: COLOURS[o.colourIndex] || "stone", state: o.state },
    attrs: { "aria-hidden": "true" },
  }, ui.icon(o.icon, small ? 13 : 16));
}
function renderCells(scene) {
  const dom = st.dom;
  const active = (scene.orbs || []).filter((o) => o.lane === "active");
  const rest = (scene.orbs || []).filter((o) => o.lane === "rest");
  const sig = scene.state + "|" + (scene.orbs || []).map((o) => [o.id, o.state, o.colourIndex, o.lane, o.name, o.icon, o.project || "", o.taskId || ""].join("~")).join("|") + "|" + scene.activeOverflow + "|" + scene.restOverflow + "|" + scene.activeCount;
  if (sig === st.cellsSig) return;
  st.cellsSig = sig;
  stext(dom.cellsCount, scene.state === "unavailable" ? "—" : scene.activeCount + (scene.activeOverflow ? " +" + scene.activeOverflow : "") + " active · " + scene.restCount + (scene.restOverflow ? " +" + scene.restOverflow : "") + " resting");
  ui.clear(dom.cellList);
  if (!active.length) {
    const msg = scene.state === "unavailable" ? "No cells — feed unavailable." : scene.state === "boot" ? "Waiting for cells…" : "No active cells.";
    dom.cellList.appendChild(ui.h("li", { class: "dp-cells-empty", text: msg }));
  } else {
    active.forEach((o) => {
      const meta = [ORB_WORD[o.state] || o.state, o.project, o.taskId].filter(Boolean).join(" · ");
      dom.cellList.appendChild(ui.h("li", { class: "dp-cell" },
        orbEl(o, false),
        ui.h("span", { class: "dp-cell-copy" }, ui.h("b", { class: "dp-cell-name", text: o.name }), ui.h("span", { class: "dp-cell-meta", text: meta }))));
    });
  }
  ui.clear(dom.restRow);
  stext(dom.restCount, rest.length ? rest.length + (scene.restOverflow ? " +" + scene.restOverflow + " more" : "") : "");
  if (!rest.length) {
    dom.restRow.appendChild(ui.h("span", { class: "dp-cells-empty", text: scene.state === "unavailable" ? "—" : scene.state === "boot" ? "" : "No resting cells." }));
  } else {
    rest.forEach((o) => dom.restRow.appendChild(ui.h("span", { class: "dp-rest-cell" }, orbEl(o, true), ui.h("span", { text: o.name }))));
    if (scene.restOverflow) dom.restRow.appendChild(ui.h("span", { class: "dp-rest-cell", text: "+" + scene.restOverflow }));
  }
}
function renderTasks(scene) {
  const dom = st.dom, tasks = scene.tasks;
  const sig = tasks ? [tasks.available, tasks.error, tasks.updated_at, JSON.stringify(tasks.counts), (tasks.groups && tasks.groups.running ? tasks.groups.running.length : 0), (tasks.groups && tasks.groups.waiting ? tasks.groups.waiting.length : 0), (tasks.groups && tasks.groups.backlog ? tasks.groups.backlog.length : 0), scene.stale].join("|") : "none";
  if (sig === st.tasksSig) return;
  st.tasksSig = sig;
  ui.clear(dom.railBody);
  if (!tasks) {
    dom.railTotal.textContent = "—";
    dom.railBody.appendChild(ui.h("p", { class: "dp-rail-note", text: "Tasks unavailable — task list not in this snapshot." }));
    return;
  }
  const counts = tasks.counts || {};
  const total = (counts.running || 0) + (counts.waiting || 0) + (counts.backlog || 0);
  dom.railTotal.textContent = tasks.available === false ? "—" : String(total);
  if (tasks.available === false) {
    dom.railBody.appendChild(ui.h("p", { class: "dp-rail-note", text: "Tasks unavailable — " + (tasks.error || "ledger unavailable") }));
    return;
  }
  const groups = tasks.groups || {};
  ["running", "waiting", "backlog"].forEach((group) => {
    const items = Array.isArray(groups[group]) ? groups[group] : [];
    const count = counts[group] || items.length;
    const g = ui.h("div", { class: "dp-task-group" },
      ui.h("div", { class: "dp-task-head" }, ui.h("h3", { text: group }), ui.h("span", { class: "dp-task-count", text: String(count) })));
    if (!items.length) g.appendChild(ui.h("p", { class: "dp-task-empty", text: "No " + group + " tasks." }));
    items.slice(0, 5).forEach((item) => {
      const row = ui.h("div", { class: "dp-task-item", dataset: { group } });
      row.appendChild(ui.h("span", { class: "dp-task-id", text: item.id || "—" }));
      row.appendChild(ui.h("span", { class: "dp-task-title", text: item.title || "Untitled task" }));
      const meta = [item.owner, item.status].filter(Boolean).join(" · ");
      if (meta) row.appendChild(ui.h("span", { class: "dp-task-meta", text: meta }));
      g.appendChild(row);
    });
    dom.railBody.appendChild(g);
  });
  dom.railBody.appendChild(ui.h("p", { class: "dp-rail-foot", text: "From work/ledger.md · updated " + (M.formatClock(tasks.updated_at) || "—") + (scene.stale ? " · last known" : "") }));
}
function updatedText(scene) {
  if (scene.state === "stale") return "Last known " + (M.formatClock(scene.lastKnownAt) || "—");
  if (scene.state === "unavailable") return "No data";
  if (scene.state === "boot") return "Connecting…";
  const clock = M.formatClock(scene.generatedAt || scene.lastKnownAt);
  return clock ? "Updated " + clock : "—";
}
function renderUi(scene, effState) {
  const dom = st.dom;
  if (!dom) return;
  const meta = M.stateMeta(effState);
  let label = meta.label;
  if ((effState === "blocked" || effState === "error") && scene.agent) label += " · " + scene.agent;
  if (effState === "done" && st.doneCount > 1) label += " · " + st.doneCount;
  stext(dom.chipGlyph, meta.glyph);
  stext(dom.chipLabel, label);
  dom.chip.className = "chip dp-chip " + (TONE_CLASS[meta.tone] || "chip-neutral");
  dom.chip.setAttribute("data-tone", meta.tone);
  stext(dom.updated, updatedText(scene));
  stext(dom.rateV, M.formatRate(scene.state === "unavailable" ? null : scene.rate));
  stext(dom.bagV, scene.bagMeasured ? M.formatBag(scene.bag) : "—");
  stext(dom.bagU, scene.bagMeasured ? scene.bagLabel : "not measured");
  stext(dom.lineV, meta.hud);
  renderBanner(scene, effState);
  renderSummary(scene);
  renderCells(scene);
  renderTasks(scene);
  // single polite live region: state changes immediate; rate/agent count changes throttled 15 s
  const sentence = M.sentenceFor(scene, { done: effState === "done" ? st.doneCount : 0 });
  const stateKey = effState + "|" + (scene.agent || "") + "|" + (effState === "done" ? st.doneCount : 0);
  const stateChanged = stateKey !== st.liveState;
  st.liveState = stateKey;
  if (sentence !== st.liveText) {
    const t = Date.now();
    if (stateChanged || t - st.liveAt >= 15000) {
      dom.live.textContent = sentence;
      st.liveText = sentence;
      st.liveAt = t;
    }
  }
}

/* ---------------- data + lifecycle ---------------- */
function applyScene(scene) {
  const prevScene = st.scene;
  const prevState = prevScene ? prevScene.state : null;
  st.scene = scene;
  const effState = st.doneUntil && Date.now() < st.doneUntil ? "done" : scene.state;
  const frozen = scene.state === "unavailable" || scene.state === "stale" || scene.state === "quota";
  const targetRate = frozen || scene.rateEma == null ? 0 : scene.rateEma;
  if (st.lastAppliedRate === null || M.shouldRecomputeInterval(st.lastAppliedRate, targetRate)) {
    const next = M.dropIntervalMs(targetRate);
    st.phase = M.rescalePhase(st.phase || 0, st.interval || next, next);
    st.interval = next;
    st.lastAppliedRate = targetRate;
    st.travel = M.tubeTravelMs(targetRate);
  }
  const now = st.lastNow || performance.now();
  if (scene.done > 0) {
    st.doneUntil = Date.now() + DONE_MS;
    st.doneCount = scene.done;
    st.burstStart = st.reduced || frozen ? null : now;
    scheduleDoneTimer();
  }
  if (prevState !== scene.state) {
    if (scene.state === "blocked" || scene.state === "error") st.alertStart = now;
    if (scene.state !== "working") st.eventSinceImpact = false;
  }
  if (scene.events && scene.events.length && scene.state === "working") {
    for (let i = 0; i < scene.events.length; i++) {
      const ev = scene.events[i];
      st.lastColour = ev.colourIndex;
      if (!st.reduced) {
        M.spawn(st.sys, "bag", ev.colourIndex, M.STAGE_MS.bag, now);
        if (M.spawn(st.sys, "tube", ev.colourIndex, st.travel, now)) st.eventSinceImpact = true;
      }
    }
  }
  if (st.lastColour === null || st.lastColour === undefined) st.lastColour = lastColour(scene);
  const eff = st.doneUntil && Date.now() < st.doneUntil ? "done" : scene.state;
  renderUi(scene, eff);
  if (st.reduced || frozen) {
    stopLoop();
    drawStaticNow();
  } else {
    ensureLoop();
  }
}
function scheduleDoneTimer() {
  if (st.doneTimer) clearTimeout(st.doneTimer);
  st.doneTimer = setTimeout(() => {
    st.doneTimer = null;
    if (st.doneUntil && Date.now() < st.doneUntil) return;
    st.doneUntil = 0;
    st.doneCount = 0;
    if (!st.scene) return;
    renderUi(st.scene, st.scene.state);
    if (st.reduced || st.scene.state === "stale" || st.scene.state === "unavailable") drawStaticNow();
  }, DONE_MS + 20);
}
async function loadSnapshot(opts) {
  const options = opts || {};
  try {
    const res = await Promise.all([
      ui.api.get("/api/plugins/floor"),
      ui.api.get("/api/plugins/status/status").catch(() => null),
    ]);
    if (res[1]) st.status = res[1];
    st.snapshot = res[0];
    st.fetchError = null;
    st.lastSnapshotAt = Date.now();
    if (res[0] && res[0].poll && res[0].poll.interval_ms) st.intervalMs = clampPoll(res[0].poll.interval_ms);
    applyScene(M.payloadToScene(res[0], null, st.scene, { nowMs: Date.now(), status: st.status }));
  } catch (err) {
    handleFetchError(err);
  }
  if (!options.silent) scheduleFeed();
}
function handleFetchError(err) {
  st.fetchError = (err && err.message) || "Request failed";
  applyScene(M.payloadToScene(null, null, st.scene, { nowMs: Date.now(), fetchError: true }));
}
async function pollFeed() {
  st.feedTimer = null;
  if (!st.active) return;
  if (document.hidden || !st.visible) { scheduleFeed(1000); return; }
  try {
    if (!st.snapshot) {
      await loadSnapshot({ silent: true });
    } else if (st.scene && st.scene.revision !== null && st.scene.revision !== undefined) {
      const feed = await ui.api.get("/api/plugins/floor/feed?since=" + encodeURIComponent(String(st.scene.revision)));
      if (feed && feed.interval_ms) st.intervalMs = clampPoll(feed.interval_ms);
      if (feed && (feed.reset || feed.since_applied === false)) {
        applyScene(M.payloadToScene(st.snapshot, feed, st.scene, { nowMs: Date.now(), status: st.status }));
        await loadSnapshot({ silent: true });
      } else {
        st.fetchError = null;
        applyScene(M.payloadToScene(st.snapshot, feed, st.scene, { nowMs: Date.now(), status: st.status }));
      }
    } else await loadSnapshot({ silent: true });
    if (st.snapshot && Date.now() - st.lastSnapshotAt >= SNAPSHOT_MS) await loadSnapshot({ silent: true });
  } catch (err) {
    handleFetchError(err);
  }
  scheduleFeed();
}
function scheduleFeed(delay) {
  if (st.feedTimer) { clearTimeout(st.feedTimer); st.feedTimer = null; }
  if (!st.active) return;
  const wait = delay !== undefined ? delay : (st.fetchError ? Math.max(st.intervalMs, RETRY_MS) : st.intervalMs);
  st.feedTimer = setTimeout(pollFeed, wait);
}
async function refreshNow() {
  st.fetchError = null;
  await loadSnapshot({ silent: false });
}

const st = {
  scene: null, snapshot: null, status: null, fetchError: null, lastSnapshotAt: 0, active: false, ready: false,
  intervalMs: 1000, feedTimer: null, doneTimer: null, refs: null, phone: false, reduced: false, motionMq: null,
  phoneMq: null, visible: true, raf: 0, lastNow: 0, phase: 0, interval: 6000, travel: 3200, lastAppliedRate: null,
  sys: M.createBubbleSystem(), sampler: null, _pt: null, orbPos: ORB_POS, lastColour: null, eventSinceImpact: false,
  burstStart: null, doneUntil: 0, doneCount: 0, alertStart: null, wakeAt: [], workCount: 0, over8: 0, over14: 0,
  fps30: false, workEma: 0, dom: null, io: null, visibilityHandler: null, mediaListeners: [], liveText: "",
  liveAt: 0, liveState: null, summarySig: "", cellsSig: "", tasksSig: "",
};

export function createPanel(ctx) {
  ensureStyle("/plugins/drip/drip.css");
  function attachMedia() {
    if (!window.matchMedia) return;
    st.phoneMq = window.matchMedia("(max-width: 760px)");
    st.motionMq = window.matchMedia("(prefers-reduced-motion: reduce)");
    st.phone = st.phoneMq.matches;
    st.reduced = st.motionMq.matches;
    const onPhone = () => {
      st.phone = st.phoneMq.matches;
      if (!st.dom) return;
      buildScene();
      if (st.phone) setRailCollapsed(true);
      if (!st.scene) return;
      renderUi(st.scene, st.doneUntil && Date.now() < st.doneUntil ? "done" : st.scene.state);
      if (st.reduced || st.scene.state === "stale" || st.scene.state === "unavailable") drawStaticNow();
      else ensureLoop();
    };
    const onMotion = () => {
      st.reduced = st.motionMq.matches;
      if (st.reduced) { stopLoop(); drawStaticNow(); } else ensureLoop();
    };
    [st.phoneMq, st.motionMq].forEach((mq, i) => {
      const fn = i === 0 ? onPhone : onMotion;
      if (mq.addEventListener) mq.addEventListener("change", fn);
      else if (mq.addListener) mq.addListener(fn);
      st.mediaListeners.push([mq, fn]);
    });
  }
  function detachMedia() {
    st.mediaListeners.forEach(([mq, fn]) => {
      if (mq.removeEventListener) mq.removeEventListener("change", fn);
      else if (mq.removeListener) mq.removeListener(fn);
    });
    st.mediaListeners = [];
  }
  return {
    async mount(container) {
      attachMedia();
      buildDom(container);
      buildScene();
      st.active = true;
      if (st.dom.rail && st.phone) setRailCollapsed(true);
      st.visibilityHandler = () => {
        if (document.hidden) { stopLoop(); return; }
        if (st.reduced || (st.scene && (st.scene.state === "stale" || st.scene.state === "unavailable"))) drawStaticNow();
        else ensureLoop();
        if (st.active) scheduleFeed(60);
      };
      document.addEventListener("visibilitychange", st.visibilityHandler);
      if (window.IntersectionObserver && st.dom.rootEl) {
        st.io = new IntersectionObserver((entries) => {
          const visible = entries.some((e) => e.isIntersecting);
          if (visible === st.visible) return;
          st.visible = visible;
          if (!visible) stopLoop();
          else if (st.reduced) drawStaticNow();
          else ensureLoop();
        }, { threshold: 0.05 });
        st.io.observe(st.dom.rootEl);
      }
      applyScene(M.payloadToScene(null, null, null, { nowMs: Date.now() }));
      await loadSnapshot({ silent: false });
    },
    onShow() {
      st.active = true;
      if (st.snapshot && Date.now() - st.lastSnapshotAt > 5000) loadSnapshot({ silent: false });
      scheduleFeed(200);
      ensureLoop();
    },
    onHide() {
      st.active = false;
      if (st.feedTimer) { clearTimeout(st.feedTimer); st.feedTimer = null; }
      stopLoop();
    },
    async onRefresh() { await refreshNow(); },
    async refresh() { await refreshNow(); },
    unmount() {
      st.active = false;
      if (st.feedTimer) { clearTimeout(st.feedTimer); st.feedTimer = null; }
      if (st.doneTimer) { clearTimeout(st.doneTimer); st.doneTimer = null; }
      stopLoop();
      if (st.io) { st.io.disconnect(); st.io = null; }
      detachMedia();
      if (st.visibilityHandler) document.removeEventListener("visibilitychange", st.visibilityHandler);
      st.visibilityHandler = null;
    },
  };
}
