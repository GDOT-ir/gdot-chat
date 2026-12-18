#!/usr/bin/env bash
set -euo pipefail
# Print the base64 SHA-256 SPKI pin of a PEM certificate (matches gdot-tls-pinning and pin-rotation.ts).
if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <cert.pem>" >&2
  exit 1
fi
openssl x509 -in "$1" -pubkey -noout   | openssl pkey -pubin -pubout -outform DER   | openssl dgst -sha256 -binary   | openssl base64 -A
echo
