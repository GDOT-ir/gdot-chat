# deploy/AGENTS.md — Production Deployment & Operations

Read [../AGENTS.md](../AGENTS.md) first. This guide covers production infrastructure, secrets hygiene, backups, and observability under `deploy/`.

## Layout

- [docker-compose.prod.yml](docker-compose.prod.yml) — Production stack (GDOT Chat API, PostgreSQL, RustFS object storage under the service name `minio`, optional Redis backplane, Caddy auto-TLS, Prometheus, Grafana, GlitchTip).
- [Caddyfile](Caddyfile) — Reverse proxy, TLS termination, and security headers.
- [.env.prod.example](.env.prod.example) — Template for required production environment variables (**never** commit a populated `.env` or `.env.prod`).
- [observability/prometheus.yml](observability/prometheus.yml) and `observability/grafana/` — Metrics scraping, provisioning, and dashboards.
- Operational scripts under `deploy/scripts/`:
  - [scripts/backup-postgres.sh](scripts/backup-postgres.sh)
  - [scripts/backup-minio.sh](scripts/backup-minio.sh)
  - [scripts/restore-postgres.sh](scripts/restore-postgres.sh)
  - [scripts/restore-minio.sh](scripts/restore-minio.sh)
  - [scripts/rotate-passwords.sh](scripts/rotate-passwords.sh)

## Non-negotiable deployment invariants

1. **Secrets & credential hygiene:**
   - Never read, print, or commit populated `.env*` files, TLS private keys, or signing keystores. Only edit [.env.prod.example](.env.prod.example) when adding new config keys.
   - Keep `rotate-passwords.sh` compatible with Compose service env vars and restart ordering.
   - SEC-20: `rotate-passwords.sh` must never pass secrets in argv (psql SQL, env updates, and the Grafana reset go through stdin), stays dry-run unless `--apply`, and supports `--only`, `--all-service-passwords`, and `--drop-previous-jwt`. Keep `Jwt__PreviousSigningKey: ${JWT_PREVIOUS_SIGNING_KEY:-}` wired on `api`. Never blindly overwrite `KT_SIGNING_KEY_BASE64`, `SEALED_SENDER_SIGNING_KEY_BASE64`, or `RUSTFS_KMS_LOCAL_MASTER_KEY` (see ../docs/OPERATIONS.md section 6.3).
2. **Minimum client version & flavors:**
   - Keep `Client:MinVersion` at `>= 0.4.0` so clients enforce current E2EE/libsignal and DB-key vault requirements.
   - Respect `intranet` vs `play` release flavor separation and 4-ABI `apksByAbi` updater manifests (see [../docs/INTRANET_BUILD.md](../docs/INTRANET_BUILD.md)).
3. **Federation & S2S mesh relay defaults** (see [../docs/FEDERATION.md](../docs/FEDERATION.md)):
   - `Federation__Relay__Enabled` and `AllowRelayTransit` default to `false`; document any new `Federation__Relay__*` env vars in [.env.prod.example](.env.prod.example) and [../docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md).
4. **Backups & observability:**
   - Keep encrypted backup scripts idempotent and testable with `restore-postgres.sh` and `restore-minio.sh`. Backups must always use `age` (authenticated encryption); never reintroduce an `openssl enc` fallback or plaintext temp files.
   - Do not expose Prometheus, Grafana, or internal Redis/Postgres/RustFS ports publicly in `docker-compose.prod.yml` or `Caddyfile`.
   - SEC-17: keep every service on `cap_drop: [ALL]` + `no-new-privileges:true` + `read_only: true`; keep storage/cache services attached only to `gdot-internal` (`internal: true`); keep `glitchtip-redis` password-protected; keep `GLITCHTIP_DOMAIN` a bare hostname.
   - SEC-21: keep the fixed IPAM subnets on `gdot-edge`/`gdot-internal` and the static `ipv4_address` pins on `caddy` and `prometheus` (both bridges each). Keep `api` trusting only `ReverseProxy__KnownProxies__0/1` = caddy's two IPs (never re-add RFC1918 `ReverseProxy__KnownNetworks__*`), and keep `Observability__AllowPrivateNetworkMetrics: "false"` with `Observability__AllowedMetricsCidrs__0/1` = prometheus's two `/32` IPs. Both bridges are pinned because caddy, prometheus, and api are each on both networks. If you change a subnet or IP, change it through the `GDOT_*` variables so Compose and the api stay consistent (see ../docs/OPERATIONS.md section 6A).

## Verification commands

```bash
docker compose -f deploy/docker-compose.prod.yml config --quiet   # validate Compose syntax (with dummy env)
bash -n deploy/scripts/*.sh                                       # shell syntax check
npm run security:check
```

The private online status sidecar is **not** part of `docker-compose.prod.yml`. It has its own Compose file, [../pir/deploy/docker-compose.pir.yml](../pir/deploy/docker-compose.pir.yml), which runs with `network_mode: none` and talks to the API only through a shared Unix socket.

See also: [../docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md), [../docs/OPERATIONS.md](../docs/OPERATIONS.md).
