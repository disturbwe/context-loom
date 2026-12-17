#!/usr/bin/env bash
set -euo pipefail

# Atomic cutover & rollback script replacing local.t3.billion-context (127.0.0.1:18790) with context-loom.
# Features:
#   1. Isolated preflight verification on a dynamic free port + temp CONTEXT_LOOM_DIR (verifying pid + sqlite backend)
#      and plutil -lint validation of candidate plist BEFORE touching live port 18790.
#   2. Non-destructive merge of ~/.context-loom/config.json (preserving existing user keys) with timestamped backups.
#   3. Safe listener ownership checks (never blindly kill -9 unknown processes on 18790).
#   4. Atomic swap + automatic rollback on launchctl bootstrap or health-check failure, verifying listener health.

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
OLD_PLIST_DISABLED="${BACKUP_DIR}/${OLD_LABEL}.plist.disabled"
CONFIG_JSON="${DATA_DIR}/config.json"

PORT=18790
UPSTREAM_PROXY="${CONTEXT_LOOM_UPSTREAM_PROXY:-http://127.0.0.1:7897}"

PREFLIGHT_DIR=""
STAGE_DIR=""
PREFLIGHT_PID=""

log() { echo "[context-loom-switch] $*"; }
die() { echo "[context-loom-switch] ERROR: $*" >&2; exit 1; }

cleanup_temp() {
  if [[ -n "${PREFLIGHT_PID}" ]] && kill -0 "${PREFLIGHT_PID}" 2>/dev/null; then
    kill "${PREFLIGHT_PID}" 2>/dev/null || true
    sleep 0.2
    kill -9 "${PREFLIGHT_PID}" 2>/dev/null || true
  fi
  if [[ -n "${PREFLIGHT_DIR}" && -d "${PREFLIGHT_DIR}" ]]; then
    rm -rf "${PREFLIGHT_DIR}"
  fi
  if [[ -n "${STAGE_DIR}" && -d "${STAGE_DIR}" ]]; then
    rm -rf "${STAGE_DIR}"
  fi
}
trap cleanup_temp EXIT

pick_free_port() {
  "${NODE_BIN}" -e '
    const net = require("node:net");
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") process.exit(1);
      process.stdout.write(String(addr.port));
      server.close();
    });
  '
}

get_launchd_service_pid() {
  local label="$1"
  launchctl print "gui/${UID_NUM}/${label}" 2>/dev/null | awk '/^\tpid = / { print $3; exit }' || true
}

verify_plist_entrypoint_exists() {
  local plist="$1"
  "${NODE_BIN}" -e '
    const fs = require("node:fs");
    const { execFileSync } = require("node:child_process");
    const raw = execFileSync("plutil", ["-convert", "json", "-o", "-", process.argv[1]], { encoding: "utf8" });
    const obj = JSON.parse(raw);
    const args = Array.isArray(obj.ProgramArguments) ? obj.ProgramArguments : (obj.Program ? [obj.Program] : []);
    if (args.length === 0) process.exit(1);
    if (!fs.existsSync(args[0])) {
      console.error("Missing plist executable:", args[0]);
      process.exit(1);
    }
    if (args.length >= 2 && typeof args[1] === "string" && args[1].startsWith("/") && !fs.existsSync(args[1])) {
      console.error("Missing plist script entrypoint:", args[1]);
      process.exit(1);
    }
  ' "${plist}"
}

