#!/bin/sh
# Studio (pre-alpha) installer.
#
#   curl -fsSL https://raw.githubusercontent.com/helioryn/studio-alpha/main/install.sh | sh
#
# Installs Studio (control centre + dashboard) under ~/studio-alpha, installs OpenCode
# if missing, writes ~/.config/studio-alpha/env (PIN + port), starts the dashboard,
# and prints the URL, PIN and first-run OpenCode API-key guidance.
#
# Flags:
#   --dir DIR        install directory (default: ~/studio-alpha; agent/skill/doc paths are rewritten)
#   --port N         dashboard port (default: 4320)
#   --no-opencode    do not install OpenCode if it is missing
#   --foreground     run the dashboard in the foreground (no service/background)
#   -h, --help       show this help
#
# Env:
#   STUDIO_ALPHA_REPO_URL   override the source: git URL (https/ssh/file://repo),
#                           local directory, local .tar.gz, or http(s) .tar.gz URL
#                           (default: https://github.com/helioryn/studio-alpha)
#   STUDIO_MODEL            optional OpenCode model override (provider/model); default: OpenCode default
#
# POSIX sh; Linux + macOS. Never uses sudo. Re-running is safe (idempotent).
set -eu

REPO_SLUG="helioryn/studio-alpha"
REPO_URL="${STUDIO_ALPHA_REPO_URL:-https://github.com/${REPO_SLUG}.git}"
INSTALL_DIR="${HOME}/studio-alpha"
PORT="4320"
PORT_SET=0
INSTALL_OPENCODE=1
FOREGROUND=0
CONFIG_DIR="${HOME}/.config/studio-alpha"
ENV_FILE="${CONFIG_DIR}/env"
DATA_DIR="${HOME}/.local/share/studio-alpha"
SERVICE_NAME="studio-alpha"
MIN_PYTHON="3.9"

usage() {
  cat <<'EOF'
Studio (pre-alpha) installer

Usage: install.sh [--dir DIR] [--port N] [--no-opencode] [--foreground] [--help]

  --dir DIR        install directory (default: ~/studio-alpha; rewrites ~/studio-alpha paths in docs)
  --port N         dashboard port (default: 4320)
  --no-opencode    do not install OpenCode if it is missing
  --foreground     run the dashboard in the foreground
  -h, --help       show this help

Environment:
  STUDIO_ALPHA_REPO_URL  source override: git URL, local dir, local .tar.gz, or http(s) tarball
  STUDIO_MODEL           optional OpenCode model override (provider/model)

Never uses sudo. Re-running is safe.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      [ $# -ge 2 ] || { echo "error: --dir needs a value" >&2; exit 2; }
      INSTALL_DIR="$2"; shift 2 ;;
    --port)
      [ $# -ge 2 ] || { echo "error: --port needs a value" >&2; exit 2; }
      PORT="$2"; PORT_SET=1; shift 2 ;;
    --no-opencode)
      INSTALL_OPENCODE=0; shift ;;
    --foreground)
      FOREGROUND=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2 ;;
  esac
done

case "$PORT" in
  ''|*[!0-9]*) echo "error: --port must be a number" >&2; exit 2 ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  echo "error: --port must be between 1 and 65535" >&2
  exit 2
fi

say() { printf '%s\n' "$*"; }
ok() { printf '  ok  %s\n' "$*"; }
warn() { printf '  !!  %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

expand_path() {
  case "$1" in
    "~") printf '%s' "$HOME" ;;
    "~/"*) printf '%s/%s' "$HOME" "${1#\~/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

INSTALL_DIR="$(expand_path "$INSTALL_DIR")"
if [ "$INSTALL_DIR" != "/" ]; then
  INSTALL_DIR="${INSTALL_DIR%/}"
fi

say "Studio (pre-alpha) installer"
say ""

