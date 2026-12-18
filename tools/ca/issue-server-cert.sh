#!/usr/bin/env bash
set -euo pipefail
# Issue a server leaf certificate signed by an intermediate CA, producing fullchain.pem + privkey.pem + server.pfx.
if [[ $# -lt 4 ]]; then
  echo "Usage: $0 <intermediate.crt.pem> <intermediate.key.pem> <out-dir> <san1> [san2 ...]" >&2
  echo "  SAN examples: DNS:chat.example.com  IP:127.0.0.1  IP:192.168.1.50" >&2
  exit 1
fi
CA_CRT="$1"
CA_KEY="$2"
OUT_DIR="$3"
shift 3

mkdir -p "$OUT_DIR"
umask 077

SAN_LIST="$(IFS=,; echo "$*")"
FIRST_CN="${1#DNS:}"
FIRST_CN="${FIRST_CN#IP:}"

openssl ecparam -name prime256v1 -genkey -noout -out "$OUT_DIR/privkey.pem"
openssl req -new -sha256   -key "$OUT_DIR/privkey.pem"   -subj "/CN=$FIRST_CN"   -out "$OUT_DIR/leaf.csr.pem"

cat > "$OUT_DIR/leaf.ext" <<EXT
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=$SAN_LIST
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid,issuer
EXT

openssl x509 -req -sha256 -days 397   -in "$OUT_DIR/leaf.csr.pem"   -CA "$CA_CRT"   -CAkey "$CA_KEY"   -CAcreateserial   -extfile "$OUT_DIR/leaf.ext"   -out "$OUT_DIR/leaf.crt.pem"

cat "$OUT_DIR/leaf.crt.pem" "$CA_CRT" > "$OUT_DIR/fullchain.pem"
openssl pkcs12 -export   -inkey "$OUT_DIR/privkey.pem"   -in "$OUT_DIR/leaf.crt.pem"   -certfile "$CA_CRT"   -passout pass:   -out "$OUT_DIR/server.pfx"

rm -f "$OUT_DIR/leaf.csr.pem" "$OUT_DIR/leaf.ext"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
echo "Issued server cert in $OUT_DIR"
echo "  Leaf SPKI pin:         $("$SCRIPT_DIR/print-pin.sh" "$OUT_DIR/leaf.crt.pem")"
echo "  Intermediate SPKI pin: $("$SCRIPT_DIR/print-pin.sh" "$CA_CRT")"