is_managed_process() {
  local pid="$1"
  local cmd new_pid old_pid
  cmd="$(ps -p "${pid}" -o command= 2>/dev/null || true)"
  if [[ -z "${cmd}" ]]; then
    return 1
  fi

  # 1. Exact PID owned by our launchd labels
  new_pid="$(get_launchd_service_pid "${NEW_LABEL}")"
  old_pid="$(get_launchd_service_pid "${OLD_LABEL}")"
  if [[ -n "${new_pid}" && "${pid}" == "${new_pid}" ]] || [[ -n "${old_pid}" && "${pid}" == "${old_pid}" ]]; then
    return 0
  fi

  # 2. Exact entrypoint check (never match unrelated commands whose args merely mention "context-loom")
  case "${cmd}" in
    *"${CLI_JS}"*" serve"*|*"/packages/cli/dist/cli.js serve"*|*"/billion-context"*" serve"*|*"billion-context/dist/"*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

check_port_owner_safe() {
  local p="$1"
  local pids pid cmd
  pids="$(lsof -tiTCP:"${p}" -sTCP:LISTEN 2>/dev/null || true)"
  if [[ -z "${pids}" ]]; then
    return 0
  fi
  while IFS= read -r pid; do
    [[ -n "${pid}" ]] || continue
    if ! is_managed_process "${pid}"; then
      cmd="$(ps -p "${pid}" -o command= 2>/dev/null || true)"
      echo "[context-loom-switch] ERROR: Port ${p} is owned by an unrecognized process (PID ${pid}: ${cmd:-<unknown>}). Aborting safely without terminating it." >&2
      return 1
    fi
  done <<< "${pids}"
  return 0
}

wait_port_free_safe() {
  local p="$1"
  local pids pid cmd
  for _ in $(seq 1 25); do
    if ! lsof -nP -iTCP:"${p}" -sTCP:LISTEN >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.2
  done

  pids="$(lsof -tiTCP:"${p}" -sTCP:LISTEN 2>/dev/null || true)"
  if [[ -z "${pids}" ]]; then
    return 0
  fi

  # Verify every listener belongs to billion-context or context-loom before sending signals
  while IFS= read -r pid; do
    [[ -n "${pid}" ]] || continue
    if ! is_managed_process "${pid}"; then
      cmd="$(ps -p "${pid}" -o command= 2>/dev/null || true)"
      echo "[context-loom-switch] ERROR: Refusing to terminate unrecognized listener on :${p} (PID ${pid}: ${cmd:-<unknown>})." >&2
      return 1
    fi
  done <<< "${pids}"

  log "Terminating lingering managed listener(s) on :${p}..."
  while IFS= read -r pid; do
    [[ -n "${pid}" ]] || continue
    if is_managed_process "${pid}"; then
      kill "${pid}" 2>/dev/null || true
    fi
  done <<< "${pids}"
  sleep 0.5

  # Escalate to SIGKILL only if still alive and still verified as a managed process
  pids="$(lsof -tiTCP:"${p}" -sTCP:LISTEN 2>/dev/null || true)"
  if [[ -n "${pids}" ]]; then
    while IFS= read -r pid; do
      [[ -n "${pid}" ]] || continue
      if ! is_managed_process "${pid}"; then
        cmd="$(ps -p "${pid}" -o command= 2>/dev/null || true)"
        echo "[context-loom-switch] ERROR: Refusing to SIGKILL unrecognized listener on :${p} (PID ${pid}: ${cmd:-<unknown>})." >&2
        return 1
      fi
      log "Force killing wedged managed process on :${p} (PID ${pid})..."
      kill -9 "${pid}" 2>/dev/null || true
    done <<< "${pids}"
    sleep 0.3
  fi

  if lsof -nP -iTCP:"${p}" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "[context-loom-switch] ERROR: Port ${p} is still occupied after stopping managed listeners." >&2
    return 1
  fi
  return 0
}

verify_loom_health_json() {
  local body="$1"
  local expected_pid="${2:-}"
  "${NODE_BIN}" -e '
    const body = process.argv[1];
    const expectedPid = process.argv[2];
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      process.exit(1);
    }
    if (!data || data.ok !== true) process.exit(1);
    if (data.service !== "context-loom") process.exit(1);
    if (data.backend !== "sqlite") process.exit(1);
    if (!Number.isInteger(data.pid) || data.pid <= 0) process.exit(1);
    if (expectedPid && Number(data.pid) !== Number(expectedPid)) process.exit(1);
    process.stdout.write(String(data.pid));
  ' "${body}" "${expected_pid}" 2>/dev/null
}

