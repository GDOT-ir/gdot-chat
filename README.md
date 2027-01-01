# GDOT Chat

GDOT Chat (`v0.4.0`, app id `com.gdotchat.app`) is a self-hosted, end-to-end encrypted messenger for Android and iOS, with a .NET 11 server. It is designed to keep working on private intranets, across separately run servers, and even with no server at all (phone-to-phone mesh).

## Key capabilities

- **Signal end-to-end encryption** — official Rust `libsignal` (PQXDH + Double Ratchet) for 1:1 chats, **Sender Keys** for groups, and **Sealed Sender** so the server does not learn who sent a message. See [docs/PROTOCOL.md](docs/PROTOCOL.md) and [docs/LIBSIGNAL.md](docs/LIBSIGNAL.md).
- **Encrypted local storage** — messages live in a SQLCipher database whose key is protected by a native, hardware-backed key vault (`modules/gdot-hardware-keys`).
- **Encrypted media** — chunked `.genc` attachments with metadata stripping. See [docs/e2ee-media.md](docs/e2ee-media.md).
- **Phone-to-phone offline mesh** — nearby phones exchange encrypted messages when the server is unreachable. See [docs/MESH.md](docs/MESH.md).
- **Server-to-server federation** — users on different GDOT servers can talk (`username@server-domain`), plus an opt-in **destination-encrypted mesh relay** (Option A+) that routes around dead or blocked servers. See [docs/FEDERATION.md](docs/FEDERATION.md).
- **Two Android flavors** — `intranet` (direct APK with a signed self-updater, per-ABI APKs) and `play` (Google Play bundle, no self-update). See [docs/INTRANET_BUILD.md](docs/INTRANET_BUILD.md).
- **iOS parity** — Swift ports of the native modules (libsignal, key vault, TLS pinning). See [docs/IOS_ANDROID_PARITY.md](docs/IOS_ANDROID_PARITY.md).
- **Profile photos and private online status** — profile photos are end-to-end encrypted and shared only with the people you choose. Online status is set to "Nobody" by default; when shared with contacts, they look it up with private information retrieval (PIR), so the server does not learn which contact is being checked. The server still sees IP addresses.
- **68 languages** — English, Persian, and 66 more languages, with per-language calendar and digit preferences.
- **Anonymous downloads** — encrypted attachment chunks and profile photos can be downloaded with a download token instead of the account login. This does not hide the downloader's IP address.

## Repository layout

| Path | What it contains |
| --- | --- |
| `app/` | Expo Router screens (file-based routing) |
| `components/` | Reusable React Native UI components |
| `lib/` | Client logic: crypto, database, media, mesh, federation, updates |
| `stores/` | Zustand state stores ([stores/README.md](stores/README.md)) |
| `modules/` | Native Expo modules (`gdot-libsignal`, `gdot-hardware-keys`, `gdot-tls-pinning`, `gdot-mesh`, `gdot-encrypted-media`, `gdot-apk-updater`, `gdot-background-sync`, `gdot-pir`) |
| `server/` | .NET 11 (ASP.NET Core) API, background workers, EF Core migrations, tests ([server/README.md](server/README.md)) |
| `pir/` | Rust private-information-retrieval (PIR) sidecar for private online status, run next to the server ([pir/docs/SECURITY_AND_AUDIT_NOTES.md](pir/docs/SECURITY_AND_AUDIT_NOTES.md)) |
| `locales/`, `assets/locales/` | Translation sources for 66 languages and the compressed language packs built from them ([locales/sources/README.md](locales/sources/README.md)) |
| `patches/` | `patch-package` patches applied automatically by `npm install` |
| `deploy/` | Production Docker Compose, Caddyfile, backup scripts, Prometheus/Grafana config |
| `docs/` | Architecture, protocol, security and operations documentation |
| `e2e/` | Detox end-to-end tests ([e2e/README.md](e2e/README.md)) |
| `scripts/` | Dev and CI helper scripts (security gate, Android ABI check) |
| `tools/` | Build tooling and the private CA ([tools/ca/README.md](tools/ca/README.md)) |

## Local quickstart

Prerequisites: Node.js LTS, .NET 11 SDK, Docker, and Android Studio and/or Xcode. Expo Go is **not** supported because the app uses native modules.

