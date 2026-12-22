#!/usr/bin/env bash
set -euo pipefail

# Verified Postgres restore script for GDOT Chat.
# Requires --confirm-overwrite to prevent accidental data loss.
#
# Usage:
#   ./deploy/scripts/restore-postgres.sh <backup-file.age|enc> --confirm-overwrite [--age-identity /path/to/key.txt]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="${DEPLOY_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
COMPOSE_FILE="${COMPOSE_FILE:-$DEPLOY_DIR/docker-compose.prod.yml}"
ENV_FILE="${ENV_FILE:-$DEPLOY_DIR/.env.prod}"

BACKUP_FILE=""
CONFIRM_OVERWRITE=0
AGE_IDENTITY="${BACKUP_AGE_IDENTITY:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --confirm-overwrite)
      CONFIRM_OVERWRITE=1
      shift
      ;;
    --age-identity)
      AGE_IDENTITY="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 <backup-file.age|enc> --confirm-overwrite [--age-identity /path/to/age.key]"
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

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

POSTGRES_USER="${POSTGRES_USER:-gdot}"
POSTGRES_DB="${POSTGRES_DB:-gdotchat}"
BACKUP_PASSPHRASE_FILE="${BACKUP_PASSPHRASE_FILE:-}"

CHECKSUM_FILE="${BACKUP_FILE}.sha256"
if [[ -f "$CHECKSUM_FILE" ]]; then
  echo "[restore-postgres] Verifying SHA-256 checksum..."
  BACKUP_DIR_NAME="$(dirname "$BACKUP_FILE")"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$BACKUP_DIR_NAME" && sha256sum -c "$(basename "$CHECKSUM_FILE")")
  else
    (cd "$BACKUP_DIR_NAME" && shasum -a 256 -c "$(basename "$CHECKSUM_FILE")")
  fi
else
  echo "[restore-postgres] WARNING: Checksum file not found ($CHECKSUM_FILE); proceeding without checksum verification." >&2
fi

TMP_GZ="$(mktemp)"
trap 'rm -f "$TMP_GZ"' EXIT

case "$BACKUP_FILE" in
  *.age)
    command -v age >/dev/null 2>&1 || { echo "ERROR: age is not installed." >&2; exit 1; }
    if [[ -z "$AGE_IDENTITY" || ! -r "$AGE_IDENTITY" ]]; then
      echo "ERROR: Provide --age-identity /path/to/age-secret-key.txt (or BACKUP_AGE_IDENTITY)." >&2
      exit 1
    fi
    echo "[restore-postgres] Decrypting age archive..."
    age -d -i "$AGE_IDENTITY" -o "$TMP_GZ" "$BACKUP_FILE"
    ;;
  *.enc)
    command -v openssl >/dev/null 2>&1 || { echo "ERROR: openssl is not installed." >&2; exit 1; }
    if [[ -z "$BACKUP_PASSPHRASE_FILE" || ! -r "$BACKUP_PASSPHRASE_FILE" ]]; then
      echo "ERROR: Set readable BACKUP_PASSPHRASE_FILE in $ENV_FILE or environment." >&2
      exit 1
    fi
    echo "[restore-postgres] Decrypting openssl archive..."
    openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000       -in "$BACKUP_FILE" -out "$TMP_GZ" -pass "file:$BACKUP_PASSPHRASE_FILE"
    ;;
  *)
    echo "ERROR: Unsupported backup extension (expected .age or .enc): $BACKUP_FILE" >&2
    exit 1
    ;;
esac

echo "[restore-postgres] Stopping API container before database restore..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" stop api || true

echo "[restore-postgres] Restoring into '${POSTGRES_DB}'..."
gzip -dc "$TMP_GZ" | docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T postgres   psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"

echo "[restore-postgres] Restarting API container..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d api

echo "[restore-postgres] Restore complete. Verify with: curl -fsS http://127.0.0.1/ready (or https://$GDOT_DOMAIN/ready)"
