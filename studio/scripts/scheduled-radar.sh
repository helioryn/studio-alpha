#!/bin/sh
# Scheduled Studio radar sweep, run by launchd (macOS) or a systemd user timer (Linux) every 2 hours.
# Usage: scripts/scheduled-radar.sh [validate]
#   validate = read-only environment check; no edits, no email, no fixes.
# Portable POSIX shell (works under sh, bash, or zsh on macOS/Linux).
# Optional: set STUDIO_RADAR_MODEL to pin an OpenCode model (provider/model); otherwise
# OpenCode's configured default model is used.
set -u

# Resolve paths from the script location: <studio>/scripts/scheduled-radar.sh -> <studio>
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
STUDIO_DIR="${STUDIO_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
if [ -z "${HOME:-}" ]; then
  HOME="$(cd ~ 2>/dev/null && pwd || echo "")"
fi
export HOME

# Include user-local and platform package-manager bins without depending on the caller's PATH.
export PATH="${HOME}/.local/bin:${HOME}/.opencode/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export LANG="${LANG:-en_US.UTF-8}"

LOG_DIR="$STUDIO_DIR/work/logs"
LOG_FILE="$LOG_DIR/radar-scheduled.log"
LOCK_DIR="$STUDIO_DIR/work/.scheduled-radar.lock"
MODE="${1:-full}"
MODEL="${STUDIO_RADAR_MODEL:-}"

mkdir -p "$LOG_DIR"

# Locate the OpenCode executable (V2 preferred; allow an explicit override).
OPENCODE_BIN="${STUDIO_OPENCODE_BIN:-}"
if [ -z "$OPENCODE_BIN" ]; then
  OPENCODE_BIN="$(command -v opencode 2>/dev/null || true)"
fi
if [ -z "$OPENCODE_BIN" ]; then
  for candidate in \
    "${HOME}/.local/bin/opencode" \
    "${HOME}/.opencode/bin/opencode" \
    "/usr/local/bin/opencode" \
    "/opt/homebrew/bin/opencode"; do
    if [ -x "$candidate" ]; then
      OPENCODE_BIN="$candidate"
      break
    fi
  done
fi

# Portable file size: GNU stat (-c%s) then BSD stat (-f%z).
file_size() {
  stat -c%s "$1" 2>/dev/null || stat -f%z "$1" 2>/dev/null || echo 0
}

# Keep the log bounded.
if [ -f "$LOG_FILE" ] && [ "$(file_size "$LOG_FILE")" -gt 5242880 ]; then
  mv -f "$LOG_FILE" "$LOG_FILE.1"
fi

# Prevent overlapping sweeps. Recover a stale lock if the recorded process is gone.
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  if [ -f "$LOCK_DIR/pid" ] && kill -0 "$(cat "$LOCK_DIR/pid" 2>/dev/null)" 2>/dev/null; then
    echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] sweep already running (pid $(cat "$LOCK_DIR/pid")); skipping" >> "$LOG_FILE"
    exit 0
  fi
  rm -rf "$LOCK_DIR"
  mkdir "$LOCK_DIR" 2>/dev/null || exit 0
fi
echo "$$" > "$LOCK_DIR/pid"
trap 'rm -rf "$LOCK_DIR"' EXIT

if [ -z "$OPENCODE_BIN" ] || [ ! -x "$OPENCODE_BIN" ]; then
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] ERROR: opencode executable not found in PATH or known locations" >> "$LOG_FILE"
  exit 1
fi

build_prompt() {
  if [ "$MODE" = "validate" ]; then
    cat <<'EOF'
Scheduled-radar validation run. READ-ONLY: do not edit files, do not send email, do not run fixes, do not mutate GitHub. Spawn the radar subagent to run the GitHub Radar skill for a read-only sweep. Reply with: whether OpenCode and gh worked in this environment, how many managed repos were swept, how many urgent incidents were found, and any fetch errors. Keep it under 10 lines.
EOF
  else
    cat <<'EOF'
Scheduled Studio radar sweep. This is an unattended run: never ask interactive questions. If the owner's decision is needed, record it in work/ledger.md and notify the owner using scripts/notify-owner.mjs if a notification channel is configured.

1. Read AGENTS.md, registry/projects.json, policy/autonomy.md, work/ledger.md, work/decisions.md, config/notifications.json, and open task files.
2. Spawn the radar subagent to run the GitHub Radar skill for a read-only sweep. Tell it to run 'node scripts/github-radar.mjs --json' first and not to explore with unrelated commands. Compare its report with the ledger and open/known incidents so nothing is duplicated.
3. Act within policy/autonomy.md. Update the ledger and task files. Route actionable bugs to engineer and website work to webmaster; get an independent reviewer pass; merge only green changes after CI and reviewer pass. Never do amber/red work without owner approval. Never touch projects with managed:false or superseded checkouts. Do not use shell redirection to bypass edit permissions.
4. Escalate exactly as policy requires using node scripts/notify-owner.mjs when notifications are configured: --kind incident once for a new confirmed major incident; --kind decision for a blocking amber/red owner decision; --kind resolved for a material resolution. Do not notify routine work and do not duplicate an alert for the same unchanged incident (check work/notifications.log and the ledger). If the notification fails or is disabled, record that in the ledger.
5. Disk/temp hygiene: check `df -h /tmp /home`. If `/tmp` is above 70% or holds large stale Studio scratch (`/tmp/opencode/...`, old test dirs, extracted AppImage dirs, browser profiles), clean only known Studio temp paths created by earlier tasks/reviews (never system dirs, other users' files or broad wildcards), stop stale Studio preview servers, and record what you freed in work/ledger.md. Remove this sweep's own temp files before finishing.
6. If nothing new needs action, do not send a notification. End with a concise summary of what was swept, what changed, and what is waiting.
EOF
  fi
}
PROMPT="$(build_prompt)"

{
  echo ""
  echo "=== scheduled radar start: $(date -u +%Y-%m-%dT%H:%M:%SZ) mode=$MODE model=${MODEL:-default} ==="
} >> "$LOG_FILE"

cd "$STUDIO_DIR" || exit 1
if [ -n "$MODEL" ]; then
  "$OPENCODE_BIN" run --archived --agent studio --title "Scheduled radar $(date +%Y-%m-%dT%H:%M)" -m "$MODEL" "$PROMPT" >> "$LOG_FILE" 2>&1
else
  "$OPENCODE_BIN" run --archived --agent studio --title "Scheduled radar $(date +%Y-%m-%dT%H:%M)" "$PROMPT" >> "$LOG_FILE" 2>&1
fi
CODE=$?

echo "=== scheduled radar end: $(date -u +%Y-%m-%dT%H:%M:%SZ) exit=$CODE ===" >> "$LOG_FILE"
exit "$CODE"
