#!/usr/bin/env node
/**
 * Read-only GitHub radar for Studio.
 *
 * Collects unread notifications and recent activity in managed repositories.
 * It only issues GET requests through `gh api`; it never writes to GitHub.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const studioDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const registryPath = path.join(studioDir, "registry", "projects.json");
const statePath = path.join(studioDir, "work", "radar-state.json");

function parseArgs(argv) {
  const opts = { json: false, save: true, limit: 20, since: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--no-save") opts.save = false;
    else if (arg === "--limit") opts.limit = Number.parseInt(argv[++i], 10);
    else if (arg === "--since") {
      opts.since = argv[++i];
      opts.save = false;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: node scripts/github-radar.mjs [--json] [--no-save] [--limit N] [--since 24h|7d|ISO]

Read-only. Prints unread GitHub notifications and recent issues/PRs/comments
for managed projects. Saves a cursor in work/radar-state.json unless --no-save
or --since is given.`);
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (!Number.isFinite(opts.limit) || opts.limit < 1) opts.limit = 20;
  return opts;
}

function resolveSince(value, now) {
  if (!value) return null;
  const match = /^(\d+)([hd])$/.exec(value);
  if (match) {
    const n = Number.parseInt(match[1], 10);
    const ms = n * (match[2] === "d" ? 86400000 : 3600000);
    return new Date(now.getTime() - ms);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid --since value: ${value}`);
  return parsed;
}

function ghApi(endpoint) {
  const raw = execFileSync("gh", ["api", endpoint], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(raw);
}

function webUrlForNotification(n) {
  const repo = n.repository?.full_name;
  const apiUrl = n.subject?.url || "";
  if (!repo) return apiUrl;
  let match = /\/issues\/(\d+)$/.exec(apiUrl);
  if (match) return `https://github.com/${repo}/issues/${match[1]}`;
  match = /\/pulls\/(\d+)$/.exec(apiUrl);
  if (match) return `https://github.com/${repo}/pull/${match[1]}`;
  match = /\/commits\/([0-9a-f]+)$/.exec(apiUrl);
  if (match) return `https://github.com/${repo}/commit/${match[1]}`;
  match = /\/releases\/(\d+)$/.exec(apiUrl);
  if (match) return `https://github.com/${repo}/releases`;
  if (n.subject?.type === "RepositoryVulnerabilityAlert") {
    return `https://github.com/${repo}/security`;
  }
  return `https://github.com/${repo}`;
}

function snippet(text, max = 240) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function iso(value) {
  return value ? new Date(value).toISOString().replace(".000Z", "Z") : "";
}

const opts = parseArgs(process.argv.slice(2));
const startedAt = new Date();
const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
const managed = (registry.projects ?? []).filter((p) => p.managed === true && p.repo);

let previousRun = null;
if (fs.existsSync(statePath)) {
  try {
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (state.last_run) previousRun = new Date(state.last_run);
  } catch {
    console.error("warning: ignoring unreadable work/radar-state.json");
  }
}

const explicitSince = resolveSince(opts.since, startedAt);
const since = explicitSince ?? previousRun ?? new Date(startedAt.getTime() - 72 * 3600000);
const errors = [];
const result = {
  generated_at: iso(startedAt),
  since: iso(since),
  previous_run: previousRun ? iso(previousRun) : null,
  notifications: [],
  stale_unread_notifications: 0,
  repos: [],
  errors,
};

try {
  const notifications = ghApi("notifications?per_page=50");
  const mapped = notifications.map((n) => ({
    id: n.id,
    unread: n.unread,
    reason: n.reason,
    updated_at: iso(n.updated_at),
    repo: n.repository?.full_name || "",
    type: n.subject?.type || "",
    title: n.subject?.title || "",
    url: webUrlForNotification(n),
    api_url: n.subject?.url || "",
  }));
  const cutoff = since.getTime();
  result.notifications = mapped.filter((n) => new Date(n.updated_at).getTime() >= cutoff);
  result.stale_unread_notifications = mapped.length - result.notifications.length;
} catch (error) {
  errors.push({ source: "notifications", message: snippet(error.stderr?.toString() || error.message) });
}

for (const project of managed) {
  const repo = project.repo;
  const entry = { id: project.id, name: project.name, repo, issues: [], issue_comments: [], review_comments: [], failed_runs: [] };
  const encSince = encodeURIComponent(iso(since));

  const calls = [
    {
      key: "issues",
      endpoint: `repos/${repo}/issues?state=open&sort=updated&direction=desc&since=${encSince}&per_page=${opts.limit}`,
      map: (i) => ({
        number: i.number,
        title: i.title,
        is_pr: Boolean(i.pull_request),
        state: i.state,
        user: i.user?.login || "",
        updated_at: iso(i.updated_at),
        comments: i.comments ?? 0,
        labels: (i.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)).filter(Boolean),
        html_url: i.html_url,
      }),
    },
    {
      key: "issue_comments",
      endpoint: `repos/${repo}/issues/comments?since=${encSince}&sort=updated&direction=desc&per_page=${opts.limit}`,
      map: (c) => ({
        id: c.id,
        user: c.user?.login || "",
        created_at: iso(c.created_at),
        updated_at: iso(c.updated_at),
        body: snippet(c.body, 400),
        html_url: c.html_url,
        issue_url: c.issue_url,
      }),
    },
    {
      key: "review_comments",
      endpoint: `repos/${repo}/pulls/comments?since=${encSince}&sort=updated&direction=desc&per_page=${opts.limit}`,
      map: (c) => ({
        id: c.id,
        user: c.user?.login || "",
        path: c.path || "",
        created_at: iso(c.created_at),
        updated_at: iso(c.updated_at),
        body: snippet(c.body, 400),
        html_url: c.html_url,
        pull_request_url: c.pull_request_url,
      }),
    },
    {
      key: "failed_runs",
      endpoint: `repos/${repo}/actions/runs?status=failure&per_page=5&created=${encodeURIComponent(`>=${iso(since)}`)}`,
      map: (run) => ({
        id: run.id,
        name: run.name,
        display_title: run.display_title,
        head_branch: run.head_branch,
        event: run.event,
        created_at: iso(run.created_at),
        updated_at: iso(run.updated_at),
        html_url: run.html_url,
      }),
      unwrap: (data) => data?.workflow_runs ?? [],
    },
  ];

  for (const call of calls) {
    try {
      const data = ghApi(call.endpoint);
      const rows = call.unwrap ? call.unwrap(data) : data;
      entry[call.key] = (Array.isArray(rows) ? rows : []).map(call.map);
    } catch (error) {
      errors.push({ source: `${project.id}:${call.key}`, message: snippet(error.stderr?.toString() || error.message) });
    }
  }
  result.repos.push(entry);
}

if (opts.save && errors.length === 0) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, `${JSON.stringify({ last_run: iso(startedAt) }, null, 2)}\n`);
}

if (opts.json) {
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

const lines = [];
lines.push("# GitHub radar");
lines.push("");
lines.push(`Generated: ${result.generated_at}`);
lines.push(`Window since: ${result.since}${result.previous_run ? ` (previous run ${result.previous_run})` : " (initial window)"}`);
lines.push("");

lines.push(`## Unread notifications updated in this window (${result.notifications.length})`);
if (result.stale_unread_notifications > 0) {
  lines.push("");
  lines.push(`_${result.stale_unread_notifications} older unread notification(s) predate this window and are omitted._`);
}
if (result.notifications.length === 0) {
  lines.push("");
  lines.push("_None._");
} else {
  lines.push("");
  for (const n of result.notifications) {
    lines.push(`- **${n.repo}** — ${n.title}`);
    lines.push(`  ${n.type} · reason: ${n.reason} · updated: ${n.updated_at} · ${n.url}`);
  }
}
lines.push("");

for (const repo of result.repos) {
  lines.push(`## ${repo.name} (${repo.id}) — ${repo.repo}`);
  lines.push("");
  lines.push(`### Updated open issues / PRs (${repo.issues.length})`);
  if (repo.issues.length === 0) lines.push("", "_None._");
  else {
    lines.push("");
    for (const i of repo.issues) {
      const kind = i.is_pr ? "PR" : "issue";
      const labels = i.labels.length ? ` · labels: ${i.labels.join(", ")}` : "";
      lines.push(`- #${i.number} ${kind} [${i.state}] **${i.title}** — @${i.user || "unknown"} · updated ${i.updated_at} · ${i.comments} comment(s)${labels}`);
      lines.push(`  ${i.html_url}`);
    }
  }
  lines.push("");
  lines.push(`### Issue / PR conversation comments (${repo.issue_comments.length})`);
  if (repo.issue_comments.length === 0) lines.push("", "_None._");
  else {
    lines.push("");
    for (const c of repo.issue_comments) {
      lines.push(`- @${c.user || "unknown"} at ${c.updated_at}: ${c.body}`);
      lines.push(`  ${c.html_url}`);
    }
  }
  lines.push("");
  lines.push(`### Review comments (${repo.review_comments.length})`);
  if (repo.review_comments.length === 0) lines.push("", "_None._");
  else {
    lines.push("");
    for (const c of repo.review_comments) {
      lines.push(`- @${c.user || "unknown"} on ${c.path || "PR"} at ${c.updated_at}: ${c.body}`);
      lines.push(`  ${c.html_url}`);
    }
  }
  lines.push("");
  lines.push(`### Failed workflow runs (${repo.failed_runs.length})`);
  if (repo.failed_runs.length === 0) lines.push("", "_None._");
  else {
    lines.push("");
    for (const r of repo.failed_runs) {
      lines.push(`- **${r.name}** on \`${r.head_branch || "?"}\` (${r.event}) — ${r.display_title || ""}`);
      lines.push(`  started ${r.created_at} · ${r.html_url}`);
    }
  }
  lines.push("");
}

if (errors.length > 0) {
  lines.push(`## Fetch errors (${errors.length})`);
  lines.push("");
  for (const e of errors) lines.push(`- ${e.source}: ${e.message}`);
  lines.push("");
}

console.log(lines.join("\n"));
