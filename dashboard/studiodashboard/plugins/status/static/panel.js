/* Studio status plugin panel — presence, Checks, Your move, In flight, Open PRs & CI, Signals.
 * Data: GET /api/plugins/status/status (+ /api/plugins/decisions when the decisions plugin is enabled). */
import * as ui from "/ui.js";
import { createYourMove, renderReadOnlyYourMove } from "/yourmove.js";

const C = window.StudioCore;
const POLL_MS = 60000;

function presenceSvg() {
  const svg = ui.svgEl("svg", { class: "flame", viewBox: "0 0 140 150", role: "presentation", focusable: "false", "aria-hidden": "true" });
  svg.appendChild(ui.svgEl("circle", { class: "halo", cx: 70, cy: 78, r: 46 }));
  svg.appendChild(ui.svgEl("circle", { class: "halo-ring", cx: 70, cy: 78, r: 54 }));
  const g = ui.svgEl("g", { class: "flame-shape" });
  g.appendChild(ui.svgEl("path", { class: "flame-outer", d: "M70 24c16 22 31 40 25 64-4 17-14 28-25 28s-21-11-25-28c-6-24 9-42 25-64z" }));
  g.appendChild(ui.svgEl("path", { class: "flame-mid", d: "M70 52c9 14 17 25 14 40-3 11-8 17-14 17s-11-6-14-17c-3-15 5-26 14-40z" }));
  g.appendChild(ui.svgEl("path", { class: "flame-core", d: "M70 76c5 8 8 14 6 21-1 6-3 9-6 9s-5-3-6-9c-2-7 1-13 6-21z" }));
  svg.appendChild(g);
  return svg;
}

