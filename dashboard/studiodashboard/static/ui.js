/* Studio Dashboard — shared shell UI kit (vanilla ES module, CSP-safe, no libraries).
 * Every helper builds DOM nodes with createElement/createElementNS; no HTML string injection, no style attrs, no eval. */

const SVG_NS = "http://www.w3.org/2000/svg";

export function append(node, child) {
  if (child === null || child === undefined || child === false) return;
  if (Array.isArray(child)) {
    child.forEach((c) => append(node, c));
    return;
  }
  node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
}

export function h(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    Object.keys(props).forEach((key) => {
      const val = props[key];
      if (val === null || val === undefined || val === false) return;
      if (key === "class") node.className = val;
      else if (key === "text") node.textContent = String(val);
      else if (key === "dataset") {
        Object.keys(val).forEach((dk) => {
          if (val[dk] !== null && val[dk] !== undefined) node.dataset[dk] = String(val[dk]);
        });
      } else if (key === "on") {
        Object.keys(val).forEach((ev) => node.addEventListener(ev, val[ev]));
      } else if (key === "attrs") {
        Object.keys(val).forEach((ak) => {
          const av = val[ak];
          if (av === null || av === undefined || av === false) return;
          node.setAttribute(ak, av === true ? "" : String(av));
        });
      } else if (key === "children") {
        append(node, val);
      } else if (key !== "style" && key in node) {
        node[key] = val;
      } else {
        node.setAttribute(key, val === true ? "" : String(val));
      }
    });
  }
  children.forEach((c) => append(node, c));
  return node;
}

export function svgEl(tag, attrs, children) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    Object.keys(attrs).forEach((k) => {
      if (attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, String(attrs[k]));
    });
  }
  if (children) {
    (Array.isArray(children) ? children : [children]).forEach((c) => {
      if (c) node.appendChild(c);
    });
  }
  return node;
}

export function icon(name, size = 16) {
  const s = Number(size) || 16;
  const node = svgEl("svg", { class: "icon", "aria-hidden": "true", width: s, height: s, focusable: "false" });
  node.appendChild(svgEl("use", { href: "#i-" + String(name || "dot") }));
  return node;
}

