/* Your move — shared Waiting-on-owner cards + decision flow (used by the status and decisions plugins).
 * Backend: GET/POST /api/plugins/decisions. Cards start collapsed; one expanded at a time. */
import * as ui from "./ui.js";

const C = window.StudioCore;
const MOVES_LIMIT = 6;

function riskText(item) {
  const risk = C.riskInfo(item.risk);
  return risk.title + (risk.detail ? " · " + risk.detail : "");
}

function decisionStateFor(item, nowMs) {
  if (!item || !item.decision) return null;
  const summary = C.decisionRecordSummary(item.decision);
  if (!summary) return null;
  const snoozedActive = Boolean(item.decision.action === "later" && item.decision.snoozed_until && (C.parseTime(item.decision.snoozed_until) || 0) > nowMs);
  return { summary, snoozedActive };
}

// Read-only cards from the status ledger (used when the decisions plugin is disabled).
export function renderReadOnlyYourMove(container, ledger) {
  const section = ui.h("section", { class: "section", attrs: { "aria-labelledby": "moves-title" } });
  const aside = ui.h("span", { class: "section-aside" });
  section.appendChild(ui.sectionHead("Your move", aside, "moves-title"));
  const list = ui.h("div", { class: "moves-list" });
  const empty = ui.h("div", { class: "empty-state", hidden: true });
  section.appendChild(list);
  section.appendChild(empty);
  container.appendChild(section);
  if (!ledger || ledger.status !== "ok") {
    list.hidden = true;
    empty.hidden = false;
    empty.appendChild(ui.h("span", { class: "empty-title", text: "Can't read what's waiting on you" }));
    empty.appendChild(ui.h("span", { text: "Ledger unavailable: " + ((ledger && ledger.error) || "unknown error") }));
    aside.textContent = "unavailable";
    return;
  }
  const items = Array.isArray(ledger.waiting_on_owner) ? ledger.waiting_on_owner : [];
  const summary = C.waitingSummary(items);
  aside.textContent = items.length ? items.length + " waiting on you · " + summary.mix : "nothing waiting";
  if (!items.length) {
    list.hidden = true;
    empty.hidden = false;
    empty.appendChild(ui.h("span", { class: "empty-title", text: "Nothing needs you right now." }));
    empty.appendChild(ui.h("span", { text: "No items are waiting on the owner in the ledger." }));
    return;
  }
  items.slice(0, MOVES_LIMIT).forEach((item, index) => {
    const risk = C.riskInfo(item.risk);
    const detailId = "ro-move-detail-" + index;
    const card = ui.h("article", { class: "move-card", dataset: { risk: risk.level, expanded: "false" } });
    const top = ui.h("div", { class: "move-top" });
    top.appendChild(ui.h("span", { class: "risk-chip", dataset: { risk: risk.level }, text: riskText(item) }));
    if (item.projects) top.appendChild(ui.chip(item.projects));
    if (item.asked) top.appendChild(ui.h("span", { class: "move-asked", text: "Asked " + item.asked }));
    card.appendChild(top);
    const question = item.question ? String(item.question) : "Question text missing from the ledger.";
    const summaryEl = ui.h("p", { class: "move-summary", text: question });
    card.appendChild(summaryEl);
    const toggle = ui.h("button", { type: "button", class: "move-toggle", attrs: { "aria-expanded": "false", "aria-controls": detailId } });
    toggle.appendChild(ui.h("span", { class: "move-toggle-label", text: "Read full question" }));
    toggle.appendChild(ui.icon("chev", 16));
    card.appendChild(toggle);
    const detail = ui.h("div", { class: "move-detail", id: detailId, hidden: true });
    detail.appendChild(ui.h("p", { class: "move-question", text: question }));
    const reco = ui.h("div", { class: "move-reco" });
    reco.appendChild(ui.h("span", { class: "move-reco-label", text: "Suggested next step" }));
    reco.appendChild(ui.h("span", { class: "move-reco-text", text: item.next_step ? String(item.next_step) : "No recommendation recorded in the ledger." }));
    detail.appendChild(reco);
    detail.appendChild(ui.notice("Decision actions are off — enable Your move in Settings to approve, deny, reply or snooze."));
    card.appendChild(detail);
    toggle.addEventListener("click", () => {
      const open = toggle.getAttribute("aria-expanded") !== "true";
      list.querySelectorAll('.move-card[data-expanded="true"]').forEach((other) => {
        if (other === card) return;
        other.dataset.expanded = "false";
        other.querySelector(".move-summary").hidden = false;
        other.querySelector(".move-detail").hidden = true;
        const t = other.querySelector(".move-toggle");
        t.setAttribute("aria-expanded", "false");
        t.querySelector(".move-toggle-label").textContent = "Read full question";
      });
      card.dataset.expanded = open ? "true" : "false";
      summaryEl.hidden = open;
      detail.hidden = !open;
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
      toggle.querySelector(".move-toggle-label").textContent = open ? "Collapse" : "Read full question";
    });
    list.appendChild(card);
  });
  if (items.length > MOVES_LIMIT) {
    const more = ui.button({ label: "Show all " + items.length + " decisions", kind: "ghost" });
    more.addEventListener("click", () => {
      // Re-render without the cap by temporarily raising it for the session.
      list.dataset.showAll = "true";
      more.hidden = true;
      items.slice(MOVES_LIMIT).forEach((item, offset) => list.appendChild(readOnlyCard(item, MOVES_LIMIT + offset)));
    });
    section.appendChild(more);
  }
}

