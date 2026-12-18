#!/usr/bin/env bash
set -euo pipefail
# Create a throwaway test CA hierarchy in /tmp/gdot-test-ca (or caller-specified dir outside repo):
# - Root CA + Intermediate A + Backup Intermediate B + Wrong CA C
# - Server certificates for localhost, 127.0.0.1 (and optional LAN IP) signed by A, B, and C
# - Signed pin-rotation statement from Intermediate A rotating to Intermediate B
# - pins.json manifest for tests
OUT_DIR="${1:-/tmp/gdot-test-ca}"
LAN_IP="${2:-}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

rm -rf "$OUT_DIR"
"$SCRIPT_DIR/init-ca.sh" "$OUT_DIR" "Gdot Throwaway Test"

# Wrong CA C (untrusted by clients pinned to A/B)
mkdir -p "$OUT_DIR/wrong-ca"
openssl ecparam -name prime256v1 -genkey -noout -out "$OUT_DIR/wrong-ca/wrong.key.pem"
openssl req -new -x509 -sha256 -days 365   -key "$OUT_DIR/wrong-ca/wrong.key.pem"   -subj "/O=Rogue Test CA/CN=Wrong CA C"   -addext "basicConstraints=critical,CA:TRUE,pathlen:0"   -addext "keyUsage=critical,keyCertSign,cRLSign"   -out "$OUT_DIR/wrong-ca/wrong.crt.pem"

SANS=("DNS:localhost" "IP:127.0.0.1")
if [[ -n "$LAN_IP" ]]; then
  SANS+=("IP:$LAN_IP")
fi

"$SCRIPT_DIR/issue-server-cert.sh" "$OUT_DIR/intermediate-a/intermediate-a.crt.pem" "$OUT_DIR/intermediate-a/intermediate-a.key.pem" "$OUT_DIR/leaves/server-a" "${SANS[@]}"
"$SCRIPT_DIR/issue-server-cert.sh" "$OUT_DIR/intermediate-b/intermediate-b.crt.pem" "$OUT_DIR/intermediate-b/intermediate-b.key.pem" "$OUT_DIR/leaves/server-b" "${SANS[@]}"
"$SCRIPT_DIR/issue-server-cert.sh" "$OUT_DIR/wrong-ca/wrong.crt.pem" "$OUT_DIR/wrong-ca/wrong.key.pem" "$OUT_DIR/leaves/server-wrong" "${SANS[@]}"

PIN_A="$("$SCRIPT_DIR/print-pin.sh" "$OUT_DIR/intermediate-a/intermediate-a.crt.pem")"
PIN_B="$("$SCRIPT_DIR/print-pin.sh" "$OUT_DIR/intermediate-b/intermediate-b.crt.pem")"
PIN_C="$("$SCRIPT_DIR/print-pin.sh" "$OUT_DIR/wrong-ca/wrong.crt.pem")"
LEAF_A="$("$SCRIPT_DIR/print-pin.sh" "$OUT_DIR/leaves/server-a/leaf.crt.pem")"

SERVER_ID="00000000-0000-4000-8000-000000000001"
NOT_AFTER="$(( $(date +%s) + 86400 * 30 ))"
"$SCRIPT_DIR/sign-pin-rotation.sh"   "$OUT_DIR/intermediate-a/intermediate-a.key.pem"   "$SERVER_ID" 1 "$PIN_B" "-" "$PIN_A" "$NOT_AFTER" > "$OUT_DIR/rotation-a-to-b.json"

cat > "$OUT_DIR/pins.json" <<JSON
{
  "serverId": "$SERVER_ID",
  "intermediateA": "$PIN_A",
  "intermediateB": "$PIN_B",
  "wrongCaC": "$PIN_C",
  "leafA": "$LEAF_A"
}
JSON

echo "Throwaway test CA ready in $OUT_DIR"
cat "$OUT_DIR/pins.json"
