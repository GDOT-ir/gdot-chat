#!/usr/bin/env bash
set -euo pipefail

# SEC-20: safely rotate GDOT Chat production secrets on existing deploy hosts without ever putting a
# secret on a command line (visible in `ps` / /proc/<pid>/cmdline / `docker top`).
# Database password changes are piped to psql over stdin, .env updates are passed to the atomic
# Python updater over stdin, and the Grafana admin reset reads the new password from stdin.
#
# Usage:
#   ./deploy/scripts/rotate-passwords.sh [--env-file deploy/.env.prod] [--compose-file deploy/docker-compose.prod.yml]
#       [--only postgres,minio,redis,glitchtip,grafana,jwt | --all-service-passwords]
#       [--drop-previous-jwt] [--update-env-only] [--apply]
#
# Targets (--only is a comma-separated list; default: postgres,minio):
#   postgres   POSTGRES_PASSWORD (ALTER USER over psql stdin)
#   minio      MINIO_ROOT_PASSWORD
#   redis      REDIS_PASSWORD (+ SIGNALR_REDIS_CONNECTION_STRING password, when it embeds the old one)
#   glitchtip  GLITCHTIP_DB_PASSWORD (ALTER USER over psql stdin) + GLITCHTIP_REDIS_PASSWORD
#   grafana    GRAFANA_ADMIN_PASSWORD (+ grafana cli admin reset-admin-password --password-from-stdin)
#   jwt        JWT_SIGNING_KEY -> JWT_PREVIOUS_SIGNING_KEY, new JWT_SIGNING_KEY (zero-downtime grace window)
#   --all-service-passwords  = postgres,minio,redis,glitchtip,grafana
#   --drop-previous-jwt      clear JWT_PREVIOUS_SIGNING_KEY after the grace window (cannot be combined with --only)
#   --update-env-only        only rewrite the env file atomically (no Docker); for testing / manual DB changes
#
# Without --apply, performs a dry-run and prints the exact rotation plan without modifying anything.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="${DEPLOY_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
COMPOSE_FILE="${COMPOSE_FILE:-$DEPLOY_DIR/docker-compose.prod.yml}"
ENV_FILE="${ENV_FILE:-$DEPLOY_DIR/.env.prod}"
APPLY=0
ENV_ONLY=0
DROP_PREVIOUS_JWT=0
ALL_SERVICE=0
ONLY=""
ONLY_SET=0

