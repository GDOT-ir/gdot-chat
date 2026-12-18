# Gdot Operator CA & TLS Pinning Tooling

These scripts manage a private project CA hierarchy for **SPKI certificate pinning** (Round 4).

## Recommended Key Hierarchy (Offline Root)

1. **Root CA** — kept **offline** (air-gapped machine or hardware security token held only by the operator). Never placed on the chat server and never committed to git.
2. **Intermediate CA A (primary)** — signed by the Root CA; issues short-lived server leaf certificates. Its SPKI pin is baked into the app / server QR.
3. **Intermediate CA B (backup)** — signed by the Root CA and stored separately offline; its SPKI pin is **also** baked into the app as a backup pin so rotation never locks out users.

## Quickstart

### 1. Initialize the CA (outside the repo!)

```bash
./tools/ca/init-ca.sh /secure/offline/gdot-ca "My Gdot Org"
```

Move `root/root.key.pem` offline immediately. Record the Intermediate A and Intermediate B SPKI pins printed by the script.

### 2. Issue a Server Certificate

```bash
./tools/ca/issue-server-cert.sh \
  /secure/offline/gdot-ca/intermediate-a/intermediate-a.crt.pem \
  /secure/offline/gdot-ca/intermediate-a/intermediate-a.key.pem \
  /etc/gdot-chat/tls \
  DNS:chat.example.com
```

This produces:
- `fullchain.pem` (leaf + intermediate CA — **must** include the intermediate so clients can match the intermediate SPKI pin)
- `privkey.pem`
- `server.pfx`

### 3. Configure TLS on the Server

**Option A — Kestrel directly** (via environment variables or user-secrets; never commit secrets):

```bash
export Tls__CertificatePath=/etc/gdot-chat/tls/fullchain.pem
export Tls__KeyPath=/etc/gdot-chat/tls/privkey.pem
export Tls__HttpsPort=5067
# Or PFX:
# export Tls__CertificatePath=/etc/gdot-chat/tls/server.pfx
# export Tls__CertificatePassword=...
```

**Option B — Caddy reverse proxy**:

```caddyfile
chat.example.com {
    tls /etc/gdot-chat/tls/fullchain.pem /etc/gdot-chat/tls/privkey.pem
    reverse_proxy 127.0.0.1:5066
}
```

### 4. Rotate Pins Offline (Zero Downtime)

Sign a `gdot/pin-rotation/v1` statement offline with a currently pinned CA key (Intermediate A, Backup Intermediate B, or Root if pinned):

```bash
./tools/ca/sign-pin-rotation.sh \
  /secure/offline/gdot-ca/intermediate-a/intermediate-a.key.pem \
  <server-id-uuid> <seq> "<new-pin>" "<new-backup-pin>" "<old-pin>" <grace-end-unix-sec>
```

Wrap the JSON object in an array (`[ ... ]`) and point `Server__PinRotationsPath` at that file. The server serves it on `GET /v1/server/info` without ever holding a CA private key.

### 5. Throwaway Test CA (Local Dev & Pinning Verification)

```bash
./tools/ca/make-test-ca.sh /tmp/gdot-test-ca 192.168.1.50
```
