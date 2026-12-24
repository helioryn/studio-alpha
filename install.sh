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
#   --dir DIR        install directory (default: ~/studio-alpha)
#   --port N         dashboard port (default: 4320)
#   --no-opencode    do not install OpenCode if it is missing
#   --foreground     run the dashboard in the foreground (no service/background)
#   -h, --help       show this help
#
# Env:
#   STUDIO_ALPHA_REPO_URL   override the source (git URL, local path or tarball URL; default:
#                           https://github.com/helioryn/studio-alpha)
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

  --dir DIR        install directory (default: ~/studio-alpha)
  --port N         dashboard port (default: 4320)
  --no-opencode    do not install OpenCode if it is missing
  --foreground     run the dashboard in the foreground
  -h, --help       show this help

Environment:
  STUDIO_ALPHA_REPO_URL  override the source repo/path/tarball URL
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

if ! command -v tar >/dev/null 2>&1; then
  # Some systems ship bsdtar; a tarball extraction needs tar.
  die "tar is required for the tarball fallback. Install tar (or git) and re-run."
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
mkdir -p "$INSTALL_DIR"

source_kind="git"
case "$REPO_URL" in
  http://*|https://*|ssh://*|git@*|file://*) source_kind="git" ;;
  *.tar.gz|*.tgz) source_kind="tarball" ;;
  *)
    if [ -d "$REPO_URL" ]; then
      source_kind="local"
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
elif [ "$source_kind" = "git" ] && [ "$HAVE_GIT" -eq 1 ]; then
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
  # Tarball fallback (no git, or an explicit tarball URL).
  TARBALL_URL="$REPO_URL"
  case "$REPO_URL" in
    *.tar.gz|*.tgz) ;;
    https://github.com/*) TARBALL_URL="https://github.com/${REPO_SLUG}/archive/refs/heads/main.tar.gz" ;;
    *) die "cannot fetch ${REPO_URL} without git" ;;
  esac
  TMP_TAR="$(mktemp "${TMPDIR:-/tmp}/studio-alpha.XXXXXX.tar.gz")"
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/studio-alpha.XXXXXX")"
  trap 'rm -f "$TMP_TAR"; rm -rf "$TMP_DIR"' EXIT
  curl -fsSL "$TARBALL_URL" -o "$TMP_TAR" || die "download failed: ${TARBALL_URL}"
  tar -xzf "$TMP_TAR" -C "$TMP_DIR" || die "could not extract ${TARBALL_URL}"
  EXTRACTED="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  [ -n "$EXTRACTED" ] || die "unexpected tarball layout"
  mkdir -p "$INSTALL_DIR"
  cp -R "${EXTRACTED}/." "${INSTALL_DIR}/"
  ok "downloaded ${TARBALL_URL}"
fi

if [ ! -f "${INSTALL_DIR}/dashboard/studiodashboard/__main__.py" ]; then
  die "install looks incomplete: ${INSTALL_DIR}/dashboard/studiodashboard/__main__.py not found"
fi
STUDIO_DIR="${INSTALL_DIR}/studio"
if [ ! -d "$STUDIO_DIR" ]; then
  die "install looks incomplete: ${STUDIO_DIR} not found"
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
  else
    warn "systemd --user start failed; falling back to a background process"
    systemd_available() { return 1; }
  fi
fi

if ! systemd_available; then
  stop_background
  LOG_FILE="${DATA_DIR}/dashboard.log"
  mkdir -p "$DATA_DIR"
  (
    cd "${INSTALL_DIR}/dashboard"
    load_env
    nohup "$PYTHON_BIN" -m studiodashboard >> "$LOG_FILE" 2>&1 &
    echo $! > "${CONFIG_DIR}/dashboard.pid"
  )
  ok "started background process (pid $(cat "${CONFIG_DIR}/dashboard.pid" 2>/dev/null || echo '?')); log: ${LOG_FILE}"
fi

# Wait for health.
health_url="http://127.0.0.1:${PORT}/api/health"
ready=0
i=0
while [ "$i" -lt 50 ]; do
  if curl -fsS "$health_url" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.2
  i=$((i + 1))
done
if [ "$ready" -eq 1 ]; then
  ok "dashboard is healthy at ${health_url}"
else
  warn "dashboard did not answer ${health_url} yet — check the log/service"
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
say "    - OpenCode Go   — your OpenCode Go subscription API key"
say "    - OpenCode Zen  — your OpenCode (Zen) API key"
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
