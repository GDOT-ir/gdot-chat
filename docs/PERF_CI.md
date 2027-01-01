# GDOT Chat — Performance Regression Guards & CI

`npm run perf:check` enforces six automated performance regression guards across the server, client SQLite layer, React Native screens, and Expo bundle/APK sizes. Every guard uses the same **bidirectional ratchet** as `npm run security:check`:

- **New violation** → check fails immediately.
- **Stale allow-list entry** (fixed gap left behind) → check fails until removed and the cap is lowered.
- **Per-tracker-ID cap** → adding an exception requires deliberately raising its cap in code review.

## Quick Commands

```bash
# Full local + CI gate (Guards 1–5 + Guard 6a Expo bundles)
npm run perf:check

# Individual subsets
node scripts/perf-check.mjs --skip-dotnet
node scripts/perf-check.mjs --skip-vitest --skip-bundle
node scripts/perf-check.mjs --skip-ios

# Bundle & APK size budgets (Guard 6a + 6b)
npm run perf:budget
node scripts/perf-budget.mjs --bundle-only
node scripts/perf-budget.mjs --apk-only --require-apk
```

## Guards

### 1. Hot-Endpoint SQL Query Counts (.NET, Real PostgreSQL)
- Files: `server/GdotChat.Tests/Performance/SqlCommandCounterInterceptor.cs`, `HotEndpointQueryCountTests.cs`
- Seeds small (**N=2**) and large (**N=50**) isolated datasets in PostgreSQL (Testcontainers) and counts every SQL command per HTTP request via an EF Core `DbCommandInterceptor`.
- Asserts both **O(1) scaling** (`largeCount <= smallCount`, no N+1) and **budget ceiling**.
- Measured baselines (after device `AppVersion` warm-up) and budgets:

| Endpoint | N=2 | N=50 | Budget |
|---|---:|---:|---:|
| `POST /v1/messages` | 3 | 3 | 4 |
| `GET /v1/messages/pending` | 2 | 2 | 3 |
| `GET /v1/groups` | 2 | 2 | 3 |
| `GET /v1/groups/{id}/members` | 4 | 4 | 5 |
| `GET /v1/users/{u}/devices/{d}/prekey-bundle` | 8 | 8 | 9 |
| `GET /v1/accounts/me/export` (streamed) | 9 | 9 | 10 |
| `POST /v1/auth/challenge` | 2 | 2 | 3 |
| `POST /v1/auth/verify` | 5 | 5 | 6 |
| `POST /v1/auth/refresh` | 5 | 5 | 6 |
| `POST /v1/attachments` | 5 | 5 | 6 |

### 2. Missing-Index Check (.NET, EF Model)
- File: `server/GdotChat.Tests/Performance/EfIndexGuardsTests.cs`
- Verifies every foreign key in `AppDbContext.Model` has a leading non-filtered index (or PK), every purge/cleanup filter column has a leading index, and required unique indexes exist.
- A source-sync test scans purge services/workers (and flags any untracked `ExecuteDeleteAsync` file) so new cleanup filters cannot slip past the curated list.
- Allow-list: `PERF-21` (cap `1`: `unique:refresh_tokens(TokenHash)`).
  - **Correction verified:** `IX_refresh_tokens_DeviceId` already exists via EF Core's `ForeignKeyIndexConvention` (`20260601204733_Initial.cs:176`).

### 3. Unbounded-List Check (.NET, Reflection + Real PostgreSQL)
- File: `server/GdotChat.Tests/Performance/UnboundedListGuardsTests.cs`
- Uses reflection to discover every `[HttpGet]` endpoint returning a collection directly or a DTO containing a collection property (including `[ProducesResponseType]` for streaming endpoints like `ExportMeAsync`).
- Every discovered endpoint must be classified in `CollectionGetCatalog` (`Capped`, `BoundedByDomain`, `ExemptStreaming`, or `UnboundedAllowlisted`).
- Real PostgreSQL tests verify `GET /v1/messages/pending?limit=999` clamps to `100`, `GET /v1/groups` pages at `<=50` default (with `nextCursor`), and `GET /v1/users/search?limit=999` clamps to `30`.
- Allow-list: `PERF-22` (cap `4`: `GroupsController.ListOpsAsync`, `GroupsController.ListMembersAsync`, `S2SFederationController.GetGroupOpsAsync`, `FederationProxyController.GetGroupOpsAsync`).

