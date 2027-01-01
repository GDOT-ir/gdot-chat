# Contributing to GDOT Chat

Welcome! This guide covers local setup, architecture conventions, and the verification checklist required before opening a pull request.

AI coding agents should also read [AGENTS.md](AGENTS.md) and the scoped subsystem `AGENTS.md` guides.

## Prerequisites

- **Node.js** (LTS) and **npm**
- **Expo / React Native** toolchain (Android Studio / SDK for Android; Xcode + CocoaPods on macOS for iOS)
- **.NET 11 SDK** (for `server/`)
- **Docker** (for local PostgreSQL and the RustFS object store via `server/docker-compose.yml`; the object-store service is still named `minio`)

## Local development setup

1. **Install JS dependencies:**
   ```bash
   npm install
   ```
   `npm install` also applies the dependency patches in `patches/` through `patch-package`. Keep each patch named after the installed package version.
2. **Start backend dependencies & API:**
   ```bash
   docker compose -f server/docker-compose.yml up -d
   dotnet run --project server/GdotChat.Api
   ```
   See [server/README.md](server/README.md) for local configuration and environment variables.
3. **Run the mobile client:**
   ```bash
   npm run android:intranet   # Expo Android intranetDebug variant
   npm run android:play       # Expo Android playDebug variant
   npm run ios                # Expo iOS
   ```
   For native `libsignal` verification/builds, see [docs/LIBSIGNAL.md](docs/LIBSIGNAL.md).

## Repository map & subsystem guides

| Directory | Purpose | Guide |
| --- | --- | --- |
| `app/`, `components/` | Expo Router screens and shared UI | [app/AGENTS.md](app/AGENTS.md) |
| `lib/`, `stores/` | Crypto, identity, SQLCipher DB, sync, media, Zustand stores | [lib/AGENTS.md](lib/AGENTS.md), [stores/README.md](stores/README.md) |
| `modules/`, `plugins/` | Native Kotlin/Swift Expo modules and config plugins | [modules/AGENTS.md](modules/AGENTS.md) |
| `server/` | `.NET 11` Clean Architecture backend | [server/AGENTS.md](server/AGENTS.md) |
| `deploy/` | Production Compose, Caddy, backups, observability | [deploy/AGENTS.md](deploy/AGENTS.md) |
| `docs/` | Protocol, threat model, federation, operations, parity docs | [README.md](README.md#documentation-index) |

## Coding standards & key invariants

- **TypeScript:** Keep `npx tsc --noEmit` and `npx eslint . --quiet` clean with zero errors.
- **Theming:** Use `useColors()` tokens in `app/` and `components/`; never add hardcoded `#hex`, `rgb()`, or `rgba()` colors.
- **Room parity:** Changes to chat UX, reactions, attachments, or safety notices in `app/ChatRoom.tsx` must stay in parity with `app/GroupRoom.tsx`.
- **SQLCipher migrations:** Add sequential numbered migrations under `lib/db/migrations/` and register them in `lib/db/migration-runner.ts` with a dedicated `*.sqlite.test.ts` test.
- **EF Core migrations:** Generate migrations in `server/GdotChat.Infrastructure/Persistence/Migrations/` using `dotnet ef migrations add`.
- **E2EE & secrets:** Never commit `.env`, keystores, or private keys; never weaken `libsignal` or metadata stripping; keep client DB keys in the native vault / zeroizable `Uint8Array` buffers.
- **Tests:** Write deterministic, isolated tests that create their own fixture data (unit/API tests plus UI or E2E coverage where applicable).

## Pre-PR verification checklist

Before opening a pull request (see [.github/pull_request_template.md](.github/pull_request_template.md)):

```bash
npm run security:check
npx vitest run
npm run test:ui
dotnet test server/GdotChat.Tests/GdotChat.Tests.csproj
npx tsc --noEmit
npx eslint . --quiet
npm run perf:check
```

If you changed translations, also run:

```bash
node scripts/validate-locale.mjs <localeCode>
node scripts/build-locale-packs.mjs --check
```

If you touched native modules, plugins, or Android build configs, also run:

```bash
npm run check:android-abis
node scripts/check-android-16kb.mjs --apk <path-to.apk>
```

`npm run clean-start` resets the local development environment and, unless you pass `--no-wipe-server`, deletes the local server's Docker volumes (database and object storage). Do not run it against data you need.

## Security vulnerability reporting

Do not open public issues for suspected cryptographic, authentication, or E2EE vulnerabilities. Review [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) and contact the repository maintainers privately with reproduction details and impact assessment.

## License

GDOT Chat links Signal's `libsignal` (AGPL-3.0-only). See [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
