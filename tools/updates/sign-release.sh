#!/usr/bin/env bash
set -euo pipefail

# Sign a built release APK and emit a gdot/apk-update/v1 manifest JSON file.
# Usage:
#   tools/updates/sign-release.sh \
#     --apk /path/to/gdot-chat-4.apk \
#     --version-name 0.4.0 \
#     --version-code 4 \
#     --key ~/gdot-keys/gdot-update-signing.key \
#     [--channel stable] \
#     [--min-supported 1] \
#     [--notes "Release notes"] \
#     [--out /path/to/manifest.json]

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APK_PATH=""
VERSION_NAME=""
VERSION_CODE=""
KEY_PATH=""
CHANNEL="stable"
MIN_SUPPORTED="1"
RELEASE_NOTES=""
OUT_PATH=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --apk) APK_PATH="$2"; shift 2 ;;
    --version-name) VERSION_NAME="$2"; shift 2 ;;
    --version-code) VERSION_CODE="$2"; shift 2 ;;
    --key) KEY_PATH="$2"; shift 2 ;;
    --channel) CHANNEL="$2"; shift 2 ;;
    --min-supported) MIN_SUPPORTED="$2"; shift 2 ;;
    --notes) RELEASE_NOTES="$2"; shift 2 ;;
    --out) OUT_PATH="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

if [ -z "$APK_PATH" ] || [ -z "$VERSION_NAME" ] || [ -z "$VERSION_CODE" ] || [ -z "$KEY_PATH" ]; then
  echo "ERROR: --apk, --version-name, --version-code, and --key are required." >&2
  exit 1
fi

if [ ! -f "$APK_PATH" ]; then
  echo "ERROR: APK file not found: $APK_PATH" >&2
  exit 1
fi

if [ ! -f "$KEY_PATH" ]; then
  echo "ERROR: Signing key file not found: $KEY_PATH" >&2
  exit 1
fi

ABS_KEY_PATH="$(cd "$(dirname "$KEY_PATH")" && pwd)/$(basename "$KEY_PATH")"
case "$ABS_KEY_PATH" in
  "$REPO_ROOT"/*)
    echo "ERROR: Refusing to use a signing key stored inside the git repository ($REPO_ROOT)." >&2
    exit 1
    ;;
esac

node -e '
const fs = require("node:fs");
const crypto = require("node:crypto");

const [apkPath, versionName, versionCodeStr, keyPath, channel, minSupportedStr, releaseNotes, outPath] = process.argv.slice(1);
const versionCode = Number(versionCodeStr);
const minSupportedVersionCode = Number(minSupportedStr);

if (!Number.isInteger(versionCode) || versionCode <= 0) {
  console.error("ERROR: --version-code must be a positive integer.");
  process.exit(1);
}
if (!Number.isInteger(minSupportedVersionCode) || minSupportedVersionCode <= 0) {
  console.error("ERROR: --min-supported must be a positive integer.");
  process.exit(1);
}
if (!/^[a-z0-9_-]{1,32}$/.test(channel)) {
  console.error("ERROR: --channel must match ^[a-z0-9_-]{1,32}$.");
  process.exit(1);
}

const seedB64 = fs.readFileSync(keyPath, "utf8").trim();
const seed = Buffer.from(seedB64, "base64");
if (seed.length !== 32) {
  console.error("ERROR: Expected 32-byte raw Ed25519 seed (base64) in key file.");
  process.exit(1);
}

// Wrap 32-byte seed into PKCS8 DER for Ed25519: 302e020100300506032b657004220420 || seed
const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
const privateKey = crypto.createPrivateKey({
  key: Buffer.concat([pkcs8Prefix, seed]),
  format: "der",
  type: "pkcs8",
});

const apkBytes = fs.readFileSync(apkPath);
const apkSha256 = crypto.createHash("sha256").update(apkBytes).digest("hex");

const statementObj = {
  type: "gdot/apk-update/v1",
  channel,
  versionName,
  versionCode,
  minSupportedVersionCode,
  apkSha256,
  apkSizeBytes: apkBytes.length,
  apkPath: "/v1/updates/apk/" + versionCode,
  publishedAt: new Date().toISOString(),
  releaseNotes,
};
const statement = JSON.stringify(statementObj);
const signature = crypto.sign(null, Buffer.from(statement, "utf8"), privateKey).toString("base64");
const envelope = JSON.stringify({ statement, signature }, null, 2) + "\n";

if (outPath) {
  fs.writeFileSync(outPath, envelope, "utf8");
  console.error("Wrote signed update manifest to " + outPath + " (sha256=" + apkSha256 + ", size=" + apkBytes.length + ")");
} else {
  process.stdout.write(envelope);
}
' "$APK_PATH" "$VERSION_NAME" "$VERSION_CODE" "$ABS_KEY_PATH" "$CHANNEL" "$MIN_SUPPORTED" "$RELEASE_NOTES" "$OUT_PATH"
