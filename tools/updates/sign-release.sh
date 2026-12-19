#!/usr/bin/env bash
set -euo pipefail

# Sign built release APK(s) and emit a gdot/apk-update/v1 manifest JSON file.
#
# Supports:
#   1) Per-ABI split APKs + universal fallback from a directory (--apk-dir):
#      Discovers arm64-v8a, armeabi-v7a, x86_64, x86, and universal using either
#      UpdatesController filenames (gdot-chat-<versionCode>-<abi>.apk) or Gradle
#      output filenames (app-intranet-<abi>-release.apk).
#   2) Explicit per-ABI APKs (--abi-apk <abi>=<path>, repeatable) with --apk or
#      --abi-apk universal=<path> for the top-level universal fallback.
#   3) Legacy single-APK mode (--apk /path/to/gdot-chat-<versionCode>.apk).
#
# Usage:
#   tools/updates/sign-release.sh \
#     --apk-dir /path/to/updates-dir \
#     --version-name 0.4.0 \
#     --version-code 4 \
#     --key ~/gdot-keys/gdot-update-signing.key \
#     [--channel stable] \
#     [--min-supported 1] \
#     [--notes "Release notes"] \
#     [--out /path/to/manifest.json]

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APK_PATH=""
APK_DIR=""
VERSION_NAME=""
VERSION_CODE=""
KEY_PATH=""
CHANNEL="stable"
MIN_SUPPORTED="1"
RELEASE_NOTES=""
OUT_PATH=""
ABI_APK_ARGS=()

usage() {
  echo "Usage: $0 (--apk <path> | --apk-dir <dir> | --abi-apk <abi>=<path> ...) --version-name <ver> --version-code <N> --key <key> [--channel stable] [--min-supported 1] [--notes \"...\"] [--out manifest.json]"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --apk) APK_PATH="$2"; shift 2 ;;
    --apk-dir) APK_DIR="$2"; shift 2 ;;
    --abi-apk) ABI_APK_ARGS+=("$2"); shift 2 ;;
    --version-name) VERSION_NAME="$2"; shift 2 ;;
    --version-code) VERSION_CODE="$2"; shift 2 ;;
    --key) KEY_PATH="$2"; shift 2 ;;
    --channel) CHANNEL="$2"; shift 2 ;;
    --min-supported) MIN_SUPPORTED="$2"; shift 2 ;;
    --notes) RELEASE_NOTES="$2"; shift 2 ;;
    --out) OUT_PATH="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 1 ;;
  esac
done

if [ -z "$VERSION_NAME" ] || [ -z "$VERSION_CODE" ] || [ -z "$KEY_PATH" ]; then
  echo "ERROR: --version-name, --version-code, and --key are required." >&2
  exit 1
fi

if [ -z "$APK_PATH" ] && [ -z "$APK_DIR" ] && [ "${#ABI_APK_ARGS[@]}" -eq 0 ]; then
  echo "ERROR: At least one of --apk, --apk-dir, or --abi-apk is required." >&2
  exit 1
fi

if [ -n "$APK_PATH" ] && [ ! -f "$APK_PATH" ]; then
  echo "ERROR: APK file not found: $APK_PATH" >&2
  exit 1
fi

if [ -n "$APK_DIR" ] && [ ! -d "$APK_DIR" ]; then
  echo "ERROR: APK directory not found: $APK_DIR" >&2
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
const path = require("node:path");
const crypto = require("node:crypto");

const SUPPORTED_ABIS = ["arm64-v8a", "armeabi-v7a", "x86_64", "x86", "universal"];
const SUPPORTED_ABI_SET = new Set(SUPPORTED_ABIS);

const [
  apkPath,
  apkDir,
  versionName,
  versionCodeStr,
  keyPath,
  channelRaw,
  minSupportedStr,
  releaseNotes,
  outPath,
  ...abiApkSpecs
] = process.argv.slice(1);

const versionCode = Number(versionCodeStr);
const minSupportedVersionCode = Number(minSupportedStr);
const channel = channelRaw.trim().toLowerCase();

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

function hashApkFile(filePath, label) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    console.error("ERROR: APK file not found for " + label + ": " + filePath);
    process.exit(1);
  }
  const bytes = fs.readFileSync(filePath);
  if (bytes.length <= 0) {
    console.error("ERROR: APK file is empty for " + label + ": " + filePath);
    process.exit(1);
  }
  return {
    apkSha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    apkSizeBytes: bytes.length,
  };
}

function canonicalizeJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        out[key] = canonicalizeJsonValue(value[key]);
      }
    }
    return out;
  }
  return value;
}

const abiFiles = new Map();