export function clear(node) {
  if (!node) return null;
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

export function byId(id) {
  return document.getElementById(id);
}

export function safeHref(url) {
  const s = String(url || "").trim();
  if (/^https?:\/\//i.test(s)) return s;
  if (s.charAt(0) === "/" && s.charAt(1) !== "/") return s;
  return "";
}

export function link(url, text, cls, opts = {}) {
  const href = safeHref(url);
  if (!href) return h("span", { class: cls || null, text: text || "" });
  const a = h("a", { class: cls || null, href });
  if (opts.download) a.setAttribute("download", opts.download === true ? "" : String(opts.download));
  else {
    a.target = "_blank";
    a.rel = "noopener";
  }
  append(a, text || href);
  return a;
}

export function chip(text, tone) {
  return h("span", { class: "chip" + (tone ? " chip-" + tone : ""), text });
}

export function glyphIcon(glyph, size = 15) {
  const map = { check: "check", cross: "cross", dots: "dots", dash: "dash", pause: "pause" };
  return icon(map[glyph] || "dash", size);
}

export function notice(text, isError, extraClass) {
  return h("p", { class: "notice-inline" + (isError ? " error-state" : "") + (extraClass ? " " + extraClass : ""), text });
}

export function kvList(pairs) {
  const dl = h("dl", { class: "kv" });
  pairs.forEach((pair) => {
    if (pair[1] === undefined || pair[1] === null) return;
    dl.appendChild(h("dt", { text: pair[0] }));
    const dd = h("dd");
    append(dd, pair[1]);
    dl.appendChild(dd);
  });
  return dl;
}

export function spinner(label) {
  return h("span", { class: "thinking" }, icon("dots", 15), h("span", { text: label || "Working…" }));
}

// --- shared shell states -------------------------------------------------
export function emptyState({ title, text, action } = {}) {
  const box = h("div", { class: "empty-state" });
  if (title) box.appendChild(h("span", { class: "empty-title", text: title }));
  if (text) box.appendChild(h("span", { text }));
  if (action) {
    const row = h("div", { class: "empty-action" });
    row.appendChild(action);
    box.appendChild(row);
  }
  return box;
}

export function errorState({ title, text, retryLabel, onRetry } = {}) {
  const box = h("div", { class: "empty-state error-state" });
  box.appendChild(h("span", { class: "empty-title", text: title || "Something went wrong" }));
  if (text) box.appendChild(h("span", { text }));
  if (onRetry) {
    const row = h("div", { class: "empty-action" });
    row.appendChild(button({ label: retryLabel || "Try again", onClick: onRetry }));
    box.appendChild(row);
  }
  return box;
}

export function skeleton(lines = 3, tall = false) {
  const wrap = h("div", { class: "loading-stack", attrs: { "aria-hidden": "true" } });
  const head = h("div", { class: "skel skel-head" });
  wrap.appendChild(head);
  if (tall) wrap.appendChild(h("div", { class: "skel skel-card" }));
  for (let i = 0; i < lines; i++) wrap.appendChild(h("div", { class: "skel skel-line" + (i === lines - 1 ? " short" : "") }));
  return wrap;
}

export function sectionHead(title, aside, id) {
  const head = h("div", { class: "section-head" });
  head.appendChild(h("h2", { id: id || null, text: title }));
  if (aside) append(head, aside);
  else head.appendChild(h("span", { class: "section-aside" }));
  return head;
}

export function panelHead({ kicker, title, lead, actions, id }) {
  const head = h("header", { class: "view-head" });
  if (kicker) head.appendChild(h("p", { class: "kicker", text: kicker }));
  head.appendChild(h("h1", { id: id || null, text: title }));
  if (lead) head.appendChild(h("p", { class: "panel-lead", text: lead }));
  const meta = h("div", { class: "panel-head-meta" });
  if (actions) append(meta, actions);
  head.appendChild(meta);
  return head;
}

// --- buttons & form controls --------------------------------------------
export function button({ label, kind = "secondary", tone, iconName, onClick, disabled, type = "button", title, ariaLabel, id } = {}) {
  const cls = "btn-ui btn-" + kind + (tone ? " btn-tone-" + tone : "");
  const btn = h("button", { type, class: cls, id: id || null, disabled: Boolean(disabled), attrs: { title: title || null, "aria-label": ariaLabel || null } });
  if (iconName) btn.appendChild(icon(iconName, 16));
  if (label) btn.appendChild(h("span", { text: label }));
  if (onClick) btn.addEventListener("click", onClick);
  return btn;
}

// Field wrapper with label, optional help and inline error slot.
export function formField({ id, label, help, required, control }) {
  const wrap = h("div", { class: "field" });
  const labelEl = h("label", { class: "field-label", attrs: { for: id } });
  labelEl.appendChild(h("span", { text: label }));
  if (required) labelEl.appendChild(h("span", { class: "field-req", text: " *" }));
  wrap.appendChild(labelEl);
  wrap.appendChild(control);
  const helpEl = help ? h("p", { class: "field-help", id: id + "-help", text: help }) : null;
  if (helpEl) wrap.appendChild(helpEl);
  const errEl = h("p", { class: "field-error", id: id + "-error", hidden: true, attrs: { role: "alert" } });
  wrap.appendChild(errEl);
  return {
    node: wrap,
    setError(message) {
      if (message) {
        errEl.textContent = message;
        errEl.hidden = false;
        control.setAttribute("aria-invalid", "true");
        control.setAttribute("aria-describedby", id + "-error");
      } else {
        errEl.hidden = true;
        errEl.textContent = "";
        control.removeAttribute("aria-invalid");
        if (helpEl) control.setAttribute("aria-describedby", id + "-help");
      }
    },
  };
}

export function textInput({ id, value = "", placeholder, type = "text", maxLength, min, max, disabled, inputmode, autocomplete, onInput }) {
  const input = h("input", {
    class: "input",
    id,
    type,
    disabled: Boolean(disabled),
    attrs: {
      value: value === null || value === undefined ? "" : String(value),
      placeholder: placeholder || null,
      maxlength: maxLength || null,
      min: min === undefined ? null : min,
      max: max === undefined ? null : max,
      inputmode: inputmode || null,
      autocomplete: autocomplete || "off",
    },
  });
  input.value = value === null || value === undefined ? "" : String(value);
  if (onInput) input.addEventListener("input", onInput);
  return input;
}

export function textArea({ id, value = "", placeholder, rows = 3, maxLength, disabled, onInput, ariaLabel } = {}) {
  const area = h("textarea", {
    class: "textarea",
    id: id || null,
    rows,
    disabled: Boolean(disabled),
    attrs: { placeholder: placeholder || null, maxlength: maxLength || null, "aria-label": ariaLabel || null },
  });
  area.value = value === null || value === undefined ? "" : String(value);
  if (onInput) area.addEventListener("input", onInput);
  return area;
}

export function selectInput({ id, options, value, disabled, ariaLabel, onChange }) {
  const sel = h("select", { class: "select", id: id || null, disabled: Boolean(disabled), attrs: { "aria-label": ariaLabel || null } });
  (options || []).forEach((opt) => {
    const o = h("option", { text: opt.label, attrs: { value: opt.value } });
    if (opt.value === value) o.selected = true;
    sel.appendChild(o);
  });
  if (onChange) sel.addEventListener("change", onChange);
  return sel;
}

// Accessible switch button (role="switch", aria-checked). Returns {node, input, setChecked, setDisabled}.
export function switchControl({ id, label, checked = false, disabled = false, onChange, describedBy } = {}) {
  const btn = h("button", {
    type: "button",
    class: "toggle switch",
    id: id || null,
    disabled: Boolean(disabled),
    attrs: { role: "switch", "aria-checked": checked ? "true" : "false", "aria-label": label || null, "aria-describedby": describedBy || null },
  });
  const track = h("span", { class: "toggle-track", attrs: { "aria-hidden": "true" } });
  track.appendChild(h("span", { class: "toggle-thumb" }));
  btn.appendChild(track);
  btn.appendChild(h("span", { class: "toggle-label", text: checked ? "On" : "Off" }));
  function setChecked(next) {
    const value = Boolean(next);
    btn.setAttribute("aria-checked", value ? "true" : "false");
    btn.querySelector(".toggle-label").textContent = value ? "On" : "Off";
  }
  function setDisabled(next) {
    btn.disabled = Boolean(next);
  }
  btn.addEventListener("click", () => {
    if (btn.disabled) return;
    const next = btn.getAttribute("aria-checked") !== "true";
    setChecked(next);
    if (onChange) onChange(next);
  });
  return { node: btn, setChecked, setDisabled };
}

// --- aria-live + toasts --------------------------------------------------
export function announce(message) {
  const live = byId("live-region");
  if (!live || !message) return;
  live.textContent = "";
  window.setTimeout(() => { live.textContent = String(message); }, 40);
}

export function toast(message, tone = "neutral", timeoutMs = 4200) {
  const host = byId("toasts");
  if (!host) return;
  const item = h("div", { class: "toast toast-" + tone, attrs: { role: "status" } });
  item.appendChild(h("span", { class: "toast-text", text: message }));
  const close = h("button", { type: "button", class: "toast-close", attrs: { "aria-label": "Dismiss notification" } });
  close.appendChild(icon("close", 14));
  let timer = null;
  function remove() {
    if (timer) window.clearTimeout(timer);
    if (item.parentNode) item.parentNode.removeChild(item);
  }
  close.addEventListener("click", remove);
  item.appendChild(close);
  // Keep at most two toasts on screen so they never stack over the UI.
  while (host.children.length >= 2) host.removeChild(host.firstElementChild);
  host.appendChild(item);
  if (timeoutMs > 0) timer = window.setTimeout(remove, timeoutMs);
  return remove;
}

// --- modal confirm -------------------------------------------------------
export function modalConfirm({ title, body, confirmLabel = "Confirm", cancelLabel = "Cancel", tone = "primary" } = {}) {
  return new Promise((resolve) => {
    const root = byId("modal-root");
    if (!root) { resolve(false); return; }
    const previousFocus = document.activeElement;
    const backdrop = h("div", { class: "modal-backdrop" });
    const dialog = h("div", { class: "modal", attrs: { role: "dialog", "aria-modal": "true", "aria-labelledby": "modal-title", "aria-describedby": "modal-body" } });
    const head = h("div", { class: "modal-head" });
    head.appendChild(h("h2", { id: "modal-title", text: title || "Confirm" }));
    const closeBtn = h("button", { type: "button", class: "icon-btn", attrs: { "aria-label": "Close dialog" } });
    closeBtn.appendChild(icon("close", 16));
    head.appendChild(closeBtn);
    dialog.appendChild(head);
    if (body) {
      const bodyNode = h("div", { class: "modal-body", id: "modal-body" });
      append(bodyNode, body);
      dialog.appendChild(bodyNode);
    }
    const actions = h("div", { class: "modal-actions" });
    const cancelBtn = button({ label: cancelLabel, kind: "secondary", onClick: () => finish(false) });
    const confirmBtn = button({ label: confirmLabel, kind: tone === "danger" ? "danger" : "primary", onClick: () => finish(true) });
    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    dialog.appendChild(actions);
    backdrop.appendChild(dialog);
    root.appendChild(backdrop);

    function onKey(e) {
      if (e.key === "Escape") { e.preventDefault(); finish(false); }
      if (e.key === "Tab") {
        const focusables = [closeBtn, cancelBtn, confirmBtn].filter((el) => !el.disabled);
        const idx = focusables.indexOf(document.activeElement);
        if (e.shiftKey && idx <= 0) { e.preventDefault(); focusables[focusables.length - 1].focus(); }
        else if (!e.shiftKey && idx === focusables.length - 1) { e.preventDefault(); focusables[0].focus(); }
      }
    }
    function finish(result) {
      document.removeEventListener("keydown", onKey);
      if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      if (previousFocus && previousFocus.focus) { try { previousFocus.focus(); } catch (_) { /* ignore */ } }
      resolve(result);
    }
    closeBtn.addEventListener("click", () => finish(false));
    cancelBtn.addEventListener("click", () => finish(false));
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) finish(false); });
    document.addEventListener("keydown", onKey);
    window.setTimeout(() => cancelBtn.focus(), 30);
  });
}

