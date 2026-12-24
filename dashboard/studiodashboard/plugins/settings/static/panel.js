/* Settings & access ("Gusset") plugin panel — settings form (plugins, Ask model/agent, cache TTL),
 * redacted overview (app/config/checks/capabilities/permissions/access/audit/host).
 * Data: GET /api/plugins/settings/overview, GET/POST /api/plugins/settings/settings. */
import * as ui from "/ui.js";
import { ensureStyle } from "/ui.js";

const C = window.StudioCore;

export function createPanel(ctx) {
  let root = null;
  let el = {};
  let active = false;

  const st = {
    overview: null,
    settings: null,
    draft: null,
    models: null,
    modelsLoading: false,
    modelMode: "auto",
    modelQuery: "",
    fieldErrors: {},
    banner: null, // { tone: 'error'|'good'|'info', text }
    loading: true,
    loadError: null,
    saving: false,
    fieldRefs: {},
  };

  function build() {
    ensureStyle("/plugins/settings/panel.css");
    root = ui.h("div", { class: "view settings-panel" });
    el.head = ui.panelHead({
      kicker: "Gusset",
      title: ctx.plugin.name || "Settings & access",
      lead: "Everything the dashboard can see and change: plugins, Ask model/agent, cache TTL, capabilities, permissions, health checks, audit and host info. Secrets are always redacted.",
      actions: ui.button({ label: "Reload", kind: "secondary", iconName: "refresh", onClick: () => reloadClicked() }),
      id: "settings-title",
    });
    el.asof = ui.h("p", { class: "asof" });
    el.head.appendChild(el.asof);
    root.appendChild(el.head);

    el.errorBanner = ui.h("div", { class: "banner banner-error", role: "alert", hidden: true });
    root.appendChild(el.errorBanner);
    el.loadingEl = ui.skeleton(4, true);
    root.appendChild(el.loadingEl);
    el.content = ui.h("div", { class: "settings-content", hidden: true });

    // --- settings form ---------------------------------------------------
    el.formCard = ui.h("section", { class: "settings-card", attrs: { "aria-labelledby": "settings-form-title" } });
    el.formCard.appendChild(ui.h("p", { class: "kicker", text: "Dashboard" }));
    el.formCard.appendChild(ui.h("h2", { id: "settings-form-title", text: "Settings" }));
    el.formBanner = ui.h("div", { class: "form-banner", role: "status", hidden: true });
    el.formCard.appendChild(el.formBanner);
    el.formBody = ui.h("div", { class: "settings-form-body" });
    el.formCard.appendChild(el.formBody);
    el.formActions = ui.h("div", { class: "form-actions" });
    el.saveHint = ui.h("span", { class: "form-hint" });
    el.resetBtn = ui.button({ label: "Reset", kind: "secondary", onClick: () => resetDraft() });
    el.saveBtn = ui.button({ label: "Save changes", kind: "primary", onClick: () => saveSettings() });
    el.formActions.appendChild(el.saveBtn);
    el.formActions.appendChild(el.resetBtn);
    el.formActions.appendChild(el.saveHint);
    el.formCard.appendChild(el.formActions);
    el.content.appendChild(el.formCard);

    // --- overview sections ----------------------------------------------
    el.overviewWrap = ui.h("div", { class: "settings-overview" });
    el.content.appendChild(el.overviewWrap);
    root.appendChild(el.content);
  }

  // --- settings form render -----------------------------------------------
  function pluginLabel(plugin) {
    const nav = plugin.nav || {};
    return nav.label || plugin.name || plugin.id;
  }

  function focusModeRadio(mode) {
    const radio = document.getElementById("setting-model-mode-" + mode);
    if (radio && typeof radio.focus === "function") radio.focus();
  }

  function setModelMode(mode) {
    if (!st.draft) return;
    const next = mode === "manual" ? "manual" : "auto";
    st.modelMode = next;
    st.draft.model_mode = next;
    if (next === "auto") {
      st.draft.ask_model = "auto";
    } else if (C.settingsModelMode(st.draft.ask_model) !== "manual") {
      const values = (st.settings && st.settings.values) || {};
      const fallback = values.ask_model_effective || (st.models && st.models.auto && st.models.auto.model) || "";
      st.draft.ask_model = fallback === "auto" ? "" : String(fallback || "");
    }
    st.fieldErrors.ask_model = "";
    renderForm();
    focusModeRadio(next);
  }

  function refreshModels() {
    if (st.modelsLoading) return;
    st.modelsLoading = true;
    renderForm();
    ui.api.get("/api/plugins/settings/models?refresh=1").then((modelsRes) => {
      st.models = modelsRes;
      return ui.api.get("/api/plugins/settings/overview").then((overview) => {
        st.overview = overview;
        if (st.overview) st.overview.settings = st.settings;
      });
    }).then(() => {
      st.modelsLoading = false;
      renderForm();
      renderOverview();
      const autoModel = st.models && st.models.auto && st.models.auto.model;
      const msg = st.models && st.models.error
        ? "Model list refreshed with a warning: " + st.models.error
        : "Model list refreshed — OpenCode default: " + (autoModel || "unresolved (OpenCode will pick)");
      ctx.toast(msg, st.models && st.models.error ? "amber" : "good", 4200);
      ctx.announce(msg);
    }).catch((err) => {
      st.modelsLoading = false;
      const msg = "Could not refresh the model list: " + ((err && err.message) || "request failed");
      st.models = Object.assign({}, st.models || {}, { error: msg, stale: Boolean(st.models && st.models.models && st.models.models.length) });
      renderForm();
      ctx.toast(msg, "bad", 5200);
      ctx.announce(msg);
    });
  }

  function buildModelGroup(values, defaults, overrides) {
    const group = ui.h("fieldset", { class: "settings-group settings-model" });
    group.appendChild(ui.h("legend", { text: "Model" }));
    group.appendChild(ui.h("p", {
      class: "field-help",
      id: "setting-model-help",
      text: "Model for Ask the Master and decision wakes. Auto (default) uses OpenCode's configured default model (whatever provider key you set up). Choose a model to pin a specific provider/model.",
    }));

    const effective = values.ask_model_effective || (st.models && st.models.auto && st.models.auto.model) || "—";
    const effectiveRow = ui.h("p", { class: "model-effective" });
    effectiveRow.appendChild(ui.h("span", { class: "model-effective-label", text: "Effective now: " }));
    effectiveRow.appendChild(ui.h("span", { class: "mono", text: effective }));
    effectiveRow.appendChild(ui.chip(C.isAutoModel(values.ask_model) ? "Auto" : "Manual", C.isAutoModel(values.ask_model) ? "neutral" : "amber"));
    group.appendChild(effectiveRow);

    // Mode radios (segmented, native keyboard support).
    const modeWrap = ui.h("div", { class: "model-mode-block" });
    modeWrap.appendChild(ui.h("span", { class: "field-label", id: "setting-model-mode-label", text: "Model selection" }));
    const modeRow = ui.h("div", { class: "model-mode-row", attrs: { role: "radiogroup", "aria-labelledby": "setting-model-mode-label" } });
    [
      { value: "auto", label: "OpenCode default (recommended)", help: "Use whatever default model OpenCode resolves" },
      { value: "manual", label: "Choose a model", help: "Pin a specific provider/model" },
    ].forEach((opt) => {
      const labelEl = ui.h("label", { class: "model-mode-option", dataset: { mode: opt.value } });
      const input = ui.h("input", {
        type: "radio",
        name: "ask-model-mode",
        id: "setting-model-mode-" + opt.value,
        value: opt.value,
      });
      input.checked = st.modelMode === opt.value;
      input.addEventListener("change", () => {
        if (!input.checked) return;
        setModelMode(opt.value);
      });
      const textWrap = ui.h("span", { class: "model-mode-text" });
      textWrap.appendChild(ui.h("strong", { text: opt.label }));
      textWrap.appendChild(ui.h("span", { class: "field-help", text: opt.help }));
      labelEl.appendChild(input);
      labelEl.appendChild(textWrap);
      modeRow.appendChild(labelEl);
    });
    modeWrap.appendChild(modeRow);
    group.appendChild(modeWrap);

    // --- Auto panel ------------------------------------------------------
    const autoPanel = ui.h("div", { class: "model-panel model-auto-panel", hidden: st.modelMode !== "auto" });
    const autoInfo = (st.models && st.models.auto) || {};
    const resolved = autoInfo.model || values.ask_model_effective || "—";
    const resolvedKind = C.autoModelKindLabel({
      model: resolved,
      free: Boolean(autoInfo.free) || /-free$/.test(String(resolved)),
      kind: autoInfo.kind,
    });
    const resolvedRow = ui.h("p", { class: "model-resolved" });
    resolvedRow.appendChild(ui.h("span", { class: "model-resolved-label", text: "OpenCode default: " }));
    resolvedRow.appendChild(ui.chip(resolvedKind, autoInfo.free || /-free$/.test(String(resolved)) ? "good" : (autoInfo.kind === "fallback" ? "amber" : "neutral")));
    resolvedRow.appendChild(ui.h("span", { class: "mono model-resolved-id", text: resolved }));
    autoPanel.appendChild(resolvedRow);

    const modelsInfo = st.models || {};
    const sourceMap = { live: "live default model", cache: "cached default model", unavailable: "default model unavailable" };
    const sourceBits = ["Source: " + (sourceMap[modelsInfo.source] || modelsInfo.source || "unavailable")];
    if (modelsInfo.generated_at) sourceBits.push("checked " + C.fmtTime(modelsInfo.generated_at));
    if (modelsInfo.cache_ttl_seconds !== undefined && modelsInfo.cache_ttl_seconds !== null) sourceBits.push("cache TTL " + modelsInfo.cache_ttl_seconds + " s");
    autoPanel.appendChild(ui.h("p", { class: "field-help", text: sourceBits.join(" · ") }));

    if (modelsInfo.error) {
      const warn = ui.h("div", {
        class: "banner " + (modelsInfo.stale ? "banner-warn" : "banner-error"),
        attrs: { role: "status" },
      });
      if (modelsInfo.stale) {
        warn.textContent = "Could not refresh the model list — showing the last known list from " +
          C.fmtTime(modelsInfo.generated_at) + ". " + modelsInfo.error;
      } else {
        warn.textContent = "Model list unavailable — Auto will let OpenCode pick its own default. " + modelsInfo.error;
      }
      autoPanel.appendChild(warn);
    }

    autoPanel.appendChild(ui.notice(
      "Ask and decision wakes use OpenCode's configured default model when Auto is selected. Choose \"Choose a model\" below to pin a specific provider/model.",
      false
    ));

    const autoActions = ui.h("div", { class: "model-actions" });
    autoActions.appendChild(ui.button({
      label: st.modelsLoading ? "Refreshing…" : "Refresh models",
      kind: "secondary",
      iconName: "refresh",
      disabled: st.modelsLoading,
      onClick: () => refreshModels(),
    }));
    autoPanel.appendChild(autoActions);
    group.appendChild(autoPanel);

    // --- Manual panel ----------------------------------------------------
    const manualPanel = ui.h("div", { class: "model-panel model-manual-panel", hidden: st.modelMode !== "manual" });
    const manualInfo = ui.h("p", { class: "field-help" });
    const selectedLine = ui.h("p", { class: "model-selected" });
    const pickerList = ui.h("div", { class: "model-picker-groups", id: "setting-model-picker" });

    function manualSelection() {
      const raw = String((st.draft && st.draft.ask_model) || "").trim();
      if (!raw || C.isAutoModel(raw)) return "";
      return raw;
    }

    function updateManualSelectionText() {
      const selected = manualSelection();
      ui.clear(selectedLine);
      if (selected) {
        selectedLine.appendChild(ui.h("span", { class: "model-selected-label", text: "Selected: " }));
        selectedLine.appendChild(ui.h("span", { class: "mono", text: selected }));
      } else {
        selectedLine.textContent = "No model selected — leaving this empty falls back to Auto when saved.";
      }
      manualInfo.textContent = selected
        ? "Choose a model below to replace the selection. Search by provider, id or name."
        : "Search and choose a model below. Empty selection = Auto.";
    }

    function renderPicker() {
      ui.clear(pickerList);
      const groups = C.modelGroups(st.models, st.modelQuery);
      const selected = manualSelection();
      if (!groups.length) {
        const msg = st.models && st.models.error
          ? "No model list available (" + st.models.error + "). Auto will use the static fallback; clear the selection to return to Auto."
          : (st.modelQuery ? "No models match \"" + st.modelQuery + "\"." : "No models listed by opencode models.");
        pickerList.appendChild(ui.notice(msg, Boolean(st.models && st.models.error)));
        if (selected) {
          const current = ui.h("div", { class: "model-picker-group" });
          current.appendChild(ui.h("h3", { text: "Current selection" }));
          const row = ui.h("label", { class: "model-option" });
          const radio = ui.h("input", { type: "radio", name: "manual-model", value: selected });
          radio.checked = true;
          radio.addEventListener("change", () => { if (radio.checked) selectManual(selected); });
          row.appendChild(radio);
          row.appendChild(ui.h("span", { class: "mono model-option-id", text: selected }));
          current.appendChild(row);
          pickerList.appendChild(current);
        }
        return;
      }
      let selectedPresent = false;
      groups.forEach((groupInfo) => {
        const groupId = "model-group-" + String(groupInfo.provider || "other").replace(/[^a-zA-Z0-9-]/g, "-");
        const groupNode = ui.h("div", { class: "model-picker-group", attrs: { role: "group", "aria-labelledby": groupId } });
        groupNode.appendChild(ui.h("h3", { id: groupId, class: "model-group-title", text: groupInfo.provider }));
        const list = ui.h("div", { class: "model-picker-list" });
        groupInfo.models.forEach((m) => {
          if (m.id === selected) selectedPresent = true;
          const row = ui.h("label", { class: "model-option" });
          const radio = ui.h("input", { type: "radio", name: "manual-model", value: m.id });
          radio.checked = m.id === selected;
          radio.addEventListener("change", () => { if (radio.checked) selectManual(m.id); });
          row.appendChild(radio);
          const main = ui.h("span", { class: "model-option-main" });
          main.appendChild(ui.h("span", { class: "mono model-option-id", text: m.id }));
          if (m.label) main.appendChild(ui.h("span", { class: "field-help model-option-label", text: m.label }));
          row.appendChild(main);
          if (m.free) row.appendChild(ui.chip("free", "good"));
          list.appendChild(row);
        });
        groupNode.appendChild(list);
        pickerList.appendChild(groupNode);
      });
      if (selected && !selectedPresent && !st.modelQuery) {
        const current = ui.h("div", { class: "model-picker-group" });
        current.appendChild(ui.h("h3", { class: "model-group-title", text: "Current selection (not in the list)" }));
        const row = ui.h("label", { class: "model-option" });
        const radio = ui.h("input", { type: "radio", name: "manual-model", value: selected });
        radio.checked = true;
        radio.addEventListener("change", () => { if (radio.checked) selectManual(selected); });
        row.appendChild(radio);
        row.appendChild(ui.h("span", { class: "mono model-option-id", text: selected }));
        current.appendChild(row);
        pickerList.appendChild(current);
      }
    }

    function selectManual(id) {
      if (!st.draft) return;
      st.draft.ask_model = id;
      st.draft.model_mode = "manual";
      st.modelMode = "manual";
      st.fieldErrors.ask_model = "";
      applyFieldErrors();
      updateManualSelectionText();
      updateDirtyUI();
    }

    manualPanel.appendChild(manualInfo);
    manualPanel.appendChild(selectedLine);
    const searchField = ui.formField({
      id: "setting-model-search",
      label: "Search models",
      help: "Filter the list by provider, model id or name.",
      control: ui.textInput({
        id: "setting-model-search",
        value: st.modelQuery,
        placeholder: "Search models…",
        onInput: (e) => {
          st.modelQuery = e.target.value;
          renderPicker();
        },
      }),
    });
    manualPanel.appendChild(searchField.node);
    manualPanel.appendChild(pickerList);
    const manualActions = ui.h("div", { class: "model-actions" });
    manualActions.appendChild(ui.button({
      label: "Use Auto instead",
      kind: "secondary",
      onClick: () => {
        st.draft.ask_model = "auto";
        st.draft.model_mode = "auto";
        st.modelMode = "auto";
        st.fieldErrors.ask_model = "";
        renderForm();
        focusModeRadio("auto");
      },
    }));
    manualPanel.appendChild(manualActions);
    group.appendChild(manualPanel);

    updateManualSelectionText();
    renderPicker();

    const modelErrorEl = ui.h("p", { class: "field-error", role: "alert", hidden: true });
    group.appendChild(modelErrorEl);
    st.fieldRefs.ask_model = {
      node: group,
      setError(message) {
        if (message) {
          modelErrorEl.textContent = message;
          modelErrorEl.hidden = false;
        } else {
          modelErrorEl.hidden = true;
          modelErrorEl.textContent = "";
        }
      },
    };
    return group;
  }

  function renderForm() {
    ui.clear(el.formBody);
    st.fieldRefs = {};
    if (!st.settings) return;
    const values = st.settings.values || {};
    const limits = st.settings.limits || {};
    const defaults = st.settings.defaults || {};
    const overrides = st.settings.overrides || {};
    if (!st.draft) st.draft = C.settingsDraft(values);
    const overviewPlugins = (st.overview && st.overview.plugins) || [];
    const pluginsById = {};
    overviewPlugins.forEach((p) => { pluginsById[p.id] = p; });
    const pluginIds = Object.keys(st.draft.plugins || {}).sort((a, b) => {
      const ia = pluginsById[a];
      const ib = pluginsById[b];
      const oa = ia && ia.nav && Number.isFinite(Number(ia.nav.order)) ? Number(ia.nav.order) : 999;
      const ob = ib && ib.nav && Number.isFinite(Number(ib.nav.order)) ? Number(ib.nav.order) : 999;
      return oa - ob || a.localeCompare(b);
    });

    // Plugins group
    const pluginsGroup = ui.h("fieldset", { class: "settings-group" });
    pluginsGroup.appendChild(ui.h("legend", { text: "Plugins" }));
    pluginsGroup.appendChild(ui.h("p", { class: "field-help", text: "Enable or disable built-in plugins. Core plugins can't be disabled; disabling a plugin hides its panel, routes and static assets." }));
    const pluginList = ui.h("div", { class: "settings-plugin-list" });
    pluginIds.forEach((id) => {
      const meta = pluginsById[id] || { id, name: id, core: false };
      const isCore = Boolean(meta.core);
      const row = ui.h("div", { class: "settings-plugin-row" });
      const copy = ui.h("div", { class: "settings-plugin-copy" });
      const title = ui.h("div", { class: "settings-plugin-name" });
      title.appendChild(ui.h("strong", { text: pluginLabel(meta) }));
      title.appendChild(ui.h("span", { class: "mono plugin-id", text: id }));
      if (isCore) title.appendChild(ui.chip("core", "neutral"));
      copy.appendChild(title);
      if (meta.description) copy.appendChild(ui.h("p", { class: "field-help", text: meta.description }));
      row.appendChild(copy);
      const sw = ui.switchControl({
        id: "plugin-toggle-" + id,
        label: "Enable " + pluginLabel(meta),
        checked: st.draft.plugins[id] !== false,
        disabled: isCore || st.saving,
        onChange: (next) => {
          st.draft.plugins[id] = next;
          updateDirtyUI();
        },
      });
      if (isCore) sw.node.setAttribute("title", "Core plugins can't be disabled");
      row.appendChild(sw.node);
      pluginList.appendChild(row);
    });
    pluginsGroup.appendChild(pluginList);
    el.formBody.appendChild(pluginsGroup);

    // Model: Auto (default) vs manual picker
    el.formBody.appendChild(buildModelGroup(values, defaults, overrides));

    // Studio agent
    const agentField = ui.formField({
      id: "setting-studio-agent",
      label: "Studio agent",
      help: "OpenCode agent for dedicated Studio Dashboard sessions (lowercase id). Leave blank to use the default (" + (defaults.studio_agent || "—") + ").",
      control: ui.textInput({
        id: "setting-studio-agent",
        value: st.draft.studio_agent,
        placeholder: defaults.studio_agent || "studio",
        onInput: (e) => { st.draft.studio_agent = e.target.value; updateDirtyUI(); },
      }),
    });
    st.fieldRefs.studio_agent = agentField;
    el.formBody.appendChild(agentField.node);

    // Cache TTL
    const ttlLimits = limits.cache_ttl || { min: 5, max: 3600 };
    const ttlField = ui.formField({
      id: "setting-cache-ttl",
      label: "Cache TTL (seconds)",
      help: "Cache lifetime for status and release stats (" + ttlLimits.min + "–" + ttlLimits.max + " s). Leave blank to use the default (" + (defaults.cache_ttl !== undefined ? defaults.cache_ttl : "—") + " s).",
      control: ui.textInput({
        id: "setting-cache-ttl",
        type: "text",
        inputmode: "numeric",
        value: st.draft.cache_ttl,
        placeholder: defaults.cache_ttl !== undefined ? String(defaults.cache_ttl) : "",
        onInput: (e) => { st.draft.cache_ttl = e.target.value; updateDirtyUI(); },
      }),
    });
    st.fieldRefs.cache_ttl = ttlField;
    el.formBody.appendChild(ttlField.node);

    // override hints
    const overrideBits = [];
    if (overrides.ask_model !== null && overrides.ask_model !== undefined) overrideBits.push("Ask model is overridden");
    if (overrides.studio_agent !== null && overrides.studio_agent !== undefined) overrideBits.push("Studio agent is overridden");
    if (overrides.cache_ttl !== null && overrides.cache_ttl !== undefined) overrideBits.push("Cache TTL is overridden");
    if (overrideBits.length) el.formBody.appendChild(ui.h("p", { class: "field-help", text: overrideBits.join(" · ") + ". Clear a field to fall back to the default." }));
    if (st.settings.updated_at) el.formBody.appendChild(ui.h("p", { class: "field-help", text: "Last updated: " + C.fmtTime(st.settings.updated_at) }));

    applyFieldErrors();
    renderBanner();
    updateDirtyUI();
  }

  function applyFieldErrors() {
    Object.keys(st.fieldRefs).forEach((key) => {
      st.fieldRefs[key].setError(st.fieldErrors[key] || "");
    });
  }

  function renderBanner() {
    if (!st.banner) {
      el.formBanner.hidden = true;
      return;
    }
    el.formBanner.hidden = false;
    el.formBanner.className = "form-banner is-" + st.banner.tone;
    el.formBanner.textContent = st.banner.text;
  }

  function currentPayload() {
    return C.settingsDiff(st.draft, st.settings ? st.settings.values : {});
  }

  function updateDirtyUI() {
    if (!st.settings || !st.draft) return;
    const payload = currentPayload();
    const count = C.settingsChangeList(payload).length;
    el.saveBtn.disabled = st.saving || count === 0;
    el.resetBtn.disabled = st.saving || count === 0;
    el.saveHint.textContent = st.saving ? "Saving…" : (count ? count + " unsaved change" + (count === 1 ? "" : "s") : "No unsaved changes");
  }

  function resetDraft() {
    st.draft = C.settingsDraft(st.settings.values);
    st.modelMode = st.draft.model_mode;
    st.modelQuery = "";
    st.fieldErrors = {};
    st.banner = null;
    renderForm();
  }

  async function saveSettings() {
    if (st.saving) return;
    const payload = currentPayload();
    if (!Object.keys(payload).length) {
      st.banner = { tone: "info", text: "No changes to save." };
      renderBanner();
      return;
    }
    const limits = st.settings.limits || {};
    const validation = C.validateSettingsPayload(payload, limits);
    st.fieldErrors = validation.errors || {};
    applyFieldErrors();
    if (!validation.ok) {
      st.banner = { tone: "error", text: "Fix the highlighted field" + (Object.keys(st.fieldErrors).length === 1 ? "" : "s") + " before saving." };
      renderBanner();
      const firstKey = Object.keys(st.fieldErrors)[0];
      if (firstKey && st.fieldRefs[firstKey]) {
        const input = st.fieldRefs[firstKey].node.querySelector("input, textarea, select");
        if (input) input.focus();
      }
      return;
    }
    st.saving = true;
    st.banner = null;
    st.fieldErrors = {};
    applyFieldErrors();
    renderBanner();
    updateDirtyUI();
    try {
      const res = await ui.api.post("/api/plugins/settings/settings", payload);
      const changes = C.settingsChangeList(payload);
      st.settings = {
        ok: true,
        values: res.values,
        overrides: res.overrides,
        defaults: res.defaults,
        limits: res.limits,
        auto: res.auto,
        schema: res.schema,
        updated_at: res.updated_at,
      };
      st.draft = C.settingsDraft(res.values);
      st.modelMode = st.draft.model_mode;
      if (st.models && res.auto) {
        st.models.auto = res.auto;
        st.models.effective_model = res.values ? res.values.ask_model_effective : st.models.effective_model;
        st.models.configured_model = res.values ? res.values.ask_model : st.models.configured_model;
        st.models.mode = C.isAutoModel(res.values && res.values.ask_model) ? "auto" : "manual";
      }
      if (st.overview) {
        st.overview.settings = st.settings;
        if (st.overview.config && res.values && res.values.ask_model_effective) st.overview.config.studio_model = res.values.ask_model_effective;
        (st.overview.plugins || []).forEach((p) => {
          if (res.values && res.values.plugins && res.values.plugins[p.id] !== undefined) p.enabled = Boolean(res.values.plugins[p.id]);
        });
      }
      st.saving = false;
      st.banner = { tone: "good", text: "Saved" + (changes.length ? ": " + changes.join(" · ") : ".") + (res.changed && res.changed.length === 0 ? " (no effective change)" : "") };
      renderForm();
      renderOverview();
      const msg = "Settings saved" + (changes.length ? ": " + changes.join(", ") : ".");
      ctx.toast(msg, "good", 4200);
      ctx.announce(msg);
      if (payload.plugins) {
        // Toggling plugins changes the shell nav + mounted routes.
        await ctx.reloadRegistry();
      }
    } catch (err) {
      st.saving = false;
      const p = err && err.payload ? err.payload : {};
      const status = err && err.status ? err.status : 0;
      const msg = C.settingsErrorText(p, status);
      if (p.key && st.fieldRefs[p.key]) {
        st.fieldErrors = { [p.key]: msg };
        applyFieldErrors();
      }
      st.banner = { tone: "error", text: msg };
      renderBanner();
      updateDirtyUI();
      ctx.toast(msg, "bad", 5200);
      ctx.announce(msg);
    }
  }

  // --- overview render -----------------------------------------------------
  function card(kicker, title, id) {
    const sec = ui.h("section", { class: "settings-card", attrs: { "aria-labelledby": id } });
    if (kicker) sec.appendChild(ui.h("p", { class: "kicker", text: kicker }));
    sec.appendChild(ui.h("h2", { id, text: title }));
    const body = ui.h("div", { class: "settings-card-body" });
    sec.appendChild(body);
    return { node: sec, body };
  }

  function boolChip(ok, okText, badText, warn) {
    if (ok) return ui.chip(okText || "ok", "good");
    return ui.chip(badText || "unavailable", warn ? "amber" : "bad");
  }

  function riskChip(risk) {
    const full = String(risk || "").trim();
    if (!full) return null;
    const short = full.replace(/\(.*$/, "").trim() || full;
    const chipEl = ui.chip(short, /amber|red/.test(full) ? "amber" : "good");
    chipEl.setAttribute("title", full);
    return chipEl;
  }

  function renderOverview() {
    ui.clear(el.overviewWrap);
    if (!st.overview) return;
    const o = st.overview;

    // Overview / app + host
    const ov = card("Overview", "App & host", "settings-overview-title");
    const app = o.app || {};
    ov.body.appendChild(ui.kvList([
      ["App", (app.name || "studiodashboard") + (app.version ? " " + app.version : "")],
      ["Listen", (app.host || "—") + ":" + (app.port !== undefined ? app.port : "—") + (app.loopback_only ? " · loopback only" : " · LAN/Tailscale")],
      ["PIN", app.pin_configured ? (app.pin_enforced ? "configured · enforced" : "configured · not enforced on loopback") : "not configured"],
      ["Studio folder", app.studio_dir || "—"],
      ["Release source", (app.release_repo || "not configured") + (app.release_dir ? " · " + app.release_dir : "")],
      ["Data folder", app.data_dir || "—"],
      ["Host", [o.host && o.host.hostname, o.host && o.host.platform, o.host && ("python " + o.host.python)].filter(Boolean).join(" · ") || "—"],
    ]));
    if (Array.isArray(o.load_errors) && o.load_errors.length) {
      const warn = ui.h("div", { class: "banner banner-warn" });
      warn.textContent = "Plugin load errors: " + o.load_errors.join("; ");
      ov.body.appendChild(warn);
    }
    el.overviewWrap.appendChild(ov.node);

    // Connections & health
    const chk = card("Connections & health", "Health checks", "settings-checks-title");
    chk.body.appendChild(ui.h("p", { class: "field-help", text: "Checked " + C.fmtTime((o.checks && o.checks.generated_at) || o.generated_at) + ". Read-only checks; no secrets are shown." }));
    const grid = ui.h("div", { class: "check-grid" });
    const checks = o.checks || {};

    const opencode = checks.opencode || {};
    const oc = ui.h("div", { class: "check-card" });
    const ocHead = ui.h("div", { class: "check-head" });
    ocHead.appendChild(ui.h("h3", { text: "OpenCode" }));
    ocHead.appendChild(boolChip(Boolean(opencode.service_ok), "service ok", opencode.executable ? "service down" : "CLI missing", true));
    oc.appendChild(ocHead);
    oc.appendChild(ui.kvList([
      ["CLI", (opencode.bin || "—") + (opencode.exists ? (opencode.executable ? " · executable" : " · not executable") : " · missing")],
      ["Service", opencode.service_ok ? "ok" : "unavailable"],
      ["Version", opencode.version || "—"],
      opencode.error ? ["Error", opencode.error] : null,
    ].filter(Boolean)));
    grid.appendChild(oc);

    const gh = checks.gh || {};
    const ghCard = ui.h("div", { class: "check-card" });
    const ghHead = ui.h("div", { class: "check-head" });
    ghHead.appendChild(ui.h("h3", { text: "GitHub CLI" }));
    ghHead.appendChild(boolChip(Boolean(gh.authenticated), "authenticated", gh.available ? "not logged in" : "missing", false));
    ghCard.appendChild(ghHead);
    ghCard.appendChild(ui.kvList([
      ["Binary", (gh.bin || "gh") + (gh.available ? " · on PATH" : " · missing")],
      ["Account", gh.account || "—"],
      gh.error ? ["Error", gh.error] : null,
    ].filter(Boolean)));
    grid.appendChild(ghCard);

    const studio = checks.studio || {};
    const stCard = ui.h("div", { class: "check-card" });
    const stHead = ui.h("div", { class: "check-head" });
    stHead.appendChild(ui.h("h3", { text: "Studio folder" }));
    stHead.appendChild(boolChip(Boolean(studio.exists && studio.ledger), "ready", "incomplete", true));
    stCard.appendChild(stHead);
    stCard.appendChild(ui.kvList([
      ["Path", (studio.path || "—") + (studio.exists ? "" : " · missing")],
      ["Ledger", studio.ledger ? "present" : "missing"],
      ["Decisions file", studio.decisions ? "present" : "not created yet"],
      ["Inbox", studio.inbox_exists ? "present" : "missing"],
      ["Scripts", "radar " + (studio.scripts && studio.scripts.radar ? "ok" : "missing") + " · sitrep " + (studio.scripts && studio.scripts.sitrep ? "ok" : "missing")],
    ]));
    if (Array.isArray(studio.projects) && studio.projects.length) {
      const chips = ui.h("div", { class: "bug-chips" });
      studio.projects.forEach((p) => chips.appendChild(ui.chip((p.name || p.id || "project") + (p.managed ? "" : " · unmanaged"), p.managed ? "neutral" : "amber")));
      stCard.appendChild(chips);
    }
    grid.appendChild(stCard);

    const rel = checks.releases || {};
    const relCard = ui.h("div", { class: "check-card" });
    const relHead = ui.h("div", { class: "check-head" });
    relHead.appendChild(ui.h("h3", { text: "Release stats source" }));
    relHead.appendChild(boolChip(Boolean(rel.configured), "configured", "not configured", true));
    relCard.appendChild(relHead);
    relCard.appendChild(ui.kvList([
      ["Repo", rel.repo || "not configured (STUDIO_RELEASE_REPO)"],
      ["Path", rel.path ? (rel.path + (rel.exists ? "" : " · missing")) : "not configured (STUDIO_RELEASE_DIR)"],
      ["Git", rel.git_checkout ? "checkout present" : "not a git checkout"],
    ]));
    grid.appendChild(relCard);

    const disk = checks.disk || {};
    const diskCard = ui.h("div", { class: "check-card" });
    const diskHead = ui.h("div", { class: "check-head" });
    diskHead.appendChild(ui.h("h3", { text: "Disk" }));
    diskHead.appendChild(boolChip(disk.status === "ok" || disk.status === "partial", disk.status || "ok", "unavailable", true));
    diskCard.appendChild(diskHead);
    if (disk.status === "unavailable") {
      diskCard.appendChild(ui.notice("Disk usage unavailable" + (disk.error ? " — " + disk.error : "."), true));
    } else {
      [["Root (/)", disk.root], ["Temp (/tmp)", disk.tmp]].forEach(([name, info]) => {
        if (!info) return;
        const row = ui.h("div", { class: "disk-row" });
        const label = ui.h("div", { class: "disk-label" });
        label.appendChild(ui.h("span", { class: "disk-name", text: name }));
        if (info.used_percent !== undefined && info.used_percent !== null) label.appendChild(ui.h("span", { class: "disk-val", text: info.used_percent + "%" }));
        row.appendChild(label);
        if (info.used_percent !== undefined && info.used_percent !== null) {
          const pct = Math.min(100, Math.max(0, Number(info.used_percent)));
          const bar = ui.svgEl("svg", { class: "disk-bar", viewBox: "0 0 100 8", preserveAspectRatio: "none", role: "img", "aria-label": name + " " + info.used_percent + "% used" });
          bar.appendChild(ui.svgEl("rect", { class: "disk-bg", x: 0, y: 0, width: 100, height: 8, rx: 4 }));
          bar.appendChild(ui.svgEl("rect", { class: "disk-fill", "data-level": pct >= 85 ? "bad" : pct >= 70 ? "warn" : "ok", x: 0, y: 0, width: Math.max(pct, 0.8), height: 8, rx: 4 }));
          row.appendChild(bar);
          row.appendChild(ui.h("div", { class: "disk-sub", text: (info.used_gb !== undefined ? info.used_gb + " / " + info.total_gb + " GB used" : "") + (info.free_gb !== undefined ? " · " + info.free_gb + " GB free" : "") }));
        } else {
          row.appendChild(ui.notice(info.error || "unavailable", true));
        }
        diskCard.appendChild(row);
      });
    }
    grid.appendChild(diskCard);
    chk.body.appendChild(grid);
    el.overviewWrap.appendChild(chk.node);

    // Capabilities & access
    const capWrap = ui.h("div", { class: "settings-split" });

    const caps = card("Permissions", "Capabilities", "settings-caps-title");
    const capList = ui.h("div", { class: "cap-list" });
    (o.capabilities || []).forEach((cap) => {
      const row = ui.h("div", { class: "cap-row" });
      const head = ui.h("div", { class: "cap-head" });
      head.appendChild(ui.h("span", { class: "mono cap-name", text: cap.name }));
      const capRisk = riskChip(cap.risk);
      if (capRisk) head.appendChild(capRisk);
      row.appendChild(head);
      row.appendChild(ui.h("p", { class: "field-help", text: cap.description || "" }));
      if (Array.isArray(cap.plugins) && cap.plugins.length) {
        const holders = ui.h("div", { class: "bug-chips" });
        cap.plugins.forEach((p) => holders.appendChild(ui.chip(p, "neutral")));
        row.appendChild(holders);
      }
      capList.appendChild(row);
    });
    caps.body.appendChild(capList);
    capWrap.appendChild(caps.node);

    const access = card("Access & safety", "Access", "settings-access-title");
    const a = o.access || {};
    const appInfo = o.app || {};
    access.body.appendChild(ui.kvList([
      ["PIN", appInfo.pin_configured ? (appInfo.pin_enforced ? "configured · enforced" : "configured · loopback exemption") : "not configured"],
      ["Loopback only", appInfo.loopback_only ? "yes" : "no — LAN/Tailscale only"],
      ["Writes require JSON", a.writes_require_json ? "yes" : "no"],
      ["Origin checked", a.origin_checked ? "yes" : "no"],
      ["Write interval", a.write_min_interval_seconds !== undefined ? a.write_min_interval_seconds + " s" : "—"],
      ["Ask queue limit", a.ask_queue_limit !== undefined ? String(a.ask_queue_limit) : "—"],
      ["Ask message max", a.ask_message_max_chars !== undefined ? a.ask_message_max_chars + " chars" : "—"],
      ["Decision note max", a.decision_note_max_chars !== undefined ? a.decision_note_max_chars + " chars" : "—"],
      ["Allowed CI repos", (a.allowed_ci_repos || []).join(", ") || "—"],
      ["Audit log", a.audit_log || "—"],
      ["Quota", a.quota_note || "—"],
    ]));
    capWrap.appendChild(access.node);
    el.overviewWrap.appendChild(capWrap);

    // Permissions list
    const perms = card("Routes", "Permissions (" + (o.permissions || []).length + ")", "settings-perms-title");
    perms.body.appendChild(ui.h("p", { class: "field-help", text: "Every mounted route: capability, risk, and the protections applied by the server." }));
    const permList = ui.h("div", { class: "perm-list" });
    (o.permissions || []).forEach((perm) => {
      const row = ui.h("div", { class: "perm-row" });
      const head = ui.h("div", { class: "perm-head" });
      head.appendChild(ui.h("span", { class: "perm-method", dataset: { method: perm.method }, text: perm.method }));
      head.appendChild(ui.h("span", { class: "mono perm-path", text: perm.path }));
      row.appendChild(head);
      const chips = ui.h("div", { class: "bug-chips" });
      chips.appendChild(ui.chip(perm.plugin + (perm.plugin_enabled ? "" : " · disabled"), perm.plugin_enabled ? "neutral" : "amber"));
      chips.appendChild(ui.chip(perm.capability, perm.capability_declared ? "neutral" : "bad"));
      const permRisk = riskChip(perm.risk);
      if (permRisk) chips.appendChild(permRisk);
      if (perm.pin_gated) chips.appendChild(ui.chip("PIN", "neutral"));
      if (perm.json_required) chips.appendChild(ui.chip("JSON", "neutral"));
      if (perm.origin_checked) chips.appendChild(ui.chip("origin", "neutral"));
      if (!perm.capability_declared) chips.appendChild(ui.chip("undeclared capability", "bad"));
      row.appendChild(chips);
      permList.appendChild(row);
    });
    perms.body.appendChild(permList);
    el.overviewWrap.appendChild(perms.node);

    // Config & env
    const cfg = card("Effective config", "Config", "settings-config-title");
    const c = o.config || {};
    cfg.body.appendChild(ui.kvList([
      ["opencode binary", c.opencode_bin || "—"],
      ["Ask model", c.studio_model || "—"],
      ["Studio agent", c.studio_agent || "—"],
      ["Cache TTL", c.cache_ttl_seconds !== undefined ? c.cache_ttl_seconds + " s" : "—"],
      ["Ask timeout", c.ask_timeout_seconds !== undefined ? c.ask_timeout_seconds + " s" : "—"],
      ["Wake timeout", c.wake_timeout_seconds !== undefined ? c.wake_timeout_seconds + " s" : "—"],
      ["Action timeout", c.action_timeout_seconds !== undefined ? c.action_timeout_seconds + " s" : "—"],
      ["Poll interval", c.ask_poll_interval_seconds !== undefined ? c.ask_poll_interval_seconds + " s" : "—"],
      ["Write interval", c.write_min_interval_seconds !== undefined ? c.write_min_interval_seconds + " s" : "—"],
      ["Snooze hours", c.snooze_hours !== undefined ? String(c.snooze_hours) : "—"],
      ["gh binary", c.gh_bin || "—"],
      ["node binary", c.node_bin || "—"],
    ]));
    const env = c.env || {};
    const envKeys = Object.keys(env);
    if (envKeys.length) {
      cfg.body.appendChild(ui.h("h3", { class: "settings-sub", text: "Environment (allowlisted, redacted)" }));
      cfg.body.appendChild(ui.kvList(envKeys.map((k) => [k, env[k] === null || env[k] === undefined ? "not set" : String(env[k])])));
    }
    el.overviewWrap.appendChild(cfg.node);

    // Audit
    const audit = card("Audit trail", "Recent audit", "settings-audit-title");
    const recent = (o.audit && o.audit.recent) || [];
    if (o.audit && o.audit.path) audit.body.appendChild(ui.h("p", { class: "field-help", text: "Log: " + o.audit.path }));
    if (!recent.length) {
      audit.body.appendChild(ui.h("p", { class: "field-help", text: "No audit entries yet." }));
    } else {
      const list = ui.h("div", { class: "audit-list" });
      recent.forEach((entry) => {
        const row = ui.h("div", { class: "audit-row" });
        const head = ui.h("div", { class: "audit-row-head" });
        head.appendChild(ui.chip(entry.action || "action", entry.ok === false ? "bad" : "neutral"));
        head.appendChild(ui.h("span", { class: "audit-time", text: C.fmtTime(entry.ts) }));
        row.appendChild(head);
        row.appendChild(ui.h("p", { class: "audit-result", text: entry.result || (entry.ok === false ? "failed" : "ok") }));
        if (entry.duration_ms !== null && entry.duration_ms !== undefined) row.appendChild(ui.h("p", { class: "audit-meta", text: entry.duration_ms + " ms" }));
        list.appendChild(row);
      });
      audit.body.appendChild(list);
    }
    if (ctx.pluginEnabled("actions")) {
      const btn = ui.button({ label: "Open Actions for the full audit", kind: "secondary", onClick: () => ctx.navigate("actions") });
      audit.body.appendChild(btn);
    }
    el.overviewWrap.appendChild(audit.node);
  }

  // --- loading -------------------------------------------------------------
  function hasUnsavedChanges() {
    if (!st.settings || !st.draft) return false;
    return C.settingsChangeList(C.settingsDiff(st.draft, st.settings.values)).length > 0;
  }

  function removeLoadErrorCard() {
    if (!root) return;
    root.querySelectorAll(".settings-load-error").forEach((n) => n.remove());
  }

  async function reloadClicked() {
    if (hasUnsavedChanges()) {
      const ok = await ctx.confirm({
        title: "Discard unsaved changes?",
        body: ui.h("p", { text: "Reloading settings & access will discard your unsaved edits." }),
        confirmLabel: "Discard & reload",
        cancelLabel: "Keep editing",
        tone: "danger",
      });
      if (!ok) return;
    }
    await loadAll();
  }

  async function loadAll() {
    st.loading = true;
    removeLoadErrorCard();
    el.loadingEl.hidden = false;
    el.content.hidden = true;
    el.errorBanner.hidden = true;
    try {
      const modelsPromise = ui.api.get("/api/plugins/settings/models").catch((err) => ({
        ok: false,
        available: false,
        stale: false,
        source: "static",
        error: (err && err.message) || "Could not load the model list",
        providers: [],
        models: [],
        free_models: [],
        default: { model: null, source: "unavailable" },
        auto: { model: null, free: false, kind: "default", chain: [], source: "unavailable" },
      }));
      const [overview, settings, modelsRes] = await Promise.all([
        ui.api.get("/api/plugins/settings/overview"),
        ui.api.get("/api/plugins/settings/settings"),
        modelsPromise,
      ]);
      st.overview = overview;
      st.settings = settings;
      st.models = modelsRes;
      st.modelsLoading = false;
      st.draft = C.settingsDraft(settings.values || {});
      st.modelMode = C.settingsModelMode(settings.values && settings.values.ask_model);
      st.modelQuery = "";
      st.fieldErrors = {};
      if (!st.banner || st.banner.tone !== "good") st.banner = null;
      st.loading = false;
      st.loadError = null;
      removeLoadErrorCard();
      el.loadingEl.hidden = true;
      el.content.hidden = false;
      el.asof.textContent = "Overview as of " + C.fmtTime(overview.generated_at);
      ctx.setAsOf(overview.generated_at);
      renderForm();
      renderOverview();
    } catch (err) {
      st.loading = false;
      st.loadError = (err && err.message) || "Request failed";
      el.loadingEl.hidden = true;
      el.content.hidden = true;
      el.errorBanner.hidden = false;
      el.errorBanner.textContent = "Could not load settings & access: " + st.loadError;
      ui.clear(el.overviewWrap);
      if (root) {
        const existing = root.querySelector(".settings-load-error");
        if (existing) existing.remove();
        const box = ui.errorState({
          title: "Can't load settings & access",
          text: st.loadError,
          retryLabel: "Try again",
          onRetry: () => loadAll(),
        });
        box.classList.add("settings-load-error");
        root.appendChild(box);
      }
    }
  }

  return {
    async mount(container) {
      build();
      container.appendChild(root);
      active = true;
      await loadAll();
    },
    onShow() {
      active = true;
    },
    onHide() {
      active = false;
    },
    async onRefresh() {
      // Never silently discard an unsaved draft on a global Refresh.
      if (hasUnsavedChanges()) {
        const msg = "Unsaved changes kept — save or reset before refreshing.";
        ctx.toast(msg, "amber", 4200);
        ctx.announce(msg);
        return;
      }
      await loadAll();
    },
    async refresh() {
      if (hasUnsavedChanges()) return;
      await loadAll();
    },
    unmount() {
      active = false;
    },
  };
}
