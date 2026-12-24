#!/usr/bin/env bash
set -euo pipefail

# Verified attachment restore script for GDOT Chat (RustFS, SEC-16).
# Accepts only age-encrypted archives produced by backup-minio.sh (*.tar.gz.age).
# The checksum is required unless --skip-checksum is passed, and the archive is fully
# decrypted and gzip-verified BEFORE the live bucket is touched.
# Objects are written back through the S3 API with SSE-S3 (x-amz-server-side-encryption:
# AES256), so every restored object is encrypted at rest by the RustFS KMS. Objects in the
# bucket that are not in the backup are removed, so the bucket ends up exactly as backed up.
# Requires --confirm-overwrite to prevent accidental data loss.
#
# Usage:
#   ./deploy/scripts/restore-minio.sh <backup-file.tar.gz.age> --confirm-overwrite [--age-identity /path/to/key.txt] [--skip-checksum]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="${DEPLOY_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
COMPOSE_FILE="${COMPOSE_FILE:-$DEPLOY_DIR/docker-compose.prod.yml}"
ENV_FILE="${ENV_FILE:-$DEPLOY_DIR/.env.prod}"

BACKUP_FILE=""
CONFIRM_OVERWRITE=0
SKIP_CHECKSUM=0
AGE_IDENTITY="${BACKUP_AGE_IDENTITY:-}"

usage() {
  echo "Usage: $0 <backup-file.tar.gz.age> --confirm-overwrite [--age-identity /path/to/age.key] [--skip-checksum]"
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
  echo "ERROR: Restore makes the live attachment bucket match the backup. Re-run with --confirm-overwrite." >&2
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

MINIO_BUCKET="${MINIO_BUCKET:-gdot-attachments}"
if ! [[ "$MINIO_BUCKET" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]]; then
  echo "ERROR: Invalid MINIO_BUCKET name: $MINIO_BUCKET" >&2
  exit 1
fi

command -v age >/dev/null 2>&1 || { echo "ERROR: age is not installed." >&2; exit 1; }
if [[ -z "$AGE_IDENTITY" || ! -r "$AGE_IDENTITY" ]]; then
  echo "ERROR: Provide --age-identity /path/to/age-secret-key.txt (or BACKUP_AGE_IDENTITY)." >&2
  exit 1
fi

CHECKSUM_FILE="${BACKUP_FILE}.sha256"
if [[ -f "$CHECKSUM_FILE" ]]; then
  echo "[restore-minio] Verifying SHA-256 checksum..."
  BACKUP_DIR_NAME="$(dirname "$BACKUP_FILE")"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$BACKUP_DIR_NAME" && sha256sum -c "$(basename "$CHECKSUM_FILE")") \
      || { echo "ERROR: Checksum verification failed for $BACKUP_FILE." >&2; exit 1; }
  else
    (cd "$BACKUP_DIR_NAME" && shasum -a 256 -c "$(basename "$CHECKSUM_FILE")") \
      || { echo "ERROR: Checksum verification failed for $BACKUP_FILE." >&2; exit 1; }
  fi
elif [[ "$SKIP_CHECKSUM" -eq 1 ]]; then
  echo "[restore-minio] WARNING: Checksum file not found ($CHECKSUM_FILE); continuing because --skip-checksum was given. age authentication still applies." >&2
else
  echo "ERROR: Checksum file not found ($CHECKSUM_FILE). Restore the .sha256 sidecar or re-run with --skip-checksum." >&2
  exit 1
fi

echo "[restore-minio] Pre-verifying age authentication and gzip integrity (live bucket untouched)..."
if ! age -d -i "$AGE_IDENTITY" "$BACKUP_FILE" | gzip -t; then
  echo "ERROR: Backup failed authenticated decryption or gzip integrity check (tampered, corrupted, or wrong identity). Nothing was changed." >&2
  exit 1
fi

# Runs inside the minio (RustFS) container. Reads the decrypted tar.gz from stdin into a
# private staging directory (removed on exit), then:
#   1. uploads every archived object with SSE-S3 (rc cp -r --enc-s3), overwriting existing ones;
#   2. removes bucket objects that are absent from the archive (rc mirror --remove, no SSE
#      header, which only deletes and skips unchanged objects, so SSE-S3 is preserved).
read -r -d '' IMPORT_SCRIPT <<'CONTAINER_SH' || true
set -eu
umask 077
export HOME=/tmp
bucket="$1"
stage="$(mktemp -d /tmp/gdot-minio-restore.XXXXXX)"
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
mkdir -p "$stage/objects"
tar -xzf - -C "$stage"
if [ ! -d "$stage/objects" ]; then
  echo "[restore-minio] ERROR: archive does not contain an objects/ directory" >&2
  exit 1
fi
if [ -n "$(find "$stage" -mindepth 1 -maxdepth 1 ! -name objects)" ]; then
  echo "[restore-minio] ERROR: archive contains unexpected top-level entries" >&2
  exit 1
fi
if [ -n "$(find "$stage/objects" ! -type f ! -type d)" ]; then
  echo "[restore-minio] ERROR: archive contains non-regular files (symlinks or devices)" >&2
  exit 1
fi
rc alias set gdotrestore http://127.0.0.1:9000 "$RUSTFS_ACCESS_KEY" "$RUSTFS_SECRET_KEY" >/dev/null 2>&1
rc ls "gdotrestore/$bucket" >/dev/null 2>&1 || rc mb "gdotrestore/$bucket" >/dev/null
count="$(find "$stage/objects" -type f | wc -l | tr -d ' ')"
echo "[restore-minio] Uploading $count object(s) into bucket '$bucket' with SSE-S3..." >&2
rc cp -r --enc-s3 "gdotrestore/$bucket" "$stage/objects/" "gdotrestore/$bucket/" >&2
rc mirror "$stage/objects" "gdotrestore/$bucket" --overwrite --remove --no-progress >&2
echo "[restore-minio] Bucket '$bucket' now matches the backup ($count object(s))" >&2
CONTAINER_SH

echo "[restore-minio] Restoring objects into bucket '${MINIO_BUCKET}'..."
age -d -i "$AGE_IDENTITY" "$BACKUP_FILE" \
  | docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T minio \
      sh -c "$IMPORT_SCRIPT" gdot-restore-minio "$MINIO_BUCKET"

echo "[restore-minio] Restore complete."