if (apkDir) {
  const missingAbis = [];
  for (const abi of SUPPORTED_ABIS) {
    const candidates = [
      path.join(apkDir, "gdot-chat-" + versionCode + "-" + abi + ".apk"),
      path.join(apkDir, "app-intranet-" + abi + "-release.apk"),
    ];
    if (abi === "universal") {
      candidates.push(path.join(apkDir, "gdot-chat-" + versionCode + ".apk"));
    }
    const found = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    if (!found) {
      missingAbis.push(abi + " (tried: " + candidates.map((c) => path.basename(c)).join(", ") + ")");
    } else {
      abiFiles.set(abi, found);
    }
  }
  if (missingAbis.length > 0) {
    console.error("ERROR: Missing expected APK(s) in --apk-dir " + apkDir + ":");
    for (const msg of missingAbis) {
      console.error("  - " + msg);
    }
    process.exit(1);
  }
}

for (const spec of abiApkSpecs) {
  const eqIdx = spec.indexOf("=");
  if (eqIdx <= 0 || eqIdx === spec.length - 1) {
    console.error("ERROR: --abi-apk must have format <abi>=<path> (got: " + spec + ").");
    process.exit(1);
  }
  const abi = spec.slice(0, eqIdx).trim().toLowerCase();
  const filePath = spec.slice(eqIdx + 1).trim();
  if (!SUPPORTED_ABI_SET.has(abi)) {
    console.error("ERROR: Unsupported ABI in --abi-apk: " + abi + " (allowed: " + SUPPORTED_ABIS.join(", ") + ").");
    process.exit(1);
  }
  if (abiFiles.has(abi) && !apkDir) {
    console.error("ERROR: Duplicate --abi-apk entry for ABI: " + abi);
    process.exit(1);
  }
  abiFiles.set(abi, filePath);
}

// Determine top-level universal fallback APK (required for backward compatibility with older app versions).
const universalFallbackPath = apkPath || abiFiles.get("universal") || "";
if (!universalFallbackPath) {
  console.error("ERROR: A universal fallback APK is required (pass --apk, --apk-dir, or --abi-apk universal=<path>).");
  process.exit(1);
}

// If per-ABI entries were supplied alongside --apk without an explicit universal entry, include universal in apksByAbi too.
if (abiFiles.size > 0 && !abiFiles.has("universal")) {
  abiFiles.set("universal", universalFallbackPath);
}

const topLevel = hashApkFile(universalFallbackPath, "universal");

let apksByAbi;
if (abiFiles.size > 0) {
  apksByAbi = {};
  for (const abi of SUPPORTED_ABIS) {
    const filePath = abiFiles.get(abi);
    if (!filePath) continue;
    const info = hashApkFile(filePath, abi);
    apksByAbi[abi] = {
      apkPath: "/v1/updates/apk/" + versionCode + "/" + abi,
      apkSha256: info.apkSha256,
      apkSizeBytes: info.apkSizeBytes,
    };
  }
}

// Wrap 32-byte seed into PKCS8 DER for Ed25519: 302e020100300506032b657004220420 || seed
const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
const privateKey = crypto.createPrivateKey({
  key: Buffer.concat([pkcs8Prefix, seed]),
  format: "der",
  type: "pkcs8",
});

const statementObj = {
  type: "gdot/apk-update/v1",
  channel,
  versionName,
  versionCode,
  minSupportedVersionCode,
  apkSha256: topLevel.apkSha256,
  apkSizeBytes: topLevel.apkSizeBytes,
  apkPath: "/v1/updates/apk/" + versionCode,
  ...(apksByAbi ? { apksByAbi } : {}),
  publishedAt: new Date().toISOString(),
  releaseNotes,
};

const statement = JSON.stringify(canonicalizeJsonValue(statementObj));
const signature = crypto.sign(null, Buffer.from(statement, "utf8"), privateKey).toString("base64");
const envelope = JSON.stringify({ statement, signature }, null, 2) + "\n";

if (outPath) {
  fs.writeFileSync(outPath, envelope, "utf8");
  const abiSummary = apksByAbi ? ", abis=" + Object.keys(apksByAbi).join(",") : "";
  console.error("Wrote signed update manifest to " + outPath + " (sha256=" + topLevel.apkSha256 + ", size=" + topLevel.apkSizeBytes + abiSummary + ")");
} else {
  process.stdout.write(envelope);
}
' "$APK_PATH" "$APK_DIR" "$VERSION_NAME" "$VERSION_CODE" "$ABS_KEY_PATH" "$CHANNEL" "$MIN_SUPPORTED" "$RELEASE_NOTES" "$OUT_PATH" ${ABI_APK_ARGS[@]+"${ABI_APK_ARGS[@]}"}