# --- 1. Required dependencies -------------------------------------------------
say "1/6 Checking dependencies"
if ! command -v curl >/dev/null 2>&1; then
  die "curl is required. Install curl and re-run."
fi
ok "curl"

HAVE_GIT=0
if command -v git >/dev/null 2>&1; then
  HAVE_GIT=1
  ok "git"
else
  warn "git not found — will download a tarball instead"
fi

PYTHON_BIN=""
for candidate in python3 python; do
  if command -v "$candidate" >/dev/null 2>&1; then
    if "$candidate" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)' >/dev/null 2>&1; then
      PYTHON_BIN="$candidate"
      break
    fi
  fi
done
if [ -z "$PYTHON_BIN" ]; then
  die "Python ${MIN_PYTHON}+ is required (stdlib only, no pip). Install python3 and re-run."
fi
PY_VER="$("$PYTHON_BIN" -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])')"
ok "python3 ${PY_VER} (>= ${MIN_PYTHON}, standard library only)"

# Normalise --dir to an absolute path (relative paths are resolved against the current dir).
INSTALL_DIR="$("$PYTHON_BIN" -c 'import os, sys; print(os.path.abspath(sys.argv[1]))' "$INSTALL_DIR")"
if [ "$INSTALL_DIR" = "/" ]; then
  die "refusing to install into /"
fi

if command -v node >/dev/null 2>&1; then
  ok "node (optional — Studio scripts)"
else
  warn "node not found (optional) — radar/sitrep actions will report a missing script/tool"
fi
if command -v gh >/dev/null 2>&1; then
  ok "gh (optional — GitHub panels/actions)"
else
  warn "gh not found (optional) — GitHub panels and CI actions will show unavailable"
fi

# --- 2. OpenCode --------------------------------------------------------------
say ""
say "2/6 OpenCode"
OPENCODE_BIN=""
find_opencode() {
  if command -v opencode >/dev/null 2>&1; then
    command -v opencode
    return 0
  fi
  for candidate in "${HOME}/.opencode/bin/opencode" "${HOME}/.local/bin/opencode" "/usr/local/bin/opencode" "/opt/homebrew/bin/opencode"; do
    if [ -x "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}
if OPENCODE_BIN="$(find_opencode)"; then
  ok "opencode found: ${OPENCODE_BIN}"
else
  if [ "$INSTALL_OPENCODE" -eq 1 ]; then
    say "  Installing OpenCode (user-level, no sudo: ~/.opencode/bin)…"
    if ! curl -fsSL https://opencode.ai/install | bash; then
      warn "OpenCode install failed. Install it manually from https://opencode.ai then re-run, or use --no-opencode."
    fi
    export PATH="${HOME}/.opencode/bin:${PATH}"
    if OPENCODE_BIN="$(find_opencode)"; then
      ok "opencode installed: ${OPENCODE_BIN}"
      case ":${PATH}:" in
        *":${HOME}/.opencode/bin:"*) ;;
        *) warn "add ~/.opencode/bin to your PATH (e.g. export PATH=\"\$HOME/.opencode/bin:\$PATH\")" ;;
      esac
    else
      warn "opencode still not found after install; continuing (the dashboard will show it unavailable)"
    fi
  else
    warn "opencode not found (--no-opencode); continuing"
  fi
fi

# --- 3. Fetch Studio ----------------------------------------------------------
say ""
say "3/6 Installing Studio to ${INSTALL_DIR}"

