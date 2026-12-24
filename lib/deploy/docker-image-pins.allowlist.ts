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

export const DOCKER_IMAGE_PINS_ALLOWLIST: Readonly<Record<string, DockerPinAllowlistEntry>> = Object.freeze({
  // server/GdotChat.Api/Dockerfile
  "server/GdotChat.Api/Dockerfile::docker/dockerfile:1.7": {
    trackerId: "SEC-37",
    reason: "BuildKit frontend syntax directive pinned by tag only, not @sha256 digest.",
  },
  "server/GdotChat.Api/Dockerfile::mcr.microsoft.com/dotnet/sdk:11.0": {
    trackerId: "SEC-37",
    reason: "Build stage image pinned by major.minor tag only, not @sha256 digest.",
  },
  "server/GdotChat.Api/Dockerfile::mcr.microsoft.com/dotnet/aspnet:11.0": {
    trackerId: "SEC-37",
    reason: "Runtime stage image pinned by major.minor tag only, not @sha256 digest.",
  },

  // server/docker-compose.yml
  "server/docker-compose.yml::postgres:18-alpine": {
    trackerId: "SEC-37",
    reason: "Dev compose postgres image pinned by tag only, not @sha256 digest.",
  },
  "server/docker-compose.yml::rustfs/rustfs:1.1.0": {
    trackerId: "SEC-37",
    reason: "Dev compose rustfs image pinned by tag only, not @sha256 digest.",
  },
  "server/docker-compose.yml::redis:8.6.10-alpine": {
    trackerId: "SEC-37",
    reason: "Dev compose redis image pinned by tag only, not @sha256 digest.",
  },

  // deploy/docker-compose.prod.yml
  "deploy/docker-compose.prod.yml::caddy:2-alpine": {
    trackerId: "SEC-37",
    reason: "Prod compose caddy image pinned by mutable tag, not @sha256 digest.",
  },
  "deploy/docker-compose.prod.yml::postgres:18-alpine": {
    trackerId: "SEC-37",
    reason: "Prod compose postgres image pinned by mutable tag, not @sha256 digest.",
  },
  "deploy/docker-compose.prod.yml::rustfs/rustfs:1.1.0": {
    trackerId: "SEC-37",
    reason: "Prod compose rustfs image pinned by tag only, not @sha256 digest.",
  },
  "deploy/docker-compose.prod.yml::redis:8.6.10-alpine": {
    trackerId: "SEC-37",
    reason: "Prod compose redis image pinned by tag only, not @sha256 digest.",
  },
  "deploy/docker-compose.prod.yml::prom/prometheus:v3.17.0": {
    trackerId: "SEC-37",
    reason: "Prod compose prometheus image pinned by tag only, not @sha256 digest.",
  },
  "deploy/docker-compose.prod.yml::quay.io/prometheuscommunity/postgres-exporter:v0.21.1": {
    trackerId: "SEC-37",
    reason: "Prod compose postgres-exporter image pinned by tag only, not @sha256 digest.",
  },
  "deploy/docker-compose.prod.yml::grafana/grafana:13.3.4": {
    trackerId: "SEC-37",
    reason: "Prod compose grafana image pinned by tag only, not @sha256 digest.",
  },
  "deploy/docker-compose.prod.yml::glitchtip/glitchtip:7.0.3": {
    trackerId: "SEC-37",
    reason: "Prod compose glitchtip image pinned by tag only, not @sha256 digest.",
  },
});

/** Strict per-tracker-ID ratchet caps. Adding unpinned images fails; pinning requires lowering the cap. */
export const DOCKER_IMAGE_PINS_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({
  "SEC-37": 14,
});
