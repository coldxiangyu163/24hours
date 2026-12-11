#!/usr/bin/env bash
# 24hours desktop workbench lifecycle script (start / stop / restart / status / logs)
#
# Safe to symlink anywhere on PATH, e.g.:
#   ln -sf /path/to/24hours/scripts/24hours.sh ~/.local/bin/24hours-app
#
# Usage:
#   24hours.sh start   [--ui | --daemon] [--fg] [--build]
#   24hours.sh stop    [--ui | --daemon]
#   24hours.sh restart [--ui | --daemon] [--fg] [--build]
#   24hours.sh status
#   24hours.sh logs    [daemon | electron | all] [-f]

set -euo pipefail

SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}")"
ROOT_DIR="$(cd "$(dirname "$SCRIPT_PATH")/.." && pwd -P)"
PLATFORM="$(uname -s)"
SYSTEMD_UNIT="${TWENTYFOUR_SYSTEMD_UNIT:-24hours-daemon.service}"

HOST="${TWENTYFOUR_HOST:-127.0.0.1}"
PORT="${TWENTYFOUR_PORT:-24042}"
PROBE_HOST="$HOST"
if [[ "$PROBE_HOST" == "0.0.0.0" ]]; then
  PROBE_HOST="127.0.0.1"
elif [[ "$PROBE_HOST" == "::" ]]; then
  PROBE_HOST="[::1]"
fi
HEALTH_URL="http://${PROBE_HOST}:${PORT}/api/health"
TMP_ROOT="${TMPDIR:-/tmp}"
DAEMON_LOG="${TMP_ROOT%/}/24hours-daemon.log"
ELECTRON_LOG="${TMP_ROOT%/}/24hours-electron.log"

usage() {
  cat <<'EOF'
24hours Desktop Workbench Controller

Usage:
  scripts/24hours.sh <command> [options]

Commands:
  start                 Start compiled daemon + Electron desktop app (detached by default)
  stop                  Gracefully stop running Electron + daemon processes for this repo
  restart               Gracefully stop then start (use --ui to keep daemon & PTY panes alive)
  status                Show running PIDs, daemon health, and log paths
  logs [target] [-f]    Show recent logs (target: all | daemon | electron; -f to follow)
  help                  Show this help message

Options:
  --ui, --electron-only Operate on Electron desktop window only (preserves live daemon & PTYs)
  --daemon              Operate on standalone daemon only
  --build, -b           Run `pnpm build` before starting/restarting (never stops old app if build fails)
  --fg, --foreground    Run in foreground instead of detached background mode

Environment:
  TWENTYFOUR_SYSTEMD_UNIT Override the Linux user service name (default: 24hours-daemon.service)
  TWENTYFOUR_SYSTEMD_HEALTH_TIMEOUT_S Seconds to wait for daemon health before launching UI (default: 15)
EOF
}