### 4. SQLite Query Plans (Vitest, In-Process `node:sqlite`)
- Files: `lib/perf/sqlite-query-plans.ts`, `sqlite-query-plans.allowlist.ts`, `sqlite-query-plans.test.ts`
- Runs all real migrations through `MigrationRunner` on `SqliteCliDatabase`, wraps the DB in `SqlCaptureDatabase`, executes **real store methods** (`ConversationStore`, `MessageStore`, `AttachmentStore`, `GroupStore`, `EnvelopeAttemptStore`, `EnvelopeQuarantineStore`), and runs `EXPLAIN QUERY PLAN` on every captured query.
- Flags `SCAN <table>` (resolving SQL aliases to real table names) while permitting `USING INDEX`, `USING COVERING INDEX`, FTS5 virtual table lookups, and schema/meta tables.
- Allow-list caps:
  - `PERF-26` (cap `1`): `messages.getByServerEnvelopeId::messages` (no index on `server_envelope_id`).
  - `PERF-27` (cap `1`): `groups.listActiveGroupIdsForMember::local_group_members` (existing index leads with `group_id`).
  - `PERF-28` (cap `3`): `conversations.listAll::conversations`, `groups.listGroups::local_groups`, `messages.searchLikeShort::messages`.

### 5. FlatList Ban (Vitest, TypeScript AST)
- Files: `lib/perf/flatlist-ban.ts`, `flatlist-ban.allowlist.ts`, `flatlist-ban.test.ts`
- Scans `app/` and `components/` (excluding test files) with the TypeScript compiler API for `FlatList`, `SectionList`, and `VirtualizedList` imported from `react-native` (named, aliased, namespace `RN.FlatList`, and CommonJS `require`).
- Allow-list: `PERF-25` (cap `5`: `CreateGroup.tsx`, `GroupInfo.tsx`, `add-contact.tsx`, `blocked-users.tsx`, `message-requests.tsx`).

### 6. Bundle & APK Size Budgets (`perf-budgets.json`, `scripts/perf-budget.mjs`)
- Tolerance: **+5%** over the baseline recorded in `perf-budgets.json` (recorded in `perf-budgets.json`, measured 2026-12-25 at `58408f0+uncommitted-perf24`).
- **6a (CI + local):** exports Android and iOS Hermes bundles into temp directories outside the repo (no Xcode required for iOS JS export) and checks both `.hbc` bundle bytes and total asset bytes.
- **6b (local / post-release-build):** measures `android/app/build/outputs/apk/*/release/*arm64-v8a*.apk`. Skips with a clear message if no release APK exists; pass `--require-apk` to enforce.

| Artifact | Baseline (bytes) | +5% Limit (bytes) |
|---|---:|---:|
| Android Hermes bundle (`.hbc`) | 9,773,028 | 10,261,679 |
| Android exported assets | 6,883,528 | 7,227,704 |
| iOS Hermes bundle (`.hbc`) | 9,692,504 | 10,177,129 |
| iOS exported assets | 5,906,958 | 6,202,305 |
| `app-intranet-arm64-v8a-release.apk` | 79,441,728 | 83,413,814 |
| `app-play-arm64-v8a-release.apk` | 79,441,216 | 83,413,276 |

## CI Wiring & Why APK Builds Are Local-Only
- `.github/workflows/perf.yml` runs `npm run perf:check` (Guards 1–5 + Guard 6a) on every push to `main`, every pull request, weekly Monday 04:47 UTC, and manual dispatch.
- Permissions are strictly `contents: read`; all actions are pinned to 40-char commit SHAs matching `security.yml` and `ci.yml`; superseded non-`main` runs are cancelled automatically.
- **Why APK budget check (6b) is not built inside `perf.yml`:** assembling a signed arm64-v8a release APK compiles libsignal/Rust/NDK and takes ~15–25 minutes plus release signing keys. Run `node scripts/perf-budget.mjs --apk-only --require-apk` locally after each release build (or attach it to a dedicated release workflow if one is added later).
