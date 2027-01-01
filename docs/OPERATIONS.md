# GDOT Chat — Production Operations Guide

This guide covers deploying and operating GDOT Chat in production using the self-hosted Docker Compose stack in `deploy/`.

---

## 1. Architecture Overview

The production stack (`deploy/docker-compose.prod.yml`) uses two Docker bridge networks (SEC-17): `gdot-internal` (`internal: true`, no outbound internet) and `gdot-edge` (outbound internet and published host ports). `postgres`, `minio` (RustFS) and its KMS one-shot jobs, `redis`, `postgres_exporter`, `glitchtip-postgres`, `glitchtip-redis`, and `glitchtip-migrate` attach only to `gdot-internal`. `caddy`, `api`, `prometheus`, `grafana`, and `glitchtip-web` attach to both. Every service drops all Linux capabilities (`cap_drop: [ALL]`, with only the minimal `cap_add` that `postgres`/`glitchtip-postgres`/`minio-kms-*`/`caddy` need), sets `no-new-privileges`, and runs with a read-only root filesystem plus small `noexec,nosuid` tmpfs mounts:

- **Core profile (always started):**
  - `caddy` (`caddy:2-alpine`) — Automatic HTTPS/TLS, security headers, WebSocket proxying for `/hubs/messages` and `/hubs/notify`, routes `/health` and `/ready`, and blocks external access to `/metrics` (`404`).
  - `api` (built from `server/GdotChat.Api/Dockerfile`) — Non-root .NET 11 API with read-only root filesystem, structured JSON logs, `/health`, `/ready`, and internal-only `/metrics`.
  - `postgres` (`postgres:18-alpine`) — Accounts, devices, prekeys, and Key Transparency log. Internal network only.
  - `minio` (`rustfs/rustfs:1.1.0`) — Apache-2.0 S3-compatible attachment storage (drop-in replacement for archived `minio/minio`) with console disabled in production. Internal network only.
- **Optional `scale` profile:**
  - `redis` (`redis:8.6.10-alpine`) — Password-protected SignalR backplane for horizontal API scaling.
- **Optional `observability` profile:**
  - `prometheus` (`prom/prometheus:v3.17.0`, bound to `127.0.0.1:9090`) — Scrapes `http://api:8080/metrics` every 15s (zero per-user PII labels).
  - `grafana` (`grafana/grafana:13.3.4`, bound to `127.0.0.1:3000`) — Pre-provisioned with the Prometheus datasource and the **GDOT Chat — Production Ops** dashboard.
  - `glitchtip-web` (`glitchtip/glitchtip:7.0.3`, bound to `127.0.0.1:8000`) — Single-process (HTTP + task worker + scheduler) self-hosted Sentry-compatible crash server for opt-in, PII-scrubbed mobile crash reports.

---

## 2. Initial Production Deploy

1. Copy the example environment file and lock permissions:
   ```bash
   cp deploy/.env.prod.example deploy/.env.prod
   chmod 600 deploy/.env.prod
   ```
2. Edit `deploy/.env.prod` and generate strong random secrets for every `CHANGE_ME_*` field:
   ```bash
   openssl rand -base64 32   # POSTGRES_PASSWORD, MINIO_ROOT_PASSWORD, REDIS_PASSWORD
   openssl rand -base64 48   # JWT_SIGNING_KEY
   openssl rand -hex 32      # GLITCHTIP_SECRET_KEY
   ```
3. Validate the Compose configuration without starting containers:
   ```bash
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod config >/dev/null
   ```
4. Build and start the core stack:
   ```bash
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod up -d --build
   ```
5. Verify liveness and readiness:
   ```bash
   curl -fsS https://chat.example.com/health
   curl -fsS https://chat.example.com/ready
   ```
   Confirm `/metrics` is blocked externally:
   ```bash
   curl -i https://chat.example.com/metrics   # Expect 404
   ```

---

## 3. Enabling Scale & Observability Profiles

### Scale profile (Redis backplane)
Set `REDIS_PASSWORD` and `SIGNALR_REDIS_CONNECTION_STRING=redis:6379,password=<REDIS_PASSWORD>` in `deploy/.env.prod`, then run:
```bash
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod --profile scale up -d
```

### Observability profile (Prometheus + Grafana + GlitchTip)
Recommended VPS size: **4 GB RAM / 2 vCPU** or higher.

