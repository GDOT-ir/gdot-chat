# Automated Security CI/CD & Scanning (`D-08`)

This document describes the automated security checks configured for the **public** `gdot-chat` GitHub repository, how to run the local regression gate, how to enable the optional AI PR security reviewer, and the short GitHub Settings checklist to finish after pushing.

## Overview of Workflows & Configs

| File | Purpose | Runs When |
| --- | --- | --- |
| `.github/workflows/ci.yml` | TypeScript, ESLint, Vitest, Jest UI tests, `.NET` tests, and Server E2E | Push to `main`, PRs, manual |
| `.github/workflows/android.yml` | Fresh Expo prebuild, `assembleIntranetDebug`, ABI check, 16 KB native library alignment check (`node scripts/check-android-16kb.mjs --apk ...`), API 34 emulator smoke test | Push to `main`, PRs, manual |
| `.github/workflows/ios.yml` | Swift smoke tests (`gdot-hardware-keys`, `gdot-tls-pinning`), `LibSignalClient` XCFramework, Simulator build | Push/PR touching iOS/native/lib paths |
| `.github/workflows/security.yml` | `gitleaks`, Semgrep SAST + custom GDOT rules, npm/NuGet CVE audits, Trivy IaC/Docker scan, `npm run security:check` | Push to `main`, PRs, weekly Mon 04:23 UTC, manual |
| `.github/workflows/codeql.yml` | GitHub CodeQL (`javascript-typescript` + `csharp` manual build of `GdotChat.Api.csproj`), `security-extended` queries | Push to `main`, PRs, weekly Mon 03:17 UTC, manual |
| `.github/workflows/ai-security-review.yml` | Optional advisory AI security diff review on PRs touching sensitive paths (uses `pull_request`, never `pull_request_target`) | PRs touching security-sensitive paths |
| `.gitleaks.toml` | Extends default gitleaks rules with GDOT secret rules (private keys, JWT/MinIO/Postgres/keystore/APNs/KT/SealedSender keys) | Used by `secret-scan` job & local `gitleaks` |
| `.semgrep/gdot-security.yml` | Custom high-signal Semgrep invariants (no `dangerouslySetInnerHTML`, `eval`, global `crypto.randomUUID()`, hardcoded `http://`, raw SQL concat, disabled TLS cert validation, `allowBackup="true"`, `NSAllowsArbitraryLoads`, missing `kSecAttrSynchronizable`) | Used by `semgrep` job |
| `.github/dependabot.yml` | Weekly grouped updates for `npm` (`/`), `nuget` (`/server`), `github-actions` (`/`), and Docker (`docker` for `/server/GdotChat.Api` and `/pir/deploy`, `docker-compose` for `/server`, `/deploy`, and `/pir/deploy`, plus `cargo` for `/pir`) | Managed by GitHub Dependabot |
| `.github/pull_request_template.md` | Security, E2EE, API auth, parity, and verification checklist | Every new PR |

## Local Security Regression Gate (`npm run security:check`)

Run the full GDOT security regression gate locally before opening a PR:

```bash
npm run security:check
```

What it checks (in `scripts/security-check.mjs`):

1. **Static repo hygiene & invariants**
   - No `.env` (other than `*.env.example` / `*.env.prod.example`), `.jks`, `.keystore`, `.p12`, `.pfx`, `.pem`, or `.key` files tracked in git.
   - No `android:allowBackup="true"` or `NSAllowsArbitraryLoads` in `plugins/`, `modules/`, or prebuilt `android/app/src/main/AndroidManifest.xml`.
   - `tools/build/libsignal-0.109.3.sha256` manifest format integrity (and full artifact SHA-256 verification via `tools/build/verify-libsignal-hashes.sh` when `modules/gdot-libsignal/android/vendor-m2/` exists).
   - Every `.NET` controller in `server/GdotChat.Api/Controllers/` has class-level `[Authorize]`, is on the documented `[AllowAnonymous]` allowlist (`ServerInfoController`, `WellKnownFederationController`, `UpdatesController`, `TestHooksController`, `S2SFederationController` with `[ServiceFilter(typeof(S2SAuthFilter))]`), or explicitly annotates every HTTP action method.
