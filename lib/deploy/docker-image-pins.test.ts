import path from "node:path";
import { describe, expect, it } from "vitest";
import { auditDockerImagePins, collectDockerFiles, type VirtualFile } from "./docker-image-pins";
import { checkAllowlistCaps, formatAllowlistCapIssues } from "../security/allowlist-caps";
import {
  DOCKER_IMAGE_PINS_ALLOWLIST,
  DOCKER_IMAGE_PINS_ALLOWLIST_CAPS,
} from "./docker-image-pins.allowlist";

const repoRoot = path.resolve(__dirname, "../..");
const VALID_DIGEST = "sha256:" + "a".repeat(64);
const VALID_DIGEST_B = "sha256:" + "b".repeat(64);

describe("SEC-37 regression guard: Docker images pinned by SHA-256 digest", () => {
  it("real repository has no unexpected unpinned images and no stale allow-list entries", () => {
    const files = collectDockerFiles(repoRoot);
    expect(files.length).toBeGreaterThanOrEqual(3);
    const result = auditDockerImagePins(files, DOCKER_IMAGE_PINS_ALLOWLIST);
    expect(
      result.unexpectedViolations.map((v) => v.id + " (" + v.source + "): " + v.reason),
    ).toEqual([]);
    expect(result.staleAllowlistIds).toEqual([]);
  });

  it("allow-list matches exact per-tracker-ID caps", () => {
    const trackerIds = Object.values(DOCKER_IMAGE_PINS_ALLOWLIST).map((e) => e.trackerId);
    expect(formatAllowlistCapIssues(checkAllowlistCaps(trackerIds, DOCKER_IMAGE_PINS_ALLOWLIST_CAPS))).toEqual([]);
  });

  it("allows digest-pinned FROM, ARG defaults, multi-stage aliases, scratch, and compose images", () => {
    const fixtures: VirtualFile[] = [
      {
        file: "Dockerfile",
        content: [
          "# syntax=docker/dockerfile:1.7@" + VALID_DIGEST,
          "ARG BASE_IMAGE=alpine:3.21@" + VALID_DIGEST,
          "FROM --platform=linux/amd64 ${BASE_IMAGE} AS build",
          "COPY --from=0 /src /dst",
          "FROM build AS final",
          "FROM scratch",
          "COPY --from=final /dst /dst",
          "COPY --from=busybox:1.36@" + VALID_DIGEST_B + " /bin/sh /bin/sh",
        ].join("\n"),
      },
      {
        file: "compose.yml",
        content: [
          "services:",
          "  app:",
          "    image: ghcr.io/org/app:1.0@" + VALID_DIGEST,
          "  local:",
          "    build: .",
        ].join("\n"),
      },
    ];
    const result = auditDockerImagePins(fixtures, {});
    expect(result.violations).toEqual([]);
    expect(result.unexpectedViolations).toEqual([]);
  });

  it("flags unpinned tags, unpinned ARG defaults, dynamic ARGs, bad digests, and unpinned # syntax= / COPY --from=", () => {
    const fixtures: VirtualFile[] = [
      {
        file: "app/Dockerfile",
        content: [
          "# syntax=docker/dockerfile:1.7",
          "ARG UNPINNED=node:22-alpine",
          "ARG DYNAMIC",
          "FROM $UNPINNED AS build",
          "FROM ${DYNAMIC} AS dyn",
          "FROM alpine:3.21@sha256:" + "c".repeat(63) + " AS short",
          "COPY --from=nginx:1.27-alpine /etc/nginx /etc/nginx",
        ].join("\n"),
      },
      {
        file: "docker-compose.prod.yml",
        content: [
          "services:",
          "  db:",
          "    image: postgres:18-alpine",
        ].join("\n"),
      },
    ];
    const result = auditDockerImagePins(fixtures, {});
    expect(result.unexpectedViolations.map((v) => v.image)).toEqual([
      "docker/dockerfile:1.7",
      "node:22-alpine",
      "${DYNAMIC}",
      "alpine:3.21@sha256:" + "c".repeat(63),
      "nginx:1.27-alpine",
      "postgres:18-alpine",
    ]);
  });

  it("flags stale allow-list entries once an image is pinned", () => {
    const dockerFixtures: VirtualFile[] = [
      {
        file: "docker-compose.yml",
        content: "services:\n  redis:\n    image: redis:8.6.10-alpine@" + VALID_DIGEST + "\n",
      },
    ];
    const result = auditDockerImagePins(dockerFixtures, {
      "docker-compose.yml::redis:8.6.10-alpine": {
        trackerId: "SEC-37",
        reason: "Now pinned.",
      },
    });
    expect(result.unexpectedViolations).toEqual([]);
    expect(result.staleAllowlistIds).toEqual(["docker-compose.yml::redis:8.6.10-alpine"]);
  });
});
