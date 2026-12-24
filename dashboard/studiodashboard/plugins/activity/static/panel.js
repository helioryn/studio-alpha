/* Activity plugin panel — recent Studio activity from the ledger, radar sweeps, recorded decisions and audit log.
 * Data: GET /api/plugins/activity/activity?limit=30 (degrades per source). */
import * as ui from "/ui.js";
import { ensureStyle } from "/ui.js";

const C = window.StudioCore;
const POLL_MS = 30000;
const PAGE = 15;

function sweepEntry(sweep, index) {
  if (!sweep) return null;
  const incidents = sweep.incidents ? String(sweep.incidents) : "unknown";
  const newItems = sweep.new_items ? String(sweep.new_items) : "";
  const clean = incidents.toLowerCase() === "none" && /^none\b/i.test(newItems);
  let text = "Radar swept — " + (incidents.toLowerCase() === "none" ? "no incidents" : "incidents: " + C.truncate(incidents, 48));
  if (newItems && !/^none\b/i.test(newItems)) text += "; new items: " + C.truncate(newItems, 72);
  return {
    id: "radar-" + (sweep.sweep_utc || index),
    ts: C.parseTime(sweep.sweep_utc),
    timeText: sweep.sweep_utc ? String(sweep.sweep_utc) + " UTC" : "",
    label: "Radar",
    tone: clean ? "amber" : "amber",
    text,
    detail: [
      sweep.window ? { label: "Window", value: sweep.window } : null,
      { label: "Incidents", value: incidents },
      newItems ? { label: "New items", value: newItems } : null,
      sweep.action ? { label: "Action", value: sweep.action } : null,
    ].filter(Boolean),
    url: "",
  };
}

function decisionTone(action, wakeState) {
  if (wakeState === "failed") return "bad";
  if (action === "approve") return "good";
  if (action === "deny") return "bad";
  if (action === "later") return "amber";
  return "neutral";
}

function decisionEntry(rec) {
  if (!rec) return null;
  const action = rec.action || "";
  const wakeState = rec.wake_state || "";
  const label = C.decisionActionLabel(action);
  let text = (label || "Decision") + " — " + C.truncate(rec.question || "(question not recorded)", 86);
  if (rec.snoozed_until && action === "later") text += " · snoozed until " + C.fmtShortDate(rec.snoozed_until);
  const detail = [
    { label: "Question", value: rec.question || "(not recorded)" },
    { label: "Action", value: action || "—" },
    { label: "Wake", value: wakeState || "—" },
    rec.note_chars ? { label: "Note", value: rec.note_chars + " characters" } : null,
    rec.snoozed_until ? { label: "Snoozed until", value: C.fmtTime(rec.snoozed_until) } : null,
    { label: "Recorded", value: C.fmtTime(rec.created_at) },
    rec.record_id ? { label: "Record", value: rec.record_id } : null,
  ].filter(Boolean);
  return {
    id: "decision-" + (rec.record_id || rec.created_at || rec.item_id),
    ts: C.parseTime(rec.created_at),
    timeText: rec.created_at ? C.fmtRel(rec.created_at) : "",
    label: "Decision",
    tone: decisionTone(action, wakeState),
    text,
    detail,
    url: "",
  };
}

function auditEntry(entry, index) {
  if (!entry) return null;
  const ok = entry.ok !== false;
  const params = entry.params && typeof entry.params === "object" ? entry.params : {};
  const paramBits = Object.keys(params).slice(0, 4).map((k) => k + ": " + String(params[k]));
  const detail = [
    { label: "Action", value: entry.action || "—" },
    { label: "Result", value: entry.result || (ok ? "ok" : "failed") },
    entry.duration_ms !== null && entry.duration_ms !== undefined ? { label: "Duration", value: entry.duration_ms + " ms" } : null,
    paramBits.length ? { label: "Params", value: paramBits.join(" · ") } : null,
    { label: "Time", value: C.fmtTime(entry.ts) },
  ].filter(Boolean);
  return {
    id: "audit-" + (entry.ts || index) + "-" + (entry.action || ""),
    ts: C.parseTime(entry.ts),
    timeText: entry.ts ? C.fmtRel(entry.ts) : "",
    label: "Audit",
    tone: ok ? "neutral" : "bad",
    text: (entry.action || "audit") + " — " + (entry.result || (ok ? "ok" : "failed")),
    detail,
    url: "",
  };
}