2. **Targeted Vitest security suite** (TLS pinning, pin rotation, native KEK/DB/auth vault, PIN lockout, LibSignal cutover, Sealed Sender, Sender Keys, outbound audit, iOS permissions plugin, compose secrets, dependency pins, min-version gate, metadata sanitization, push transport, release hardening, CI workflow validation).
3. **Targeted `.NET` security suite** (security headers, forwarded headers/IP partitioning, S2S auth & buffering, SSRF connect callback, federation proxy hardening, KT log/witness/vectors, auth/challenge/refresh/revoke/JWT split-scope, rate limiting, push hardening, sealed sender, secrets config, min-version floor, TLS/server info, updates).

Useful flags:

```bash
node scripts/security-check.mjs --static-only   # fast static checks only
node scripts/security-check.mjs --skip-dotnet   # static + Vitest security suites
node scripts/security-check.mjs --skip-vitest   # static + .NET security suites
node scripts/security-check.mjs --json          # machine-readable JSON output
```

## Ratchet Regression Guards

Automated guards prevent known classes of security regressions from reappearing while existing tracked gaps remain ratcheted in explicit allow-lists **with exact per-tracker-ID caps**. Every guard fails on:
- **any new violation**,
- **any stale allow-list entry** (fixing a bug requires removing its entry), and
- **any allow-list cap mismatch** (adding an entry exceeds the cap; fixing an entry requires lowering the cap).

| Guard | Test File | Allow-List / Rules |
| --- | --- | --- |
| SecureStore `keychainAccessible` (`SEC-34`, `SEC-44`) | `lib/security/keychain-accessibility.test.ts` | `lib/security/keychain-accessibility.allowlist.ts` — TypeScript AST check covering **both** `setItemAsync` and synchronous `setItem` (verified against installed `expo-secure-store` `.d.ts` exports), requiring `WHEN_UNLOCKED_THIS_DEVICE_ONLY` or `WHEN_PASSCODE_SET_THIS_DEVICE_ONLY`. Caps: `SEC-34: 32`, `SEC-44: 5`. |
| AsyncStorage key allow-list & sensitivity (`SEC-32`, `SEC-45`) | `lib/security/async-storage-audit.test.ts` | `lib/security/async-storage-audit.allowlist.ts` — AST check requiring every `AsyncStorage` write to be classified (`non-sensitive`, `encrypted-envelope`, or `sensitive-violation` with tracker ID). Caps: `SEC-45: 2` (`SEC-32` cleared to 0 and removed); classification caps: `encrypted-envelope: 1`, `non-sensitive: 7`, `sensitive-violation: 2`. |
| Allow-list cap ratchet helper | `lib/security/allowlist-caps.test.ts` | `lib/security/allowlist-caps.ts` — shared strict-equality cap checker used across all TypeScript guards. |
| Write endpoint body size & rate limits (`SEC-35`, `SEC-42`, `SEC-43`, `SEC-47`) | `server/GdotChat.Tests/Security/WriteEndpointLimitsTests.cs` | `WriteEndpointLimitsTests.KnownGaps` + `KnownGapCaps` — reflection over all `GdotChat.Api` write actions (`POST`/`PUT`/`PATCH`/`DELETE`) and SignalR hubs. Caps: `SEC-43: 40`, `SEC-47: 3`, `S2S-FILTER-COVERED: 7`, `TEST-ONLY: 5` (`SEC-35` and `SEC-42` cleared to 0 and removed; `S2S-FILTER-COVERED` includes `RelayEnvelopeAsync` and `RetireGroupRouteAsync`). |
| Endpoint values, auth & sensitive GETs (`SEC-33`, `SEC-48`, `SEC-49`) | `server/GdotChat.Tests/Security/EndpointSecurityGuardsTests.cs` | Checks (a) `[RequestSizeLimit]` / `[EnforceBodySizeLimit]` values are `1..2 MiB` plus SEC-47 chunk-upload and S2S/relay defaults; (b) every `[EnableRateLimiting]` policy name exists in real `RateLimiterOptions.PolicyMap` booted via lightweight `WebApplicationFactory<Program>` (no DB/network); (c) every action requires auth (`[Authorize]`, `FallbackPolicy`, or `S2SAuthFilter`) and flags `[AllowAnonymous]` overrides (`PublicEndpointAllowlistCaps`: `PUBLIC-BY-DESIGN: 25`, `S2S-FILTER-COVERED: 11`, `TEST-ONLY: 5`); (d) sensitive GETs require `[EnableRateLimiting]` (`SensitiveGetAllowlistCaps`: `S2S-FILTER-COVERED: 4`; `SEC-48` and `SEC-33` cleared to 0 and removed). Bounded in-process limiter behavior is also checked by `BoundedSecurityRateLimitersTests.cs`. |
| Account deletion user & device table coverage (`SEC-36`, `SEC-46`) | `server/GdotChat.Tests/Integration/AccountDeletionCoverageTests.cs` | Scans every EF Core `*UserId`/`UserId`/User-FK **and** `*DeviceId`/`DeviceId`/Device-FK column (with or without a foreign-key constraint). `DeleteHandledKeys` and `CascadeCoveredKeys` are verified against real PostgreSQL by seeding one row per entity/column and running dual-key step-up `DELETE /v1/accounts/me`. `AllowListCaps`: `SEC-22: 6`, `SEC-46: 1` (`SEC-36` cleared to 0 and removed). |
| Docker image digest pinning (`SEC-37`) | `lib/deploy/docker-image-pins.test.ts` | `lib/deploy/docker-image-pins.allowlist.ts` — requires `@sha256:<64 hex>` on every Dockerfile `FROM`, `# syntax=`, external `COPY --from=`, and compose `image:`. Cap: none (`SEC-37` cleared to 0 and removed; all 14 refs / 19 lines pinned by `@sha256`). |
| Dependabot container & ecosystem coverage (`SEC-37`) | `lib/deploy/dependabot-coverage.test.ts` | Ensures `.github/dependabot.yml` covers every Dockerfile dir under `docker` (`/server/GdotChat.Api`), every Compose dir under `docker-compose` (`/server`, `/deploy` — Dependabot uses `docker-compose`, not `docker`, for Compose files, matching `docker-compose.prod.yml`), plus `npm:/`, `nuget:/server`, and `github-actions:/` on a schedule. |