1. Set `GRAFANA_ADMIN_PASSWORD`, `GLITCHTIP_SECRET_KEY`, `GLITCHTIP_DB_PASSWORD`, and `GLITCHTIP_REDIS_PASSWORD` (`openssl rand -hex 32`; SEC-17 makes `glitchtip-redis` require this password) in `deploy/.env.prod`. If you set `GLITCHTIP_DOMAIN`, use a bare hostname such as `crash.example.com` without `https://`; Caddy uses it as-is and GlitchTip receives `https://` + the hostname.
2. Start the observability profile:
   ```bash
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod --profile observability up -d
   ```
3. Access Grafana and Prometheus safely over an SSH tunnel (they bind to `127.0.0.1` only):
   ```bash
   ssh -L 3000:127.0.0.1:3000 -L 9090:127.0.0.1:9090 -L 8000:127.0.0.1:8000 user@your-vps
   ```
   - Grafana: `http://localhost:3000` (dashboard: **GDOT Chat / GDOT Chat — Production Ops**)
   - Prometheus: `http://localhost:9090`
   - GlitchTip: `http://localhost:8000`
4. Create a GlitchTip superuser once migrations finish:
   ```bash
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod exec glitchtip-web ./manage.py createsuperuser
   ```
5. To accept opt-in mobile crash reports from users, uncomment the `{$GLITCHTIP_DOMAIN}` block in `deploy/Caddyfile`, reload Caddy, create a project in GlitchTip, and configure the project's HTTPS DSN in the mobile app's **Settings → Crash reporting**.

---

## 4. Automated Encrypted Backups

Never store unencrypted Postgres dumps offsite — Postgres contains account metadata, device lists, and the Key Transparency log.

### Generate an `age` encryption key (required)

