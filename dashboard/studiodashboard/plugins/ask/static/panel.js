/* Ask the Master — real chat panel backed by /api/plugins/ask/*.
 * Persistent thread (GET /thread), FIFO queue (POST /messages), live partial replies, stop, queue/error states.
 * Composer stays enabled while a reply runs; messages queue in order. */
import * as ui from "/ui.js";
import { ensureStyle } from "/ui.js";

const C = window.StudioCore;
const SUGGESTIONS = ["What needs me right now?", "What's blocked?", "Summarize what Studio did today"];
const POLL_ACTIVE_MS = 1500;
const POLL_IDLE_MS = 7000;

function clock(iso) {
  const t = C.parseTime(iso);
  if (t === null) return "";
  try {
    return new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  } catch (_) {
    return "";
  }
}

export function createPanel(ctx) {
  let root = null;
  let el = {};
  let active = false;
  let pollTimer = null;
  let secondsTimer = null;

  const st = {
    messages: [],
    speakers: {},
    activity: { running: false, current: null, queued: 0, pending: 0 },
    quotaNote: "",
    limits: { max_message_chars: 2000, max_queue: 10 },
    latestId: null,
    loaded: false,
    loadError: null,
    sending: false,
    pollError: null,
    stick: true,
    unreadCount: 0,
    bubbles: new Map(), // id -> { node, sig }
    prevStatus: {},
    stopBusy: null,
    elapsedBase: null,
    elapsedReplyId: null,
  };

  function build() {
    ensureStyle("/plugins/ask/panel.css");
    root = ui.h("div", { class: "view ask-panel" });

    const head = ui.h("header", { class: "view-head ask-head" });
    const copy = ui.h("div");
    copy.appendChild(ui.h("p", { class: "kicker", text: "Ask" }));
    copy.appendChild(ui.h("h1", { id: "ask-title", text: ctx.plugin.name || "Ask the Master" }));
    copy.appendChild(ui.h("p", { class: "panel-lead", text: "Chat with Ember (Studio Master). Messages queue in order and replies stream in — you can keep sending while a reply is in progress." }));
    head.appendChild(copy);
    const headActions = ui.h("div", { class: "ask-head-actions" });
    el.activityChip = ui.h("span", { class: "chip chip-neutral", attrs: { role: "status" } });
    el.activityChipText = ui.h("span", { text: "Loading…" });
    el.activityChip.appendChild(el.activityChipText);
    headActions.appendChild(el.activityChip);
    head.appendChild(headActions);
    root.appendChild(head);

    const shell = ui.h("section", { class: "chat-shell", attrs: { "aria-label": "Chat with Ember (Studio Master)" } });

    el.quota = ui.h("p", { class: "chat-quota", hidden: true });
    shell.appendChild(el.quota);

    el.thread = ui.h("div", { class: "chat-thread", attrs: { role: "log", "aria-live": "off", "aria-label": "Chat messages", tabindex: "0" } });
    el.loading = ui.h("div", { class: "chat-loading" }, ui.skeleton(4, false));
    el.threadError = ui.h("div", { class: "chat-thread-state", hidden: true });
    shell.appendChild(el.thread);
    shell.appendChild(el.loading);

    el.newBtn = ui.h("button", { type: "button", class: "chat-new-btn", hidden: true });
    el.newBtn.appendChild(ui.icon("chev", 16));
    el.newBtn.appendChild(ui.h("span", { text: "New messages" }));
    el.newBtn.addEventListener("click", () => {
      scrollToBottom(true);
      st.stick = true;
      st.unreadCount = 0;
      updateNewButton();
    });
    shell.appendChild(el.newBtn);

    el.composer = ui.h("div", { class: "chat-composer" });
    el.note = ui.h("div", { class: "chat-note", role: "alert", hidden: true });
    el.composer.appendChild(el.note);
    el.form = ui.h("form", { class: "chat-form", attrs: { novalidate: true } });
    el.input = ui.textArea({
      id: "ask-input",
      placeholder: "Ask Ember…",
      rows: 1,
      maxLength: 2000,
      onInput: onInputChange,
      ariaLabel: "Message to Ember (Studio Master)",
    });
    el.input.classList.add("chat-input");
    el.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submitMessage();
      }
    });
    el.form.appendChild(el.input);
    el.sendBtn = ui.h("button", { type: "submit", class: "btn-ui btn-primary chat-send" });
    el.sendBtn.appendChild(ui.icon("send", 16));
    el.sendBtn.appendChild(ui.h("span", { text: "Send" }));
    el.form.appendChild(el.sendBtn);
    el.form.addEventListener("submit", (e) => {
      e.preventDefault();
      submitMessage();
    });
    el.composer.appendChild(el.form);
    const foot = ui.h("div", { class: "chat-foot" });
    el.hint = ui.h("span", { class: "chat-hint", text: "Enter to send · Shift+Enter for a new line" });
    el.count = ui.h("span", { class: "chat-count", text: "0/2000" });
    foot.appendChild(el.hint);
    foot.appendChild(el.count);
    el.composer.appendChild(foot);
    shell.appendChild(el.composer);
    root.appendChild(shell);

    el.thread.addEventListener("scroll", () => {
      const near = isNearBottom();
      st.stick = near;
      if (near) {
        st.unreadCount = 0;
        updateNewButton();
      }
    }, { passive: true });
    window.addEventListener("resize", () => { if (st.stick) scrollToBottom(false); });
  }

  function maxChars() {
    return Number(st.limits && st.limits.max_message_chars) || 2000;
  }

  function isNearBottom() {
    if (!el.thread) return true;
    return el.thread.scrollHeight - el.thread.scrollTop - el.thread.clientHeight < 90;
  }

  function scrollToBottom(smooth) {
    if (!el.thread) return;
    const top = el.thread.scrollHeight;
    if (smooth && !reducedMotion() && el.thread.scrollTo) {
      try { el.thread.scrollTo({ top, behavior: "smooth" }); }
      catch (_) { el.thread.scrollTop = top; }
    } else {
      el.thread.scrollTop = top;
    }
  }

  function reducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }

  function updateNewButton() {
    if (!el.newBtn) return;
    if (st.unreadCount > 0) {
      el.newBtn.hidden = false;
      const label = el.newBtn.querySelector("span");
      if (label) label.textContent = st.unreadCount === 1 ? "New message" : st.unreadCount + " new messages";
    } else {
      el.newBtn.hidden = true;
    }
  }

  function onInputChange() {
    const len = el.input.value.length;
    const max = maxChars();
    el.count.textContent = len + "/" + max;
    el.count.classList.toggle("is-over", len > max);
    const lines = Math.min(5, Math.max(1, Math.ceil((len || 1) / 42) + (el.input.value.match(/\n/g) || []).length));
    el.input.rows = lines;
    updateSendButton();
  }

  function updateSendButton() {
    const canSend = C.chatCanSend(el.input.value, maxChars()) && !st.sending;
    el.sendBtn.disabled = !canSend;
    el.sendBtn.querySelector("span").textContent = st.sending ? "Sending…" : "Send";
    el.sendBtn.classList.toggle("is-sending", st.sending);
  }

  function setNote(text, tone) {
    if (!text) {
      el.note.hidden = true;
      el.note.textContent = "";
      el.note.className = "chat-note";
      return;
    }
    el.note.hidden = false;
    el.note.textContent = text;
    el.note.className = "chat-note" + (tone ? " is-" + tone : " is-error");
  }

  function setChip(text, tone) {
    el.activityChipText.textContent = text;
    el.activityChip.className = "chip chip-" + (tone === "good" ? "good" : tone === "amber" ? "amber" : tone === "bad" ? "bad" : "neutral");
  }

  function updateActivity(activity) {
    st.activity = activity || { running: false, current: null, queued: 0, pending: 0 };
    setChip(C.chatActivityText(st.activity), C.chatActivityTone(st.activity));
  }

  function renderSpeaker(el, speaker, role) {
    if (!el) return;
    const sp = speaker && speaker.name ? speaker : (st.speakers && st.speakers[role]) || {};
    const name = sp.name || (role === "owner" ? "You" : "Ember");
    const roleText = sp.role || (role === "owner" ? "" : "Studio Master");
    ui.clear(el);
    el.dataset.role = role;
    const iconWrap = ui.h("span", { class: "chat-speaker-icon", attrs: { "aria-hidden": "true" } });
    iconWrap.appendChild(ui.icon(sp.icon || (role === "owner" ? "person" : "flame"), 14));
    el.appendChild(iconWrap);
    const textEl = ui.h("span", { class: "chat-speaker-text" });
    if (name === "You") {
      textEl.textContent = "You";
    } else {
      textEl.appendChild(ui.h("strong", { class: "chat-speaker-name", text: name }));
      if (roleText) textEl.appendChild(ui.h("span", { class: "chat-speaker-role", text: " — " + roleText }));
    }
    el.appendChild(textEl);
  }

  function makeBubble(msg) {
    const view = C.chatMessageView(msg);
    const isMaster = view.role === "master";
    const node = ui.h("article", {
      class: "chat-msg chat-msg-" + view.role + " chat-status-" + view.status,
      dataset: { id: view.id, role: view.role, status: view.status },
    });
    const speaker = ui.h("div", { class: "chat-speaker" });
    renderSpeaker(speaker, view.speaker, view.role);
    node.appendChild(speaker);
    const bubble = ui.h("div", { class: "chat-bubble" });
    const textEl = ui.h("div", { class: "chat-text" });
    bubble.appendChild(textEl);
    const extra = ui.h("div", { class: "chat-extra" });
    bubble.appendChild(extra);
    node.appendChild(bubble);

    const meta = ui.h("div", { class: "chat-meta" });
    const time = ui.h("span", { class: "chat-time" });
    meta.appendChild(time);
    const model = ui.h("span", { class: "chat-model", hidden: true });
    meta.appendChild(model);
    const state = ui.h("span", { class: "chat-state" });
    meta.appendChild(state);
    const stopBtn = ui.h("button", { type: "button", class: "btn-ui btn-tone btn-tone-amber chat-stop", attrs: { "aria-label": "Stop this reply" } });
    stopBtn.appendChild(ui.icon("stop", 14));
    stopBtn.appendChild(ui.h("span", { text: "Stop" }));
    stopBtn.addEventListener("click", () => stopMessage(view.id));
    meta.appendChild(stopBtn);
    node.appendChild(meta);

    return { node, speaker, textEl, extra, time, model, state, stopBtn, view };
  }

  function bubbleSignature(view) {
    const sp = view.speaker || {};
    const failovers = view.modelFailovers || [];
    return [
      view.status, view.text, view.pending ? "1" : "0", view.placeholder, view.error || "",
      view.stopped ? "1" : "0", view.truncated ? "1" : "0", view.timestamp || "",
      sp.name || "", sp.role || "", sp.icon || "",
      view.model || "", failovers.map((f) => f.model).join(","), failovers.length ? "1" : "0",
    ].join("|");
  }

  function updateBubble(entry, view) {
    entry.node.dataset.status = view.status;
    entry.node.className = "chat-msg chat-msg-" + view.role + " chat-status-" + view.status;
    renderSpeaker(entry.speaker, view.speaker, view.role);
    // Always rebuild the body so streamed text and placeholders never stack across polls.
    ui.clear(entry.textEl);
    entry.textEl.classList.remove("is-streaming");
    const body = C.chatBubbleModel(view);
    if (body.kind === "text") {
      entry.textEl.appendChild(document.createTextNode(body.text));
      if (body.streaming) entry.textEl.classList.add("is-streaming");
    } else if (body.kind === "spinner") {
      entry.textEl.appendChild(ui.spinner(body.spinner));
    }
    entry.extra.textContent = "";
    if (view.role === "master" && view.status === "error") {
      entry.extra.appendChild(ui.h("p", { class: "chat-error", text: "Error: " + (view.error || "the reply failed") }));
    } else if (view.role === "master" && view.status === "stopped") {
      entry.extra.appendChild(ui.h("p", { class: "chat-stopped", text: view.error || "Stopped by owner" }));
    }
    const failovers = view.modelFailovers || [];
    if (view.role === "master" && failovers.length) {
      const path = failovers.map((f) => f.model).concat(view.model ? [view.model] : []).join(" → ");
      entry.extra.appendChild(ui.h("p", { class: "chat-model-failover", text: "Auto switched models after a quota/limit error: " + path }));
    }
    if (view.truncated) entry.extra.appendChild(ui.h("p", { class: "chat-stopped", text: "Reply truncated at the 64,000-character reply limit." }));
    entry.time.textContent = clock(view.timestamp);
    if (entry.model) {
      const showModel = view.role === "master" && Boolean(view.model);
      entry.model.hidden = !showModel;
      entry.model.textContent = showModel ? "· " + view.model : "";
    }
    const statusLabel = C.chatStatusLabel(view.status);
    entry.state.textContent = statusLabel ? "· " + statusLabel : "";
    const stoppable = view.role === "master" && (view.status === "queued" || view.status === "running");
    entry.stopBtn.hidden = !stoppable;
    if (stoppable) {
      const stopping = st.stopBusy === view.id || (view.status === "running" && st.activity.current && st.activity.current.reply_id === view.id && st.activity.current.stop_requested);
      entry.stopBtn.disabled = Boolean(st.stopBusy);
      entry.stopBtn.querySelector("span").textContent = stopping ? "Stopping…" : "Stop";
    }
  }

  function retryInitialLoad() {
    st.loadError = null;
    st.loaded = false;
    el.loading.hidden = false;
    ui.clear(el.thread);
    el.thread.appendChild(el.loading);
    setChip("Loading…", "neutral");
    loadThread({ initial: true, full: true });
  }

  function renderThread() {
    // A failed first load must show its error + Retry (not an empty thread or a stuck "Loading…" chip).
    if (st.loadError) {
      el.loading.hidden = true;
      ui.clear(el.thread);
      st.bubbles.clear();
      el.thread.appendChild(ui.errorState({
        title: "Can't load the chat thread",
        text: st.loadError,
        retryLabel: "Try again",
        onRetry: retryInitialLoad,
      }));
      return;
    }
    if (!st.loaded) return;
    el.loading.hidden = true;
    const wasStick = st.stick || isNearBottom();
    // Remove the empty state if messages exist.
    const empty = el.thread.querySelector(".chat-empty");
    if (st.messages.length && empty) empty.remove();
    if (!st.messages.length) {
      if (!empty) {
        const box = ui.h("div", { class: "chat-empty" });
        box.appendChild(ui.h("p", { class: "empty-title", text: "No messages yet" }));
        box.appendChild(ui.h("p", { class: "chat-empty-lead", text: "Ask Ember what Studio is working on, what's blocked, or what needs your call." }));
        const chips = ui.h("div", { class: "chat-suggestions" });
        SUGGESTIONS.forEach((text) => {
          const chip = ui.h("button", { type: "button", class: "chat-suggestion", text });
          chip.addEventListener("click", () => {
            el.input.value = text;
            onInputChange();
            el.input.focus();
          });
          chips.appendChild(chip);
        });
        box.appendChild(chips);
        el.thread.appendChild(box);
      }
      return;
    }
    const seen = new Set();
    let prevNode = null;
    st.messages.forEach((msg) => {
      const view = C.chatMessageView(msg);
      if (!view.id) return;
      seen.add(view.id);
      const sig = bubbleSignature(view);
      let entry = st.bubbles.get(view.id);
      if (!entry) {
        entry = makeBubble(msg);
        st.bubbles.set(view.id, { node: entry.node, speaker: entry.speaker, textEl: entry.textEl, extra: entry.extra, time: entry.time, model: entry.model, state: entry.state, stopBtn: entry.stopBtn, sig: null });
        entry = st.bubbles.get(view.id);
      }
      if (entry.sig !== sig) {
        updateBubble(entry, view);
        entry.sig = sig;
      }
      // Ensure DOM order matches message order.
      const expectedNext = prevNode ? prevNode.nextSibling : el.thread.firstChild;
      if (entry.node !== expectedNext) {
        el.thread.insertBefore(entry.node, expectedNext);
      }
      prevNode = entry.node;
    });
    // Drop bubbles that are no longer in the thread.
    for (const [id, entry] of st.bubbles) {
      if (!seen.has(id)) {
        if (entry.node.parentNode) entry.node.parentNode.removeChild(entry.node);
        st.bubbles.delete(id);
      }
    }
    if (wasStick) scrollToBottom(false);
  }

  function applyThread(res, opts = {}) {
    const prevIds = new Set(st.messages.map((m) => m && m.id).filter(Boolean));
    const prevStatus = {};
    st.messages.forEach((m) => { if (m && m.id) prevStatus[m.id] = m.status; });
    const incoming = Array.isArray(res.messages) ? res.messages : [];
    // Delta polls merge by id; full snapshots replace the thread.
    const messages = opts.delta ? C.mergeMessages(st.messages, incoming, false) : incoming;
    const hadPollError = Boolean(st.pollError);
    st.messages = messages;
    st.latestId = res.latest_id || (messages.length ? messages[messages.length - 1].id : null);
    st.loaded = true;
    st.loadError = null;
    st.pollError = null;
    if (hadPollError) setNote("", null);
    if (res.speakers && typeof res.speakers === "object") st.speakers = res.speakers;
    if (res.limits) st.limits = Object.assign({}, st.limits, res.limits);
    if (typeof res.quota_note === "string") st.quotaNote = res.quota_note;
    el.quota.hidden = !st.quotaNote;
    el.quota.textContent = st.quotaNote;
    updateActivity(res.activity);

    // Announce terminal transitions + count new incoming messages.
    let newIncoming = 0;
    messages.forEach((m) => {
      if (!m || !m.id) return;
      const before = prevStatus[m.id];
      const isNew = !prevIds.has(m.id);
      if (isNew) {
        if (opts.initial) return;
        if (m.role === "master") {
          if (m.status === "done" || m.status === "error" || m.status === "stopped") newIncoming += 1;
          if (m.status === "done") ctx.announce(m.truncated ? "Reply received (truncated)." : "Reply received.");
          else if (m.status === "error") ctx.announce("Reply failed: " + (m.error || "unknown error"));
          else if (m.status === "stopped") ctx.announce("Reply stopped.");
        }
        return;
      }
      if (m.role === "master" && before && before !== m.status) {
        if (m.status === "done") ctx.announce(m.truncated ? "Reply finished (truncated)." : "Reply finished.");
        else if (m.status === "error") ctx.announce("Reply failed: " + (m.error || "unknown error"));
        else if (m.status === "stopped") ctx.announce("Reply stopped.");
        if (m.status === "done" || m.status === "error" || m.status === "stopped") newIncoming += 1;
      }
    });
    if (messages.length && !st.stick && newIncoming > 0) {
      st.unreadCount += newIncoming;
      updateNewButton();
    } else if (st.stick) {
      st.unreadCount = 0;
      updateNewButton();
    }
    renderThread();
    if (opts.initial) {
      st.stick = true;
      scrollToBottom(false);
    }
    if (st.stick) {
      st.unreadCount = 0;
      updateNewButton();
    }
  }

  async function loadThread(opts = {}) {
    const forceFull = Boolean(opts.full || opts.initial || !st.loaded);
    // Delta polling: poll from the message before the first pending reply (so its live partial text
    // keeps updating), or from the newest message when everything is terminal. First load and
    // after stop do a full fetch.
    const since = forceFull ? null : C.chatPollSince(st.messages, st.latestId);
    const url = "/api/plugins/ask/thread" + (since ? "?since=" + encodeURIComponent(since) : "");
    try {
      const res = await ui.api.get(url);
      const isDelta = Boolean(since) && res.since_applied !== false;
      applyThread(res, { initial: Boolean(opts.initial), delta: isDelta });
      schedulePoll();
    } catch (err) {
      const msg = (err && err.message) || "Request failed";
      if (!st.loaded) {
        st.loadError = msg;
        setChip("Thread unavailable", "bad");
        el.loading.hidden = true;
        renderThread();
      } else {
        st.pollError = msg;
        setNote("Connection problem — retrying… (" + msg + ")", "error");
      }
      schedulePoll(4000);
    }
  }

  function schedulePoll(overrideMs) {
    if (pollTimer) window.clearTimeout(pollTimer);
    if (!active) return;
    const busy = st.activity.running || st.activity.pending > 0 || st.sending;
    const delay = overrideMs || (busy ? POLL_ACTIVE_MS : POLL_IDLE_MS);
    pollTimer = window.setTimeout(async () => {
      if (document.hidden) { schedulePoll(); return; }
      await loadThread();
    }, delay);
  }

  async function submitMessage() {
    const text = el.input.value;
    const max = maxChars();
    if (!C.chatCanSend(text, max)) {
      if (text.trim().length > max) setNote(C.chatErrorText({ error: "message_too_long", max }, 400), "error");
      return;
    }
    if (st.sending) return;
    st.sending = true;
    updateSendButton();
    setNote("", null);
    try {
      const res = await ui.api.post("/api/plugins/ask/messages", { message: text.trim() });
      if (res.speakers && typeof res.speakers === "object") st.speakers = res.speakers;
      el.input.value = "";
      el.input.rows = 1;
      onInputChange();
      st.messages = C.mergeMessages(st.messages, [res.message, res.reply], false);
      st.latestId = st.messages.length ? st.messages[st.messages.length - 1].id : st.latestId;
      updateActivity(res.activity || st.activity);
      if (res.queued && res.queued > 1) {
        setNote("Message queued — " + res.queued + " pending" + (st.limits.max_queue ? " (max " + st.limits.max_queue + ")" : "") + ". Replies run one at a time.", "info");
        ctx.announce("Message queued at position " + (res.position || res.queued) + ".");
      } else {
        ctx.announce("Message sent.");
      }
      st.stick = true;
      st.unreadCount = 0;
      updateNewButton();
      renderThread();
      scrollToBottom(true);
      schedulePoll(600);
    } catch (err) {
      const payload = err && err.payload ? err.payload : {};
      const status = err && err.status ? err.status : 0;
      const msg = C.chatErrorText(payload, status);
      setNote(msg, payload.error === "queue_full" ? "warn" : "error");
      ctx.announce(msg);
      if (payload.error === "queue_full") {
        // Refresh the thread/activity so the queue chip reflects reality.
        loadThread();
      }
    } finally {
      st.sending = false;
      updateSendButton();
    }
  }

  async function stopMessage(msgId) {
    if (!msgId || st.stopBusy) return;
    st.stopBusy = msgId;
    renderThread();
    try {
      const res = await ui.api.post("/api/plugins/ask/messages/" + encodeURIComponent(msgId) + "/stop", {});
      const reply = res.reply;
      if (reply && reply.id) {
        st.messages = st.messages.map((m) => (m && m.id === reply.id ? reply : m));
      }
      if (res.already_finished) {
        ctx.toast("Reply already finished.", "neutral");
      } else if (res.stop_requested) {
        ctx.toast("Stop requested — the reply will stop shortly.", "amber");
        ctx.announce("Stop requested.");
      } else {
        ctx.toast("Stopped the queued message.", "good");
        ctx.announce("Queued message stopped.");
      }
      renderThread();
      // Stop changes the running reply's terminal state; refresh the full thread once.
      loadThread({ full: true });
    } catch (err) {
      const msg = C.chatErrorText(err && err.payload ? err.payload : {}, err && err.status ? err.status : 0);
      ctx.toast(msg, "bad");
      setNote(msg, "error");
    } finally {
      st.stopBusy = null;
      renderThread();
    }
  }

  return {
    async mount(container) {
      build();
      container.appendChild(root);
      onInputChange();
      el.thread.appendChild(el.loading);
      await loadThread({ initial: true });
      active = true;
      schedulePoll();
      secondsTimer = window.setInterval(() => {
        // Refresh relative timestamps once a minute while visible.
        if (active && !document.hidden) renderThread();
      }, 60000);
    },
    onShow() {
      active = true;
      schedulePoll(300);
      if (!st.loaded) loadThread({ initial: true });
    },
    onHide() {
      active = false;
      if (pollTimer) { window.clearTimeout(pollTimer); pollTimer = null; }
    },
    async onRefresh() {
      await loadThread();
    },
    async refresh() {
      await loadThread();
    },
    unmount() {
      active = false;
      if (pollTimer) window.clearTimeout(pollTimer);
      if (secondsTimer) window.clearInterval(secondsTimer);
    },
  };
}