### Cross-User Access Matrix (IDOR) & Tracker Guard Registry (Dec 25, 2026)

| Guard | Test File | Allow-List / Rules |
| --- | --- | --- |
| Cross-user access matrix (IDOR) & S2S anti-spoofing (`SEC-53`, `SEC-54`, `SEC-55`, `SEC-56`) | `server/GdotChat.Tests/Security/CrossUserAccessMatrixTests.cs` | Reflection over all `GdotChat.Api` actions with route, param, or `[FromBody]` (including nested DTO list items) resource IDs (67 actions mapped in `AccessMap`). Runs real-PostgreSQL scenarios as user B, non-member, pending own device, and anonymous, plus `PublicByDesign` field checks and S2S origin/group spoofing checks. Ratcheted `KnownLeaks` caps: `SEC-53: 1`, `SEC-54: 1`, `SEC-55: 1`; `SkippedActionCaps`: `CROSS-USER-SKIP: 1`. |
| Tracker guard registry (`SEC-57`) | `lib/security/tracker-guard-field.test.ts` | Reads `docs/tracker/guard-registry.json`. Fails if any `SEC-*` / `PERF-*` item marked `Done` lacks a valid guard value (`guard: <file>`, `none: <reason>`, or `n/a`), if a `Done` item stays `planned`, or if any `guard:` file path does not exist in the repo. |

#### Finding-to-Guard Rule

Whenever you fix a bug or audit a finding, identify its **class**:
1. If an automated check can catch that class, add or extend a ratchet guard (allow-list with tracker IDs and exact caps).
2. Otherwise record why in `docs/tracker/guard-registry.json` as `none: <reason>`.
3. **Whenever you add, reopen, or close a `SEC-*` / `PERF-*` item in the tracker, update `docs/tracker/guard-registry.json`.** `npm run security:check` enforces the registry.