systemd_daemon_info() {
  [[ "$PLATFORM" == "Linux" ]] && command -v systemctl >/dev/null 2>&1 || return 1

  local properties=""
  properties="$(systemctl --user show \
    --property=LoadState --property=WorkingDirectory --property=UnitFileState \
    --property=ActiveState --property=MainPID -- "$SYSTEMD_UNIT" 2>/dev/null)" || return 1

  local load_state="" working_dir="" unit_file_state="" active_state="" main_pid=""
  local key="" value=""
  while IFS='=' read -r key value; do
    case "$key" in
      LoadState) load_state="$value" ;;
      WorkingDirectory) working_dir="$value" ;;
      UnitFileState) unit_file_state="$value" ;;
      ActiveState) active_state="$value" ;;
      MainPID) main_pid="$value" ;;
    esac
  done <<< "$properties"

  [[ "$load_state" == "loaded" && "$working_dir" == /* ]] || return 1
  case "$unit_file_state:$active_state" in
    enabled:*|enabled-runtime:*|*:active|*:activating|*:reloading) ;;
    *) return 1 ;;
  esac
  working_dir="$(cd -- "$working_dir" 2>/dev/null && pwd -P)" || return 1
  [[ "$working_dir" == "$ROOT_DIR" ]] || return 1

  printf '%s %s\n' "${active_state:-unknown}" "${main_pid:-0}"
}

process_cwd() {
  local pid="$1"
  case "$PLATFORM" in
    Linux) readlink -f "/proc/$pid/cwd" 2>/dev/null ;;
    Darwin)
      command -v lsof >/dev/null 2>&1 || return 1
      local cwd=""
      cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | awk '/^n\// { print substr($0, 2) }')" || return 1
      [[ -n "$cwd" ]] || return 1
      (cd -- "$cwd" 2>/dev/null && pwd -P)
      ;;
    *) return 1 ;;
  esac
}

find_daemon_pids() {
  local pid="" path_kind=""
  while read -r pid path_kind; do
    if [[ "$path_kind" == "absolute" ]] || [[ "$(process_cwd "$pid")" == "$ROOT_DIR" ]]; then
      printf '%s\n' "$pid"
    fi
  done < <(
    ps -eo pid=,args= | awk -v root="$ROOT_DIR" -v self="$$" -v parent="$PPID" '
      $1 == self || $1 == parent { next }
      index($0, root "/packages/daemon/dist/index.js") > 0 {
        print $1, "absolute"
        next
      }
      $2 ~ /(^|\/)node(js)?$/ {
        entry = 3
        while (entry <= NF && $entry ~ /^-/) entry++
        if ($entry == "packages/daemon/dist/index.js" || $entry == "./packages/daemon/dist/index.js") {
          print $1, "relative"
        }
      }
    '
  )
}

# Electron 进程：packages/electron 下启动的（含 macOS 改名的 24hours.app），或 node_modules 里的 Electron
# （Linux、Windows 是 electron/dist/electron，macOS 是 electron/dist/Electron.app/…）
find_electron_main_pids() {
  ps -eo pid=,args= | awk -v root="$ROOT_DIR" -v self="$$" -v parent="$PPID" '
    $1 != self && $1 != parent && index($0, " --type=") == 0 && (index($0, root "/packages/electron") > 0 || (index($0, root "/node_modules/") > 0 && (index($0, "electron/dist/electron") > 0 || index($0, "electron/dist/Electron.app/") > 0))) {
      print $1
    }
  '
}

find_electron_pids() {
  ps -eo pid=,args= | awk -v root="$ROOT_DIR" -v self="$$" -v parent="$PPID" '
    $1 != self && $1 != parent && (index($0, root "/packages/electron") > 0 || (index($0, root "/node_modules/") > 0 && (index($0, "electron/dist/electron") > 0 || index($0, "electron/dist/Electron.app/") > 0))) {
      print $1
    }
  '
}

wait_pids_exit() {
  local timeout_s="$1"
  shift
  local pids=()
  if [[ "$#" -gt 0 ]]; then
    pids=("$@")
  fi
  if [[ "${#pids[@]}" -eq 0 ]]; then
    return 0
  fi
  local deadline=$((SECONDS + timeout_s))
  while (( SECONDS < deadline )); do
    local alive=0
    for pid in "${pids[@]}"; do
      if kill -0 "$pid" 2>/dev/null; then
        alive=1
        break
      fi
    done
    if [[ "$alive" -eq 0 ]]; then
      return 0
    fi
    sleep 0.2
  done
  return 1
}

stop_electron_tree() {
  local main_pids=()
  local all_pids=()
  local pid=""
  while IFS= read -r pid || [[ -n "$pid" ]]; do
    if [[ -n "$pid" ]]; then
      main_pids+=("$pid")
    fi
  done < <(find_electron_main_pids)
  while IFS= read -r pid || [[ -n "$pid" ]]; do
    if [[ -n "$pid" ]]; then
      all_pids+=("$pid")
    fi
  done < <(find_electron_pids)

  if [[ "${#all_pids[@]}" -eq 0 ]]; then
    echo "[24hours] Electron UI: not running"
    return 0
  fi

  # Signal only main Electron process(es) first so Chromium tears down GPU/zygote/renderers cleanly
  if [[ "${#main_pids[@]}" -gt 0 ]]; then
    echo "[24hours] Stopping Electron UI (main PIDs: ${main_pids[*]})..."
    kill -TERM "${main_pids[@]}" 2>/dev/null || true
  else
    echo "[24hours] Stopping Electron UI (PIDs: ${all_pids[*]})..."
    kill -TERM "${all_pids[@]}" 2>/dev/null || true
  fi

  if wait_pids_exit 5 "${all_pids[@]}"; then
    echo "[24hours] Electron UI: stopped cleanly"
    return 0
  fi

  local stubborn=()
  while IFS= read -r pid || [[ -n "$pid" ]]; do
    if [[ -n "$pid" ]]; then
      stubborn+=("$pid")
    fi
  done < <(find_electron_pids)
  if [[ "${#stubborn[@]}" -gt 0 ]]; then
    echo "[24hours] Electron UI: forcing exit for remaining PIDs: ${stubborn[*]}"
    kill -KILL "${stubborn[@]}" 2>/dev/null || true
    sleep 0.2
  fi
}

stop_pid_group() {
  local label="$1"
  shift
  local pids=()
  if [[ "$#" -gt 0 ]]; then
    pids=("$@")
  fi
  if [[ "${#pids[@]}" -eq 0 ]]; then
    echo "[24hours] ${label}: not running"
    return 0
  fi

  echo "[24hours] Stopping ${label} (PIDs: ${pids[*]})..."
  kill -TERM "${pids[@]}" 2>/dev/null || true

  if wait_pids_exit 5 "${pids[@]}"; then
    echo "[24hours] ${label}: stopped cleanly"
    return 0
  fi

  local stubborn=()
  for pid in "${pids[@]}"; do
    if kill -0 "$pid" 2>/dev/null; then
      stubborn+=("$pid")
    fi
  done
  if [[ "${#stubborn[@]}" -gt 0 ]]; then
    echo "[24hours] ${label}: forcing exit for PIDs: ${stubborn[*]}"
    kill -KILL "${stubborn[@]}" 2>/dev/null || true
    sleep 0.2
  fi
}

do_stop() {
  local scope="$1" # all | ui | daemon
  local d_pids=()
  local pid=""

  if [[ "$scope" == "all" || "$scope" == "ui" ]]; then
    stop_electron_tree
  fi

  if [[ "$scope" == "all" || "$scope" == "daemon" ]]; then
    while IFS= read -r pid || [[ -n "$pid" ]]; do
      if [[ -n "$pid" ]]; then
        d_pids+=("$pid")
      fi
    done < <(find_daemon_pids)
    stop_pid_group "Daemon" ${d_pids[@]+"${d_pids[@]}"}
  fi
}

do_build() {
  echo "[24hours] Building all packages..."
  (cd "$ROOT_DIR" && pnpm build)
}

# Find newest regular file in a directory using POSIX/BSD/GNU-compatible find + bash -nt.
newest_file_in_dir() {
  local dir="$1"
  local newest=""
  local candidate=""
  [[ -d "$dir" ]] || return 0
  while IFS= read -r -d '' candidate; do
    if [[ -z "$newest" || "$candidate" -nt "$newest" ]]; then
      newest="$candidate"
    fi
  done < <(find "$dir" -type f -print0 2>/dev/null || true)
  if [[ -n "$newest" ]]; then
    printf '%s\n' "$newest"
  fi
}

dir_has_newer_files() {
  local src_dir="$1"
  local ref_file="$2"
  shift 2
  [[ -d "$src_dir" && -f "$ref_file" ]] || return 1
  local hit=""
  if [[ "$#" -gt 0 ]]; then
    hit="$(find "$src_dir" -type f "$@" -newer "$ref_file" 2>/dev/null || true)"
  else
    hit="$(find "$src_dir" -type f -newer "$ref_file" 2>/dev/null || true)"
  fi
  [[ -n "$hit" ]]
}

warn_if_stale_build() {
  local scope="$1"
  local stale_reasons=()
  local src_dir=""

  for src_dir in "$ROOT_DIR"/packages/*/src; do
    [[ -d "$src_dir" ]] || continue
    local pkg_dir=""
    local pkg_name=""
    pkg_dir="$(dirname "$src_dir")"
    pkg_name="$(basename "$pkg_dir")"

    if [[ "$scope" == "daemon" && ( "$pkg_name" == "renderer" || "$pkg_name" == "electron" ) ]]; then
      continue
    fi

    local out_dir="${pkg_dir}/dist"
    local out_label="packages/${pkg_name}/dist"
    if [[ "$pkg_name" == "electron" || ( ! -d "${pkg_dir}/dist" && -d "${pkg_dir}/out" ) ]]; then
      out_dir="${pkg_dir}/out"
      out_label="packages/${pkg_name}/out"
    fi

    local newest_out=""
    newest_out="$(newest_file_in_dir "$out_dir")"
    if [[ -z "$newest_out" ]]; then
      stale_reasons+=("packages/${pkg_name} (${out_label} missing)")
    elif dir_has_newer_files "$src_dir" "$newest_out"; then
      stale_reasons+=("packages/${pkg_name}/src (newer than ${out_label})")
    fi
  done

  if [[ "$scope" == "all" || "$scope" == "ui" ]]; then
    local electron_out_dir="${ROOT_DIR}/packages/electron/out"
    local electron_newest=""
    electron_newest="$(newest_file_in_dir "$electron_out_dir")"
    if [[ -n "$electron_newest" ]]; then
      if [[ -d "${ROOT_DIR}/build" ]] && dir_has_newer_files "${ROOT_DIR}/build" "$electron_newest" -name 'icon.*'; then
        stale_reasons+=("build/icon.* (newer than packages/electron/out)")
      fi
      if [[ -d "${ROOT_DIR}/packages/renderer/src" ]] && dir_has_newer_files "${ROOT_DIR}/packages/renderer/src" "$electron_newest"; then
        stale_reasons+=("packages/renderer/src (newer than packages/electron/out)")
      fi
    fi
  fi

  if [[ "${#stale_reasons[@]}" -eq 0 ]]; then
    return 0
  fi

  local yellow_on=""
  local color_off=""
  if [[ -t 2 ]]; then
    yellow_on=$'\033[1;33m'
    color_off=$'\033[0m'
  fi

  {
    printf '%s[24hours] WARNING: Compiled build artifacts are missing or older than source files:%s\n' "$yellow_on" "$color_off"
    local reason=""
    for reason in "${stale_reasons[@]}"; do
      printf '  - %s\n' "$reason"
    done
    printf '%s[24hours] Re-run with `--build` (e.g. `scripts/24hours.sh %s --build`) or run `pnpm build` so your changes take effect.%s\n' "$yellow_on" "${TOOL_CMD_NAME:-restart}" "$color_off"
  } >&2
}

do_start() {
  local scope="$1"     # all | ui | daemon
  local foreground="$2" # 0 | 1
  local flags=()

  if [[ "$scope" == "ui" ]]; then
    flags+=(--electron-only)
  elif [[ "$scope" == "daemon" ]]; then
    flags+=(--daemon-only)
  fi

  if [[ "$foreground" -eq 0 ]]; then
    flags+=(--detach)
  fi

  (cd "$ROOT_DIR" && node scripts/start-desktop.mjs ${flags[@]+"${flags[@]}"})
}

fetch_daemon_health() {
  command -v curl >/dev/null 2>&1 || return 1
  local curl_args=(-fsS --max-time 1.5)
  if [[ -n "${TWENTYFOUR_AUTH_TOKEN:-}" ]]; then
    curl_args+=(-H "Authorization: Bearer ${TWENTYFOUR_AUTH_TOKEN}")
  fi
  curl "${curl_args[@]}" "$HEALTH_URL" 2>/dev/null
}

wait_for_daemon_health() {
  local timeout_s="${TWENTYFOUR_SYSTEMD_HEALTH_TIMEOUT_S:-15}"
  if [[ ! "$timeout_s" =~ ^[1-9][0-9]*$ ]]; then
    echo "[24hours] TWENTYFOUR_SYSTEMD_HEALTH_TIMEOUT_S must be a positive integer." >&2
    return 1
  fi
  local deadline=$((SECONDS + timeout_s))
  local health_json="" ready_pattern='"ok"[[:space:]]*:[[:space:]]*true[[:space:]]*[,}]'
  while (( SECONDS < deadline )); do
    if health_json="$(fetch_daemon_health)" && [[ "$health_json" =~ $ready_pattern ]]; then
      return 0
    fi
    sleep 0.2
  done
  echo "[24hours] Daemon did not become healthy at ${HEALTH_URL} within ${timeout_s}s." >&2
  return 1
}

do_status() {
  local d_pids=()
  local e_pids=()
  local pid=""
  local systemd_info="" systemd_state="" main_pid=""
  if systemd_info="$(systemd_daemon_info)"; then
    read -r systemd_state main_pid <<< "$systemd_info"
    if [[ "$main_pid" =~ ^[1-9][0-9]*$ ]]; then
      d_pids+=("$main_pid")
    fi
  else
    while IFS= read -r pid || [[ -n "$pid" ]]; do
      if [[ -n "$pid" ]]; then
        d_pids+=("$pid")
      fi
    done < <(find_daemon_pids)
  fi
  while IFS= read -r pid || [[ -n "$pid" ]]; do
    if [[ -n "$pid" ]]; then
      e_pids+=("$pid")
    fi
  done < <(find_electron_pids)

  echo "24hours Workbench Status (repo: ${ROOT_DIR})"
  if [[ "${#d_pids[@]}" -gt 0 ]]; then
    echo "  Daemon PIDs:   ${d_pids[*]}"
  else
    echo "  Daemon PIDs:   (not running)"
  fi
  if [[ -n "$systemd_state" ]]; then
    echo "  Daemon service: ${SYSTEMD_UNIT} (systemd --user, ${systemd_state})"
  fi

  if [[ "${#e_pids[@]}" -gt 0 ]]; then
    echo "  Electron PIDs: ${e_pids[*]}"
  else
    echo "  Electron PIDs: (not running)"
  fi

  local health_json=""
  health_json="$(fetch_daemon_health || true)"

  if [[ -n "$health_json" ]]; then
    echo "  Daemon API:    healthy (${HEALTH_URL})"
  else
    echo "  Daemon API:    unreachable (${HEALTH_URL})"
  fi

  echo "  Daemon Log:    ${DAEMON_LOG}"
  echo "  Electron Log:  ${ELECTRON_LOG}"
}

do_logs() {
  local target="all"
  local follow=0
  local arg=""
  for arg; do
    case "$arg" in
      -f|--follow) follow=1 ;;
      daemon|electron|all) target="$arg" ;;
      -h|--help) usage; exit 0 ;;
      *)
        echo "[24hours] Unknown logs option: $arg" >&2
        exit 2
        ;;
    esac
  done

  local files=()
  case "$target" in
    daemon) files=("$DAEMON_LOG") ;;
    electron) files=("$ELECTRON_LOG") ;;
    all) files=("$DAEMON_LOG" "$ELECTRON_LOG") ;;
  esac

  local existing=()
  local f=""
  for f in ${files[@]+"${files[@]}"}; do
    if [[ -f "$f" ]]; then
      existing+=("$f")
    fi
  done

  if [[ "${#existing[@]}" -eq 0 ]]; then
    echo "[24hours] No log files found yet (${files[*]})."
    return 0
  fi

  if [[ "$follow" -eq 1 ]]; then
    tail -n 60 -f "${existing[@]}"
  else
    tail -n 60 "${existing[@]}"
  fi
}

