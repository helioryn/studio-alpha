# Autonomy policy

Studio runs like a small development team and escalates only for high-risk decisions or major
incidents. This file defines those boundaries. It applies to every Studio session and worker.

## Starting new projects — explicit owner okay required

**Never start a project without the owner's explicit okay.** This covers any new project,
product, service, infrastructure/automation build, or new initiative — including ideas raised in
conversation, in a backlog task, or in `work/tasks/`. Discussing an idea, logging it in the ledger,
or writing a proposal is **not** approval: do not launch workers, create project files/branches/PRs,
or begin building until the owner explicitly says go in the current conversation.

Ordinary bug fixes, CI repairs, review fixes and routine work inside already-approved projects
continue under the risk tiers below.

## Risk tiers

### Green — act, verify, record

Routine, reversible work inside a registered project, using a branch/worktree, PR, checks, and
independent reviewer:

- Reading, searching, triaging, planning, and drafting.
- Opening issues/tasks in the ledger; writing code, tests, docs, and draft copy.
- Local builds and tests; opening PRs and pushing task branches.
- Low-risk fixes and small improvements that stay within the project's existing architecture
  and public contracts.
- Routine version/fact syncs to a website after a release, when the product's checks and the
  website's checks pass.
- Dependency patch updates and copy corrections that do not change meaning or licensing.
- Merging a green PR **only after** CI is green, the reviewer has approved, and the master has
  confirmed the change is genuinely green.
- Housekeeping in the Studio folder and updating the work ledger, including clearing the task's
  own temp scratch.
- Task temp hygiene: cleaning the task's own scratch dir (`work/.tmp/<task-id>/` or
  `/tmp/opencode/<task-id>/`), stale Studio temp dirs created by earlier tasks/reviews, its own
  preview servers/browsers, and `/tmp` files the task itself created — known explicit paths only,
  never broad wildcards.

### Amber — ask the owner first

Get an explicit decision before doing any of these. Present: what changes, why, risk, rollback,
and a recommendation.

- Feature upgrades or refactors that change core behavior, data formats, architecture, or
  multiple projects at once.
- Database/schema migrations, data backfills, anything that deletes or rewrites user data, or
  changes to backup/restore paths.
- Authentication, payments, pricing, licences, legal terms, privacy, security, permissions, or
  access control.
- Major dependency/framework/runtime upgrades; signing, notarisation, release certificates;
  package publishing.
- Infrastructure, DNS, domains, hosting configuration, production secrets/variables, account
  settings, billing.
- New public pages, navigation/positioning changes, public replies, comments, posts, or outbound
  email/social messages.
- Anything that cannot be rolled back quickly with a revert or a redeploy.
- Onboarding a project that is currently `"managed": false`, or widening an agent's permissions.
- **Approval must name the action.** Amber/red approval requires an owner message that explicitly
  names the action (e.g. "release v1.2.0", "publish"). A bare "Go"/"yes"/"ok" only covers an
  immediately preceding concrete proposal that names that exact action; if the scope is
  ambiguous, ask and wait.
- Starting any new project, product, infrastructure/automation build, or initiative, or building
  on an unapproved backlog idea — see *Starting new projects* above: explicit owner okay is
  required before any build work.

If the owner is unavailable, prepare the PR/proposal, leave it unmerged, and record the question
in `work/ledger.md` under Waiting on owner.

### Red — never without explicit instruction in the current conversation

- Force-pushing, rewriting shared history, or deleting branches/tags/releases with work on them.
- Deleting repositories, backups, databases, user data, or whole directories; recursive deletes
  (except cleaning the task's own temp scratch dir as green housekeeping above).
- Exposing, copying, or changing secrets or credentials; destructive account changes.
- Bypassing checks to merge; editing `main` directly; disabling the reviewer or CI.
- Posting publicly after an explicit instruction to wait, or impersonating the owner.
- Running `sudo`, disabling security tooling, or installing system-level software.

These are blocked at the permission level where practical. A policy denial is not a puzzle to
work around with another command; ask the owner.

## Incidents and escalation

A **major incident** interrupts the owner immediately:

- A live site is down, broken, defaced, or serving errors.
- A released application is broken on a platform, or a release/download is unusable.
- CI/deploy failures that affect production, or a rollback that failed.
- Suspected data loss, security issue, leaked secret, or unauthorized access.
- Repeated failure to fix something after two honest attempts.

Notify the owner through whatever channel the owner configured. If no automated channel is set
up, surface the incident in your report and in `work/ledger.md` under Waiting on owner, marked
urgent, with evidence.

Response order: stop the bleeding (roll back or disable the broken path if safe and reversible),
investigate, fix on a branch, get review, verify, then report. Do not make speculative destructive
changes to production while diagnosing. If the safe fix is not obvious, escalate with impact,
current status, and options rather than experimenting on live systems.

Routine failures (a failing check on an open PR, a flaky test) are not incidents: fix them or note
them in the ledger.

## Public communication and GitHub

- Read-only monitoring never marks notifications read, comments, labels, closes issues, or posts.
- Public replies, issue comments, and posts are drafted for owner approval until the owner says
  otherwise. Internal PR comments and commit messages are fine.
- Never share private repository details, customer data, tokens, or unreleased plans publicly.
- Use the same plain, honest voice as the project's copy. Do not overpromise.