### CI & CodeQL Status

- `.github/workflows/security.yml` runs `npm run security:check` in the `gdot-security-gate` job on `push` to `main`, `pull_request`, weekly cron (`23 4 * * 1`), and `workflow_dispatch` with `permissions: { contents: read }`. Integration tests in `security:check` (`AccountDeletionCoverageTests`) spin up `postgres:18-alpine` via Testcontainers (Docker is preinstalled on `ubuntu-latest`); no Redis service is required.
- `.github/workflows/codeql.yml` analyzes `javascript-typescript` (`build-mode: none`) and `csharp` (`build-mode: manual`, building `server/GdotChat.Api/GdotChat.Api.csproj`) with `queries: security-extended`, SHA-pinned actions, and least-privilege permissions (`actions: read`, `contents: read`, `security-events: write`). Manual build mode is used for C#/.NET 11 so analysis matches the exact configured SDK and transitive project graph.

## Baseline Dependency Audit Status (December 2026)

- **`.NET` NuGet (`server/GdotChat.*.csproj`):** **0 vulnerable packages** across all four projects (`GdotChat.Api`, `GdotChat.Application`, `GdotChat.Infrastructure`, `GdotChat.Domain`). CI fails hard on any vulnerable package. *(Note: the workflow queries each `.csproj` individually because `dotnet list <solution>.slnx package --vulnerable` throws an XML error in .NET SDK 8.0.428.)*
- **`npm audit --omit=dev`:** Post-Expo-SDK-58 baseline reports **39 transitive advisories (24 moderate, 15 high, 0 critical)** (down from 21 high on Expo SDK 54; zero critical). CI therefore:
  - **Fails hard** on any **critical** production vulnerability.
  - **Reports a summary + warning** for the existing high/moderate baseline without blocking unrelated PRs.
  - Once the Expo SDK upgrade is scheduled, switch `dependency-audit` in `.github/workflows/security.yml` to fail on `high` as well.

## Optional AI PR Security Reviewer

`.github/workflows/ai-security-review.yml` runs `scripts/ai-pr-security-review.mjs` when a PR touches security-sensitive paths (`server/**`, `lib/crypto/**`, `lib/session/**`, `lib/servers/**`, `lib/identity/**`, `modules/**`, `plugins/**`, `deploy/**`, `.github/workflows/**`, etc.).

Safety properties:
- Uses **`pull_request`** (never `pull_request_target`) and checks `github.event.pull_request.head.repo.full_name == github.repository` so fork PRs cannot access secrets.
- Skips lockfiles/generated assets and caps diffs at 48,000 characters.
- Updates a single sticky comment (`<!-- gdot-ai-security-review -->`) instead of spamming PRs.
- **Gracefully no-ops (exit 0)** if no provider is configured.

### Option A: GitHub Models (no external API key)
In **Settings → Secrets and variables → Actions → Variables**:
- Set `AI_SECURITY_REVIEW_USE_GITHUB_MODELS` = `true`
- *(Optional)* Set `AI_SECURITY_REVIEW_MODEL` = `gpt-4o-mini` (or another supported model).

### Option B: Custom OpenAI-Compatible Provider (OpenAI, xAI/Grok, OpenRouter)
In **Settings → Secrets and variables → Actions**:
- **Secret:** `AI_SECURITY_REVIEW_API_KEY`
- **Variable:** `AI_SECURITY_REVIEW_BASE_URL` (e.g., `https://api.openai.com/v1`, `https://api.x.ai/v1`, or `https://openrouter.ai/api/v1`)
- **Variable:** `AI_SECURITY_REVIEW_MODEL` (e.g., `gpt-4o-mini` or your preferred model)

## 2-Minute GitHub Settings Checklist (After Pushing)

1. **Settings → Code security and analysis** *(free for public repos)*:
   - Enable **Dependabot alerts**
   - Enable **Dependabot security updates**
   - Enable **Secret scanning**
   - Enable **Secret scanning push protection**
