#!/usr/bin/env node
/**
 * Send an urgent Studio notification to the owner through a configured webhook.
 *
 * Disabled by default: configure config/notifications.json (copy
 * config/notifications.example.json) with webhook.enabled = true and a URL.
 * The API key name comes from webhook.api_key_env (read from the environment at
 * send time, never printed or copied). Only kind, subject, timestamp and
 * provider result are written to the local audit log.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const studioDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.join(studioDir, "config", "notifications.json");
const examplePath = path.join(studioDir, "config", "notifications.example.json");
const logPath = path.join(studioDir, "work", "notifications.log");

const KIND_PREFIX = {
  alert: "[STUDIO ALERT]",
  incident: "[STUDIO INCIDENT]",
  decision: "[STUDIO DECISION NEEDED]",
  resolved: "[STUDIO RESOLVED]",
  test: "[STUDIO TEST]",
};

function expandHome(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function parseArgs(argv) {
  const opts = { kind: "alert", subject: "", body: "", file: null, dryRun: false, idempotencyKey: null, test: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--kind") opts.kind = argv[++i];
    else if (arg === "--subject") opts.subject = argv[++i] ?? "";
    else if (arg === "--body") opts.body = argv[++i] ?? "";
    else if (arg === "--body-file") opts.file = argv[++i] ?? null;
    else if (arg === "--idempotency-key") opts.idempotencyKey = argv[++i] ?? null;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--test") opts.test = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: node scripts/notify-owner.mjs --kind incident|decision|resolved|alert [--subject TEXT] [--body TEXT | --body-file FILE] [--idempotency-key KEY] [--dry-run]
       node scripts/notify-owner.mjs --test [--dry-run]

Reads body from stdin when neither --body nor --body-file is given.
Kinds: incident, decision, resolved, alert, test. Disabled by default (see config/notifications.example.json).`);
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (!Object.hasOwn(KIND_PREFIX, opts.kind)) {
    console.error(`Invalid --kind "${opts.kind}". Use one of: ${Object.keys(KIND_PREFIX).join(", ")}`);
    process.exit(2);
  }
  return opts;
}

function sanitizeError(text) {
  return String(text || "")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/\s+/g, " ")
    .slice(0, 500);
}

function appendLog(entry) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
  } catch {
    // Delivery matters more than the local audit log.
  }
}

const opts = parseArgs(process.argv.slice(2));
let config = {};
if (fs.existsSync(configPath)) {
  config = JSON.parse(fs.readFileSync(configPath, "utf8"));
} else if (fs.existsSync(examplePath)) {
  config = JSON.parse(fs.readFileSync(examplePath, "utf8"));
}
const webhook = config.webhook ?? {};

if (opts.test) {
  opts.kind = "test";
  opts.subject = opts.subject || "Notification channel test";
  opts.body =
    opts.body ||
    [
      "This is a test of the Studio urgent notification channel.",
      "",
      "If you received this, Studio can notify you about major incidents and owner decisions.",
      `Time: ${new Date().toISOString()}`,
      "No action is needed.",
    ].join("\n");
}

if (!opts.body && opts.file) opts.body = fs.readFileSync(expandHome(opts.file), "utf8");
if (!opts.body && !process.stdin.isTTY) opts.body = fs.readFileSync(0, "utf8");
opts.subject = opts.subject.trim();
opts.body = opts.body.trim();

if (!opts.subject) {
  console.error("Missing --subject");
  process.exit(2);
}
if (!opts.body) {
  console.error("Missing body (use --body, --body-file, or stdin)");
  process.exit(2);
}
if (!webhook.enabled || !webhook.url) {
  console.error("Notifications are disabled. Copy config/notifications.example.json to config/notifications.json and set webhook.enabled=true with a webhook.url.");
  process.exit(1);
}

const prefix = KIND_PREFIX[opts.kind];
const subject = opts.subject.startsWith(prefix) ? opts.subject : `${prefix} ${opts.subject}`;
const text = [
  opts.body,
  "",
  "—",
  "Studio",
  "Sent automatically by the Studio Master.",
  "Details: work/ledger.md in the Studio folder.",
].join("\n");

const planned = {
  to: webhook.url,
  subject,
  kind: opts.kind,
  text,
};

if (opts.dryRun) {
  console.log(JSON.stringify({ dry_run: true, ...planned }, null, 2));
  process.exit(0);
}

const envName = webhook.api_key_env || "STUDIO_NOTIFY_API_KEY";
const apiKey = process.env[envName] || null;
const headers = { "Content-Type": "application/json" };
if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;

let response;
let raw = "";
try {
  response = await fetch(webhook.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ subject, text, kind: opts.kind }),
  });
  raw = await response.text();
} catch (error) {
  const message = sanitizeError(error?.message || error);
  appendLog({ at: new Date().toISOString(), kind: opts.kind, subject, status: "failed", error: message });
  console.error(`Notification send failed: ${message}`);
  process.exit(1);
}

if (!response.ok) {
  const message = sanitizeError(raw || `HTTP ${response.status}`);
  appendLog({ at: new Date().toISOString(), kind: opts.kind, subject, status: "failed", http_status: response.status, error: message });
  console.error(`Notification send failed (HTTP ${response.status}): ${message}`);
  process.exit(1);
}

appendLog({ at: new Date().toISOString(), kind: opts.kind, subject, status: "sent", http_status: response.status });
console.log(`Notification sent — ${subject}`);