source_kind=""
TARBALL_URL=""
# Order matters: a tarball URL ends in .tar.gz/.tgz and must win over the http(s)/git arm.
case "$REPO_URL" in
  *.tar.gz|*.tgz)
    case "$REPO_URL" in
      file://*)
        source_kind="tarball_local"
        TARBALL_URL="${REPO_URL#file://}" ;;
      http://*|https://*)
        source_kind="tarball_url"
        TARBALL_URL="$REPO_URL" ;;
      *)
        if [ -f "$REPO_URL" ]; then
          source_kind="tarball_local"
          TARBALL_URL="$REPO_URL"
        else
          die "tarball not found: ${REPO_URL}"
        fi ;;
    esac ;;
  file://*)
    source_kind="git" ;;
  http://*|https://*|ssh://*|git@*)
    source_kind="git" ;;
  *)
    if [ -d "$REPO_URL" ]; then
      source_kind="local"
    else
      die "STUDIO_ALPHA_REPO_URL must be a git URL, a local directory or a .tar.gz (got: ${REPO_URL})"
    fi ;;
esac

# Without git, only GitHub repo URLs (or explicit tarballs) can fall back to a tarball.
if [ "$source_kind" = "git" ] && [ "$HAVE_GIT" -eq 0 ]; then
  case "$REPO_URL" in
    file://*|http://*|https://github.com/*)
      candidate="${REPO_URL}"
      candidate="${candidate#file://}"
      candidate="${candidate#https://github.com/}"
      candidate="${candidate#http://github.com/}"
      candidate="${candidate%.git}"
      case "$candidate" in
        */*)
          if [ "${REPO_URL#file://}" != "$REPO_URL" ]; then
            die "git is required for a local git source (${REPO_URL}) — install git or pass a .tar.gz"
          fi
          TARBALL_URL="https://github.com/${candidate}/archive/refs/heads/main.tar.gz"
          source_kind="tarball_url"
          say "  git not found — downloading ${TARBALL_URL} instead"
          ;;
        *)
          die "git is required for ${REPO_URL} — install git or pass a .tar.gz URL/local path" ;;
      esac ;;
    *)
      die "git is required for ${REPO_URL} — install git or pass a .tar.gz URL/local path" ;;
  esac
fi

case "$source_kind" in
  tarball_local|tarball_url)
    if ! command -v tar >/dev/null 2>&1; then
      die "tar is required to extract the tarball source. Install tar (or git) and re-run."
    fi ;;
esac

if [ "$source_kind" = "local" ]; then
  # Local directory (used for offline/testing installs): copy tracked-looking files.
  if [ -f "$REPO_URL/dashboard/studiodashboard/__main__.py" ]; then
    mkdir -p "${INSTALL_DIR}/studio" "${INSTALL_DIR}/dashboard"
    cp -R "${REPO_URL}/studio/." "${INSTALL_DIR}/studio/" 2>/dev/null || true
    cp -R "${REPO_URL}/dashboard/." "${INSTALL_DIR}/dashboard/" 2>/dev/null || true
    for f in README.md LICENSE install.sh .gitignore; do
      if [ -f "${REPO_URL}/${f}" ]; then cp "${REPO_URL}/${f}" "${INSTALL_DIR}/${f}"; fi
    done
    ok "copied local checkout ${REPO_URL}"
  else
    die "STUDIO_ALPHA_REPO_URL looks like a local path but doesn't contain the Studio package: ${REPO_URL}"
  fi
elif [ "$source_kind" = "git" ]; then
  if [ -d "${INSTALL_DIR}/.git" ]; then
    git -C "$INSTALL_DIR" fetch --depth 1 origin >/dev/null 2>&1 || true
    git -C "$INSTALL_DIR" pull --ff-only >/dev/null 2>&1 || warn "could not fast-forward ${INSTALL_DIR}; keeping the existing checkout"
    ok "updated existing checkout"
  else
    if [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
      die "${INSTALL_DIR} exists and is not empty. Choose another --dir or remove it first."
    fi
    git clone --depth 1 "$REPO_URL" "$INSTALL_DIR" >/dev/null 2>&1 || die "git clone failed: ${REPO_URL}"
    ok "cloned ${REPO_URL}"
  fi
else
  # Tarball source: local .tar.gz or an http(s) URL.
  TMP_TAR=""
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/studio-alpha.XXXXXX")"
  trap 'rm -rf "$TMP_DIR"; [ -n "${TMP_TAR:-}" ] && rm -f "$TMP_TAR"' EXIT
  if [ "$source_kind" = "tarball_local" ]; then
    SRC_TAR="$TARBALL_URL"
    [ -f "$SRC_TAR" ] || die "tarball not found: ${SRC_TAR}"
    ok "using local tarball ${SRC_TAR}"
  else
    TMP_TAR="${TMP_DIR}/source.tar.gz"
    curl -fsSL "$TARBALL_URL" -o "$TMP_TAR" || die "download failed: ${TARBALL_URL}"
    SRC_TAR="$TMP_TAR"
    ok "downloaded ${TARBALL_URL}"
  fi
  tar -xzf "$SRC_TAR" -C "$TMP_DIR" || die "could not extract ${TARBALL_URL}"
  # Layout: either the repo files sit directly at the tarball root (./-rooted), or the
  # tarball wraps them in one top-level directory (e.g. studio-alpha-main/). Ignore
  # __MACOSX and dot directories when counting.
  TOP_DIRS="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d ! -name '.*' ! -name '__MACOSX' | sort)"
  TOP_COUNT="$(printf '%s\n' "$TOP_DIRS" | grep -c . || true)"
  if [ -f "$TMP_DIR/dashboard/studiodashboard/__main__.py" ]; then
    SRC_ROOT="$TMP_DIR"
  elif [ "$TOP_COUNT" -eq 1 ]; then
    SRC_ROOT="$TOP_DIRS"
  else
    die "unexpected tarball layout: tarball must contain one top-level directory (or the repo files at its root)"
  fi
  if [ ! -f "$SRC_ROOT/dashboard/studiodashboard/__main__.py" ] || { [ ! -f "$SRC_ROOT/install.sh" ] && [ ! -d "$SRC_ROOT/studio" ]; }; then
    die "tarball does not look like Studio (need dashboard/studiodashboard/__main__.py and install.sh or studio/)"
  fi
  mkdir -p "$INSTALL_DIR"
  cp -R "${SRC_ROOT}/." "${INSTALL_DIR}/"
fi

if [ ! -f "${INSTALL_DIR}/dashboard/studiodashboard/__main__.py" ]; then
  die "install looks incomplete: ${INSTALL_DIR}/dashboard/studiodashboard/__main__.py not found"
fi
STUDIO_DIR="${INSTALL_DIR}/studio"
if [ ! -d "$STUDIO_DIR" ]; then
  die "install looks incomplete: ${STUDIO_DIR} not found"
fi

# Custom --dir: rewrite the default ~/studio-alpha paths in the files that agents read
# (manifests, skills, docs) so worktrees, scratch and docs stay consistent. The default
# install (~/studio-alpha) is left byte-for-byte unchanged.
if [ "$INSTALL_DIR" != "${HOME}/studio-alpha" ]; then
  "$PYTHON_BIN" - "$INSTALL_DIR" "$INSTALL_DIR" <<'PYEOF'
import pathlib, sys
install_dir = sys.argv[1]
root = pathlib.Path(sys.argv[2])
rel_paths = [
    "README.md",
    "dashboard/README.md",
    "studio/AGENTS.md",
    "studio/README.md",
    "studio/.opencode/agents/engineer.md",
    "studio/.opencode/agents/uiux.md",
    "studio/.opencode/agents/webmaster.md",
    "studio/.opencode/agents/chief.md",
    "studio/.opencode/skills/studio-operations/SKILL.md",
]
changed = []
for rel in rel_paths:
    path = root / rel
    if not path.is_file():
        continue
    text = path.read_text(encoding="utf-8")
    updated = text.replace("~/studio-alpha", install_dir)
    if updated != text:
        path.write_text(updated, encoding="utf-8")
        changed.append(rel)
if changed:
    print("rewrote ~/studio-alpha -> " + install_dir + " in " + ", ".join(changed))
PYEOF
  ok "custom --dir: rewrote ~/studio-alpha paths in agent manifests, skills and docs"
  say "  NOTE: custom --dir edits tracked docs/manifests in the checkout; for git updates run:"
  say "        git -C \"${INSTALL_DIR}\" checkout -- . && git -C \"${INSTALL_DIR}\" pull --ff-only"
fi

# --- 4. Config / PIN ----------------------------------------------------------
say ""
say "4/6 Configuring"
mkdir -p "$CONFIG_DIR" "$DATA_DIR"
chmod 700 "$CONFIG_DIR" 2>/dev/null || true

OLD_PIN=""
OLD_PORT=""
OLD_HOST=""
OLD_STUDIO_DIR=""
OLD_MODEL=""
if [ -f "$ENV_FILE" ]; then
  # Read only our known keys (never source arbitrary files).
  OLD_PIN="$(sed -n 's/^DASH_PIN=//p' "$ENV_FILE" | tail -n 1)"
  OLD_PORT="$(sed -n 's/^PORT=//p' "$ENV_FILE" | tail -n 1)"
  OLD_HOST="$(sed -n 's/^HOST=//p' "$ENV_FILE" | tail -n 1)"
  OLD_STUDIO_DIR="$(sed -n 's/^STUDIO_DIR=//p' "$ENV_FILE" | tail -n 1)"
  OLD_MODEL="$(sed -n 's/^STUDIO_MODEL=//p' "$ENV_FILE" | tail -n 1)"
fi

# Port: an explicit --port wins; otherwise keep the existing value; else default 4320.
if [ "$PORT_SET" -eq 0 ] && [ -n "$OLD_PORT" ]; then
  PORT="$OLD_PORT"
fi

PIN_NEW=0
if [ -n "$OLD_PIN" ]; then
  DASH_PIN="$OLD_PIN"
else
  DASH_PIN="$(od -An -N3 -tu4 /dev/urandom 2>/dev/null | tr -dc '0-9' | head -c 6 || true)"
  if [ "${#DASH_PIN}" -lt 6 ]; then
    DASH_PIN="$("$PYTHON_BIN" -c 'import secrets; print(secrets.token_hex(3))')"
  fi
  PIN_NEW=1
fi

MODEL_VALUE="${STUDIO_MODEL:-$OLD_MODEL}"
umask 077
{
  printf 'STUDIO_DIR=%s\n' "$STUDIO_DIR"
  printf 'DASH_PIN=%s\n' "$DASH_PIN"
  printf 'PORT=%s\n' "$PORT"
  printf 'HOST=127.0.0.1\n'
  printf 'DASH_DATA_DIR=%s\n' "$DATA_DIR"
  [ -n "$MODEL_VALUE" ] && printf 'STUDIO_MODEL=%s\n' "$MODEL_VALUE"
} > "$ENV_FILE"
chmod 600 "$ENV_FILE"
umask 022
ok "wrote ${ENV_FILE} (mode 600, host 127.0.0.1)"
if [ -n "$MODEL_VALUE" ]; then
  ok "OpenCode model override: ${MODEL_VALUE}"
else
  ok "OpenCode model: default (whatever OpenCode resolves for your API key)"
fi

# --- 5. Start the dashboard ---------------------------------------------------
say ""
say "5/6 Starting the dashboard"

load_env() {
  # Read the small env file we just wrote (safe: we generated it).
  while IFS= read -r line; do
    case "$line" in
      ''|'#'*) continue ;;
      *=*)
        key="${line%%=*}"
        value="${line#*=}"
        case "$key" in
          STUDIO_DIR|DASH_PIN|PORT|HOST|DASH_DATA_DIR|STUDIO_MODEL) export "$key=$value" ;;
        esac ;;
    esac
  done < "$ENV_FILE"
}

systemd_available() {
  command -v systemctl >/dev/null 2>&1 || return 1
  systemctl --user show-environment >/dev/null 2>&1 || return 1
}

stop_background() {
  if [ -f "${CONFIG_DIR}/dashboard.pid" ]; then
    old_pid="$(cat "${CONFIG_DIR}/dashboard.pid" 2>/dev/null || true)"
    if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
      kill "$old_pid" 2>/dev/null || true
      n=0
      while [ "$n" -lt 20 ] && kill -0 "$old_pid" 2>/dev/null; do
        sleep 0.1
        n=$((n + 1))
      done
    fi
    rm -f "${CONFIG_DIR}/dashboard.pid"
  fi
}

if [ "$FOREGROUND" -eq 1 ]; then
  ok "starting in the foreground (Ctrl+C to stop)"
  say ""
  say "  URL:  http://127.0.0.1:${PORT}/"
  if [ "$PIN_NEW" -eq 1 ]; then
    say "  PIN:  ${DASH_PIN} (saved in ${ENV_FILE})"
  else
    say "  PIN:  (unchanged — see ${ENV_FILE}; not enforced on loopback)"
  fi
  say ""
  cd "${INSTALL_DIR}/dashboard"
  load_env
  exec "$PYTHON_BIN" -m studiodashboard
fi

EXPECTED_PID=""
# Stop any dashboard we started earlier via nohup/pidfile before restarting (systemd or nohup).
stop_background

if systemd_available; then
  UNIT_DIR="${HOME}/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "${UNIT_DIR}/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=Studio (pre-alpha) dashboard
After=network.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}/dashboard
EnvironmentFile=${ENV_FILE}
ExecStart=${PYTHON_BIN} -m studiodashboard
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
  if systemctl --user daemon-reload >/dev/null 2>&1 && systemctl --user enable "${SERVICE_NAME}.service" >/dev/null 2>&1 && systemctl --user restart "${SERVICE_NAME}.service" >/dev/null 2>&1; then
    ok "started systemd --user service ${SERVICE_NAME}.service"
    EXPECTED_PID="$(systemctl --user show -p MainPID --value "${SERVICE_NAME}.service" 2>/dev/null || true)"
    pid_tries=0
    while [ "$pid_tries" -lt 10 ] && { [ -z "$EXPECTED_PID" ] || [ "$EXPECTED_PID" = "0" ]; }; do
      sleep 0.2
      pid_tries=$((pid_tries + 1))
      EXPECTED_PID="$(systemctl --user show -p MainPID --value "${SERVICE_NAME}.service" 2>/dev/null || true)"
    done
    if [ "$EXPECTED_PID" = "0" ]; then EXPECTED_PID=""; fi
  else
    warn "systemd --user start failed; falling back to a background process"
    systemd_available() { return 1; }
  fi
fi

if ! systemd_available; then
  LOG_FILE="${DATA_DIR}/dashboard.log"
  mkdir -p "$DATA_DIR"
  # Refuse to claim a port that another process is already answering on.
  if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    die "port ${PORT} is already in use by another process. Stop it or choose another --port."
  fi
  (
    cd "${INSTALL_DIR}/dashboard"
    load_env
    nohup "$PYTHON_BIN" -m studiodashboard >> "$LOG_FILE" 2>&1 &
    echo $! > "${CONFIG_DIR}/dashboard.pid"
  )
  EXPECTED_PID="$(cat "${CONFIG_DIR}/dashboard.pid" 2>/dev/null || true)"
  ok "started background process (pid ${EXPECTED_PID:-?}); log: ${LOG_FILE}"
fi

# Wait for health and make sure the answer comes from the process we just started.
health_url="http://127.0.0.1:${PORT}/api/health"
ready=0
health_pid=""
i=0
while [ "$i" -lt 50 ]; do
  health_body="$(curl -fsS "$health_url" 2>/dev/null || true)"
  if [ -n "$health_body" ]; then
    health_pid="$(printf '%s' "$health_body" | sed -n 's/.*"pid":[ ]*\([0-9][0-9]*\).*/\1/p')"
    if [ -n "$EXPECTED_PID" ] && [ "$EXPECTED_PID" != "0" ] && [ -n "$health_pid" ] && [ "$health_pid" != "$EXPECTED_PID" ]; then
      warn "port ${PORT} is answering from pid ${health_pid}, but our dashboard pid is ${EXPECTED_PID} — another instance owns the port"
      break
    fi
    ready=1
    break
  fi
  if [ -n "$EXPECTED_PID" ] && [ "$EXPECTED_PID" != "0" ] && ! kill -0 "$EXPECTED_PID" 2>/dev/null; then
    warn "dashboard process ${EXPECTED_PID} exited before becoming healthy (if systemd started it, the pid may differ; check the log/service)"
    break
  fi
  sleep 0.2
  i=$((i + 1))
