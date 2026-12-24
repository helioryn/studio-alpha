/* Studio Dashboard — plugin shell (main window): frame, manifest nav, pane host/router, shared UI kit.
 * Feature code lives in self-contained plugin panels (/plugins/<id>/static/panel.js), loaded via
 * GET /api/plugins (manifest nav {label, icon, order}, enabled, static_base, panes[0].kind).
 * Primary nav shortcuts come from StudioCore.PRIMARY_IDS; every other enabled plugin comes from manifests.
 * Legacy read routes (/api/status, /api/releases) remain on the server for older clients only. */
import * as ui from "./ui.js";

const C = window.StudioCore;

const state = {
  registry: null,
  model: null,
  currentId: null,
  loadError: null,
  panels: new Map(),
  asOf: "",
  refreshing: false,
  sheetOpen: false,
  sheetKeyHandler: null,
  sheetPreviousFocus: null,
};

function paneHost() {
  return ui.byId("pane");
}

function setAsOf(iso) {
  state.asOf = iso || "";
  const el = ui.byId("asof");
  if (el) el.textContent = state.asOf ? "As of " + C.fmtTime(state.asOf) : "";
}

// --- navigation generated from plugin manifests --------------------------
function navButton(plugin, cls) {
  const btn = ui.h("button", {
    type: "button",
    class: cls,
    dataset: { plugin: plugin.id },
    attrs: { title: plugin.description || plugin.label },
  });
  btn.appendChild(ui.icon(plugin.icon, 15));
  btn.appendChild(ui.h("span", { text: plugin.label }));
  btn.addEventListener("click", () => navigate(plugin.id));
  return btn;
}

function bottomButton(plugin) {
  const btn = ui.h("button", {
    type: "button",
    class: "bb-item",
    dataset: { plugin: plugin.id },
    attrs: { "aria-label": plugin.label, title: plugin.description || plugin.label },
  });
  btn.appendChild(ui.icon(plugin.icon, 22));
  btn.appendChild(ui.h("span", { text: plugin.label }));
  btn.addEventListener("click", () => navigate(plugin.id));
  return btn;
}

function renderNav() {
  const desktop = ui.clear(ui.byId("nav-desktop"));
  const bottom = ui.clear(ui.byId("nav-bottom"));
  if (!desktop || !bottom) return;
  // Registry unavailable: leave the nav empty (the pane shows the registry error + Retry).
  if (!state.model) return;
  const model = state.model;
  model.primary.forEach((p) => desktop.appendChild(navButton(p, "tab")));
  if (model.secondary.length) {
    desktop.appendChild(ui.h("span", { class: "nav-sep", attrs: { "aria-hidden": "true" } }));
    model.secondary.forEach((p) => desktop.appendChild(navButton(p, "tab tab-secondary")));
  }
  model.primary.forEach((p) => bottom.appendChild(bottomButton(p)));
  if (model.secondary.length) {
    const more = ui.h("button", {
      type: "button",
      class: "bb-item bb-more",
      attrs: { "aria-label": "More panels", "aria-haspopup": "dialog", "aria-expanded": "false" },
    });
    more.appendChild(ui.icon("more", 22));
    more.appendChild(ui.h("span", { text: "More" }));
    more.addEventListener("click", openMoreSheet);
    bottom.appendChild(more);
  }
  syncNavActive();
}

