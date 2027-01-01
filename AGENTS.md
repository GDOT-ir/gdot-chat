# AGENTS.md — GDOT Chat

Universal instructions for AI coding agents (Cursor, Codex, OpenCode, Claude Code, etc.) working in this repository.

## Project snapshot

- **App:** GDOT Chat `v0.4.0` (`com.gdotchat.app`)
- **Client:** Expo / React Native + TypeScript (`app/`, `components/`, `lib/`, `stores/`), encrypted local SQLCipher database, native Signal `libsignal` bindings.
- **Native modules & plugins:** Expo Modules in `modules/` (Kotlin/Java + Swift/Obj-C) and Expo config plugins in `plugins/`.
- **Backend:** `.NET 11` Clean Architecture server in `server/` (ASP.NET Core, EF Core + PostgreSQL, SignalR, RustFS object storage (the Compose service and the `Minio:*` settings keep the old MinIO names), optional Redis backplane, S2S federation + mesh relay).
- **Deployment:** Production Docker Compose, Caddy auto-TLS, backups, and observability in `deploy/`.

## Subsystem guides (read before editing that area)

| Area | Scoped guide | Key docs |
| --- | --- | --- |
| `.NET 11` backend (`server/`) | [server/AGENTS.md](server/AGENTS.md) | [server/README.md](server/README.md), [docs/FEDERATION.md](docs/FEDERATION.md) |
| Crypto, DB, sync, media (`lib/`, `stores/`) | [lib/AGENTS.md](lib/AGENTS.md) | [docs/PROTOCOL.md](docs/PROTOCOL.md), [docs/LIBSIGNAL.md](docs/LIBSIGNAL.md), [docs/e2ee-media.md](docs/e2ee-media.md) |
| Screens & UI (`app/`, `components/`) | [app/AGENTS.md](app/AGENTS.md) | [stores/README.md](stores/README.md) |
| Native Android/iOS (`modules/`, `plugins/`) | [modules/AGENTS.md](modules/AGENTS.md) | [docs/IOS_ANDROID_PARITY.md](docs/IOS_ANDROID_PARITY.md), [docs/INTRANET_BUILD.md](docs/INTRANET_BUILD.md) |
| Production ops & deploy (`deploy/`) | [deploy/AGENTS.md](deploy/AGENTS.md) | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md), [docs/OPERATIONS.md](docs/OPERATIONS.md) |

Human contributor workflow: [CONTRIBUTING.md](CONTRIBUTING.md). Security architecture: [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) and [docs/SECURITY_CI.md](docs/SECURITY_CI.md).

## Non-negotiable invariants

1. **Secrets & local env:** Never read, print, log, or commit `.env`, `.env.*`, keystores (`*.keystore`, `*.jks`, `*.pfx`, `*.p12`), private keys (`*.key`, `*.pem`), or `.gdot-release-signing.properties`. Only `*.example` templates are safe to inspect or commit.
2. **E2EE & local storage boundaries:**
   - All 1:1 and group messaging uses native `libsignal` (PQXDH / Double Ratchet, Sealed Sender, Sender Keys). Never weaken E2EE or reintroduce plaintext fallbacks.
   - SQLCipher (`lib/db/`) is the single source of truth for persisted client state. Do not duplicate message or key state into unencrypted storage.
   - Never retain PINs or DB encryption keys as JS strings; use the native DB-key vault and zeroizable `Uint8Array` buffers (see [lib/AGENTS.md](lib/AGENTS.md)).
3. **UI theming & room parity:**
   - Never hardcode `#hex`, `rgb()`, or `rgba()` colors in `app/` or `components/`. Always consume tokens from `useColors()` (enforced by `__tests__/ui/theme-cleanup.test.tsx`).
   - Keep 1:1 (`app/ChatRoom.tsx`) and group (`app/GroupRoom.tsx`) UX, security banners, and delivery semantics in parity.
4. **Server auth boundaries:**
   - Every authenticated controller/action must enforce `[RequireActiveDevice]`; public endpoints must have an intentional `[AllowAnonymous]` justification audited by `dotnet-controller-auth-audit`.
   - Every S2S federation endpoint (`/v1/s2s/*`) must stay behind `S2SAuthFilter`.
5. **Testing discipline:**
   - Write robust, generic tests that create their own isolated fixture data rather than relying on pre-existing DB rows or environment state.
   - Always run `dotnet test` against `server/GdotChat.Tests/GdotChat.Tests.csproj` — **never** against `server/GdotChat.slnx`.
6. **Git hygiene:** Never `git commit`, `git push`, or modify git stashes without explicit owner permission.

## Finding-to-guard rule

When fixing a bug or closing a `SEC-*` / `PERF-*` finding, **identify its class**:
- If an automated check can catch the class, **add or extend a guard** (ratchet allow-list with tracker IDs and exact caps) so the whole class cannot regress.
- Otherwise, record why in `docs/tracker/guard-registry.json` (`none: <reason>`).
- **Anyone adding, reopening, or closing a `SEC-*` / `PERF-*` tracker item must update `docs/tracker/guard-registry.json`.** Enforced by `lib/security/tracker-guard-field.test.ts` in `npm run security:check`.

