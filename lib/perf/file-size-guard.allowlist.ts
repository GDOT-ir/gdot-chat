/**
 * Ratchet allow-list for lib/perf/file-size-guard.test.ts (max 800 lines per source file).
 *
 * Rules:
 *   - Adding a file requires a tracker ID and updating FILE_SIZE_ALLOWLIST_CAPS.
 *   - Growing past `maxLines` fails the check.
 *   - Once a file drops to <= 800 lines (or is removed), its entry is stale and must be deleted
 *     and the cap lowered.
 *
 * Refactored in PERF-20 Option 1 (no longer allow-listed):
 *   - components/chat/room-composer.tsx (1,109 -> 218)
 *   - lib/db/kek-manager.ts (1,173 -> 548)
 *   - lib/session/sync-service.ts (2,012 -> 679)
 */
import type { FileSizeAllowlistEntry } from "./file-size-guard";

export const FILE_SIZE_ALLOWLIST: Readonly<Record<string, FileSizeAllowlistEntry>> = Object.freeze({
  "lib/session/inbound/inbound-envelope-processor.ts": {
    trackerId: "PERF-29",
    maxLines: 1762,
    reason: "Pre-existing large inbound processor; left intact under PERF-20 Option 1; tracked as PERF-29.",
  },
  "lib/session/group-sender-key-service.ts": {
    trackerId: "PERF-29",
    maxLines: 1379,
    reason: "Pre-existing large group crypto service; deferred under PERF-20 Option 1; tracked as PERF-29.",
  },
  "lib/mesh/mesh-relay-service.ts": {
    trackerId: "PERF-29",
    maxLines: 1126,
    reason: "Pre-existing large mesh relay service; deferred under PERF-20 Option 1; tracked as PERF-29.",
  },
  "lib/identity/device-linking.ts": {
    trackerId: "PERF-29",
    maxLines: 1114,
    reason: "Pre-existing large device linking module; deferred under PERF-20 Option 1; tracked as PERF-29.",
  },
  "lib/media/media-transfer.ts": {
    trackerId: "PERF-29",
    maxLines: 1049,
    reason: "Pre-existing large media transfer service; deferred under PERF-20 Option 1; tracked as PERF-29.",
  },
  "lib/test/server-e2e/client-stack.ts": {
    trackerId: "PERF-29",
    maxLines: 1012,
    reason: "Pre-existing large E2E helper stack under lib/test/.",
  },
  "lib/services/app-services.ts": {
    trackerId: "PERF-29",
    maxLines: 991,
    reason: "Pre-existing large app services composition root.",
  },
});

export const FILE_SIZE_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({
  "PERF-29": 7,
});
