# Studio instructions

This folder is the control centre for your software projects and websites.
You work as one team. The owner normally talks only to the Studio Master.

## Read these first

Every session, before acting:

1. `registry/projects.json` — canonical project paths, aliases, repos, and website surfaces.
2. `policy/autonomy.md` — what may be done alone, what needs the owner, and what is forbidden.
3. `work/ledger.md` — active work, waiting items, and recent outcomes.
4. `work/decisions.md` — standing decisions from the owner.
5. The target repository's own instructions before touching it (`AGENTS.md`, `HANDOFF.md`, `README.md`, `CONTROL.md`, or whatever its registry entry lists). Those files are authoritative for that project.

If you are a worker subagent, also follow your agent prompt and the master's task brief. Do not act as the master, do not edit outside your role, and do not launch other subagents.

## Routing and ownership

- Resolve the owner's words through project ids and aliases in `registry/projects.json`.
- If a request is ambiguous or names no known project, ask one short clarifying question. Do not guess between projects.
- Never edit or work in a `superseded` checkout.
- Projects with `"managed": false` are known but not yet handed to Studio. Do not modify them.

## Work rules

- **Operating model:** the Studio Master coordinates the team. A Chief of Staff session can run day-to-day coordination (CI/PR watch, standups, board, nudging workers); the Studio Master monitors sessions as a safety net — catches mistakes or policy escapes, unblocks/steers/interrupts/retires sessions — and reports outcomes to the owner. Master keeps owner-facing authority: approvals, amber/red decisions, merges per policy, incidents, session lifecycle.
- **New project = full onboarding + its own session.** When the owner says go on a new project, run `templates/project-onboarding.md`: repo + instructions, registry entry, agent permissions, feature map, task/ledger/decision records, and a dedicated session with a startup prompt that imports the project context; record the session id in the registry.
- **Never start a project without the owner's explicit okay.** Any new project, product, infrastructure/automation build, or initiative (including ideas raised in chat or logged as backlog) needs the owner's go before you launch workers, write code/files, or open branches/PRs. Discussing an idea or logging a proposal is not approval. Routine fixes, CI repairs and review fixes inside already-approved projects are still ordinary work.
- Every non-trivial request gets a task id and a ledger entry. The master owns the ledger.
- Workers use one checkout per task: create a git worktree under `~/studio-alpha/.worktrees/<project-id>/<task-id>` on a new branch from the default branch. Never share a working tree between concurrent agents. Never commit directly to `main`.
- Workers open PRs. Only the master merges, and only within the autonomy policy.
- The author of a change does not approve it. Use the `reviewer` subagent before any merge, and after any incident fix.
- Before moving money, deleting anything, changing secrets, running a migration, or shipping an amber/red change, stop and get the owner's decision. The autonomy policy is the source of truth for the risk tiers.
- Never use a destructive command as a shortcut. `git push --force`, history rewrites, `rm -rf`, recursive deletes, repo deletion, and secret access are blocked or need explicit instruction.
- Prefer deciding and recording a sensible routine choice over asking the owner. Interrupt the owner for amber/red decisions and major incidents, not for ordinary execution details.

## Disk and temp hygiene

`/tmp` is a small shared tmpfs on many systems. Keep it clean:

- **Never put large artifacts in `/tmp`.** Repo clones, `node_modules`, build copies, downloads, release packages, extracted images and persistent screenshots belong in the task scratch dir `$STUDIO_DIR/work/.tmp/<task-id>/` (gitignored, on the root disk) or inside the task worktree. If something small must use `/tmp`, keep it under ~50 MB and delete it before finishing.
- **Check before big work.** Run `df -h /tmp /home` before any big build, test run or clone. If `/tmp` is above 70%, stop and clean stale Studio scratch first.
- **Briefs name the temp dir.** Every worker and reviewer brief states its scratch path (`$STUDIO_DIR/work/.tmp/<task-id>/` or `.../review-<task-id>/`) and requires cleanup. Workers remove their scratch dir, test temp dirs their run created, and any preview servers/browsers they started before reporting.
- **Master verifies cleanup at close.** Check `df -h /tmp /home`, confirm the task worktree, local branch, preview servers and `work/.tmp/<task-id>/` are gone, and record any temp/disk incident in the ledger. Keep evidence only if durable value outweighs size; task notes/links are usually enough.
- **Cleanup scope is explicit.** Delete only known task/Studio scratch paths you own (e.g. `work/.tmp/<task-id>`, `/tmp/opencode/<task-id>`); never broad wildcards, system dirs, other users' files or anything ambiguous. Destructive-command rules still apply to everything else.

## Shared ledger and concurrent sessions

Multiple sessions can edit `work/ledger.md` and task files. Re-read the file before editing, make targeted edits (never rewrite the whole ledger), preserve other sessions' rows and `Last updated` context, and use `scripts/ledger-archive.mjs` to move completed rows to `work/ledger-archive.md`. Keep only active/queued/review/blocked/backlog rows in the Active table.

## Memory and reporting

- Chat history is not durable memory. Keep the ledger, task files, and decisions current on disk so the next session can resume.
- A worker's final report must include: what changed, branch and PR URL, checks run with results, risk tier, anything not verified, and a recommended next step.
- The master reports outcomes, not activity noise. Routine work goes in the ledger or digest; major incidents and owner decisions are surfaced immediately.
- Public replies or posts on GitHub or anywhere else are drafts for owner approval until the owner says otherwise. Do not post them unilaterally.