wait_loom_healthy_strict() {
  local p="$1"
  local expected_pid="${2:-}"
  local body reported_pid
  for _ in $(seq 1 40); do
    if [[ -n "${expected_pid}" ]] && ! kill -0 "${expected_pid}" 2>/dev/null; then
      log "Target process (PID ${expected_pid}) exited before passing health check."
      return 1
    fi
    body="$(curl -fsS --max-time 1 "http://127.0.0.1:${p}/__loom/health" 2>/dev/null || true)"
    if [[ -n "${body}" ]]; then
      reported_pid="$(verify_loom_health_json "${body}" "${expected_pid}" || true)"
      if [[ -n "${reported_pid}" ]] && kill -0 "${reported_pid}" 2>/dev/null; then
        return 0
      fi
    fi
    sleep 0.2
  done
  return 1
}

wait_rollback_healthy() {
  local p="$1"
  local expected_service="${2:-billion-context}"
  local pids pid cmd body reported_pid
  for _ in $(seq 1 40); do
    pids="$(lsof -tiTCP:"${p}" -sTCP:LISTEN 2>/dev/null || true)"
    if [[ -n "${pids}" ]]; then
      local matched=0
      while IFS= read -r pid; do
        [[ -n "${pid}" ]] || continue
        cmd="$(ps -p "${pid}" -o command= 2>/dev/null || true)"
        case "${cmd}" in
          *"${expected_service}"*)
            matched=1
            break
            ;;
        esac
      done <<< "${pids}"
      if [[ "${matched}" -eq 1 ]]; then
        if [[ "${expected_service}" == "context-loom" ]]; then
          body="$(curl -fsS --max-time 1 "http://127.0.0.1:${p}/__loom/health" 2>/dev/null || true)"
          if [[ -n "${body}" ]]; then
            reported_pid="$(verify_loom_health_json "${body}" || true)"
            if [[ -n "${reported_pid}" ]] && kill -0 "${reported_pid}" 2>/dev/null; then
              return 0
            fi
          fi
        else
          if curl -fsS --max-time 1 "http://127.0.0.1:${p}/health" >/dev/null 2>&1 || \
             curl -fsS --max-time 1 "http://127.0.0.1:${p}/__loom/health" >/dev/null 2>&1; then
            return 0
          fi
        fi
      fi
    fi
    sleep 0.2
  done
  return 1
}

find_valid_old_plist() {
  local candidate
  for candidate in "${OLD_PLIST}" "${OLD_PLIST_BAK}" "${OLD_PLIST_DISABLED}"; do
    if [[ -f "${candidate}" ]] && plutil -lint "${candidate}" >/dev/null 2>&1; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  done
  return 1
}

render_new_plist() {
  local target_plist="$1"
  cat > "${target_plist}" <<EOF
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
  chmod 600 "${target_plist}"
}

render_merged_config() {
  local out_config="$1"
  "${NODE_BIN}" -e '
    const fs = require("node:fs");
    const existingPath = process.argv[1];
    const outPath = process.argv[2];
    const defaults = {
      host: "127.0.0.1",
      port: Number(process.argv[3]),
      dataDir: process.argv[4],
      upstreamProxy: process.argv[5],
      injectTools: true,
      maxPreFirstByteRetries: 2,
    };
    let existing = {};
    if (fs.existsSync(existingPath)) {
      const raw = fs.readFileSync(existingPath, "utf8").trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(`Expected JSON object in ${existingPath}`);
        }
        existing = parsed;
      }
    }
    // Preserve all existing user keys (models, engine, defaultUpstream, etc.) and fill only missing defaults.
    const merged = { ...defaults, ...existing };
    fs.writeFileSync(outPath, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  ' "${CONFIG_JSON}" "${out_config}" "${PORT}" "${DATA_DIR}" "${UPSTREAM_PROXY}"
  chmod 600 "${out_config}"
}

