#!/usr/bin/env node
// merge-next.mjs — deterministic merge queue for Studio PRs (Node stdlib + gh CLI only).
// A PR is mergeable-by-script ONLY if every gate holds; otherwise prints per-PR reasons.
// Default is dry-run; pass --merge to squash-merge ONE mergeable PR, then re-evaluate.
//
// Usage:
//   node scripts/merge-next.mjs [--repo <owner/repo>] [--dry-run] [--json]
//                               [--approvals-dir <dir>] [--fixture <json>]
//   node scripts/merge-next.mjs --merge [--repo ...] [--json] [--approvals-dir ...]
//   node scripts/merge-next.mjs approve --repo <owner/repo> --pr <n> --verdict "APPROVE"
//                               --risk green --reviewer <name> --task <T-id>
//                               --approved-by <name> [--notes "..."] [--approvals-dir <dir>]
//
// Gate file: <approvals-dir>/<owner>__<repo>__<pr>.json
//   default approvals-dir: $STUDIO_APPROVALS_DIR || $STUDIO_ROOT/work/approvals
//   default STUDIO_ROOT: the Studio folder (parent of scripts/)
//   repos come from registry/projects.json (managed projects with a repo).
//   schema: { repo, pr, head_sha, verdict, risk_tier, reviewer, reviewed_at,
//             task_id, approved_by, notes }
//
// Exit codes: 0 ok, 2 usage / refused (validation, nothing mergeable for --merge), 1 error.
import { execSync } from "node:child_process";
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadRegistryRepos() {
  const root = process.env.STUDIO_ROOT || DEFAULT_STUDIO_ROOT;
  try {
    const registry = JSON.parse(readFileSync(path.join(root, "registry", "projects.json"), "utf8"));
    return (registry.projects ?? []).filter((p) => p && p.managed === true && typeof p.repo === "string" && p.repo.includes("/"));
  } catch {
    return [];
  }
}

const REGISTRY_PROJECTS = loadRegistryRepos();
export const ALLOWED_REPOS = REGISTRY_PROJECTS.map((p) => p.repo);
export const DEFAULT_REPO = ALLOWED_REPOS[0] || "";
// Required CI checks per repo come from the registry entry (optional `required_checks`);
// a skipped or missing workflow never counts as green.
export const REQUIRED_CHECKS = Object.fromEntries(
  REGISTRY_PROJECTS.filter((p) => Array.isArray(p.required_checks) && p.required_checks.length).map((p) => [p.repo, p.required_checks])
);
export const GATE_FIELDS = [
  "repo", "pr", "head_sha", "verdict", "risk_tier", "reviewer",
  "reviewed_at", "task_id", "approved_by", "notes",
];

const PASS_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);
const FAIL_CONCLUSIONS = new Set([
  "failure", "cancelled", "timed_out", "startup_failure", "action_required", "stale",
]);

// --- Pure helpers (exported for tests) --------------------------------------

export function classifyCheckRun(run) {
  if (!run) return "fail";
  const status = String(run.status || "").toLowerCase();
  const concl = String(run.conclusion || "").toLowerCase();
  if (PASS_CONCLUSIONS.has(concl)) return "pass";
  if (FAIL_CONCLUSIONS.has(concl)) return "fail";
  if (status === "completed") return "fail"; // completed with unknown/absent conclusion -> not ready
  return "pending";
}

export function combineChecks(checkRuns = [], statuses = []) {
  const runs = Array.isArray(checkRuns) ? checkRuns : (checkRuns?.check_runs || []);
  const sts = Array.isArray(statuses) ? statuses : [];
  const items = runs.map(r => ({ name: r.name || "check", state: classifyCheckRun(r) }));
  // /status returns state:"pending" with statuses:[] when empty — ignore empty statuses.
  for (const s of sts) {
    const st = String(s.state || s.status || "").toLowerCase();
    const state = st === "success" ? "pass" : (st === "pending" || st === "") ? "pending" : "fail";
    items.push({ name: s.context || s.description || "status", state });
  }
  const total = items.length;
  const pass = items.filter(i => i.state === "pass").length;
  const pending = items.filter(i => i.state === "pending").length;
  const fail = items.filter(i => i.state === "fail").length;
  const state = total === 0 ? "none" : fail > 0 ? "fail" : pending > 0 ? "pending" : "pass";
  return {
    state, total, pass, pending, fail,
    pendingNames: items.filter(i => i.state === "pending").map(i => i.name),
    failNames: items.filter(i => i.state === "fail").map(i => i.name),
  };
}

