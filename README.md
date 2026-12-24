# Studio (pre-alpha)

**An AI software studio you can watch work.** Studio is a control centre for an
[OpenCode](https://opencode.ai) agent team, plus a dashboard whose **Floor** shows the
agents working live.

> **Pre-alpha.** Expect rough edges, breaking changes and bugs. Not production software.
> Use it on projects you can afford to experiment on.

## Quick start

```sh
curl -fsSL https://raw.githubusercontent.com/helioryn/studio-alpha/main/install.sh | sh
```

The installer is a POSIX `sh` script for Linux and macOS. It never uses `sudo`.

What it does:

1. Checks required dependencies (`curl`, `tar`, `python3` >= 3.9; `git` optional — tarball fallback).
2. Installs [OpenCode](https://opencode.ai) if it is missing (`~/.opencode/bin`; skip with `--no-opencode`).
3. Fetches this repo into `~/studio-alpha` (`--dir DIR` to change; safe to re-run — updates in place).
4. Writes `~/.config/studio-alpha/env` (mode 600) with `STUDIO_DIR`, a random `DASH_PIN`,
   `PORT` (default `4320`), `HOST=127.0.0.1`, and `DASH_DATA_DIR`.
5. Starts the dashboard in the background (systemd `--user` when available, else `nohup`
   + pidfile; `--foreground` runs it in the terminal).
6. Prints the URL `http://127.0.0.1:4320/`, the PIN (first run), and first-run guidance.

Flags: `--dir DIR`, `--port N`, `--no-opencode`, `--foreground`, `--help`.
Env: `STUDIO_ALPHA_REPO_URL` (source override: git URL, local directory, local `.tar.gz`,
or http(s) `.tar.gz` URL), `STUDIO_MODEL` (optional OpenCode model override,
`provider/model`).

With a custom `--dir` (absolute, or relative to the current directory), the installer
rewrites the default install paths in the installed agent manifests, skills and docs —
including `dashboard/README.md` — so worktrees, scratch and docs stay consistent. A
default install (`~/studio-alpha`) is left byte-for-byte unchanged. Note: a custom `--dir`
edits tracked files in the checkout, so before updating a git checkout run
`git -C <dir> checkout -- . && git -C <dir> pull --ff-only` (the installer prints this
reminder).

### First run: OpenCode API key

Studio's chat (**Ask the Master**) and decision wakes run through OpenCode. **You need a
model provider key, or Ask cannot reply.** After installing, run:

```sh
opencode auth login
```

and pick one of:

- **OpenCode Go** — your OpenCode Go subscription API key.
- **OpenCode** — your OpenCode API key (the login menu lists this entry as "OpenCode").
- **Preferred provider** — your own provider's console API key (Anthropic, OpenAI, Google,
  or any supported provider); paste the key from that provider's console, or set its env
  var (e.g. `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`) and use `opencode auth login <provider>`.

By default Studio asks OpenCode for its configured default model (`opencode api GET
/api/model/default`), so whichever provider key you set up works. You can pin a model in
Dashboard → Settings or via `STUDIO_MODEL`.

Then start Studio in the control centre:

```sh
cd ~/studio-alpha/studio
opencode
```

## Requirements

| Dependency | Needed for | Notes |
|---|---|---|
| **Python 3.9+** (tested 3.13) | Dashboard | Standard library only — no pip installs, no build step. |
| **OpenCode CLI** | Ask, The Floor, decision wakes | Installed by the installer; `opencode service status` should be healthy. |
| **curl**, **tar** | Installer | Download/extract. |
| **git** | Installer, Studio worktrees, Releases stats | Optional for the installer (tarball fallback). |
| **gh** (authenticated) | GitHub panels, CI checks, Actions | Optional — panels show `unavailable` without it. |
| **node** | Studio scripts (radar sweep, sitrep) | Optional — Actions report missing scripts/tools honestly. |

No `sudo` is ever needed. No telemetry, cloud service, external fonts, CDNs, or
third-party runtime assets.

## What is in the box

- **`studio/`** — the Studio control-centre skeleton:
  - `AGENTS.md`, `README.md`, `opencode.jsonc` (default agent `studio`).
  - `.opencode/agents/` — `studio` (Studio Master), `chief`, `engineer`, `webmaster`,
    `uiux`, `reviewer`, `radar`, with scoped permissions.
  - `.opencode/skills/` — `studio-operations` and `github-radar` workflows.
  - `policy/autonomy.md` — green / amber / red risk tiers, incident and public-comm rules.
  - `registry/projects.json` — starts empty; add your projects (the check script accepts an
    empty registry).
  - `templates/` — task brief and new-project onboarding checklist.
  - `work/` — ledger, decisions, tasks, features, memory templates (no personal history).
  - `scripts/` — `check-registry.mjs`, `ledger-archive.mjs`, `github-radar.mjs`,
    `sitrep.mjs`, `merge-next.mjs`, `scheduled-radar.sh`, `notify-owner.mjs`
    (generic: registry-driven repos; notifications disabled by default via
    `config/notifications.example.json`).
- **`dashboard/`** — the Studio Dashboard (stdlib Python, vanilla JS/CSS, no build step):
  - Plugins: **Status** (presence, ledger, checks, releases, optional appcast/deploy, disk),
    **Activity**, **Releases** (release tag/cadence stats, PR mix, bug/issue counts, code
    size at tags, and generic README facts — intro line, platforms badge, section headings,
    feature-table bullets and word count — plus a Markdown report, for a configured repo and
    checkout), **Ask the Master** (OpenCode chat), **The Floor** (live agent mesh and
    activity feed, particle flow, quiet resting roster orbs for the core agents, and a
    running/waiting/backlog Tasks rail from the ledger), **The Drip** (IV live display of
    drip rate, bag level, one-way cells and agent states, read-only from the existing Floor
    and status payloads), **Usage & Optimizations** (token
    usage/cost/cache efficiency, per-agent/project/task rollups and the measured
    optimizations ledger), **Your move** (owner decisions), **Studio actions** (radar sweep,
    sitrep, retry failed CI on managed repos, audit), **Settings & access** (plugins,
    model/agent, cache TTL, capabilities, health, audit).
  - Everything is local, read-mostly and honest about unavailable sources.
  - Nothing is hardcoded to a personal repo, host or product: GitHub repos come from your
    registry, release stats from `STUDIO_RELEASE_REPO` / `STUDIO_RELEASE_DIR`, the first
    release tag comes from the repo's own tags, README metrics are generic heuristics,
    optional signals come from env (all unset → `not configured`).
- **`install.sh`**, `LICENSE` (MIT), this README.

## How it works (short)

You talk to the **Studio Master** (`studio` agent) in OpenCode. It reads the registry,
policy and ledger; writes a task; delegates to specialist subagents (`engineer`,
`webmaster`, `uiux`, `reviewer`, `radar`) in separate git worktrees; gets an independent
review; merges green changes; and stops for your decision on amber/red work. Durable
memory lives in plain files under `studio/work/`.

The Studio Master's dashboard display name is **Ember** (role "Studio Master").

The **Dashboard** is a separate local web app: it shows the Floor (live OpenCode sessions
and their activity), The Drip (the same live agents as an IV display), lets you chat with
the Studio Master, answer Waiting-on-owner
decisions, view status/release stats and token usage, and run a few safe actions. It is bound to
`127.0.0.1` by default.

## Privacy and security

- **Local-only by default.** The dashboard binds `127.0.0.1`. If you deliberately bind
  beyond loopback (e.g. `HOST=0.0.0.0` on a trusted LAN or tailnet), set a strong
  `DASH_PIN` (the installer generates one); the PIN gate is enforced only beyond loopback.
  Never port-forward it to the public internet.
- **No telemetry, no cloud service, no external runtime assets.** Runtime data stays on
  your disk: `~/.config/studio-alpha/env` (mode 600), `~/.local/share/studio-alpha/`
  (chat, audit, settings, jobs, stats/status/floor/usage last-known caches) and
  `~/studio-alpha/studio/work/`.
- **OpenCode auth stays in OpenCode.** The dashboard calls the local `opencode` CLI as an
  argv list and never reads or prints your provider keys. Audit entries and error payloads
  are redacted (tokens, PIN, secret env values).
- **No personal data.** This repo ships code and templates only — no owner profile,
  history, chat logs, sessions, real repo names, emails, phone numbers or PINs. Your
  provider keys, project paths, ledgers and decisions stay local.
- **Least privilege.** Plugins declare capabilities (`read`, `write-studio`,
  `wake-session`, `run-script`, `github-rerun`, `settings`) that the host enforces. Writes
  require JSON, same-origin, bounded bodies and per-IP rate limits. The `git`/`gh`/`node`
  integrations are optional and read-only except the explicitly audited CI retry on
  registry-managed repos.
- **Pre-alpha honesty:** features may change or break; missing tools show `unavailable` /
  `not configured` rather than inventing data. Do not run this on production systems.

## Updating, stopping, uninstalling

Re-run the installer (or the one-liner) to update the code; your PIN and settings in
`~/.config/studio-alpha/env` are preserved. Restart the service after editing the env:

```sh
systemctl --user restart studio-alpha.service    # if systemd --user was used
kill "$(cat ~/.config/studio-alpha/dashboard.pid)" # if started via nohup
```

Uninstall:

```sh
systemctl --user disable --now studio-alpha.service 2>/dev/null || kill "$(cat ~/.config/studio-alpha/dashboard.pid 2>/dev/null)"
rm -rf ~/studio-alpha ~/.config/studio-alpha ~/.local/share/studio-alpha
# optional: rm -f ~/.config/systemd/user/studio-alpha.service
```

## Development

```sh
cd dashboard
python3 -m unittest discover -s tests -t .        # 262 tests
node --test tests/js/core.test.mjs tests/js/floor.test.mjs tests/js/floor-tasks.test.mjs tests/js/usage.test.mjs tests/js/drip.test.mjs   # 176 tests
python3 -m py_compile studiodashboard/*.py studiodashboard/plugins/*/backend.py
cd ../studio && node scripts/check-registry.mjs    # accepts an empty registry
```

Run the dashboard directly (from `dashboard/`):

```sh
python3 -m studiodashboard
# or: PORT=4399 HOST=127.0.0.1 STUDIO_DIR=~/studio-alpha/studio python3 -m studiodashboard
```

See `dashboard/README.md` for configuration, plugin routes, capabilities and security
details.

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 Studio contributors.
