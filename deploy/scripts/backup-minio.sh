#!/usr/bin/env bash
set -euo pipefail

# Automated encrypted MinIO attachment backup for GDOT Chat.
# Retention defaults to 7 days to match Attachments.TtlDays.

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

MINIO_BUCKET="${MINIO_BUCKET:-gdot-attachments}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/gdot-chat}"
MINIO_BACKUP_RETENTION_DAYS="${MINIO_BACKUP_RETENTION_DAYS:-7}"
BACKUP_AGE_RECIPIENT="${BACKUP_AGE_RECIPIENT:-}"
BACKUP_PASSPHRASE_FILE="${BACKUP_PASSPHRASE_FILE:-}"
BACKUP_RCLONE_REMOTE="${BACKUP_RCLONE_REMOTE:-}"

if [[ -z "$BACKUP_AGE_RECIPIENT" && -z "$BACKUP_PASSPHRASE_FILE" ]]; then
  echo "ERROR: Refusing to write an unencrypted MinIO archive." >&2
  echo "Set BACKUP_AGE_RECIPIENT or BACKUP_PASSPHRASE_FILE in $ENV_FILE." >&2
  exit 1
fi

umask 077
MINIO_BACKUP_DIR="$BACKUP_DIR/minio"
mkdir -p "$MINIO_BACKUP_DIR"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BASE_NAME="gdot-minio-${MINIO_BUCKET}-${STAMP}.tar.gz"
TMP_TAR="$(mktemp)"
trap 'rm -f "$TMP_TAR"' EXIT

# The 'minio' service runs rustfs/rustfs (Alpine-based, includes busybox tar) owned by uid 10001.
echo "[backup-minio] Archiving bucket '${MINIO_BUCKET}' from minio container..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T minio   tar -czf - -C /data "$MINIO_BUCKET" > "$TMP_TAR"

if [[ -n "$BACKUP_AGE_RECIPIENT" ]]; then
  command -v age >/dev/null 2>&1 || { echo "ERROR: age is not installed." >&2; exit 1; }
  OUT_FILE="$MINIO_BACKUP_DIR/${BASE_NAME}.age"
  age -r "$BACKUP_AGE_RECIPIENT" -o "$OUT_FILE" "$TMP_TAR"
else
  command -v openssl >/dev/null 2>&1 || { echo "ERROR: openssl is not installed." >&2; exit 1; }
  OUT_FILE="$MINIO_BACKUP_DIR/${BASE_NAME}.enc"
  openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt     -in "$TMP_TAR" -out "$OUT_FILE" -pass "file:$BACKUP_PASSPHRASE_FILE"
fi

rm -f "$TMP_TAR"
chmod 600 "$OUT_FILE"

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$MINIO_BACKUP_DIR" && sha256sum "$(basename "$OUT_FILE")" > "$(basename "$OUT_FILE").sha256")
else
  (cd "$MINIO_BACKUP_DIR" && shasum -a 256 "$(basename "$OUT_FILE")" > "$(basename "$OUT_FILE").sha256")
fi
chmod 600 "${OUT_FILE}.sha256"

echo "[backup-minio] Wrote encrypted archive: $OUT_FILE"

if [[ -n "$BACKUP_RCLONE_REMOTE" ]]; then
  command -v rclone >/dev/null 2>&1 || { echo "ERROR: rclone is not installed." >&2; exit 1; }
  echo "[backup-minio] Uploading to ${BACKUP_RCLONE_REMOTE}/minio/..."
  rclone copyto "$OUT_FILE" "${BACKUP_RCLONE_REMOTE}/minio/$(basename "$OUT_FILE")"
  rclone copyto "${OUT_FILE}.sha256" "${BACKUP_RCLONE_REMOTE}/minio/$(basename "$OUT_FILE").sha256"
fi

echo "[backup-minio] Pruning local archives older than ${MINIO_BACKUP_RETENTION_DAYS} days..."
find "$MINIO_BACKUP_DIR" -maxdepth 1 -type f \( -name 'gdot-minio-*.age' -o -name 'gdot-minio-*.enc' -o -name 'gdot-minio-*.sha256' \) -mtime "+${MINIO_BACKUP_RETENTION_DAYS}" -delete

echo "[backup-minio] Done."
