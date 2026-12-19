#!/usr/bin/env bash
# clean-start: bring the gdot-chat dev environment back to a completely clean state.
#
#   1. stop the running GdotChat.Api and Metro
#   2. reset the server's Docker stack (Postgres + MinIO) and wipe its volumes
#   3. start the API, then Metro, in the background
#   4. boot the Android emulator if it isn't running
#   5. build the debug APK if it is missing (or --rebuild)
#   6. on every connected device: uninstall + reinstall the app, set adb reverse, launch it
#
# Never prints .env / appsettings secrets, never touches other Docker projects.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"

PKG="com.amirmatin.GDOTchat"
MAIN_ACTIVITY="$PKG/.MainActivity"
APK_PATH="$REPO_ROOT/android/app/build/outputs/apk/intranet/debug/app-intranet-debug.apk"
COMPOSE_FILE="$REPO_ROOT/server/docker-compose.yml"
API_LOG="/tmp/gdot-api.log"
METRO_LOG="/tmp/gdot-metro.log"
EMU_LOG="/tmp/gdot-emulator.log"
API_PORT=5066
API_TLS_PORT=5067
METRO_PORT=8081
AVD_NAME="Pixel_10_Pro_XL"

DRY_RUN=0
WIPE_SERVER=1
BOOT_EMULATOR=1
REBUILD=0

usage() {
  cat <<USAGE
Usage: bash scripts/clean-start.sh [options]
   or: npm run clean-start -- [options]

Resets the gdot-chat dev environment to a clean state: restarts the API and Metro,
wipes and restarts the server's Postgres + MinIO containers, boots the emulator,
and reinstalls + launches the app on every connected Android device.

Options:
  --dry-run          Print the steps that would run and exit (changes nothing).
  --no-wipe-server   Keep the server DB/MinIO data (skip 'docker compose down -v').
  --no-emulator      Do not boot the emulator if it isn't already running.
  --rebuild          Force './gradlew assembleIntranetDebug' even if the debug APK exists.
  --avd <name>       AVD to boot (default: $AVD_NAME).
  -h, --help         Show this help.
USAGE
}

die() { echo "clean-start: error: $*" >&2; exit 1; }
log() { echo "==> $*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --no-wipe-server) WIPE_SERVER=0 ;;
    --no-emulator) BOOT_EMULATOR=0 ;;
    --rebuild) REBUILD=1 ;;
    --avd)
      [ $# -ge 2 ] && [ -n "$2" ] || die "--avd needs a name"
      AVD_NAME="$2"; shift ;;
    --avd=*) AVD_NAME="${1#--avd=}"; [ -n "$AVD_NAME" ] || die "--avd needs a name" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "clean-start: error: unknown option '$1'" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

# ---------------------------------------------------------------- tooling ----
find_tool() { # $1 = command name, $2 = SDK fallback path
  local found=""
  if found="$(command -v "$1" 2>/dev/null)" && [ -n "$found" ]; then
    echo "$found"; return 0
  fi
  for sdk in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Library/Android/sdk" "$HOME/Android/Sdk"; do
    if [ -n "$sdk" ] && [ -x "$sdk/$2" ]; then echo "$sdk/$2"; return 0; fi
  done
  return 1
}

ADB="$(find_tool adb platform-tools/adb || true)"
EMULATOR_BIN="$(find_tool emulator emulator/emulator || true)"

[ -f "$COMPOSE_FILE" ] || die "missing $COMPOSE_FILE (refusing to run Docker commands)"

# ---------------------------------------------------------------- helpers ----
port_pids() { lsof -nP -tiTCP:"$1" -sTCP:LISTEN 2>/dev/null | sort -u || true; }
port_open() { nc -z 127.0.0.1 "$1" >/dev/null 2>&1; }
proc_cmd() { ps -o command= -p "$1" 2>/dev/null || true; }

# Is this PID the gdot-chat API (the built binary or its `dotnet run` parent)?
is_api_pid() {
  local cmd; cmd="$(proc_cmd "$1")"
  case "$cmd" in
    *GdotChat.Api*) return 0 ;;
    *"dotnet run"*)
      local cwd; cwd="$(lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
      case "$cwd" in "$REPO_ROOT/server"*) return 0 ;; esac ;;
  esac
  return 1
}

is_metro_pid() {
  case "$(proc_cmd "$1")" in
    *"$REPO_ROOT/node_modules"*|*expo*|*metro*) return 0 ;;
  esac
  return 1
}

# PIDs belonging to the API on 5066/5067, plus their `dotnet run` parents.
api_pids() {
  local pid ppid
  for pid in $(port_pids "$API_PORT") $(port_pids "$API_TLS_PORT"); do
    if is_api_pid "$pid"; then
      echo "$pid"
      ppid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')"
      if [ -n "$ppid" ] && [ "$ppid" != "1" ] && is_api_pid "$ppid"; then echo "$ppid"; fi
    fi
  done | sort -u
}

