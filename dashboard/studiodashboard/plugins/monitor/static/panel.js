/* Monitor panel — read-only local health view.
 * Data: GET /api/plugins/monitor (+ &refresh=1 on shell Refresh).
 * Pure formatting/sparkline helpers live in /plugins/monitor/monitor-model.js.
 * Copy is naming-neutral: "the dashboard", "agents", "sessions", "services". */
import * as ui from "/ui.js";
import { ensureStyle } from "/ui.js";
import "/plugins/monitor/monitor-model.js";

const M = window.DashboardMonitor;
const POLL_MS = 20000;
const HISTORY_TOP = 12;
const SECTION_TITLES = {
  services: "Services",
  server: "Server",
  agents: "Agents & sessions",
  records: "Records",
  surfaces: "Live surfaces",
};

function stateChip(state, label) {
  const meta = M.stateMeta(state);
  const key = meta.tone === "neutral" ? "neutral" : meta.tone;
  const chip = ui.h("span", { class: "mon-chip", dataset: { state: key } });
  chip.appendChild(ui.h("span", { class: "mon-chip-glyph", attrs: { "aria-hidden": "true" }, text: meta.glyph }));
  chip.appendChild(ui.h("span", { text: label || meta.label }));
  return chip;
}

function noteList(notes) {
  if (!Array.isArray(notes) || !notes.length) return null;
  const list = ui.h("ul", { class: "mon-notes" });
  notes.forEach((note) => {
    const level = note && note.level === "bad" ? "bad" : note && note.level === "warn" ? "warn" : "info";
    const meta = M.stateMeta(level === "info" ? "unavailable" : level);
    const li = ui.h("li", { class: "mon-note", dataset: { level } });
    li.appendChild(ui.h("span", { class: "mon-chip-glyph", attrs: { "aria-hidden": "true" }, text: meta.glyph }));
    li.appendChild(ui.h("span", { text: String((note && note.text) || "") }));
    list.appendChild(li);
  });
  return list;
}

function meter(percent, state) {
  const svg = ui.svgEl("svg", {
    class: "mon-meter", viewBox: "0 0 100 6", preserveAspectRatio: "none",
    "aria-hidden": "true", focusable: "false",
  });
  svg.appendChild(ui.svgEl("rect", { class: "mon-meter-track", x: "0", y: "0", width: "100", height: "6", rx: "3" }));
  const n = Number(percent);
  const width = Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
  if (width > 0) {
    svg.appendChild(ui.svgEl("rect", {
      class: "mon-meter-fill", x: "0", y: "0", width: width.toFixed(2), height: "6", rx: "3",
      "data-state": state || "good",
    }));
  }
  return svg;
}

function spark(label, values, formatter) {
  const item = ui.h("div", { class: "mon-spark-item" });
  item.appendChild(ui.h("span", { class: "mon-spark-label", text: label }));
  const geo = M.sparkGeometry(values, { width: 120, height: 32 });
  if (!geo) {
    item.appendChild(ui.h("span", { class: "mon-spark-empty", text: "Collecting history…" }));
    return item;
  }
  const svg = ui.svgEl("svg", {
    class: "mon-spark", viewBox: "0 0 120 32", preserveAspectRatio: "none",
    role: "img", "aria-label": M.sparkAria(label, values, formatter),
  });
  svg.appendChild(ui.svgEl("path", { class: "mon-spark-area", d: geo.areaPath }));
  svg.appendChild(ui.svgEl("path", { class: "mon-spark-line", d: geo.linePath, "vector-effect": "non-scaling-stroke" }));
  item.appendChild(svg);
  const last = formatter ? formatter(geo.last) : M.fmtNumber(geo.last, 2);
  item.appendChild(ui.h("span", { class: "mon-spark-last", text: last }));
  return item;
}

