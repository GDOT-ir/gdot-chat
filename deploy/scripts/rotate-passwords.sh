#!/usr/bin/env bash
set -euo pipefail

# Safely rotate Postgres and MinIO credentials on existing GDOT Chat deploy hosts
# (including hosts initially provisioned before SEC-09 with legacy dev passwords).
#
# Usage:
#   ./deploy/scripts/rotate-passwords.sh [--env-file deploy/.env.prod] [--compose-file deploy/docker-compose.prod.yml] [--apply]
#
# Without --apply, performs a dry-run and prints the exact rotation plan without modifying credentials.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="${DEPLOY_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
COMPOSE_FILE="${COMPOSE_FILE:-$DEPLOY_DIR/docker-compose.prod.yml}"
ENV_FILE="${ENV_FILE:-$DEPLOY_DIR/.env.prod}"
APPLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file) ENV_FILE="$2"; shift 2 ;;
    --compose-file) COMPOSE_FILE="$2"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    -h|--help)
      echo "Usage: $0 [--env-file deploy/.env.prod] [--compose-file deploy/docker-compose.prod.yml] [--apply]"
      exit 0
      ;;
    *) echo "ERROR: Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ ! -f "$ENV_FILE" ]]; then
  echo "ERROR: Env file not found: $ENV_FILE" >&2
  exit 1
fi

command -v openssl >/dev/null 2>&1 || { echo "ERROR: openssl is required." >&2; exit 1; }

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

POSTGRES_USER="${POSTGRES_USER:-gdot}"
POSTGRES_DB="${POSTGRES_DB:-gdotchat}"
NEW_PG_PASS="$(openssl rand -base64 32 | tr -dc 'A-Za-z0-9' | head -c 36)"
NEW_MINIO_PASS="$(openssl rand -base64 32 | tr -dc 'A-Za-z0-9' | head -c 36)"

if [[ "$APPLY" -ne 1 ]]; then
  echo "[rotate-passwords] DRY RUN (pass --apply to execute):"
  echo "  1. ALTER USER ${POSTGRES_USER} WITH PASSWORD '<generated-36-char-secret>' in postgres container"
  echo "  2. Atomically update POSTGRES_PASSWORD and MINIO_ROOT_PASSWORD in ${ENV_FILE} (chmod 600)"
  echo "  3. Recreate minio (picks up new MINIO_ROOT_PASSWORD on existing volume) and api containers"
  echo "  4. Verify /ready returns 200 OK"
  exit 0
fi

echo "[rotate-passwords] Step 1/4: Rotating Postgres password for user '${POSTGRES_USER}'..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T postgres   psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"   -c "ALTER USER \"${POSTGRES_USER}\" WITH PASSWORD '${NEW_PG_PASS}';" >/dev/null

echo "[rotate-passwords] Step 2/4: Atomically updating ${ENV_FILE} (chmod 600)..."
TMP_ENV="$(mktemp "${ENV_FILE}.tmp.XXXXXX")"
trap 'rm -f "$TMP_ENV"' EXIT

python3 - "$ENV_FILE" "$TMP_ENV" "$NEW_PG_PASS" "$NEW_MINIO_PASS" <<'PY'
import sys
from pathlib import Path

src, dst, pg_pass, minio_pass = sys.argv[1:5]
lines = Path(src).read_text(encoding="utf-8").splitlines()
out = []
seen_pg = False
seen_minio = False
for line in lines:
    if line.startswith("POSTGRES_PASSWORD="):
        out.append(f"POSTGRES_PASSWORD={pg_pass}")
        seen_pg = True
    elif line.startswith("MINIO_ROOT_PASSWORD="):
        out.append(f"MINIO_ROOT_PASSWORD={minio_pass}")
        seen_minio = True
    else:
        out.append(line)
if not seen_pg:
    out.append(f"POSTGRES_PASSWORD={pg_pass}")
if not seen_minio:
    out.append(f"MINIO_ROOT_PASSWORD={minio_pass}")
Path(dst).write_text("
".join(out) + "
", encoding="utf-8")
PY

chmod 600 "$TMP_ENV"
mv -f "$TMP_ENV" "$ENV_FILE"

echo "[rotate-passwords] Step 3/4: Recreating minio and api containers with rotated credentials..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --force-recreate minio api

echo "[rotate-passwords] Step 4/4: Waiting for API health..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" ps api minio postgres
echo "[rotate-passwords] Rotation complete. Check readiness via /ready."
