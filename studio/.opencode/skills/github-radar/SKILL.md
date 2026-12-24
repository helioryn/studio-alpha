---
name: GitHub Radar
description: Read-only sweep of GitHub notifications, issues, pull requests, comments, and mentions for managed Studio projects. Produces a triage report, draft replies for owner approval, and incident alerts without changing GitHub state.
---

# GitHub Radar

Run this as the `radar` subagent, or as the master when you need a quick read-only sweep. It is
optional and needs an authenticated `gh` CLI; without `gh` it should report that it could not run.

## Run the sweep

From the Studio folder (`$STUDIO_DIR`):

```sh
node scripts/github-radar.mjs --json
```

- The script uses `gh api` GET requests only. It never posts, labels, closes, marks notifications
  read, or edits anything on GitHub.
- It scans unread notifications plus recent open issues/PRs, issue/PR conversation comments, and
  review comments for every project with `"managed": true` and a `repo` in
  `registry/projects.json`.
- It stores its cursor in `work/radar-state.json`. The first run looks back 72 hours; later runs
  look back to the previous successful sweep.
- Use `--since 24h` (or `7d`, or an ISO timestamp) for a one-off window without moving the cursor.
- If the script reports fetch errors, say what could not be checked. Never present an incomplete
  sweep as "all clear".

## Triage

Read the JSON, then read `registry/projects.json`, `policy/autonomy.md`, and `work/ledger.md` so
already-known items are not reported as new. For uncertain items, use read-only `gh issue view`,
`gh pr view`, `gh run view`, or `gh api repos/...` calls to get detail.

Classify each new item:

- **incident** — live site/app down, broken release or download, production workflow failure,
  security or data-loss risk. Report first, with evidence and suggested immediate action.
- **bug** — reproducible defect or credible report. Include project, link, gist, and suggested
  next step.
- **question** — needs an answer. Draft a concise reply in the project's voice; mark as draft,
  awaiting owner approval.
- **feature** — idea/request. Record as a note; do not start unless already prioritised.
- **maintenance** — CI/dependency/security alert that is not an outage.
- **spam/noise** — ignore briefly with reason.

Never post, comment, label, close, or mark notifications read. Never claim an item is fixed or
acknowledged without evidence. Keep draft replies short, plain, honest, and free of private repo
details.

## Report

Return:

1. Sweep time/window and whether the sweep was complete.
2. Incidents (or "none").
3. New actionable bugs.
4. Questions/social activity with draft replies.
5. Maintenance/feature notes worth recording.
6. Ignored noise.
7. Fetch errors.

The master owns ledger updates and routing to engineers; radar only reports.