function table(headers, rows) {
  const wrap = ui.h("div", { class: "mon-table-wrap" });
  const tbl = ui.h("table", { class: "mon-table" });
  const thead = ui.h("thead");
  const headRow = ui.h("tr");
  headers.forEach((label) => headRow.appendChild(ui.h("th", { attrs: { scope: "col" }, text: label })));
  thead.appendChild(headRow);
  tbl.appendChild(thead);
  const tbody = ui.h("tbody");
  rows.forEach((cells) => {
    const tr = ui.h("tr");
    cells.forEach((cell, index) => {
      const td = ui.h("td", { attrs: { "data-label": headers[index] || "" } });
      if (cell && typeof cell === "object" && typeof cell.nodeType === "number") td.appendChild(cell);
      else td.textContent = cell === null || cell === undefined ? "—" : String(cell);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  tbl.appendChild(tbody);
  wrap.appendChild(tbl);
  return wrap;
}

function row(label, valueNode, detailText) {
  const div = ui.h("div", { class: "mon-row" });
  div.appendChild(ui.h("span", { class: "mon-row-label", text: label }));
  const value = ui.h("span", { class: "mon-row-value" });
  if (valueNode && typeof valueNode === "object" && typeof valueNode.nodeType === "number") ui.append(value, valueNode);
  else value.appendChild(ui.h("span", { text: valueNode === null || valueNode === undefined ? "—" : String(valueNode) }));
  if (detailText) value.appendChild(ui.h("span", { class: "mon-row-detail", text: detailText }));
  div.appendChild(value);
  return div;
}

function subhead(text) {
  return ui.h("h3", { class: "mon-subhead", text });
}

function emptyNote(text) {
  return ui.h("p", { class: "mon-empty", text });
}

function card(id, title, status, aside) {
  const section = ui.h("section", { class: "mon-card", attrs: { "aria-labelledby": "mon-card-" + id } });
  const head = ui.h("div", { class: "mon-card-head" });
  head.appendChild(ui.h("h2", { id: "mon-card-" + id, text: title }));
  const meta = ui.h("div", { class: "mon-card-meta" });
  if (aside) meta.appendChild(ui.h("span", { class: "mon-card-aside", text: aside }));
  meta.appendChild(stateChip(status));
  head.appendChild(meta);
  section.appendChild(head);
  return section;
}

function sectionSummary(key, section) {
  if (!section || typeof section !== "object") return "Unavailable.";
  if (key === "services") {
    const unit = section.unit || {};
    const failed = section.failed || {};
    const ports = section.ports || {};
    const bits = [];
    if (unit.available === false && unit.source === "unavailable") bits.push("service state unavailable");
    else if (unit.active === true) bits.push("dashboard " + (unit.active_state || "active"));
    else if (unit.active === false) bits.push("dashboard " + (unit.active_state || "not active"));
    else bits.push("dashboard state unknown");
    if (failed.available) bits.push(failed.service_count ? failed.service_count + " failed service(s)" : "no failed services");
    if (ports.available) bits.push(ports.unexpected_count ? ports.unexpected_count + " unexpected port(s)" : "ports expected");
    return bits.join(" · ") + ".";
  }
  if (key === "server") {
    const load = section.load || {};
    const memory = section.memory || {};
    const bits = [];
    bits.push(load.available ? "load " + M.fmtNumber(load.load1, 2) + " / " + load.cores + " cores" : "load unavailable");
    bits.push(memory.available ? "memory " + M.fmtPercent(memory.used_percent) : "memory unavailable");
    if (section.processes && section.processes.hog_count) bits.push(section.processes.hog_count + " CPU hog(s)");
    return bits.join(" · ") + ".";
  }
  if (key === "agents") {
    const sessions = section.sessions || {};
    const context = section.context || {};
    if (!sessions.available) return "Sessions unavailable.";
    const bits = [String(sessions.active === null || sessions.active === undefined ? "—" : sessions.active) + " active"];
    if (sessions.idle !== null && sessions.idle !== undefined) bits.push(sessions.idle + " idle");
    if (context.available) bits.push("max context " + M.fmtPercent(context.max_percent));
    else bits.push("context unavailable");
    return bits.join(" · ") + ".";
  }
  if (key === "records") {
    const ledger = section.ledger || {};
    if (!ledger.available) return "Ledger unavailable.";
    const bits = [ledger.active_count + " active rows", ledger.waiting_count + " waiting", ledger.blocked_count + " blocked"];
    if (ledger.stale) bits.push("ledger stale");
    return bits.join(" · ") + ".";
  }
  if (key === "surfaces") {
    const checks = Array.isArray(section.checks) ? section.checks : [];
    const good = checks.filter((c) => c && c.state === "good").length;
    return checks.length ? good + " of " + checks.length + " checks ok." : "No live checks.";
  }
  return "";
}

function buildServicesCard(section) {
  const s = section || {};
  const el = card("services", "Services", s.status, "systemd --user · health · ports");
  const body = ui.h("div", { class: "mon-card-body" });
  const unit = s.unit || {};
  let unitValue;
  if (unit.state && unit.state !== "unavailable") {
    unitValue = ui.h("span", { class: "mon-inline" });
    unitValue.appendChild(stateChip(unit.state, unit.active ? "Active" : unit.active === false ? "Not active" : undefined));
  } else unitValue = stateChip(unit.state || "unavailable");
  const detail = (unit.name || "studio-alpha.service") +
    (unit.active_state ? " · " + unit.active_state + (unit.sub_state ? "/" + unit.sub_state : "") : "") +
    (unit.source ? " · via " + unit.source : "") +
    (unit.main_pid ? " · pid " + unit.main_pid : "");
  body.appendChild(row("Dashboard service", unitValue, detail));
  if (unit.error) body.appendChild(emptyNote("Service state: " + unit.error));
  const health = unit.health || {};
  if (health.available) {
    const healthValue = ui.h("span", { class: "mon-inline" });
    healthValue.appendChild(stateChip(health.ok ? "good" : "warn", health.ok ? "Healthy" : "Check failed"));
    healthValue.appendChild(ui.h("span", { class: "mon-row-detail", text: health.status_code ? "HTTP " + health.status_code : (health.error || "") }));
    body.appendChild(row("Health self-check", healthValue));
  } else {
    body.appendChild(row("Health self-check", "—", health.error || "not probed"));
  }

  body.appendChild(subhead("Failed user units"));
  const failed = s.failed || {};
  if (failed.available) {
    const units = Array.isArray(failed.units) ? failed.units : [];
    if (!units.length) body.appendChild(emptyNote("No failed user units."));
    else {
      body.appendChild(table(["Unit", "Kind", "Description"], units.map((u) => {
        const isService = u.kind === "service";
        return [
          ui.h("span", { class: "mon-mono", text: u.unit || "—" }),
          ui.h("span", { class: "mon-inline" }, isService ? stateChip("bad", "Failed service") : stateChip("neutral", "Transient")),
          u.description || "—",
        ];
      })));
    }
  } else body.appendChild(emptyNote("Failed units unavailable: " + (failed.error || "no data")));

  body.appendChild(subhead("Listening ports"));
  const ports = s.ports || {};
  if (ports.available) {
    const items = Array.isArray(ports.items) ? ports.items : [];
    if (!items.length) body.appendChild(emptyNote("No listening TCP ports reported."));
    else {
      body.appendChild(table(["Port", "Address", "Process", "Expected"], items.map((p) => [
        ui.h("span", { class: "mon-mono", text: String(p.port) }),
        ui.h("span", { class: "mon-mono", text: String(p.address || "—") }),
        (p.process || "—") + (p.pid ? " (pid " + p.pid + ")" : ""),
        stateChip(p.expected ? "good" : "warn", p.expected ? (p.label || "Expected") : "Unexpected"),
      ])));
    }
  } else body.appendChild(emptyNote("Ports unavailable: " + (ports.error || "no data")));

  body.appendChild(subhead("Recent restarts & kills (24 h)"));
  const events = s.events || {};
  if (events.available) {
    const items = Array.isArray(events.items) ? events.items : [];
    if (!items.length) body.appendChild(emptyNote("No lifecycle events logged in the last 24 hours."));
    else {
      const list = ui.h("ul", { class: "mon-list" });
      items.forEach((item) => {
        const li = ui.h("li");
        if (item.ts) li.appendChild(ui.h("span", { class: "mon-mono mon-event-ts", text: item.ts }));
        li.appendChild(ui.h("span", { text: item.text || "" }));
        list.appendChild(li);
      });
      body.appendChild(list);
    }
  } else body.appendChild(emptyNote("Journal events unavailable: " + (events.error || "no data")));

  const notes = noteList(s.notes);
  if (notes) body.appendChild(notes);
  el.appendChild(body);
  return el;
}

function buildServerCard(section, history) {
  const s = section || {};
  const el = card("server", "Server", s.status, "load · memory · disks · processes · database");
  const body = ui.h("div", { class: "mon-card-body" });

  const load = s.load || {};
  if (load.available) {
    const loadValue = ui.h("span", { class: "mon-inline" });
    loadValue.appendChild(stateChip(load.state));
    loadValue.appendChild(ui.h("span", {
      class: "mon-mono",
      text: "1m " + M.fmtNumber(load.load1, 2) + " · 5m " + M.fmtNumber(load.load5, 2) +
        " · 15m " + M.fmtNumber(load.load15, 2) + " / " + load.cores + " cores",
    }));
    body.appendChild(row("Load average", loadValue));
  } else body.appendChild(row("Load average", stateChip("unavailable"), load.error || "unavailable"));

  const memory = s.memory || {};
  if (memory.available) {
    const memValue = ui.h("span", { class: "mon-inline" });
    memValue.appendChild(stateChip(memory.state));
    memValue.appendChild(ui.h("span", { class: "mon-mono", text: M.fmtPercent(memory.used_percent) + " used" }));
    memValue.appendChild(meter(memory.used_percent, memory.state));
    const swapValue = ui.h("span", { class: "mon-inline" });
    swapValue.appendChild(stateChip(memory.swap_state));
    swapValue.appendChild(ui.h("span", {
      class: "mon-mono",
      text: M.fmtPercent(memory.swap_used_percent) + " swap (" + M.fmtBytes(memory.swap_used_bytes) + " of " + M.fmtBytes(memory.swap_total_bytes) + ")",
    }));
    swapValue.appendChild(meter(memory.swap_used_percent, memory.swap_state));
    body.appendChild(row("Memory", memValue, M.fmtBytes(memory.used_bytes) + " used of " + M.fmtBytes(memory.total_bytes)));
    body.appendChild(row("Swap", swapValue));
  } else {
    body.appendChild(row("Memory", stateChip("unavailable"), memory.error || "unavailable"));
  }

  body.appendChild(subhead("Disks"));
  const disks = Array.isArray(s.disks) ? s.disks : [];
  if (disks.length) {
    body.appendChild(table(["Mount", "Used", "Free", "Total", "Status"], disks.map((d) => [
      ui.h("span", { class: "mon-mono", text: d.label || d.path || "—" }),
      ui.h("span", { class: "mon-inline" }, meter(d.used_percent, d.state), ui.h("span", { class: "mon-mono", text: M.fmtPercent(d.used_percent) })),
      d.available ? M.fmtBytes(d.free_bytes) : "—",
      d.available ? M.fmtBytes(d.total_bytes) : "—",
      stateChip(d.state || "unavailable"),
    ])));
  } else body.appendChild(emptyNote("Disk usage unavailable."));

  const sparks = ui.h("div", { class: "mon-sparks" });
  sparks.appendChild(spark("Load (1m)", M.historyValues(history, "load1"), (v) => M.fmtNumber(v, 2)));
  sparks.appendChild(spark("Memory %", M.historyValues(history, "mem_used_pct"), (v) => M.fmtPercent(v)));
  sparks.appendChild(spark("Disk / %", M.historyValues(history, "disk_root_pct"), (v) => M.fmtPercent(v)));
  sparks.appendChild(spark("Active sessions", M.historyValues(history, "active_sessions"), (v) => M.fmtCount(v)));
  body.appendChild(sparks);

  const processes = s.processes || {};
  body.appendChild(subhead("Long-running CPU hogs (> 80% for > 10 min)"));
  if (processes.available) {
    const hogs = Array.isArray(processes.hogs) ? processes.hogs : [];
    if (!hogs.length) body.appendChild(emptyNote("No long-running CPU hogs flagged."));
    else {
      body.appendChild(table(["PID", "Process", "CPU", "Age", "Flag"], hogs.map((p) => [
        ui.h("span", { class: "mon-mono", text: String(p.pid) }),
        p.name || "—",
        M.fmtPercent(p.cpu_percent),
        M.fmtDuration(p.elapsed_seconds),
        stateChip(p.hog_state || "warn", p.known_loop ? "Loop pattern" : "CPU hog"),
      ])));
    }
    const top = Array.isArray(s.top_processes) ? s.top_processes.slice(0, HISTORY_TOP) : [];
    body.appendChild(subhead("Top CPU processes"));
    if (!top.length) body.appendChild(emptyNote("No processes reported."));
    else {
      body.appendChild(table(["PID", "Process", "CPU", "Age", "Flag"], top.map((p) => {
        const nameCell = ui.h("span", { class: "mon-proc" });
        nameCell.appendChild(ui.h("span", { class: "mon-proc-name", text: p.name || "—" }));
        if (p.command) nameCell.appendChild(ui.h("span", { class: "mon-proc-cmd", text: p.command }));
        let flag = "—";
        if (p.hog) flag = stateChip(p.hog_state || "warn", p.known_loop ? "Loop pattern" : "CPU hog");
        else if (p.known_loop) flag = stateChip("warn", "Loop pattern");
        return [
          ui.h("span", { class: "mon-mono", text: String(p.pid) }),
          nameCell,
          M.fmtPercent(p.cpu_percent),
          M.fmtDuration(p.elapsed_seconds),
          flag,
        ];
      })));
    }
  } else body.appendChild(emptyNote("Process list unavailable: " + (processes.error || "no data")));

  body.appendChild(subhead("OpenCode database"));
  const db = s.database || {};
  if (db.available) {
    const dbValue = ui.h("span", { class: "mon-inline" });
    dbValue.appendChild(ui.h("span", { class: "mon-mono", text: M.fmtBytes(db.size_bytes) }));
    if (db.wal_size_bytes !== null && db.wal_size_bytes !== undefined) {
      dbValue.appendChild(ui.h("span", { class: "mon-row-detail", text: "WAL " + M.fmtBytes(db.wal_size_bytes) }));
    }
    body.appendChild(row("Database size", dbValue, db.path || ""));
    const growth = db.growth_bytes_per_hour;
    if (growth === null || growth === undefined) {
      body.appendChild(row("Growth", stateChip("unavailable", "Not measured yet"), "needs at least 30 s of history"));
    } else {
      const growthValue = ui.h("span", { class: "mon-inline" });
      growthValue.appendChild(stateChip(db.growth_state || "good"));
      growthValue.appendChild(ui.h("span", {
        class: "mon-mono",
        text: M.fmtBytes(growth) + "/h · Δ " + M.fmtBytes(db.growth_bytes) + " over " + M.fmtDuration(db.span_seconds),
      }));
      body.appendChild(row("Growth", growthValue));
    }
  } else body.appendChild(row("Database", stateChip("unavailable"), db.error || "not found"));

  const notes = noteList(s.notes);
  if (notes) body.appendChild(notes);
  el.appendChild(body);
  return el;
}

function buildAgentsCard(section, history) {
  const s = section || {};
  const el = card("agents", "Agents & sessions", s.status, "read-only OpenCode API · context budgets");
  const body = ui.h("div", { class: "mon-card-body" });
  const sessions = s.sessions || {};
  const context = s.context || {};

  const counts = ui.h("div", { class: "mon-kpis" });
  [
    ["Active", sessions.active, sessions.state],
    ["Working", sessions.working],
    ["Blocked", sessions.blocked],
    ["Idle (latest page)", sessions.idle],
    ["Error outcomes", sessions.error_count],
  ].forEach(([label, value, state]) => {
    const kpi = ui.h("div", { class: "mon-kpi" });
    kpi.appendChild(ui.h("span", { class: "mon-kpi-label", text: label }));
    kpi.appendChild(ui.h("span", { class: "mon-kpi-value", text: value === null || value === undefined ? "—" : M.fmtCount(value) }));
    if (state) kpi.appendChild(stateChip(state));
    counts.appendChild(kpi);
  });
  body.appendChild(counts);
  if (!sessions.available) body.appendChild(emptyNote("Sessions unavailable: " + (sessions.error || "OpenCode API unavailable")));
  else {
    const bits = [];
    bits.push(sessions.returned + " recent session(s) listed" + (sessions.has_more ? " (more available)" : ""));
    if (sessions.latest_updated_at) bits.push("latest activity " + M.fmtClock(sessions.latest_updated_at));
    if (sessions.error) bits.push("partial: " + sessions.error);
    body.appendChild(ui.h("p", { class: "mon-note-line", text: bits.join(" · ") + "." }));
  }

  body.appendChild(subhead("Context budgets (warn ≥ " + M.fmtNumber(context.warn_percent, 0) + "% · critical ≥ " + M.fmtNumber(context.crit_percent, 0) + "%)"));
  if (context.available) {
    const rows = Array.isArray(context.sessions) ? context.sessions : [];
    if (!rows.length) body.appendChild(emptyNote("No sessions with context usage data."));
    else {
      body.appendChild(table(["Session", "Active", "Context", "Status"], rows.map((r) => {
        const name = ui.h("span", { class: "mon-proc" });
        name.appendChild(ui.h("span", { class: "mon-proc-name", text: r.title || "(untitled)" }));
        name.appendChild(ui.h("span", { class: "mon-proc-cmd", text: String(r.id || "") }));
        const status = r.status === "compact" ? stateChip("bad", "Compact now") : r.status === "plan" ? stateChip("warn", "Plan compaction") : stateChip("good", "Ok");
        return [
          name,
          r.active ? stateChip("good", "Active") : "Idle",
          M.fmtPercent(r.percent) + " (" + M.fmtCount(r.total) + "/" + M.fmtCount(r.limit) + ")",
          status,
        ];
      })));
    }
    const bits = [];
    bits.push("max " + M.fmtPercent(context.max_percent));
    bits.push(context.warnings + " warning(s)");
    bits.push(context.critical + " critical");
    if (context.errors) bits.push(context.errors + " check(s) failed");
    body.appendChild(ui.h("p", { class: "mon-note-line", text: bits.join(" · ") + "." }));
  } else {
    body.appendChild(emptyNote("Context usage unavailable: " + (context.error || "no session context returned")));
  }

  const sparks = ui.h("div", { class: "mon-sparks" });
  sparks.appendChild(spark("Active sessions", M.historyValues(history, "active_sessions"), (v) => M.fmtCount(v)));
  sparks.appendChild(spark("Max context %", M.historyValues(history, "context_max"), (v) => M.fmtPercent(v)));
  body.appendChild(sparks);

  const notes = noteList(s.notes);
  if (notes) body.appendChild(notes);
  el.appendChild(body);
  return el;
}

function buildRecordsCard(section) {
  const s = section || {};
  const el = card("records", "Records", s.status, "ledger · scratch · worktrees (read-only)");
  const body = ui.h("div", { class: "mon-card-body" });

  const ledger = s.ledger || {};
  body.appendChild(subhead("Ledger"));
  if (ledger.available) {
    const ledgerValue = ui.h("span", { class: "mon-inline" });
    ledgerValue.appendChild(stateChip(ledger.state));
    ledgerValue.appendChild(ui.h("span", { class: "mon-mono", text: ledger.active_count + " active · " + ledger.waiting_count + " waiting · " + ledger.blocked_count + " blocked" }));
    body.appendChild(row("Rows", ledgerValue));
    body.appendChild(row("Last updated", ledger.last_updated || "—", ledger.age_hours !== null && ledger.age_hours !== undefined ? M.fmtDuration(ledger.age_hours * 3600) + " ago" : ""));
  } else body.appendChild(emptyNote("Ledger unavailable: " + (ledger.error || "not found")));

  const scratch = s.scratch || {};
  body.appendChild(subhead("Scratch (work/.tmp)"));
  if (scratch.available) {
    const scratchValue = ui.h("span", { class: "mon-inline" });
    scratchValue.appendChild(stateChip(scratch.state));
    scratchValue.appendChild(ui.h("span", { class: "mon-mono", text: scratch.count + " entr" + (scratch.count === 1 ? "y" : "ies") + " · " + M.fmtBytes(scratch.total_bytes) + " · " + scratch.stale_count + " stale" }));
    body.appendChild(row("Scratch", scratchValue));
    const entries = Array.isArray(scratch.entries) ? scratch.entries.slice(0, HISTORY_TOP) : [];
    if (entries.length) {
      body.appendChild(table(["Entry", "Size", "Modified", "Status"], entries.map((e) => [
        ui.h("span", { class: "mon-mono", text: e.name || "—" }),
        M.fmtBytes(e.size_bytes),
        M.fmtAge(e.modified_age_seconds),
        e.stale ? stateChip("warn", "Stale") : "—",
      ])));
      if (scratch.truncated) body.appendChild(emptyNote("Listing truncated (size/time budget); sizes may be partial."));
    } else body.appendChild(emptyNote("No scratch entries."));
  } else body.appendChild(emptyNote("Scratch unavailable: " + (scratch.error || "no data")));

  const worktrees = s.worktrees || {};
  body.appendChild(subhead("Worktrees"));
  const repos = Array.isArray(worktrees.repos) ? worktrees.repos : [];
  if (!repos.length) body.appendChild(emptyNote("No worktree sources configured."));
  repos.forEach((repo) => {
    const repoHead = ui.h("div", { class: "mon-repo-head" });
    repoHead.appendChild(ui.h("span", { class: "mon-mono", text: repo.name || "repo" }));
    repoHead.appendChild(ui.h("span", {
      class: "mon-row-detail",
      text: repo.available ? repo.count + " worktree(s) · " + repo.additional_count + " additional" : "unavailable",
    }));
    body.appendChild(repoHead);
    if (!repo.available) {
      body.appendChild(emptyNote("Worktrees unavailable: " + (repo.error || "no data")));
      return;
    }
    const trees = Array.isArray(repo.worktrees) ? repo.worktrees : [];
    if (!trees.length) {
      body.appendChild(emptyNote("No worktrees reported."));
      return;
    }
    body.appendChild(table(["Path", "Branch", "Type"], trees.map((w) => [
      ui.h("span", { class: "mon-mono mon-path", text: w.path || "—" }),
      w.branch ? ui.h("span", { class: "mon-mono", text: w.branch }) : (w.detached ? "detached" : "—"),
      w.bare ? stateChip("neutral", "Bare") : w.main ? stateChip("good", "Main") : stateChip("neutral", "Worktree"),
    ])));
  });

  const notes = noteList(s.notes);
  if (notes) body.appendChild(notes);
  el.appendChild(body);
  return el;
}

function buildSurfacesCard(section) {
  const s = section || {};
  const el = card("surfaces", "Live surfaces", s.status, "short-timeout HTTP checks · cached");
  const body = ui.h("div", { class: "mon-card-body" });
  const checks = Array.isArray(s.checks) ? s.checks : [];
  if (!checks.length) body.appendChild(emptyNote("No live checks configured."));
  else {
    const list = ui.h("ul", { class: "mon-checks" });
    checks.forEach((check) => {
      const li = ui.h("li", { class: "mon-check" });
      const left = ui.h("span", { class: "mon-check-main" });
      left.appendChild(ui.link(check.url, check.label || check.url || "check", "mon-check-link"));
      left.appendChild(ui.h("span", { class: "mon-row-detail", text: check.note || "" }));
      li.appendChild(left);
      li.appendChild(stateChip(check.state || "unavailable"));
      list.appendChild(li);
    });
    body.appendChild(list);
  }
  if (s.checked_at) {
    body.appendChild(ui.h("p", {
      class: "mon-note-line",
      text: "Checked " + M.fmtClock(s.checked_at) + (s.cached ? " (cached)" : "") + ".",
    }));
  }
  const github = s.github || {};
  const ghRow = ui.h("div", { class: "mon-row" });
  ghRow.appendChild(ui.h("span", { class: "mon-row-label", text: "GitHub main CI" }));
  const ghValue = ui.h("span", { class: "mon-row-value" });
  ghValue.appendChild(stateChip(github.state || "unavailable", github.available ? undefined : "Not checked"));
  if (github.note) ghValue.appendChild(ui.h("span", { class: "mon-row-detail", text: github.note }));
  ghRow.appendChild(ghValue);
  body.appendChild(ghRow);
  const notes = noteList(s.notes);
  if (notes) body.appendChild(notes);
  el.appendChild(body);
  return el;
}

export function createPanel(ctx) {
  let root = null;
  let el = {};
  let active = false;
  let timer = null;
  let data = null;
  let fetchError = null;
  let lastFetchAt = 0;
  let lastOverall = "";

  function build() {
    ensureStyle("/plugins/monitor/panel.css");
    root = ui.h("div", { class: "view mon-panel" });
    const head = ui.h("header", { class: "view-head mon-head" });
    const copy = ui.h("div", { class: "mon-head-copy" });
    copy.appendChild(ui.h("p", { class: "kicker", text: "Live health" }));
    copy.appendChild(ui.h("h1", { id: "monitor-title", text: "Monitor" }));
    copy.appendChild(ui.h("p", {
      class: "panel-lead",
      text: "Services, server load, agents, records and live surfaces for the dashboard, from read-only local sources. Unavailable data is shown as unavailable, never guessed.",
    }));
    head.appendChild(copy);
    const side = ui.h("div", { class: "mon-head-side" });
    el.chip = ui.h("span", { class: "mon-status-chip", dataset: { state: "neutral" } });
    el.chipGlyph = ui.h("span", { class: "mon-chip-glyph", attrs: { "aria-hidden": "true" } });
    el.chipText = ui.h("span");
    el.chip.append(el.chipGlyph, el.chipText);
    side.appendChild(el.chip);
    head.appendChild(side);
    root.appendChild(head);

    el.meta = ui.h("p", { class: "mon-meta" });
    root.appendChild(el.meta);

    el.errorBanner = ui.h("div", { class: "banner banner-error mon-banner", attrs: { role: "alert" }, hidden: true });
    el.warnBanner = ui.h("div", { class: "banner banner-warn mon-banner", hidden: true });
    root.append(el.errorBanner, el.warnBanner);

    el.loading = ui.h("div", { class: "mon-loading" });
    el.loading.appendChild(ui.skeleton(5, true));
    el.loading.appendChild(ui.h("p", { class: "sr-only", attrs: { role: "status" }, text: "Loading monitor…" }));
    root.appendChild(el.loading);

    el.content = ui.h("div", { class: "mon-content", hidden: true });
    root.appendChild(el.content);
  }

  function renderBanners(payload) {
    ui.clear(el.errorBanner);
    ui.clear(el.warnBanner);
    el.errorBanner.hidden = true;
    el.warnBanner.hidden = true;
    if (fetchError) {
      el.errorBanner.hidden = false;
      el.errorBanner.appendChild(ui.h("strong", { text: "Could not refresh the monitor." }));
      el.errorBanner.appendChild(ui.h("span", {
        text: " " + fetchError + (payload && payload.last_updated ? " — showing the last loaded snapshot." : "."),
      }));
    }
    if (!payload) return;
    if (payload.stale) {
      el.warnBanner.hidden = false;
      el.warnBanner.appendChild(ui.h("strong", { text: "Showing the last known snapshot" }));
      el.warnBanner.appendChild(ui.h("span", {
        text: (payload.last_updated ? " from " + M.fmtDateTime(payload.last_updated) : "") +
          (payload.error ? " — live collection failed: " + payload.error : "") + ".",
      }));
    } else if (payload.available === false && payload.error) {
      el.errorBanner.hidden = false;
      el.errorBanner.appendChild(ui.h("strong", { text: "Monitor collection failed." }));
      el.errorBanner.appendChild(ui.h("span", { text: " " + payload.error }));
    }
  }

  function renderMeta(payload) {
    ui.clear(el.meta);
    const bits = [];
    if (payload && payload.last_updated) bits.push("Collected " + M.fmtClock(payload.last_updated));
    if (payload && payload.generated_at && payload.generated_at !== payload.last_updated) bits.push("checked " + M.fmtClock(payload.generated_at));
    if (payload && payload.stale) bits.push("last known snapshot");
    if (!bits.length) bits.push("Waiting for first collection");
    bits.forEach((text, index) => {
      if (index) el.meta.appendChild(ui.h("span", { class: "mon-meta-sep", attrs: { "aria-hidden": "true" }, text: "·" }));
      el.meta.appendChild(ui.h("span", { text }));
    });
  }

  function announceIfChanged(state, stale) {
    if (!state || state === lastOverall) return;
    const first = lastOverall === "";
    lastOverall = state;
    if (first) return;
    ctx.announce("Monitor: " + M.overallMeta(state).label + (stale ? " (last known snapshot)." : "."));
  }

  function render() {
    const payload = data || {};
    const sections = payload.sections && typeof payload.sections === "object" ? payload.sections : {};
    const stale = payload.stale === true;
    const overall = M.overallState(payload);
    const meta = M.overallMeta(overall);
    el.chip.dataset.state = meta.tone;
    el.chipGlyph.textContent = meta.glyph;
    el.chipText.textContent = stale && payload.available === false ? meta.label + " · last known" : meta.label;
    renderMeta(payload);
    renderBanners(payload);
    el.loading.hidden = true;
    el.content.hidden = false;
    ui.clear(el.content);

    if (!Object.keys(sections).length) {
      el.content.appendChild(ui.errorState({
        title: "Monitor data unavailable",
        text: payload.error || "The monitor returned no sections.",
        retryLabel: "Try again",
        onRetry: () => load({ force: true }),
      }));
      return;
    }

    const overview = ui.h("div", { class: "mon-overview" });
    M.statusList(payload).forEach(({ key, status, section }) => {
      const tile = ui.h("section", { class: "mon-tile", dataset: { section: key } });
      const top = ui.h("div", { class: "mon-tile-top" });
      top.appendChild(ui.h("h2", { class: "mon-tile-title", text: SECTION_TITLES[key] || key }));
      top.appendChild(stateChip(status));
      tile.appendChild(top);
      tile.appendChild(ui.h("p", { class: "mon-tile-sum", text: sectionSummary(key, section) }));
      overview.appendChild(tile);
    });
    el.content.appendChild(overview);

    const history = Array.isArray(payload.history) ? payload.history : [];
    el.content.appendChild(buildServicesCard(sections.services));
    el.content.appendChild(buildServerCard(sections.server, history));
    el.content.appendChild(buildAgentsCard(sections.agents, history));
    el.content.appendChild(buildRecordsCard(sections.records));
    el.content.appendChild(buildSurfacesCard(sections.surfaces));

    if (typeof ctx.setAsOf === "function") ctx.setAsOf(payload.last_updated || payload.generated_at || null);
    announceIfChanged(overall, stale);
  }

  function clearTimer() {
    if (timer) {
      window.clearTimeout(timer);
      timer = null;
    }
  }

  function schedule(delay) {
    clearTimer();
    if (!active) return;
    timer = window.setTimeout(() => {
      timer = null;
      if (!active || document.hidden) return;
      load({ silent: true });
    }, typeof delay === "number" ? delay : POLL_MS);
  }

  async function load(opts) {
    const options = opts || {};
    try {
      const res = await ui.api.get("/api/plugins/monitor" + (options.force ? "?refresh=1" : ""));
      data = res || {};
      fetchError = null;
      lastFetchAt = Date.now();
      render();
    } catch (err) {
      fetchError = (err && err.message) || "Request failed";
      if (data) render();
      else {
        el.loading.hidden = true;
        el.content.hidden = false;
        ui.clear(el.content);
        el.content.appendChild(ui.errorState({
          title: "Couldn't load the monitor",
          text: fetchError,
          retryLabel: "Try again",
          onRetry: () => load({ force: true }),
        }));
        lastOverall = "";
      }
    }
    schedule();
  }

  return {
    async mount(container) {
      build();
      container.appendChild(root);
      active = true;
      el.visibilityHandler = () => {
        if (document.hidden) { clearTimer(); return; }
        if (!active) return;
        if (!lastFetchAt || Date.now() - lastFetchAt > POLL_MS) load({ silent: true });
        else schedule();
      };
      document.addEventListener("visibilitychange", el.visibilityHandler);
      await load({ force: false });
    },
    onShow() {
      active = true;
      if (!data || Date.now() - lastFetchAt > POLL_MS) load({ silent: true });
      else schedule();
    },
    onHide() {
      active = false;
      clearTimer();
    },
    async onRefresh() {
      await load({ force: true });
    },
    unmount() {
      active = false;
      clearTimer();
      if (el.visibilityHandler) {
        document.removeEventListener("visibilitychange", el.visibilityHandler);
        el.visibilityHandler = null;
      }
    },
  };
}