function readOnlyCard(item, index) {
  const risk = C.riskInfo(item.risk);
  const detailId = "ro-move-detail-" + index;
  const card = ui.h("article", { class: "move-card", dataset: { risk: risk.level, expanded: "false" } });
  const top = ui.h("div", { class: "move-top" });
  top.appendChild(ui.h("span", { class: "risk-chip", dataset: { risk: risk.level }, text: riskText(item) }));
  if (item.projects) top.appendChild(ui.chip(item.projects));
  if (item.asked) top.appendChild(ui.h("span", { class: "move-asked", text: "Asked " + item.asked }));
  card.appendChild(top);
  const question = item.question ? String(item.question) : "Question text missing from the ledger.";
  const summaryEl = ui.h("p", { class: "move-summary", text: question });
  card.appendChild(summaryEl);
  const toggle = ui.h("button", { type: "button", class: "move-toggle", attrs: { "aria-expanded": "false", "aria-controls": detailId } });
  toggle.appendChild(ui.h("span", { class: "move-toggle-label", text: "Read full question" }));
  toggle.appendChild(ui.icon("chev", 16));
  card.appendChild(toggle);
  const detail = ui.h("div", { class: "move-detail", id: detailId, hidden: true });
  detail.appendChild(ui.h("p", { class: "move-question", text: question }));
  const reco = ui.h("div", { class: "move-reco" });
  reco.appendChild(ui.h("span", { class: "move-reco-label", text: "Suggested next step" }));
  reco.appendChild(ui.h("span", { class: "move-reco-text", text: item.next_step ? String(item.next_step) : "No recommendation recorded in the ledger." }));
  detail.appendChild(reco);
  card.appendChild(detail);
  toggle.addEventListener("click", () => {
    const open = toggle.getAttribute("aria-expanded") !== "true";
    card.dataset.expanded = open ? "true" : "false";
    summaryEl.hidden = open;
    detail.hidden = !open;
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    toggle.querySelector(".move-toggle-label").textContent = open ? "Collapse" : "Read full question";
  });
  return card;
}