metro_pids() {
  local pid ppid
  for pid in $(port_pids "$METRO_PORT"); do
    if is_metro_pid "$pid"; then
      echo "$pid"
      ppid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')"
      if [ -n "$ppid" ] && [ "$ppid" != "1" ] && is_metro_pid "$ppid"; then echo "$ppid"; fi
    fi
  done | sort -u
}

stop_pids() { # $@ = pids; SIGTERM, then SIGKILL after ~10 s
  [ $# -gt 0 ] || return 0
  kill -TERM "$@" 2>/dev/null || true
  for _ in $(seq 1 20); do
    local alive=0 p
    for p in "$@"; do kill -0 "$p" 2>/dev/null && alive=1; done
    [ "$alive" = 0 ] && return 0
    sleep 0.5
  done
  kill -KILL "$@" 2>/dev/null || true
}

wait_ports_free() { # $@ = ports
  local p busy
  for _ in $(seq 1 40); do
    busy=0
    for p in "$@"; do [ -n "$(port_pids "$p")" ] && busy=1; done
    [ "$busy" = 0 ] && return 0
    sleep 0.5
  done
  return 1
}

wait_for() { # $1 = description, $2 = timeout seconds, rest = command
  local desc="$1" timeout="$2"; shift 2
  local end=$((SECONDS + timeout))
  until "$@" >/dev/null 2>&1; do
    if [ "$SECONDS" -ge "$end" ]; then return 1; fi
    sleep 1
  done
  log "$desc is ready"
}

# Start a long-running process detached from this shell (survives script exit).
start_detached() { # $1 = cwd, $2 = log file, rest = command
  local cwd="$1" logfile="$2"; shift 2
  (
    cd "$cwd"
    if command -v setsid >/dev/null 2>&1; then
      setsid nohup "$@" >"$logfile" 2>&1 </dev/null &
    else
      nohup "$@" >"$logfile" 2>&1 </dev/null &
    fi
    disown 2>/dev/null || true
  )
}

# App URL scheme (app.json "expo.scheme"), used for the dev-client deep link.
APP_SCHEME="$(node -p 'const s=require(process.argv[1]).expo.scheme; Array.isArray(s)?s[0]:(s||"")' "$REPO_ROOT/app.json" 2>/dev/null || true)"

adb_devices() { # serials in state "device"
  "$ADB" devices | awk 'NR > 1 && $2 == "device" { print $1 }'
}

find_emulator_serial() {
  local s
  for s in $(adb_devices); do
    case "$s" in emulator-*) echo "$s"; return 0 ;; esac
  done
  return 1
}