export function createPanel(ctx) {
  let root = null;
  let el = {};
  let active = false;
  let timer = null;
  let data = null;
  let fetchError = null;
  let lastFetchAt = 0;
  let prevSnap = null;
  let lastPresenceKey = null;
  let movesMode = null;
  let movesReadonlySig = null;
  let movesController = null;
  let inflightLimit = 5;
  let flashTimer = null;

  function build() {
    root = ui.h("div", { class: "view status-panel" });

    // --- presence -------------------------------------------------------
    const presence = ui.h("section", { class: "presence", id: "presence", dataset: { presence: "loading" }, attrs: { "aria-labelledby": "presence-title" } });
    presence.appendChild(ui.h("div", { class: "presence-glow", attrs: { "aria-hidden": "true" } }));
    const slot = ui.h("div", { class: "presence-slot", dataset: { slot: "avatar" } });
    slot.appendChild(presenceSvg());
    const badge = ui.h("span", { class: "presence-badge", attrs: { "aria-hidden": "true" } });
    badge.appendChild(ui.icon("check", 18));
    slot.appendChild(badge);
    presence.appendChild(slot);
    const copy = ui.h("div", { class: "presence-copy" });
    copy.appendChild(ui.h("p", { class: "kicker", text: "Studio status" }));
    el.presenceTitle = ui.h("h1", { id: "presence-title", class: "presence-state", text: "Reading status…" });
    el.presenceSentence = ui.h("p", { class: "presence-sentence", text: "Checking what Studio is doing." });
    el.presenceChecks = ui.h("p", { class: "presence-checks", hidden: true });
    el.presenceMeta = ui.h("p", { class: "presence-meta" });
    copy.appendChild(el.presenceTitle);
    copy.appendChild(el.presenceSentence);
    copy.appendChild(el.presenceChecks);
    copy.appendChild(el.presenceMeta);
    presence.appendChild(copy);
    el.presence = presence;
    root.appendChild(presence);

    el.errorBanner = ui.h("div", { class: "banner banner-error", role: "alert", hidden: true });
    el.staleBanner = ui.h("div", { class: "banner banner-warn", hidden: true });
    root.appendChild(el.errorBanner);
    root.appendChild(el.staleBanner);

    el.loading = ui.skeleton(4, true);
    root.appendChild(el.loading);

    el.content = ui.h("div", { class: "status-content", hidden: true });

    // --- checks strip ---------------------------------------------------
    const checks = ui.h("section", { class: "section checks", attrs: { "aria-labelledby": "checks-title" } });
    const checksHead = ui.h("div", { class: "checks-head" });
    checksHead.appendChild(ui.h("h2", { id: "checks-title", text: "Checks" }));
    el.checksAside = ui.h("span", { class: "section-aside" });
    checksHead.appendChild(el.checksAside);
    checks.appendChild(checksHead);
    el.checksRepos = ui.h("div", { class: "checks-repos" });
    el.checksPrs = ui.h("ul", { class: "checks-prs", attrs: { "aria-label": "Open PR check status" } });
    el.checksEmpty = ui.h("p", { class: "checks-empty", hidden: true });
    checks.appendChild(el.checksRepos);
    checks.appendChild(el.checksPrs);
    checks.appendChild(el.checksEmpty);
    el.content.appendChild(checks);

    // --- Your move host (decisions plugin or read-only ledger fallback) --
    el.movesHost = ui.h("div", { class: "moves-host" });
    el.content.appendChild(el.movesHost);

    // --- in flight ------------------------------------------------------
    const inflight = ui.h("section", { class: "section", attrs: { "aria-labelledby": "inflight-title" } });
    el.inflightAside = ui.h("span", { class: "section-aside" });
    inflight.appendChild(ui.sectionHead("In flight", el.inflightAside, "inflight-title"));
    el.inflightList = ui.h("div", { class: "flight-list" });
    el.inflightEmpty = ui.h("div", { class: "empty-state", hidden: true });
    el.inflightMore = ui.button({ label: "Show all", kind: "ghost" });
    el.inflightMore.hidden = true;
    inflight.appendChild(el.inflightList);
    inflight.appendChild(el.inflightEmpty);
    inflight.appendChild(el.inflightMore);
    el.content.appendChild(inflight);

    // --- Open PRs & CI ---------------------------------------------------
    const prs = ui.h("section", { class: "section", attrs: { "aria-labelledby": "prs-title" } });
    el.prsAside = ui.h("span", { class: "section-aside" });
    prs.appendChild(ui.sectionHead("Open PRs & CI", el.prsAside, "prs-title"));
    el.prsGroups = ui.h("div", { class: "prs-groups" });
    prs.appendChild(el.prsGroups);
    el.content.appendChild(prs);

    // --- Signals ---------------------------------------------------------
    const signals = ui.h("section", { class: "section", attrs: { "aria-labelledby": "signals-title" } });
    signals.appendChild(ui.sectionHead("Signals", null, "signals-title"));
    const grid = ui.h("div", { class: "signals-grid" });
    const mkSignal = (title, id) => {
      const card = ui.h("article", { class: "signal-card", attrs: { "aria-labelledby": id } });
      card.appendChild(ui.h("h3", { id, text: title }));
      const body = ui.h("div", { class: "signal-body" });
      card.appendChild(body);
      return { card, body };
    };
    const sigRelease = mkSignal("Releases & appcast", "sig-release-title");
    el.releaseBody = sigRelease.body;
    const sigDeploy = mkSignal("Deploy", "sig-deploy-title");
    el.deployBody = sigDeploy.body;
    const sigDisk = mkSignal("Disk", "sig-disk-title");
    el.diskBody = sigDisk.body;
    grid.appendChild(sigRelease.card);
    grid.appendChild(sigDeploy.card);
    grid.appendChild(sigDisk.card);
    signals.appendChild(grid);
    el.content.appendChild(signals);

    root.appendChild(el.content);

    el.inflightMore.addEventListener("click", () => {
      if (!data) return;
      inflightLimit = Math.max(1, (data.ledger && data.ledger.active_tasks ? data.ledger.active_tasks.length : 0));
      renderInflight(data);
    });
  }

  function setPresenceChecks(info) {
    ui.clear(el.presenceChecks);
    if (!info.checksLine) {
      el.presenceChecks.hidden = true;
      el.presenceChecks.removeAttribute("data-tone");
      return;
    }
    el.presenceChecks.hidden = false;
    el.presenceChecks.dataset.tone = info.checksTone || "neutral";
    const glyph = info.checksTone === "good" ? "check" : info.checksTone === "amber" ? "dots" : info.checksTone === "bad" ? "cross" : "dash";
    el.presenceChecks.appendChild(ui.glyphIcon(glyph, 15));
    el.presenceChecks.appendChild(ui.h("span", { text: info.checksLine }));
  }

  function applyPresence(status) {
    const info = C.derivePresence(status, null);
    el.presence.dataset.presence = info.state;
    el.presenceTitle.textContent = info.heading;
    el.presenceSentence.textContent = info.sentence;
    el.presenceMeta.textContent = info.meta || "";
    setPresenceChecks(info);
    return info;
  }

  function flashPresence() {
    if (!el.presence || el.presence.dataset.presence === "green") return;
    el.presence.classList.remove("is-flaring");
    void el.presence.offsetWidth;
    el.presence.classList.add("is-flaring");
    if (flashTimer) window.clearTimeout(flashTimer);
    flashTimer = window.setTimeout(() => { if (el.presence) el.presence.classList.remove("is-flaring"); }, 1800);
  }

  function renderChecks(dataObj) {
    const summary = C.summarizeChecks(dataObj);
    ui.clear(el.checksAside);
    const tone = summary.tone === "good" ? "good" : summary.tone === "bad" ? "bad" : summary.tone === "amber" ? "amber" : "neutral";
    const pill = ui.h("span", { class: "chip chip-" + tone });
    pill.appendChild(ui.glyphIcon(summary.glyph, 14));
    pill.appendChild(document.createTextNode(summary.line));
    el.checksAside.appendChild(pill);

    ui.clear(el.checksRepos);
    summary.repos.forEach((repo) => {
      const cls = "checks-repo" + (repo.fail ? " is-bad" : !repo.available ? " is-unavailable" : "");
      const span = ui.h("span", { class: cls });
      span.appendChild(ui.h("strong", { text: repo.label.toLowerCase() }));
      span.appendChild(document.createTextNode(": " + repo.summary));
      el.checksRepos.appendChild(span);
    });

    ui.clear(el.checksPrs);
    const allPrs = [];
    summary.repos.forEach((repo) => repo.prs.forEach((pr) => allPrs.push(pr)));
    allPrs.forEach((pr) => {
      const li = ui.h("li");
      const href = ui.safeHref(pr.url);
      const chipEl = href
        ? ui.h("a", { class: "check-chip", dataset: { tone: pr.tone }, href, target: "_blank", rel: "noopener", attrs: { title: pr.title } })
        : ui.h("span", { class: "check-chip", dataset: { tone: pr.tone }, attrs: { title: pr.title } });
      const ic = ui.h("span", { class: "check-icon" });
      ic.appendChild(ui.glyphIcon(pr.glyph, 14));
      chipEl.appendChild(ic);
      chipEl.appendChild(ui.h("span", { class: "check-name", text: pr.text }));
      chipEl.appendChild(ui.h("span", { class: "check-state", text: pr.stateText }));
      li.appendChild(chipEl);
      el.checksPrs.appendChild(li);
    });
    if (!allPrs.length) {
      el.checksPrs.hidden = true;
      el.checksEmpty.hidden = false;
      el.checksEmpty.textContent = "No open PRs to check right now.";
    } else {
      el.checksPrs.hidden = false;
      el.checksEmpty.hidden = true;
    }
  }

  function syncMoves(force) {
    const wantApi = ctx.pluginEnabled("decisions");
    const mode = wantApi ? "api" : "readonly";
    if (movesMode === mode && !force) {
      if (mode === "api" && movesController) {
        movesController.refresh();
      } else if (mode === "readonly") {
        // Re-render read-only cards whenever the ledger's Waiting-on-owner table changes.
        const sig = C.movesSignature(data ? data.ledger : null);
        if (sig !== movesReadonlySig) {
          movesReadonlySig = sig;
          ui.clear(el.movesHost);
          renderReadOnlyYourMove(el.movesHost, (data && data.ledger) || {});
        }
      }
      return;
    }
    if (movesController) {
      movesController.destroy();
      movesController = null;
    }
    ui.clear(el.movesHost);
    movesMode = mode;
    movesReadonlySig = null;
    if (mode === "api") {
      movesController = createYourMove(ctx);
      movesController.start(el.movesHost);
    } else if (data) {
      movesReadonlySig = C.movesSignature(data.ledger);
      renderReadOnlyYourMove(el.movesHost, data.ledger || {});
    }
  }

  function renderInflight(dataObj) {
    ui.clear(el.inflightList);
    el.inflightMore.hidden = true;
    const ledger = (dataObj && dataObj.ledger) || {};
    if (ledger.status !== "ok") {
      el.inflightAside.textContent = "unavailable";
      el.inflightList.hidden = true;
      el.inflightEmpty.hidden = false;
      el.inflightEmpty.className = "empty-state error-state";
      ui.clear(el.inflightEmpty);
      el.inflightEmpty.appendChild(ui.h("span", { class: "empty-title", text: "Active tasks unavailable" }));
      el.inflightEmpty.appendChild(ui.h("span", { text: ledger.error || "ledger unavailable" }));
      return;
    }
    const tasks = Array.isArray(ledger.active_tasks) ? ledger.active_tasks : [];
    el.inflightAside.textContent = tasks.length + " active";
    if (!tasks.length) {
      el.inflightList.hidden = true;
      el.inflightEmpty.hidden = false;
      el.inflightEmpty.className = "empty-state";
      ui.clear(el.inflightEmpty);
      el.inflightEmpty.appendChild(ui.h("span", { class: "empty-title", text: "No tasks in flight." }));
      el.inflightEmpty.appendChild(ui.h("span", { text: "The ledger's Active table is empty." }));
      return;
    }
    el.inflightList.hidden = false;
    el.inflightEmpty.hidden = true;
    tasks.slice(0, inflightLimit).forEach((task) => {
      const card = ui.h("article", { class: "flight" });
      const head = ui.h("div", { class: "flight-head" });
      head.appendChild(ui.h("span", { class: "flight-id", text: task.id || "task" }));
      if (task.owner) head.appendChild(ui.chip(task.owner));
      card.appendChild(head);
      card.appendChild(ui.h("div", { class: "flight-title", text: task.task || "(no title)" }));
      const metaBits = [task.projects, task.status].filter(Boolean).join(" · ");
      if (metaBits) card.appendChild(ui.h("div", { class: "flight-meta", text: metaBits }));
      if (task.next_step) card.appendChild(ui.h("div", { class: "flight-next", text: "Next: " + task.next_step }));
      el.inflightList.appendChild(card);
    });
    if (tasks.length > inflightLimit) {
      el.inflightMore.hidden = false;
      el.inflightMore.textContent = "Show all " + tasks.length + " tasks";
    }
  }

  function renderPrs(dataObj) {
    ui.clear(el.prsGroups);
    const projects = Array.isArray(dataObj && dataObj.projects) ? dataObj.projects : [];
    const count = C.openPrCount(dataObj);
    el.prsAside.textContent = count === null ? "unavailable" : count + " open";
    if (!projects.length) {
      el.prsGroups.appendChild(ui.notice(dataObj && dataObj.projects_status === "not_configured"
        ? "No managed GitHub repos in registry/projects.json."
        : "No managed projects to show."));
      return;
    }
    projects.forEach((repo) => {
      const label = repo.name || repo.id || repo.repo || "Project";
      const repoName = repo.repo || label;
      const group = ui.h("section", { class: "repo-group", attrs: { "aria-label": label + " open PRs" } });
      const head = ui.h("div", { class: "repo-head" });
      head.appendChild(ui.h("h3", { class: "repo-name", text: label + " · " + repoName }));
      let relText = "";
      if (repo.latest_release && repo.latest_release.tag) {
        relText = "latest release " + repo.latest_release.tag + (repo.latest_release.published_at ? " · " + C.fmtShortDate(repo.latest_release.published_at) : "");
      } else if (repo.status === "unavailable" || repo.status === "partial") {
        relText = "release unavailable";
      } else if (repo.status === "ok") {
        relText = "no GitHub releases";
      }
      if (relText) head.appendChild(ui.h("span", { class: "repo-rel", text: relText }));
      group.appendChild(head);
      if (!Array.isArray(repo.open_prs)) {
        group.appendChild(ui.notice("Open PRs unavailable" + (repo.error ? " — " + repo.error : " for " + repoName + "."), true));
        el.prsGroups.appendChild(group);
        return;
      }
      if (repo.error) group.appendChild(ui.notice(repo.error, true));
      if (!repo.open_prs.length) {
        group.appendChild(ui.notice("No open PRs."));
        el.prsGroups.appendChild(group);
        return;
      }
      repo.open_prs.forEach((pr) => {
        const ci = pr.ci || {};
        const ciState = ci.state || "none";
        const item = ui.h("article", { class: "pr-item", dataset: { ci: ciState } });
        const title = ui.h("div", { class: "pr-title" });
        const href = ui.safeHref(pr.url);
        const a = ui.h("a", href ? { href, target: "_blank", rel: "noopener" } : { href: "#" });
        a.appendChild(ui.h("span", { class: "pr-num", text: "#" + pr.number }));
        a.appendChild(document.createTextNode(pr.title || ""));
        title.appendChild(a);
        if (pr.draft) {
          title.appendChild(document.createTextNode(" "));
          title.appendChild(ui.chip("draft"));
        }
        item.appendChild(title);
        const meta = ["by " + (pr.author || "unknown")];
        if (pr.head_ref) meta.push(pr.head_ref);
        if (pr.updated_at) meta.push("updated " + C.fmtRel(pr.updated_at));
        item.appendChild(ui.h("div", { class: "pr-meta", text: meta.join(" · ") }));
        const ciRow = ui.h("div", { class: "pr-ci" });
        const tone = ciState === "fail" ? "bad" : ciState === "pass" ? "good" : ciState === "pending" ? "amber" : "neutral";
        const counts = ci.counts || {};
        const bits = [];
        if (counts.pass) bits.push(counts.pass + " pass");
        if (counts.fail) bits.push(counts.fail + " fail");
        if (counts.pending) bits.push(counts.pending + " pending");
        const checks = Array.isArray(ci.checks) ? ci.checks : [];
        const ciChip = ui.chip("CI " + ciState + (bits.length ? " · " + bits.join(", ") : ""), tone);
        if (checks.length) ciChip.setAttribute("title", checks.map((c) => (c.name || "check") + ": " + (c.state || "?")).join("\n"));
        ciRow.appendChild(ciChip);
        if (checks.length) {
          const failing = checks.filter((c) => c.state === "fail").map((c) => c.name);
          if (failing.length) ciRow.appendChild(ui.h("span", { class: "pr-meta", text: "failing: " + failing.join(", ") }));
        }
        item.appendChild(ciRow);
        group.appendChild(item);
      });
      el.prsGroups.appendChild(group);
    });
  }

  function renderSignals(dataObj) {
    const projects = Array.isArray(dataObj && dataObj.projects) ? dataObj.projects : [];
    const appcast = (dataObj && dataObj.appcast) || {};
    ui.clear(el.releaseBody);
    const pairs = [];
    if (!projects.length) pairs.push(["Releases", "no managed projects"]);
    projects.forEach((project) => {
      const label = (project.name || project.id || project.repo || "Project") + " release";
      if (project.latest_release && project.latest_release.tag) {
        pairs.push([label, project.latest_release.tag + (project.latest_release.prerelease ? " (pre-release)" : "") + (project.latest_release.published_at ? " · " + C.fmtShortDate(project.latest_release.published_at) : "")]);
      } else {
        pairs.push([label, project.status === "ok" ? "no GitHub releases" : "unavailable"]);
      }
    });
    if (appcast.status === "ok" && appcast.data) {
      pairs.push(["Live appcast", appcast.data.version + " (build " + appcast.data.build + ")"]);
      pairs.push(["Appcast published", C.fmtDate(appcast.data.pub_date)]);
      if (appcast.data.enclosure_length) pairs.push(["Package", C.fmtBytes(appcast.data.enclosure_length) + (appcast.data.signed ? " · signed" : " · unsigned")]);
      if (appcast.data.min_system) pairs.push(["Min system", appcast.data.min_system]);
    } else if (appcast.status === "not_configured") {
      pairs.push(["Live appcast", "not configured (STUDIO_APPCAST_URL)"]);
    } else {
      pairs.push(["Live appcast", "unavailable" + (appcast.error ? " — " + appcast.error : "")]);
    }
    el.releaseBody.appendChild(ui.kvList(pairs));

    ui.clear(el.deployBody);
    const deploy = (dataObj && dataObj.deploy) || {};
    if (deploy.status === "not_configured") {
      el.deployBody.appendChild(ui.notice("Not configured (STUDIO_DEPLOY_REPO / STUDIO_DEPLOY_WORKFLOW)."));
    } else if (deploy.status !== "ok" || !deploy.run) {
      el.deployBody.appendChild(ui.notice("No deploy run available" + (deploy.error ? " — " + deploy.error : "."), true));
    } else {
      const run = deploy.run;
      const conclusion = (run.conclusion || run.status || "unknown").toLowerCase();
      const tone = conclusion === "success" ? "good" : /fail|error|timeout|cancel/.test(conclusion) ? "bad" : "amber";
      const row = ui.h("div", { class: "pr-ci" });
      row.appendChild(ui.chip(conclusion, tone));
      row.appendChild(ui.h("span", { class: "pr-meta", text: (run.head_branch || "—") + " · " + (run.event || "—") }));
      el.deployBody.appendChild(row);
      el.deployBody.appendChild(ui.h("div", { class: "pr-title", text: run.display_title || run.name || "deploy" }));
      el.deployBody.appendChild(ui.kvList([
        ["Workflow", run.name || "—"],
        ["Finished", C.fmtTime(run.updated_at)],
        ["Commit", ui.link(run.url || "", (run.head_sha || "").slice(0, 7) || "—")],
      ]));
    }

    ui.clear(el.diskBody);
    const disk = (dataObj && dataObj.disk) || {};
    if (disk.status === "unavailable") {
      el.diskBody.appendChild(ui.notice("Disk usage unavailable" + (disk.error ? " — " + disk.error : "."), true));
    } else {
      [["Root (/)", disk.root], ["Temp (/tmp)", disk.tmp]].forEach(([name, info]) => {
        const row = ui.h("div", { class: "disk-row" });
        const label = ui.h("div", { class: "disk-label" });
        label.appendChild(ui.h("span", { class: "disk-name", text: name }));
        if (info && info.used_percent !== undefined && info.used_percent !== null) label.appendChild(ui.h("span", { class: "disk-val", text: info.used_percent + "%" }));
        row.appendChild(label);
        if (info && info.used_percent !== undefined && info.used_percent !== null) {
          const pct = Math.min(100, Math.max(0, Number(info.used_percent)));
          const level = pct >= 85 ? "bad" : pct >= 70 ? "warn" : "ok";
          const bar = ui.svgEl("svg", { class: "disk-bar", viewBox: "0 0 100 8", preserveAspectRatio: "none", role: "img", "aria-label": name + " " + info.used_percent + "% used" });
          bar.appendChild(ui.svgEl("rect", { class: "disk-bg", x: 0, y: 0, width: 100, height: 8, rx: 4 }));
          bar.appendChild(ui.svgEl("rect", { class: "disk-fill", "data-level": level, x: 0, y: 0, width: Math.max(pct, 0.8), height: 8, rx: 4 }));
          row.appendChild(bar);
          const subBits = [];
          if (info.used_gb !== undefined && info.total_gb !== undefined) subBits.push(info.used_gb + " / " + info.total_gb + " GB used");
          if (info.free_gb !== undefined) subBits.push(info.free_gb + " GB free");
          if (subBits.length) row.appendChild(ui.h("div", { class: "disk-sub", text: subBits.join(" · ") }));
        } else {
          row.appendChild(ui.notice((info && info.error) || "unavailable", true));
        }
        el.diskBody.appendChild(row);
      });
    }
  }

  function renderBanners(dataObj) {
    el.errorBanner.hidden = true;
    if (fetchError) {
      el.errorBanner.hidden = false;
      el.errorBanner.textContent = "Could not load Studio status: " + fetchError + (dataObj ? " — showing the last loaded data." : "");
    }
    if (dataObj && dataObj.cache && dataObj.cache.stale) {
      el.staleBanner.hidden = false;
      el.staleBanner.textContent = "Showing cached data from " + C.fmtTime(dataObj.generated_at) + (dataObj.cache.refresh_error ? " — refresh failed: " + dataObj.cache.refresh_error : "");
    } else {
      el.staleBanner.hidden = true;
    }
  }

  function render(dataObj) {
    el.loading.hidden = true;
    renderBanners(dataObj);
    if (!dataObj) {
      el.content.hidden = true;
      applyPresence(null);
      applyPresence({ status: "unavailable", error: fetchError || "no response" });
      return;
    }
    const presence = applyPresence(dataObj);
    const presenceKey = presence.state + "|" + presence.heading + "|" + (presence.checksLine || "");
    if (lastPresenceKey !== null && presenceKey !== lastPresenceKey) {
      let message = "Studio status: " + presence.heading + ". " + presence.sentence;
      if (presence.checksLine) message += " " + presence.checksLine + ".";
      ctx.announce(message);
    }
    lastPresenceKey = presenceKey;

    if (dataObj.status === "unavailable") {
      el.content.hidden = true;
      el.errorBanner.hidden = false;
      el.errorBanner.textContent = "Studio status unavailable: " + (dataObj.error || "unknown error");
      return;
    }
    el.content.hidden = false;
    ctx.setAsOf(dataObj.generated_at);
    renderChecks(dataObj);
    renderInflight(dataObj);
    renderPrs(dataObj);
    renderSignals(dataObj);
    syncMoves(false);
    // Release moment: flare (never for green) + announce.
    const moment = C.detectMoments(prevSnap, { status: dataObj, stats: {} });
    prevSnap = { status: dataObj, stats: {} };
    if (!moment.firstLoad && moment.newRelease) {
      flashPresence();
      ctx.announce("New release " + moment.newRelease + " is live.");
    }
  }

  async function load(opts = {}) {
    try {
      const next = await ui.api.get("/api/plugins/status/status");
      data = next;
      fetchError = null;
      lastFetchAt = Date.now();
      render(data);
    } catch (err) {
      const msg = (err && err.message) || "Request failed";
      const firstFail = !fetchError;
      fetchError = msg;
      if (data) {
        // Keep the last good view but surface the failed refresh (banner + one toast on transition).
        renderBanners(data);
        if (firstFail) {
          ctx.toast("Could not refresh Studio status — showing the last loaded data.", "amber", 4200);
          ctx.announce("Studio status refresh failed — showing the last loaded data.");
        }
      } else if (!opts.silent) {
        render(null);
      } else {
        renderBanners(null);
      }
    }
  }

  function schedule() {
    if (timer) window.clearTimeout(timer);
    if (!active) return;
    timer = window.setTimeout(async () => {
      if (document.hidden) { schedule(); return; }
      await load({ silent: true });
      if (movesController && movesMode === "api") movesController.refresh();
      schedule();
    }, POLL_MS);
  }

  return {
    async mount(container) {
      build();
      container.appendChild(root);
      applyPresence(null);
      await load();
      active = true;
      schedule();
    },
    onShow() {
      active = true;
      schedule();
      if (movesController && movesMode === "api") movesController.onShow();
      if (Date.now() - lastFetchAt > POLL_MS) load({ silent: true });
    },
    onHide() {
      active = false;
      if (timer) { window.clearTimeout(timer); timer = null; }
      if (movesController) movesController.onHide();
    },
    async onRefresh(payload) {
      if (payload && payload.status) {
        data = payload.status;
        fetchError = null;
        lastFetchAt = Date.now();
        render(data);
      } else {
        await load();
      }
      if (movesController && movesMode === "api") await movesController.refresh();
    },
    async refresh() {
      await load();
    },
    unmount() {
      active = false;
      if (timer) window.clearTimeout(timer);
      if (flashTimer) window.clearTimeout(flashTimer);
      if (movesController) movesController.destroy();
    },
  };
}