preflight_check() {
  [[ -x "${NODE_BIN}" ]] || die "Node >= 22.5 not found at ${NODE_BIN}"
  command -v plutil >/dev/null 2>&1 || die "plutil is required on macOS to validate LaunchAgent plists."

  if [[ ! -f "${CLI_JS}" || "${CONTEXT_LOOM_BUILD:-0}" == "1" ]]; then
    log "Building context-loom workspace in ${REPO_ROOT}..."
    PATH="$(dirname "${NODE_BIN}"):${PATH}" npm --prefix "${REPO_ROOT}" run build
  fi
  [[ -f "${CLI_JS}" ]] || die "Compiled CLI missing at ${CLI_JS}. Run 'npm run build' in ${REPO_ROOT} first."

  PREFLIGHT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/context-loom-preflight.XXXXXX")"
  local pre_log="${PREFLIGHT_DIR}/preflight.log"
  local pre_port
  pre_port="$(pick_free_port)"
  [[ -n "${pre_port}" ]] || die "Failed to allocate a free dynamic port for preflight."

  log "Preflight: verifying Node ($(${NODE_BIN} -v)) + SQLite + gateway in isolated dir on dynamic port ${pre_port}..."
  CONTEXT_LOOM_DIR="${PREFLIGHT_DIR}" "${NODE_BIN}" "${CLI_JS}" serve \
    --port "${pre_port}" --data-dir "${PREFLIGHT_DIR}" --inject-tools >"${pre_log}" 2>&1 &
  PREFLIGHT_PID=$!

  if ! wait_loom_healthy_strict "${pre_port}" "${PREFLIGHT_PID}"; then
    kill "${PREFLIGHT_PID}" 2>/dev/null || true
    sleep 0.2
    kill -9 "${PREFLIGHT_PID}" 2>/dev/null || true
    wait "${PREFLIGHT_PID}" 2>/dev/null || true
    PREFLIGHT_PID=""
    cat "${pre_log}" >&2 || true
    die "Preflight gateway failed strict health check (pid + sqlite) on :${pre_port}; aborting without touching :${PORT}!"
  fi

  if ! kill -0 "${PREFLIGHT_PID}" 2>/dev/null; then
    PREFLIGHT_PID=""
    cat "${pre_log}" >&2 || true
    die "Preflight gateway process exited unexpectedly; aborting without touching :${PORT}!"
  fi

  kill "${PREFLIGHT_PID}" 2>/dev/null || true
  wait "${PREFLIGHT_PID}" 2>/dev/null || true
  PREFLIGHT_PID=""
  rm -rf "${PREFLIGHT_DIR}"
  PREFLIGHT_DIR=""
  log "Preflight PASSED (verified live pid + sqlite backend on isolated temp dir)."
}

