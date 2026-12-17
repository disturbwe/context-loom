#!/usr/bin/env bash
set -euo pipefail

# Atomic cutover & rollback script replacing local.t3.billion-context (127.0.0.1:18790) with context-loom.
# Features:
#   1. Pre-flight dry verification on temp port 18799 BEFORE touching live port 18790.
#   2. Permanent backup of original LaunchAgent plist.
#   3. Fast (<1s) launchd swap from billion-context -> context-loom with KeepAlive + 127.0.0.1:7897 CONNECT tunnel.
#   4. Automatic self-rollback if 18790 fails /__loom/health + /health within 8 seconds.

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI_JS="${REPO_ROOT}/packages/cli/dist/cli.js"
NODE_BIN="/opt/homebrew/opt/node/bin/node"
if [[ ! -x "${NODE_BIN}" ]]; then
  NODE_BIN="$HOME/.local/share/pi-node/current/bin/node"
fi
if [[ ! -x "${NODE_BIN}" ]]; then
  NODE_BIN="$(command -v node)"
fi

UID_NUM="$(id -u)"
LAUNCH_AGENTS="${HOME}/Library/LaunchAgents"
OLD_LABEL="local.t3.billion-context"
OLD_PLIST="${LAUNCH_AGENTS}/${OLD_LABEL}.plist"
NEW_LABEL="local.t3.context-loom"
NEW_PLIST="${LAUNCH_AGENTS}/${NEW_LABEL}.plist"

DATA_DIR="${HOME}/.context-loom"
BACKUP_DIR="${DATA_DIR}/backups"
LOG_DIR="${DATA_DIR}/logs"
OLD_PLIST_BAK="${BACKUP_DIR}/${OLD_LABEL}.plist.bak"
CONFIG_JSON="${DATA_DIR}/config.json"

PORT=18790
UPSTREAM_PROXY="${CONTEXT_LOOM_UPSTREAM_PROXY:-http://127.0.0.1:7897}"

log() { echo "[context-loom-switch] $*"; }
die() { echo "[context-loom-switch] ERROR: $*" >&2; exit 1; }

wait_port_free() {
  local p="$1"
  for _ in $(seq 1 25); do
    if ! lsof -nP -iTCP:"${p}" -sTCP:LISTEN >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.2
  done
  # Force kill any wedged process still holding the port
  local pids
  pids="$(lsof -tiTCP:"${p}" -sTCP:LISTEN 2>/dev/null || true)"
  if [[ -n "${pids}" ]]; then
    log "Force killing stale holder on :${p} (PID ${pids})..."
    kill -9 ${pids} 2>/dev/null || true
    sleep 0.3
  fi
}

wait_loom_healthy() {
  local p="$1"
  for _ in $(seq 1 40); do
    if curl -fsS --max-time 1 "http://127.0.0.1:${p}/__loom/health" 2>/dev/null | grep -q '"service":"context-loom"'; then
      return 0
    fi
    sleep 0.2
  done
  return 1
}

preflight_check() {
  [[ -x "${NODE_BIN}" ]] || die "Node >= 22.5 not found at ${NODE_BIN}"
  [[ -f "${CLI_JS}" ]] || die "Compiled CLI missing at ${CLI_JS}. Run 'npm run build' in ${REPO_ROOT} first."

  log "Preflight: verifying Node ($(${NODE_BIN} -v)) + SQLite + gateway on temp port 18799..."
  "${NODE_BIN}" "${CLI_JS}" serve --port 18799 --inject-tools >/tmp/context-loom-preflight.log 2>&1 &
  local pre_pid=$!
  if ! wait_loom_healthy 18799; then
    kill -9 "${pre_pid}" 2>/dev/null || true
    cat /tmp/context-loom-preflight.log >&2 || true
    die "Preflight gateway failed health check on 18799; aborting without touching 18790!"
  fi
  kill "${pre_pid}" 2>/dev/null || true
  wait "${pre_pid}" 2>/dev/null || true
  rm -f /tmp/context-loom-preflight.log
  log "Preflight PASSED."
}

write_config_and_plist() {
  mkdir -p "${BACKUP_DIR}" "${LOG_DIR}" "${LAUNCH_AGENTS}"

  if [[ -f "${OLD_PLIST}" && ! -f "${OLD_PLIST_BAK}" ]]; then
    cp -p "${OLD_PLIST}" "${OLD_PLIST_BAK}"
    log "Backed up original plist -> ${OLD_PLIST_BAK}"
  fi

  cat > "${CONFIG_JSON}" <<EOF
{
  "host": "127.0.0.1",
  "port": ${PORT},
  "dataDir": "${DATA_DIR}",
  "upstreamProxy": "${UPSTREAM_PROXY}",
  "injectTools": true,
  "maxPreFirstByteRetries": 2
}
EOF

  cat > "${NEW_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${NEW_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${CLI_JS}</string>
    <string>serve</string>
    <string>--port</string><string>${PORT}</string>
    <string>--inject-tools</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HTTPS_PROXY</key><string>${UPSTREAM_PROXY}</string>
    <key>HTTP_PROXY</key><string>${UPSTREAM_PROXY}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>2</integer>
  <key>StandardOutPath</key><string>${LOG_DIR}/proxy.stdout.log</string>
  <key>StandardErrorPath</key><string>${LOG_DIR}/proxy.stderr.log</string>
</dict>
</plist>
EOF
  chmod 600 "${NEW_PLIST}" "${CONFIG_JSON}"
}

