#!/usr/bin/env bash
set -euo pipefail

# Generate an offline Ed25519 keypair for signing gdot/apk-update/v1 manifests.
# Strictly refuses to write keys inside the git repository.

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEFAULT_DIR="${HOME}/gdot-keys"
KEY_PATH="${1:-${DEFAULT_DIR}/gdot-update-signing.key}"

mkdir -p "$(dirname "$KEY_PATH")"
ABS_KEY_PATH="$(cd "$(dirname "$KEY_PATH")" && pwd)/$(basename "$KEY_PATH")"

case "$ABS_KEY_PATH" in
  "$REPO_ROOT"/*)
    echo "ERROR: Refusing to write update signing key inside the git repository ($REPO_ROOT)." >&2
    echo "Choose a path outside the repo, e.g. ${HOME}/gdot-keys/gdot-update-signing.key" >&2
    exit 1
    ;;
esac

if [ -f "$ABS_KEY_PATH" ]; then
  echo "ERROR: Key file already exists at $ABS_KEY_PATH. Refusing to overwrite." >&2
  exit 1
fi

PUB_PATH="${ABS_KEY_PATH}.pub"

PUB_B64="$(node -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
// Extract raw 32-byte Ed25519 seed (PKCS8 DER ends with 32-byte seed) and raw 32-byte public key (SPKI DER ends with 32-byte key).
const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
const spki = publicKey.export({ type: "spki", format: "der" });
const seed = pkcs8.subarray(pkcs8.length - 32);
const pub = spki.subarray(spki.length - 32);
const keyPath = process.argv[1];
const pubPath = process.argv[2];
fs.writeFileSync(keyPath, seed.toString("base64") + "\n", { mode: 0o600 });
fs.chmodSync(keyPath, 0o600);
fs.writeFileSync(pubPath, pub.toString("base64") + "\n", { mode: 0o644 });
process.stdout.write(pub.toString("base64"));
' "$ABS_KEY_PATH" "$PUB_PATH")"

echo "Generated offline Ed25519 update-signing keypair:"
echo "  Private key (keep offline, mode 0600): $ABS_KEY_PATH"
echo "  Public key:                            $PUB_PATH"
echo ""
echo "Embed this public key at build time:"
echo "  EXPO_PUBLIC_UPDATE_SIGNING_PUBKEY=$PUB_B64"
