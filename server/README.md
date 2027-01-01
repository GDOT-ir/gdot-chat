# Gdot Chat Server

.NET 11 (ASP.NET Core) ciphertext relay API compatible with the Expo client (`lib/api/`).

## Prerequisites

- [.NET 11 SDK](https://dotnet.microsoft.com/download)
- [Docker](https://www.docker.com/) (for PostgreSQL and integration tests)

## Secrets (do not commit)

The API **does not** store database passwords, object-storage (RustFS) keys, or `Jwt:SigningKey` in committed `appsettings*.json`.

Provide them via environment variables or .NET user-secrets:

```powershell
# PostgreSQL (full connection string including Password=)
$env:ConnectionStrings__Default = "Host=localhost;Port=5433;Database=gdotchat;Username=gdot;Password=YOUR_DB_PASSWORD"

# Object storage (RustFS; the variable names keep the old MinIO names)
$env:Minio__AccessKey = "YOUR_MINIO_ACCESS_KEY"
$env:Minio__SecretKey = "YOUR_MINIO_SECRET_KEY"

# JWT (32+ characters)
$env:Jwt__SigningKey = "paste-a-long-random-secret-at-least-32-chars"

# Or user-secrets (Development)
dotnet user-secrets set "ConnectionStrings:Default" "Host=localhost;Port=5433;Database=gdotchat;Username=gdot;Password=YOUR_DB_PASSWORD" --project GdotChat.Api
dotnet user-secrets set "Minio:AccessKey" "YOUR_MINIO_ACCESS_KEY" --project GdotChat.Api
dotnet user-secrets set "Minio:SecretKey" "YOUR_MINIO_SECRET_KEY" --project GdotChat.Api
dotnet user-secrets set "Jwt:SigningKey" "paste-a-long-random-secret-at-least-32-chars" --project GdotChat.Api
```

Docker / compose: set the same variables on the API service. Compose may still define local-only defaults for the Postgres/object-storage *containers* — change those for any shared or exposed environment.

Startup **fails fast** if:

- `ConnectionStrings:Default` is missing or has an empty `Password` (except Testing)
- `Minio:AccessKey` / `Minio:SecretKey` are missing (except Testing, which uses in-memory attachment storage)
- `Jwt:SigningKey` is set but shorter than 32 characters (any environment)
- `Jwt:SigningKey` is missing outside Development/Testing (Staging, Production)
- `Jwt:SigningKey` is missing in Development while any bind address is not loopback (`0.0.0.0`, a LAN IP, `*`)
- `Cors:AllowedOrigins` contains `*` outside Development

**JWT signing key (SEC-02).** There is no hard-coded key in the repo. Order of precedence:

1. `Jwt:SigningKey` from env `Jwt__SigningKey` / user-secrets / config (≥ 32 chars) — used in every environment.
2. Development only, and only when every bind address is loopback (`localhost`, `127.0.0.1`, `::1`): a random
   64-byte key generated on first run and kept per machine in `<LocalApplicationData>/gdot-chat/dev-jwt-signing-key`
   (macOS: `~/Library/Application Support/gdot-chat/`, Linux: `~/.local/share/gdot-chat/`, Windows:
   `%LOCALAPPDATA%\gdot-chat\`), file mode 0600, outside the repo. Override the path with
   `Jwt:DevelopmentKeyFile`. Delete the file to rotate (all sessions end).
3. Testing: random in-process key.
4. Otherwise the API refuses to start.

The default `GdotChat.Api` launch profile binds `0.0.0.0` (LAN), so it needs an explicit key:
`dotnet user-secrets set "Jwt:SigningKey" "$(openssl rand -base64 64)" --project GdotChat.Api`.
The startup log line `JWT signing key source: …` says which source was used (never the key).

### Staging profile (tunnel / phone over the internet)

`dotnet run --project GdotChat.Api --launch-profile GdotChat.Api.Staging`

- `ASPNETCORE_ENVIRONMENT=Staging`, binds `http://127.0.0.1:5066` only — point the tunnel at that address.
- Loads this machine's user-secrets (`Gdot__LoadUserSecrets=true`); a real `Jwt:SigningKey` is required.
- Swagger is off. CORS is off unless `Cors:AllowedOrigins` lists origins (the native app does not need CORS).
- Applies EF migrations on start (`Database:MigrateOnStartup`, `appsettings.Staging.json`).

SignalR WebSocket clients still send the JWT as `?access_token=` (browser/RN limitation). The server accepts that query value **only** on `/hubs/*`, moves it into `HttpContext.Items`, and strips it from the query string before request logging so the token is not written to access logs. Prefer `accessTokenFactory` on the client (already used) so LongPolling/SSE can use the Authorization header when the transport allows it.

## Rate limits

Configurable under `RateLimits` in config / env (`RateLimits__AuthRefreshPermitLimit`, etc.). Integration tests set high limits by default; dedicated rate-limit tests override them.

The limiter runs after authentication (BUG-02): per-device policies (`messages-send`, `groups-*`, `session-reset`, `attachments-*`) are partitioned by user id + `device_id`, `users-search` by user id, and the anonymous auth endpoints (`register`, `login`, `refresh`, `device-link`) by client IP.

## Quick start

```powershell
cd server
copy .env.example .env   # first time: set POSTGRES_PASSWORD, MINIO_ROOT_USER, MINIO_ROOT_PASSWORD (no defaults)
docker compose up -d
# Set ConnectionStrings__Default (same Postgres password), Minio__* (= MINIO_ROOT_*), Jwt__SigningKey (see above)
dotnet ef database update -p GdotChat.Infrastructure -s GdotChat.Api
dotnet run --project GdotChat.Api
```

- Swagger: https://localhost:5067/swagger
- REST base: `https://localhost:5067/v1`
- SignalR hub: `https://localhost:5067/hubs/messages`

The default (Development) profile binds to `0.0.0.0` so it is reachable on your LAN IP (e.g. `http://192.168.x.x:5066/swagger`); that requires a configured `Jwt:SigningKey` (see above). Do not expose this profile through a public tunnel — use the Staging profile. Restart the server after changing `launchSettings.json`.

PostgreSQL is exposed on **port 5433** (avoids conflict with a local Postgres on 5432).

The object store is **RustFS** (`rustfs/rustfs:1.1.0`), an S3-compatible replacement for MinIO. The Compose service is still named `minio`, and the environment variables (`MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD`) and configuration keys (`Minio:*`) keep their old names. It is bound to **127.0.0.1:9000** (S3 API) and **127.0.0.1:9001** (console). Mobile clients never talk to it directly. The API reads:

| Key | Purpose |
|-----|---------|
| `Minio:Endpoint` | `127.0.0.1:9000` |
| `Minio:AccessKey` / `Minio:SecretKey` | from env / user-secrets only |
| `Minio:Bucket` | `gdot-attachments` |
| `Minio:UseServerSideEncryption` | `false` locally; enable with KMS in production |
| `Attachments:MaxSizeBytes` | default 1 GiB (1073741824 bytes) |
| `Federation:MaxAttachmentProxyBytes` | default 1 GiB (1073741824 bytes); federated attachment proxy cap, streamed with a ~64 KB pooled buffer |
| `Attachments:ChunkSizeBytes` | default 4 MiB |
| `Attachments:TtlDays` | default 7 |

Do not expose the object-storage ports on `0.0.0.0`.

## Phase 1 identity settings

| Key | Notes |
|-----|-------|
| `Kt:SigningKey` | base64 32-byte Ed25519 seed, env `Kt__SigningKey` or user-secrets. Required outside Development/Testing. The public key is logged at startup; build the app with it as `EXPO_PUBLIC_KT_PUBLIC_KEY` (release builds refuse to start without it). |
| `Client:MinVersion` | default `0.4.0`, which is also the floor: the server refuses to start (`InvalidOperationException`) if the value is malformed or below `0.4.0`. Requests to `/v1/*` (except `/v1/updates/*`, `/v1/server/info`, `/v1/s2s/*`, `/v1/federation/info`) and to the SignalR hubs `/hubs/*` (negotiate and WebSocket upgrades) without a valid `X-Gdot-Client` (hubs also accept `?client_version=`) or below this get 426 `{ "error": "UPGRADE_REQUIRED", "minVersion": "…" }`. Leave it unset; set it only to override to a higher version for a breaking cutover that forces an app update. |

Passwords and `/auth/register`, `/auth/login` are removed; accounts are MIK accounts only.

**Dev database reset:** migration `DropPasswordAuth` deletes every account that has no MIK (all
pre-Phase-1 password accounts) with their devices, messages and groups. After pulling, run
`dotnet ef database update --project GdotChat.Infrastructure --startup-project GdotChat.Api` (Development migrates on startup by
default; `Database:MigrateOnStartup` overrides), then uninstall the app or clear its data on each test phone and
register again.

## Client configuration

Set the Expo env var (see root `.env.example`) to reach the API from a device or emulator:

| Target | `EXPO_PUBLIC_API_URL` |
|--------|------------------------|
| iOS simulator / desktop | `https://localhost:5067/v1` |
| Android emulator | `http://10.0.2.2:5066/v1` (HTTP) or HTTPS with dev cert |
| Physical device | `https://<LAN-IP>:5067/v1` |

SignalR URL is derived automatically in `lib/config.ts` from the API base URL.

## Integration tests

```powershell
cd server
dotnet test GdotChat.Tests/GdotChat.Tests.csproj
```

Tests use Testcontainers with the local `postgres:18-alpine` image when available. To use an external database instead:

```powershell
$env:GDOT_INTEGRATION_PG = "Host=localhost;Port=5432;Database=gdotchat_test;Username=...;Password=..."
dotnet test GdotChat.Tests/GdotChat.Tests.csproj
```

## Solution layout

- `GdotChat.Api` — controllers, `Program.cs`, middleware
- `GdotChat.Application` — services, DTOs, interfaces
- `GdotChat.Domain` — entities, exceptions
- `GdotChat.Infrastructure` — EF Core, JWT, SignalR, background workers
- `GdotChat.Tests` — integration / E2E-style API tests

## Manual E2E checklist (T1/T2)

1. Start server and PostgreSQL (above).
2. Register user A and user B on two clients.
3. A searches for B, fetches pre-key bundle, sends an encrypted message.
4. B receives `EnvelopeAvailable` on SignalR, pulls `/v1/messages/pending`, decrypts, acks.
5. Confirm in PostgreSQL: `message_envelopes` row is removed after ack; `ciphertext` is opaque bytes only.

## Round 5: Self-Hosted APK Updates & Optional Push

- **Self-hosted APK updates (optional, off by default):** set `Updates__Directory=/path/to/updates` containing `manifest.json` (signed offline via `tools/updates/sign-release.sh`) and `gdot-chat-<versionCode>.apk`. Endpoints `GET /v1/updates/manifest` and `GET /v1/updates/apk/{versionCode}` (as well as `GET /v1/server/info`) are exempted from the `426` minimum-version gate so outdated clients can self-update.
- **Optional FCM wake-up push (off by default — zero outbound calls):** by default the server uses `NoOpPushDispatcher`. To enable optional content-free wake-up ticks, set `Push__FcmEnabled=true` and `Push__FcmServiceAccountPath=/path/outside/repo/firebase-sa.json`. Clients in `Auto` mode use `POST /v1/push/probe` to detect server->Google or phone->Google blocks and automatically fall back to the direct foreground-service WebSocket.

## Multi-Node Scaling (Optional Redis SignalR Backplane)

- **Push tokens (`PERF-04`):** Device push tokens registered via `PUT /v1/devices/me/push-token` are stored in PostgreSQL (`devices.PushToken`, `devices.PushTokenUpdatedAt`), so tokens survive API restarts and are shared across API nodes automatically. Tokens are cleared on logout and device revocation/veto.
- **Single-node default (no Redis required):** By default `SignalR:RedisConnectionString` is empty (`""`), so SignalR runs in-memory with zero Redis dependency.
- **Multi-node horizontal scaling:** Start the optional Redis profile with `docker compose --profile scale up -d` (or point to a managed Redis instance) and set:
  - `SignalR__RedisConnectionString=127.0.0.1:6379` (or your Redis connection string with password/TLS)
  - `SignalR__RedisChannelPrefix=gdotchat` (optional; defaults to `gdotchat`)
  When configured, SignalR hub broadcasts (`EnvelopeAvailable`, `GroupMembershipChanged`, `PreKeysLow`, etc.) and cross-node forced device disconnects on logout/revocation fan out across all API nodes over Redis pub/sub.

### Apple Push Notification service (APNs) — iOS Silent Wake-Ups (`FEAT-04`)

APNs is disabled by default (zero outbound calls). To enable content-free silent background wake-ups for iOS devices, mount your Apple `.p8` AuthKey outside the repository and configure:

```bash
Push__Apns__Enabled=true
Push__Apns__KeyPath=/run/secrets/AuthKey_XXXXXXXXXX.p8
Push__Apns__KeyId=XXXXXXXXXX
Push__Apns__TeamId=YYYYYYYYYY
Push__Apns__BundleId=com.gdotchat.app
Push__Apns__UseSandbox=false # set true for Xcode debug/sandbox builds
```

Devices register their platform via `PUT /v1/devices/me/push-token` (`{ "token": "...", "platform": "apns" }`; omitting `platform` defaults to `"fcm"`). Payloads are strictly content-free (`{"aps":{"content-available":1},"type":"gdot_wake"}`) over HTTP/2 with a 45-minute cached ES256 provider JWT.

## S2S Federation Mesh Relay (D-04)

Opt-in relay routing between federated servers. Endpoints (behind `S2SAuthFilter`): `POST /v1/s2s/routes`, `POST /v1/s2s/relay`, `POST /v1/s2s/relay/receipt`. Config section `Federation:Relay` (`Federation__Relay__Enabled`, off by default) in `GdotChat.Application/Options/FederationOptions.cs`. Migration `20261223054133_AddFederationMeshRelay`. Full documentation: [docs/FEDERATION.md](../docs/FEDERATION.md).

## Profile Photos & Private Online Status

- **Profile photos:** encrypted profile photo blobs are stored in object storage; the server keeps only ciphertext, the owner, size, and the SHA-256 hash of a client download token. Migrations: `AddProfilePhotos`, `AddProfilePhotoDownloadTokenHash`. Downloads use `GET /v1/profile-photos/{blobId}/anonymous` with `X-Gdot-Download-Token`.
- **Private online status (PIR):** endpoints under `/v1/status/*` require a full session token. The API forwards PIR work to a separate Rust sidecar in `pir/`. Settings (`PirStatus` section): `PirStatus:Enabled` (default `true`), `PirStatus:SocketPath` (Unix socket shared with the sidecar), and `PirStatus:BaseUrl` (default `http://127.0.0.1:9105`, used for local development when no socket is set). Migration: `AddPirSlotAssignments`. The sidecar's own Compose file is `pir/deploy/docker-compose.pir.yml` (`network_mode: none`, Unix socket only). Security notes: [pir/docs/SECURITY_AND_AUDIT_NOTES.md](../pir/docs/SECURITY_AND_AUDIT_NOTES.md).
- PIR hides which contact's status is being checked. It does not hide the requesting device's IP address from the server.
