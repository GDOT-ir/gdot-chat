# GDOT Chat — Production Operations Guide

This guide covers deploying and operating GDOT Chat in production using the self-hosted Docker Compose stack in `deploy/`.

---

## 1. Architecture Overview

The production stack (`deploy/docker-compose.prod.yml`) runs on an internal Docker network (`gdot-internal`):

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

1. Set `GRAFANA_ADMIN_PASSWORD`, `GLITCHTIP_SECRET_KEY`, and `GLITCHTIP_DB_PASSWORD` in `deploy/.env.prod`.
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

### Generate an `age` encryption key (recommended)
```bash
age-keygen -o /root/gdot-backup-age.key
chmod 600 /root/gdot-backup-age.key
```
Copy the **public key** (`age1...`) into `BACKUP_AGE_RECIPIENT` in `deploy/.env.prod`. Store the private key offline (password manager / hardware backup), **not** alongside the backups.

### Schedule daily backups (cron)
```cron
# /etc/cron.d/gdot-backups
0 3 * * * root /opt/gdot-chat/deploy/scripts/backup-postgres.sh >> /var/log/gdot-backup.log 2>&1
30 3 * * * root /opt/gdot-chat/deploy/scripts/backup-minio.sh >> /var/log/gdot-backup.log 2>&1
```

### SEC-15: RustFS KMS key backup (required)

Attachment chunks are encrypted at rest with SSE-S3 using the RustFS local KMS. The KMS key files live in the `rustfskms` volume and are encrypted with `RUSTFS_KMS_LOCAL_MASTER_KEY` from `deploy/.env.prod`. `backup-minio.sh` only archives the bucket data in `miniodata`, so also keep, offline and separate from the data backups:

1. the value of `RUSTFS_KMS_LOCAL_MASTER_KEY` (password manager / offline copy);
2. a copy of the `rustfskms` volume, for example:
   ```bash
   docker run --rm -v gdot-prod_rustfskms:/kms:ro -v /root/gdot-kms-backup:/backup --entrypoint tar rustfs/rustfs:1.1.0 \
     -czf /backup/rustfskms-$(date -u +%Y%m%dT%H%M%SZ).tar.gz -C /kms .
   ```
   then encrypt that archive (age / openssl) the same way as the other backups.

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

The script verifies the `.sha256` checksum, decrypts the archive, stops `api`, restores Postgres with `ON_ERROR_STOP=1`, and restarts `api`. Verify health afterward with `curl -fsS https://chat.example.com/ready`.

---

## 6. Rotating Legacy Dev Postgres & MinIO Passwords

Hosts deployed before `SEC-09` may still have legacy development credentials for Postgres or MinIO. Rotate them safely without losing data:

1. Preview the rotation plan (dry run):
   ```bash
   ./deploy/scripts/rotate-passwords.sh --env-file deploy/.env.prod
   ```
2. Execute the rotation:
   ```bash
   ./deploy/scripts/rotate-passwords.sh --env-file deploy/.env.prod --apply
   ```
3. Verify `/ready` returns `200 OK` with `"postgres": "ok"` and `"minio": "ok"`.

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
