# Automated Security CI/CD & Scanning (`D-08`)

This document describes the automated security checks configured for the **public** `gdot-chat` GitHub repository, how to run the local regression gate, how to enable the optional AI PR security reviewer, and the short GitHub Settings checklist to finish after pushing.

## Overview of Workflows & Configs

| File | Purpose | Runs When |
| --- | --- | --- |
| `.github/workflows/ci.yml` | TypeScript, ESLint, Vitest, Jest UI tests, `.NET` tests, and Server E2E | Push to `main`, PRs, manual |
| `.github/workflows/android.yml` | Fresh Expo prebuild, `assembleIntranetDebug`, ABI check, API 34 emulator smoke test | Push to `main`, PRs, manual |
| `.github/workflows/ios.yml` | Swift smoke tests (`gdot-hardware-keys`, `gdot-tls-pinning`), `LibSignalClient` XCFramework, Simulator build | Push/PR touching iOS/native/lib paths |
| `.github/workflows/security.yml` | `gitleaks`, Semgrep SAST + custom GDOT rules, npm/NuGet CVE audits, Trivy IaC/Docker scan, `npm run security:check` | Push to `main`, PRs, weekly Mon 04:23 UTC, manual |
| `.github/workflows/codeql.yml` | GitHub CodeQL (`javascript-typescript` + `csharp` manual build of `GdotChat.Api.csproj`), `security-extended` queries | Push to `main`, PRs, weekly Mon 03:17 UTC, manual |
| `.github/workflows/ai-security-review.yml` | Optional advisory AI security diff review on PRs touching sensitive paths (uses `pull_request`, never `pull_request_target`) | PRs touching security-sensitive paths |
| `.gitleaks.toml` | Extends default gitleaks rules with GDOT secret rules (private keys, JWT/MinIO/Postgres/keystore/APNs/KT/SealedSender keys) | Used by `secret-scan` job & local `gitleaks` |
| `.semgrep/gdot-security.yml` | Custom high-signal Semgrep invariants (no `dangerouslySetInnerHTML`, `eval`, global `crypto.randomUUID()`, hardcoded `http://`, raw SQL concat, disabled TLS cert validation, `allowBackup="true"`, `NSAllowsArbitraryLoads`, missing `kSecAttrSynchronizable`) | Used by `semgrep` job |
| `.github/dependabot.yml` | Weekly grouped updates for `npm` (`/`), `nuget` (`/server`), `github-actions` (`/`), and `docker` (`/server/GdotChat.Api`) | Managed by GitHub Dependabot |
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

## Baseline Dependency Audit Status (December 2026)

- **`.NET` NuGet (`server/GdotChat.*.csproj`):** **0 vulnerable packages** across all four projects (`GdotChat.Api`, `GdotChat.Application`, `GdotChat.Infrastructure`, `GdotChat.Domain`). CI fails hard on any vulnerable package. *(Note: the workflow queries each `.csproj` individually because `dotnet list <solution>.slnx package --vulnerable` throws an XML error in .NET SDK 8.0.428.)*
- **`npm audit --omit=dev`:** Baseline reports **31 transitive advisories (10 moderate, 21 high, 0 critical)** tied mainly to Expo SDK 54 packages (`expo-*`, `tar`, `image-size`, `domutils`, `css-select`, `plist`, `simple-plist`, `xcode`) whose automated fixes require breaking major upgrades (e.g., Expo 58 / `react-native-svg@10`). CI therefore:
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
