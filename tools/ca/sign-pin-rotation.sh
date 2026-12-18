#!/usr/bin/env bash
set -euo pipefail
# Sign a gdot/pin-rotation/v1 statement offline using a P-256 CA private key.
# Output JSON matches lib/servers/pin-rotation.ts and GET /v1/server/info (pinRotations).
if [[ $# -lt 6 ]]; then
  echo "Usage: $0 <signer-ca.key.pem> <server-id-uuid> <seq> <add-pins-csv> <backup-pins-csv> <remove-pins-csv> [notAfter-unix-sec]" >&2
  echo "  Use '-' for an empty CSV list." >&2
  exit 1
fi
SIGNER_KEY="$1"
SERVER_ID="$2"
SEQ="$3"
ADD_CSV="$4"
BACKUP_CSV="$5"
REMOVE_CSV="$6"
NOT_AFTER="${7:-}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

python3 - "$SERVER_ID" "$SEQ" "$ADD_CSV" "$BACKUP_CSV" "$REMOVE_CSV" "$NOT_AFTER" "$TMP_DIR/statement.json" <<'PY'
import json, sys, time
server_id, seq_s, add_s, bak_s, rem_s, na_s, out_path = sys.argv[1:8]
def split_csv(s):
    if not s or s == "-":
        return []
    return [x.strip() for x in s.split(",") if x.strip()]
stmt = {
    "v": 1,
    "serverId": server_id.lower(),
    "seq": int(seq_s),
    "addPins": split_csv(add_s),
    "backupPins": split_csv(bak_s),
    "removePins": split_csv(rem_s),
    "notBefore": int(time.time()) - 60,
    "notAfter": int(na_s) if na_s else None,
}
with open(out_path, "wb") as f:
    f.write(json.dumps(stmt, separators=(",", ":")).encode("utf-8"))
PY

# Prefix with gdot/pin-rotation/v1 + newline and sign with ECDSA-SHA256 (DER signature).
printf 'gdot/pin-rotation/v1\n' > "$TMP_DIR/payload.bin"
cat "$TMP_DIR/statement.json" >> "$TMP_DIR/payload.bin"

openssl dgst -sha256 -sign "$SIGNER_KEY" -out "$TMP_DIR/sig.der" "$TMP_DIR/payload.bin"
openssl pkey -in "$SIGNER_KEY" -pubout -outform DER -out "$TMP_DIR/spki.der"

python3 - "$TMP_DIR/statement.json" "$TMP_DIR/spki.der" "$TMP_DIR/sig.der" <<'PY'
import base64, json, sys
stmt_b = open(sys.argv[1], "rb").read()
spki_b = open(sys.argv[2], "rb").read()
sig_b = open(sys.argv[3], "rb").read()
out = {
    "statement": base64.b64encode(stmt_b).decode("ascii"),
    "signerSpki": base64.b64encode(spki_b).decode("ascii"),
    "signature": base64.b64encode(sig_b).decode("ascii"),
}
print(json.dumps(out, indent=2))
PY