Since SEC-16 every backup is encrypted with [`age`](https://github.com/FiloSottile/age) (authenticated ChaCha20-Poly1305). The old unauthenticated openssl AES-CBC fallback and the passphrase-file fallback are removed; the backup scripts refuse to run without `BACKUP_AGE_RECIPIENT`, and the restore scripts accept only `.age` files. Install `age` on the VPS first (for example `apt-get install age`).

```bash
age-keygen -o /root/gdot-backup-age.key
chmod 600 /root/gdot-backup-age.key
```
Copy the **public key** (`age1...`) into `BACKUP_AGE_RECIPIENT` in `deploy/.env.prod`. Store the private key offline (password manager / hardware backup), **not** on the VPS and **not** alongside the backups: the VPS can then create backups but cannot decrypt older ones.

### What the backup scripts do

- `backup-postgres.sh` streams `pg_dump | gzip -9 | age -r "$BACKUP_AGE_RECIPIENT"` into `postgres/gdot-postgres-<stamp>.sql.gz.age`.
- `backup-minio.sh` exports every object of the attachment bucket through the S3 API with the `rc` client inside the `minio` (RustFS) container, and streams `tar.gz | age` into `minio/gdot-minio-<bucket>-<stamp>.tar.gz.age`. It no longer tars RustFS's internal `/data` directory, so the export is consistent while the API is serving traffic and independent of the RustFS on-disk format and KMS encryption.
- Neither script writes a plaintext dump or archive to disk: data is piped directly into `age`, and the encrypted output is written to a hidden partial file that is renamed only after the whole pipeline succeeds.
- Each backup gets a `.sha256` sidecar; both files are `chmod 600`.

### Schedule daily backups (cron)
```cron
# /etc/cron.d/gdot-backups
0 3 * * * root /opt/gdot-chat/deploy/scripts/backup-postgres.sh >> /var/log/gdot-backup.log 2>&1
30 3 * * * root /opt/gdot-chat/deploy/scripts/backup-minio.sh >> /var/log/gdot-backup.log 2>&1
```

### SEC-15: RustFS KMS key backup (required)

Attachment chunks are encrypted at rest with SSE-S3 using the RustFS local KMS. The KMS key files live in the `rustfskms` volume and are encrypted with `RUSTFS_KMS_LOCAL_MASTER_KEY` from `deploy/.env.prod`. `backup-minio.sh` exports the bucket objects through the S3 API (decrypted on read by RustFS, then encrypted to your `age` key), so also keep, offline and separate from the data backups:

1. the value of `RUSTFS_KMS_LOCAL_MASTER_KEY` (password manager / offline copy);
2. a copy of the `rustfskms` volume, for example:
   ```bash
   docker run --rm -v gdot-prod_rustfskms:/kms:ro -v /root/gdot-kms-backup:/backup --entrypoint tar rustfs/rustfs:1.1.0 \
     -czf /backup/rustfskms-$(date -u +%Y%m%dT%H%M%SZ).tar.gz -C /kms .
   ```
   then encrypt that archive with `age -r "$BACKUP_AGE_RECIPIENT"` the same way as the other backups.

Losing either one makes SSE-encrypted attachments unreadable; a master key that does not match the stored key files makes RustFS refuse to start.

### Or schedule with a systemd timer
Create `/etc/systemd/system/gdot-backup.service` running `/opt/gdot-chat/deploy/scripts/backup-postgres.sh` and a companion `gdot-backup.timer` with `OnCalendar=*-*-* 03:00:00` and `Persistent=true`, then run `systemctl enable --now gdot-backup.timer`.

---

## 5. Restore Drill

Test restores quarterly on a staging host before you ever need one in an incident:

```bash
./deploy/scripts/restore-postgres.sh \
  /var/backups/gdot-chat/postgres/gdot-postgres-YYYYMMDDTHHMMSSZ.sql.gz.age \
  --confirm-overwrite \
  --age-identity /root/gdot-backup-age.key
```

The script requires the `.sha256` checksum (it fails if the sidecar is missing, unless you pass `--skip-checksum`), fully decrypts and gzip-verifies the archive **before** stopping `api` or touching the database, then stops `api`, restores Postgres with `ON_ERROR_STOP=1`, and restarts `api`. A tampered or corrupted `.age` file, or the wrong identity key, therefore fails without any downtime. Verify health afterward with `curl -fsS https://chat.example.com/ready`.

### Attachment restore (`restore-minio.sh`)

```bash
./deploy/scripts/restore-minio.sh \
  /var/backups/gdot-chat/minio/gdot-minio-gdot-attachments-YYYYMMDDTHHMMSSZ.tar.gz.age \
  --confirm-overwrite \
  --age-identity /root/gdot-backup-age.key
```

The script applies the same checks as `restore-postgres.sh` (`--confirm-overwrite`, `.age` only, fail-closed `.sha256`, authenticated pre-verification before any change). It then extracts the archive into a private temporary directory inside the `minio` container, uploads every object back into the bucket through the S3 API with SSE-S3 (`x-amz-server-side-encryption: AES256`), and removes bucket objects that are not in the backup, so the bucket ends up exactly as it was backed up. The temporary directory is deleted when the script exits.

Restore Postgres and attachments from backups taken at about the same time, otherwise attachment rows and objects can disagree.

---

## 6. Rotating Secrets (SEC-20)

`deploy/scripts/rotate-passwords.sh` rotates production secrets without ever putting a secret on a
command line: database `ALTER USER` statements are piped to `psql` over **stdin**, the atomic
`.env.prod` rewrite receives the new values over **stdin**, and the Grafana admin reset reads the new
password from **stdin** (`--password-from-stdin`). Nothing shows up in `ps`, `/proc/<pid>/cmdline`,
or `docker top`. Without `--apply` it only prints the plan (dry run) and changes nothing.

Targets for `--only` (comma-separated; default `postgres,minio`, which also rotates legacy dev
Postgres/MinIO credentials left over from hosts deployed before `SEC-09`):

| Target | Rotates | What the script does |
| --- | --- | --- |
| `postgres` | `POSTGRES_PASSWORD` | `ALTER USER` over psql stdin, updates env, recreates `api` (and `postgres_exporter` if running) |
| `minio` | `MINIO_ROOT_PASSWORD` | updates env, recreates `minio` and `api` |
| `redis` | `REDIS_PASSWORD` | updates env (and the password inside `SIGNALR_REDIS_CONNECTION_STRING` if set), recreates `redis` (if running) and `api` |
| `glitchtip` | `GLITCHTIP_DB_PASSWORD`, `GLITCHTIP_REDIS_PASSWORD` | `ALTER USER glitchtip` over psql stdin, updates env, recreates `glitchtip-redis`, `glitchtip-migrate`, `glitchtip-web` |
| `grafana` | `GRAFANA_ADMIN_PASSWORD` | updates env, recreates `grafana`, resets the stored admin password via stdin |
| `jwt` | `JWT_SIGNING_KEY` | moves the current key to `JWT_PREVIOUS_SIGNING_KEY`, writes a new key, recreates `api` |

`--all-service-passwords` = `postgres,minio,redis,glitchtip,grafana`. Unknown targets fail with a non-zero exit.

### 6.1 Service passwords

1. Preview (dry run):
   ```bash
   ./deploy/scripts/rotate-passwords.sh --env-file deploy/.env.prod
   ./deploy/scripts/rotate-passwords.sh --env-file deploy/.env.prod --all-service-passwords
   ./deploy/scripts/rotate-passwords.sh --env-file deploy/.env.prod --only redis,grafana
   ```
2. Execute:
   ```bash
   ./deploy/scripts/rotate-passwords.sh --env-file deploy/.env.prod --apply
   ```
3. Verify `/ready` returns `200 OK` with `"postgres": "ok"` and `"minio": "ok"`.

Only rotate `glitchtip` / `grafana` when the observability profile is running, and `redis` when the
scale profile is used (the database password change needs the database container running).
`--update-env-only` rewrites only the env file (no database change, no container recreation); use it
only when you changed the database password yourself.

### 6.2 Zero-downtime JWT signing key rotation (2 steps)

The api signs new access/notify tokens and protects refresh successor payloads with `JWT_SIGNING_KEY`
only, but **validates** tokens and **decrypts** refresh successor payloads with both `JWT_SIGNING_KEY`
and `JWT_PREVIOUS_SIGNING_KEY` (wired as `Jwt__PreviousSigningKey` in `deploy/docker-compose.prod.yml`).

1. Rotate (no user is logged out):
   ```bash
   ./deploy/scripts/rotate-passwords.sh --env-file deploy/.env.prod --only jwt            # dry run
   ./deploy/scripts/rotate-passwords.sh --env-file deploy/.env.prod --only jwt --apply
   ```
2. Wait for the grace window: at least the refresh token lifetime (`Jwt:RefreshTokenDays`, default
   **30 days**), because a refresh successor stored just before rotation stays encrypted with the old key
   until it expires. Do not rotate `jwt` again during the window (it would overwrite the previous key).
3. Retire the old key:
   ```bash
   ./deploy/scripts/rotate-passwords.sh --env-file deploy/.env.prod --drop-previous-jwt --apply
   ```

If you suspect the old key leaked, skip the wait and run step 3 immediately (clients simply refresh or
log in again). A `JWT_PREVIOUS_SIGNING_KEY` shorter than 32 characters, or a `CHANGE_ME` placeholder in
Production, makes the api refuse to start.

### 6.3 Keys that must NOT be blindly overwritten

- **`KT_SIGNING_KEY_BASE64`** (Key Transparency) and **`SEALED_SENDER_SIGNING_KEY_BASE64`** (Sealed Sender
  certificates) are asymmetric keys whose public halves clients pin/verify. Replacing them outright makes
  clients reject Key Transparency heads or sender certificates. Rotate them only with a planned rollover:
  ship a client release that trusts both the old and the new public key first, wait until old clients are
  below the minimum app version floor, then switch the server key, and keep the old public key published
  until previously issued artifacts expire. The rotation script deliberately does not touch these keys.
- **`RUSTFS_KMS_LOCAL_MASTER_KEY`**: the key files in the `rustfskms` volume are encrypted with this master
  key. Overwriting it makes existing SSE-encrypted attachments unreadable. Change it only with a KMS
  re-encryption/migration procedure and an offline backup of the old value and the `rustfskms` volume.

## 6A. Pinned Proxy & Metrics IPs (SEC-21)

Before SEC-21, the `api` trusted `X-Forwarded-For` from every private IPv4 range (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), so any container or private-network neighbor that could reach the api could forge the client IP and dodge per-IP rate limits. `/metrics` was also readable by any private IP (`Observability__AllowPrivateNetworkMetrics: "true"`).

Now the trust lists are pinned to exact `/32` container addresses:

- `gdot-edge` uses the fixed subnet `${GDOT_EDGE_SUBNET:-172.30.10.0/24}`; `gdot-internal` uses `${GDOT_INTERNAL_SUBNET:-172.30.20.0/24}`.
- `caddy` has static IPs `GDOT_CADDY_EDGE_IP` (default `172.30.10.2`) and `GDOT_CADDY_INTERNAL_IP` (default `172.30.20.2`).
- `prometheus` has static IPs `GDOT_PROMETHEUS_EDGE_IP` (default `172.30.10.10`) and `GDOT_PROMETHEUS_INTERNAL_IP` (default `172.30.20.10`).
- `api` keeps a dynamic IP, so it can still be scaled (`--scale api=N`).
- `api` sets `ReverseProxy__KnownProxies__0/1` to caddy's two IPs and no `ReverseProxy__KnownNetworks__*`. A forwarded header from any other address (for example grafana or glitchtip-web on the same bridge) is ignored, and the TCP peer address is used instead.
- `api` sets `Observability__AllowPrivateNetworkMetrics: "false"` and `Observability__AllowedMetricsCidrs__0/1` to prometheus's two IPs with `/32`. Loopback stays allowed for the container's own health checks. Requests carrying `X-Forwarded-For` or `Forwarded` are always refused.

**Why two IPs per service:** `caddy`, `prometheus`, and `api` are each attached to BOTH `gdot-edge` and `gdot-internal`. When caddy proxies to `api:8080`, or prometheus scrapes `api:8080`, Docker's embedded DNS can return api's address on either bridge, so the source address the api sees can be the caller's address on either bridge. Pinning both addresses means proxied requests keep the real client IP and Prometheus never gets a random `403`, whichever bridge is used. No other container on either bridge is trusted.

**If a subnet conflicts with the host LAN, a VPN, or another Docker network:**

1. Pick unused `/24` ranges and set `GDOT_EDGE_SUBNET` / `GDOT_INTERNAL_SUBNET` in `deploy/.env.prod`.
2. If you also change static IPs, set `GDOT_CADDY_EDGE_IP`, `GDOT_CADDY_INTERNAL_IP`, `GDOT_PROMETHEUS_EDGE_IP`, and `GDOT_PROMETHEUS_INTERNAL_IP` to addresses inside the matching subnet. The api reads the same variables, so the trust lists follow automatically.
3. Docker cannot change the subnet of an existing network. Recreate the stack networks with `docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod down` (named volumes are kept), then `up -d` again with the same profiles.
4. Verify the pinned addresses with `docker compose ... config`, and check that the Prometheus target `gdot-api` is `UP`.

---

## 7. Enabling & Monitoring the S2S Mesh Relay (D-04)

1. **Migrate:** deploy the new image; migration `20261223054133_AddFederationMeshRelay` (table `relay_seen_entries` + relay columns) is applied with your normal migration step.
2. **Enable:** set `Federation__Relay__Enabled=true` on each participating server. Only set `AllowRelayTransit` for peers you are willing to forward traffic for. Full option list: [FEDERATION.md](FEDERATION.md).
3. **Check discovery:** `/.well-known/gdot-federation` should now include `RelayEncryptionPublicKey`.
4. **Monitor** the API logs for:
   - `Relay failover hop ... failed ... Trying next disjoint candidate` — a relay path failed and the next disjoint path is being used. Frequent occurrences for the same hop mean that peer is down, blocked, or black-holing (the route circuit breaker will bypass it for `RouteCircuitOpenSeconds`).
   - HTTP `429` / `403` responses on `/v1/s2s/relay` and `/v1/s2s/routes` — rate-limit (e.g. `ROUTE_RATE_LIMITED`) or `RELAY_DISABLED` / `RELAY_TRANSIT_FORBIDDEN` rejections.
   - `Purged ... federated outbox rows and ... expired relay seen entries` — the periodic batched purge of `relay_seen_entries` is running.
5. **Disable quickly** by setting `Federation__Relay__Enabled=false`; direct federation keeps working.

## 8. CI Security Gate (D-08)

Every pull request runs the automated security gate. Run it locally before deploying:

```bash
npm run security:check
```

Details, checks, and workflows: [SECURITY_CI.md](SECURITY_CI.md).

## 9. Minimum App Version Floor (P2-15)

`Client:MinVersion` defaults to and cannot go below `0.4.0`; the server refuses to start with a lower or malformed value. Older clients get `426 UPGRADE_REQUIRED`. Raise it only for a deliberate breaking cutover. See [server/README.md](../server/README.md).

## Private Online Status Sidecar (PIR)

The production Compose file does not start the PIR sidecar. It has its own file, `pir/deploy/docker-compose.pir.yml`, which uses `network_mode: none` and talks to the API only through a shared Unix socket. `PirStatus:Enabled` defaults to `true`; set `PirStatus:SocketPath` to that socket (local development can use `PirStatus:BaseUrl`, default `http://127.0.0.1:9105`). See [pir/docs/SECURITY_AND_AUDIT_NOTES.md](../pir/docs/SECURITY_AND_AUDIT_NOTES.md).