main() {
  local cmd="${1:-help}"
  shift || true

  case "$cmd" in
    -h|--help|help)
      usage
      exit 0
      ;;
    status)
      do_status
      exit 0
      ;;
    logs)
      do_logs ${1+"$@"}
      exit 0
      ;;
    start|stop|restart)
      ;;
    *)
      echo "[24hours] Unknown command: $cmd" >&2
      usage >&2
      exit 2
      ;;
  esac

  local scope="all"
  local foreground=0
  local run_build=0
  local arg=""

  for arg; do
    case "$arg" in
      --ui|--electron-only) scope="ui" ;;
      --daemon|--daemon-only) scope="daemon" ;;
      --fg|--foreground) foreground=1 ;;
      -b|--build) run_build=1 ;;
      -h|--help) usage; exit 0 ;;
      *)
        echo "[24hours] Unknown option for '${cmd}': $arg" >&2
        exit 2
        ;;
    esac
  done

  if [[ "$cmd" != "stop" ]]; then
    # Build BEFORE stopping old processes so a failed build never kills your running app
    if [[ "$run_build" -eq 1 ]]; then
      do_build
    else
      TOOL_CMD_NAME="$cmd" warn_if_stale_build "$scope"
    fi
  fi

  if [[ "$scope" != "ui" && "$foreground" -eq 0 ]] && systemd_daemon_info >/dev/null; then
    if [[ "$scope" == "all" && "$cmd" != "start" ]]; then
      stop_electron_tree
    fi
    echo "[24hours] systemd user service: ${cmd} ${SYSTEMD_UNIT}"
    systemctl --user "$cmd" -- "$SYSTEMD_UNIT"
    if [[ "$scope" == "all" && "$cmd" != "stop" ]]; then
      wait_for_daemon_health || return 1
      do_start "ui" 0
    fi
    return
  fi

  if [[ "$cmd" == "stop" || "$cmd" == "restart" ]]; then
    do_stop "$scope"
  fi
  if [[ "$cmd" != "stop" ]]; then
    do_start "$scope" "$foreground"
  fi
}

main ${1+"$@"}
