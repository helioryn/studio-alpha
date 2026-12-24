/* Studio usage plugin panel — Usage & Optimizations.
 * Data: GET /api/plugins/usage?window=all|today|7d|30d (+ &refresh=1 on shell Refresh).
 * Pure formatting/series/rollup helpers live in /plugins/usage/usage-model.js (shared with
 * node --test via tests/js/usage.test.mjs).
 *
 * Honesty: cost comes from OpenCode's own field; cache savings are an estimated token count
 * (never dollars); degraded / unavailable / last-known / loading states never fake numbers. */
import * as ui from "/ui.js";
import { ensureStyle } from "/ui.js";
import "/plugins/usage/usage-model.js";

const C = window.StudioCore;
const U = window.StudioUsage;
const POLL_MS = 60000;
const TASK_PREVIEW = 8;

export function createPanel(ctx) {
  let root = null;
  let el = {};
  let active = false;
  let timer = null;
  let currentWindow = "all";
  let data = null;
  let fetchError = null;
  let requestSeq = 0;
  let lastFetchAt = 0;
  let tasksExpanded = false;
  let lastSig = "";
  const cache = new Map();

  // --- construction --------------------------------------------------------
  function build() {
    ensureStyle("/plugins/usage/panel.css");
    root = ui.h("div", { class: "view usage-panel" });
    el.windowButtons = [];

    const head = ui.h("header", { class: "view-head usage-head" });
    const copy = ui.h("div", { class: "usage-head-copy" });
    copy.appendChild(ui.h("p", { class: "kicker", text: "Studio usage" }));
    copy.appendChild(ui.h("h1", { id: "usage-title", text: "Usage & Optimizations" }));
    copy.appendChild(ui.h("p", {
      class: "panel-lead",
      text: "Token usage, cost and cache efficiency from OpenCode — with the measured optimizations ledger. Cost comes from OpenCode's own field; cache savings are an estimate in tokens, not dollars.",
    }));
    head.appendChild(copy);
    const side = ui.h("div", { class: "usage-head-side" });
    el.chip = ui.h("span", { class: "usage-status-chip", dataset: { tone: "neutral" } });
    el.chipDot = ui.h("span", { class: "usage-status-dot", attrs: { "aria-hidden": "true" } });
    el.chipText = ui.h("span");
    el.chip.append(el.chipDot, el.chipText);
    side.appendChild(el.chip);
    head.appendChild(side);
    root.appendChild(head);

    const controls = ui.h("div", { class: "usage-controls" });
    el.windowGroup = ui.h("div", { class: "usage-window", attrs: { role: "group", "aria-label": "Usage time window" } });
    U.WINDOW_OPTIONS.forEach((opt) => {
      const btn = ui.h("button", {
        type: "button",
        class: "usage-window-btn",
        dataset: { window: opt.id },
        attrs: { "aria-pressed": opt.id === currentWindow ? "true" : "false", title: opt.label },
        text: opt.short,
      });
      btn.addEventListener("click", () => selectWindow(opt.id));
      el.windowButtons.push(btn);
      el.windowGroup.appendChild(btn);
    });
    controls.appendChild(el.windowGroup);
    el.meta = ui.h("p", { class: "usage-meta" });
    controls.appendChild(el.meta);
    root.appendChild(controls);

    el.errorBanner = ui.h("div", { class: "banner banner-error usage-banner", role: "alert", hidden: true });
    el.warnBanner = ui.h("div", { class: "banner banner-warn usage-banner", hidden: true });
    root.appendChild(el.errorBanner);
    root.appendChild(el.warnBanner);

    el.loading = ui.h("div", { class: "usage-loading" });
    el.loading.appendChild(ui.skeleton(5, true));
    el.loading.appendChild(ui.h("p", { class: "sr-only", attrs: { role: "status" }, text: "Loading usage…" }));
    root.appendChild(el.loading);

    el.content = ui.h("div", { class: "usage-content", hidden: true });
    root.appendChild(el.content);
  }

  // --- header, banners, window state --------------------------------------
  function setChip(label, tone) {
    el.chip.dataset.tone = tone;
    el.chipText.textContent = label;
  }

  function syncWindowButtons() {
    el.windowButtons.forEach((btn) => {
      const on = btn.dataset.window === currentWindow;
      btn.setAttribute("aria-pressed", on ? "true" : "false");
      btn.classList.toggle("is-active", on);
    });
  }

  function renderMeta(model) {
    ui.clear(el.meta);
    const bits = [model.windowLabel || U.windowLabel(model.windowId)];
    if (model.rangeLabel) bits.push(model.rangeLabel);
    if (model.state === "stale" && model.lastSuccessAt) bits.push("last known " + C.fmtTime(model.lastSuccessAt));
    else if (model.generatedAt) bits.push("as of " + C.fmtTime(model.generatedAt));
    bits.forEach((text, i) => {
      if (i) el.meta.appendChild(ui.h("span", { class: "usage-meta-sep", attrs: { "aria-hidden": "true" }, text: "·" }));
      el.meta.appendChild(ui.h("span", { text }));
    });
  }

  function renderBanners(model, payload) {
    ui.clear(el.errorBanner);
    ui.clear(el.warnBanner);
    el.errorBanner.hidden = true;
    el.warnBanner.hidden = true;
    if (fetchError) {
      el.errorBanner.hidden = false;
      el.errorBanner.appendChild(ui.h("strong", { text: "Could not refresh usage." }));
      el.errorBanner.appendChild(ui.h("span", {
        text: " " + fetchError + " — showing the last loaded data from " + C.fmtTime(payload.generated_at) + ".",
      }));
    }
    if (model.state === "stale") {
      el.warnBanner.hidden = false;
      el.warnBanner.appendChild(ui.h("strong", { text: "Showing last known usage" }));
      const when = model.lastSuccessAt ? " from " + C.fmtTime(model.lastSuccessAt) : "";
      const why = model.error ? " — live refresh failed: " + model.error : "";
      el.warnBanner.appendChild(ui.h("span", { text: when + why + "." }));
      return;
    }
    if (model.state === "degraded") {
      el.warnBanner.hidden = false;
      const body = ui.h("div", { class: "usage-banner-body" });
      body.appendChild(ui.h("strong", { text: "Partial data" }));
      if (model.issues.length) {
        const list = ui.h("ul", { class: "usage-issue-list" });
        model.issues.forEach((issue) => list.appendChild(ui.h("li", { text: issue.label + ": " + issue.error })));
        body.appendChild(list);
      }
      if (model.basisNote) body.appendChild(ui.h("p", { class: "usage-banner-note", text: model.basisNote }));
      else if (!model.issues.length && model.error) body.appendChild(ui.h("p", { class: "usage-banner-note", text: model.error }));
      el.warnBanner.appendChild(body);
    }
  }

  function announceIfChanged(model) {
    const sig = [model.state, model.windowId, model.totals.costLabel, model.totals.tokensLabel].join("|");
    if (sig === lastSig) return;
    const first = lastSig === "";
    lastSig = sig;
    if (first) return;
    let message;
    if (model.state === "unavailable") message = "Usage unavailable — " + (model.error || "OpenCode API unavailable");
    else if (model.state === "stale") message = "Usage: showing last known data for " + model.windowLabel;
    else message = "Usage " + model.stateLabel.toLowerCase() + " for " + model.windowLabel + ": " + model.totals.costLabel + ", " + model.totals.tokensLabel + " tokens.";
    ctx.announce(message);
  }

  // --- small builders -----------------------------------------------------
  function idChip(icon, colour, extraClass) {
    const span = ui.h("span", { class: "usage-id" + (extraClass ? " " + extraClass : ""), dataset: { colour: colour } });
    span.appendChild(ui.icon(icon, 14));
    return span;
  }

  function miniBar(ratio) {
    const svg = ui.svgEl("svg", { class: "usage-row-bar", viewBox: "0 0 100 6", preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" });
    svg.appendChild(ui.svgEl("rect", { class: "usage-bar-track", x: 0, y: 0, width: 100, height: 6, rx: 3 }));
    if (ratio > 0) {
      const w = Math.min(100, Math.max(ratio * 100, 1.5));
      svg.appendChild(ui.svgEl("rect", { class: "usage-bar-fill", x: 0, y: 0, width: w.toFixed(2), height: 6, rx: 3 }));
    }
    return svg;
  }

  function cardHead(title, id, asideText) {
    const head = ui.h("div", { class: "usage-card-head" });
    head.appendChild(ui.h("h2", { id: id, text: title }));
    if (asideText) head.appendChild(ui.h("span", { class: "usage-card-aside", text: asideText }));
    return head;
  }

  // --- KPIs ----------------------------------------------------------------
  function kpiCard(cls, label, value, sub, title) {
    const card = ui.h("article", { class: "usage-kpi " + cls });
    card.appendChild(ui.h("span", { class: "usage-kpi-label", text: label }));
    const val = ui.h("strong", { class: "usage-kpi-value", text: value });
    if (title) val.setAttribute("title", title);
    card.appendChild(val);
    const subEl = ui.h("span", { class: "usage-kpi-sub" });
    if (Array.isArray(sub)) ui.append(subEl, sub);
    else subEl.textContent = sub || "";
    card.appendChild(subEl);
    return card;
  }

  function buildKpis(model) {
    const t = model.totals;
    const sec = ui.h("section", { class: "usage-kpis-wrap", attrs: { "aria-labelledby": "usage-totals-title" } });
    sec.appendChild(ui.h("h2", { id: "usage-totals-title", class: "sr-only", text: "Usage totals" }));
    const grid = ui.h("div", { class: "usage-kpis" });
    grid.appendChild(kpiCard("usage-kpi--cost", "Cost (USD)", t.costLabel, t.costSub, t.costTitle));
    grid.appendChild(kpiCard("usage-kpi--tokens", "Tokens", t.tokensLabel, t.tokensSub, t.tokensTitle));
    grid.appendChild(kpiCard("usage-kpi--sessions", "Sessions", t.sessionsLabel, t.sessionsSub, t.sessionsTitle));
    grid.appendChild(kpiCard("usage-kpi--steps", "Steps", t.stepsLabel, t.stepsSub, t.stepsTitle));
    let tcSub;
    if (t.statsBasis) {
      tcSub = [
        ui.h("span", { text: t.toolCallsOkLabel + " ok · " }),
        ui.h("span", { class: "usage-fail", text: t.toolCallsFailedLabel + " failed" }),
      ];
    } else {
      tcSub = t.toolCallsSub;
    }
    grid.appendChild(kpiCard("usage-kpi--tools", "Tool calls", t.toolCallsLabel, tcSub, t.toolCallsTitle));
    grid.appendChild(kpiCard("usage-kpi--days", "Active days", t.activeDaysLabel, t.activeDaysSub));
    sec.appendChild(grid);
    return sec;
  }

  // --- tokens + cache ------------------------------------------------------
  function buildTokens(model) {
    const sec = ui.h("section", { class: "usage-card usage-tokens", attrs: { "aria-labelledby": "usage-tokens-title" } });
    sec.appendChild(cardHead("Tokens", "usage-tokens-title", model.tokenTotalLabel + " total"));
    sec.appendChild(ui.h("p", { class: "usage-card-note", text: model.tokenInputLabel + " total input including cache read and cache write." }));
    const bar = ui.svgEl("svg", {
      class: "usage-comp",
      viewBox: "0 0 100 8",
      preserveAspectRatio: "none",
      role: "img",
      "aria-label": "Token composition: " + (model.tokenCompositionAria || "no tokens recorded"),
    });
    if (model.tokenSegments.rects.length) {
      model.tokenSegments.rects.forEach((rect) => {
        bar.appendChild(ui.svgEl("rect", {
          class: "usage-comp-seg",
          "data-seg": rect.seg,
          x: rect.x.toFixed(2),
          y: 0,
          width: Math.max(rect.w, 0.4).toFixed(2),
          height: 8,
          rx: 1.2,
        }));
      });
    } else {
      bar.appendChild(ui.svgEl("rect", { class: "usage-comp-empty", x: 0, y: 0, width: 100, height: 8, rx: 1.2 }));
    }
    sec.appendChild(bar);
    const list = ui.h("ul", { class: "usage-token-rows" });
    model.tokenRows.forEach((row) => {
      const li = ui.h("li", { class: "usage-token-row" });
      li.appendChild(ui.h("span", { class: "usage-swatch", dataset: { seg: row.seg }, attrs: { "aria-hidden": "true" } }));
      li.appendChild(ui.h("span", { class: "usage-token-name", text: row.label }));
      li.appendChild(ui.h("strong", { class: "usage-token-value", text: row.display }));
      li.appendChild(ui.h("span", { class: "usage-token-share", text: row.shareLabel }));
      list.appendChild(li);
    });
    sec.appendChild(list);
    sec.appendChild(ui.h("p", { class: "usage-foot", text: "Total = input + cache read + cache write + output + reasoning." }));
    return sec;
  }

  function buildCache(model) {
    const c = model.cache;
    const sec = ui.h("section", { class: "usage-card usage-cache", attrs: { "aria-labelledby": "usage-cache-title" } });
    sec.appendChild(cardHead("Cache efficiency", "usage-cache-title", c.hitLabel + " hit ratio"));
    const top = ui.h("div", { class: "usage-cache-top" });
    const donut = ui.h("div", { class: "usage-donut" });
    const svg = ui.svgEl("svg", { class: "usage-donut-svg", viewBox: "0 0 84 84", role: "img", "aria-label": "Cache hit ratio " + c.hitLabel });
    svg.appendChild(ui.svgEl("circle", { class: "usage-donut-track", cx: 42, cy: 42, r: c.arc.radius }));
    if (c.arc.filled > 0.01) {
      // Zero filled length still paints a round-cap dot, so omit the fill circle when empty.
      svg.appendChild(ui.svgEl("circle", {
        class: "usage-donut-fill",
        cx: 42,
        cy: 42,
        r: c.arc.radius,
        "stroke-dasharray": c.arc.dashArray,
        transform: "rotate(-90 42 42)",
      }));
    }
    donut.appendChild(svg);
    const centre = ui.h("div", { class: "usage-donut-centre", attrs: { "aria-hidden": "true" } });
    centre.appendChild(ui.h("strong", { text: c.hitLabel }));
    centre.appendChild(ui.h("span", { text: "hit ratio" }));
    donut.appendChild(centre);
    top.appendChild(donut);
    const copy = ui.h("div", { class: "usage-cache-copy" });
    const line = ui.h("p", { class: "usage-cache-line" });
    line.appendChild(ui.h("strong", { text: c.hitLabel }));
    line.appendChild(document.createTextNode(" of input tokens were cache reads"));
    copy.appendChild(line);
    copy.appendChild(ui.h("p", {
      class: "usage-cache-note",
      text: "hit ratio = cache read ÷ (uncached input + cache read). Cache read share: " + c.shareLabel + " of all recorded tokens.",
    }));
    top.appendChild(copy);
    sec.appendChild(top);

    const list = ui.h("ul", { class: "usage-cache-rows" });
    const saved = ui.h("li", { class: "usage-cache-row usage-cache-row--saved" });
    saved.appendChild(ui.h("span", { class: "usage-cache-label", text: "Estimated input saved" }));
    saved.appendChild(ui.h("strong", { class: "usage-cache-value", text: c.estimatedSavedLabel }));
    const savedSub = ui.h("span", { class: "usage-cache-sub" });
    savedSub.appendChild(ui.h("span", { class: "usage-chip usage-chip--estimated", text: "estimated" }));
    savedSub.appendChild(ui.h("span", {
      text: "1:1 cache-read token estimate — never a dollar figure; no provider price table is used.",
    }));
    saved.appendChild(savedSub);
    list.appendChild(saved);
    [
      ["Cache read", c.cacheReadLabel],
      ["Cache write", c.cacheWriteLabel],
      ["Uncached input", c.uncachedLabel],
      ["Cache read share", c.shareLabel],
    ].forEach((pair) => {
      const li = ui.h("li", { class: "usage-cache-row" });
      li.appendChild(ui.h("span", { class: "usage-cache-label", text: pair[0] }));
      li.appendChild(ui.h("strong", { class: "usage-cache-value", text: pair[1] }));
      list.appendChild(li);
    });
    sec.appendChild(list);
    if (!c.active) sec.appendChild(ui.h("p", { class: "usage-empty", text: c.emptyNote }));
    return sec;
  }

  // --- series --------------------------------------------------------------
  function buildSeries(model) {
    const sec = ui.h("section", { class: "usage-card usage-series", attrs: { "aria-labelledby": "usage-series-title" } });
    const geom = model.series;
    const aside = geom ? geom.days + (geom.days === 1 ? " day" : " days") + " · peak " + U.fmtCount(geom.max) + " steps" : "";
    sec.appendChild(cardHead("Steps per day", "usage-series-title", aside));
    if (!geom) {
      sec.appendChild(ui.h("p", { class: "usage-empty", text: model.seriesEmptyNote }));
      return sec;
    }
    const fig = ui.h("figure", { class: "usage-spark-wrap" });
    const svg = ui.svgEl("svg", {
      class: "usage-spark",
      viewBox: "0 0 " + geom.width + " " + geom.height,
      preserveAspectRatio: "none",
      role: "img",
      "aria-label": "Steps per day: " + model.seriesAria,
    });
    svg.appendChild(ui.svgEl("line", { class: "usage-spark-base", x1: 0, y1: geom.height, x2: geom.width, y2: geom.height }));
    svg.appendChild(ui.svgEl("path", { class: "usage-spark-area", d: geom.area }));
    svg.appendChild(ui.svgEl("path", { class: "usage-spark-line", d: geom.line, "vector-effect": "non-scaling-stroke" }));
    fig.appendChild(svg);
    const axis = ui.h("figcaption", { class: "usage-spark-axis" });
    axis.appendChild(ui.h("span", { text: U.fmtDayYear(geom.firstDate) }));
    axis.appendChild(ui.h("span", {
      class: "usage-spark-peak",
      text: geom.peak ? "peak " + U.fmtCount(geom.peak.steps) + " · " + U.fmtDay(geom.peak.date) : "no steps",
    }));
    axis.appendChild(ui.h("span", { text: U.fmtDayYear(geom.lastDate) }));
    fig.appendChild(axis);
    sec.appendChild(fig);
    return sec;
  }

  // --- breakdowns ----------------------------------------------------------
  function rowItem(row, kind) {
    const li = ui.h("li", { class: "usage-row", dataset: { kind: kind } });
    const head = ui.h("div", { class: "usage-row-head" });
    head.appendChild(idChip(row.icon, row.colour));
    const title = ui.h("div", { class: "usage-row-title" });
    const name = ui.h("strong", { class: "usage-row-name", text: row.name || row.label || row.taskId || "—" });
    if (kind === "task") name.classList.add("usage-mono");
    title.appendChild(name);
    const subText = kind === "task" ? row.subLine : row.sub;
    const sub = ui.h("span", { class: "usage-row-sub", text: subText || "" });
    if (kind === "task" && subText) sub.setAttribute("title", subText);
    title.appendChild(sub);
    head.appendChild(title);
    const figs = ui.h("div", { class: "usage-row-figs" });
    figs.appendChild(ui.h("strong", { class: "usage-row-cost", text: row.costLabel }));
    figs.appendChild(ui.h("span", { class: "usage-row-tokens", text: row.tokensLabel }));
    head.appendChild(figs);
    li.appendChild(head);
    li.appendChild(miniBar(row.ratio));
    return li;
  }

  function breakdownCard(opts) {
    const card = ui.h("section", {
      class: "usage-card" + (opts.wide ? " usage-card--wide" : ""),
      attrs: { "aria-labelledby": opts.titleId },
    });
    const head = ui.h("div", { class: "usage-card-head" });
    head.appendChild(ui.h("h3", { id: opts.titleId, text: opts.title }));
    if (opts.aside) head.appendChild(ui.h("span", { class: "usage-card-aside", text: opts.aside }));
    card.appendChild(head);
    if (opts.unavailableNote) {
      card.appendChild(ui.h("p", { class: "usage-empty usage-empty--warn", text: opts.unavailableNote }));
      return card;
    }
    if (opts.partialNote) {
      card.appendChild(ui.h("p", { class: "usage-empty usage-empty--warn", text: opts.partialNote }));
    }
    if (!opts.rows.length) {
      card.appendChild(ui.h("p", { class: "usage-empty", text: opts.emptyText }));
      return card;
    }
    const list = ui.h("ul", { class: "usage-rows" });
    opts.rows.forEach((row) => list.appendChild(rowItem(row, opts.kind)));
    card.appendChild(list);
    if (opts.more) card.appendChild(opts.more);
    return card;
  }

  function buildBreakdowns(model) {
    const sec = ui.h("section", { class: "usage-breakdowns", attrs: { "aria-labelledby": "usage-breakdowns-title" } });
    const head = ui.h("div", { class: "section-head" });
    head.appendChild(ui.h("h2", { id: "usage-breakdowns-title", text: "Breakdowns" }));
    head.appendChild(ui.h("span", { class: "section-aside", text: "ranked by cost · whole session records, including subagents" }));
    sec.appendChild(head);
    const grid = ui.h("div", { class: "usage-breakdown-grid" });
    const rollupNote = model.rollupsAvailable ? "" : "Rollups unavailable — " + model.rollupsError + ".";
    const partialNote = model.rollupsPartial ? "Partial rollups — " + model.rollupsPartial + "." : "";

    grid.appendChild(breakdownCard({
      title: "By agent",
      titleId: "usage-agents-title",
      aside: model.agents.length ? model.agents.length + (model.agents.length === 1 ? " agent" : " agents") : "",
      rows: model.agents,
      kind: "agent",
      unavailableNote: rollupNote,
      partialNote: partialNote,
      emptyText: "No agent usage recorded in this window yet.",
    }));
    grid.appendChild(breakdownCard({
      title: "By project",
      titleId: "usage-projects-title",
      aside: model.projects.length ? model.projects.length + (model.projects.length === 1 ? " project" : " projects") : "",
      rows: model.projects,
      kind: "project",
      unavailableNote: rollupNote,
      partialNote: partialNote,
      emptyText: "No project usage recorded in this window yet.",
    }));

    const totalTasks = model.tasks.length;
    const shownTasks = tasksExpanded ? model.tasks : model.tasks.slice(0, TASK_PREVIEW);
    const taskAside = totalTasks
      ? totalTasks + (totalTasks === 1 ? " task" : " tasks") + (totalTasks > shownTasks.length ? " · showing top " + shownTasks.length : "")
      : "";
    let more = null;
    if (totalTasks > TASK_PREVIEW) {
      more = ui.h("button", {
        type: "button",
        class: "btn-ui btn-ghost usage-more",
        attrs: { "aria-expanded": tasksExpanded ? "true" : "false" },
        text: tasksExpanded ? "Show top " + TASK_PREVIEW + " tasks" : "Show all " + totalTasks + " tasks",
      });
      more.addEventListener("click", () => {
        tasksExpanded = !tasksExpanded;
        if (data) buildContent(U.describePayload(data), data);
      });
    }
    grid.appendChild(breakdownCard({
      title: "By task",
      titleId: "usage-tasks-title",
      wide: true,
      aside: taskAside,
      rows: shownTasks,
      kind: "task",
      unavailableNote: rollupNote,
      partialNote: partialNote,
      emptyText: "No task-linked sessions in this window yet.",
      more: more,
    }));
    sec.appendChild(grid);
    return sec;
  }

  // --- top sessions --------------------------------------------------------
  function buildTopSessions(model) {
    const sec = ui.h("section", { class: "usage-card usage-top", attrs: { "aria-labelledby": "usage-top-title" } });
    const aside = model.rollupsAvailable && model.sessions.length
      ? "highest cost first · " + model.sessions.length + (model.sessions.length === 1 ? " session" : " sessions")
      : "";
    sec.appendChild(cardHead("Top sessions", "usage-top-title", aside));
    if (!model.rollupsAvailable) {
      sec.appendChild(ui.h("p", { class: "usage-empty usage-empty--warn", text: "Top sessions unavailable — " + model.rollupsError + "." }));
      return sec;
    }
    if (model.rollupsPartial) {
      sec.appendChild(ui.h("p", { class: "usage-empty usage-empty--warn", text: "Partial sessions — " + model.rollupsPartial + "." }));
    }
    if (!model.sessions.length) {
      sec.appendChild(ui.h("p", { class: "usage-empty", text: "No sessions recorded in this window yet." }));
      return sec;
    }
    const list = ui.h("ol", { class: "usage-sessions" });
    model.sessions.forEach((s) => {
      const li = ui.h("li", { class: "usage-session" });
      li.appendChild(ui.h("span", { class: "usage-session-rank", attrs: { "aria-hidden": "true" }, text: String(s.rank) }));
      const main = ui.h("div", { class: "usage-session-main" });
      const title = ui.h("strong", { class: "usage-session-title" + (s.hasTitle ? "" : " usage-session-untitled"), text: s.title });
      if (s.hasTitle) title.setAttribute("title", s.title);
      main.appendChild(title);
      const meta = ui.h("div", { class: "usage-session-meta" });
      const who = ui.h("span", { class: "usage-session-who" });
      who.appendChild(idChip(s.icon, s.colour, "usage-id--sm"));
      who.appendChild(ui.h("span", { text: s.name }));
      meta.appendChild(who);
      if (s.projectLabel) meta.appendChild(ui.h("span", { class: "usage-session-tag", text: s.projectLabel }));
      if (s.taskId) meta.appendChild(ui.h("span", { class: "usage-session-tag usage-mono", text: s.taskId }));
      if (s.updatedAt) meta.appendChild(ui.h("span", { class: "usage-session-time", text: "updated " + C.fmtRel(s.updatedAt) }));
      main.appendChild(meta);
      li.appendChild(main);
      const figs = ui.h("div", { class: "usage-session-figs" });
      figs.appendChild(ui.h("strong", { class: "usage-session-cost", text: s.costLabel }));
      figs.appendChild(ui.h("span", { class: "usage-session-tokens", text: s.tokensLabel + " tok" }));
      li.appendChild(figs);
      list.appendChild(li);
    });
    sec.appendChild(list);
    return sec;
  }

  // --- optimizations ledger ------------------------------------------------
  function buildOptimizations(model) {
    const opt = model.optimizations;
    const sec = ui.h("section", { class: "usage-card usage-opts", attrs: { "aria-labelledby": "usage-opts-title" } });
    const head = ui.h("div", { class: "usage-opts-head" });
    const copy = ui.h("div", { class: "usage-opts-copy" });
    copy.appendChild(ui.h("p", { class: "kicker", text: "Measured" }));
    copy.appendChild(ui.h("h2", { id: "usage-opts-title", text: "Optimizations" }));
    copy.appendChild(ui.h("p", {
      class: "usage-opts-lead",
      text: "Quantified changes with real before → after measurements. No guessed multipliers — only what was actually recorded.",
    }));
    head.appendChild(copy);
    const asideBits = [];
    if (opt.rows.length) asideBits.push(opt.rows.length + (opt.rows.length === 1 ? " entry" : " entries"));
    if (opt.updatedAt) asideBits.push("updated " + C.fmtDate(opt.updatedAt));
    if (asideBits.length) head.appendChild(ui.h("span", { class: "usage-card-aside", text: asideBits.join(" · ") }));
    sec.appendChild(head);

    if (opt.sourceFailed) {
      sec.appendChild(ui.h("p", { class: "usage-empty usage-empty--warn", text: "Optimizations ledger unavailable — " + opt.error + "." }));
      return sec;
    }
    if (opt.empty) {
      const box = ui.h("div", { class: "usage-opt-empty" });
      box.appendChild(ui.h("strong", { text: opt.emptyNote }));
      box.appendChild(ui.h("span", {
        text: "Only entries with a real measured before → after are listed here. Record them in work/metrics/optimizations.json and they appear when the ledger is updated.",
      }));
      sec.appendChild(box);
      return sec;
    }
    const list = ui.h("ol", { class: "usage-opt-list" });
    opt.rows.forEach((entry) => {
      const li = ui.h("li", { class: "usage-opt" });
      const top = ui.h("div", { class: "usage-opt-top" });
      top.appendChild(ui.h("h3", { class: "usage-opt-title", text: entry.title }));
      if (entry.date) top.appendChild(ui.h("span", { class: "usage-opt-date", text: entry.date }));
      li.appendChild(top);
      if (entry.changed) li.appendChild(ui.h("p", { class: "usage-opt-changed", text: entry.changed }));
      const metrics = ui.h("div", { class: "usage-opt-metrics" });
      if (entry.metric) metrics.appendChild(ui.h("span", { class: "usage-opt-metric", text: entry.metric }));
      const chain = ui.h("span", { class: "usage-opt-chain" });
      chain.appendChild(ui.h("span", { class: "usage-opt-before", text: entry.before }));
      chain.appendChild(ui.h("span", { class: "usage-opt-arrow", attrs: { "aria-hidden": "true" }, text: "→" }));
      chain.appendChild(ui.h("span", { class: "sr-only", text: "to" }));
      chain.appendChild(ui.h("span", { class: "usage-opt-after", text: entry.after }));
      metrics.appendChild(chain);
      metrics.appendChild(ui.h("span", { class: "usage-opt-delta", text: entry.delta }));
      li.appendChild(metrics);
      if (entry.receipt) {
        const foot = ui.h("p", { class: "usage-opt-receipt" });
        foot.appendChild(ui.h("span", { text: "Receipt: " }));
        foot.appendChild(ui.h("span", { class: "usage-mono", text: entry.receipt }));
        li.appendChild(foot);
      }
      list.appendChild(li);
    });
    sec.appendChild(list);
    return sec;
  }

  function buildUnavailable(model) {
    const card = ui.h("section", { class: "usage-card usage-unavailable", attrs: { "aria-labelledby": "usage-unavailable-title" } });
    card.appendChild(ui.h("p", { class: "kicker", text: "OpenCode unreachable" }));
    card.appendChild(ui.h("h2", { id: "usage-unavailable-title", text: "Usage unavailable" }));
    card.appendChild(ui.h("p", { class: "usage-unavailable-error", text: model.error || "OpenCode API unavailable" }));
    card.appendChild(ui.h("p", {
      class: "usage-unavailable-note",
      text: "No token, cost or cache numbers are shown because the OpenCode API didn't answer. Nothing is estimated or invented; the optimizations ledger below is read from disk and stays honest.",
    }));
    if (model.issues.length) {
      const list = ui.h("ul", { class: "usage-issue-list" });
      model.issues.forEach((issue) => list.appendChild(ui.h("li", { text: issue.label + ": " + issue.error })));
      card.appendChild(list);
    }
    card.appendChild(ui.button({
      label: "Try again",
      kind: "primary",
      iconName: "refresh",
      onClick: () => load({ refresh: true }),
    }));
    return card;
  }

  // --- content -------------------------------------------------------------
  function buildContent(model, payload) {
    ui.clear(el.content);
    if (model.state === "unavailable") {
      el.content.appendChild(buildUnavailable(model));
      el.content.appendChild(buildOptimizations(model));
      return;
    }
    if (model.empty) {
      const note = ui.h("p", { class: "usage-empty-note" });
      note.appendChild(ui.h("strong", { text: "No usage recorded in this window yet." }));
      note.appendChild(ui.h("span", { text: " Totals will appear here once OpenCode sessions run in this range." }));
      el.content.appendChild(note);
    }
    el.content.appendChild(buildKpis(model));
    const overview = ui.h("div", { class: "usage-overview" });
    overview.appendChild(buildTokens(model));
    overview.appendChild(buildCache(model));
    el.content.appendChild(overview);
    el.content.appendChild(buildSeries(model));
    el.content.appendChild(buildBreakdowns(model));
    el.content.appendChild(buildTopSessions(model));
    el.content.appendChild(buildOptimizations(model));
  }

  function render() {
    const payload = data;
    const loading = !payload && !fetchError;
    el.loading.hidden = !loading;
    if (loading) {
      el.content.hidden = true;
      ui.clear(el.errorBanner);
      ui.clear(el.warnBanner);
      el.errorBanner.hidden = true;
      el.warnBanner.hidden = true;
      el.meta.textContent = "Loading usage…";
      setChip("Loading", "neutral");
      return;
    }
    el.loading.hidden = true;
    if (!payload) {
      el.content.hidden = false;
      ui.clear(el.content);
      ui.clear(el.errorBanner);
      ui.clear(el.warnBanner);
      el.errorBanner.hidden = true;
      el.warnBanner.hidden = true;
      el.meta.textContent = "";
      setChip("Unavailable", "bad");
      const card = ui.h("section", { class: "usage-card usage-error-card", attrs: { "aria-labelledby": "usage-error-title" } });
      card.appendChild(ui.h("h2", { id: "usage-error-title", text: "Couldn't load usage" }));
      card.appendChild(ui.errorState({
        title: "Usage request failed",
        text: (fetchError || "Request failed") + ". Check the dashboard server and try again.",
        retryLabel: "Try again",
        onRetry: () => load({ refresh: true }),
      }));
      el.content.appendChild(card);
      return;
    }
    const model = U.describePayload(payload);
    el.content.hidden = false;
    renderMeta(model);
    setChip(model.stateLabel, model.stateTone);
    renderBanners(model, payload);
    if (model.available && !model.stale) ctx.setAsOf(payload.generated_at);
    else if (model.stale) ctx.setAsOf(model.lastSuccessAt || "");
    else ctx.setAsOf("");
    buildContent(model, payload);
    announceIfChanged(model);
  }

  // --- loading / window switching -----------------------------------------
  async function load(opts) {
    const o = opts && typeof opts === "object" ? opts : {};
    const win = o.windowId || currentWindow;
    const refresh = o.refresh === true;
    const seq = ++requestSeq;
    const url = "/api/plugins/usage?window=" + encodeURIComponent(win) + (refresh ? "&refresh=1" : "");
    if (!data && refresh) {
      // Retry from an error card: show the loading skeleton while the request runs.
      fetchError = null;
      render();
    }
    try {
      const next = await ui.api.get(url);
      if (seq !== requestSeq || win !== currentWindow) return;
      if (!next || typeof next !== "object") throw new Error("Unexpected usage response");
      cache.set(win, next);
      data = next;
      fetchError = null;
      lastFetchAt = Date.now();
      render();
    } catch (err) {
      if (seq !== requestSeq || win !== currentWindow) return;
      const message = (err && err.message) || "Request failed";
      const firstFail = !fetchError;
      fetchError = message;
      if (cache.has(win)) data = cache.get(win);
      else if (!(data && data.window && data.window.id === win)) data = null;
      render();
      if (data && !o.silent && firstFail) {
        ctx.toast("Could not refresh usage — showing the last loaded data.", "amber", 4200);
      }
    }
  }

  function selectWindow(id) {
    if (id === currentWindow) return;
    currentWindow = id;
    tasksExpanded = false;
    syncWindowButtons();
    const cached = cache.get(id);
    data = cached || null;
    fetchError = null;
    render();
    load({ windowId: id, silent: Boolean(cached) });
  }

  function schedule() {
    if (timer) window.clearTimeout(timer);
    if (!active) return;
    timer = window.setTimeout(async () => {
      if (document.hidden) { schedule(); return; }
      await load({ silent: true });
      schedule();
    }, POLL_MS);
  }

  return {
    async mount(container) {
      build();
      container.appendChild(root);
      syncWindowButtons();
      render();
      active = true;
      await load({});
      schedule();
    },
    onShow() {
      active = true;
      schedule();
      if (!lastFetchAt || Date.now() - lastFetchAt > POLL_MS) load({ silent: true });
    },
    onHide() {
      active = false;
      if (timer) { window.clearTimeout(timer); timer = null; }
    },
    async onRefresh() {
      cache.clear();
      await load({ refresh: true });
    },
    async refresh() {
      cache.clear();
      await load({ refresh: true });
    },
    unmount() {
      active = false;
      if (timer) window.clearTimeout(timer);
    },
  };
}
