#!/usr/bin/env bash
set -euo pipefail

# Generate an offline Ed25519 keypair for a GDOT-chat Key Transparency witness (gdot/kt-witness/v1).
# Strictly refuses to write keys inside the git repository.

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEFAULT_DIR="${HOME}/gdot-keys/witness"
KEY_PATH="${1:-${DEFAULT_DIR}/gdot-witness.key}"

mkdir -p "$(dirname "$KEY_PATH")"
ABS_KEY_PATH="$(cd "$(dirname "$KEY_PATH")" && pwd)/$(basename "$KEY_PATH")"

case "$ABS_KEY_PATH" in
  "$REPO_ROOT"/*)
    echo "ERROR: Refusing to write witness signing key inside the git repository ($REPO_ROOT)." >&2
    echo "Choose a path outside the repo, e.g. ${HOME}/gdot-keys/witness/gdot-witness.key" >&2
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

echo "Generated Ed25519 KT witness keypair:"
echo "  Private key (keep on witness host, mode 0600): $ABS_KEY_PATH"
echo "  Public key:                                    $PUB_PATH"
echo ""
echo "Configure on server (Kt:Witnesses):"
echo "  PublicKey: $PUB_B64"
