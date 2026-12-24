/* Studio actions plugin panel — radar sweep (async job), sitrep (bounded text), retry failed CI (confirm), recent audit.
 * Every action is PIN-gated, argv-only on the server and audited; errors/timeouts are shown honestly. */
import * as ui from "/ui.js";
import { ensureStyle } from "/ui.js";

const C = window.StudioCore;
const JOB_POLL_MS = 1500;

export function createPanel(ctx) {
  let root = null;
  let el = {};
  let active = false;
  let destroyed = false;
  let jobTimer = null;
  let auditLoading = false;

  const st = {
    radar: { busy: false, jobId: null, job: null, error: null, requestError: null },
    sitrep: { busy: false, result: null, error: null, partialText: null, truncated: false },
    retry: { busy: false, repo: "", runId: "", error: null, fieldError: "", result: null }, allowedRepos: [],
    audit: { entries: [], error: null, loadedAt: null },
  };

  function build() {
    ensureStyle("/plugins/actions/panel.css");
    root = ui.h("div", { class: "view actions-panel" });
    const headActions = ui.h("div", { class: "action-head-chips" });
    const gateChip = ui.chip("PIN-gated · audited", "neutral");
    gateChip.prepend(ui.icon("lock", 13));
    headActions.appendChild(gateChip);
    root.appendChild(ui.panelHead({
      kicker: "Control plane",
      title: ctx.plugin.name || "Studio actions",
      lead: ctx.plugin.description || "Run a radar sweep, generate a sitrep, or retry failed CI on an allowlisted repository.",
      actions: headActions,
      id: "actions-title",
    }));

    const grid = ui.h("div", { class: "actions-grid" });

    // --- radar sweep ------------------------------------------------------
    const radarCard = actionCard("Radar sweep", "Runs node scripts/github-radar.mjs --json in the Studio folder, then refreshes the status cache.");
    el.radarBtn = ui.button({ label: "Run radar sweep", kind: "primary", iconName: "pulse", onClick: runRadar });
    el.radarStatus = ui.h("div", { class: "action-result", attrs: { "aria-live": "polite" } });
    radarCard.body.appendChild(el.radarBtn);
    radarCard.body.appendChild(el.radarStatus);
    grid.appendChild(radarCard.node);

    // --- sitrep -----------------------------------------------------------
    const sitrepCard = actionCard("Sitrep", "Runs node scripts/sitrep.mjs and shows the bounded output (up to 64 KiB).");
    el.sitrepBtn = ui.button({ label: "Run sitrep", kind: "primary", iconName: "gauge", onClick: runSitrep });
    el.sitrepStatus = ui.h("div", { class: "action-result", attrs: { "aria-live": "polite" } });
    sitrepCard.body.appendChild(el.sitrepBtn);
    sitrepCard.body.appendChild(el.sitrepStatus);
    grid.appendChild(sitrepCard.node);

    // --- retry failed CI --------------------------------------------------
    const retryCard = actionCard("Retry failed CI", "Reruns only the failed jobs of a failed workflow run. Allowed repos come from managed projects in registry/projects.json. Reversible GitHub write; Studio is not notified.");
    const retryForm = ui.h("form", { class: "action-form", attrs: { novalidate: true } });
    const repoField = ui.formField({
      id: "retry-repo",
      label: "Repository",
      help: "Allowlisted repositories only.",
      control: ui.selectInput({
        id: "retry-repo",
        options: st.allowedRepos.map((r) => ({ value: r, label: r })),
        value: st.retry.repo,
        onChange: (e) => { st.retry.repo = e.target.value; },
      }),
    });
    const runField = ui.formField({
      id: "retry-run-id",
      label: "Workflow run ID",
      help: "Find it in the failed run's URL: …/actions/runs/<id>. Only failed or timed-out runs can be retried.",
      required: true,
      control: ui.textInput({
        id: "retry-run-id",
        type: "text",
        value: "",
        placeholder: "e.g. 51218603696",
        inputmode: "numeric",
        maxLength: 12,
        onInput: (e) => { st.retry.runId = e.target.value; runField.setError(""); },
      }),
    });
    el.retryRepoField = repoField;
    el.retryRunField = runField;
    el.retryBtn = ui.h("button", { type: "submit", class: "btn-ui btn-tone btn-tone-amber" });
    el.retryBtn.appendChild(ui.icon("refresh", 16));
    el.retryBtn.appendChild(ui.h("span", { text: "Retry failed CI" }));
    retryForm.appendChild(repoField.node);
    retryForm.appendChild(runField.node);
    retryForm.appendChild(el.retryBtn);
    retryForm.addEventListener("submit", (e) => { e.preventDefault(); submitRetry(); });
    el.retryStatus = ui.h("div", { class: "action-result", attrs: { "aria-live": "polite" } });
    retryCard.body.appendChild(retryForm);
    retryCard.body.appendChild(el.retryStatus);
    grid.appendChild(retryCard.node);

    // --- audit ------------------------------------------------------------
    const auditCard = actionCard("Recent audit", "Newest first — every action is appended to the dashboard audit log (redacted, no secrets).");
    auditCard.node.classList.add("action-card-wide");
    el.auditRefresh = ui.button({ label: "Refresh audit", kind: "ghost", iconName: "refresh", onClick: () => loadAudit() });
    el.auditList = ui.h("div", { class: "audit-list", attrs: { "aria-live": "polite" } });
    auditCard.body.appendChild(el.auditRefresh);
    auditCard.body.appendChild(el.auditList);
    grid.appendChild(auditCard.node);

    root.appendChild(grid);
  }

  function actionCard(title, help) {
    const node = ui.h("section", { class: "action-card", attrs: { "aria-labelledby": "action-" + title.toLowerCase().replace(/[^a-z0-9]+/g, "-") } });
    const id = "action-" + title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    node.appendChild(ui.h("h2", { id, text: title }));
    node.appendChild(ui.h("p", { class: "action-help", text: help }));
    const body = ui.h("div", { class: "action-body" });
    node.appendChild(body);
    return { node, body };
  }

  // --- radar sweep ---------------------------------------------------------
  function renderRadar() {
    ui.clear(el.radarStatus);
    el.radarBtn.disabled = st.radar.busy;
    el.radarBtn.querySelector("span").textContent = st.radar.busy ? "Running…" : "Run radar sweep";
    if (st.radar.requestError) {
      el.radarStatus.appendChild(ui.notice(st.radar.requestError, true));
    }
    const job = st.radar.job;
    if (st.radar.busy && !job) {
      el.radarStatus.appendChild(ui.spinner("Starting radar sweep…"));
      return;
    }
    if (!job) return;
    const state = job.state || "queued";
    const top = ui.h("div", { class: "pr-ci" });
    top.appendChild(ui.chip("Job " + C.jobStateLabel(state), state === "done" ? "good" : state === "error" ? "bad" : "amber"));
    top.appendChild(ui.h("span", { class: "pr-meta", text: job.job_id ? "id " + job.job_id : "" }));
    el.radarStatus.appendChild(top);
    if (state === "queued" || state === "running") {
      el.radarStatus.appendChild(ui.spinner(state === "queued" ? "Queued…" : "Sweeping GitHub…"));
      return;
    }
    if (state === "error") {
      el.radarStatus.appendChild(ui.notice("Radar sweep failed: " + (job.error || "unknown error"), true));
      return;
    }
    const result = job.result || {};
    const summary = result.summary || {};
    const ok = summary.status === "ok";
    const row = ui.h("div", { class: "action-result" });
    const head = ui.h("div", { class: "pr-ci" });
    head.appendChild(ui.chip("Sweep " + (summary.status || "done"), ok ? "good" : "amber"));
    if (summary.generated_at) head.appendChild(ui.h("span", { class: "pr-meta", text: "generated " + C.fmtTime(summary.generated_at) }));
    if (result.duration_ms !== undefined) head.appendChild(ui.h("span", { class: "pr-meta", text: result.duration_ms + " ms" }));
    row.appendChild(head);
    row.appendChild(ui.kvList([
      ["Window", summary.since || "—"],
      ["Previous run", summary.previous_run || "—"],
      ["Notifications", summary.notifications !== undefined ? String(summary.notifications) : "—"],
      ["Stale unread", summary.stale_unread_notifications !== undefined ? String(summary.stale_unread_notifications) : "—"],
      ["Errors", summary.error_count !== undefined ? String(summary.error_count) : "—"],
    ]));
    if (Array.isArray(summary.repos) && summary.repos.length) {
      const repos = ui.h("div", { class: "action-repos" });
      summary.repos.forEach((repo) => {
        const line = ui.h("div", { class: "action-repo-row" });
        line.appendChild(ui.h("span", { class: "action-repo-name", text: repo.repo || repo.name || repo.id || "repo" }));
        line.appendChild(ui.h("span", { class: "pr-meta", text: [repo.issues + " issues", repo.issue_comments + " issue comments", repo.review_comments + " review comments", repo.failed_runs + " failed runs"].join(" · ") }));
        repos.appendChild(line);
      });
      row.appendChild(repos);
    }
    if (Array.isArray(summary.errors) && summary.errors.length) {
      const ul = ui.h("ul", { class: "action-errors" });
      summary.errors.slice(0, 6).forEach((e) => {
        ul.appendChild(ui.h("li", { text: (e.source ? e.source + ": " : "") + (e.message || "error") }));
      });
      row.appendChild(ui.h("p", { class: "action-help", text: "Source errors (sweep is partial):" }));
      row.appendChild(ul);
    }
    el.radarStatus.appendChild(row);
    if (ctx.pluginEnabled("activity")) {
      const linkBtn = ui.link(ui.routeHash ? C.routeHash("activity") : "#activity", "View in Activity →", "action-link");
      linkBtn.addEventListener("click", (e) => { e.preventDefault(); ctx.navigate("activity"); });
      el.radarStatus.appendChild(linkBtn);
    }
  }

  async function runRadar() {
    if (st.radar.busy) return;
    st.radar.busy = true;
    st.radar.requestError = null;
    st.radar.job = null;
    st.radar.jobId = null;
    renderRadar();
    try {
      const res = await ui.api.post("/api/plugins/actions/radar-sweep", {});
      st.radar.jobId = res.job_id;
      st.radar.job = { job_id: res.job_id, state: res.state || "queued" };
      renderRadar();
      ctx.announce("Radar sweep started.");
      pollJob();
    } catch (err) {
      st.radar.busy = false;
      st.radar.requestError = C.actionErrorText(err && err.payload ? err.payload : {}, err && err.status ? err.status : 0);
      renderRadar();
      ctx.toast(st.radar.requestError, "bad");
      ctx.announce(st.radar.requestError);
      loadAudit();
    }
  }

  function pollJob() {
    if (jobTimer) { window.clearTimeout(jobTimer); jobTimer = null; }
    if (destroyed || !st.radar.jobId) return;
    jobTimer = window.setTimeout(async () => {
      if (document.hidden || !active) { pollJob(); return; }
      try {
        const job = await ui.api.get("/api/plugins/actions/jobs/" + encodeURIComponent(st.radar.jobId));
        st.radar.job = job;
        if (job.state === "done" || job.state === "error") {
          st.radar.busy = false;
          st.radar.jobId = null;
          renderRadar();
          if (job.state === "done") {
            ctx.toast("Radar sweep finished.", "good");
            ctx.announce("Radar sweep finished.");
          } else {
            ctx.toast("Radar sweep failed: " + (job.error || "unknown error"), "bad");
            ctx.announce("Radar sweep failed.");
          }
          loadAudit();
          return;
        }
        renderRadar();
        pollJob();
      } catch (err) {
        st.radar.busy = false;
        st.radar.jobId = null;
        st.radar.requestError = C.actionErrorText(err && err.payload ? err.payload : {}, err && err.status ? err.status : 0);
        renderRadar();
        loadAudit();
      }
    }, JOB_POLL_MS);
  }

  // --- sitrep --------------------------------------------------------------
  function renderSitrep() {
    ui.clear(el.sitrepStatus);
    el.sitrepBtn.disabled = st.sitrep.busy;
    el.sitrepBtn.querySelector("span").textContent = st.sitrep.busy ? "Running sitrep…" : "Run sitrep";
    if (st.sitrep.busy) {
      el.sitrepStatus.appendChild(ui.spinner("Generating sitrep…"));
      return;
    }
    if (st.sitrep.error) {
      el.sitrepStatus.appendChild(ui.notice(st.sitrep.error, true));
    }
    const res = st.sitrep.result;
    const text = res ? res.text : st.sitrep.partialText;
    if (text) {
      const meta = ui.h("div", { class: "pr-ci" });
      if (res) {
        meta.appendChild(ui.chip(res.truncated ? "Output truncated" : "Complete", res.truncated ? "amber" : "good"));
        if (res.duration_ms !== undefined) meta.appendChild(ui.h("span", { class: "pr-meta", text: res.duration_ms + " ms" }));
      } else if (st.sitrep.truncated) {
        meta.appendChild(ui.chip("Output truncated", "amber"));
      }
      el.sitrepStatus.appendChild(meta);
      const pre = ui.h("pre", { class: "sitrep-text", attrs: { tabindex: "0", "aria-label": "Sitrep output" }, text });
      el.sitrepStatus.appendChild(pre);
    }
  }

  async function runSitrep() {
    if (st.sitrep.busy) return;
    st.sitrep.busy = true;
    st.sitrep.result = null;
    st.sitrep.error = null;
    st.sitrep.partialText = null;
    st.sitrep.truncated = false;
    renderSitrep();
    try {
      const res = await ui.api.post("/api/plugins/actions/sitrep", {});
      st.sitrep.result = res;
      st.sitrep.busy = false;
      renderSitrep();
      ctx.toast("Sitrep generated.", "good");
      ctx.announce("Sitrep generated.");
    } catch (err) {
      const payload = err && err.payload ? err.payload : {};
      const status = err && err.status ? err.status : 0;
      st.sitrep.busy = false;
      st.sitrep.error = C.actionErrorText(payload, status);
      if (typeof payload.text === "string" && payload.text) {
        st.sitrep.partialText = payload.text;
        st.sitrep.truncated = Boolean(payload.truncated);
      }
      renderSitrep();
      ctx.toast(st.sitrep.error, "bad");
      ctx.announce(st.sitrep.error);
    } finally {
      loadAudit();
    }
  }

  // --- retry failed CI ------------------------------------------------------
  function renderRetry() {
    ui.clear(el.retryStatus);
    el.retryBtn.disabled = st.retry.busy;
    el.retryBtn.querySelector("span").textContent = st.retry.busy ? "Requesting rerun…" : "Retry failed CI";
    if (st.retry.busy) {
      el.retryStatus.appendChild(ui.spinner("Verifying run and requesting rerun…"));
      return;
    }
    if (st.retry.error) el.retryStatus.appendChild(ui.notice(st.retry.error, true));
    const res = st.retry.result;
    if (res) {
      const box = ui.h("div", { class: "action-result" });
      const row = ui.h("div", { class: "pr-ci" });
      row.appendChild(ui.chip("Rerun requested", "good"));
      row.appendChild(ui.h("span", { class: "pr-meta", text: res.repo + " · run " + res.run_id + (res.duration_ms !== undefined ? " · " + res.duration_ms + " ms" : "") }));
      box.appendChild(row);
      const run = res.run || {};
      box.appendChild(ui.kvList([
        ["Workflow", run.workflow || "—"],
        ["Branch / event", (run.head_branch || "—") + " · " + (run.event || "—")],
        ["Run state", (run.conclusion || "—") + " / " + (run.status || "—")],
        ["Run link", run.url ? ui.link(run.url, run.url) : "—"],
      ]));
      el.retryStatus.appendChild(box);
    }
  }

  async function submitRetry() {
    if (st.retry.busy) return;
    const runId = C.parseRunId(st.retry.runId);
    let hasError = false;
    if (!C.isAllowedCiRepo(st.retry.repo, st.allowedRepos)) {
      st.retry.error = C.actionErrorText({ error: "repo_not_allowed" }, 400);
      hasError = true;
    }
    if (!runId) {
      el.retryRunField.setError(C.actionErrorText({ error: "invalid_run_id" }, 400));
      hasError = true;
    } else {
      el.retryRunField.setError("");
    }
    if (hasError) {
      renderRetry();
      return;
    }
    const ok = await ctx.confirm({
      title: "Retry failed CI?",
      body: ui.h("p", { text: "Rerun failed jobs for " + st.retry.repo + " run " + runId + "? Only the failed jobs are retried (gh run rerun --failed). Studio is not notified." }),
      confirmLabel: "Retry failed jobs",
      cancelLabel: "Cancel",
      tone: "primary",
    });
    if (!ok) return;
    st.retry.busy = true;
    st.retry.error = null;
    st.retry.result = null;
    renderRetry();
    try {
      const res = await ui.api.post("/api/plugins/actions/retry-ci", { repo: st.retry.repo, run_id: runId });
      st.retry.result = res;
      st.retry.busy = false;
      renderRetry();
      ctx.toast("Rerun requested for " + st.retry.repo + " run " + runId + ".", "good");
      ctx.announce("Rerun requested.");
    } catch (err) {
      const payload = err && err.payload ? err.payload : {};
      const status = err && err.status ? err.status : 0;
      st.retry.busy = false;
      st.retry.error = C.actionErrorText(payload, status);
      renderRetry();
      ctx.toast(st.retry.error, "bad");
      ctx.announce(st.retry.error);
    } finally {
      loadAudit();
    }
  }

  // --- audit ---------------------------------------------------------------
  function renderAudit() {
    ui.clear(el.auditList);
    el.auditRefresh.disabled = auditLoading;
    if (st.audit.error) {
      el.auditList.appendChild(ui.notice(st.audit.error, true));
      return;
    }
    if (!st.audit.entries.length) {
      el.auditList.appendChild(ui.h("p", { class: "action-help", text: "No audit entries yet." }));
      return;
    }
    st.audit.entries.forEach((entry) => {
      const row = ui.h("div", { class: "audit-row" });
      const head = ui.h("div", { class: "audit-row-head" });
      head.appendChild(ui.chip(entry.action || "action", entry.ok === false ? "bad" : "neutral"));
      head.appendChild(ui.h("span", { class: "audit-time", text: C.fmtTime(entry.ts) }));
      row.appendChild(head);
      row.appendChild(ui.h("p", { class: "audit-result", text: entry.result || (entry.ok === false ? "failed" : "ok") }));
      const bits = [];
      if (entry.duration_ms !== null && entry.duration_ms !== undefined) bits.push(entry.duration_ms + " ms");
      if (entry.params && typeof entry.params === "object") {
        Object.keys(entry.params).slice(0, 4).forEach((k) => bits.push(k + ": " + String(entry.params[k])));
      }
      if (bits.length) row.appendChild(ui.h("p", { class: "audit-meta", text: bits.join(" · ") }));
      el.auditList.appendChild(row);
    });
  }

  async function loadAudit() {
    if (auditLoading) return;
    auditLoading = true;
    renderAudit();
    try {
      const res = await ui.api.get("/api/plugins/actions/audit?limit=25");
      st.audit.entries = Array.isArray(res.entries) ? res.entries : [];
      st.audit.error = null;
      st.audit.loadedAt = Date.now();
    } catch (err) {
      st.audit.error = C.actionErrorText(err && err.payload ? err.payload : {}, err && err.status ? err.status : 0);
    } finally {
      auditLoading = false;
      renderAudit();
    }
  }

  async function loadOptions() {
    try {
      const res = await ui.api.get("/api/plugins/actions/options");
      st.allowedRepos = Array.isArray(res.allowed_ci_repos) ? res.allowed_ci_repos : [];
    } catch (_) {
      st.allowedRepos = [];
    }
    if (!st.retry.repo && st.allowedRepos.length) st.retry.repo = st.allowedRepos[0];
  }

  return {
    async mount(container) {
      await loadOptions();
      build();
      container.appendChild(root);
      renderRadar();
      renderSitrep();
      renderRetry();
      active = true;
      await loadAudit();
    },
    onShow() {
      active = true;
      if (!st.audit.loadedAt) loadAudit();
      if (st.radar.busy && st.radar.jobId) pollJob();
    },
    onHide() {
      active = false;
    },
    async refresh() {
      await loadAudit();
    },
    unmount() {
      destroyed = true;
      active = false;
      if (jobTimer) window.clearTimeout(jobTimer);
    },
  };
}