do_rollback() {
  command -v plutil >/dev/null 2>&1 || die "plutil is required to validate backup plist before rollback."

  # Pre-validate backup plist syntax AND entrypoint binary BEFORE stopping local.t3.context-loom!
  local src_plist
  if ! src_plist="$(find_valid_old_plist)"; then
    die "Cannot rollback: no valid backup plist found (checked ${OLD_PLIST}, ${OLD_PLIST_BAK}, ${OLD_PLIST_DISABLED}) or plutil -lint failed. Leaving current service untouched."
  fi
  if ! verify_plist_entrypoint_exists "${src_plist}"; then
    die "Cannot rollback: target executable/script in ${src_plist} does not exist on disk. Leaving current service untouched."
  fi
  log "Validated rollback plist syntax and entrypoint: ${src_plist}"

  check_port_owner_safe "${PORT}" || die "Aborting rollback because an unrecognized process owns :${PORT}."

  # Preserve a snapshot of the current NEW_PLIST so we can recover if rollback bootstrap/health fails!
  STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/context-loom-rollback.XXXXXX")"
  local prev_new_plist_backup=""
  if [[ -f "${NEW_PLIST}" ]]; then
    prev_new_plist_backup="${STAGE_DIR}/${NEW_LABEL}.prev.plist"
    cp -p "${NEW_PLIST}" "${prev_new_plist_backup}"
  fi

  local rollback_err=""
  set +e
  log "Rolling back 127.0.0.1:${PORT} -> ${OLD_LABEL}..."
  launchctl bootout "gui/${UID_NUM}/${NEW_LABEL}" 2>/dev/null || true
  if ! wait_port_free_safe "${PORT}"; then
    rollback_err="Port ${PORT} did not become free cleanly during rollback"
  fi

  if [[ -z "${rollback_err}" ]]; then
    mkdir -p "${LAUNCH_AGENTS}"
    if [[ "${src_plist}" != "${OLD_PLIST}" ]]; then
      cp -p "${src_plist}" "${OLD_PLIST}"
      chmod 600 "${OLD_PLIST}"
    fi
    if ! launchctl bootstrap "gui/${UID_NUM}" "${OLD_PLIST}" 2>/dev/null; then
      if ! launchctl kickstart -k "gui/${UID_NUM}/${OLD_LABEL}" 2>/dev/null; then
        rollback_err="Failed to bootstrap or kickstart ${OLD_LABEL} during rollback"
      fi
    fi
  fi

  if [[ -z "${rollback_err}" ]]; then
    if ! wait_rollback_healthy "${PORT}" "billion-context"; then
      rollback_err="Rollback started ${OLD_LABEL} but listener health check on :${PORT} failed"
    fi
  fi
  set -e

  if [[ -n "${rollback_err}" ]]; then
    log "ERROR: ${rollback_err}. Restoring previous ${NEW_LABEL}..."
    launchctl bootout "gui/${UID_NUM}/${OLD_LABEL}" 2>/dev/null || true
    rm -f "${OLD_PLIST}"
    if [[ -n "${prev_new_plist_backup}" && -f "${prev_new_plist_backup}" ]]; then
      cp -p "${prev_new_plist_backup}" "${NEW_PLIST}"
      chmod 600 "${NEW_PLIST}"
      launchctl bootstrap "gui/${UID_NUM}" "${NEW_PLIST}" 2>/dev/null || launchctl kickstart -k "gui/${UID_NUM}/${NEW_LABEL}" 2>/dev/null || true
      if wait_context_loom_healthy "${PORT}"; then
        log "Recovered previous ${NEW_LABEL} cleanly on :${PORT}."
      else
        log "WARNING: Could not verify recovered ${NEW_LABEL} health on :${PORT}."
      fi
    fi
    die "${rollback_err} (aborted rollback and restored previous service)."
  fi

  # Only remove NEW_PLIST AFTER OLD_LABEL is verified healthy on :PORT!
  rm -f "${NEW_PLIST}"
  log "Rollback complete and verified healthy on :${PORT}:"
  lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN || true
}