function syncNavActive() {
  document.querySelectorAll("#nav-desktop [data-plugin]").forEach((btn) => {
    const active = btn.dataset.plugin === state.currentId;
    btn.classList.toggle("is-active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
  const model = state.model;
  let secondaryActive = false;
  if (model && model.secondary) secondaryActive = model.secondary.some((p) => p.id === state.currentId);
  document.querySelectorAll("#nav-bottom .bb-item[data-plugin]").forEach((btn) => {
    const active = btn.dataset.plugin === state.currentId;
    btn.classList.toggle("is-active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
  const moreBtn = document.querySelector("#nav-bottom .bb-more");
  if (moreBtn) moreBtn.classList.toggle("is-active", secondaryActive);
}

// --- "More" sheet (phone) for secondary plugins --------------------------
function closeMoreSheet() {
  if (state.sheetKeyHandler) {
    document.removeEventListener("keydown", state.sheetKeyHandler);
    state.sheetKeyHandler = null;
  }
  const root = ui.byId("modal-root");
  const backdrop = root ? root.querySelector(".sheet-backdrop") : null;
  if (backdrop && backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
  state.sheetOpen = false;
  const moreBtn = document.querySelector("#nav-bottom .bb-more");
  if (moreBtn) moreBtn.setAttribute("aria-expanded", "false");
  if (state.sheetPreviousFocus && state.sheetPreviousFocus.focus) {
    try { state.sheetPreviousFocus.focus(); } catch (_) { /* ignore */ }
  }
  state.sheetPreviousFocus = null;
}

function openMoreSheet() {
  if (!state.model || state.sheetOpen) return;
  const root = ui.byId("modal-root");
  if (!root) return;
  state.sheetOpen = true;
  state.sheetPreviousFocus = document.activeElement;
  const moreBtn = document.querySelector("#nav-bottom .bb-more");
  if (moreBtn) moreBtn.setAttribute("aria-expanded", "true");

  const backdrop = ui.h("div", { class: "sheet-backdrop" });
  const sheet = ui.h("div", { class: "more-sheet", attrs: { role: "dialog", "aria-modal": "true", "aria-labelledby": "more-title" } });
  const head = ui.h("div", { class: "sheet-head" });
  head.appendChild(ui.h("h2", { id: "more-title", text: "More panels" }));
  const closeBtn = ui.h("button", { type: "button", class: "icon-btn", attrs: { "aria-label": "Close more panels" } });
  closeBtn.appendChild(ui.icon("close", 16));
  closeBtn.addEventListener("click", closeMoreSheet);
  head.appendChild(closeBtn);
  sheet.appendChild(head);

  const list = ui.h("div", { class: "more-list" });
  state.model.secondary.forEach((p) => {
    const item = ui.h("button", {
      type: "button",
      class: "more-item" + (p.id === state.currentId ? " is-active" : ""),
      dataset: { plugin: p.id },
    });
    item.appendChild(ui.icon(p.icon, 20));
    const copy = ui.h("span", { class: "more-copy" });
    copy.appendChild(ui.h("strong", { text: p.label }));
    if (p.description) copy.appendChild(ui.h("span", { class: "more-desc", text: p.description }));
    item.appendChild(copy);
    item.addEventListener("click", () => {
      closeMoreSheet();
      navigate(p.id);
    });
    list.appendChild(item);
  });
  if (!state.model.secondary.length) list.appendChild(ui.h("p", { class: "sheet-note", text: "No other panels are enabled." }));
  sheet.appendChild(list);

  if (state.model.disabled.length) {
    const disabledNames = state.model.disabled.map((p) => p.label).join(", ");
    sheet.appendChild(ui.h("p", { class: "sheet-note", text: "Disabled: " + disabledNames + " — enable in Settings." }));
  }
  if (state.model.loadErrors.length) {
    sheet.appendChild(ui.h("p", { class: "sheet-note", text: "Plugin load warnings: " + state.model.loadErrors.join("; ") }));
  }
  backdrop.appendChild(sheet);
  root.appendChild(backdrop);

  // Focus trap + Escape; closeMoreSheet() always removes this listener (close button, item, backdrop, Escape).
  function onKey(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeMoreSheet();
      return;
    }
    if (e.key === "Tab") {
      const focusables = Array.from(sheet.querySelectorAll("button:not([disabled])"));
      if (!focusables.length) return;
      const idx = focusables.indexOf(document.activeElement);
      if (e.shiftKey && idx <= 0) { e.preventDefault(); focusables[focusables.length - 1].focus(); }
      else if (!e.shiftKey && idx === focusables.length - 1) { e.preventDefault(); focusables[0].focus(); }
    }
  }
  state.sheetKeyHandler = onKey;
  document.addEventListener("keydown", onKey);
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) closeMoreSheet();
  });
  const first = list.querySelector("button");
  window.setTimeout(() => { try { (first || closeBtn).focus(); } catch (_) { /* ignore */ } }, 30);
}

// --- pane host/router ----------------------------------------------------
function navigate(pluginId) {
  if (!state.model) return;
  const hash = C.routeHash(pluginId);
  if (location.hash !== hash) {
    location.hash = hash;
  } else {
    showRoute();
  }
}

function hidePanelNodes() {
  const host = paneHost();
  if (!host) return;
  host.querySelectorAll(":scope > .panel-view").forEach((node) => { node.hidden = true; });
  const loading = ui.byId("shell-loading");
  if (loading) loading.hidden = true;
}

function removeTransientStates() {
  const host = paneHost();
  if (!host) return;
  host.querySelectorAll(":scope > .shell-state").forEach((node) => node.remove());
}

function showShellState(plugin, builder) {
  removeTransientStates();
  const host = paneHost();
  const section = ui.h("section", { class: "panel-view shell-state", dataset: { plugin: plugin ? plugin.id : "" } });
  builder(section);
  host.appendChild(section);
  return section;
}

function makeCtx(plugin) {
  return {
    plugin,
    get registry() { return state.registry; },
    get model() { return state.model; },
    ui,
    core: C,
    navigate,
    reloadRegistry,
    setAsOf,
    toast: ui.toast,
    announce: ui.announce,
    confirm: ui.modalConfirm,
    pluginEnabled: (id) => Boolean(state.model && state.model.byId[id] && state.model.byId[id].enabled),
    isActive: () => state.currentId === plugin.id,
  };
}

async function mountPlugin(plugin, container) {
  container.appendChild(ui.skeleton(3, true));
  try {
    const mod = await import(plugin.staticBase + "panel.js");
    const factory = mod.createPanel || mod.default;
    if (typeof factory !== "function") throw new Error("panel.js must export createPanel(ctx)");
    const ctx = makeCtx(plugin);
    const instance = factory(ctx);
    if (!instance || typeof instance.mount !== "function") throw new Error("createPanel(ctx) must return { mount(container) }");
    ui.clear(container);
    await instance.mount(container);
    state.panels.set(plugin.id, { container, instance });
    if (state.currentId === plugin.id && instance.onShow) {
      try { instance.onShow(); } catch (_) { /* ignore */ }
    }
  } catch (err) {
    ui.clear(container);
    container.appendChild(ui.errorState({
      title: "Couldn't load " + plugin.label,
      text: (err && err.message ? err.message : String(err)) || "The plugin panel failed to load.",
      retryLabel: "Try again",
      onRetry: () => {
        state.panels.delete(plugin.id);
        container.remove();
        showPlugin(plugin.id);
      },
    }));
  }
}

// Unmount a panel and remove its container (called on every route change and when a plugin is disabled).
function teardownPanel(id) {
  const entry = state.panels.get(id);
  if (!entry) return;
  try { if (entry.instance.onHide) entry.instance.onHide(); } catch (_) { /* ignore */ }
  try { if (entry.instance.unmount) entry.instance.unmount(); } catch (_) { /* ignore */ }
  if (entry.container && entry.container.parentNode) entry.container.parentNode.removeChild(entry.container);
  state.panels.delete(id);
}

function showPlugin(id) {
  if (!state.model) return;
  const host = paneHost();
  const plugin = state.model.byId[id];
  const previousId = state.currentId;
  if (previousId && previousId !== id) teardownPanel(previousId);
  state.currentId = id;
  syncNavActive();
  removeTransientStates();
  hidePanelNodes();
  if (host) host.scrollTop = 0;
  window.scrollTo(0, 0);

  if (!plugin) {
    teardownPanel(id);
    showShellState(null, (section) => {
      section.appendChild(ui.errorState({ title: "Panel not found", text: "That panel isn't in the plugin registry." }));
    });
    return;
  }
  if (!plugin.enabled) {
    teardownPanel(id);
    const settingsEnabled = state.model.byId.settings && state.model.byId.settings.enabled;
    showShellState(plugin, (section) => {
      const box = ui.emptyState({
        title: plugin.label + " is disabled",
        text: "This plugin is turned off in Settings. Enable it to bring its panel and actions back.",
        action: settingsEnabled ? ui.button({ label: "Open Settings", kind: "primary", iconName: "settings", onClick: () => navigate("settings") }) : null,
      });
      section.appendChild(box);
    });
    return;
  }
  if (!plugin.staticBase) {
    teardownPanel(id);
    showShellState(plugin, (section) => {
      section.appendChild(ui.errorState({
        title: plugin.label + " has no panel module",
        text: "This plugin didn't ship static/panel.js, so the shell has nothing to display for it.",
      }));
    });
    return;
  }

  const existing = state.panels.get(id);
  if (existing) {
    existing.container.hidden = false;
    if (existing.instance.onShow) {
      try { existing.instance.onShow(); } catch (_) { /* ignore */ }
    }
    return;
  }
  const container = ui.h("section", { class: "panel-view", dataset: { plugin: id }, attrs: { "aria-label": plugin.label } });
  host.appendChild(container);
  mountPlugin(plugin, container);
}

function showRoute() {
  if (!state.model) return;
  const id = C.resolveRoute(location.hash, state.model);
  if (location.hash !== C.routeHash(id)) {
    try { history.replaceState(null, "", C.routeHash(id)); } catch (_) { /* ignore */ }
  }
  showPlugin(id);
}

// --- registry / refresh --------------------------------------------------
async function loadRegistry() {
  try {
    const data = await ui.api.get("/api/plugins");
    state.registry = data;
    state.model = C.shellModel(data, { primary: C.PRIMARY_IDS });
    state.loadError = null;
    return true;
  } catch (err) {
    state.loadError = err;
    return false;
  }
}

async function reloadRegistry() {
  const ok = await loadRegistry();
  if (!ok) {
    ui.toast("Couldn't reload plugins: " + (state.loadError && state.loadError.message ? state.loadError.message : "unknown error"), "bad");
    return false;
  }
  renderNav();
  if (state.model.byId[state.currentId] && !state.model.byId[state.currentId].enabled) {
    showPlugin(state.currentId);
  } else {
    syncNavActive();
  }
  return true;
}

function renderShellLoadError(err) {
  const host = ui.clear(paneHost());
  const section = ui.h("section", { class: "panel-view shell-state", dataset: { plugin: "" } });
  const message = err && err.message ? err.message : "The plugin registry didn't respond.";
  section.appendChild(ui.errorState({
    title: "Can't load plugins",
    text: "GET /api/plugins failed: " + message + ". Check the server and try again.",
    retryLabel: "Retry",
    onRetry: async () => {
      const ok = await loadRegistry();
      if (ok) {
        renderNav();
        showRoute();
      } else {
        renderShellLoadError(state.loadError);
      }
    },
  }));
  host.appendChild(section);
}

async function refreshAll() {
  if (state.refreshing) return;
  const btn = ui.byId("refresh-btn");
  const label = ui.byId("refresh-label");
  state.refreshing = true;
  if (btn) { btn.disabled = true; btn.classList.add("is-busy"); }
  if (label) label.textContent = "Refreshing…";
  try {
    const payload = await ui.api.post("/api/refresh", {});
    if (payload && (payload.as_of || (payload.status && payload.status.generated_at))) {
      setAsOf(payload.as_of || payload.status.generated_at);
    }
    const entry = state.panels.get(state.currentId);
    if (entry && typeof entry.instance.onRefresh === "function") {
      await entry.instance.onRefresh(payload);
    } else if (entry && typeof entry.instance.refresh === "function") {
      await entry.instance.refresh(payload);
    }
    ui.toast("Refreshed", "good", 2400);
    ui.announce("Dashboard refreshed.");
  } catch (err) {
    ui.toast("Refresh failed: " + (err && err.message ? err.message : "unknown error"), "bad");
  } finally {
    state.refreshing = false;
    if (btn) { btn.disabled = false; btn.classList.remove("is-busy"); }
    if (label) label.textContent = "Refresh";
  }
}

async function boot() {
  const refreshBtn = ui.byId("refresh-btn");
  if (refreshBtn) refreshBtn.addEventListener("click", refreshAll);
  window.addEventListener("hashchange", showRoute);
  const ok = await loadRegistry();
  if (!ok) {
    renderNav();
    renderShellLoadError(state.loadError);
    return;
  }
  renderNav();
  if (state.model && state.model.loadErrors && state.model.loadErrors.length) {
    ui.toast("Plugin load warnings: " + state.model.loadErrors.join("; "), "amber", 7000);
  }
  showRoute();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
else boot();