2. **Settings → Branches → Branch protection rule for `main`** (or Rulesets):
   - Enable **Require a pull request before merging**
   - Enable **Require status checks to pass before merging**, selecting:
     - `Client checks (tsc, lint, vitest, jest)`
     - `Server tests (dotnet)`
     - `Secret scanning (gitleaks)`
     - `SAST (Semgrep)`
     - `GDOT custom security regression gate`
     - `Container & IaC scan (Trivy)`
     - `CodeQL (javascript-typescript)` & `CodeQL (csharp)`
   - Enable **Require conversation resolution before merging**
3. *(Optional)* Configure the AI PR security reviewer variables/secret above.

## Known Review Notes

- `server/GdotChat.Application/Transparency/KtService.cs:56` calls `ExecuteSqlRawAsync($"SELECT pg_advisory_xact_lock({AppendLockKey})")` where `AppendLockKey` is a compile-time `const long`. The custom Semgrep rule `gdot-dotnet-raw-sql-interpolation` flags it as `WARNING` (informational) while `gdot-dotnet-unsafe-sql-concat` enforces `ERROR` on string concatenation.

## SEC-23: Transitive `npm audit` Advisories (2026-12-24)

`docs/SECURITY.md` does not exist, so the SEC-23 record lives here next to the dependency-audit baseline.

### Before / after

| Scan | Before (2026-12-24) | After (2026-12-24) |
| --- | --- | --- |
| `npm audit --omit=dev` | 27 total: 0 critical, **2 high**, 25 moderate | 17 total: 0 critical, **0 high**, 17 moderate |
| `npm audit` (incl. dev) | 46 total: 0 critical, **9 high**, 37 moderate | 22 total: 0 critical, **0 high**, 22 moderate |

No major versions of `expo`, `react-native`, `react-native-svg`, `jest-expo`, `detox`, or `@signalapp/libsignal-client` were changed, and `npm audit fix --force` was not used.

### Overrides and pins added (`package.json`)

The existing `decode-uri-component` and `@expo/metro-config.postcss` overrides are unchanged.

| Override / pin | Installed before -> after | Why | Remove when |
| --- | --- | --- | --- |
| `terser: ^5.51.3` | 5.51.2 -> 5.51.4 | GHSA-6jpm-p5cq-9q44 (sourcemap `sourcesContent` leak), Metro/Vite minifier | Metro / Vite depend on `terser >= 5.51.3` |
| `uuid: ^13.0.1` | 13.0.0 -> 13.0.2 | GHSA-w5hq-g745-h8pq (missing buffer bounds check), via `@signalapp/types` | `@signalapp/types` depends on `uuid >= 13.0.1` |
| `semver@6: 6.3.2` | 6.3.1 -> 6.3.2 | GHSA-rfgr-cjwv-66j6 (ReDoS in range parsing), Babel / ESLint plugins | Those parents depend on `semver >= 6.3.2` |
| `semver@7: ^7.8.6` | 7.7.4 / 7.8.5 -> 7.8.6 | GHSA-rfgr-cjwv-66j6, React Native / libsignal / ESLint tooling | Those parents depend on `semver >= 7.8.6` |
| `zod: $zod` + direct `zod` raised `^4.4.3` -> `^4.6.6` | nested `@signalapp/types` copy 4.3.6 -> 4.6.7 (deduped) | GHSA-mrhx-c7xc-m3w5 (memory exhaustion), **high**, dev-only. npm rejects a plain `zod` override that differs from the direct dependency spec, so the direct range was raised and the override points at it with `$zod` | `@signalapp/types` depends on `zod >= 4.6.6` |
| `minimatch@^10.2.6: ^11.0.8`, `minimatch@^10.2.2: ^11.0.8`, `test-exclude@7.minimatch: ^11.0.8` | minimatch 9.0.9 / 10.2.6 -> 11.0.22 | GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4. No patched 9.x/10.x exists. minimatch 3.x (ESLint) and 5.x (Detox) are not affected and are left alone | Jest / `@expo/fingerprint` / typescript-eslint move to minimatch >= 11.0.8 |
| `test-exclude@7.glob: ^14.0.6` | glob 10.5.0 -> 14.0.9 for most copies | Glob advisories GHSA-3g3m-2fjr-6pw4, GHSA-qxr8-q827-836c | `test-exclude` depends on `glob >= 14.0.6` |
| `glob@^13.0.6: ^14.0.6` | top-level glob 10.5.0 -> 14.0.9; three nested glob 13.0.7 copies did **not** change (see below) | Same glob advisories | Jest depends on `glob >= 14.0.6` |
| `parse5: ^8.1.1` | 7.3.0 -> 8.1.1 | GHSA-wp8c-jm64-5g84 (DoS via low-surrogate pairing), **high**, dev-only via jsdom. jsdom 26 `require()`s parse5; Node 22 can `require()` the ESM-only parse5 8 and jsdom parsing/serialization was checked | jsdom depends on `parse5 >= 8.1.1` |
| `domutils: ^4.1.0` | 3.2.2 -> 4.1.2 (pulls `domhandler` 6, `dom-serializer` 3, `entities` 9) | Several domutils DoS advisories (e.g. GHSA-42h4-gpjh-8xhf), **high**, production via `react-native-svg` -> `css-select` 5. No patched 3.x exists | `react-native-svg` / `css-select` depend on `domutils >= 4.1.0` |
| `css-what: ^8.1.0` | 6.2.2 -> 8.1.0 | GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff, via `react-native-svg` -> `css-select` 5 | `css-select` depends on `css-what >= 8.1.0` |

