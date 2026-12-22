#!/bin/sh
# Compiles PinTable.swift and PinnedURLSessionDelegate.swift (no Expo/React dependency),
# generates ephemeral CA + leaf X.509 certs via openssl in a temp directory, and verifies
# SPKI pinning, DER metadata parsing (subject, issuer, BasicConstraints cA, notAfter),
# SecTrust anchor/leaf evaluation, and redirect blocking.
set -eu
cd "$(dirname "$0")"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/gdot-tls-smoke.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# Generate CA (BasicConstraints CA:TRUE)
cat > "$TMP/ca.ext" <<'EXT'
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
EXT

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout "$TMP/ca.key" -out "$TMP/ca.pem" -days 365 \
  -subj "/O=GDOT/CN=GDOT Test Root CA" \
  -addext "basicConstraints=critical,CA:TRUE" \
  -addext "keyUsage=critical,keyCertSign,cRLSign" >/dev/null 2>&1

openssl x509 -in "$TMP/ca.pem" -outform der -out "$TMP/ca.der"

# Generate Leaf (BasicConstraints CA:FALSE, SAN DNS:chat.gdot.test)
cat > "$TMP/leaf.ext" <<'EXT'
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:chat.gdot.test
EXT

openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout "$TMP/leaf.key" -out "$TMP/leaf.csr" \
  -subj "/O=GDOT/CN=chat.gdot.test" >/dev/null 2>&1

openssl x509 -req -in "$TMP/leaf.csr" -CA "$TMP/ca.pem" -CAkey "$TMP/ca.key" -CAcreateserial \
  -out "$TMP/leaf.pem" -days 90 -extfile "$TMP/leaf.ext" >/dev/null 2>&1

openssl x509 -in "$TMP/leaf.pem" -outform der -out "$TMP/leaf.der"

CA_PIN="$(openssl x509 -in "$TMP/ca.pem" -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64 -A)"
LEAF_PIN="$(openssl x509 -in "$TMP/leaf.pem" -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64 -A)"

CA_NOT_AFTER_MS="$(python3 -c 'import sys, subprocess, datetime; s = subprocess.check_output(["openssl","x509","-in",sys.argv[1],"-noout","-enddate"], text=True).strip().split("=",1)[1]; dt = datetime.datetime.strptime(s, "%b %d %H:%M:%S %Y GMT").replace(tzinfo=datetime.timezone.utc); print(int(dt.timestamp()*1000))' "$TMP/ca.pem")"
LEAF_NOT_AFTER_MS="$(python3 -c 'import sys, subprocess, datetime; s = subprocess.check_output(["openssl","x509","-in",sys.argv[1],"-noout","-enddate"], text=True).strip().split("=",1)[1]; dt = datetime.datetime.strptime(s, "%b %d %H:%M:%S %Y GMT").replace(tzinfo=datetime.timezone.utc); print(int(dt.timestamp()*1000))' "$TMP/leaf.pem")"

swiftc -O -o "$TMP/gdot-tls-smoke" ../ios/PinTable.swift ../ios/PinnedURLSessionDelegate.swift main.swift
"$TMP/gdot-tls-smoke" "$TMP/ca.der" "$CA_PIN" "$CA_NOT_AFTER_MS" "$TMP/leaf.der" "$LEAF_PIN" "$LEAF_NOT_AFTER_MS"
