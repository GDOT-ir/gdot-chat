#!/usr/bin/env bash
set -euo pipefail

# Automated encrypted attachment backup for GDOT Chat (RustFS, SEC-16).
# Exports every object in the bucket through the S3 API with the `rc` client that ships in
# the rustfs/rustfs image (consistent while the API is serving traffic, independent of
# RustFS on-disk format and KMS), and streams the tar.gz straight into `age`
# (authenticated ChaCha20-Poly1305) for BACKUP_AGE_RECIPIENT. No plaintext archive is
# written on the host; the private staging directory lives only inside the container and
# is removed by a trap there.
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
BACKUP_RCLONE_REMOTE="${BACKUP_RCLONE_REMOTE:-}"

if [[ -z "$BACKUP_AGE_RECIPIENT" ]]; then
  echo "ERROR: Refusing to write an attachment backup without age encryption." >&2
  echo "Set BACKUP_AGE_RECIPIENT (age public key, age1...) in $ENV_FILE." >&2
  exit 1
fi
command -v age >/dev/null 2>&1 || { echo "ERROR: age is not installed." >&2; exit 1; }
if ! [[ "$MINIO_BUCKET" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]]; then
  echo "ERROR: Invalid MINIO_BUCKET name: $MINIO_BUCKET" >&2
  exit 1
fi
if ! printf "" | age -r "$BACKUP_AGE_RECIPIENT" > /dev/null 2>/dev/null; then
  echo "ERROR: BACKUP_AGE_RECIPIENT is not a valid age recipient." >&2
  exit 1
fi

umask 077
MINIO_BACKUP_DIR="$BACKUP_DIR/minio"
mkdir -p "$MINIO_BACKUP_DIR"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="$MINIO_BACKUP_DIR/gdot-minio-${MINIO_BUCKET}-${STAMP}.tar.gz.age"
TMP_OUT="$MINIO_BACKUP_DIR/.gdot-minio-${MINIO_BUCKET}-${STAMP}.tar.gz.age.partial"
trap 'rm -f "$TMP_OUT"' EXIT

# Runs inside the minio (RustFS) container as the rustfs user. rc output goes to stderr so
# stdout carries only the tar.gz stream. Credentials come from the container environment.
read -r -d '' EXPORT_SCRIPT <<'CONTAINER_SH' || true
set -eu
umask 077
export HOME=/tmp
bucket="$1"
stage="$(mktemp -d /tmp/gdot-minio-export.XXXXXX)"
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
rc alias set gdotbackup http://127.0.0.1:9000 "$RUSTFS_ACCESS_KEY" "$RUSTFS_SECRET_KEY" >/dev/null 2>&1
mkdir -p "$stage/objects"
rc mirror "gdotbackup/$bucket" "$stage/objects" --overwrite --no-progress >&2
count="$(find "$stage/objects" -type f | wc -l | tr -d ' ')"
echo "[backup-minio] Exported $count object(s) from bucket '$bucket' via the S3 API" >&2
tar -czf - -C "$stage" objects
CONTAINER_SH

echo "[backup-minio] Exporting bucket '${MINIO_BUCKET}' through the S3 API..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T minio \
  sh -c "$EXPORT_SCRIPT" gdot-backup-minio "$MINIO_BUCKET" \
  | age -r "$BACKUP_AGE_RECIPIENT" -o "$TMP_OUT"

mv -f "$TMP_OUT" "$OUT_FILE"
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
find "$MINIO_BACKUP_DIR" -maxdepth 1 -type f \( -name 'gdot-minio-*.age' -o -name 'gdot-minio-*.enc' -o -name 'gdot-minio-*.sha256' -o -name '.gdot-minio-*.partial' \) -mtime "+${MINIO_BACKUP_RETENTION_DAYS}" -delete

echo "[backup-minio] Done."