1. **Server** — follow [server/README.md](server/README.md): start PostgreSQL and the RustFS object store (the Compose service is still named `minio`) with Docker, set the secrets it lists (via environment variables or `dotnet user-secrets`, never committed), and run the API.
2. **Client**
   ```bash
   npm install
   cp .env.example .env      # then set EXPO_PUBLIC_API_URL, e.g. http://127.0.0.1:5066/v1
   npm run android           # intranet debug build (or: npm run android:play, npm run ios)
   ```

For a full beginner walkthrough, see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Verification & security commands

```bash
npm run security:check                                     # CI security gate (see docs/SECURITY_CI.md)
npx vitest run                                             # client unit/integration tests
npm run test:ui                                            # Jest UI tests
dotnet test server/GdotChat.Tests/GdotChat.Tests.csproj    # server tests
npx tsc --noEmit                                           # type check
npx eslint . --quiet                                       # lint
npm run check:android-abis                                 # verify all 4 Android ABIs are supported
npm run perf:check                                         # performance guards and size budgets (see docs/PERF_CI.md)
node scripts/check-android-16kb.mjs --apk <path-to.apk>    # verify 16 KB native library alignment
node scripts/build-locale-packs.mjs --check                # verify compressed language packs are up to date
npm run test:e2e:run                                       # Detox Android E2E suites (see e2e/README.md)
```

## Documentation index

| Document | Topic |
| --- | --- |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | Wire protocol, REST/SignalR API, local storage |
| [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) | Threat model, mitigations, residual risks |
| [docs/LIBSIGNAL.md](docs/LIBSIGNAL.md) | Native libsignal integration, vendoring, licensing |
| [docs/e2ee-media.md](docs/e2ee-media.md) | Encrypted media design |
| [docs/E2EE_MEDIA_ARCHITECTURE_AUDIT.md](docs/E2EE_MEDIA_ARCHITECTURE_AUDIT.md) | Historical pre-implementation media audit |
| [docs/FEDERATION.md](docs/FEDERATION.md) | Server-to-server federation and mesh relay |
| [docs/MESH.md](docs/MESH.md) | Phone-to-phone offline mesh |
| [docs/KT_WITNESSES.md](docs/KT_WITNESSES.md) | Key transparency witnesses |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Full deployment guide |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Production operations, backups, monitoring |
| [docs/INTRANET_BUILD.md](docs/INTRANET_BUILD.md) | Signed Android release builds (intranet/play) |
| [docs/IOS_ANDROID_PARITY.md](docs/IOS_ANDROID_PARITY.md) | iOS vs Android native parity |
| [docs/SECURITY_CI.md](docs/SECURITY_CI.md) | Automated CI security gate |
| [server/README.md](server/README.md) | Server setup and configuration |
| [e2e/README.md](e2e/README.md) | End-to-end tests |
| [tools/ca/README.md](tools/ca/README.md) | Private certificate authority |
| [stores/README.md](stores/README.md) | Client state stores |
| [CHANGELOG.md](CHANGELOG.md) | Changes in this release |
| [docs/PERF_CI.md](docs/PERF_CI.md) | Performance guards and size budgets |
| [locales/sources/README.md](locales/sources/README.md) | Translation sources and language packs |
| [pir/docs/SECURITY_AND_AUDIT_NOTES.md](pir/docs/SECURITY_AND_AUDIT_NOTES.md) | Private online status (PIR) security notes |

## Contributing & AI Agent Guides

- **Human contributors:** [CONTRIBUTING.md](CONTRIBUTING.md)
- **AI coding agents:** [AGENTS.md](AGENTS.md) (universal) and [CLAUDE.md](CLAUDE.md) (Claude Code), plus path-scoped Cursor rules in [.cursor/rules/gdot-core.mdc](.cursor/rules/gdot-core.mdc)
- **Scoped subsystem guides:**
  - Backend (`.NET 11`): [server/AGENTS.md](server/AGENTS.md)
  - Crypto, SQLCipher DB, sync & media: [lib/AGENTS.md](lib/AGENTS.md)
  - Screens & UI: [app/AGENTS.md](app/AGENTS.md)
  - Native Android/iOS modules & plugins: [modules/AGENTS.md](modules/AGENTS.md)
  - Production deployment & ops: [deploy/AGENTS.md](deploy/AGENTS.md)

## License

GDOT Chat links Signal's `libsignal` (AGPL-3.0-only). See [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