`react-native-svg` passes its own css-select adapter, so `css-select` does not call into `domutils` for SVG `<style>` inlining. A probe of `react-native-svg`'s `inlineStyles` gave identical results before and after the `domutils` 4 / `css-what` 8 overrides.

### Remaining advisories (accepted risk for now)

All remaining advisories are **moderate**, and all of them come from tooling that runs on developer machines / CI, not from code that handles untrusted input on users' phones. Even the entries that `npm audit --omit=dev` counts as production come from `jest`, which the lockfile marks `devOptional` but which is reachable from the production tree.

1. **`glob` 13.0.7** (`@jest/reporters`, `jest-config`, `jest-runtime`) and **`glob` 10.5.0** (`@jest/reporters/node_modules/test-exclude`): GHSA-3g3m-2fjr-6pw4 (glob 10.5.0) and GHSA-qxr8-q827-836c (`ignore` patterns without the braceExpandMax limit). npm 10.9.9 records these overrides (`npm ls` shows `invalid: ... overridden`) but keeps the old versions installed; deleting those nested folders and reinstalling put the same old versions back. Every Jest package that is flagged moderate is flagged only because it depends on these `glob` copies (or on packages that do). Risk: these run only inside the Jest test runner on local glob patterns from the repo. Re-check when Jest or `test-exclude` publishes a release that depends on `glob >= 14.0.6`, or after an npm upgrade that applies these overrides.
2. **`stream-json` 1.9.1** (Detox -> `bunyamin` / `jest-environment-emit`): GHSA-528h-pc64-c93x, GHSA-hqr4-qq8f-hg3x, GHSA-mjw6-4jj6-33hc. The fix is `stream-json >= 3.6.0`, which is ESM-only and moved its file layout: Detox's `require('stream-json/jsonl/Parser')` fails with `MODULE_NOT_FOUND` on 3.9.1, so the override was reverted. Risk: Detox E2E tooling only, parsing Detox's own JSONL logs. Re-check on the next Detox release.

### SEC-41 follow-up (2026-12-26)