export function normalizeAuthor(author) {
  if (!author) return "";
  if (typeof author === "string") return author;
  return String(author.login || author.name || "");
}

export function gateFileName(repo, pr) {
  return `${String(repo).replace("/", "__")}__${Number(pr)}.json`;
}

export function resolveApprovalsDir(opts = {}) {
  if (opts.approvalsDir) return opts.approvalsDir;
  if (process.env.STUDIO_APPROVALS_DIR) return process.env.STUDIO_APPROVALS_DIR;
  const root = process.env.STUDIO_ROOT || DEFAULT_STUDIO_ROOT;
  return path.join(root, "work", "approvals");
}

export function evaluatePr(pr, gate, opts = {}) {
  const reasons = [];
  const author = normalizeAuthor(pr.author);
  const headSha = pr.headRefOid || "";
  const gateKey = opts.gateName || `pr #${pr.number}`;
  const info = {
    number: Number(pr.number),
    title: pr.title || "",
    headSha,
    author,
    riskTier: gate && typeof gate === "object" ? (gate.risk_tier ?? null) : null,
  };
  let needsOwner = false;

  if (String(pr.state || "").toUpperCase() !== "OPEN") reasons.push(`state is ${pr.state || "unknown"} (must be OPEN)`);
  if (pr.isDraft) reasons.push("PR is draft");
  if ((pr.baseRefName || "") !== "main") reasons.push(`base branch is ${pr.baseRefName || "unknown"} (must be main)`);
  if (String(pr.mergeable || "").toUpperCase() !== "MERGEABLE") reasons.push(`mergeable=${pr.mergeable || "unknown"}`);

  const rawRuns = opts.checkRuns ?? pr.checkRuns ?? pr.checks?.check_runs ?? [];
  const rawStatuses = opts.statuses ?? pr.statuses ?? pr.checks?.status?.statuses ?? [];
  const checks = combineChecks(rawRuns, rawStatuses);
  const presentNames = new Set();
  for (const r of rawRuns) if (r && r.name) presentNames.add(r.name);
  for (const st of rawStatuses) if (st && (st.context || st.description)) presentNames.add(st.context || st.description);
  const missingRequired = (Array.isArray(opts.requiredChecks) ? opts.requiredChecks : []).filter(n => !presentNames.has(n));
  if (opts.checkError) reasons.push(`CI check fetch failed: ${opts.checkError}`);
  else if (checks.state === "none") reasons.push("no CI checks found on head (missing checks are not ready)");
  else if (checks.state === "fail") reasons.push(`CI failing: ${checks.failNames.join(", ")}`);
  else if (checks.state === "pending") reasons.push(`CI pending: ${checks.pendingNames.join(", ")}`);
  if (missingRequired.length) reasons.push(`CI missing required checks: ${missingRequired.join(", ")}`);

  if (opts.gateError) {
    reasons.push(`approval gate unreadable (${opts.gateError})`);
  } else if (gate == null) {
    reasons.push(`missing approval gate (${gateKey})`);
  } else if (typeof gate !== "object" || Array.isArray(gate)) {
    reasons.push("invalid approval gate (not a JSON object)");
  } else {
    const tier = String(gate.risk_tier || "").toLowerCase();
    if (tier === "amber" || tier === "red") {
      needsOwner = true;
      info.riskTier = tier;
      reasons.push(`risk tier ${tier} requires owner decision (never auto-merged)`);
    } else if (tier !== "green") {
      reasons.push(`invalid risk_tier "${gate.risk_tier}" (must be green)`);
    }
    const missing = GATE_FIELDS.filter(f => !(f in gate));
    if (missing.length) reasons.push(`gate missing field(s): ${missing.join(", ")}`);
    if (opts.repo && gate.repo && gate.repo !== opts.repo) reasons.push(`gate repo ${gate.repo} != ${opts.repo}`);
    if (gate.pr !== undefined && Number(gate.pr) !== Number(pr.number)) reasons.push(`gate pr ${gate.pr} != ${pr.number}`);
    if (!opts.gateError && gate.head_sha !== headSha) {
      reasons.push(`stale gate: head_sha ${String(gate.head_sha || "").slice(0, 7)} != PR head ${String(headSha).slice(0, 7)}`);
    }
    if (!String(gate.verdict || "").startsWith("APPROVE")) reasons.push(`verdict not APPROVE (${gate.verdict ?? "missing"})`);
    const approver = String(gate.approved_by || "").trim();
    if (!approver) reasons.push("gate missing approved_by");
    else if (approver.toLowerCase() === author.trim().toLowerCase()) reasons.push(`approved_by (${approver}) equals PR author`);
    if (!String(gate.reviewer || "").trim()) reasons.push("gate missing reviewer");
    if (!String(gate.task_id || "").trim()) reasons.push("gate missing task_id");
  }

  const decision = needsOwner ? "needs-owner" : (reasons.length ? "refused" : "mergeable");
  return {
    ...info,
    decision,
    reasons,
    checks: { state: checks.state, total: checks.total, pass: checks.pass, pending: checks.pending, fail: checks.fail },
  };
}