Quick guard map (see `docs/SECURITY_CI.md` and `docs/PERF_CI.md` for details):
- **Cross-user / IDOR & S2S spoofing:** `server/GdotChat.Tests/Security/CrossUserAccessMatrixTests.cs`
- **Endpoint auth, rate-limit names, body caps:** `server/GdotChat.Tests/Security/EndpointSecurityGuardsTests.cs`, `WriteEndpointLimitsTests.cs`
- **Account deletion user/device coverage:** `server/GdotChat.Tests/Integration/AccountDeletionCoverageTests.cs`
- **Keychain & AsyncStorage boundaries:** `lib/security/keychain-accessibility.test.ts`, `async-storage-audit.test.ts`
- **Guard registry enforcement:** `lib/security/tracker-guard-field.test.ts` + `docs/tracker/guard-registry.json`
- **Docker pins, Dependabot & CI hardening:** `lib/deploy/docker-image-pins.test.ts`, `dependabot-coverage.test.ts`, `github-workflows-hardening.test.ts`
- **Perf guards:** `EfIndexGuardsTests.cs`, `UnboundedListGuardsTests.cs`, `HotEndpointQueryCountTests.cs`, `lib/perf/{file-size-guard,flatlist-ban,sqlite-query-plans,perf-budget}.test.ts`

## Sibling-sweep rule

When fixing any authorization, validation, crypto, or performance bug, **sweep all sibling paths before closing the fix**:
- **Transport siblings:** direct client API (`Controllers/*`), S2S (`S2SFederationController`), proxy (`FederationProxyController`), and relayed inner dispatch (`DispatchRelayedInnerAsync`).
- **Scope siblings:** 1:1 vs group chats, active vs retired/left members, home server vs participating peer.
- **Storage siblings:** in-memory / SQLite / PostgreSQL stores and every DTO carrying the same shape.

## Security & performance checklist

Before merging a change that introduces any of the following, confirm the matching ratchet guard passes (any new allow-list entry must include a tracker ID or written by-design reason):

- [ ] **New API endpoint?** Auth, rate limit, body cap, and cross-user isolation enforced by `server/GdotChat.Tests/Security/EndpointSecurityGuardsTests.cs`, `WriteEndpointLimitsTests.cs`, `CrossUserAccessMatrixTests.cs`, and `AllowlistReasonVerificationTests.cs`.
- [ ] **New network listener or native transport?** Bounded executors, no raw transport threads, and capped peer registries enforced by `lib/security/native-network-guards.test.ts`.
- [ ] **New outbound HTTP client?** Register via `OutboundHttpClientExtensions.AddSafeOutboundHttpClient` (HTTPS-only, `AllowAutoRedirect=false`, `SsrfGuard`, size cap) and use bounded reads; enforced by `server/GdotChat.Tests/Security/OutboundHttpGuardsTests.cs`.
- [ ] **New regex on untrusted input?** Specify a finite `matchTimeout` or `RegexOptions.NonBacktracking` (and escape literal dots); enforced by `server/GdotChat.Tests/Security/RegexSafetyGuardsTests.cs`.
- [ ] **New crypto use?** Route AES-256-GCM / HKDF / HMAC / SHA-256 through `lib/crypto/fast-crypto.ts` instead of importing `@noble/ciphers` or `@noble/hashes` directly; enforced by `lib/security/noble-crypto-guard.test.ts`.
- [ ] **New UI that differs between 1:1 and group?** Keep `ChatRoom.tsx` / `GroupRoom.tsx` (and `ChatInfo.tsx` / `GroupInfo.tsx` when added) in parity or document a reviewed reason; enforced by `lib/security/room-component-parity.test.ts` and `__tests__/ui/chat-room-parity.test.tsx`.
- [ ] **Fixed an authz, validation, crypto, or perf bug?** Swept all sibling endpoints/paths (direct API, S2S, proxy, relayed `DispatchRelayedInnerAsync`, 1:1 vs group, and all store implementations) per the Sibling-sweep rule above; enforced by `lib/security/process-docs-checklist.test.ts`.
- [ ] **New media/image rendering?** Use `expo-image` with `cachePolicy="memory"` or `"none"` (never plain `react-native` `Image`) for message media/decrypted content; enforced by `lib/perf/decrypted-image-cache-guard.test.ts`.
- [ ] **New CI workflow step?** Pin third-party actions to 40-char SHAs, avoid un-gated `continue-on-error: true` on security steps, and keep `npm audit` gating at `high+`; enforced by `lib/deploy/github-workflows-hardening.test.ts` and `lib/security/ci-strictness-guards.test.ts`.

## Required verification before finishing

Run the checks relevant to your changes (and always run `npm run security:check` for any non-trivial change):

```bash
npm run security:check                                     # CI security gate (static + Vitest + .NET security suites)
npx vitest run                                             # client unit & integration tests
npm run test:ui                                            # Jest UI & theme/parity tests
dotnet test server/GdotChat.Tests/GdotChat.Tests.csproj    # full .NET server test suite
npx tsc --noEmit                                           # TypeScript type check
npx eslint . --quiet                                       # ESLint
npm run check:android-abis                                 # verify 4-ABI Android native support (native/build changes)
npm run perf:check                                         # performance guards and size budgets
node scripts/check-android-16kb.mjs --apk <path-to.apk>    # 16 KB native library alignment (Android release builds)
node scripts/build-locale-packs.mjs --check                # language packs match locales/sources
```

## Translations, environment variables & patches

- **Translations:** user-visible text goes through `t()` from `lib/i18n`. English and Persian live in `locales/`; the other 66 languages live in `locales/sources/<code>/` and are compiled into `assets/locales/*.json.gz` (see [locales/sources/README.md](locales/sources/README.md)). After changing sources, rebuild the packs with `node scripts/build-locale-packs.mjs`.
- **Environment variables:** read Expo public variables as literal `process.env.EXPO_PUBLIC_*` expressions. Dynamic reads such as `process.env[name]` are not inlined into release builds; a static guard enforces this.
- **Patches:** dependency fixes live in `patches/` and are applied by `patch-package` on `npm install`. Name each patch after the installed package version.
