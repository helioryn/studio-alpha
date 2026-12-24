#!/usr/bin/env node
// Validate the Studio registry, project paths, instruction files, config and temp hygiene.
// Usage: node scripts/check-registry.mjs
// An empty registry (no projects yet) is valid — add projects as you onboard them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const studioDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const currentHost = process.platform === "darwin" ? "mac" : "linux";
const registryPath = path.join(studioDir, "registry", "projects.json");

function expandHome(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

const errors = [];
const warnings = [];

let registry;
try {
  registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
} catch (error) {
  console.error(`Cannot read registry: ${error.message}`);
  process.exit(1);
}

if (!Array.isArray(registry.projects)) {
  errors.push("registry.projects must be an array (empty is fine)");
}

const ids = new Set();
const aliases = new Map();

for (const project of registry.projects ?? []) {
  const label = project.id || "(missing id)";
  for (const field of ["id", "name", "kind", "status", "path"]) {
    if (typeof project[field] !== "string" || !project[field].trim()) {
      errors.push(`${label}: missing required string field "${field}"`);
    }
  }
  if (project.id) {
    if (ids.has(project.id)) errors.push(`duplicate project id: ${project.id}`);
    ids.add(project.id);
  }

  if (!Array.isArray(project.aliases) || project.aliases.length === 0) {
    errors.push(`${label}: aliases must be a non-empty array`);
  } else {
    for (const alias of project.aliases) {
      const key = String(alias).trim().toLowerCase();
      if (!key) {
        errors.push(`${label}: empty alias`);
        continue;
      }
      if (aliases.has(key) && aliases.get(key) !== project.id) {
        errors.push(`alias "${alias}" is shared by ${aliases.get(key)} and ${project.id}`);
      }
      aliases.set(key, project.id);
    }
  }

  if (project.host && project.host !== currentHost) {
    warnings.push(`${label}: lives on host "${project.host}"; path check skipped on ${currentHost}`);
  } else if (project.path) {
    const projectPath = expandHome(project.path);
    if (!fs.existsSync(projectPath)) {
      errors.push(`${label}: path does not exist: ${projectPath}`);
    } else if (!fs.statSync(projectPath).isDirectory()) {
      errors.push(`${label}: path is not a directory: ${projectPath}`);
    } else {
      for (const rel of project.instructions ?? []) {
        if (!fs.existsSync(path.join(projectPath, rel))) {
          errors.push(`${label}: instruction file not found: ${rel}`);
        }
      }
    }
  }

  if (project.managed === true && !project.repo) {
    warnings.push(`${label}: managed project has no GitHub repo configured`);
  }
  if (project.repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(project.repo)) {
    errors.push(`${label}: repo should be "owner/name", got "${project.repo}"`);
  }
}

for (const old of registry.superseded ?? []) {
  const label = `superseded:${old.id || old.path || "(unknown)"}`;
  for (const field of ["id", "path", "replaced_by"]) {
    if (typeof old[field] !== "string" || !old[field].trim()) {
      errors.push(`${label}: missing required string field "${field}"`);
    }
  }
  if (old.host && old.host !== currentHost) {
    // Checkout lives on another host; absence here is expected.
  } else if (old.path) {
    const oldPath = expandHome(old.path);
    if (!fs.existsSync(oldPath)) {
      warnings.push(`${label}: path not present on this machine: ${oldPath}`);
    }
  }
  if (old.replaced_by && !ids.has(old.replaced_by)) {
    errors.push(`superseded: replaced_by "${old.replaced_by}" is not a registered project id`);
  }
}

let config = null;
try {
  config = JSON.parse(fs.readFileSync(path.join(studioDir, "opencode.jsonc"), "utf8"));
} catch (error) {
  errors.push(`opencode.jsonc is not plain valid JSON: ${error.message}`);
}
if (config && !config.default_agent) {
  warnings.push("opencode.jsonc has no default_agent");
}
if (config?.default_agent) {
  const agentFile = path.join(studioDir, ".opencode", "agents", `${config.default_agent}.md`);
  if (!fs.existsSync(agentFile)) {
    errors.push(`default_agent "${config.default_agent}" has no definition at ${agentFile}`);
  }
}

for (const role of ["studio", "chief", "webmaster", "engineer", "uiux", "reviewer", "radar"]) {
  const agentFile = path.join(studioDir, ".opencode", "agents", `${role}.md`);
  if (!fs.existsSync(agentFile)) errors.push(`missing agent definition: ${role}.md`);
}

// Notifications config is optional; validate only when present.
const notificationsPath = path.join(studioDir, "config", "notifications.json");
if (fs.existsSync(notificationsPath)) {
  try {
    const notifications = JSON.parse(fs.readFileSync(notificationsPath, "utf8"));
    const webhook = notifications.webhook ?? {};
    if (webhook.enabled) {
      if (typeof webhook.url !== "string" || !webhook.url.trim()) {
        errors.push("notifications.webhook.url is required when the webhook is enabled");
      }
    }
  } catch (error) {
    errors.push(`cannot read config/notifications.json: ${error.message}`);
  }
}

// Disk and temp hygiene warnings (see AGENTS.md -> Disk and temp hygiene).
function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const entryPath = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) {
          stack.push(entryPath);
        } else if (entry.isFile()) {
          total += fs.statSync(entryPath).size;
        }
      } catch {
        // Ignore files that vanish or cannot be read.
      }
    }
  }
  return total;
}

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
try {
  const stats = fs.statfsSync("/tmp");
  const total = stats.blocks * stats.bsize;
  const available = stats.bavail * stats.bsize;
  const usedPct = total > 0 ? ((total - available) / total) * 100 : 0;
  if (usedPct >= 70) {
    warnings.push(
      `/tmp is ${usedPct.toFixed(0)}% full (${(available / MIB).toFixed(0)} MiB free) — ` +
        "clean stale Studio scratch before builds/reviews; put task scratch in work/.tmp/<task-id>/"
    );
  }
} catch {
  // statfs unavailable on this platform; skip the usage warning.
}
for (const [label, dir, limit] of [
  ["/tmp/opencode", "/tmp/opencode", 256 * MIB],
  ["work/.tmp", path.join(studioDir, "work", ".tmp"), GIB],
]) {
  if (!fs.existsSync(dir)) continue;
  const bytes = dirSize(dir);
  if (bytes > limit) {
    warnings.push(
      `${label} holds ${(bytes / MIB).toFixed(0)} MiB of scratch (> ${(limit / MIB).toFixed(0)} MiB) — ` +
        "clean completed task/review temp dirs (AGENTS.md Disk and temp hygiene)"
    );
  }
}

for (const warning of warnings) console.warn(`warning: ${warning}`);
for (const error of errors) console.error(`error: ${error}`);

if (errors.length > 0) {
  console.error(`\nRegistry check failed with ${errors.length} error(s).`);
  process.exit(1);
}

console.log(
  `Registry OK — ${(registry.projects ?? []).length} project(s), ${aliases.size} alias(es), ` +
    `${(registry.superseded ?? []).length} superseded checkout(s).`
);
