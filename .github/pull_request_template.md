## Summary
<!-- Briefly describe what changed and why. -->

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
- [ ] `npx tsc --noEmit` & `npm run lint`
- [ ] `npx vitest run` & `npm run test:ui` (if client changed)
- [ ] `dotnet test server/GdotChat.slnx` (if server changed)
