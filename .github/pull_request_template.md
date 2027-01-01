## Summary
<!-- Briefly describe what changed and why. -->

## Guard & Structural Checklist (Finding-to-Guard Rule)
<!-- If a bug fix falls into a catchable class, add or extend a guard rather than fixing only one instance. -->
- [ ] New API endpoint? Classified in `EndpointSecurityGuardsTests`, `WriteEndpointLimitsTests`, and `CrossUserAccessMatrixTests.AccessMap`.
- [ ] New table with user/device IDs? Covered in `AccountDeletionCoverageTests` (and indexed if queried).
- [ ] New stored key / storage write? Uses SecureStore `*_THIS_DEVICE_ONLY` or classified in `async-storage-audit.allowlist.ts`.
- [ ] New list endpoint? Paginated/bounded and covered in `UnboundedListGuardsTests`.
- [ ] New heavy query? Verified against `HotEndpointQueryCountTests` / `EfIndexGuardsTests` / `sqlite-query-plans.test.ts`.
- [ ] **Sibling-sweep check:** Swept all sibling endpoints and paths (direct API, S2S, FederationProxy, relayed `DispatchRelayedInnerAsync`, 1:1 vs group, and memory/SQL stores) so the same bug class cannot remain open beside the fix.
- [ ] Guard added or `docs/tracker/guard-registry.json` updated for any `SEC-*` / `PERF-*` item added or closed.

## Security & Privacy Checklist
- [ ] No secrets, `.env` files, keystores, private keys, or real user data added.
- [ ] E2EE / cryptographic changes preserve Signal Protocol invariants (forward secrecy, Sender Keys, Sealed Sender, key zeroization).
- [ ] New or changed `.NET` API endpoints explicitly enforce `[Authorize]`, `[RequireActiveDevice]`, or are documented as `[AllowAnonymous]` with rationale and rate limiting.
- [ ] External URLs / server fetches enforce TLS pinning and SSRF protections (no `allowBackup="true"`, `NSAllowsArbitraryLoads`, or disabled cert validation).
- [ ] Dependencies changed? Reviewed for CVEs, license compatibility, and pinned versions.

## Parity & UI Checklist (if applicable)
- [ ] 1:1 chats and group chats both covered (or explain why only one applies).
- [ ] iOS and Android parity preserved (or platform gap documented in `docs/IOS_ANDROID_PARITY.md`).
- [ ] UI changes use theme tokens (no hardcoded colors).

## Security & performance checklist

Before merging a change that introduces any of the following, confirm the matching ratchet guard passes (any new allow-list entry must include a tracker ID or written by-design reason):

- [ ] **New API endpoint?** Auth, rate limit, body cap, and cross-user isolation enforced by `server/GdotChat.Tests/Security/EndpointSecurityGuardsTests.cs`, `WriteEndpointLimitsTests.cs`, `CrossUserAccessMatrixTests.cs`, and `AllowlistReasonVerificationTests.cs`.
- [ ] **New network listener or native transport?** Bounded executors, no raw transport threads, and capped peer registries enforced by `lib/security/native-network-guards.test.ts`.
- [ ] **New outbound HTTP client?** Register via `OutboundHttpClientExtensions.AddSafeOutboundHttpClient` (HTTPS-only, `AllowAutoRedirect=false`, `SsrfGuard`, size cap) and use bounded reads; enforced by `server/GdotChat.Tests/Security/OutboundHttpGuardsTests.cs`.
- [ ] **New regex on untrusted input?** Specify a finite `matchTimeout` or `RegexOptions.NonBacktracking` (and escape literal dots); enforced by `server/GdotChat.Tests/Security/RegexSafetyGuardsTests.cs`.
- [ ] **New crypto use?** Route AES-256-GCM / HKDF / HMAC / SHA-256 through `lib/crypto/fast-crypto.ts` instead of importing `@noble/ciphers` or `@noble/hashes` directly; enforced by `lib/security/noble-crypto-guard.test.ts`.
- [ ] **New UI that differs between 1:1 and group?** Keep `ChatRoom.tsx` / `GroupRoom.tsx` (and `ChatInfo.tsx` / `GroupInfo.tsx` when added) in parity or document a reviewed reason; enforced by `lib/security/room-component-parity.test.ts` and `__tests__/ui/chat-room-parity.test.tsx`.
- [ ] **New media/image rendering?** Use `expo-image` with `cachePolicy="memory"` or `"none"` (never plain `react-native` `Image`) for message media/decrypted content; enforced by `lib/perf/decrypted-image-cache-guard.test.ts`.
- [ ] **New CI workflow step?** Pin third-party actions to 40-char SHAs, avoid un-gated `continue-on-error: true` on security steps, and keep `npm audit` gating at `high+`; enforced by `lib/deploy/github-workflows-hardening.test.ts` and `lib/security/ci-strictness-guards.test.ts`.

## Verification
<!-- Paste commands run and exact pass/fail counts. -->
- [ ] `npm run security:check`
- [ ] `npm run perf:check`
- [ ] `npx tsc --noEmit` & `npm run lint`
- [ ] `npx vitest run` & `npm run test:ui` (if client changed)
- [ ] `dotnet test server/GdotChat.Tests/GdotChat.Tests.csproj --no-restore` (if server changed)
- [ ] Translations changed? `node scripts/validate-locale.mjs <localeCode>` and `node scripts/build-locale-packs.mjs --check`
- [ ] Native/Android build changed? `node scripts/check-android-16kb.mjs --apk <path-to.apk>`
- [ ] Docs and `CHANGELOG.md` updated for user-visible or operator-visible changes