- **No test-only packages in `dependencies`:** Every test/dev tool (`jest`, `jest-circus`, `jest-expo`, `@testing-library/react-native`, `detox`, `vitest`, `@types/jest`) is already in `devDependencies`. No production dependency changed, so `lib/legal/licenses.json` did not need regeneration.
- **Already on Jest 30:** `jest` and `jest-circus` are already `~30.5.2`, and `jest-expo@58.0.18` declares `peerDependencies.jest: "^29.0.0 || ^30.0.0"`. The `npm audit` suggestion (`jest-circus@30.4.2`, `isSemVerMajor: true`) is a stale downgrade suggestion from npm's resolver, not an upgrade.
- **Why `npm audit --omit=dev` still reports 17 moderate advisories:** `expo-router@58.1.2` declares an optional peer dependency on `@testing-library/react-native`, which declares an optional peer dependency on `jest`. npm 10.9.9 therefore flags the Jest tree as `devOptional: true` (included by `npm audit --omit=dev`) rather than `dev: true`, and keeps the four nested `glob` copies (`13.0.7` / `10.5.0`) despite the existing overrides.
- **Audit counts (before -> after):** `npm audit --omit=dev` remains 17 moderate (0 high, 0 critical); full `npm audit` remains 22 moderate (0 high, 0 critical). Re-check when Jest / `test-exclude` depend on `glob >= 14.0.6` or after an npm major upgrade that enforces the nested overrides.

Regression guard: `lib/deploy/dependency-pins.test.ts` asserts the SEC-23 overrides, the patched lockfile versions, and the SEC-41 invariant (no test-only packages in `dependencies` or strictly production lockfile entries).

## Rate-Limit Policies (`SEC-42` / `SEC-48`)

Every write endpoint and every sensitive GET endpoint carries an explicit `[EnableRateLimiting]` attribute (or `S2SAuthFilter` for `/v1/s2s/*`). In addition, `Program.cs` configures:
- A shared `OnRejected` handler returning `429 Too Many Requests` with an integer `Retry-After` header (in seconds).
- A generous `GlobalLimiter` safety net (`RateLimits:GlobalPermitLimit = 2000`, `GlobalWindowSeconds = 60`) partitioned per authenticated device (or user if `device_id` is absent) and per privacy-hashed HMAC-SHA256 IP for anonymous callers. It exempts `/health`, `/ready`, `/metrics`, and `/v1/s2s/*` (already limited per peer by `S2SAuthFilter`). `WriteEndpointLimitsTests` and `EndpointSecurityGuardsTests` intentionally do **not** treat `GlobalLimiter` as substituting for per-endpoint policies.
- All `SEC-42`/`SEC-48` permit limits and window lengths are clamped to `>= 1` so misconfiguration cannot throw or disable limiting.

| Policy | Default | Partition | Endpoints |
|---|---|---|---|
| `message-ack` | 600 / 60s | device | `POST /v1/messages/{id}/ack` (client acks envelopes individually) |
| `messages-pending` | 120 / 60s | device | `GET /v1/messages/pending` (30s steady poll + reconnect bursts) |
| `attachment-lifecycle` | 240 / 60s | device | `GET /v1/attachments/{id}`, `POST .../complete`, `DELETE /v1/attachments/{id}` (the attachment `download-complete` route was removed; anonymous chunk downloads use `attachments-chunk-download-anon`) |
| `history-blob-lifecycle` | 600 / 60s | device | `POST /v1/history-blobs/{id}/complete`, `POST .../download-complete`, `DELETE /v1/history-blobs/{id}` |
| `link-session-approve` | 15 / 3600s | user | `POST /v1/link-sessions/{id}/approve`, `.../cosign-draft`, `.../cosign` |
| `link-session-read` | 60 / 60s | device | `GET /v1/link-sessions/{id}`, `GET /v1/link-sessions/cosign-requests` |
| `auth-session` | 20 / 60s | device | `POST /v1/auth/logout`, `POST /v1/auth/notify-token` |
| `delivery-access-update` | 30 / 3600s | device | `PUT /v1/devices/me/delivery-access` |
| `group-read` | 120 / 60s | device | `GET /v1/groups/{id}/members`, `GET /v1/groups/{id}/membership` |
| `account-read` | 120 / 60s | device | `GET /v1/accounts/{userId}/device-lists` |
| `kt-read` | 120 / 60s | device | `GET /v1/kt/{head,checkpoint,inclusion,consistency}` (authenticated; anonymous `public-*` remain on `kt-public` per hashed IP) |
| `profile-read` | 120 / 60s | device | `GET /v1/users/{userId}`, `GET /v1/users/{userId}/sealed-capabilities` |