emulator_booted() { [ "$("$ADB" -s "$1" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; }

api_alive() {
  [ -n "$(port_pids "$API_PORT")" ] || return 1
  port_open "$API_PORT"
}

# ---------------------------------------------------------------- dry run ----
if [ "$DRY_RUN" = 1 ]; then
  echo "clean-start dry run (nothing will be changed)"
  echo "repo: $REPO_ROOT"
  echo "adb: ${ADB:-not found}"
  echo "emulator: ${EMULATOR_BIN:-not found}"
  n=1
  step() { echo "[dry-run] $n. $*"; n=$((n + 1)); }
  step "stop GdotChat.Api (listeners on $API_PORT/$API_TLS_PORT) and Metro (listener on $METRO_PORT); wait for ports to free"
  if [ "$WIPE_SERVER" = 1 ]; then
    step "(cd server && docker compose down -v)   # wipe Postgres + MinIO volumes of the server stack"
  else
    step "skip 'docker compose down -v' (--no-wipe-server): keep DB/MinIO data"
  fi
  step "(cd server && docker compose up -d); wait for Postgres (pg_isready -U gdot -d gdotchat) and MinIO (http://127.0.0.1:9000/minio/health/live)"
  step "(cd server && nohup dotnet run --project GdotChat.Api > $API_LOG 2>&1 &); wait for port $API_PORT"
  step "(cd repo && nohup npx expo start --dev-client --clear --port $METRO_PORT > $METRO_LOG 2>&1 &); wait for http://127.0.0.1:$METRO_PORT/status"
  if [ "$BOOT_EMULATOR" = 1 ]; then
    step "if no emulator-* device is connected: ${EMULATOR_BIN:-emulator} -avd $AVD_NAME > $EMU_LOG 2>&1 &; wait for boot"
  else
    step "skip booting the emulator (--no-emulator)"
  fi
  if [ "$REBUILD" = 1 ]; then
    step "(cd android && ./gradlew assembleIntranetDebug)   # forced by --rebuild"
  elif [ -f "$APK_PATH" ]; then
    step "use existing APK $APK_PATH"
  else
    step "APK missing: (cd android && ./gradlew assembleIntranetDebug)"
  fi
  step "for each connected device: uninstall $PKG, adb reverse tcp:$METRO_PORT/$API_PORT/$API_TLS_PORT, install $APK_PATH, launch $MAIN_ACTIVITY"
  step "print summary"
  exit 0
fi

# ---------------------------------------------------------------- real run ---
[ -n "$ADB" ] || die "adb not found (PATH or Android SDK platform-tools)"
command -v docker >/dev/null 2>&1 || die "docker not found"
command -v dotnet >/dev/null 2>&1 || die "dotnet not found"
command -v npx >/dev/null 2>&1 || die "npx not found"
docker info >/dev/null 2>&1 || die "Docker is not running"

# 1. stop API + Metro
log "Stopping API and Metro"
for p in "$API_PORT" "$API_TLS_PORT"; do
  for pid in $(port_pids "$p"); do
    is_api_pid "$pid" || die "port $p is used by a non-gdot process (pid $pid: $(proc_cmd "$pid" | cut -c1-80)); not stopping it"
  done
done
for pid in $(port_pids "$METRO_PORT"); do
  is_metro_pid "$pid" || die "port $METRO_PORT is used by a non-Metro process (pid $pid: $(proc_cmd "$pid" | cut -c1-80)); not stopping it"
done
API_OLD="$(api_pids | tr '\n' ' ')"
METRO_OLD="$(metro_pids | tr '\n' ' ')"
# shellcheck disable=SC2086
[ -n "${API_OLD// /}" ] && { echo "    stopping API: $API_OLD"; stop_pids $API_OLD; }
# shellcheck disable=SC2086
[ -n "${METRO_OLD// /}" ] && { echo "    stopping Metro: $METRO_OLD"; stop_pids $METRO_OLD; }
wait_ports_free "$API_PORT" "$API_TLS_PORT" "$METRO_PORT" || die "ports $API_PORT/$API_TLS_PORT/$METRO_PORT did not free up"

# 2. server Docker reset
cd "$REPO_ROOT/server"
if [ "$WIPE_SERVER" = 1 ]; then
  log "Resetting server containers and wiping their volumes (docker compose down -v)"
  docker compose down -v
else
  log "Keeping server data (--no-wipe-server)"
fi
log "Starting server containers (docker compose up -d)"
docker compose up -d
wait_for "Postgres" 90 docker compose exec -T postgres pg_isready -U gdot -d gdotchat \
  || wait_for "Postgres (port 5433)" 30 port_open 5433 \
  || die "Postgres did not become ready"
wait_for "MinIO" 60 curl -sf http://127.0.0.1:9000/minio/health/live || die "MinIO did not become ready"
cd "$REPO_ROOT"

# 3. API
log "Starting GdotChat.Api (log: $API_LOG)"
start_detached "$REPO_ROOT/server" "$API_LOG" dotnet run --project GdotChat.Api
if ! wait_for "API (port $API_PORT)" 240 api_alive; then
  echo "---- tail of $API_LOG ----" >&2
  tail -n 40 "$API_LOG" >&2 || true
  die "API did not start listening on $API_PORT"
fi
port_open "$API_TLS_PORT" && log "API also listening on $API_TLS_PORT (HTTPS)" || echo "    warning: $API_TLS_PORT not open yet"

# 4. Metro
log "Starting Metro (log: $METRO_LOG)"
start_detached "$REPO_ROOT" "$METRO_LOG" npx expo start --dev-client --clear --port "$METRO_PORT"
metro_ok() { [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$METRO_PORT/status")" = "200" ]; }
if ! wait_for "Metro (port $METRO_PORT)" 120 metro_ok; then
  echo "---- tail of $METRO_LOG ----" >&2
  tail -n 40 "$METRO_LOG" >&2 || true
  die "Metro did not answer on $METRO_PORT"
fi

# 5. emulator
"$ADB" start-server >/dev/null 2>&1 || true
EMU_SERIAL="$(find_emulator_serial || true)"
if [ -z "$EMU_SERIAL" ] && [ "$BOOT_EMULATOR" = 1 ]; then
  if [ -z "$EMULATOR_BIN" ]; then
    echo "    warning: emulator binary not found; skipping emulator boot"
  elif ! "$EMULATOR_BIN" -list-avds 2>/dev/null | grep -qx "$AVD_NAME"; then
    echo "    warning: AVD '$AVD_NAME' not found; skipping emulator boot"
  else
    log "Booting emulator AVD '$AVD_NAME' (log: $EMU_LOG)"
    start_detached "$REPO_ROOT" "$EMU_LOG" "$EMULATOR_BIN" -avd "$AVD_NAME"
    end=$((SECONDS + 90))
    while [ -z "$EMU_SERIAL" ] && [ "$SECONDS" -lt "$end" ]; do
      sleep 2; EMU_SERIAL="$(find_emulator_serial || true)"
      # an emulator that is still booting shows as "offline" for a while
      if [ -z "$EMU_SERIAL" ]; then
        EMU_SERIAL="$("$ADB" devices | awk 'NR > 1 && $1 ~ /^emulator-/ { print $1; exit }')"
      fi
    done
    [ -n "$EMU_SERIAL" ] || die "emulator did not appear in 'adb devices' (see $EMU_LOG)"
  fi
elif [ -z "$EMU_SERIAL" ]; then
  log "No emulator running; not booting one (--no-emulator)"
fi
if [ -n "$EMU_SERIAL" ]; then
  "$ADB" -s "$EMU_SERIAL" wait-for-device
  end=$((SECONDS + 240))
  until emulator_booted "$EMU_SERIAL"; do
    [ "$SECONDS" -lt "$end" ] || die "emulator $EMU_SERIAL did not finish booting"
    sleep 2
  done
  log "Emulator $EMU_SERIAL is booted"
fi

# 6. APK
if [ "$REBUILD" = 1 ] || [ ! -f "$APK_PATH" ]; then
  log "Building debug APK (./gradlew assembleIntranetDebug)"
  (cd "$REPO_ROOT/android" && ./gradlew assembleIntranetDebug)
fi
[ -f "$APK_PATH" ] || die "APK not found at $APK_PATH"

# 7. devices
DEVICES="$(adb_devices | tr '\n' ' ')"
DONE_DEVICES=""
FAILED_DEVICES=""
if [ -z "${DEVICES// /}" ]; then
  echo "    warning: no Android devices connected"
fi
for serial in $DEVICES; do
  log "Preparing device $serial"
  if ! (
    set -e
    "$ADB" -s "$serial" uninstall "$PKG" >/dev/null 2>&1 || true
    "$ADB" -s "$serial" reverse tcp:"$METRO_PORT" tcp:"$METRO_PORT" >/dev/null
    "$ADB" -s "$serial" reverse tcp:"$API_PORT" tcp:"$API_PORT" >/dev/null
    "$ADB" -s "$serial" reverse tcp:"$API_TLS_PORT" tcp:"$API_TLS_PORT" >/dev/null
    "$ADB" -s "$serial" install -r "$APK_PATH"
    # A freshly booted emulator can be asleep behind the lock screen; wake + dismiss it
    # so the app actually comes to the foreground.
    "$ADB" -s "$serial" shell input keyevent KEYCODE_WAKEUP >/dev/null 2>&1 || true
    "$ADB" -s "$serial" shell wm dismiss-keyguard >/dev/null 2>&1 || true
    "$ADB" -s "$serial" shell am start -W -n "$MAIN_ACTIVITY" >/dev/null
    # A dev-client build opens the Expo dev launcher instead of loading the bundle.
    # If so, open Metro through the dev-client deep link (scheme from app.json).
    sleep 3
    if [ -n "$APP_SCHEME" ] && "$ADB" -s "$serial" shell dumpsys activity activities 2>/dev/null \
        | grep -E 'ResumedActivity' | grep -q 'DevLauncherActivity'; then
      "$ADB" -s "$serial" shell am start -a android.intent.action.VIEW \
        -d "'$APP_SCHEME://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A$METRO_PORT'" "$PKG" >/dev/null
    fi
  ); then
    echo "    error: failed on $serial" >&2
    FAILED_DEVICES="$FAILED_DEVICES $serial"
    continue
  fi
  DONE_DEVICES="$DONE_DEVICES $serial"
done

# 8. summary
echo
echo "================ clean-start summary ================"
echo "API:    ports $API_PORT (HTTP) / $API_TLS_PORT (HTTPS), pid(s): $(port_pids "$API_PORT" | tr '\n' ' ') log: $API_LOG"
echo "Metro:  port $METRO_PORT, pid(s): $(port_pids "$METRO_PORT" | tr '\n' ' ') log: $METRO_LOG"
if [ "$WIPE_SERVER" = 1 ]; then echo "Server: Postgres + MinIO restarted with empty volumes"; else echo "Server: Postgres + MinIO running (data kept)"; fi
echo "APK:    $APK_PATH"
[ -n "$EMU_SERIAL" ] && echo "Emulator: $EMU_SERIAL (log: $EMU_LOG)"
echo "App installed + launched on:${DONE_DEVICES:- none}"
if [ -n "$FAILED_DEVICES" ]; then
  echo "Failed devices:$FAILED_DEVICES"
  exit 1
fi
echo "====================================================="
