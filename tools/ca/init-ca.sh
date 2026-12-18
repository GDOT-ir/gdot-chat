#!/usr/bin/env bash
set -euo pipefail
# Create a project CA hierarchy (offline P-256 root + intermediate A + backup intermediate B).
# Refuses to write inside a git repository so CA private keys are never committed by accident.
if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <output-dir-outside-repo> [org-name]" >&2
  exit 1
fi
OUT_DIR="$1"
ORG="${2:-Gdot Project}"

mkdir -p "$OUT_DIR"
ABS_OUT="$(cd "$OUT_DIR" && pwd)"
if git -C "$ABS_OUT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "ERROR: Refusing to generate CA private keys inside a git repository ($ABS_OUT)." >&2
  echo "Choose a directory outside the repo (or an encrypted/offline volume)." >&2
  exit 1
fi

umask 077
mkdir -p "$ABS_OUT/root" "$ABS_OUT/intermediate-a" "$ABS_OUT/intermediate-b" "$ABS_OUT/leaves"

# 1) Offline Root CA (P-256, 10 years)
openssl ecparam -name prime256v1 -genkey -noout -out "$ABS_OUT/root/root.key.pem"
openssl req -new -x509 -sha256 -days 3650   -key "$ABS_OUT/root/root.key.pem"   -subj "/O=$ORG/CN=$ORG Root CA"   -addext "basicConstraints=critical,CA:TRUE,pathlen:1"   -addext "keyUsage=critical,keyCertSign,cRLSign"   -out "$ABS_OUT/root/root.crt.pem"

make_intermediate() {
  local NAME="$1"
  local DIR="$2"
  local CN="$3"
  openssl ecparam -name prime256v1 -genkey -noout -out "$DIR/$NAME.key.pem"
  openssl req -new -sha256     -key "$DIR/$NAME.key.pem"     -subj "/O=$ORG/CN=$CN"     -out "$DIR/$NAME.csr.pem"
  cat > "$DIR/$NAME.ext" <<EXT
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always,issuer
EXT
  openssl x509 -req -sha256 -days 1825     -in "$DIR/$NAME.csr.pem"     -CA "$ABS_OUT/root/root.crt.pem"     -CAkey "$ABS_OUT/root/root.key.pem"     -CAcreateserial     -extfile "$DIR/$NAME.ext"     -out "$DIR/$NAME.crt.pem"
  rm -f "$DIR/$NAME.csr.pem" "$DIR/$NAME.ext"
}

make_intermediate "intermediate-a" "$ABS_OUT/intermediate-a" "$ORG Intermediate CA A"
make_intermediate "intermediate-b" "$ABS_OUT/intermediate-b" "$ORG Intermediate CA B (Backup)"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PIN_ROOT="$("$SCRIPT_DIR/print-pin.sh" "$ABS_OUT/root/root.crt.pem")"
PIN_A="$("$SCRIPT_DIR/print-pin.sh" "$ABS_OUT/intermediate-a/intermediate-a.crt.pem")"
PIN_B="$("$SCRIPT_DIR/print-pin.sh" "$ABS_OUT/intermediate-b/intermediate-b.crt.pem")"

echo "=== Project CA initialized in $ABS_OUT ==="
echo "Root SPKI pin (keep root key OFFLINE / hardware token): $PIN_ROOT"
echo "Intermediate A SPKI pin (primary pin):                 $PIN_A"
echo "Intermediate B SPKI pin (backup pin):                  $PIN_B"
echo ""
echo "Pin both Intermediate A and Intermediate B in the app (EXPO_PUBLIC_SERVER_PINS or server QR)."
echo "Move $ABS_OUT/root/root.key.pem offline immediately."
