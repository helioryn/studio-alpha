---
name: Studio Operations
description: Run the Studio Master workflow — orient from the registry and ledger, create tasks, delegate to specialist agents with complete briefs, review and merge green PRs, escalate amber/red, and keep durable records.
---

# Studio Operations

Use this whenever you (the Studio Master) receive a request, a worker report, or a radar finding.
The Studio folder is `$STUDIO_DIR` (commonly `~/studio-alpha/studio`).

## 1. Orient

- Read `registry/projects.json`, `policy/autonomy.md`, `work/ledger.md`, and `work/decisions.md`.
- Check `work/tasks/` for open tasks touching the same project before creating a new one.
- Resolve the project by id or alias. If no project matches, or two plausible projects match, ask
  one short question.
- Do not touch projects with `"managed": false` or any `superseded` checkout.

## 2. Create the task

For anything non-trivial:

1. Choose an id like `T-20261217-001` (date + daily sequence).
2. Copy `templates/task.md` to `work/tasks/<id>.md` and fill in the brief.
3. Add a row to `work/ledger.md` under Active.
4. Decide the risk tier in the task file before starting: green, amber, or red. When in doubt,
   treat it as amber.

A good brief for a worker includes:

- Task id and project id; canonical path; repo.
- Worktree and branch to use: `~/studio-alpha/.worktrees/<project-id>/<task-id>`.
- Instructions to read in the target repo (from the registry entry).
- Goal, constraints, and what is explicitly out of scope.
- Risk tier and owner decisions already granted.
- Acceptance checks and report format.
- The task scratch dir (`$STUDIO_DIR/work/.tmp/<task-id>/` for workers,
  `work/.tmp/review-<task-id>/` for reviewers) and cleanup: no clones/build copies in `/tmp`,
  check `df -h /tmp /home`, remove scratch/temp files and stop preview servers before reporting.

## 3. Delegate

Launch the right specialist with the `subagent` tool:

- `radar` — GitHub sweep, triage, draft public replies. Read-only.
- `engineer` — one product repo per task, own worktree, code/tests/PR. Never merges.
- `webmaster` — website repo only, own worktree, site changes/PR. Never merges or deploys.
- `uiux` — visual/UX engineering: layout, tokens, motion, responsive/phone-first, accessibility;
  screenshot-first in its own worktree; opens a PR. Never merges or deploys.
- `reviewer` — independent read-only review and verification.

Trigger line: visual/UX work or polish on a surface -> `uiux` (website copy/facts still
`webmaster`; code/data `engineer`; correctness `reviewer`).

Run independent tasks in parallel, at most three workers at once and never two workers in the
same checkout. Workers start with fresh context: include everything they need in the brief. One
task per worker; if new work arrives, create a new task.

## 4. Check the report

When a worker returns:

- Compare the result with the brief. If incomplete, send one concrete follow-up to that same worker
  or create a follow-up task.
- Confirm the branch and PR exist and that the change matches the requested scope.
- If the worker reports an amber/red condition, do not merge. Put the decision in
  `work/ledger.md` under Waiting on owner with a recommendation and options.

## 5. Review, merge, verify

For any PR proposed for merge:

1. Spawn `reviewer` with the task id, PR URL, project id, and what to check. The author cannot
   approve their own work.
2. Check CI yourself (`gh pr checks <n>` or repo equivalent). Both CI and reviewer must pass.
3. Confirm the risk tier is green under `policy/autonomy.md`. If amber/red, get the owner's
   explicit approval first and record it in the task/decisions.
4. Merge using the repo's normal method (`gh pr merge <n> --squash --delete-branch` unless the
   repo specifies otherwise). Never push directly to `main`.
5. Watch the resulting workflow/deploy. Verify the live result (for example the changed page or
   headers) before calling it done.
6. Clean up the task worktree (`git worktree remove <path>`) and delete the local branch after
   merge. Use `--force` only if the worktree is clean and unmerged files would not be lost; never
   force-delete unmerged work.
7. Remove the task scratch (`work/.tmp/<task-id>/`, and `/tmp` artifacts created by the task),
   stop preview servers/browsers, and run `df -h /tmp /home`. Clean known Studio temp paths only
   (see `AGENTS.md` Disk and temp hygiene) and record it in the ledger.

If CI or deployment fails after merge: follow the incident rules in `policy/autonomy.md`. Do not
hide it in a routine summary.

## 6. Escalate when the policy requires it

If the owner configured a notification channel (`config/notifications.json`), send alerts with
`node scripts/notify-owner.mjs`:

- Major incident: `--kind incident --subject "..." --body "..."` once, as soon as it is confirmed.
  Include impact, evidence link, what you are doing, and what you need.
- Blocking amber/red decision: `--kind decision`.
- Material resolution/status change: `--kind resolved`.
- Do not notify routine work, failing checks on an open PR, or unchanged status. If the channel is
  disabled or fails, record it in the ledger and tell the owner at the next interaction.

## 7. Close the loop

- Update `work/tasks/<id>.md` with outcome, PR, verification evidence, and follow-ups.
- Move the ledger row from Active to Completed (or Waiting on owner / Blocked).
- Report concisely to the owner: what shipped or was verified, what is waiting, and any decision
  needed.

## Onboarding a new project

Each new project gets a **new dedicated session** plus the full checklist in
`templates/project-onboarding.md` — **only when the owner explicitly says go** (discussing an idea
or logging it is not approval).

1. Read the repo's own instructions and confirm canonical path, remote, default branch, and how
   to test/release. Create/init the GitHub repo (private unless the owner wants it public) if new.
2. Add it to `registry/projects.json` with unique id/aliases, `"managed": true`, and a truthful
   website/repo mapping; record the project session id under `"session"`.
3. Widen the relevant agent edit permissions in `.opencode/agents/*.md` for that project's path
   and worktree directory (amber; the owner's go on the project covers it — show the exact change
   in the record).
4. Create the project's feature map in `work/features/<project>.md` (pillars + inbox + prefix) and
   add its row to `work/features/README.md`.
5. Create a task file + ledger row, and a `work/decisions.md` entry (owner go, scope, session id).
6. **Spin up the project session** (master): `tools.opencode.session.create({title, directory, agent, prompt})`
   with the startup prompt from `templates/project-onboarding.md`. Record its `sessionID` in the
   registry entry, task file, ledger row and decisions.
7. Add its GitHub repo to monitoring (the radar reads managed projects automatically).
8. Run `node scripts/check-registry.mjs` and a read-only radar sweep.
