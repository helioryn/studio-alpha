# Studio Dashboard

Standalone dashboard and plugin-structured **control plane** for Studio, served from
Python's standard library (no pip installs, no Node build step, no external assets).
It runs in the browser with plain HTML/CSS/vanilla JS and stores its runtime data under
`~/.local/share/studio-alpha` (override with `DASH_DATA_DIR`).

## Run

From this folder (`dashboard/`):

```sh
python3 -m studiodashboard
```

Then open <http://127.0.0.1:4320/>. The installer (`../install.sh`) sets it up with a
PIN and a background service for you.

```sh
PORT=4399 HOST=127.0.0.1 STUDIO_DIR=~/studio-alpha/studio python3 -m studiodashboard
```

## Requirements

- **Python 3.9+** (tested on 3.13) with the standard library only.
- **OpenCode CLI** (optional but needed for Ask / The Floor / decision wakes):
  installed at `~/.opencode/bin/opencode` or on `PATH`; `OPENCODE_BIN` overrides.
  Without a configured provider API key (OpenCode Go, OpenCode, or your own
  provider's console key), Ask cannot reply.
- **git** and an authenticated **`gh` CLI** (optional): GitHub panels/cards, release
  stats and CI retry show an honest `unavailable` / `not configured` state without them.
- **node** (optional): Studio scripts (`github-radar.mjs`, `sitrep.mjs`) run through
  the Actions plugin; missing scripts or node are reported honestly.

## Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address. Loopback only by default. |
| `PORT` | `4320` | TCP port (`0` picks a free port). |
| `DASH_PIN` | unset | PIN gate. **Enforced when `HOST` is beyond loopback** (e.g. `0.0.0.0`). |
| `STUDIO_DIR` | `~/studio-alpha/studio` | Studio control folder. Reads `work/ledger.md`, `work/radar-state.json`, `registry/projects.json`, `scripts/`. Writes `work/decisions.md` (append) and `work/inbox/owner-decisions/*.json`. |
| `DASH_DATA_DIR` | `~/.local/share/studio-alpha` | Dashboard runtime data: `chat.json`, `audit.jsonl`, `settings.json`, `jobs/`, `release-stats.json`, last-known caches (`status-last.json`, `floor-last.json`, `usage-last.json`, `monitor-last.json`). |
| `DASH_CACHE_TTL` | `120` | Default cache lifetime in seconds (overridable at runtime in Settings). |
| `OPENCODE_BIN` | `~/.opencode/bin/opencode`, else `opencode` | OpenCode CLI used for Ask/Decisions/The Floor (argv only). |
| `STUDIO_AGENT` | `studio` | Default OpenCode agent for dashboard sessions. |
| `STUDIO_MODEL` | `auto` | `auto` = OpenCode's configured default model; or `provider/model[#variant]`. |
| `STUDIO_RELEASE_REPO` | unset | `owner/name` for the Releases stats plugin. Unset → honest `not_configured`. |
| `STUDIO_RELEASE_DIR` | unset | Local git checkout for the Releases stats plugin. |
| `STUDIO_SITE_URL` | unset | Optional site URL checked by Monitor's Live surfaces section (unset → no site check). |
| `STUDIO_APPCAST_URL` | unset | Optional XML appcast feed shown in Status and checked by Monitor (unset → not configured). |
| `STUDIO_DEPLOY_REPO` | unset | Optional GitHub repo for the Status deploy signal. |
| `STUDIO_DEPLOY_WORKFLOW` | unset | Optional workflow name filter for the deploy signal. |
| `ASK_TIMEOUT_SECONDS` | `600` | Per-reply timeout for Ask (1–3600). |
| `WAKE_TIMEOUT_SECONDS` | `60` | Timeout per `opencode api` call (1–600). |
| `ACTION_TIMEOUT_SECONDS` | `120` | Timeout for radar/sitrep scripts (1–600). |
| `ASK_POLL_INTERVAL` | `1.0` | Seconds between OpenCode message polls (0.05–30). |
| `DASH_WRITE_MIN_INTERVAL` | `2.0` | Minimum seconds between writes per IP (0 disables). |
| `DECISION_SNOOZE_HOURS` | `24` | Default snooze window for a `later` decision (1–168). |
| `GH_BIN` | `gh` | `gh` executable path. |
| `NODE_BIN` | `node` | `node` executable path. |

Runtime-editable settings live in `DASH_DATA_DIR/settings.json` (validated): plugin
enable/disable for non-core plugins, `ask_model` (`auto` by default = OpenCode's default
model, or an explicit `provider/model[#variant]`), `studio_agent`, `cache_ttl`.

## Access from laptop + phone (LAN / Tailscale only)

Bind beyond loopback and set a PIN:

```sh
HOST=0.0.0.0 DASH_PIN=choose-a-pin python3 -m studiodashboard
```

Open `http://<host-LAN-IP-or-Tailscale-name>:4320/` and enter the PIN once (the unlock
page sets an HttpOnly cookie). **Never port-forward this server or expose it publicly.**
Use only a trusted home LAN or tailnet and always set `DASH_PIN` when binding beyond
loopback. With `HOST` loopback (default) the PIN gate is not enforced.

PIN gate details: every `/api/**` and `/plugins/**` route accepts `X-DASH-PIN: <pin>` or
the `dash_auth` cookie set by `POST /api/unlock` (`{"pin": "..."}`). Page/static requests
show an unlock page (HTTP 401) until unlocked. `GET /api/health` stays reachable without
credentials (no data). Cookies are signed per process; failed unlocks are throttled
(10 per IP per 60 s → 429 with `Retry-After`). Cookie is `HttpOnly`, `SameSite=Lax`, and
adds `Secure` when `X-Forwarded-Proto: https`.

## Plugins

Built-in plugins are discovered from `studiodashboard/plugins/<id>/`
(`plugin.json` manifest, optional `backend.py` with `register(ctx)`, optional `static/`
panel assets served at `/plugins/<id>/...` with a strict CSP).

| Plugin | What it does | Capabilities |
|---|---|---|
| `status` | Presence, ledger tasks, waiting-on-owner, checks, releases, optional appcast/deploy, disk | read |
| `activity` | Recent activity river: radar sweeps, active tasks, decisions, audit log | read |
| `releases` | Release stats for the configured repo/checkout: tags/cadence (first tag from git), PR categories, issues, code size by extension, generic README facts (intro, platform badge, sections, feature bullets, word count), Markdown report | read |
| `ask` | Ask the Master: chat thread backed by a dedicated OpenCode session (FIFO queue, streaming, stop) | read, wake-session |
| `floor` | The Floor: live agent/session mesh of bare icon lanes (task/project, waiting state, word-driven shuttle, calm "No agents running at this time." empty state), quiet resting roster orbs for core agents (never buried in hubs), particle flow along parent edges, and a Tasks rail (running / waiting / backlog from the ledger) + incremental activity feed (read-only OpenCode API) | read |
| `usage` | Usage & Optimizations: token usage, cost and cache efficiency from the read-only OpenCode API with per-agent / per-project / per-task rollups, top sessions, daily activity series and the measured optimizations ledger | read |
| `monitor` | Monitor: read-only local health — services, server load/disks/processes, agents & sessions, records and optional live surfaces, with history sparklines | read |
| `decisions` | Your move: answer Waiting-on-owner items; records decision + wakes the Master | read, write-studio, wake-session |
| `actions` | Radar sweep, sitrep, retry failed CI (registry-managed repos), audit list | read, run-script, github-rerun |
| `settings` | Core settings: plugins, model/agent, cache TTL, capabilities, health checks, overview, audit | read, settings |

`core: true` plugins (only `settings`) cannot be disabled. Capabilities are declared in
each manifest and enforced by the plugin host; plugin routes are namespaced
`/api/plugins/<id>/...`. Every plugin route is behind the PIN gate when active; every
`POST` requires JSON content-type, same-origin `Origin` (when sent), a bounded body, and
is rate-limited per IP. Subprocesses are argv-only (never a shell), bounded by a timeout
and killed by process group on timeout/shutdown.

### The Floor — snapshot `tasks` / `tasks_rev`

The Floor snapshot adds a read-only task list built from `$STUDIO_DIR/work/ledger.md`
(cached ~5 s, bypassed by `refresh=1`); it is **snapshot-only** and never included in
`/feed` (the snapshot refresh covers it; the client preserves it across feed merges):

```json
"tasks_rev": "<12-hex sha256 of the task list content>",
"tasks": {
  "ok": true, "available": true, "error": null, "updated_at": "2026-12-24T03:26:59Z",
  "counts": {"running": 1, "waiting": 2, "backlog": 0},
  "groups": {
    "running": [{"id": "T-20261224-001", "title": "…", "projects": ["demo"], "owner": "engineer", "status": "in progress — …", "section": "active"}],
    "waiting": [{"id": "waiting-1", "title": "…", "projects": ["demo"], "owner": "owner", "status": "amber", "section": "waiting"}],
    "backlog": []
  }
}
```

- **Classification:** Active rows are classified from the Status cell (leading status phrase
  first, then the whole cell): running (`in progress` / `in review` / `review` / `building` /
  `dispatched` / `investigating`), waiting (`waiting` / `blocked` / `on hold` / `awaiting` /
  `paused`), backlog (`queued` / `backlog` / `planned` / `proposal` / `idea(s)` / `discussing`
  / `not approved`); ignored (`done` / `merged` / `dropped` / `verified` / `closed` /
  `rejected`). Ambiguous or unmatched rows are skipped, never guessed. `Waiting on owner` and
  `Blocked` table rows join the waiting group with stable `waiting-N` / `blocked-N` ids.
- **Text + projects + caps:** titles/status/owner are flattened plain text, redacted and
  truncated; `projects` are normalised through the user's `registry/projects.json` ids/aliases
  (unknown ids stay as-is when the registry is absent); duplicate rows collapse; ids sort
  descending naturally (numeric suffixes compare as numbers); at most 50 rows per group
  (`MAX_TASKS_PER_GROUP`) while `counts` keep true totals (capped groups show "Showing X of Y").
  Ledger reads are capped at 1 MiB (`LEDGER_READ_BYTES`). Missing/unreadable ledger →
  `ok: false, available: false, error: "ledger not found" | "cannot read ledger"`, zero counts.
- **UI:** the Tasks rail (`plugins/floor/static/floor-tasks.js` pure helpers +
  `panel.js`/`panel.css`) sits in its own column outside the SVG stage and particle canvas:
  desktop 296 px expanded / 56 px collapsed tab, phone collapsed one-line summary; groups
  Running/Waiting/Backlog with group empty labels, per-row id/project chips/title/owner/status,
  task detail sheet using the shared floor sheet, honest unavailable/loading/last-known states,
  ≥44 px targets, polite announcements on real count changes, reduced-motion support. The
  particle overlay (`floor-particles.js`, pure model + canvas) flows along existing
  `parent_id` edges with density/speed driven by the child's real state and a static dot frame
  under reduced motion or when stale. No extra polling; self-only assets, strict CSP.

### The Floor — core roster (`roster: true`)

Core agent ids are `studio`, `chief`, `engineer`, `webmaster`, `uiux`, `viz`,
`reviewer`, `radar`. For each core id the **latest non-archived** session in the fetched
`/api/session` pages (by `time.updated`; ties broken by session id) is always included and
marked `roster: true` (every other node carries `roster: false`). The identity map includes
`viz` → **Viz** (icon `bot`, colour `#5fd4f4`, mapped to the `cyan` UI class — not stone
and not Webmaster's teal).

- **Bypass rules:** roster nodes bypass the `window_hours` filter and the `limit` cap.
  Normal selection runs first (active nodes + in-window nodes, capped at `limit`); any
  roster node not already selected is then appended, deduped by `session_id`, in the
  existing order (active first, then most recently updated), so the result is
  deterministic (`limit=1` still includes every roster rep; a roster node that *is* within
  the window/limit keeps its normal position).
- **In-window core sessions:** if the latest session is already in-window it is the roster
  rep as usual and is also marked `roster: true`; older sessions of the same agent stay
  `roster: false` (and still obey the window/limit rules).
- **Honest data:** roster nodes are real sessions — real `state` (e.g. `idle` for an old
  coordination session), real `active`, `activity`/`activity_error`/`activity_skipped`,
  timestamps and project/task derivation come from the normal paths. Archived sessions
  never qualify; a core agent with no non-archived session has no roster node. Counts stay
  real: `filters.total_sessions` is unchanged (all fetched sessions),
  `filters.included == len(agents)` includes roster nodes, `filters.active` counts real
  active sessions.
- **Stale/disk path:** the persisted `floor-last.json` agents include the `roster` flag,
  and on the unavailable/disk fallback (`stale_agents`) the same bypass applies, so an old
  core rep stays visible while OpenCode is down. `/feed` carries `roster` on every node
  like the snapshot; the roster flag is part of the revision signature, so a newer
  session taking over the roster slot produces feed deltas.
- **Malformed cache safety:** a hand-edited/malformed `floor-last.json` agent never 500s —
  non-dict `timestamps` are treated as `{}`, non-numeric `updated_ms` as `0`, and only a
  literal `roster: true` counts as roster.
- **Roster resting orbs (UI):** nodes marked `roster: true` that are not foreground
  (idle/error/unknown) become their own quiet **resting** orb — role icon in a 2px hollow
  identity-colour ring at low opacity, no glow and no pulse (shape cue
  `data-ring="hollow"`, never colour-only) with a small name caption — laid out in a quiet
  roster band below the graph pods and never buried in project idle hubs. Working/waiting/
  blocked roster nodes behave as foreground/waiting as before; existing context nodes and
  edges stay real (resting roster nodes keep `parent_id` edges, static unless the child is
  working), and non-roster idle sessions still cluster into hubs. Resting roster orbs stay
  visible under the calm card (calm + roster row beneath it) and as a "Roster · N resting"
  row in list/phone mode; a zero-session install shows only the calm card (no invented
  orbs). Hover/aria carry name, role, state (`resting`, plus the underlying non-idle state
  when relevant), `roster`, project, task and last-seen time from `timestamps.updated_ms`
  (deterministic UTC absolute without a clock); the detail sheet shows
  `roster · last seen <relative> · <absolute>` and lists roster reps in the resting-sessions
  sheet.
- **Exact shape (resting roster node):**

  ```json
  {
    "id": "ses_example0000chief0000000001",
    "session_id": "ses_example0000chief0000000001",
    "title": "Studio coordination",
    "agent": "chief", "name": "Chief", "role": "Chief",
    "icon": "compass", "colour": "#c792ea", "identity_source": "map",
    "state": "idle", "active": false, "listed": true, "roster": true,
    "outcome": "succeeded", "parent_id": null,
    "location": {"directory": "~/studio-alpha/studio", "project": {"id": "studio", "label": "Studio", "matched": false}},
    "project": {"id": "studio", "label": "Studio", "matched": false, "source": "title-alias"},
    "task": null, "activity": null, "activity_error": null, "activity_skipped": false,
    "timestamps": {"created_at": "2026-12-23T05:33:45Z", "updated_at": "2026-12-23T06:43:49Z", "busy_at": "2026-12-23T05:33:45Z", "idle_at": "2026-12-23T05:34:08Z", "updated_ms": 1798008229537},
    "rev": 47
  }
  ```

### Monitor — `monitor` (capability `read`)

Local health monitor as a read-only plugin (nav label **Monitor**, order 27, icon `shield-check`,
pane kind `floor` order 27): services, server load/disks/processes/database, agents & sessions,
record hygiene and optional live-surface checks. Naming is brand-neutral (UI copy says "the
dashboard", "agents", "sessions", "services"; no old product names). Every section degrades
independently and carries `status: good|warn|bad|unavailable`; every state renders as glyph +
label + shape (✓ Good / ! Warning / ✕ Issue / ○ Unavailable), never colour alone.

- **Route:** `GET /api/plugins/monitor` → `{ok, schema, generated_at, last_updated, available,
  stale, status, error, poll: {interval_ms: 20000, cache_ttl_seconds: 15}, thresholds, history,
  sections: {services, server, agents, records, surfaces}}` (`?refresh=1` bypasses the 15 s cache
  and forces a fresh surface probe). Read-only: the only write is the bounded
  `monitor-last.json` cache; live-surface checks are optional non-fatal HTTP HEADs.
- **Services:** `systemctl --user show studio-alpha.service` (fallback: local `/api/health`
  self-check when the port is known), failed user units (failed `.service` units are `bad`;
  failed `.scope`/transient units are listed neutrally), recent journal lifecycle events (24 h,
  ≤ 8), and parsed `ss -ltnp` LISTEN ports against an expected-port map (22 ssh, the dashboard
  port/4320, 49374 opencode local, loopback-only listeners); unexpected public ports are `warn`.
- **Server:** load average (1/5/15) vs CPU count (warn > 0.9×, bad > 1.5×), memory (warn ≥ 85 %,
  bad ≥ 95 %) and swap (warn ≥ 50 %, bad ≥ 85 %), disks `/` + `/home` (warn ≥ 75 %, bad ≥ 90 %)
  and `/tmp` (warn ≥ 70 %, bad ≥ 90 %), top CPU processes from `/proc` (interval CPU on repeat
  collections, lifetime average on the first; long-running hog = ≥ 80 % for ≥ 10 min → warn,
  bad at ≥ 95 %, ≥ 30 min or the known `python3 -c "while True …"` loop pattern), and the OpenCode
  DB size (`~/.local/share/opencode/opencode.db`, WAL shown) + growth from history samples
  (needs ≥ 30 s span; warn ≥ 250 MiB/h, bad ≥ 1 GiB/h).
- **Agents & sessions:** read-only `opencode api GET /api/session` (latest 100, `order=desc`) and
  `/api/session/active` — active/working/blocked/idle/error counts (never guesses idle when the
  active source fails) — plus bounded context-window checks (active + recent sessions, ≤ 6,
  `/api/experimental/session/<id>/context/usage`; warn ≥ 60 % / critical ≥ 80 % defaults).
  Unavailable API degrades honestly to `warn` with the real error.
- **Records:** read-only `$STUDIO_DIR/work/ledger.md` (active rows + waiting-on-owner + blocked
  counts, `Last updated` age; waiting/blocked > 0 or ledger older than 24 h → `warn`), bounded
  `$STUDIO_DIR/work/.tmp` entry/size/stale scan (stale > 48 h or total > 2 GiB → `warn`), and
  `git -C <repo> worktree list --porcelain` for the workspace, optional `STUDIO_RELEASE_DIR`
  checkout and the dashboard checkout (2 s timeout each; failures degrade to notes).
- **Surfaces:** optional HEAD checks of `STUDIO_SITE_URL` (id `site`) and `STUDIO_APPCAST_URL`
  (id `appcast`) (2 s timeout, concurrent, cached 5 min; HTTP error → `warn`, unreachable →
  `unavailable`, never blocks the panel on failure). Unset → no live checks configured. GitHub
  main CI is only displayed when a cached value exists — no `gh` subprocess is spawned here.
- **History / last-known:** `monitor-last.json` (schema 1, `ring` of 60 compact samples
  `{ts, epoch, overall, load1/5/15, cores, mem/swap/disk %, db_size, active_sessions, context_max,
  failed_services, hogs}` + `last_snapshot`) written atomically at most every 30 s (512 KB cap).
  On a failed collection the last-known snapshot is served with `available: false, stale: true`,
  original `last_updated` and the error. The panel shows sparklines from `history` (load, memory,
  disk, active sessions, max context; `role="img"` with aria labels) and "Collecting history…"
  until ≥ 2 samples exist. Polls every 20 s and pauses while the tab is hidden; `onRefresh` forces
  `?refresh=1`.
- **Files:** `plugin.json`, `backend.py` (thin wrapper around `studiodashboard/monitor.py`),
  `static/panel.js`, `static/monitor-model.js` (pure UMD formatting/sparkline/state model),
  `static/panel.css` (tokens only; tables collapse to labelled cards at ≤ 600 px; reduced motion
  disables animation/transition).
- **Tests:** `tests/test_monitor.py` (thresholds, parsers for loadavg/meminfo/proc/ss/systemctl/
  journal/worktrees/ledger/scratch, process scan + hog flags, full mocked collection, history ring
  + write throttle + reload, stale fallback, surfaces TTL + unconfigured state, API route +
  assets); `tests/js/monitor.test.mjs` (formatting, state metadata, sparkline geometry/aria, status
  priority); `tests/test_ui_static.py` adds the Monitor manifest, CSP-safe panel/model, tokens,
  AA contrast pairs, CSS budget, phone table collapse, reduced-motion and brand-neutral naming
  checks.

### Usage — `usage` (capability `read`)

Read-only token usage, cost and cache efficiency from the OpenCode API, with per-agent /
per-project / per-task rollups and the local **optimizations ledger**. No prompts, message text or
secrets are read or returned — only counts, costs, redacted titles (≤120 chars) and task/project
labels. Cost comes from OpenCode's own `cost` field; no prices are ever invented.

| Method | Path | Payload / response |
|---|---|---|
| `GET` | `/api/plugins/usage` | Usage snapshot (cached 60 s for available payloads, 10 s for unavailable; `refresh=1` bypasses). Query: `window=all` (default) \| `today` (UTC midnight) \| `7d` \| `30d`; invalid → `400 {"error": "invalid_window"}`. |

**Sources.** `GET /api/experimental/session/stats` (optional `from=<epoch ms>` for non-`all`
windows) is authoritative for totals/series/range; `GET /api/session` (paged `limit=500&order=desc`
+ `cursor.next`, up to 10 pages) feeds rollups. Per-session project/task/identity derivation
reuses The Floor's rules (`studiodashboard/floor.py`, `identity.py`): project from
title-session → task `Project(s):` → title alias → location directory → parent → Studio fallback
(unknown stays unassigned); task from a `T-…` id in the title or inherited from the parent;
`studio` → **Ember**; project-session titles show the project label in `top_sessions`. No messages
are fetched.

**Payload shape:**

```json
{
  "ok": true,
  "available": true,
  "status": "ok",
  "error": null,
  "generated_at": "2026-12-24T07:33:44Z",
  "stale": false,
  "last_success_at": "2026-12-24T07:33:44Z",
  "ttl_seconds": 60,
  "window": {"id": "all", "label": "All time", "is_all": true,
             "from": "2026-05-20T19:57:37Z", "to": "2026-12-24T07:33:44Z",
             "from_ms": 1779307057776, "to_ms": 1798097624368},
  "sources": {
    "stats": {"ok": true, "error": null},
    "sessions": {"ok": true, "error": null, "pages": 4, "returned": 1032, "partial": false},
    "optimizations": {"ok": true, "present": false, "error": null}
  },
  "totals": {
    "tokens": {"input": 302160636, "output": 27618059, "reasoning": 23136213,
               "cache_read": 12266581324, "cache_write": 29556543,
               "total_input": 12598298503, "total": 12649052775},
    "cost": 152.4664,
    "sessions": 344, "subagents": 687, "prompts": 5311, "steps": 59986,
    "tool_calls": {"total": 82886, "succeeded": 81239, "failed": 1645, "unfinished": 2},
    "active_days": 78, "streak": 16,
    "basis": "stats"
  },
  "cache": {
    "hit_ratio": 0.976, "cache_read_share": 0.9698,
    "cache_read": 12266581324, "cache_write": 29556543, "input_uncached": 302160636,
    "estimated_input_saved_tokens": 12266581324
  },
  "by_agent": [
    {"agent": "engineer", "name": "Engineer", "role": "Engineer", "icon": "wrench",
     "colour": "#4f8cff", "sessions": 78, "cost": 1.9,
     "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache_read": 0,
                "cache_write": 0, "total_input": 0, "total": 0}}
  ],
  "by_project": [
    {"project": "demo", "label": "Demo", "matched": true, "sessions": 98, "cost": 1.85,
     "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache_read": 0,
                "cache_write": 0, "total_input": 0, "total": 0}}
  ],
  "by_task": [
    {"task_id": "T-20261224-101", "title": "Usage & Optimizations: …",
     "project": "studio-dash", "project_label": "Studio Dashboard",
     "sessions": 3, "cost": 0.12,
     "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache_read": 0,
                "cache_write": 0, "total_input": 0, "total": 0}}
  ],
  "top_sessions": [
    {"id": "ses_…", "title": "T-101 Usage plugin backend", "agent": "engineer",
     "name": "Engineer", "role": "Engineer", "icon": "wrench", "colour": "#4f8cff",
     "project": "studio-dash", "project_label": "Studio Dashboard",
     "task_id": "T-20261224-101", "cost": 0.0143,
     "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache_read": 0,
                "cache_write": 0, "total_input": 0, "total": 0},
     "created_at": "2026-12-24T07:31:00Z", "updated_at": "2026-12-24T07:33:00Z"}
  ],
  "series": [{"date": "2026-12-23", "steps": 2193}, {"date": "2026-12-24", "steps": 2965}],
  "optimizations": {"updated_at": null, "entries": [],
                    "note": "no measured optimizations recorded yet"}
}
```

- **Tokens object** (used in `totals.tokens` and every rollup/top session): `input`, `output`,
  `reasoning`, `cache_read`, `cache_write`, `total_input` (= input + cache_read + cache_write),
  `total` (= total_input + output + reasoning). Linux/UI may abbreviate; the backend never rounds
  token counts. Costs are rounded to 4 decimals; ratios to 4 decimals.
- **Cache efficiency (`cache`):** `hit_ratio = cache_read / (input + cache_read)`;
  `cache_read_share = cache_read / total`; `input_uncached = input`;
  `estimated_input_saved_tokens = cache_read` — an **estimate only** (1:1 token substitution; no
  currency, no provider price table). `cache_write` is the cache-write token count.
- **Rollups:** `by_agent` groups by raw OpenCode agent id (resolved through `identity.py`;
  unknown ids keep their id, missing agent → `agent: null`, `name: "unknown"`); `by_project` groups
  by derived project id with `project: null, label: "Unassigned", matched: false` for unknown; `by_task`
  lists only sessions with a derived task (capped at 50 by cost; `project`/`project_label` = the most
  common derived project for that task). `sessions` in a rollup counts session records from
  `/api/session` (top-level + subagents), so it can exceed stats `totals.sessions` (top-level only).
  All rollup lists sort by `cost` desc (then token total, then id). `top_sessions` keeps the 15
  highest-cost session records. A `window` other than `all` passes `from=<start>` to the stats
  endpoint and includes whole session records whose updated time is inside the window.
- **Series:** `stats.activity` as sorted `{date, steps}` points (the sparkline data).
- **Totals honesty (`totals.basis`):** `"stats"` when the stats endpoint answered. When stats
  fails but sessions work the panel is `degraded`, `totals.basis = "sessions"` and totals are summed
  from session records (sessions = records without `parentID`, subagents = records with `parentID`,
  `active_days` = distinct updated dates; prompts/steps/tool calls/streak stay `0` and `series` is
  `[]` because they are not derivable from sessions). When sessions fail but stats works the panel
  is `degraded` with stats totals/series and empty rollups.
- **Optimizations ledger** (`optimizations`): read live from
  `$STUDIO_DIR/work/metrics/optimizations.json`:

  ```json
  {
    "updated_at": "2026-12-24T01:00:00Z",
    "entries": [
      {
        "id": "opt-20261224-floor-ttl",
        "title": "Floor snapshot cache TTL 1s→30s",
        "changed": "Floor collection cadence: 1 s live polling → 30 s snapshot reconcile",
        "metric": "polls per minute",
        "before": 60, "after": 2, "delta": -58, "unit": "polls/min",
        "date": "2026-12-23",
        "receipt": "a1b2c3d (T-20261224-001)"
      }
    ]
  }
  ```

  Each entry: `{id, title, changed, metric, before, after, delta, unit, date, receipt}`. `before` /
  `after` / `delta` are numbers or short strings, `unit` is the metric unit, `receipt` names the
  commit/task/PR that proves it (string or list of strings). Only **real measured before/after**
  entries belong here — no guessed multipliers, no prompts. Missing file (or empty `entries`) →
  `entries: []` with `note: "no measured optimizations recorded yet"`; malformed JSON / wrong shape
  / too large (>256 KiB) → `entries: []`, note + `sources.optimizations.ok: false` and
  `status: "degraded"`; entries without any of `title`/`changed`/`metric` are skipped; capped at
  200 entries; text is compacted, truncated and redacted.
- **Honest states:** both OpenCode sources unavailable → `available: false, status: "unavailable"`,
  redacted `error`, zero totals/empty rollups (or the last-known snapshot from
  `usage-last.json` for the same window, marked `stale: true` with `last_success_at`; a corrupt
  or oversized cache is ignored and a window never cached stays honest-zero). One source or the
  optimizations ledger failing → `available: true, status: "degraded"` with `error` and
  `sources.<x>.ok: false`. The optimizations ledger is always read from disk, even when OpenCode is
  down.

**UI (shipped) — Usage & Optimizations panel:** `studiodashboard/plugins/usage/static/` ships
`panel.js` + `panel.css` and the pure, testable view model `usage-model.js`
(`window.StudioUsage`, also `module.exports` for `node --test tests/js/usage.test.mjs`). The panel
uses the shell's `ui.api` client only, loads its stylesheet with `ensureStyle` (no inline
styles/scripts, no external assets, no `.style` mutation — bars, donut and sparkline are SVG
geometry built from model helpers) and renders:

- **Header + window selector** (`role="group"` buttons with `aria-pressed`): All time / Today
  (UTC) / 7 days / 30 days → `GET /api/plugins/usage?window=<id>`; per-window client cache rendered
  immediately then revalidated (request sequence guards stale responses); the shell Refresh button
  calls `&refresh=1` and clears the client cache. The line under the selector shows the window
  label, date range and `generated_at` (or `last known` time when stale); the panel also sets the
  shell's "As of" stamp via `ctx.setAsOf`.
- **KPI row:** cost (USD, OpenCode's own field, amber serif), total tokens (+ total input incl.
  cache), sessions (+ subagents), steps (+ prompts), tool calls (ok · failed, failure rate and
  unfinished in the title) and active days (+ streak). When `totals.basis === "sessions"` (stats
  endpoint failed) steps, prompts, tool calls and streak render `—` with "not derivable from
  session records" instead of a fake 0, and the degraded banner explains the basis.
- **Tokens + cache:** stacked SVG composition bar + rows (cache read, input uncached, cache write,
  output, reasoning; value + share). Cache efficiency block: SVG donut for `hit_ratio`, hit-ratio
  formula, `cache_read_share`, and an **estimated** gold chip on `estimated_input_saved_tokens`
  ("1:1 cache-read token estimate — never a dollar figure; no provider price table is used"), plus
  cache write, uncached input and cache read share. Zero activity renders an honest empty note
  (the zero-length donut arc is omitted so round caps don't paint a dot).
- **Steps per day** SVG sparkline from `series` (`role="img"` + summary aria-label, first/last
  dates and peak caption); empty series explains that stats are unavailable when degraded.
- **Breakdowns** (by agent with identity icon/colour/role, by project incl. unassigned, by task
  capped at 8 rows + "Show all N tasks" `aria-expanded` toggle): cost, tokens, sessions and a
  relative cost bar per row; `by_task` titles are ellipsized with the full text in `title`, and a
  note says rollups count whole session records (including subagents) and may differ from
  headline totals.
- **Top sessions** (highest cost first, up to 15; two columns ≥ 1000 px, one column on phone):
  truncated title (`title` attr), agent identity chip, project/task chips, relative updated time,
  cost and tokens. Long titles truncate, untitled sessions say "Untitled session".
- **Optimizations ledger:** each measured entry shows title, `changed`, `metric`, before → after,
  delta chip with unit, date and `receipt`; empty state shows the backend `note`
  ("No measured optimizations recorded yet") with how to record entries in
  `work/metrics/optimizations.json`; a malformed ledger shows "Optimizations ledger
  unavailable — <error>" (never an empty list masquerading as "no optimizations").
- **Honest states:** loading skeleton (sr-only `role="status"`), fetch-error card + Retry,
  degraded banner listing each failed source and its real error (plus partial-rollups notes when
  session pages were truncated and stats-basis notes when stats failed), unavailable card when
  OpenCode is down (numbers hidden, ledger still read from disk), `stale` last-known banner
  ("Showing last known usage from <time> — live refresh failed: …") with the saved snapshot still
  shown (including saved rollups), and an honest zero-data note on a fresh install. Status chip
  mirrors the state (Live / Degraded / Last known / Unavailable / Loading).

Design: Studio dark-ink + amber presence language, tokens added to `styles.css`
(`--usage-id-*` identity colours, `--usage-tok-*`, `--usage-bar-track`, `--usage-series-*`,
`--usage-card-bg`, `--usage-cost-glow`, `--usage-donut-track`); phone-first grid (KPI cards 2-up
with cost/active-days full width, stacked cards, 44 px window buttons/controls); desktop
1280×900 layout with 3-up KPIs, tokens/cache and agent/project two-column grids; visible
`:focus-visible` rings, polite `ctx.announce` on window/state changes, `role="img"` labels for
charts, and a `prefers-reduced-motion` block disabling the live status-dot breathe and
transitions. The shell top bar tightens tab padding between 761–1400 px and ellipsizes the As-of
stamp so ten plugin tabs still fit beside Refresh at 1280 px. AA contrast pairs for the new
surfaces are asserted in `tests/test_ui_static.py`; CSP/no-external/no-inline checks run over
the new JS/CSS via the shared `_all_js()` / `_all_css()` audit.

### Core routes

| Method | Path | Response |
|---|---|---|
| `GET` | `/api/health` | `{ok, service, version, pin_required, pid}` (open; tells the installer which process owns the port) |
| `POST` | `/api/unlock` | `{pin}` → `{ok: true}` + `dash_auth` cookie (404 when gate inactive) |
| `GET` | `/api/status` | Status payload (cached; `?refresh=1` forces refresh) |
| `GET` | `/api/releases` | Release-stats snapshot (cached; `?refresh=1` forces rebuild) |
| `GET` | `/api/releases/markdown` | Rendered Markdown report of the current snapshot |
| `POST` | `/api/refresh` | Rebuilds both caches and returns `{ok, as_of, status, release_stats}` |
| `GET` | `/api/plugins` | Registry: manifests, enabled, routes, capabilities, core routes, load errors |

### Model selection

`Ask` and decision wakes use **OpenCode's configured default model** when `ask_model` is
`auto` (default). The dashboard resolves it via `opencode api GET /api/model/default`
and falls back to leaving the model unset so OpenCode chooses. Choosing an explicit
`provider/model[#variant]` in Settings pins it; `STUDIO_MODEL` sets the env default.

### Honest degradation

Everything is read-only unless a plugin route says otherwise. Missing `gh`, `node`,
`git`, OpenCode or network never crash a panel: the affected section shows
`unavailable` or `not configured` with the error. Numbers are never invented. No
telemetry, no cloud service, no external runtime assets; runtime data stays on disk
under `DASH_DATA_DIR` and in `$STUDIO_DIR/work/`.

## Last-known caches

So every page still works with the last good state when a model/account quota or a data
source (OpenCode, `gh`, network) is gone, the dashboard persists its last successful
snapshots under `DASH_DATA_DIR` (default `~/.local/share/studio-alpha`; runtime data, not
repo files):

| File | Written by | Contents | Size limit |
|---|---|---|---|
| `status-last.json` | Status `DataCache` | Last successful `/api/status` payload (ledger, radar, open PRs, releases, appcast, deploy, disk) | none beyond the payload |
| `release-stats.json` | Stats `DataCache` | Last successful Releases stats snapshot | none beyond the snapshot |
| `floor-last.json` | `FloorService` | Last successful Floor collection (schema, `generated_at`, revision, identity version, activity limits, redacted `agents`) | ~2 MB (`FLOOR_LAST_MAX_BYTES`); an oversized snapshot skips the write and leaves the previous cache |
| `usage-last.json` | `UsageService` | Last successful Usage payload per window (schema, `generated_at`, `windows.<id>`: window, totals, cache, rollups, top sessions, series) | 512 KB (`USAGE_LAST_MAX_BYTES`); an oversized snapshot skips the write and leaves the previous cache |
| `monitor-last.json` | `MonitorService` | Last Monitor payload (`last_snapshot`) + `ring` of up to 60 compact metric samples (ts, epoch, overall, load, memory/swap/disk %, db size, active sessions, max context, failed services, hogs) | 512 KB (`MONITOR_LAST_MAX_BYTES`); writes throttled to one per 30 s; oversized skips the write |

**Stale semantics.** Successful refreshes write the cache atomically (temp file +
`os.replace`) and keep it fresh in memory for the configured cache TTL (`DASH_CACHE_TTL`,
default 120 s; editable in Settings). When a loader/collection fails, the last good
snapshot is served instead of an empty panel and is marked honestly:

- **Status / Releases:** the response keeps its normal payload and `cache` block gains
  `source: "disk"`, `stale: true` and `refresh_error` (the loader error). The Status and
  Releases panels show their "Showing cached data/snapshot from …" stale banner.
  `?refresh=1` still retries the live source (and, if it fails, returns the stale payload
  with the updated error).
- **The Floor:** a restarted dashboard (or a fresh `FloorService`) with OpenCode
  unavailable loads `floor-last.json` and serves it through the existing stale path:
  `available: false, status: "unavailable", stale: true, last_success_at: <saved generated_at>`,
  with every agent marked `stale: true` (`stale_agents` internally). The persisted agents
  keep their `roster` flag and the stale path applies the same roster bypass (old core
  reps stay visible). The Floor UI shows its "Last known data" / unavailable banners.
  Tasks (`tasks` / `tasks_rev`) stay live from `$STUDIO_DIR/work/ledger.md`; `/feed`
  semantics are unchanged (a reset poll returns the same reset-shaped stale nodes, a
  normal poll returns no agents while unavailable). The next live success overwrites both
  the in-memory and disk cache.
- **Usage:** when both OpenCode sources fail, `usage-last.json` supplies the last known
  payload for the same window: `available: false, status: "unavailable", stale: true,
  last_success_at: <saved generated_at>` with the saved totals/rollups/series (the optimizations
  ledger is still live). A window that was never cached stays honest-zero (`stale: false`); a
  corrupt, wrong-schema or oversized file is ignored. A fresh successful collection overwrites the
  cache atomically (merging windows).
- **Monitor:** on a failed collection (or restart while collection fails) the persisted
  `monitor-last.json` `last_snapshot` is served with `available: false, stale: true`, the saved
  `last_updated` and the error, keeping its sections and history ring for the UI's "Showing the
  last known snapshot" banner. A corrupt/wrong-schema/oversized file is ignored
  (`status: "unavailable", sections: {}`); section-level failures stay live and honest
  (`unavailable` chips with the real error). A fresh success replaces the snapshot atomically.
- **Corrupt or missing cache:** behaves exactly as before — the panel reports
  `unavailable` with the source error, never fake data (`cache.source: "error"` for
  Status/Releases; empty agents with `stale: false` for The Floor). A corrupt
  `floor-last.json` (bad JSON, wrong schema, non-list or malformed agents, oversized file)
  is ignored. Malformed per-agent fields inside an otherwise valid cache are tolerated
  (non-dict `timestamps` → `{}`, non-numeric `updated_ms` → `0`, only a literal
  `roster: true` counts as roster) so a hand-edited cache never 500s.

**No secrets in caches.** The Floor cache stores only the already-redacted agent nodes
(titles, activity tails, shortened paths, identity/project/task fields — never raw OpenCode
messages or secrets). Status/stats caches store the same redacted JSON their endpoints
return.

**How to clear:** stop the dashboard and delete the cache files under `DASH_DATA_DIR`,
e.g. `rm -f "$DASH_DATA_DIR/status-last.json" "$DASH_DATA_DIR/release-stats.json" "$DASH_DATA_DIR/floor-last.json" "$DASH_DATA_DIR/usage-last.json" "$DASH_DATA_DIR/monitor-last.json"`
(or delete just the one you want to reset). They are recreated on the next successful
refresh/collection; until then the pages degrade honestly as unavailable. Deleting them
never touches the live dashboard's other runtime state.

## Tests

```sh
python3 -m unittest discover -s tests -t .
node --test tests/js/core.test.mjs tests/js/floor.test.mjs tests/js/floor-tasks.test.mjs tests/js/usage.test.mjs tests/js/monitor.test.mjs
python3 -m py_compile studiodashboard/*.py studiodashboard/plugins/*/backend.py
```

Tests cover config/PIN, redaction/argv runner/settings store/audit/rate limits, ledger
parsing, release stats + Markdown report, model catalogue/default model, last-known
caches (atomic disk writes, fresh-process disk fallback, stale flags, corrupt/missing
caches, size cap, floor redaction, feed unaffected), The Floor (identity map incl. Viz,
activity extraction, snapshot/feed deltas, project/task derivation, core roster: latest
non-archived session per core id kept outside the window, in-window latest marked roster,
limit bypass, archived/missing agents excluded, stale/disk + reset feed keep roster,
malformed cache agents safe, task list snapshot: status classification, waiting/blocked
rows, markdown strip/redaction, dedupe/sort/caps, cache + `tasks_rev`, feed exclusion,
HTTP routes, particle overlay contract, Tasks rail model/UI contract, roster resting orbs
model/layout/UI contract), Usage: window parsing/bounds (`all`/`today`/`7d`/`30d`, invalid → 400),
token normalisation and cache ratios (zero-safe, dirty input), totals from stats and degraded
totals derived from session records, per-agent (identity map: Ember etc.) / per-project
(title-session, title alias, task Project(s), unknown → unassigned) / per-task (task-file header +
parent inheritance) rollups, top sessions, series, window filtering + `from` passed to stats,
session pagination + partial page failure, stats-only degraded and sessions-only degraded,
unavailable honest zero, stale `usage-last.json` per window (corrupt/wrong-schema ignored),
optimizations ledger valid/missing/malformed/empty (redaction, sanitising, list receipts), secret
redaction in titles, cache TTL + `refresh=1` + short unavailable retry, API
route/validation/registry, and PIN gate; Usage UI model helpers (`usage-model.js`,
`tests/js/usage.test.mjs`): compact token/cost/percent/count formatting (never negative or NaN),
window labels + date ranges, token shares/segments (tiny buckets stay visible, widths sum to the
bar), donut arc geometry, series geometry/aria (sorting, single point, all-zero, empty), rollup
rows + cost/token bar ratios, session rows/untitled fallback, identity colour mapping,
optimization value/delta formatting (sign-honest, derived delta when omitted, string values),
ledger model (measured entries, empty note, malformed source), source issues (stats/sessions
partial/optimizations), and `describePayload` states (ok, degraded stats with session-basis `—`
for non-derivable metrics, degraded/partial sessions, optimizations failure, unavailable fresh,
stale last-known with saved rollups, `ok:false`, fresh-install empty, honest zero formulas); UI
static contract in `tests/test_ui_static.py` (window selector + refetch, KPIs, tokens/cache
"estimated" never dollars, series, breakdowns/show-all, top sessions, optimizations ledger, all
honest states, CSS classes/tokens, phone/desktop media queries, reduced-motion, model purity, AA
contrast pairs), Monitor: thresholds (load/disk/memory/swap/context/DB growth/CPU hog + loop
pattern), parsers (loadavg, meminfo, `/proc/<pid>/stat`, `/proc` scan + delta CPU, `ss -ltnp` +
expected port map, systemctl show/failed units, journal events, worktree porcelain, ledger
counts + updated timestamp, scratch scan), full mocked collection (services/server/agents/
records/surfaces statuses, redaction, history ring, sparse DB growth), cache TTL + refresh
bypass, history write throttling + ring cap + reload, surfaces cache/HTTP error/unreachable/
unconfigured, stale last-known fallback, missing history fallback, agents partial/unavailable,
ledger stale/missing, API route + registry + PIN gate + panel assets; Monitor UI model
(`monitor-model.js`, `tests/js/monitor.test.mjs`): state/overall metadata, count/number/percent/
bytes/duration/age/clock formatting (honest "—"), history extraction, sparkline geometry (gaps,
flat series, bounds, area path) and aria text, status priority; static contract (manifest/
order 27, CSP-safe panel, tokens, AA contrast pairs, CSS budget ≤ 14 KiB, table-to-card phone
layout, reduced motion, brand-neutral copy), Ask queue/streaming/stop/restart, decisions,
actions (radar/sitrep/retry-ci), settings overview/validation, plugin
host/capability/POST security, and static CSP/a11y/shell invariants. Tests use temp dirs
and fake `opencode`/`gh`/`node` executables (atomic state writes + file lock in the fake
opencode wrapper).

## Layout

```
studiodashboard/
  __main__.py        # python3 -m studiodashboard
  config.py          # environment settings
  core.py            # redaction, argv runner, settings store, audit, rate limiter, jobs, OpenCode bridge
  models.py          # model catalogue + OpenCode default model resolution
  plugin_registry.py # plugin discovery/loading, capabilities, namespaced dispatch
  server.py          # stdlib HTTP server, PIN gate, static serving
  status.py          # status collector (ledger, registry projects, optional signals, disk)
  ledger.py          # ledger.md table parsing
  floor.py           # The Floor collector (OpenCode activity, snapshot + feed, ledger task list, core roster, last-known cache)
  usage.py           # Usage collector: OpenCode stats + session rollups, cache metrics, optimizations ledger
  monitor.py         # Monitor collector: local services/server/agents/records/surfaces + history ring
  identity.py        # dashboard identity map (agent id -> display name/role/icon/colour; incl. Viz)
  release_stats.py   # release stats snapshot (git tags/code + gh + generic README facts)
  cadence.py         # release gap/window math
  classify.py        # PR classification rules
  report.py          # Markdown report renderer + CLI
  plugins/           # status, activity, releases, ask, floor (+ floor-particles.js, floor-tasks.js), usage, monitor, decisions, actions, settings
  static/            # index.html, styles.css, core.js, app.js, ui.js, yourmove.js, favicon.svg
tests/               # unittest suite + node tests (tests/js)
```