export function planQueue(evaluations = []) {
  const sorted = [...evaluations].sort((a, b) => a.number - b.number);
  const mergeable = sorted.filter(e => e.decision === "mergeable");
  const needsOwner = sorted.filter(e => e.decision === "needs-owner");
  const refused = sorted.filter(e => e.decision === "refused");
  return { mergeable, needsOwner, refused, chosen: mergeable[0] || null };
}

export function validateApproveInputs(inputs = {}, pr = {}, opts = {}) {
  const errors = [];
  const repo = String(inputs.repo || "");
  const prNumber = Number(inputs.pr);
  const verdict = String(inputs.verdict ?? "");
  const risk = String(inputs.risk ?? inputs.risk_tier ?? "").toLowerCase();
  const reviewer = String(inputs.reviewer ?? "").trim();
  const task = String(inputs.task ?? inputs.task_id ?? "").trim();
  const approvedBy = String(inputs.approvedBy ?? inputs.approved_by ?? "").trim();
  const notes = String(inputs.notes ?? "");
  const author = normalizeAuthor(pr.author).trim();
  const headSha = String(pr.headRefOid || pr.head_sha || "").trim();

  const allowedRepos = Array.isArray(opts.allowedRepos) ? opts.allowedRepos : ALLOWED_REPOS;
  if (!allowedRepos.length) errors.push("no managed GitHub repos in registry/projects.json (add a managed project with a repo)");
  else if (!allowedRepos.includes(repo)) errors.push(`--repo must be one of: ${allowedRepos.join(", ")}`);
  if (!Number.isInteger(prNumber) || prNumber <= 0) errors.push("--pr must be a positive PR number");
  if (risk === "amber" || risk === "red") errors.push(`risk tier ${risk} needs the owner; approve only records green gates`);
  else if (risk !== "green") errors.push(`--risk must be green (got "${inputs.risk ?? ""}")`);
  if (!verdict) errors.push("--verdict is required (e.g. APPROVE)");
  else if (!verdict.startsWith("APPROVE")) errors.push(`--verdict must start with APPROVE (got "${verdict}")`);
  if (!reviewer) errors.push("--reviewer is required");
  if (!task) errors.push("--task is required");
  if (!approvedBy) errors.push("--approved-by is required");
  if (!headSha) errors.push("PR head SHA is missing");
  if (approvedBy && author && approvedBy.toLowerCase() === author.toLowerCase()) {
    errors.push(`approved_by (${approvedBy}) must not equal the PR author (${author})`);
  }

  if (errors.length) return { ok: false, errors };
  const gate = {
    repo,
    pr: prNumber,
    head_sha: headSha,
    verdict,
    risk_tier: "green",
    reviewer,
    reviewed_at: inputs.reviewedAt || inputs.now || new Date().toISOString(),
    task_id: task,
    approved_by: approvedBy,
    notes,
  };
  return { ok: true, errors: [], gate };
}

