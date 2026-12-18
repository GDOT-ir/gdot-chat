# Key Transparency Witnesses — Operator Guide (Round 6 Part 6b)

Independent **Key Transparency (KT) witnesses** defend GDOT-chat users against a **split-view attack** — where a compromised or coerced server presents one version of its public key log to a targeted user and a different version to everyone else.

## Intranet-friendly design

- **Phones never contact witnesses directly.**
- Witnesses verify the server's append-only Merkle log and produce Ed25519 cosignatures (`gdot/kt-witness/v1`).
- The server stores verified cosignatures in `kt_witness_cosignatures` and serves them bundled with the signed tree head at `GET /v1/kt/checkpoint` (and on `GET /v1/kt/inclusion`).
- On an intranet or LAN deployment, witnesses run on local machines; clients still make **zero** outbound external calls.

## 1. Generate witness keys (strictly outside git)

Run on each witness host (never inside the git repository):

```bash
./tools/kt-witness/init-key.sh ~/gdot-keys/witness/witness-1.key
```

- The script refuses any path inside the git repository and refuses to overwrite an existing key.
- Private key is written with mode `0600`; public key is written to `witness-1.key.pub`.
- Print the base64 32-byte public key any time with:

```bash
node tools/kt-witness/cli.mjs pubkey ~/gdot-keys/witness/witness-1.key
```

## 2. Configure witnesses on the GDOT-chat server

Add each witness's ID and public key under `Kt:Witnesses` (via environment variables or server config, never committed to git):

```json
{
  "Kt": {
    "Witnesses": [
      {
        "Id": "witness-1",
        "PublicKey": "<base64-32-byte-ed25519-pubkey>"
      },
      {
        "Id": "witness-2",
        "PublicKey": "<base64-32-byte-ed25519-pubkey>"
      }
    ],
    "WitnessQuorum": 2,
    "WitnessMaxAgeSeconds": 86400
  }
}
```

### Public vs Intranet quorum policy

- **Public servers:** Set `Kt:WitnessQuorum` to `N` (require all configured witnesses, e.g. `1` of `1` or `2` of `2`). If omitted, the server defaults to requiring all configured witnesses.
- **Single-operator LAN / Intranet servers:** Explicitly set `Kt:WitnessQuorum` to `0`. Clients display **"Key log: no independent witnesses (M = 0 intranet mode)"** in Settings and Server Detail, and fall back to peer E2EE head gossip.

## 3. Run the standalone witness

### Push mode (witness polls server and posts cosignatures to `POST /v1/witnesses/cosignatures`)

```bash
# One-shot check & cosign
node tools/kt-witness/cli.mjs cosign-once \
  --server https://chat.example.com \
  --kt-pubkey <server-kt-pubkey-b64> \
  --witness-id witness-1 \
  --key ~/gdot-keys/witness/witness-1.key \
  --state ~/gdot-keys/witness/witness-1-state.json \
  --push

# Continuous daemon (every 300 seconds)
node tools/kt-witness/cli.mjs run \
  --server https://chat.example.com \
  --kt-pubkey <server-kt-pubkey-b64> \
  --witness-id witness-1 \
  --key ~/gdot-keys/witness/witness-1.key \
  --state ~/gdot-keys/witness/witness-1-state.json \
  --interval 300 \
  --push
```

### Pull mode (optional server-to-witness collector)

Pass `--listen 8088` to `cli.mjs run` and set `Kt:Witnesses:0:Url = http://<witness-lan-ip>:8088/cosignature` on the server. When no `Url` is configured, the server's collector makes zero outbound requests.

## 4. Client pinning & quorum failure behavior

- Clients pin each server profile's `ktWitnesses` and `ktWitnessQuorum` on first trust (via server QR or `/v1/server/info`).
- A server cannot silently remove or weaken its own witnesses: any change to the witness list or quorum requires explicit user confirmation.
- If a server with `M > 0` serves a head with fewer than `M` fresh valid cosignatures (default freshness window: 24 hours):
  - The client **refuses to adopt the new head** and raises a warning (`Key log not confirmed by witnesses`).
  - **Existing chats continue working** from the last confirmed head.
  - **New trust decisions fail closed** — adding new contacts or verifying new devices is blocked until witnesses confirm the log.
