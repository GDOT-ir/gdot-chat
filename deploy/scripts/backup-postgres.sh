#!/usr/bin/env bash
set -euo pipefail

# Automated encrypted Postgres backup for GDOT Chat production stack.
# Encrypts with `age` (preferred, via BACKUP_AGE_RECIPIENT) or `openssl enc -aes-256-cbc -pbkdf2`
# (via BACKUP_PASSPHRASE_FILE), writes SHA-256 checksum, prunes old backups, and optionally
# uploads offsite via rclone.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="${DEPLOY_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
COMPOSE_FILE="${COMPOSE_FILE:-$DEPLOY_DIR/docker-compose.prod.yml}"
ENV_FILE="${ENV_FILE:-$DEPLOY_DIR/.env.prod}"

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

POSTGRES_USER="${POSTGRES_USER:-gdot}"
POSTGRES_DB="${POSTGRES_DB:-gdotchat}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/gdot-chat}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
BACKUP_AGE_RECIPIENT="${BACKUP_AGE_RECIPIENT:-}"
BACKUP_PASSPHRASE_FILE="${BACKUP_PASSPHRASE_FILE:-}"
BACKUP_RCLONE_REMOTE="${BACKUP_RCLONE_REMOTE:-}"

if [[ -z "$BACKUP_AGE_RECIPIENT" && -z "$BACKUP_PASSPHRASE_FILE" ]]; then
  echo "ERROR: Refusing to write an unencrypted Postgres backup." >&2
  echo "Set BACKUP_AGE_RECIPIENT (age public key) or BACKUP_PASSPHRASE_FILE in $ENV_FILE." >&2
  exit 1
fi

if [[ -n "$BACKUP_PASSPHRASE_FILE" && ! -r "$BACKUP_PASSPHRASE_FILE" ]]; then
  echo "ERROR: BACKUP_PASSPHRASE_FILE is not readable: $BACKUP_PASSPHRASE_FILE" >&2
  exit 1
fi

umask 077
PG_BACKUP_DIR="$BACKUP_DIR/postgres"
mkdir -p "$PG_BACKUP_DIR"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BASE_NAME="gdot-postgres-${STAMP}.sql.gz"
TMP_PLAIN="$(mktemp)"
trap 'rm -f "$TMP_PLAIN"' EXIT

echo "[backup-postgres] Dumping database '${POSTGRES_DB}'..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T postgres   pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-privileges --clean --if-exists   | gzip -9 > "$TMP_PLAIN"

if [[ -n "$BACKUP_AGE_RECIPIENT" ]]; then
  command -v age >/dev/null 2>&1 || { echo "ERROR: age is not installed." >&2; exit 1; }
  OUT_FILE="$PG_BACKUP_DIR/${BASE_NAME}.age"
  age -r "$BACKUP_AGE_RECIPIENT" -o "$OUT_FILE" "$TMP_PLAIN"
else
  command -v openssl >/dev/null 2>&1 || { echo "ERROR: openssl is not installed." >&2; exit 1; }
  OUT_FILE="$PG_BACKUP_DIR/${BASE_NAME}.enc"
  openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt     -in "$TMP_PLAIN" -out "$OUT_FILE" -pass "file:$BACKUP_PASSPHRASE_FILE"
fi

rm -f "$TMP_PLAIN"
chmod 600 "$OUT_FILE"

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$PG_BACKUP_DIR" && sha256sum "$(basename "$OUT_FILE")" > "$(basename "$OUT_FILE").sha256")
else
  (cd "$PG_BACKUP_DIR" && shasum -a 256 "$(basename "$OUT_FILE")" > "$(basename "$OUT_FILE").sha256")
fi
chmod 600 "${OUT_FILE}.sha256"

echo "[backup-postgres] Wrote encrypted backup: $OUT_FILE"

if [[ -n "$BACKUP_RCLONE_REMOTE" ]]; then
  command -v rclone >/dev/null 2>&1 || { echo "ERROR: rclone is not installed." >&2; exit 1; }
  echo "[backup-postgres] Uploading to ${BACKUP_RCLONE_REMOTE}/postgres/..."
  rclone copyto "$OUT_FILE" "${BACKUP_RCLONE_REMOTE}/postgres/$(basename "$OUT_FILE")"
  rclone copyto "${OUT_FILE}.sha256" "${BACKUP_RCLONE_REMOTE}/postgres/$(basename "$OUT_FILE").sha256"
fi

echo "[backup-postgres] Pruning local backups older than ${BACKUP_RETENTION_DAYS} days..."
find "$PG_BACKUP_DIR" -maxdepth 1 -type f \( -name 'gdot-postgres-*.age' -o -name 'gdot-postgres-*.enc' -o -name 'gdot-postgres-*.sha256' \) -mtime "+${BACKUP_RETENTION_DAYS}" -delete

echo "[backup-postgres] Done."
