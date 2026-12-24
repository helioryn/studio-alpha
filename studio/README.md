# Studio

**Pre-alpha.** Studio is a control centre for an [OpenCode](https://opencode.ai) agent team:
one Studio Master agent that plans, delegates to specialist agents, tracks work in a small
set of files on disk, and escalates high-risk decisions to you.

This folder is the Studio control centre. `opencode.jsonc` sets `studio` as the default
primary agent. Start OpenCode here:

```sh
cd ~/studio-alpha/studio
opencode
```

## Team

| Agent | Role | Can write to |
| --- | --- | --- |
| `studio` | Studio Master: plans, delegates, tracks work, records outcomes, escalates amber/red and incidents | Studio files only |
| `chief` | Chief of Staff: read-mostly coordinator, keeps the board and standups | Studio board/notes only |
| `radar` | Read-only GitHub sweep and triage; drafts public replies | Nothing |
| `engineer` | Implements/tests one project in its own git worktree and opens a PR | Project repos and their worktrees |
| `webmaster` | Owns website changes in the website worktree and opens a PR | Website repo and its worktree |
| `uiux` | Visual/UX engineering: layout, tokens, motion, responsive, accessibility | Design surfaces and their worktrees |
| `reviewer` | Independent, read-only review and verification | Nothing |

Workers cannot launch other agents. Only the Studio Master merges, and only after the
project's checks and an independent reviewer pass for a green change.

## Files

- `registry/projects.json` — canonical paths, aliases, repos, and instructions for your projects.
  Starts empty: add an entry for each project you want Studio to manage.
- `policy/autonomy.md` — green / amber / red rules, incident protocol, public communication rules.
  **Read this before changing permissions.**
- `work/ledger.md` — active, waiting, blocked, and recently completed work.
- `work/tasks/` — one detail file per task (copy `templates/task.md`).
- `work/decisions.md` — standing decisions from the owner.
- `work/features/` — optional per-project feature maps.
- `work/approvals/` — reviewer approval notes.
- `work/.tmp/` — gitignored task scratch on the root disk (`work/.tmp/<task-id>/`, cleaned at close).
- `.opencode/agents/` — agent definitions and their permission rules.
- `.opencode/skills/` — `studio-operations` and `github-radar` workflows.
- `scripts/check-registry.mjs` — validates the registry, paths, instruction files, and config.
- `scripts/ledger-archive.mjs` — moves completed rows from the ledger Active table to the archive.

## Autonomy

The short version (full rules in `policy/autonomy.md`):

- **Green** — routine, reversible work inside a registered project: implement, test, review,
  merge after checks + reviewer pass, record it in the ledger.
- **Amber** — high-impact work (core features/refactors, data migrations, auth/payments/licences/
  security, infrastructure/secrets/settings, major upgrades, new public pages, public posts/replies)
  needs the owner's explicit decision first. Prepare a PR/proposal, do not merge.
- **Red** — destructive or forbidden actions (force-push/history rewrites, deleting data or
  directories, exposing secrets, bypassing checks, editing `main` directly, `sudo`) are never
  done without explicit instruction and are blocked in permissions where practical.

Projects with `"managed": false` are known but not handed over yet; do not modify them.

## Worktrees

Workers use one checkout per task under `~/studio-alpha/.worktrees/<project-id>/<task-id>`
on a branch from the project's default branch. Canonical checkouts stay untouched. After a
merge the master removes the worktree.

## Temp and disk hygiene

Put task scratch (review clones, build copies, screenshots, logs) under
`$STUDIO_DIR/work/.tmp/<task-id>/` on the root disk. Avoid `/tmp` for anything large: it is
a small shared tmpfs on many systems. Check `df -h /tmp /home` before large work and clean
the task scratch + any preview servers at close. `npm run check` warns when `/tmp` is above
70% full or stale scratch is large.

## Registry check

```sh
cd ~/studio-alpha/studio
node scripts/check-registry.mjs
```

It validates `registry/projects.json`, local paths and instruction files, and `opencode.jsonc`.
An empty registry (no projects yet) is valid: add projects as you onboard them.

## GitHub radar

The `github-radar` skill describes a read-only sweep using `gh` (read-only API calls only; it
never posts, labels, closes, or marks notifications read). It is optional and requires an
authenticated `gh` CLI. Draft replies are for owner approval; never post them unilaterally.