// --- CLI plumbing -----------------------------------------------------------

function usage(msg) {
  if (msg) console.error(`merge-next: ${msg}`);
  console.error(
    "Usage: node scripts/merge-next.mjs [--repo <owner/repo>] [--dry-run] [--json] [--merge]\n" +
    "         [--approvals-dir <dir>] [--fixture <json>]\n" +
    "       node scripts/merge-next.mjs approve --repo <owner/repo> --pr <n> --verdict APPROVE\n" +
    "         --risk green --reviewer <name> --task <T-id> --approved-by <name> [--notes ...]\n" +
    `Repos: ${ALLOWED_REPOS.join(", ") || "(none — add managed projects with a repo to registry/projects.json)"}${DEFAULT_REPO ? ` (default ${DEFAULT_REPO})` : ""}. Dry-run is the default.`
  );
  return 2;
}

function parseArgs(argv) {
  const opts = { _: [] };
  const bools = new Set(["merge", "dry-run", "json", "help", "h"]);
  const valued = new Set([
    "repo", "approvals-dir", "fixture", "pr", "verdict", "risk", "reviewer",
    "task", "approved-by", "notes",
  ]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h") { opts.help = true; continue; }
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (bools.has(k)) { opts[k] = true; continue; }
      if (!valued.has(k)) throw new Error(`unknown flag --${k}`);
      if (i + 1 >= argv.length) throw new Error(`--${k} needs a value`);
      opts[k] = argv[++i];
      continue;
    }
    opts._.push(a);
  }
  return opts;
}

function shRun(cmd) {
  try {
    const out = execSync(cmd, { stdio: ["ignore", "pipe", "pipe"], timeout: 30000, encoding: "utf8" }).trim();
    return { ok: true, out, err: "" };
  } catch (e) {
    return {
      ok: false,
      out: (e.stdout || "").toString().trim(),
      err: ((e.stderr || "").toString().trim() || String(e.message || e)),
    };
  }
}

function ghJson(cmd) {
  const r = shRun(cmd);
  if (!r.ok) return { ok: false, error: r.err || r.out || "gh failed" };
  try { return { ok: true, data: JSON.parse(r.out) }; }
  catch { return { ok: false, error: `invalid JSON from: ${cmd}` }; }
}

function livePrItems(repo) {
  const list = ghJson(`gh pr list --repo ${repo} --state open --json number`);
  if (!list.ok) return { ok: false, error: list.error };
  const items = [];
  for (const row of list.data || []) {
    const n = row.number;
    // `gh pr list --json mergeable` returns UNKNOWN; ask pr view per PR instead.
    const view = ghJson(`gh pr view ${n} --repo ${repo} --json number,title,state,isDraft,mergeable,mergeStateStatus,headRefOid,author,baseRefName`);
    if (!view.ok) return { ok: false, error: `PR #${n}: ${view.error}` };
    const pr = view.data;
    let checkRuns = [], statuses = [], checkError = null;
    if (pr.headRefOid) {
      const cr = ghJson(`gh api "repos/${repo}/commits/${pr.headRefOid}/check-runs?per_page=100"`);
      if (cr.ok) checkRuns = cr.data.check_runs || [];
      else checkError = cr.error;
      const st = ghJson(`gh api repos/${repo}/commits/${pr.headRefOid}/status`);
      // /status returns state:"pending" with statuses:[] when empty — ignored by combineChecks.
      if (st.ok) statuses = st.data.statuses || [];
      else checkError = checkError || st.error;
    }
    items.push({ pr, checkRuns, statuses, checkError });
  }
  return { ok: true, items };
}

