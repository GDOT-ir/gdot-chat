#!/usr/bin/env bash
set -euo pipefail

# Verified Postgres restore script for GDOT Chat (SEC-16).
# Accepts only age-encrypted backups (*.sql.gz.age). The checksum is required unless
# --skip-checksum is passed, and the archive is fully decrypted and gzip-verified BEFORE
# the API is stopped or the live database is touched, so a tampered, corrupted, or
# wrong-key backup never takes the service down.
# Requires --confirm-overwrite to prevent accidental data loss.
#
# Usage:
#   ./deploy/scripts/restore-postgres.sh <backup-file.sql.gz.age> --confirm-overwrite [--age-identity /path/to/key.txt] [--skip-checksum]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="${DEPLOY_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
COMPOSE_FILE="${COMPOSE_FILE:-$DEPLOY_DIR/docker-compose.prod.yml}"
ENV_FILE="${ENV_FILE:-$DEPLOY_DIR/.env.prod}"

BACKUP_FILE=""
CONFIRM_OVERWRITE=0
SKIP_CHECKSUM=0
AGE_IDENTITY="${BACKUP_AGE_IDENTITY:-}"

usage() {
  echo "Usage: $0 <backup-file.sql.gz.age> --confirm-overwrite [--age-identity /path/to/age.key] [--skip-checksum]"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --confirm-overwrite)
      CONFIRM_OVERWRITE=1
      shift
      ;;
    --skip-checksum)
      SKIP_CHECKSUM=1
      shift
      ;;
    --age-identity)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --age-identity requires a path." >&2
        exit 1
      fi
      AGE_IDENTITY="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      if [[ -z "$BACKUP_FILE" ]]; then
        BACKUP_FILE="$1"
      else
        echo "ERROR: Unexpected argument: $1" >&2
        exit 1
      fi
      shift
      ;;
  esac
done

if [[ -z "$BACKUP_FILE" || ! -f "$BACKUP_FILE" ]]; then
  echo "ERROR: Backup file not found: ${BACKUP_FILE:-<none>}" >&2
  exit 1
fi

if [[ "$CONFIRM_OVERWRITE" -ne 1 ]]; then
  echo "ERROR: Restore overwrites the live Postgres database. Re-run with --confirm-overwrite." >&2
  exit 1
fi

case "$BACKUP_FILE" in
  *.age) ;;
  *)
    echo "ERROR: Unsupported backup file (only age-encrypted *.age backups are accepted): $BACKUP_FILE" >&2
    exit 1
    ;;
esac

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

POSTGRES_USER="${POSTGRES_USER:-gdot}"
POSTGRES_DB="${POSTGRES_DB:-gdotchat}"

command -v age >/dev/null 2>&1 || { echo "ERROR: age is not installed." >&2; exit 1; }
if [[ -z "$AGE_IDENTITY" || ! -r "$AGE_IDENTITY" ]]; then
  echo "ERROR: Provide --age-identity /path/to/age-secret-key.txt (or BACKUP_AGE_IDENTITY)." >&2
  exit 1
fi

CHECKSUM_FILE="${BACKUP_FILE}.sha256"
if [[ -f "$CHECKSUM_FILE" ]]; then
  echo "[restore-postgres] Verifying SHA-256 checksum..."
  BACKUP_DIR_NAME="$(dirname "$BACKUP_FILE")"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$BACKUP_DIR_NAME" && sha256sum -c "$(basename "$CHECKSUM_FILE")") \
      || { echo "ERROR: Checksum verification failed for $BACKUP_FILE." >&2; exit 1; }
  else
    (cd "$BACKUP_DIR_NAME" && shasum -a 256 -c "$(basename "$CHECKSUM_FILE")") \
      || { echo "ERROR: Checksum verification failed for $BACKUP_FILE." >&2; exit 1; }
  fi
elif [[ "$SKIP_CHECKSUM" -eq 1 ]]; then
  echo "[restore-postgres] WARNING: Checksum file not found ($CHECKSUM_FILE); continuing because --skip-checksum was given. age authentication still applies." >&2
else
  echo "ERROR: Checksum file not found ($CHECKSUM_FILE). Restore the .sha256 sidecar or re-run with --skip-checksum." >&2
  exit 1
fi

echo "[restore-postgres] Pre-verifying age authentication and gzip integrity (live database untouched)..."
if ! age -d -i "$AGE_IDENTITY" "$BACKUP_FILE" | gzip -t; then
  echo "ERROR: Backup failed authenticated decryption or gzip integrity check (tampered, corrupted, or wrong identity). Nothing was changed." >&2
  exit 1
fi

echo "[restore-postgres] Stopping API container before database restore..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" stop api || true

echo "[restore-postgres] Restoring into '${POSTGRES_DB}'..."
age -d -i "$AGE_IDENTITY" "$BACKUP_FILE" \
  | gzip -dc \
  | docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T postgres \
      psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"

echo "[restore-postgres] Restarting API container..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d api

echo "[restore-postgres] Restore complete. Verify with: curl -fsS http://127.0.0.1/ready (or https://$GDOT_DOMAIN/ready)"