// --- dynamic panel stylesheets -------------------------------------------
export function ensureStyle(href) {
  const safe = safeHref(href);
  if (!safe) return null;
  const existing = document.querySelector('link[data-panel-style="' + safe.replace(/"/g, "") + '"]');
  if (existing) return existing;
  const linkEl = document.createElement("link");
  linkEl.rel = "stylesheet";
  linkEl.href = safe;
  linkEl.dataset.panelStyle = safe;
  document.head.appendChild(linkEl);
  return linkEl;
}

// --- API client ----------------------------------------------------------
export class ApiError extends Error {
  constructor(status, payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    super(p.message || p.error || "HTTP " + status);
    this.name = "ApiError";
    this.status = status;
    this.payload = p;
  }
}

async function parseResponse(res) {
  let payload = null;
  const text = await res.text();
  if (text) {
    try { payload = JSON.parse(text); } catch (_) { payload = { error: "invalid_response", message: text.slice(0, 200) }; }
  }
  return payload || {};
}

async function request(method, url, body) {
  const opts = { method, headers: { Accept: "application/json" }, credentials: "same-origin" };
  if (method !== "GET" && body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body === undefined ? {} : body);
  }
  let res;
  try {
    res = await fetch(url, opts);
  } catch (err) {
    throw new ApiError(0, { error: "network_error", message: "Network error — " + (err && err.message ? err.message : "request failed") });
  }
  if (res.status === 401) {
    location.reload();
    throw new ApiError(401, { error: "pin_required", message: "PIN required" });
  }
  const payload = await parseResponse(res);
  if (!res.ok) throw new ApiError(res.status, payload);
  return payload;
}

export const api = {
  get(url) { return request("GET", url); },
  post(url, body) { return request("POST", url, body === undefined ? {} : body); },
};