const CONFIRM_COPY = {
  approve: { text: "Approve — Studio is notified and can act on this decision within policy.", confirm: "Approve", tone: "good", noteLabel: "Note for Studio (optional)", placeholder: "Optional note…" },
  deny: { text: "Deny — Studio is notified that this is declined.", confirm: "Deny", tone: "bad", noteLabel: "Reason for denying (optional)", placeholder: "Optional reason…" },
  reply: { text: "Reply — Studio is notified with your note. A note is required.", confirm: "Send reply", tone: "sky", noteLabel: "Reply to Studio (required)", placeholder: "Type your reply…" },
  later: { text: "Snooze — removes this from 'waiting on you' until the snooze window ends. Studio is not notified.", confirm: "Snooze", tone: "amber", noteLabel: "Note (optional)", placeholder: "Optional note…" },
};

export function createYourMove(ctx, opts = {}) {
  const showRecent = Boolean(opts.recent);
  const root = ui.h("div", { class: "yourmove-root" });
  const cardsSection = ui.h("section", { class: "section", attrs: { "aria-labelledby": "moves-title" } });
  const aside = ui.h("span", { class: "section-aside" });
  cardsSection.appendChild(ui.sectionHead("Your move", aside, "moves-title"));
  const list = ui.h("div", { class: "moves-list" });
  const empty = ui.h("div", { class: "empty-state", hidden: true });
  const banner = ui.h("div", { class: "banner banner-error", role: "alert", hidden: true });
  const moreBtn = ui.button({ label: "Show all decisions", kind: "ghost" });
  moreBtn.hidden = true;
  cardsSection.appendChild(banner);
  cardsSection.appendChild(list);
  cardsSection.appendChild(empty);
  cardsSection.appendChild(moreBtn);
  root.appendChild(cardsSection);
  const recentSection = ui.h("section", { class: "section", hidden: true, attrs: { "aria-labelledby": "recent-decisions-title" } });
  const recentHead = ui.sectionHead("Recent decisions", ui.h("span", { class: "section-aside" }), "recent-decisions-title");
  const recentBox = ui.h("div", { class: "decision-history" });
  recentSection.appendChild(recentHead);
  recentSection.appendChild(recentBox);
  if (showRecent) root.appendChild(recentSection);

  const st = {
    data: null,
    items: [],
    decisions: [],
    loadError: null,
    quotaNote: "",
    expandedId: null,
    showAll: false,
    confirm: null, // { itemId, action, busy }
    confirmError: "",
    draftNote: "",
    changeOpenId: null,
    pollTimer: null,
    active: false,
    recentSignature: "",
  };

  function itemKey(item, index) {
    return item.item_id || "item-" + index;
  }

  function isSnoozeActive(item, rec, nowMs) {
    return Boolean(rec && rec.action === "later" && rec.snoozed_until && (C.parseTime(rec.snoozed_until) || 0) > nowMs);
  }

  function updateAside() {
    const counts = C.decisionCounts(st.items);
    const openItems = st.items.filter((it) => !it.snooze_active && !it.answered);
    const mix = C.waitingSummary(openItems).mix;
    const bits = [];
    if (counts.open) bits.push(counts.open + " waiting on you");
    else bits.push("nothing waiting");
    if (mix) bits.push(mix);
    if (counts.snoozed) bits.push(counts.snoozed + " snoozed");
    if (counts.answered) bits.push(counts.answered + " answered");
    aside.textContent = bits.join(" · ");
  }

  function schedulePoll() {
    if (st.pollTimer) { window.clearTimeout(st.pollTimer); st.pollTimer = null; }
    if (!st.active) return;
    const anyPending = st.items.some((it) => it.decision && it.decision.wake && it.decision.wake.state === "pending");
    const delay = anyPending ? 2500 : 30000;
    st.pollTimer = window.setTimeout(() => {
      if (document.hidden) { schedulePoll(); return; }
      fetchDecisions({ silent: true });
    }, delay);
  }

  async function fetchDecisions(opts = {}) {
    try {
      const data = await ui.api.get("/api/plugins/decisions");
      applyData(data, { silent: Boolean(opts.silent) });
    } catch (err) {
      if (!opts.silent) {
        st.loadError = err;
        render();
      }
    }
  }

  function applyData(data, opts = {}) {
    const prevItems = st.items;
    const items = Array.isArray(data.items) ? data.items.map((it) => Object.assign({}, it)) : [];
    // Keep any local optimistic record newer than what the poll returned.
    if (prevItems.length) {
      const prevById = {};
      prevItems.forEach((it) => { if (it.item_id) prevById[it.item_id] = it; });
      items.forEach((it, i) => {
        const prev = prevById[it.item_id];
        if (prev && prev.decision && it.decision && prev.decision.record_id === it.decision.record_id) {
          const prevState = (prev.decision.wake || {}).state;
          const newState = (it.decision.wake || {}).state;
          if (prevState && newState && prevState !== newState && (newState === "notified" || newState === "failed")) {
            const summary = C.decisionRecordSummary(it.decision);
            const message = summary.text + ".";
            if (!opts.silent || true) {
              ui.announce(message);
              ctx.toast(message, newState === "notified" ? "good" : "bad", 4200);
            }
          }
        }
      });
    }
    st.data = data;
    st.items = items;
    st.decisions = Array.isArray(data.decisions) ? data.decisions : [];
    st.quotaNote = data.quota_note || "";
    st.loadError = null;
    if (st.confirm && !st.items.some((it) => it.item_id === st.confirm.itemId)) {
      st.confirm = null;
      st.draftNote = "";
      st.confirmError = "";
    }
    updateAside();
    // Do not re-render cards while the owner is typing a note (wake polls update in place next render).
    if (st.confirm && !opts.silent) render();
    else if (!st.confirm) render();
    renderRecent();
    schedulePoll();
  }

  function renderRecent() {
    if (!showRecent) return;
    const recent = st.decisions.slice(0, 12);
    if (!recent.length) {
      recentSection.hidden = true;
      return;
    }
    recentSection.hidden = false;
    ui.clear(recentBox);
    recentHead.querySelector(".section-aside").textContent = st.decisions.length + " recorded";
    recent.forEach((rec) => {
      const summary = C.decisionRecordSummary(rec);
      const row = ui.h("article", { class: "decision-history-row" });
      const top = ui.h("div", { class: "decision-history-top" });
      top.appendChild(ui.chip(summary.text, summary.tone));
      if (summary.revised) top.appendChild(ui.chip("revised", "neutral"));
      top.appendChild(ui.h("span", { class: "decision-history-time", text: C.fmtTime(rec.created_at) }));
      row.appendChild(top);
      row.appendChild(ui.h("p", { class: "decision-history-q", text: rec.question || "(question not recorded)" }));
      if (rec.note) row.appendChild(ui.h("p", { class: "decision-history-note", text: "Note: " + rec.note }));
      recentBox.appendChild(row);
    });
  }

  function closeConfirm() {
    st.confirm = null;
    st.draftNote = "";
    st.confirmError = "";
  }

  function openConfirm(item, action) {
    st.confirm = { itemId: item.item_id, action, busy: false };
    st.confirmError = "";
    st.draftNote = item.decision && typeof item.decision.note === "string" ? item.decision.note : "";
    render();
    const confirmBox = list.querySelector(".decision-confirm");
    if (confirmBox) {
      const target = action === "reply" ? confirmBox.querySelector("textarea") : confirmBox.querySelector(".btn-confirm-primary");
      if (target) { try { target.focus(); } catch (_) { /* ignore */ } }
    }
  }

  async function submitDecision(item, action) {
    const validation = C.validateDecisionInput(action, st.draftNote, 2000);
    if (!validation.ok) {
      st.confirmError = C.decisionErrorText({ error: validation.error }, 400);
      patchConfirmError();
      return;
    }
    if (!st.confirm) return;
    st.confirm.busy = true;
    st.confirmError = "";
    patchConfirmBusy(true);
    const revise = Boolean(item.decision);
    try {
      const res = await ui.api.post("/api/plugins/decisions", {
        item_id: item.item_id,
        action,
        note: validation.note,
        revise,
      });
      const record = res.record || null;
      if (record) {
        const target = st.items.find((it) => it.item_id === item.item_id);
        if (target) {
          target.decision = record;
          target.answered = true;
          target.snoozed_until = record.snoozed_until || null;
          target.snooze_active = isSnoozeActive(target, record, Date.now());
        }
        if (res.idempotent) {
          st.decisions = [record].concat(st.decisions.filter((d) => d.record_id !== record.record_id));
        } else {
          st.decisions = [record].concat(st.decisions);
        }
      }
      closeConfirm();
      st.expandedId = item.item_id;
      updateAside();
      render();
      renderRecent();
      const summary = record ? C.decisionRecordSummary(record) : null;
      const message = summary
        ? (action === "later" ? summary.text : (res.idempotent ? "Decision already recorded · " + summary.text : summary.text))
        : "Decision recorded.";
      ctx.toast(message, summary ? summary.tone : "good", 4200);
      ui.announce(message + ".");
      schedulePoll();
    } catch (err) {
      const payload = err && err.payload ? err.payload : {};
      const status = err && err.status ? err.status : 0;
      st.confirmError = C.decisionErrorText(payload, status);
      if (st.confirm) st.confirm.busy = false;
      patchConfirmError();
      ctx.toast(st.confirmError, "bad", 5000);
      if (status === 404 || payload.error === "unknown_item") fetchDecisions({ silent: true });
    }
  }

  function patchConfirmError() {
    const box = list.querySelector(".decision-confirm");
    if (!box) return;
    const el = box.querySelector(".field-error");
    if (el) {
      el.textContent = st.confirmError || "";
      el.hidden = !st.confirmError;
    }
    patchConfirmBusy(Boolean(st.confirm && st.confirm.busy));
  }

  function patchConfirmBusy(busy) {
    const box = list.querySelector(".decision-confirm");
    if (!box) return;
    box.querySelectorAll("button").forEach((b) => {
      if (b.dataset.role === "confirm") {
        b.disabled = busy;
        b.textContent = busy ? "Recording…" : b.dataset.idleLabel;
      } else {
        b.disabled = busy;
      }
    });
  }

  function actionRow(item, revise) {
    const row = ui.h("div", { class: "decision-actions" });
    C.DECISION_ACTIONS.forEach((action) => {
      const tone = C.decisionActionTone(action);
      const btn = ui.button({
        label: C.decisionActionButton(action),
        kind: "tone",
        tone: tone === "sky" ? "sky" : tone,
        disabled: false,
        onClick: () => openConfirm(item, action),
      });
      btn.dataset.action = action;
      row.appendChild(btn);
    });
    if (revise) row.appendChild(ui.h("span", { class: "decision-revise-hint", text: "Saving a new choice is recorded as a revision and notifies Studio again." }));
    return row;
  }

  function renderCard(item, index) {
    const key = itemKey(item, index);
    const expanded = st.expandedId === key;
    const risk = C.riskInfo(item.risk);
    const now = Date.now();
    const snoozed = Boolean(item.decision && item.decision.action === "later" && item.decision.snoozed_until && (C.parseTime(item.decision.snoozed_until) || 0) > now);
    const stateInfo = decisionStateFor(item, now);
    const detailId = "move-detail-" + key;
    const card = ui.h("article", {
      class: "move-card",
      dataset: { risk: risk.level, expanded: expanded ? "true" : "false", item: key },
    });
    if (snoozed) card.classList.add("is-snoozed");
    if (item.decision) card.classList.add("is-answered");

    const top = ui.h("div", { class: "move-top" });
    top.appendChild(ui.h("span", { class: "risk-chip", dataset: { risk: risk.level }, text: riskText(item) }));
    if (item.projects) top.appendChild(ui.chip(item.projects));
    if (item.asked) top.appendChild(ui.h("span", { class: "move-asked", text: "Asked " + item.asked }));
    card.appendChild(top);

    if (stateInfo) {
      const stateRow = ui.h("div", { class: "move-recorded" });
      const chipEl = ui.chip(stateInfo.summary.text, stateInfo.summary.tone);
      chipEl.classList.add("decision-record-chip");
      stateRow.appendChild(chipEl);
      if (stateInfo.summary.revised) stateRow.appendChild(ui.chip("revised", "neutral"));
      if (stateInfo.summary.pending) stateRow.appendChild(ui.h("span", { class: "thinking" }, ui.icon("dots", 14), ui.h("span", { text: "Wake pending" })));
      card.appendChild(stateRow);
    }

    const question = item.question ? String(item.question) : "Question text missing from the ledger.";
    const summaryEl = ui.h("p", { class: "move-summary", text: question, hidden: expanded });
    card.appendChild(summaryEl);

    const toggle = ui.h("button", { type: "button", class: "move-toggle", attrs: { "aria-expanded": expanded ? "true" : "false", "aria-controls": detailId } });
    toggle.appendChild(ui.h("span", { class: "move-toggle-label", text: expanded ? "Collapse" : (stateInfo ? "Review decision" : "Read full question") }));
    toggle.appendChild(ui.icon("chev", 16));
    toggle.addEventListener("click", () => {
      if (st.expandedId === key) {
        st.expandedId = null;
        closeConfirm();
        render();
      } else {
        st.expandedId = key;
        st.changeOpenId = null;
        closeConfirm();
        render();
      }
    });
    card.appendChild(toggle);

    const detail = ui.h("div", { class: "move-detail", id: detailId, hidden: !expanded });
    detail.appendChild(ui.h("p", { class: "move-question", text: question }));
    const reco = ui.h("div", { class: "move-reco" });
    reco.appendChild(ui.h("span", { class: "move-reco-label", text: "Suggested next step" }));
    reco.appendChild(ui.h("span", { class: "move-reco-text", text: item.next_step ? String(item.next_step) : "No recommendation recorded in the ledger." }));
    detail.appendChild(reco);

    if (stateInfo) {
      detail.appendChild(ui.h("p", { class: "decision-record-note", text: "Recorded " + C.fmtTime(item.decision.created_at) + (item.decision.record_id ? " · " + item.decision.record_id : "") + (item.decision.note ? " · Note: " + item.decision.note : "") }));
    }

    if (expanded) {
      const confirmOpen = st.confirm && st.confirm.itemId === item.item_id;
      if (confirmOpen) {
        const action = st.confirm.action;
        const copy = CONFIRM_COPY[action] || CONFIRM_COPY.approve;
        const revise = Boolean(item.decision);
        const box = ui.h("div", { class: "decision-confirm", attrs: { role: "group", "aria-label": "Confirm " + copy.confirm } });
        box.appendChild(ui.h("p", { class: "confirm-text", text: (revise ? "Revise decision: " : "") + copy.text }));
        const field = ui.formField({
          id: "decision-note-" + key,
          label: copy.noteLabel,
          help: "Up to 2000 characters." + (action === "reply" ? " Required for a reply." : ""),
          required: action === "reply",
          control: ui.textArea({
            id: "decision-note-" + key,
            value: st.draftNote,
            placeholder: copy.placeholder,
            rows: 3,
            maxLength: 2000,
            disabled: st.confirm.busy,
            onInput: (e) => { st.draftNote = e.target.value; },
          }),
        });
        box.appendChild(field.node);
        const errEl = ui.h("p", { class: "field-error", role: "alert", hidden: !st.confirmError, text: st.confirmError });
        box.appendChild(errEl);
        const actions = ui.h("div", { class: "decision-confirm-actions" });
        const confirmBtn = ui.button({
          label: copy.confirm,
          kind: "tone",
          tone: action === "approve" ? "good" : action === "deny" ? "bad" : action === "reply" ? "sky" : "amber",
          onClick: () => submitDecision(item, action),
        });
        confirmBtn.classList.add("btn-confirm-primary");
        confirmBtn.dataset.role = "confirm";
        confirmBtn.dataset.idleLabel = revise && action !== "later" ? "Save revision" : copy.confirm;
        if (revise && action !== "later") confirmBtn.textContent = "Save revision";
        if (st.confirm.busy) {
          confirmBtn.disabled = true;
          confirmBtn.textContent = "Recording…";
        }
        const cancelBtn = ui.button({ label: "Cancel", kind: "secondary", disabled: st.confirm.busy, onClick: () => { closeConfirm(); render(); } });
        actions.appendChild(confirmBtn);
        actions.appendChild(cancelBtn);
        box.appendChild(actions);
        detail.appendChild(box);
      } else if (item.decision) {
        const changeOpen = st.changeOpenId === key;
        if (!changeOpen) {
          detail.appendChild(ui.button({ label: "Change decision", kind: "secondary", iconName: "gavel", onClick: () => { st.changeOpenId = key; render(); } }));
        } else {
          detail.appendChild(ui.h("p", { class: "decision-revise-hint", text: "Choose a new decision (recorded as a revision):" }));
          detail.appendChild(actionRow(item, true));
          detail.appendChild(ui.button({ label: "Keep current decision", kind: "ghost", onClick: () => { st.changeOpenId = null; render(); } }));
        }
      } else {
        detail.appendChild(actionRow(item, false));
      }
    }
    card.appendChild(detail);
    return card;
  }

  function render() {
    ui.clear(list);
    banner.hidden = true;
    moreBtn.hidden = true;
    // Reset transient states before deciding which one applies (empty state must clear when cards appear).
    empty.hidden = true;
    empty.className = "empty-state";
    empty.textContent = "";
    if (st.loadError) {
      ui.clear(empty);
      empty.hidden = false;
      empty.className = "empty-state error-state";
      empty.appendChild(ui.h("span", { class: "empty-title", text: "Can't load Your move" }));
      empty.appendChild(ui.h("span", { text: (st.loadError && st.loadError.message) || "Request failed." }));
      const retry = ui.button({ label: "Try again", onClick: () => fetchDecisions() });
      const row = ui.h("div", { class: "empty-action" });
      row.appendChild(retry);
      empty.appendChild(row);
      aside.textContent = "unavailable";
      list.hidden = true;
      return;
    }
    if (!st.data) return;
    if (st.data.ledger_status !== "ok" && st.data.ledger_error) {
      banner.hidden = false;
      banner.textContent = "Waiting-on-owner items may be out of date: ledger unavailable — " + st.data.ledger_error;
    }
    if (!st.items.length) {
      list.hidden = true;
      empty.hidden = false;
      empty.className = "empty-state";
      ui.clear(empty);
      empty.appendChild(ui.h("span", { class: "empty-title", text: "Nothing needs you right now." }));
      empty.appendChild(ui.h("span", { text: "No items are waiting on the owner in the ledger." }));
      return;
    }
    list.hidden = false;
    const limit = st.showAll ? st.items.length : Math.min(st.items.length, MOVES_LIMIT);
    st.items.slice(0, limit).forEach((item, index) => list.appendChild(renderCard(item, index)));
    if (st.items.length > limit) {
      moreBtn.hidden = false;
      moreBtn.textContent = "Show all " + st.items.length + " decisions";
      moreBtn.onclick = () => { st.showAll = true; render(); };
    }
    if (st.quotaNote) {
      banner.hidden = false;
      banner.className = "banner banner-warn";
      banner.textContent = st.quotaNote;
    }
  }

  const controller = {
    node: root,
    async start(container) {
      st.active = true;
      container.appendChild(root);
      ui.clear(list);
      list.appendChild(ui.skeleton(3, true));
      root.hidden = false;
      await fetchDecisions();
    },
    async refresh() {
      await fetchDecisions();
    },
    onShow() {
      st.active = true;
      schedulePoll();
    },
    onHide() {
      st.active = false;
      if (st.pollTimer) { window.clearTimeout(st.pollTimer); st.pollTimer = null; }
    },
    destroy() {
      st.active = false;
      if (st.pollTimer) window.clearTimeout(st.pollTimer);
      root.remove();
    },
  };
  return controller;
}
