## Summary
<!-- Briefly describe what changed and why. -->

## Guard & Structural Checklist (Finding-to-Guard Rule)
<!-- If a bug fix falls into a catchable class, add or extend a guard rather than fixing only one instance. -->
- [ ] New API endpoint? Classified in `EndpointSecurityGuardsTests`, `WriteEndpointLimitsTests`, and `CrossUserAccessMatrixTests.AccessMap`.
- [ ] New table with user/device IDs? Covered in `AccountDeletionCoverageTests` (and indexed if queried).
- [ ] New stored key / storage write? Uses SecureStore `*_THIS_DEVICE_ONLY` or classified in `async-storage-audit.allowlist.ts`.
- [ ] New list endpoint? Paginated/bounded and covered in `UnboundedListGuardsTests`.
- [ ] New heavy query? Verified against `HotEndpointQueryCountTests` / `EfIndexGuardsTests` / `sqlite-query-plans.test.ts`.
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

## Verification
<!-- Paste commands run and exact pass/fail counts. -->
- [ ] `npm run security:check`
- [ ] `npm run perf:check`
- [ ] `npx tsc --noEmit` & `npm run lint`
- [ ] `npx vitest run` & `npm run test:ui` (if client changed)
- [ ] `dotnet test server/GdotChat.Tests/GdotChat.Tests.csproj --no-restore` (if server changed)
