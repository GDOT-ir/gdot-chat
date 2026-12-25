/**
 * Ratchet allow-list for lib/deploy/docker-image-pins.test.ts.
 *
 * Every Dockerfile FROM / # syntax= / COPY --from=<image> and every compose image: reference
 * MUST be pinned by immutable SHA-256 digest (@sha256:<64 hex>).
 *
 * Rules:
 *   - Entries use stable IDs: "<repo-relative-file>::<image>" (no line numbers).
 *   - Every entry carries a tracker ID and one-line reason.
 *   - Any new unpinned image fails immediately.
 *   - Fixing/pinning an image requires removing its entry here; stale entries fail the test.
 */
import type { DockerPinAllowlistEntry } from "./docker-image-pins";

// SEC-37 cleared: all 14 Dockerfile and Compose image references (19 lines total) are pinned to multi-arch @sha256 index digests.
export const DOCKER_IMAGE_PINS_ALLOWLIST: Readonly<Record<string, DockerPinAllowlistEntry>> = Object.freeze({});

/** Strict per-tracker-ID ratchet caps. Adding unpinned images fails; pinning requires lowering the cap. */
export const DOCKER_IMAGE_PINS_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({});