export function createPanel(ctx) {
  let root = null;
  let el = {};
  let active = false;
  let timer = null;
  let data = null;
  let fetchError = null;
  let lastFetchAt = 0;
  let limit = PAGE;
  let knownIds = null;
  let tasksShown = 8;

  function build() {
    ensureStyle("/plugins/activity/panel.css");
    root = ui.h("div", { class: "view activity-panel" });
    root.appendChild(ui.panelHead({
      kicker: "Studio activity",
      title: "Activity",
      lead: "Radar sweeps, recorded decisions, audit entries and tasks in flight — newest first.",
      actions: ui.h("span", { class: "asof" }),
      id: "activity-title",
    }));
    el.asof = root.querySelector(".asof");
    el.errorBanner = ui.h("div", { class: "banner banner-error", role: "alert", hidden: true });
    el.notes = ui.h("div", { class: "activity-notes" });
    root.appendChild(el.errorBanner);
    root.appendChild(el.notes);
    el.loading = ui.skeleton(4, true);
    root.appendChild(el.loading);
    el.content = ui.h("div", { class: "activity-content", hidden: true });

    const feedSec = ui.h("section", { class: "section", attrs: { "aria-labelledby": "activity-feed-title" } });
    el.feedAside = ui.h("span", { class: "section-aside" });
    feedSec.appendChild(ui.sectionHead("Recent activity", el.feedAside, "activity-feed-title"));
    el.feed = ui.h("ol", { class: "stream-list" });
    el.feedEmpty = ui.h("div", { class: "empty-state", hidden: true });
    el.feedMore = ui.button({ label: "Show older", kind: "ghost" });
    el.feedMore.hidden = true;
    feedSec.appendChild(el.feed);
    feedSec.appendChild(el.feedEmpty);
    feedSec.appendChild(el.feedMore);
    el.content.appendChild(feedSec);

    const tasksSec = ui.h("section", { class: "section", attrs: { "aria-labelledby": "activity-tasks-title" } });
    el.tasksAside = ui.h("span", { class: "section-aside" });
    tasksSec.appendChild(ui.sectionHead("In flight", el.tasksAside, "activity-tasks-title"));
    el.tasks = ui.h("div", { class: "flight-list" });
    el.tasksEmpty = ui.h("div", { class: "empty-state", hidden: true });
    el.tasksMore = ui.button({ label: "Show all", kind: "ghost" });
    el.tasksMore.hidden = true;
    tasksSec.appendChild(el.tasks);
    tasksSec.appendChild(el.tasksEmpty);
    tasksSec.appendChild(el.tasksMore);
    el.content.appendChild(tasksSec);
    root.appendChild(el.content);

    el.feedMore.addEventListener("click", () => { limit += PAGE; renderFeed(); });
    el.tasksMore.addEventListener("click", () => {
      if (!data) return;
      tasksShown = (data.active_tasks || []).length;
      renderTasks();
    });
  }

  function buildEntries(dataObj) {
    const entries = [];
    const radar = dataObj.radar || {};
    const sweeps = Array.isArray(radar.sweeps_recent) ? radar.sweeps_recent.slice() : [];
    if (!sweeps.length && radar.last_sweep) sweeps.push(radar.last_sweep);
    sweeps.forEach((sweep, i) => {
      const e = sweepEntry(sweep, i);
      if (e) entries.push(e);
    });
    (dataObj.decisions_recent || []).forEach((rec) => {
      const e = decisionEntry(rec);
      if (e) entries.push(e);
    });
    (dataObj.audit_recent || []).forEach((entry, i) => {
      const e = auditEntry(entry, i);
      if (e) entries.push(e);
    });
    entries.sort((a, b) => {
      const ta = a.ts === null ? -Infinity : a.ts;
      const tb = b.ts === null ? -Infinity : b.ts;
      if (tb !== ta) return tb - ta;
      return String(a.id).localeCompare(String(b.id));
    });
    // De-duplicate audit echoes of the same decision? Keep both: the audit row shows the write result.
    return entries;
  }

  function renderFeed(newEntries) {
    ui.clear(el.feed);
    const entries = buildEntries(data || {});
    el.feedAside.textContent = entries.length ? entries.length + " entries · newest first" : "quiet";
    if (!entries.length) {
      el.feed.hidden = true;
      el.feedEmpty.hidden = false;
      el.feedEmpty.textContent = "No activity recorded yet.";
      el.feedMore.hidden = true;
      return;
    }
    el.feed.hidden = false;
    el.feedEmpty.hidden = true;
    entries.slice(0, limit).forEach((entry, idx) => {
      const item = ui.h("li", { class: "stream-item" + (newEntries && newEntries[entry.id] ? " is-new" : ""), dataset: { kind: entry.label.toLowerCase(), tone: entry.tone } });
      const detailId = "activity-detail-" + idx;
      const row = ui.h("button", { type: "button", class: "stream-row", attrs: { "aria-expanded": "false", "aria-controls": detailId } });
      const badge = ui.h("span", { class: "stream-badge" });
      badge.appendChild(ui.h("span", { class: "stream-dot" }));
      badge.appendChild(ui.h("span", { class: "stream-kind", text: entry.label }));
      row.appendChild(badge);
      row.appendChild(ui.h("span", { class: "stream-text", text: entry.text }));
      const meta = ui.h("span", { class: "stream-time" });
      meta.appendChild(ui.h("span", { text: entry.timeText || "" }));
      const chev = ui.icon("chev", 16);
      chev.classList.add("stream-chev");
      meta.appendChild(chev);
      row.appendChild(meta);
      const detail = ui.h("div", { class: "stream-detail", id: detailId, hidden: true });
      if (entry.detail && entry.detail.length) {
        const dl = ui.h("dl", { class: "detail-list" });
        entry.detail.forEach((pair) => {
          dl.appendChild(ui.h("dt", { class: "detail-label", text: pair.label }));
          dl.appendChild(ui.h("dd", { class: "detail-value", text: pair.value }));
        });
        detail.appendChild(dl);
      } else {
        detail.appendChild(ui.h("p", { class: "stream-full", text: entry.text }));
      }
      row.addEventListener("click", () => {
        const open = detail.hidden;
        detail.hidden = !open;
        row.setAttribute("aria-expanded", open ? "true" : "false");
      });
      item.appendChild(row);
      item.appendChild(detail);
      el.feed.appendChild(item);
    });
    if (entries.length > limit) {
      el.feedMore.hidden = false;
      el.feedMore.textContent = "Show " + Math.min(PAGE, entries.length - limit) + " older of " + (entries.length - limit);
    } else {
      el.feedMore.hidden = true;
    }
  }

  function renderTasks() {
    ui.clear(el.tasks);
    const tasks = (data && Array.isArray(data.active_tasks)) ? data.active_tasks : [];
    el.tasksAside.textContent = tasks.length + " active";
    el.tasksMore.hidden = true;
    if (!tasks.length) {
      el.tasks.hidden = true;
      el.tasksEmpty.hidden = false;
      el.tasksEmpty.textContent = "No tasks in flight in the ledger.";
      return;
    }
    el.tasks.hidden = false;
    el.tasksEmpty.hidden = true;
    tasks.slice(0, tasksShown).forEach((task) => {
      const card = ui.h("article", { class: "flight" });
      const head = ui.h("div", { class: "flight-head" });
      head.appendChild(ui.h("span", { class: "flight-id", text: task.id || "task" }));
      if (task.owner) head.appendChild(ui.chip(task.owner));
      card.appendChild(head);
      card.appendChild(ui.h("div", { class: "flight-title", text: task.task || "(no title)" }));
      const meta = [task.projects, task.status].filter(Boolean).join(" · ");
      if (meta) card.appendChild(ui.h("div", { class: "flight-meta", text: meta }));
      if (task.next_step) card.appendChild(ui.h("div", { class: "flight-next", text: "Next: " + task.next_step }));
      el.tasks.appendChild(card);
    });
    if (tasks.length > tasksShown) {
      el.tasksMore.hidden = false;
      el.tasksMore.textContent = "Show all " + tasks.length + " tasks";
    }
  }

  function renderNotices(dataObj) {
    ui.clear(el.notes);
    const sources = (dataObj && dataObj.sources) || {};
    if (sources.ledger && sources.ledger.status !== "ok") {
      el.notes.appendChild(ui.notice("Ledger unavailable — tasks and radar sweeps may be missing: " + (sources.ledger.error || "unknown error"), true));
    }
    const radar = (dataObj && dataObj.radar) || {};
    if (radar.state_last_run) {
      el.notes.appendChild(ui.h("p", { class: "activity-meta", text: "Radar state last run: " + C.fmtTime(radar.state_last_run) }));
    } else if (dataObj) {
      el.notes.appendChild(ui.h("p", { class: "activity-meta", text: "Radar state last run: unavailable" }));
    }
  }

  function render() {
    el.loading.hidden = true;
    el.errorBanner.hidden = true;
    if (fetchError) {
      el.errorBanner.hidden = false;
      el.errorBanner.textContent = "Could not load activity: " + fetchError + (data ? " — showing the last loaded data." : "");
    }
    if (!data) {
      el.content.hidden = true;
      return;
    }
    el.content.hidden = false;
    el.asof.textContent = "As of " + C.fmtTime(data.generated_at);
    ctx.setAsOf(data.generated_at);
    renderNotices(data);
    const entries = buildEntries(data);
    let newEntries = null;
    if (knownIds) {
      newEntries = {};
      entries.forEach((e) => { if (!knownIds[e.id]) newEntries[e.id] = true; });
      if (Object.keys(newEntries).length) ctx.announce("Activity updated — " + Object.keys(newEntries).length + " new entries.");
    }
    knownIds = {};
    entries.forEach((e) => { knownIds[e.id] = true; });
    renderFeed(newEntries);
    renderTasks();
  }

  async function load(opts = {}) {
    try {
      const next = await ui.api.get("/api/plugins/activity/activity?limit=30");
      data = next;
      fetchError = null;
      lastFetchAt = Date.now();
      render();
    } catch (err) {
      const msg = (err && err.message) || "Request failed";
      const firstFail = !fetchError;
      fetchError = msg;
      if (data && opts.silent) {
        // Keep the last good feed; surface the failed refresh banner + a single transition toast.
        el.errorBanner.hidden = false;
        el.errorBanner.textContent = "Could not refresh activity: " + msg + " — showing the last loaded data.";
        if (firstFail) {
          ctx.toast("Could not refresh activity — showing the last loaded data.", "amber", 4200);
          ctx.announce("Activity refresh failed — showing the last loaded data.");
        }
      } else {
        render();
      }
    }
  }

  function schedule() {
    if (timer) window.clearTimeout(timer);
    if (!active) return;
    timer = window.setTimeout(async () => {
      if (!document.hidden) await load({ silent: true });
      schedule();
    }, POLL_MS);
  }

  return {
    async mount(container) {
      build();
      container.appendChild(root);
      await load();
      active = true;
      schedule();
    },
    onShow() {
      active = true;
      schedule();
      if (Date.now() - lastFetchAt > POLL_MS) load({ silent: true });
    },
    onHide() {
      active = false;
      if (timer) { window.clearTimeout(timer); timer = null; }
    },
    async refresh() { await load(); },
    unmount() {
      active = false;
      if (timer) window.clearTimeout(timer);
    },
  };
}