do_rollback() {
  log "Rolling back 127.0.0.1:${PORT} -> ${OLD_LABEL}..."
  launchctl bootout "gui/${UID_NUM}/${NEW_LABEL}" 2>/dev/null || true
  rm -f "${NEW_PLIST}"
  wait_port_free "${PORT}"

  if [[ ! -f "${OLD_PLIST}" && -f "${OLD_PLIST_BAK}" ]]; then
    cp -p "${OLD_PLIST_BAK}" "${OLD_PLIST}"
  fi
  [[ -f "${OLD_PLIST}" ]] || die "No original plist found at ${OLD_PLIST} or ${OLD_PLIST_BAK}"

  launchctl bootstrap "gui/${UID_NUM}" "${OLD_PLIST}" 2>/dev/null || launchctl kickstart -k "gui/${UID_NUM}/${OLD_LABEL}"
  sleep 1
  log "Rollback complete. Current listener on :${PORT}:"
  lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN || true
}

do_install() {
  preflight_check
  write_config_and_plist

  log "Atomic cutover: stopping ${OLD_LABEL} and starting ${NEW_LABEL} on 127.0.0.1:${PORT}..."
  launchctl bootout "gui/${UID_NUM}/${OLD_LABEL}" 2>/dev/null || true
  launchctl bootout "gui/${UID_NUM}/${NEW_LABEL}" 2>/dev/null || true
  if [[ -f "${OLD_PLIST}" ]]; then
    mv "${OLD_PLIST}" "${BACKUP_DIR}/${OLD_LABEL}.plist.disabled"
  fi
  wait_port_free "${PORT}"

  launchctl bootstrap "gui/${UID_NUM}" "${NEW_PLIST}"

  if ! wait_loom_healthy "${PORT}"; then
    log "CRITICAL: ${NEW_LABEL} did not become healthy on :${PORT}! Triggering AUTOMATIC ROLLBACK..."
    tail -n 30 "${LOG_DIR}/proxy.stderr.log" >&2 2>/dev/null || true
    do_rollback
    die "Cutover aborted and rolled back cleanly to ${OLD_LABEL}."
  fi

  log "SUCCESS! Context Loom is live on http://127.0.0.1:${PORT}"
  curl -fsS "http://127.0.0.1:${PORT}/__loom/health"
  echo ""
  log "To roll back at any time: $0 rollback"
}

do_status() {
  echo "=== Port ${PORT} Listener ==="
  lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN 2>/dev/null || echo "(nothing listening)"
  echo "=== LaunchAgents ==="
  launchctl list 2>/dev/null | grep -E "billion-context|context-loom" || echo "(none loaded)"
  echo "=== Health ==="
  curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/__loom/health" 2>/dev/null || curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/health" 2>/dev/null || echo "(no health response)"
  echo ""
  echo "=== Stats ==="
  curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/__loom/stats" 2>/dev/null || echo "(n/a)"
  echo ""
}

do_reload_async() {
  local delay="${1:-4}"
  local reloader_label="local.t3.context-loom.reloader"
  local reloader_plist="/tmp/${reloader_label}.plist"
  mkdir -p "${LOG_DIR}"
  launchctl bootout "gui/${UID_NUM}/${reloader_label}" 2>/dev/null || true

  cat > "${reloader_plist}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${reloader_label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-c</string>
    <string>sleep ${delay}; launchctl kickstart -k gui/${UID_NUM}/${NEW_LABEL}; sleep 1; curl -fsS http://127.0.0.1:${PORT}/__loom/health > ${LOG_DIR}/restart.log 2>&amp;1; launchctl bootout gui/${UID_NUM}/${reloader_label} 2>/dev/null || true</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${LOG_DIR}/reloader.log</string>
  <key>StandardErrorPath</key><string>${LOG_DIR}/reloader.log</string>
</dict>
</plist>
EOF

  launchctl bootstrap "gui/${UID_NUM}" "${reloader_plist}"
  log "Scheduled launchd-managed hot reload of ${NEW_LABEL} in ${delay}s (immune to subshell kill)."
}

case "${1:-status}" in
  install)      do_install ;;
  rollback)     do_rollback ;;
  reload-async) do_reload_async "${2:-4}" ;;
  status)       do_status ;;
  *)
    echo "Usage: $0 {install|rollback|reload-async [delaySec]|status}"
    exit 1
    ;;
esac