## Audit v6 Ratchet Guards & By-Design Allow-list Verification

These guards intentionally do **not** allow-list Audit v6 findings so they fail loudly until each underlying finding is fixed (synthetic positive/negative fixture tests stay separate and pass):

| Guard | Gate | File(s) | Catches / Verifies |
| --- | --- | --- | --- |
| Server regex safety | `security:check` | `server/GdotChat.Tests/Security/RegexSafetyGuardsTests.cs` | Unbounded regexes / missing `matchTimeout` or `NonBacktracking` + strict `FederationDomain.TryNormalize` fuzz (`SEC-58`) |
| Outbound HTTP client safety | `security:check` | `server/GdotChat.Infrastructure/Http/OutboundHttpClientExtensions.cs`, `server/GdotChat.Tests/Security/OutboundHttpGuardsTests.cs` | Bare `AddHttpClient` / `new HttpClient` / unbounded `GetStringAsync` & `ReadAs*Async` (`SEC-60`) |
| Native network code | `security:check` | `lib/security/native-network-guards.{ts,test.ts}` | `newCachedThreadPool`, unbounded `newFixedThreadPool`, raw transport `Thread {`, Swift `concurrentPerform`/`Thread(`, uncapped `*Registry*` (`SEC-59`, `SEC-63`, `SEC-61`) |
| `@noble` crypto layer | `perf:check` | `lib/security/noble-crypto-guard.{ts,allowlist.ts,test.ts}` | Direct `@noble/{ciphers,hashes}` imports outside `lib/crypto/fast-crypto*.ts` (`PERF-32`) |
| 1:1 vs group parity | `security:check` | `lib/security/room-component-parity.{ts,test.ts}` | Unreviewed component diffs between `ChatRoom.tsx` and `GroupRoom.tsx` (`FEAT-34`) |
| CI workflow strictness | `security:check` | `lib/security/ci-strictness-guards.{ts,test.ts}` | Un-gated `continue-on-error: true`, `npm audit` critical-only threshold or `|| true`, SHA-pin guard presence (`SEC-62`) |
| Decrypted image caching | `perf:check` | `lib/perf/decrypted-image-cache-guard.{ts,test.ts}` | `react-native` `Image` or missing/disk `cachePolicy` on `expo-image` in media/image components (`PERF-33`) |
| Allow-list rationale verification | `security:check` | `server/GdotChat.Tests/Security/AllowlistReasonVerificationTests.cs`, `server/GdotChat.Tests/Integration/AccountDeletionSec22VerificationTests.cs`, `lib/security/async-storage-shape.test.ts` | Verifies `PUBLIC-BY-DESIGN`, `S2S-FILTER-COVERED`, `TEST-ONLY` (404 in Production), `GLOBAL-CAP-COVERED` (<= 2 MiB), `SEC-47` (413 over `ChunkSizeBytes`), `SEC-22` (triggers/RESTRICT FKs), and `AsyncStorage` `non-sensitive` value shapes |

## Later Guards

These guards were added after the Audit v6 table above:

| Guard | File | Catches |
| --- | --- | --- |
| No console logging in release | `lib/security/no-console-guard.test.ts` | App `console.*` calls that would ship in release builds |
| Keyboard privacy | `lib/security/keyboard-privacy-guard.test.ts` | Sensitive text inputs that ignore the keyboard-learning setting |
| iOS file protection | `lib/security/ios-file-protection-guard.test.ts` | iOS files written without complete file protection |
| Anonymous flows send no auth header | `lib/security/no-auth-header-anonymous-flows-guard.test.ts` | Anonymous upload or download requests that still attach the account login |
| Media nonce uniqueness | `lib/security/media-nonce-uniqueness-guard.test.ts`, `lib/security/media-nonce-v2-native-vectors.test.ts` | Media chunk nonce derivation drifting between JavaScript and native code |
