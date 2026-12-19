/**
 * Phase 3 round 5 — Self-hosted updates 426 exemption, server info flags, and push probe
 * against the real .NET API + Postgres (server E2E).
 */
import { describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api/api-client";
import { AuthApi } from "@/lib/api/auth-api";
import { PushApi } from "@/lib/api/push-api";
import { newMikUser } from "@/lib/test/server-e2e/mik-phone";

const API_BASE = (process.env.EXPO_PUBLIC_API_URL || "http://127.0.0.1:5066/v1").replace(/\/v1\/?$/, "");

describe("Round 5 updates 426 exemption & push fallback endpoints (server E2E)", () => {
  it("exempts /v1/server/info and /v1/updates/* from 426 while gating other routes", async () => {
    const infoRes = await fetch(`${API_BASE}/v1/server/info`, {
      headers: { "X-Gdot-Client": "0.1.0" },
    });
    expect(infoRes.status).toBe(200);
    const info = (await infoRes.json()) as { pushFcmConfigured: boolean; updatesAvailable: boolean };
    expect(info.pushFcmConfigured).toBe(false);
    expect(typeof info.updatesAvailable).toBe("boolean");

    const manifestRes = await fetch(`${API_BASE}/v1/updates/manifest`, {
      headers: { "X-Gdot-Client": "0.1.0" },
    });
    // 404 when Updates:Directory is unconfigured, never 426.
    expect(manifestRes.status).toBe(404);

    // PERF-08: per-ABI route is also exempt from 426 and rejects invalid ABIs with 400.
    const abiRes = await fetch(`${API_BASE}/v1/updates/apk/42/arm64-v8a`, {
      headers: { "X-Gdot-Client": "0.1.0" },
    });
    expect(abiRes.status).toBe(404);

    const badAbiRes = await fetch(`${API_BASE}/v1/updates/apk/42/mips64`, {
      headers: { "X-Gdot-Client": "0.1.0" },
    });
    expect(badAbiRes.status).toBe(400);
    const badAbiBody = (await badAbiRes.json()) as { error?: string };
    expect(badAbiBody.error).toBe("INVALID_ABI");

    const gatedRes = await fetch(`${API_BASE}/v1/kt/public-key`, {
      headers: { "X-Gdot-Client": "0.1.0" },
    });
    expect(gatedRes.status).toBe(426);
  });

  it("supports authenticated push-token registration and /v1/push/probe returning fcm_not_configured by default", async () => {
    const { stack } = await newMikUser("r5push");
    try {
      const pushApi = new PushApi(stack.apiClient);
      await pushApi.setPushToken("sample-device-token");
      const probe = await pushApi.probePush();
      expect(probe.fcmConfigured).toBe(false);
      expect(probe.fcmReachable).toBe(false);
      expect(probe.reason).toBe("fcm_not_configured");
      expect(probe.probeId).toBeNull();

      await pushApi.setPushToken(null);
    } finally {
      await stack.syncService.stop();
    }
  });

  it("PERF-04: persists push token updates, validates length, clears on empty, and rejects token updates after logout", async () => {
    const { stack } = await newMikUser("perf04push");
    try {
      const pushApi = new PushApi(stack.apiClient);

      // Register and overwrite push token (persisted in Postgres, default "fcm" and explicit "apns").
      await pushApi.setPushToken("perf04-token-v1");
      await pushApi.setPushToken("perf04-token-v2", "fcm");
      await pushApi.setPushToken("feat04-ios-apns-token", "apns");

      // Invalid push platform is rejected with 400 INVALID_PUSH_PLATFORM.
      const accessTokenForPlatformCheck = await stack.authStore.getAccessToken();
      const badPlatformRes = await fetch(`${API_BASE}/v1/devices/me/push-token`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessTokenForPlatformCheck}`,
          "X-Gdot-Client": "0.4.0",
        },
        body: JSON.stringify({ token: "some-token", platform: "blackberry" }),
      });
      expect(badPlatformRes.status).toBe(400);
      const badPlatformBody = (await badPlatformRes.json()) as { error?: string };
      expect(badPlatformBody.error).toBe("INVALID_PUSH_PLATFORM");

      // Overlong token (> 4096 chars) is rejected with 400 INVALID_PUSH_TOKEN.
      await expect(pushApi.setPushToken("x".repeat(4097))).rejects.toSatisfy(
        (err: unknown) => err instanceof ApiError && err.status === 400,
      );

      // Clearing with empty/null succeeds (204), then re-register before logout.
      await pushApi.setPushToken(null);
      await pushApi.setPushToken("perf04-token-before-logout");

      // Probe still reports fcm_not_configured on default single-node server.
      const probe = await pushApi.probePush();
      expect(probe.fcmConfigured).toBe(false);
      expect(probe.reason).toBe("fcm_not_configured");

      // Logout clears push token in Postgres and invalidates the session.
      const oldAccessToken = await stack.authStore.getAccessToken();
      expect(oldAccessToken).toBeTruthy();
      await new AuthApi(stack.apiClient).logout();

      const afterLogoutRes = await fetch(`${API_BASE}/v1/devices/me/push-token`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${oldAccessToken}`,
          "X-Gdot-Client": "0.4.0",
        },
        body: JSON.stringify({ token: "should-fail-after-logout" }),
      });
      expect(afterLogoutRes.status).toBe(401);
    } finally {
      await stack.syncService.stop();
    }
  });
});
