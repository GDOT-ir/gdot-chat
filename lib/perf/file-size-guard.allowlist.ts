/**
 * Ratchet allow-list for lib/perf/file-size-guard.test.ts (max 800 lines per source file).
 *
 * Rules:
 *   - Adding a file requires a tracker ID and updating FILE_SIZE_ALLOWLIST_CAPS.
 *   - Growing past `maxLines` fails the check.
 *   - Once a file drops to <= 800 lines (or is removed), its entry is stale and must be deleted
 *     and the cap lowered (or removed once count reaches 0).
 *
 * Refactored in PERF-20 Option 1 (no longer allow-listed):
 *   - components/chat/room-composer.tsx (1,109 -> 218)
 *   - lib/db/kek-manager.ts (1,173 -> 548)
 *   - lib/session/sync-service.ts (2,012 -> 679)
 *
 * Refactored in PERF-29 (all 7 cleared; allow-list empty):
 *   - lib/session/inbound/inbound-envelope-processor.ts (1,762 -> 290)
 *   - lib/services/app-services.ts (991 -> 235)
 *   - lib/session/group-sender-key-service.ts (1,379 -> 323)
 *   - lib/identity/device-linking.ts (1,114 -> 68)
 *   - lib/test/server-e2e/client-stack.ts (1,000 -> 220)
 *   - lib/media/media-transfer.ts (1,049 -> 182)
 *   - lib/mesh/mesh-relay-service.ts (1,126 -> 371; pure logic & transport/lifecycle split into lib/mesh/relay/)
 */
import type { FileSizeAllowlistEntry } from "./file-size-guard";

export const FILE_SIZE_ALLOWLIST: Readonly<Record<string, FileSizeAllowlistEntry>> = Object.freeze({});

export const FILE_SIZE_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({});

