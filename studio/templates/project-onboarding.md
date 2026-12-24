# New project checklist

Run this **only after the owner says go** on the new project. Every new project gets a dedicated
session plus the same setup as any regular Studio project.

## 1. Project setup

- [ ] Canonical folder + git repo initialized; GitHub repo created (private unless the owner wants it public); default branch `main`; first commit pushed.
- [ ] Project instructions file in the repo (`AGENTS.md` / `CONTROL.md` / `README.md`) — what it is, stack, how to run/test, boundaries, conventions.
- [ ] `.gitignore` set (secrets, scratch, build output, large assets).
- [ ] Add to `registry/projects.json`: unique `id` + aliases, `name`, `kind`, `status`, `managed: true`, `path`, `repo`, `default_branch`, `instructions`, `notes`, short `summary`; record the project session id in `"session"` once spawned.
- [ ] Widen the relevant agent edit permissions in `.opencode/agents/*.md` for the project path + worktree dir (amber — owner go covers it; show exact change).
- [ ] Feature map in `work/features/<project>.md` (prefix, pillars, inbox) and add its row to `work/features/README.md`.
- [ ] Task file `work/tasks/<id>.md` + `work/ledger.md` row for the project's current work.
- [ ] `work/decisions.md` entry: owner go, scope, session id.
- [ ] Radar monitoring: managed repos are picked up automatically from the registry; verify with a read-only sweep if useful.
- [ ] Run `node scripts/check-registry.mjs` in the Studio folder (registry/schema sanity).

## 2. Spin up the project's session (master does this)

Create a new independent session so the project has its own memory and conductor:

```
tools.opencode.session.create({
  title: "<Project name> — <role>",
  directory: "<canonical project path>",   // or the Studio folder for cross-project roles
  agent: "studio",                          // or a project-specific agent manifest
  prompt: "<startup prompt below>"
})
```

Startup prompt imports the project context (like a regular session startup):
- You are the Studio session for **<Project>**. Read `<AGENTS.md/CONTROL.md>`, `$STUDIO_DIR/registry/projects.json` (your entry), `$STUDIO_DIR/AGENTS.md`, `policy/autonomy.md`, `work/ledger.md`, `work/decisions.md`, `work/features/<project>.md`, and open task files for this project.
- Summarize current state (goal, what exists, open tasks, waiting items) in ≤10 lines; do not invent facts.
- Work within `policy/autonomy.md`: green work proceeds (branch/worktree → PR → reviewer → master merges); amber/red asks the owner; **never start another project/build without the owner's explicit okay**.
- Report a short status and wait for the owner/master instructions.

Record the returned `sessionID` in the registry entry (`"session": "ses_..."`), the task file, ledger row, and `work/decisions.md`.