function fixturePrItems(file) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const repo = raw.repo || DEFAULT_REPO;
  const prs = raw.prs || raw.pullRequests || [];
  const items = prs.map(p => ({
    pr: {
      number: Number(p.number),
      title: p.title || "",
      state: p.state || "OPEN",
      isDraft: !!p.isDraft,
      mergeable: p.mergeable,
      mergeStateStatus: p.mergeStateStatus,
      headRefOid: p.headRefOid || p.head_sha || "",
      baseRefName: p.baseRefName || "main",
      author: p.author,
    },
    checkRuns: p.checkRuns ?? p.checks?.check_runs ?? [],
    statuses: p.statuses ?? p.checks?.status?.statuses ?? [],
    checkError: p.checkError || null,
  }));
  return { ok: true, repo, items };
}

function loadGate(approvalsDir, repo, pr) {
  const file = path.join(approvalsDir, gateFileName(repo, pr));
  if (!existsSync(file)) return { file, gate: null, error: null };
  try {
    return { file, gate: JSON.parse(readFileSync(file, "utf8")), error: null };
  } catch (e) {
    return { file, gate: null, error: `invalid JSON in ${file}: ${e.message}` };
  }
}

function evaluateItems(items, repo, approvalsDir) {
  const requiredChecks = REQUIRED_CHECKS[repo] || [];
  return items.map(it => {
    const g = loadGate(approvalsDir, repo, it.pr.number);
    const ev = evaluatePr(it.pr, g.gate, {
      repo,
      requiredChecks,
      checkRuns: it.checkRuns,
      statuses: it.statuses,
      checkError: it.checkError,
      gateError: g.error,
      gateName: gateFileName(repo, it.pr.number),
    });
    return { ...ev, gateFile: g.file };
  });
}

function printQueue(repo, mode, queue, extra = {}) {
  console.log(`# merge-next — ${repo} (${mode})`);
  if (extra.note) console.log(extra.note);
  const section = (title, list) => {
    console.log(`\n## ${title} (${list.length})`);
    if (!list.length) { console.log("- (none)"); return; }
    for (const e of list) {
      const why = e.decision === "mergeable" ? "all gates pass" : e.reasons.join("; ");
      console.log(`- PR #${e.number} ${e.title.slice(0, 70)} — ${why}`);
    }
  };
  section("Mergeable", queue.mergeable);
  section("Needs owner (never auto-merged)", queue.needsOwner);
  section("Refused", queue.refused);
}