do_install() {
  # Phase 1: Pre-validate everything BEFORE stopping or modifying any live service/files
  preflight_check
  check_port_owner_safe "${PORT}" || die "Aborting install without touching live service."

  STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/context-loom-stage.XXXXXX")"
  local candidate_plist="${STAGE_DIR}/${NEW_LABEL}.plist"
  local candidate_config="${STAGE_DIR}/config.json"

  render_new_plist "${candidate_plist}"
  plutil -lint "${candidate_plist}" >/dev/null || die "Generated candidate plist failed plutil -lint: ${candidate_plist}"
  log "Candidate plist passed plutil -lint."

  render_merged_config "${candidate_config}"
  log "Prepared merged config candidate (preserving existing user keys)."

  # Phase 2: Save backups before any cutover mutations
  mkdir -p "${BACKUP_DIR}" "${LOG_DIR}" "${LAUNCH_AGENTS}"
  local ts
  ts="$(date +%Y%m%d-%H%M%S)"

  local had_config=0
  local config_bak=""
  if [[ -f "${CONFIG_JSON}" ]]; then
    had_config=1
    config_bak="${BACKUP_DIR}/config.json.${ts}.bak"
    cp -p "${CONFIG_JSON}" "${config_bak}"
    chmod 600 "${config_bak}"
    log "Backed up existing config.json -> ${config_bak}"
  fi

  local had_old_plist=0
  local old_plist_run_bak=""
  if [[ -f "${OLD_PLIST}" ]]; then
    had_old_plist=1
    if [[ ! -f "${OLD_PLIST_BAK}" ]]; then
      cp -p "${OLD_PLIST}" "${OLD_PLIST_BAK}"
      log "Backed up original plist -> ${OLD_PLIST_BAK}"
    fi
    old_plist_run_bak="${BACKUP_DIR}/${OLD_LABEL}.plist.${ts}.bak"
    cp -p "${OLD_PLIST}" "${old_plist_run_bak}"
  fi

  local had_new_plist=0
  local prev_new_plist_bak=""
  if [[ -f "${NEW_PLIST}" ]]; then
    had_new_plist=1
    prev_new_plist_bak="${BACKUP_DIR}/${NEW_LABEL}.plist.${ts}.bak"
    cp -p "${NEW_PLIST}" "${prev_new_plist_bak}"
    log "Backed up previous ${NEW_LABEL} plist -> ${prev_new_plist_bak}"
  fi

  # Phase 3: Atomic cutover wrapped in explicit error capture (set +e so ANY failure triggers rollback)
  log "Atomic cutover: stopping previous listener and starting ${NEW_LABEL} on 127.0.0.1:${PORT}..."
  local cutover_ok=1
  local cutover_reason=""

  set +e
  launchctl bootout "gui/${UID_NUM}/${OLD_LABEL}" 2>/dev/null || true
  launchctl bootout "gui/${UID_NUM}/${NEW_LABEL}" 2>/dev/null || true

  if [[ -f "${OLD_PLIST}" ]]; then
    if ! mv "${OLD_PLIST}" "${OLD_PLIST_DISABLED}"; then
      cutover_ok=0
      cutover_reason="Failed to move ${OLD_PLIST} to ${OLD_PLIST_DISABLED}"
    fi
  fi

  if [[ "${cutover_ok}" -eq 1 ]]; then
    if ! wait_port_free_safe "${PORT}"; then
      cutover_ok=0
      cutover_reason="Port ${PORT} did not become free cleanly"
    fi
  fi

  if [[ "${cutover_ok}" -eq 1 ]]; then
    if ! cp -p "${candidate_config}" "${CONFIG_JSON}" || ! chmod 600 "${CONFIG_JSON}"; then
      cutover_ok=0
      cutover_reason="Failed to write merged ${CONFIG_JSON}"
    fi
  fi

  if [[ "${cutover_ok}" -eq 1 ]]; then
    if ! cp -p "${candidate_plist}" "${NEW_PLIST}" || ! chmod 600 "${NEW_PLIST}"; then
      cutover_ok=0
      cutover_reason="Failed to install ${NEW_PLIST}"
    fi
  fi

  if [[ "${cutover_ok}" -eq 1 ]]; then
    if ! launchctl bootstrap "gui/${UID_NUM}" "${NEW_PLIST}"; then
      cutover_ok=0
      cutover_reason="launchctl bootstrap failed for ${NEW_PLIST}"
    fi
  fi

  if [[ "${cutover_ok}" -eq 1 ]]; then
    if ! wait_loom_healthy_strict "${PORT}"; then
      cutover_ok=0
      cutover_reason="${NEW_LABEL} failed strict /__loom/health (pid + sqlite) on :${PORT}"
    fi
  fi
  set -e

  if [[ "${cutover_ok}" -ne 1 ]]; then
    log "CRITICAL: ${cutover_reason}! Triggering AUTOMATIC ROLLBACK..."
    tail -n 30 "${LOG_DIR}/proxy.stderr.log" >&2 2>/dev/null || true

    set +e
    launchctl bootout "gui/${UID_NUM}/${NEW_LABEL}" 2>/dev/null || true

    # Restore config.json backup (or remove newly created file if none existed prior)
    if [[ "${had_config}" -eq 1 && -n "${config_bak}" && -f "${config_bak}" ]]; then
      cp -p "${config_bak}" "${CONFIG_JSON}"
      chmod 600 "${CONFIG_JSON}"
      log "Restored config.json from ${config_bak}"
    elif [[ "${had_config}" -eq 0 ]]; then
      rm -f "${CONFIG_JSON}"
    fi

    local rb_verified=0
    if [[ "${had_old_plist}" -eq 1 ]]; then
      rm -f "${NEW_PLIST}"
      wait_port_free_safe "${PORT}"
      local restore_src=""
      if [[ -n "${old_plist_run_bak}" && -f "${old_plist_run_bak}" ]] && plutil -lint "${old_plist_run_bak}" >/dev/null 2>&1; then
        restore_src="${old_plist_run_bak}"
      else
        restore_src="$(find_valid_old_plist || true)"
      fi
      if [[ -n "${restore_src}" ]]; then
        if [[ "${restore_src}" != "${OLD_PLIST}" ]]; then
          cp -p "${restore_src}" "${OLD_PLIST}"
          chmod 600 "${OLD_PLIST}"
        fi
        launchctl bootstrap "gui/${UID_NUM}" "${OLD_PLIST}" 2>/dev/null || launchctl kickstart -k "gui/${UID_NUM}/${OLD_LABEL}"
        if wait_rollback_healthy "${PORT}" "billion-context"; then
          rb_verified=1
        fi
      fi
    elif [[ "${had_new_plist}" -eq 1 && -n "${prev_new_plist_bak}" && -f "${prev_new_plist_bak}" ]] && plutil -lint "${prev_new_plist_bak}" >/dev/null 2>&1; then
      wait_port_free_safe "${PORT}"
      cp -p "${prev_new_plist_bak}" "${NEW_PLIST}"
      chmod 600 "${NEW_PLIST}"
      launchctl bootstrap "gui/${UID_NUM}" "${NEW_PLIST}" 2>/dev/null || launchctl kickstart -k "gui/${UID_NUM}/${NEW_LABEL}"
      if wait_rollback_healthy "${PORT}" "context-loom"; then
        rb_verified=1
      fi
    else
      rm -f "${NEW_PLIST}"
      local fallback_old
      fallback_old="$(find_valid_old_plist || true)"
      if [[ -n "${fallback_old}" ]]; then
        wait_port_free_safe "${PORT}"
        if [[ "${fallback_old}" != "${OLD_PLIST}" ]]; then
          cp -p "${fallback_old}" "${OLD_PLIST}"
          chmod 600 "${OLD_PLIST}"
        fi
        launchctl bootstrap "gui/${UID_NUM}" "${OLD_PLIST}" 2>/dev/null || launchctl kickstart -k "gui/${UID_NUM}/${OLD_LABEL}"
        if wait_rollback_healthy "${PORT}" "billion-context"; then
          rb_verified=1
        fi
      fi
    fi
    set -e

    if [[ "${rb_verified}" -eq 1 ]]; then
      die "Cutover aborted (${cutover_reason}) and automatically rolled back with verified listener on :${PORT}."
    else
      die "Cutover aborted (${cutover_reason}); rollback attempted, please check listener status on :${PORT} with '$0 status'."
    fi
  fi

  rm -rf "${STAGE_DIR}"
  STAGE_DIR=""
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
  [[ "${delay}" =~ ^[0-9]+$ ]] || die "Invalid delay '${delay}': expected non-negative integer seconds."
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

  plutil -lint "${reloader_plist}" >/dev/null || die "Generated reloader plist failed plutil -lint."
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