usage() {
  echo "Usage: $0 [--env-file deploy/.env.prod] [--compose-file deploy/docker-compose.prod.yml] [--only postgres,minio,redis,glitchtip,grafana,jwt | --all-service-passwords] [--drop-previous-jwt] [--update-env-only] [--apply]"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file) [[ $# -ge 2 ]] || { echo "ERROR: --env-file needs a path" >&2; exit 1; }; ENV_FILE="$2"; shift 2 ;;
    --compose-file) [[ $# -ge 2 ]] || { echo "ERROR: --compose-file needs a path" >&2; exit 1; }; COMPOSE_FILE="$2"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --update-env-only) ENV_ONLY=1; shift ;;
    --drop-previous-jwt) DROP_PREVIOUS_JWT=1; shift ;;
    --all-service-passwords) ALL_SERVICE=1; shift ;;
    --only) [[ $# -ge 2 ]] || { echo "ERROR: --only needs a comma-separated target list" >&2; exit 1; }; ONLY="$2"; ONLY_SET=1; shift 2 ;;
    --only=*) ONLY="${1#--only=}"; ONLY_SET=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

if [[ "$ALL_SERVICE" -eq 1 && "$ONLY_SET" -eq 1 ]]; then
  echo "ERROR: --all-service-passwords and --only cannot be combined." >&2
  exit 1
fi
if [[ "$DROP_PREVIOUS_JWT" -eq 1 && ( "$ONLY_SET" -eq 1 || "$ALL_SERVICE" -eq 1 ) ]]; then
  echo "ERROR: --drop-previous-jwt cannot be combined with --only / --all-service-passwords." >&2
  exit 1
fi

TARGETS=()
if [[ "$DROP_PREVIOUS_JWT" -eq 1 ]]; then
  TARGETS=(drop-previous-jwt)
elif [[ "$ALL_SERVICE" -eq 1 ]]; then
  TARGETS=(postgres minio redis glitchtip grafana)
else
  if [[ "$ONLY_SET" -eq 0 ]]; then ONLY="postgres,minio"; fi
  IFS=',' read -r -a RAW_TARGETS <<< "$ONLY"
  for t in "${RAW_TARGETS[@]}"; do
    t="$(printf '%s' "$t" | tr -d '[:space:]')"
    case "$t" in
      postgres|minio|redis|glitchtip|grafana|jwt) ;;
      "") echo "ERROR: Empty rotation target in --only '$ONLY'." >&2; exit 1 ;;
      *) echo "ERROR: Unknown rotation target '$t'. Valid targets: postgres, minio, redis, glitchtip, grafana, jwt." >&2; exit 1 ;;
    esac
    dup=0
    for seen in "${TARGETS[@]:-}"; do [[ "$seen" == "$t" ]] && dup=1; done
    [[ "$dup" -eq 1 ]] || TARGETS+=("$t")
  done
  if (( ${#TARGETS[@]} == 0 )); then echo "ERROR: --only needs at least one target." >&2; exit 1; fi
fi

has_target() {
  local want="$1" t
  for t in "${TARGETS[@]}"; do [[ "$t" == "$want" ]] && return 0; done
  return 1
}

if [[ ! -f "$ENV_FILE" ]]; then
  echo "ERROR: Env file not found: $ENV_FILE" >&2
  exit 1
fi

command -v openssl >/dev/null 2>&1 || { echo "ERROR: openssl is required." >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 is required." >&2; exit 1; }

# Read KEY=value from the env file without executing it (no `source`).
env_get() {
  local key="$1" line
  line="$(grep -E "^(export[[:space:]]+)?${key}=" "$ENV_FILE" | tail -n 1 || true)"
  line="${line#export }"
  line="${line#*=}"
  if [[ "$line" == \"*\" && "$line" == *\" ]]; then line="${line:1:${#line}-2}"; fi
  if [[ "$line" == \'*\' && "$line" == *\' ]]; then line="${line:1:${#line}-2}"; fi
  printf '%s' "$line"
}

# Alphanumeric secret (safe in URLs, SQL literals and connection strings). No SIGPIPE under pipefail.
gen_alnum() {
  local n="$1" out=""
  while (( ${#out} < n )); do
    out+="$(openssl rand -base64 48 | LC_ALL=C tr -dc 'A-Za-z0-9')"
  done
  printf '%s' "${out:0:n}"
}
gen_hex() { openssl rand -hex "$1"; }

POSTGRES_USER="$(env_get POSTGRES_USER)"; POSTGRES_USER="${POSTGRES_USER:-gdot}"
POSTGRES_DB="$(env_get POSTGRES_DB)"; POSTGRES_DB="${POSTGRES_DB:-gdotchat}"
if [[ ! "$POSTGRES_USER" =~ ^[A-Za-z_][A-Za-z0-9_]*$ || ! "$POSTGRES_DB" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
  echo "ERROR: POSTGRES_USER / POSTGRES_DB must be simple identifiers ([A-Za-z_][A-Za-z0-9_]*)." >&2
  exit 1
fi

ENV_UPDATES=""   # lines KEY=value, passed to python over stdin
add_update() { ENV_UPDATES+="$1=$2"$'
'; }

NEW_PG_PASS=""; NEW_MINIO_PASS=""; NEW_REDIS_PASS=""; NEW_GT_DB_PASS=""; NEW_GT_REDIS_PASS=""
NEW_GRAFANA_PASS=""; NEW_JWT_KEY=""; NEW_SIGNALR=""

if has_target postgres; then NEW_PG_PASS="$(gen_alnum 36)"; add_update POSTGRES_PASSWORD "$NEW_PG_PASS"; fi
if has_target minio; then NEW_MINIO_PASS="$(gen_alnum 36)"; add_update MINIO_ROOT_PASSWORD "$NEW_MINIO_PASS"; fi
if has_target redis; then
  NEW_REDIS_PASS="$(gen_hex 32)"
  add_update REDIS_PASSWORD "$NEW_REDIS_PASS"
  OLD_SIGNALR="$(env_get SIGNALR_REDIS_CONNECTION_STRING)"
  OLD_REDIS_PASS="$(env_get REDIS_PASSWORD)"
  if [[ -n "$OLD_SIGNALR" ]]; then
    if [[ -n "$OLD_REDIS_PASS" && "$OLD_SIGNALR" == *"$OLD_REDIS_PASS"* ]]; then
      NEW_SIGNALR="${OLD_SIGNALR//"$OLD_REDIS_PASS"/$NEW_REDIS_PASS}"
    elif [[ "$OLD_SIGNALR" =~ (^|,)[[:space:]]*password= ]]; then
      NEW_SIGNALR="$(printf '%s' "$OLD_SIGNALR" | sed -E "s/(^|,)([[:space:]]*password=)[^,]*/\\1\\2$NEW_REDIS_PASS/")"
    else
      NEW_SIGNALR="${OLD_SIGNALR%,},password=$NEW_REDIS_PASS"
    fi
    add_update SIGNALR_REDIS_CONNECTION_STRING "$NEW_SIGNALR"
  fi
fi
if has_target glitchtip; then
  NEW_GT_DB_PASS="$(gen_alnum 36)"
  NEW_GT_REDIS_PASS="$(gen_hex 32)"
  add_update GLITCHTIP_DB_PASSWORD "$NEW_GT_DB_PASS"
  add_update GLITCHTIP_REDIS_PASSWORD "$NEW_GT_REDIS_PASS"
fi
if has_target grafana; then NEW_GRAFANA_PASS="$(gen_alnum 36)"; add_update GRAFANA_ADMIN_PASSWORD "$NEW_GRAFANA_PASS"; fi
if has_target jwt; then
  OLD_JWT="$(env_get JWT_SIGNING_KEY)"
  if (( ${#OLD_JWT} < 32 )); then
    echo "ERROR: JWT_SIGNING_KEY is missing or shorter than 32 characters in $ENV_FILE; refusing to rotate." >&2
    exit 1
  fi
  NEW_JWT_KEY="$(openssl rand -base64 48 | tr -d '\n')"
  add_update JWT_PREVIOUS_SIGNING_KEY "$OLD_JWT"
  add_update JWT_SIGNING_KEY "$NEW_JWT_KEY"
fi
if has_target drop-previous-jwt; then add_update JWT_PREVIOUS_SIGNING_KEY ""; fi

compose() { docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"; }

service_running() {
  local svc="$1"
  compose --profile scale --profile observability ps --status running --services 2>/dev/null | grep -qx "$svc"
}

# Print "ALTER USER ..." SQL to stdout (consumed by psql stdin; never placed in argv).
pg_alter_sql() {
  local user="$1" pass="$2"
  printf 'ALTER USER "%s" WITH PASSWORD '"'"'%s'"'"';\n' "$user" "${pass//\'/\'\'}"
}

update_env_file() {
  local tmp_env
  umask 077
  tmp_env="$(mktemp "${ENV_FILE}.tmp.XXXXXX")"
  trap 'rm -f "$tmp_env"' EXIT
  # Updates arrive on stdin as KEY=value lines; argv carries only file paths.
  printf '%s' "$ENV_UPDATES" | python3 -c '
import os, sys
from pathlib import Path

src, dst = sys.argv[1], sys.argv[2]
updates = {}
order = []
for line in sys.stdin.read().split("\n"):
    if not line:
        continue
    key, _, value = line.partition("=")
    if key not in updates:
        order.append(key)
    updates[key] = value

lines = Path(src).read_text(encoding="utf-8").splitlines()
out = []
seen = set()
for line in lines:
    stripped = line.lstrip()
    body = stripped[len("export "):] if stripped.startswith("export ") else stripped
    key = body.split("=", 1)[0].strip() if "=" in body else None
    if key in updates and not stripped.startswith("#"):
        if key not in seen:
            out.append(f"{key}={updates[key]}")
            seen.add(key)
        # drop duplicate later definitions of the same key
        continue
    out.append(line)
for key in order:
    if key not in seen:
        out.append(f"{key}={updates[key]}")

fd = os.open(dst, os.O_WRONLY | os.O_TRUNC | os.O_CREAT, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as fh:
    fh.write("\n".join(out) + "\n")
os.chmod(dst, 0o600)
' "$ENV_FILE" "$tmp_env"
  chmod 600 "$tmp_env"
  mv -f "$tmp_env" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  trap - EXIT
}

PLAN=()
step() { PLAN+=("$1"); }

if has_target postgres; then
  step "postgres: ALTER USER \"$POSTGRES_USER\" WITH PASSWORD '<generated-36-char-secret>' via psql stdin (secret not in argv); set POSTGRES_PASSWORD in $ENV_FILE; recreate api (and postgres_exporter if running)"
fi
if has_target minio; then
  step "minio: set MINIO_ROOT_PASSWORD in $ENV_FILE; recreate minio and api"
fi
if has_target redis; then
  step "redis: set REDIS_PASSWORD (and SIGNALR_REDIS_CONNECTION_STRING password if configured) in $ENV_FILE; recreate redis (scale profile) and api"
fi
if has_target glitchtip; then
  step "glitchtip: ALTER USER \"glitchtip\" WITH PASSWORD '<generated-36-char-secret>' via psql stdin in glitchtip-postgres; set GLITCHTIP_DB_PASSWORD and GLITCHTIP_REDIS_PASSWORD in $ENV_FILE; recreate glitchtip-redis, glitchtip-migrate, glitchtip-web"
fi
if has_target grafana; then
  step "grafana: set GRAFANA_ADMIN_PASSWORD in $ENV_FILE; recreate grafana; reset stored admin password with 'grafana cli admin reset-admin-password --password-from-stdin'"
fi
if has_target jwt; then
  step "jwt: move current JWT_SIGNING_KEY to JWT_PREVIOUS_SIGNING_KEY, set a new 64-char JWT_SIGNING_KEY in $ENV_FILE; recreate api. Afterwards keep the grace window (>= refresh token lifetime, default 30 days), then run --drop-previous-jwt --apply"
fi
if has_target drop-previous-jwt; then
  step "drop-previous-jwt: clear JWT_PREVIOUS_SIGNING_KEY in $ENV_FILE; recreate api (tokens signed with the old key stop being accepted)"
fi
step "env: atomically rewrite $ENV_FILE (chmod 600) with the new values; unrelated variables are preserved"
[[ "$ENV_ONLY" -eq 1 ]] && step "note: --update-env-only given: no database changes and no container recreation"

if [[ "$APPLY" -ne 1 ]]; then
  echo "[rotate-passwords] DRY RUN (pass --apply to execute). Targets: ${TARGETS[*]}"
  i=1
  for s in "${PLAN[@]}"; do echo "  $i. $s"; i=$((i + 1)); done
  exit 0
fi

echo "[rotate-passwords] Applying rotation. Targets: ${TARGETS[*]}"

if [[ "$ENV_ONLY" -ne 1 ]]; then
  command -v docker >/dev/null 2>&1 || { echo "ERROR: docker is required (or pass --update-env-only)." >&2; exit 1; }
  if has_target postgres; then
    echo "[rotate-passwords] postgres: changing role password (SQL over psql stdin)..."
    pg_alter_sql "$POSTGRES_USER" "$NEW_PG_PASS" \
      | compose exec -T postgres psql -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f - >/dev/null
  fi
  if has_target glitchtip; then
    echo "[rotate-passwords] glitchtip: changing glitchtip-postgres role password (SQL over psql stdin)..."
    pg_alter_sql glitchtip "$NEW_GT_DB_PASS" \
      | compose --profile observability exec -T glitchtip-postgres psql -v ON_ERROR_STOP=1 -q -U glitchtip -d glitchtip -f - >/dev/null
  fi
fi

echo "[rotate-passwords] env: atomically updating $ENV_FILE (chmod 600)..."
update_env_file

if [[ "$ENV_ONLY" -eq 1 ]]; then
  echo "[rotate-passwords] --update-env-only: env file updated; no containers recreated."
  exit 0
fi

RECREATE=()
add_recreate() { local s; for s in "${RECREATE[@]:-}"; do [[ "$s" == "$1" ]] && return 0; done; RECREATE+=("$1"); }

if has_target postgres; then
  add_recreate api
  if service_running postgres_exporter; then add_recreate postgres_exporter; fi
fi
if has_target minio; then add_recreate minio; add_recreate api; fi
if has_target redis; then
  if service_running redis; then add_recreate redis; fi
  add_recreate api
fi
if has_target glitchtip; then
  add_recreate glitchtip-redis; add_recreate glitchtip-migrate; add_recreate glitchtip-web
fi
if has_target jwt || has_target drop-previous-jwt; then add_recreate api; fi
if has_target grafana; then add_recreate grafana; fi

if (( ${#RECREATE[@]} > 0 )); then
  echo "[rotate-passwords] Recreating: ${RECREATE[*]}"
  compose --profile scale --profile observability up -d --force-recreate "${RECREATE[@]}"
fi

if has_target grafana; then
  echo "[rotate-passwords] grafana: resetting stored admin password (read from stdin)..."
  grafana_reset=0
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if printf '%s' "$NEW_GRAFANA_PASS" \
      | compose --profile observability exec -T grafana grafana cli admin reset-admin-password --password-from-stdin >/dev/null 2>&1; then
      grafana_reset=1
      break
    fi
    sleep 3
  done
  if [[ "$grafana_reset" -ne 1 ]]; then
    echo "ERROR: Grafana admin password reset failed. GRAFANA_ADMIN_PASSWORD in $ENV_FILE is already the new value;" >&2
    echo "       re-run the reset manually once grafana is healthy (password via stdin, never argv):" >&2
    echo "       docker compose -f $COMPOSE_FILE --env-file $ENV_FILE exec -T grafana grafana cli admin reset-admin-password --password-from-stdin" >&2
    exit 1
  fi
fi

echo "[rotate-passwords] Status:"
compose --profile scale --profile observability ps || true
if has_target jwt; then
  echo "[rotate-passwords] JWT rotated. Old tokens stay valid during the grace window (JWT_PREVIOUS_SIGNING_KEY)."
  echo "[rotate-passwords] After the grace window (>= refresh token lifetime, default 30 days), run: $0 --drop-previous-jwt --apply"
fi
if has_target drop-previous-jwt; then
  echo "[rotate-passwords] Previous JWT signing key dropped."
fi
echo "[rotate-passwords] Rotation complete. Check readiness via /ready."