function cmdQueue(opts) {
  const repo = opts.repo || DEFAULT_REPO;
  if (!repo || !ALLOWED_REPOS.includes(repo)) return usage(`--repo must be one of: ${ALLOWED_REPOS.join(", ") || "(none configured in registry/projects.json)"}`);
  const doMerge = !!opts.merge;
  if (doMerge && opts["dry-run"]) {
    console.error("merge-next: --dry-run cannot be combined with --merge; refusing (dry-run never merges)");
    return 2;
  }
  if (doMerge && opts.fixture) {
    console.error("merge-next: --merge cannot be combined with --fixture (fixtures are dry-run only)");
    return 2;
  }
  const approvalsDir = resolveApprovalsDir({ approvalsDir: opts["approvals-dir"] });

  let source;
  if (opts.fixture) {
    try { source = fixturePrItems(opts.fixture); }
    catch (e) { console.error(`merge-next: cannot read fixture ${opts.fixture}: ${e.message}`); return 1; }
    if (source.repo !== repo) {
      console.error(`merge-next: fixture repo ${source.repo} != --repo ${repo}`);
      return 2;
    }
  } else {
    source = livePrItems(repo);
    if (!source.ok) { console.error(`merge-next: gh failed: ${source.error}`); return 1; }
  }

  const evaluations = evaluateItems(source.items, repo, approvalsDir);
  const queue = planQueue(evaluations);
  const mode = opts.fixture ? "fixture" : doMerge ? "merge" : "dry-run";

  if (opts.json) {
    const out = { repo, mode, approvalsDir, queue, chosen: queue.chosen ? queue.chosen.number : null };
    if (doMerge) {
      if (!queue.chosen) {
        out.merged = null;
        console.log(JSON.stringify(out, null, 2));
        return 2;
      }
      const n = queue.chosen.number;
      const res = shRun(`gh pr merge ${n} --repo ${repo} --squash --delete-branch --match-head-commit ${queue.chosen.headSha}`);
      if (!res.ok) {
        out.merged = { number: n, ok: false, error: res.err || res.out };
        console.log(JSON.stringify(out, null, 2));
        return 1;
      }
      out.merged = { number: n, ok: true };
      const next = livePrItems(repo);
      if (next.ok) {
        const nextQueue = planQueue(evaluateItems(next.items, repo, approvalsDir));
        out.next = nextQueue;
      } else {
        out.nextError = next.error;
      }
      console.log(JSON.stringify(out, null, 2));
      return 0;
    }
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }

  printQueue(repo, mode, queue);
  if (!doMerge) {
    console.log("\nDry-run only — nothing merged. Pass --merge to merge ONE mergeable PR.");
    return 0;
  }

  if (!queue.chosen) {
    console.log("\nNothing mergeable — refused (no merge performed).");
    return 2;
  }
  const n = queue.chosen.number;
  console.log(`\nMerging PR #${n} (squash, delete branch, match-head-commit ${queue.chosen.headSha.slice(0, 7)})…`);
  const res = shRun(`gh pr merge ${n} --repo ${repo} --squash --delete-branch --match-head-commit ${queue.chosen.headSha}`);
  if (!res.ok) {
    console.error(`merge-next: gh pr merge failed: ${res.err || res.out}`);
    return 1;
  }
  console.log(`Merged PR #${n}.`);
  const next = livePrItems(repo);
  if (!next.ok) {
    console.error(`merge-next: merged but failed to re-read next state: ${next.error}`);
    return 1;
  }
  const nextQueue = planQueue(evaluateItems(next.items, repo, approvalsDir));
  console.log("");
  printQueue(repo, "next state", nextQueue);
  return 0;
}

function cmdApprove(opts) {
  const repo = opts.repo || DEFAULT_REPO;
  if (!repo || !ALLOWED_REPOS.includes(repo)) return usage(`--repo must be one of: ${ALLOWED_REPOS.join(", ") || "(none configured in registry/projects.json)"}`);
  const prNumber = Number(opts.pr);
  if (!Number.isInteger(prNumber) || prNumber <= 0) return usage("--pr must be a positive PR number");

  const view = ghJson(`gh pr view ${prNumber} --repo ${repo} --json number,state,headRefOid,author`);
  if (!view.ok) {
    console.error(`merge-next approve: gh failed: ${view.error}`);
    return 1;
  }
  const pr = view.data;
  const res = validateApproveInputs({
    repo,
    pr: prNumber,
    verdict: opts.verdict,
    risk: opts.risk,
    reviewer: opts.reviewer,
    task: opts.task,
    approvedBy: opts["approved-by"],
    notes: opts.notes ?? "",
  }, { headRefOid: pr.headRefOid, author: pr.author });

  if (!res.ok) {
    console.error("merge-next approve: refused:");
    for (const e of res.errors) console.error(`- ${e}`);
    return 2;
  }
  const approvalsDir = resolveApprovalsDir({ approvalsDir: opts["approvals-dir"] });
  mkdirSync(approvalsDir, { recursive: true });
  const file = path.join(approvalsDir, gateFileName(repo, prNumber));
  writeFileSync(file, JSON.stringify(res.gate, null, 2) + "\n");
  if (opts.json) console.log(JSON.stringify({ gateFile: file, gate: res.gate }, null, 2));
  else console.log(`Recorded APPROVE gate for ${repo} #${prNumber} (head ${res.gate.head_sha.slice(0, 7)}): ${file}`);
  return 0;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); }
  catch (e) { return usage(e.message); }
  if (opts.help) { usage(); return 0; }
  if (opts._.length > 1) return usage(`unexpected argument: ${opts._[1]}`);
  if (opts._[0] === "approve") return cmdApprove(opts);
  if (opts._.length === 1) return usage(`unknown command: ${opts._[0]}`);
  return cmdQueue(opts);
}

const __filename = fileURLToPath(import.meta.url);
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) process.exit(main());
