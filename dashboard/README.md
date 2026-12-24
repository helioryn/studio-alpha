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
| `DASH_DATA_DIR` | `~/.local/share/studio-alpha` | Dashboard runtime data: `chat.json`, `audit.jsonl`, `settings.json`, `jobs/`, `release-stats.json`. |
| `DASH_CACHE_TTL` | `120` | Default cache lifetime in seconds (overridable at runtime in Settings). |
| `OPENCODE_BIN` | `~/.opencode/bin/opencode`, else `opencode` | OpenCode CLI used for Ask/Decisions/The Floor (argv only). |
| `STUDIO_AGENT` | `studio` | Default OpenCode agent for dashboard sessions. |
| `STUDIO_MODEL` | `auto` | `auto` = OpenCode's configured default model; or `provider/model[#variant]`. |
| `STUDIO_RELEASE_REPO` | unset | `owner/name` for the Releases stats plugin. Unset → honest `not_configured`. |
| `STUDIO_RELEASE_DIR` | unset | Local git checkout for the Releases stats plugin. |
| `STUDIO_APPCAST_URL` | unset | Optional XML appcast feed shown in Status (unset → not configured). |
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
| `floor` | The Floor: live agent/session mesh of bare icon lanes (task/project, waiting state, word-driven shuttle, calm "No agents running at this time." empty state), particle flow along parent edges, and a Tasks rail (running / waiting / backlog from the ledger) + incremental activity feed (read-only OpenCode API) | read |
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
  Ledger reads are capped at 1 MiB (`LEDGER_READ_CAP`). Missing/unreadable ledger →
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

## Tests

```sh
python3 -m unittest discover -s tests -t .
node --test tests/js/core.test.mjs tests/js/floor.test.mjs tests/js/floor-tasks.test.mjs
python3 -m py_compile studiodashboard/*.py studiodashboard/plugins/*/backend.py
```

Tests cover config/PIN, redaction/argv runner/settings store/audit/rate limits, ledger
parsing, release stats + Markdown report, model catalogue/default model, The Floor
(identity map, activity extraction, snapshot/feed deltas, project/task derivation, task
list snapshot: status classification, waiting/blocked rows, markdown strip/redaction,
dedupe/sort/caps, cache + `tasks_rev`, feed exclusion, HTTP routes, particle overlay
contract, Tasks rail model/UI contract), Ask queue/streaming/stop/restart, decisions,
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
  floor.py           # The Floor collector (OpenCode activity, snapshot + feed, ledger task list)
  identity.py        # dashboard identity map (agent id -> display name/role/icon/colour)
  release_stats.py   # release stats snapshot (git tags/code + gh + generic README facts)
  cadence.py         # release gap/window math
  classify.py        # PR classification rules
  report.py          # Markdown report renderer + CLI
  plugins/           # status, activity, releases, ask, floor (+ floor-particles.js, floor-tasks.js), decisions, actions, settings
  static/            # index.html, styles.css, core.js, app.js, ui.js, yourmove.js, favicon.svg
tests/               # unittest suite + node tests (tests/js)
```