done
if [ "$ready" -eq 1 ]; then
  ok "dashboard is healthy at ${health_url}${health_pid:+ (pid ${health_pid})}"
else
  warn "dashboard did not answer ${health_url} as ours yet — check the log/service (is port ${PORT} used by another process?)"
fi

# --- 6. Next steps ------------------------------------------------------------
say ""
say "6/6 Ready"
say ""
say "  Dashboard:  http://127.0.0.1:${PORT}/"
if [ "$PIN_NEW" -eq 1 ]; then
  say "  PIN:        ${DASH_PIN}"
  say "              (saved in ${ENV_FILE}, mode 600; not enforced on loopback — set HOST=0.0.0.0 to use it on a trusted LAN)"
else
  say "  PIN:        unchanged (saved in ${ENV_FILE})"
fi
say "  Studio dir: ${STUDIO_DIR}"
say "  Data dir:   ${DATA_DIR}"
say ""
say "OpenCode API key — required on first run"
say "  Ask the Master (the dashboard chat) and decision wakes need an OpenCode model provider."
say "  Without a provider key, Ask cannot reply. Run:"
say ""
if [ -n "$OPENCODE_BIN" ]; then
  say "    ${OPENCODE_BIN} auth login"
else
  say "    opencode auth login"
fi
say ""
say "  Choose one of:"
say "    - OpenCode Go — your OpenCode Go subscription API key"
say "    - OpenCode    — your OpenCode API key (the login menu lists it as \"OpenCode\")"
say "    - Preferred provider — your provider's own console API key (e.g. Anthropic, OpenAI,"
say "      Google, or another supported provider; paste the key from that provider's console,"
say "      or set its env var such as ANTHROPIC_API_KEY / OPENAI_API_KEY and log in with"
say "      'opencode auth login <provider>')"
say ""
say "  Then start Studio:"
say "    cd ${STUDIO_DIR} && opencode"
say ""
say "  Optional: node (Studio scripts: radar/sitrep actions) and gh (GitHub panels/actions)."
say "  They are not required; the dashboard degrades honestly without them."
say ""
say "Start the dashboard:"
if systemd_available; then
  say "  systemctl --user status ${SERVICE_NAME}.service"
  say "  systemctl --user restart ${SERVICE_NAME}.service   # after editing ${ENV_FILE}"
else
  say "  kill \$(cat ${CONFIG_DIR}/dashboard.pid)          # stop"
  say "  re-run this installer to restart with new settings"
fi
say ""
say "Uninstall:"
say "  systemctl --user disable --now ${SERVICE_NAME}.service 2>/dev/null || kill \$(cat ${CONFIG_DIR}/dashboard.pid 2>/dev/null)"
say "  rm -rf ${INSTALL_DIR} ${CONFIG_DIR} ${DATA_DIR}"
say "  # remove ${HOME}/.config/systemd/user/${SERVICE_NAME}.service if this used systemd"
say ""
