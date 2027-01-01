# server/AGENTS.md — .NET 11 Backend

Read [../AGENTS.md](../AGENTS.md) first. This guide covers backend-specific architecture, security invariants, and commands under `server/`.

## Clean Architecture layout

- `GdotChat.Domain/` — Entities, value objects, domain primitives (zero infrastructure dependencies).
- `GdotChat.Application/` — Interfaces, DTOs, options, use-case services.
- `GdotChat.Infrastructure/` — EF Core `AppDbContext`, migrations (`Persistence/Migrations/`), object storage (RustFS, accessed through the S3 client; config keys keep the `Minio:*` names)/Redis/S2S clients, the PIR sidecar client for private online status, background workers, and SignalR hubs (`Hubs/MessageRelayHub.cs`, `Hubs/NotifyHub.cs`).
- `GdotChat.Api/` — Controllers, middleware, `Authorization/RequireActiveDeviceAttribute.cs`, `Security/S2SAuthFilter.cs`, rate limiters, DI wiring.
- `GdotChat.Tests/` — xUnit unit and integration tests.

## Non-negotiable backend invariants

1. **Controller & hub authorization:**
   - Authenticated user endpoints must enforce `[RequireActiveDevice]` ([GdotChat.Api/Authorization/RequireActiveDeviceAttribute.cs](GdotChat.Api/Authorization/RequireActiveDeviceAttribute.cs)).
   - Public endpoints must explicitly carry `[AllowAnonymous]` and pass `dotnet-controller-auth-audit` inside `npm run security:check`.
   - All server-to-server endpoints (`/v1/s2s/*`) must stay behind `S2SAuthFilter` ([GdotChat.Api/Security/S2SAuthFilter.cs](GdotChat.Api/Security/S2SAuthFilter.cs)).
   - SignalR `MessageRelayHub` ([GdotChat.Infrastructure/Hubs/MessageRelayHub.cs](GdotChat.Infrastructure/Hubs/MessageRelayHub.cs)) enforces active-device checks and message/frame size caps — never bypass them.
2. **Rate limiting & abuse protection:**
   - Keep per-endpoint and per-peer rate limiters enabled on auth, prekey, media, and S2S endpoints.
3. **EF Core & database hygiene:**
   - Use `.AsNoTracking()` on read-only queries.
   - Use batched deletes/purges in background cleanup workers (never load unbounded expired rows into memory).
   - Every schema change needs an EF Core migration:
     ```bash
     dotnet ef migrations add <MigrationName> \
       --project server/GdotChat.Infrastructure \
       --startup-project server/GdotChat.Api \
       --output-dir Persistence/Migrations
     ```
4. **D-04 S2S mesh relay invariants** (see [../docs/FEDERATION.md](../docs/FEDERATION.md)):
   - `RelayOuterEnvelope` must never expose `OriginDomain`, `TargetPath`, recipient IDs, or unpadded plaintext sizes; keep inner envelopes encrypted to the destination's X25519 key and padded to fixed buckets (`2 / 8 / 32 / 128 / 512 KiB`).
   - `Federation:Relay:Enabled` and `AllowRelayTransit` default to `false` (opt-in only).
   - Preserve `relay_seen_entries` replay deduplication, `VisitedDomains` loop rejection, `MaxHops <= 5`, and signed `RelayReceipt` black-hole circuit breaking.
5. **Anonymous downloads and private online status:**
   - `GET /v1/attachments/{id}/chunks/{index}/anonymous` and `GET /v1/profile-photos/{blobId}/anonymous` are `[AllowAnonymous]` and authorize with the `X-Gdot-Download-Token` capability token. Do not add account authentication to them or log the token.
   - Status endpoints under `/v1/status/*` require a full session token (notify-only tokens get 403) and talk to the Rust PIR sidecar (`PirStatus:Enabled` defaults to `true`; Unix socket, or `http://127.0.0.1:9105` for local development). See [../pir/docs/SECURITY_AND_AUDIT_NOTES.md](../pir/docs/SECURITY_AND_AUDIT_NOTES.md).

## Build & test commands

**Important:** Always target `server/GdotChat.Tests/GdotChat.Tests.csproj`, never `server/GdotChat.slnx`.

```bash
dotnet build server/GdotChat.Api/GdotChat.Api.csproj
dotnet test server/GdotChat.Tests/GdotChat.Tests.csproj
npm run security:check
```

See also: [README.md](README.md), [../docs/PROTOCOL.md](../docs/PROTOCOL.md), [../docs/SECURITY_CI.md](../docs/SECURITY_CI.md).
