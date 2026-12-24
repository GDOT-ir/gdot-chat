#!/bin/sh
# SEC-15: idempotent RustFS KMS bootstrap for the production stack.
#
# Used by the one-shot services in deploy/docker-compose.prod.yml, all running the same
# rustfs/rustfs image (it ships the "rc" admin CLI). Two jobs:
#   1. (no argument; "minio-kms-perms" before RustFS starts) Make the dedicated KMS key volume
#      (/kms) owned by the rustfs user (uid/gid 10001) with mode 0700. A fresh Docker named
#      volume is root:root 0755, and RustFS refuses to start its local KMS unless it can secure
#      the key directory itself.
#   2. ("ensure-default-key"; "minio-kms-init" after RustFS is healthy) Also make sure the SSE-S3
#      default KMS key RUSTFS_KMS_DEFAULT_KEY_ID exists. RustFS never creates it automatically, and SSE-S3
#      (x-amz-server-side-encryption: AES256) writes fail with "KMS key not found" until it does.
#      Safe to re-run: an existing key is left untouched.
set -eu

KMS_DIR="${RUSTFS_KMS_KEY_DIR:-/kms}"
RUSTFS_UID=10001
RUSTFS_GID=10001

prepare_key_dir() {
  mkdir -p "$KMS_DIR"
  chown "$RUSTFS_UID:$RUSTFS_GID" "$KMS_DIR"
  chmod 700 "$KMS_DIR"
  echo "[rustfs-kms-init] $KMS_DIR is owned by $RUSTFS_UID:$RUSTFS_GID with mode 0700"
}

ensure_default_key() {
  KEY_ID="${RUSTFS_KMS_DEFAULT_KEY_ID:?RUSTFS_KMS_DEFAULT_KEY_ID is required}"
  ENDPOINT="${RUSTFS_ENDPOINT:-http://minio:9000}"
  export HOME=/tmp
  ALIAS=gdotkms

  attempt=1
  until rc alias set "$ALIAS" "$ENDPOINT" "$RUSTFS_ACCESS_KEY" "$RUSTFS_SECRET_KEY" >/dev/null 2>&1 \
        && rc admin kms status "$ALIAS" >/dev/null 2>&1; do
    if [ "$attempt" -ge 30 ]; then
      echo "[rustfs-kms-init] ERROR: RustFS KMS at $ENDPOINT not reachable/healthy after $attempt attempts" >&2
      exit 1
    fi
    attempt=$((attempt + 1))
    sleep 2
  done

  if rc admin kms key status "$ALIAS" "$KEY_ID" >/dev/null 2>&1; then
    echo "[rustfs-kms-init] default KMS key '$KEY_ID' already exists"
  else
    if rc admin kms key create "$ALIAS" --name "$KEY_ID" >/dev/null 2>&1; then
      echo "[rustfs-kms-init] created default KMS key '$KEY_ID'"
    elif rc admin kms key status "$ALIAS" "$KEY_ID" >/dev/null 2>&1; then
      # Lost a race with a concurrent create; the key exists now.
      echo "[rustfs-kms-init] default KMS key '$KEY_ID' already exists"
    else
      echo "[rustfs-kms-init] ERROR: could not create default KMS key '$KEY_ID'" >&2
      exit 1
    fi
  fi

  # Fail loudly if SSE-S3 still cannot use the key (e.g. wrong default key id on the server).
  rc admin kms status "$ALIAS" 2>/dev/null | grep -q "Default key: *$KEY_ID" \
    || echo "[rustfs-kms-init] WARNING: RustFS does not report '$KEY_ID' as its default KMS key" >&2
}

prepare_key_dir
if [ "${1:-}" = "ensure-default-key" ]; then
  ensure_default_key
fi
