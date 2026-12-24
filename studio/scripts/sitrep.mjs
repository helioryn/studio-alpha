#!/usr/bin/env node
// sitrep.mjs — deterministic Studio standup (zero tokens, read-mostly).
// Pulls ledger + GitHub PRs/checks + worktrees + disk. Never invents state.
// Usage: node scripts/sitrep.mjs [--fix] [--dry-run]
//   --fix      reruns queue-cancelled CI jobs (completed + conclusion cancelled|timed_out|failure,
//              0 steps, no runner_name), at most 2 runs per invocation, only when
//              run_attempt < 2. Never reruns real failures (steps>0 / runner).
//   --dry-run  with --fix: print what would be rerun; mutate nothing.
// Repos come from registry/projects.json (managed projects with a repo + local path).
// Env: STUDIO_ROOT overrides the Studio folder (default: parent of scripts/).
import { execSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STUDIO_ROOT = process.env.STUDIO_ROOT || path.resolve(__dirname, "..");
export const MAX_RERUNS = 2;
export const QUEUE_CANCEL_CONCLUSIONS = new Set(["cancelled", "timed_out", "failure"]);
export const REAL_FAILURE_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "startup_failure", "action_required"]);

function expandHome(value) {
  if (!value) return "";
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function loadRepos() {
  try {
    const registry = JSON.parse(readFileSync(path.join(STUDIO_ROOT, "registry", "projects.json"), "utf8"));
    return (registry.projects ?? [])
      .filter((p) => p && p.managed === true && typeof p.repo === "string" && p.repo.includes("/"))
      .map((p) => ({ id: p.id, name: p.name || p.id, dir: expandHome(p.path || ""), repo: p.repo }));
  } catch {
    return [];
  }
}

// --- Pure helpers (exported for tests) --------------------------------------

export function stepCount(job) {
  if (typeof job?.steps === "number") return job.steps;
  return Array.isArray(job?.steps) ? job.steps.length : 0;
}

// Verified queue-cancel signature: job completed, conclusion cancelled|timed_out|failure,
// zero steps ran, and no runner was ever assigned.
export function isQueueCancelled(job) {
  if (!job) return false;
  if (String(job.status || "") !== "completed") return false;
  const c = String(job.conclusion || "").toLowerCase();
  if (!QUEUE_CANCEL_CONCLUSIONS.has(c)) return false;
  if (stepCount(job) !== 0) return false;
  if (job.runner_name != null && String(job.runner_name).trim() !== "") return false;
  return true;
}

// A real failure ran steps and/or had a runner assigned; never rerun these.
export function isRealFailure(job) {
  if (!job) return false;
  if (String(job.status || "") !== "completed") return false;
  const c = String(job.conclusion || "").toLowerCase();
  if (!REAL_FAILURE_CONCLUSIONS.has(c)) return false;
  if (isQueueCancelled(job)) return false;
  return stepCount(job) > 0 || (job.runner_name != null && String(job.runner_name).trim() !== "");
}

export function classifyJob(job) {
  if (!job) return "unknown";
  if (isQueueCancelled(job)) return "queue-cancelled";
  if (isRealFailure(job)) return "real-failure";
  const st = String(job.status || "").toLowerCase();
  if (st && st !== "completed") return "pending";
  if (String(job.conclusion || "").toLowerCase() === "success") return "ok";
  return "other";
}

// workflowRuns: [{ id|databaseId, run_attempt|attempt, head_sha|headSha, name,
//                 conclusion, status, jobs: [job...] }]
// Returns { plan: [...], skipped: [...] }; bounded to maxReruns per invocation.
export function planReruns(workflowRuns = [], { maxReruns = MAX_RERUNS } = {}) {
  const plan = [];
  const skipped = [];
  for (const run of workflowRuns || []) {
    const jobs = Array.isArray(run.jobs) ? run.jobs : [];
    const queueJobs = jobs.filter(isQueueCancelled);
    if (!queueJobs.length) continue;
    const runId = run.id ?? run.databaseId;
    const headSha = run.head_sha || run.headSha || "";
    const attempt = Number(run.run_attempt ?? run.attempt ?? 1);
    if (jobs.some(isRealFailure)) {
      skipped.push({ runId, headSha, reason: "run also contains a real failure (steps>0 / runner assigned); not rerunning" });
      continue;
    }
    if (!(attempt < 2)) {
      skipped.push({ runId, headSha, reason: `run_attempt=${attempt} (already reran once); not rerunning` });
      continue;
    }
    if (plan.length >= maxReruns) {
      skipped.push({ runId, headSha, reason: `rerun cap reached (${maxReruns} per invocation)` });
      continue;
    }
    plan.push({
      runId, headSha, attempt,
      jobs: queueJobs.map(j => j.name || "job"),
      reason: "queue-cancelled job (0 steps, no runner assigned)",
    });
  }
  return { plan, skipped };
}

// --- Live helpers ------------------------------------------------------------

const shRun = (cmd, cwd) => {
  try { return { ok: true, out: execSync(cmd, { cwd: cwd || STUDIO_ROOT, stdio: ["ignore", "pipe", "pipe"], timeout: 30000, encoding: "utf8" }).trim(), err: "" }; }
  catch (e) { return { ok: false, out: (e.stdout || "").toString().trim(), err: ((e.stderr || "").toString().trim() || String(e.message || e)) }; }
};
const sh = (cmd, cwd) => { const r = shRun(cmd, cwd); return r.ok ? r.out : r.out; };
const j = (cmd, cwd) => { try { return JSON.parse(sh(cmd, cwd)); } catch { return null; } };

function ledgerPath() {
  const p = path.join(STUDIO_ROOT, "work", "ledger.md");
  return existsSync(p) ? p : null;
}

function main() {
  const argv = process.argv.slice(2);
  const FIX = argv.includes("--fix");
  const DRY_RUN = argv.includes("--dry-run");
  const REPOS = loadRepos();
  const fixCandidates = [];
  const fixSkipped = [];

  // --- Ledger active rows ---------------------------------------------------
  console.log("# SITREP — Studio\n");
  const lp = ledgerPath();
  if (lp) {
    const lines = readFileSync(lp, "utf8").split("\n");
    const rows = lines.filter(l => /^\| T-\d/.test(l));
    const byStatus = new Map();
    for (const r of rows) {
      const cells = r.split("|").map(c => c.trim());
      const id = cells[1], title = (cells[2] || "").slice(0, 64), status = (cells[5] || "?").slice(0, 44);
      if (!byStatus.has(status)) byStatus.set(status, []);
      byStatus.get(status).push(`${id} ${title}…`);
    }
    console.log("## Ledger");
    for (const [s, items] of byStatus) console.log(`- **${s}** (${items.length})`);
    const active = rows.filter(r => !/\bcompleted\b/.test(r.split("|")[5] || ""));
    console.log(`- Active/queued rows: ${active.length}\n`);
  } else {
    console.log("## Ledger\n- ledger.md not found\n");
  }

  // --- PRs + checks per repo ------------------------------------------------
  if (!REPOS.length) console.log("No managed repos with a local path in registry/projects.json.\n");
  for (const R of REPOS) {
    console.log(`## ${R.name} (${R.repo})`);
    if (!existsSync(R.dir)) {
      console.log(`- local path not available on this machine (${R.dir || "unset"}) — skipped\n`);
      continue;
    }
    const prs = j(`gh pr list --repo ${R.repo} --state open --json number,title,isDraft,mergeable,headRefOid`, R.dir) || [];
    if (!prs.length) console.log("- (no open PRs or gh unavailable)");
    for (const pr of prs) {
      const text = sh(`gh pr checks ${pr.number} --repo ${R.repo} 2>&1 | head -8`, R.dir);
      const fails = (text.match(/fail/g) || []).length, pend = (text.match(/pending/g) || []).length, pass = (text.match(/pass/g) || []).length;
      const summary = `pass=${pass} pending=${pend} fail=${fails}`;
      console.log(`- PR #${pr.number} ${pr.isDraft ? "[draft] " : ""}${(pr.title || "").slice(0, 60)} — ${summary}, mergeable=${pr.mergeable}, head=${(pr.headRefOid || "").slice(0, 7)}`);
    }
    const runsRes = j(`gh api "repos/${R.repo}/actions/runs?per_page=6"`, R.dir);
    const runs = Array.isArray(runsRes?.workflow_runs) ? runsRes.workflow_runs : [];
    const failed = runs.filter(r => REAL_FAILURE_CONCLUSIONS.has(String(r.conclusion || "").toLowerCase()));
    if (failed.length) console.log(`- Recent failed runs (check queue-cancel vs real failure): ${failed.map(r => r.id).join(", ")}`);
    const withJobs = failed.map(r => {
      const jobsRes = j(`gh api "repos/${R.repo}/actions/runs/${r.id}/jobs?per_page=100"`, R.dir);
      return { ...r, jobs: Array.isArray(jobsRes?.jobs) ? jobsRes.jobs : [] };
    });
    for (const r of withJobs) {
      const queueJobs = r.jobs.filter(isQueueCancelled);
      const realJobs = r.jobs.filter(isRealFailure);
      if (queueJobs.length) {
        console.log(`- Run ${r.id} (${(r.head_sha || "").slice(0, 7)}): queue-cancelled job(s) ${queueJobs.map(x => x.name).join(", ")} — 0 steps, no runner`);
      } else if (realJobs.length) {
        console.log(`- Run ${r.id} (${(r.head_sha || "").slice(0, 7)}): real failure (${realJobs.map(x => x.name).join(", ")}; steps>0 / runner assigned) — not auto-rerun`);
      } else {
        console.log(`- Run ${r.id} (${(r.head_sha || "").slice(0, 7)}): failed, no queue-cancelled job detected`);
      }
    }
    const { plan, skipped } = planReruns(withJobs, { maxReruns: MAX_RERUNS });
    for (const p of plan) fixCandidates.push({ ...p, repo: R.repo, dir: R.dir });
    fixSkipped.push(...skipped);
    console.log("");
  }

  // --- Worktrees + disk ------------------------------------------------------
  console.log("## Worktrees");
  for (const R of REPOS) {
    if (!existsSync(R.dir)) continue;
    const wt = sh(`git worktree list`, R.dir);
    const count = wt ? wt.split("\n").length : 0;
    console.log(`- ${R.name}: ${count} worktree(s)`);
    if (wt) for (const line of wt.split("\n").slice(1)) console.log(`  ${line.trim()}`);
  }
  console.log("\n## Disk");
  console.log(sh(`df -h /tmp /home | grep -vE "^Filesystem"`, STUDIO_ROOT));

  if (FIX) {
    console.log("\n## --fix: queue-cancel auto-rerun");
    for (const s of fixSkipped) console.log(`- skipped run ${s.runId}: ${s.reason}`);
    if (!fixCandidates.length) console.log("- nothing to rerun (no eligible queue-cancelled jobs)");
    for (const p of fixCandidates) {
      const cmd = `gh run rerun ${p.runId} --repo ${p.repo} --failed`;
      if (DRY_RUN) {
        console.log(`- would rerun run ${p.runId} (${p.jobs.join(", ")}; attempt=${p.attempt}): ${cmd}`);
        continue;
      }
      const res = shRun(cmd, p.dir);
      if (res.ok) console.log(`- reran run ${p.runId} (${p.jobs.join(", ")}; attempt=${p.attempt}) via: ${cmd}`);
      else console.log(`- FAILED to rerun run ${p.runId}: ${res.err || res.out}`);
    }
    console.log(`- Bounded: max ${MAX_RERUNS} reruns per invocation, run_attempt < 2, never real failures.`);
  } else if (fixCandidates.length) {
    console.log(`\nQueue-cancelled job(s) detected — run with --fix to rerun (max ${MAX_RERUNS} per invocation).`);
  }
  console.log("\nDone. (Deterministic: ledger + gh + git + df. No LLM state.)");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) main();
