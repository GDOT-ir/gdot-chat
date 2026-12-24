#!/usr/bin/env bash
set -euo pipefail

# Automated encrypted Postgres backup for GDOT Chat production stack (SEC-16).
# Always encrypts with `age` (authenticated ChaCha20-Poly1305) to the public key in
# BACKUP_AGE_RECIPIENT. The dump is streamed straight from pg_dump through gzip and age,
# so no plaintext SQL is ever written to disk. Writes a SHA-256 checksum, prunes old
# backups, and optionally uploads offsite via rclone.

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
BACKUP_RCLONE_REMOTE="${BACKUP_RCLONE_REMOTE:-}"

if [[ -z "$BACKUP_AGE_RECIPIENT" ]]; then
  echo "ERROR: Refusing to write a Postgres backup without age encryption." >&2
  echo "Set BACKUP_AGE_RECIPIENT (age public key, age1...) in $ENV_FILE." >&2
  exit 1
fi
command -v age >/dev/null 2>&1 || { echo "ERROR: age is not installed." >&2; exit 1; }
command -v gzip >/dev/null 2>&1 || { echo "ERROR: gzip is not installed." >&2; exit 1; }

# Validate the recipient before touching the database (encrypts an empty stream to /dev/null).
if ! printf "" | age -r "$BACKUP_AGE_RECIPIENT" > /dev/null 2>/dev/null; then
  echo "ERROR: BACKUP_AGE_RECIPIENT is not a valid age recipient." >&2
  exit 1
fi

umask 077
PG_BACKUP_DIR="$BACKUP_DIR/postgres"
mkdir -p "$PG_BACKUP_DIR"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="$PG_BACKUP_DIR/gdot-postgres-${STAMP}.sql.gz.age"
TMP_OUT="$PG_BACKUP_DIR/.gdot-postgres-${STAMP}.sql.gz.age.partial"
trap 'rm -f "$TMP_OUT"' EXIT

echo "[backup-postgres] Dumping database '${POSTGRES_DB}'..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T postgres \
  pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-privileges --clean --if-exists \
  | gzip -9 \
  | age -r "$BACKUP_AGE_RECIPIENT" -o "$TMP_OUT"

# Publish atomically so a failed run never leaves a truncated .age file behind.
mv -f "$TMP_OUT" "$OUT_FILE"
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
find "$PG_BACKUP_DIR" -maxdepth 1 -type f \( -name 'gdot-postgres-*.age' -o -name 'gdot-postgres-*.enc' -o -name 'gdot-postgres-*.sha256' -o -name '.gdot-postgres-*.partial' \) -mtime "+${BACKUP_RETENTION_DAYS}" -delete

echo "[backup-postgres] Done."
