#!/usr/bin/env bash
set -euo pipefail
# Generate an Android release keystore (PKCS12, 4096-bit RSA) strictly OUTSIDE the git repository.
# Usage:
#   tools/build/generate-release-keystore.sh [output-path] [--alias <name>] [--validity <days>]
# Non-interactive mode (for automation/tests): set GDOT_RELEASE_STORE_PASSWORD and GDOT_RELEASE_KEY_PASSWORD.

OUT_PATH="${HOME}/gdot-keys/gdot-release.keystore"
KEY_ALIAS="${GDOT_RELEASE_KEY_ALIAS:-gdot-release}"
VALIDITY_DAYS="10000"
DNAME="${GDOT_RELEASE_DNAME:-CN=GDOT-chat Release, O=GDOT, L=Local, C=IR}"
POSITIONAL_SET=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      OUT_PATH="$2"
      POSITIONAL_SET=1
      shift 2
      ;;
    --alias)
      KEY_ALIAS="$2"
      shift 2
      ;;
    --validity)
      VALIDITY_DAYS="$2"
      shift 2
      ;;
    --dname)
      DNAME="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [output-path] [--out <path>] [--alias <alias>] [--validity <days>] [--dname <dname>]"
      exit 0
      ;;
    -*)
      echo "ERROR: Unknown option: $1" >&2
      exit 1
      ;;
    *)
      if [[ $POSITIONAL_SET -eq 0 ]]; then
        OUT_PATH="$1"
        POSITIONAL_SET=1
      else
        echo "ERROR: Unexpected argument: $1" >&2
        exit 1
      fi
      shift
      ;;
  esac
done

if ! command -v keytool >/dev/null 2>&1; then
  echo "ERROR: keytool not found in PATH. Install a JDK (e.g. OpenJDK 17)." >&2
  exit 1
fi

OUT_DIR="$(dirname "$OUT_PATH")"
OUT_FILE="$(basename "$OUT_PATH")"
mkdir -p "$OUT_DIR"
ABS_DIR="$(cd "$OUT_DIR" && pwd)"
ABS_OUT="$ABS_DIR/$OUT_FILE"

# Refuse to place keystores inside any git working tree.
if git -C "$ABS_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "ERROR: Refusing to generate a release keystore inside a git repository ($ABS_OUT)." >&2
  echo "Choose a directory outside the repo (default: $HOME/gdot-keys/gdot-release.keystore)." >&2
  exit 1
fi

if [[ -e "$ABS_OUT" ]]; then
  echo "ERROR: Keystore already exists at $ABS_OUT. Refusing to overwrite." >&2
  exit 1
fi

STORE_PASS="${GDOT_RELEASE_STORE_PASSWORD:-}"
KEY_PASS="${GDOT_RELEASE_KEY_PASSWORD:-}"

if [[ -z "$STORE_PASS" ]]; then
  if [[ ! -t 0 ]]; then
    echo "ERROR: GDOT_RELEASE_STORE_PASSWORD must be set in non-interactive mode." >&2
    exit 1
  fi
  read -r -s -p "Enter new keystore password (min 12 chars recommended): " STORE_PASS
  echo
  read -r -s -p "Confirm keystore password: " STORE_PASS_CONFIRM
  echo
  if [[ "$STORE_PASS" != "$STORE_PASS_CONFIRM" ]]; then
    echo "ERROR: Keystore passwords do not match." >&2
    exit 1
  fi
fi

if [[ ${#STORE_PASS} -lt 6 ]]; then
  echo "ERROR: Keystore password must be at least 6 characters." >&2
  exit 1
fi

if [[ -z "$KEY_PASS" ]]; then
  if [[ -t 0 ]]; then
    read -r -s -p "Enter key password (press Enter to reuse keystore password): " KEY_PASS
    echo
  fi
  if [[ -z "$KEY_PASS" ]]; then
    KEY_PASS="$STORE_PASS"
  fi
fi

umask 077
chmod 700 "$ABS_DIR" 2>/dev/null || true

keytool -genkeypair -v \
  -storetype PKCS12 \
  -keystore "$ABS_OUT" \
  -alias "$KEY_ALIAS" \
  -keyalg RSA \
  -keysize 4096 \
  -sigalg SHA256withRSA \
  -validity "$VALIDITY_DAYS" \
  -dname "$DNAME" \
  -storepass "$STORE_PASS" \
  -keypass "$KEY_PASS" >/dev/null 2>&1

chmod 600 "$ABS_OUT"

SHA256_FP="$(keytool -list -v -keystore "$ABS_OUT" -alias "$KEY_ALIAS" -storepass "$STORE_PASS" 2>/dev/null | awk '/SHA256:/ {print $2; exit}')"

echo "Release keystore generated successfully."
echo "  Path:   $ABS_OUT"
echo "  Alias:  $KEY_ALIAS"
echo "  SHA256: ${SHA256_FP:-<unavailable>}"
echo ""
echo "IMPORTANT: Back up this keystore and its passwords offline (encrypted USB/vault)."
echo "Losing this key means existing installs cannot upgrade to future APKs without uninstalling."
echo ""
echo "To build a signed release APK:"
echo "  export GDOT_RELEASE_STORE_FILE=\"$ABS_OUT\""
echo "  export GDOT_RELEASE_KEY_ALIAS=\"$KEY_ALIAS\""
echo '  export GDOT_RELEASE_STORE_PASSWORD="<your-store-password>"'
echo '  export GDOT_RELEASE_KEY_PASSWORD="<your-key-password>"'
echo "  tools/build/build-release-apk.sh"
