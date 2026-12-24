/**
 * N4-09 Option 3 live server E2E test:
 * Verifies split-scope token issuance, fail-closed 403 enforcement for notify tokens on normal
 * REST endpoints and /hubs/messages, content-free wake delivery on /hubs/notify, and immediate
 * revocation of both full and notify tokens on logout.
 */
import { HubConnectionBuilder, HttpTransportType } from "@microsoft/signalr";
import { describe, expect, inject, it } from "vitest";

import { ApiClient, ApiError } from "@/lib/api/api-client";
import { AuthApi } from "@/lib/api/auth-api";
import { DevicesApi } from "@/lib/api/devices-api";
import { GroupsApi } from "@/lib/api/groups-api";
import { MessagesApi } from "@/lib/api/messages-api";
import { withClientVersionQuery } from "@/lib/api/signalr-client";
import { CLIENT_VERSION } from "@/lib/config";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { createClientStack, uniqueUsername } from "@/lib/test/server-e2e/client-stack";

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const part = jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(globalThis.atob(part)) as Record<string, unknown>;
}

describe("Split-scope auth tokens (live server E2E)", () => {
  it("issues disjoint full/notify tokens, blocks notify on REST+/hubs/messages, delivers wake on /hubs/notify, and revokes both on logout", async () => {
    const alice = await createClientStack(uniqueUsername("split_alice"));
    const bob = await createClientStack(uniqueUsername("split_bob"));

    const fullAccess = (await alice.authStore.getAccessToken())!;
    const notifyToken = (await alice.authStore.getNotifyToken())!;
    expect(fullAccess).toBeTruthy();
    expect(notifyToken).toBeTruthy();

    const fullScopes = String(decodeJwtPayload(fullAccess).scope ?? "").split(" ");
    const notifyScopes = String(decodeJwtPayload(notifyToken).scope ?? "").split(" ");
    expect(fullScopes).not.toContain("notify");
    expect(notifyScopes).toEqual(["notify"]);

    // Full token can mint/rotate a fresh notify token.
    const minted = await new AuthApi(alice.apiClient).issueNotifyToken();
    expect(minted.notifyToken).toBeTruthy();
    expect(String(decodeJwtPayload(minted.notifyToken).scope ?? "")).toBe("notify");

    // Client holding ONLY the notify token is rejected with 403 across normal REST endpoints.
    const notifyOnlyStore = new MemoryAuthStore();
    await notifyOnlyStore.setTokens({
      accessToken: notifyToken,
      refreshToken: "offline.none",
      accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      userId: alice.userId,
      deviceId: alice.deviceId,
    });
    const notifyClient = new ApiClient(notifyOnlyStore);

    await expect(new MessagesApi(notifyClient).getPending(10)).rejects.toSatisfy(
      (e: unknown) => e instanceof ApiError && e.status === 403,
    );
    await expect(new DevicesApi(notifyClient).listMyDevices()).rejects.toSatisfy(
      (e: unknown) => e instanceof ApiError && e.status === 403,
    );
    await expect(new GroupsApi(notifyClient).listMine()).rejects.toSatisfy(
      (e: unknown) => e instanceof ApiError && e.status === 403,
    );
    await expect(new AuthApi(notifyClient).logout()).rejects.toSatisfy(
      (e: unknown) => e instanceof ApiError && e.status === 403,
    );
    await expect(new AuthApi(notifyClient).issueNotifyToken()).rejects.toSatisfy(
      (e: unknown) => e instanceof ApiError && e.status === 403,
    );

    // Notify token cannot be used as a refresh token to escalate to full scope.
    await expect(new AuthApi(new ApiClient(new MemoryAuthStore())).refresh(notifyToken)).rejects.toSatisfy(
      (e: unknown) => e instanceof ApiError && e.status === 401,
    );

    const apiBase = inject("apiUrl").replace(/\/v1\/?$/, "");

    // Notify token is rejected on /hubs/messages.
    const notifyOnMessages = new HubConnectionBuilder()
      .withUrl(withClientVersionQuery(apiBase + "/hubs/messages", CLIENT_VERSION), {
        transport: HttpTransportType.WebSockets,
        skipNegotiation: true,
        accessTokenFactory: () => notifyToken,
      })
      .build();
    await expect(notifyOnMessages.start()).rejects.toBeTruthy();

    // Full token is rejected on /hubs/notify.
    const fullOnNotify = new HubConnectionBuilder()
      .withUrl(withClientVersionQuery(apiBase + "/hubs/notify", CLIENT_VERSION), {
        transport: HttpTransportType.WebSockets,
        skipNegotiation: true,
        accessTokenFactory: () => fullAccess,
      })
      .build();
    await expect(fullOnNotify.start()).rejects.toBeTruthy();

    // Notify token connects to /hubs/notify and receives content-free wake ping when Bob sends a message.
    const notifyHub = new HubConnectionBuilder()
      .withUrl(withClientVersionQuery(apiBase + "/hubs/notify", CLIENT_VERSION), {
        transport: HttpTransportType.WebSockets,
        skipNegotiation: true,
        accessTokenFactory: () => notifyToken,
      })
      .build();

    const wakePromise = new Promise<Record<string, unknown>>((resolve) => {
      notifyHub.on("EnvelopeAvailable", (payload: Record<string, unknown>) => resolve(payload));
    });
    const closedPromise = new Promise<void>((resolve) => {
      notifyHub.onclose(() => resolve());
    });

    await notifyHub.start();

    try {
      await new MessagesApi(bob.apiClient).send({
        recipientUserId: alice.userId,
        recipientDeviceId: alice.deviceId,
        messageType: 3,
        ciphertextBase64: Buffer.from("opaque-ciphertext").toString("base64"),
      });

      const wake = await Promise.race([
        wakePromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("wake timeout")), 10_000)),
      ]);
      expect(wake.wake).toBe(true);
      expect(wake.envelopeId).toBeUndefined();
      expect(wake.senderId).toBeUndefined();

      // Logout with full token immediately closes /hubs/notify and kills both tokens.
      await new AuthApi(alice.apiClient).logout();

      await Promise.race([
        closedPromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("close timeout")), 10_000)),
      ]);

      // Reconnecting to /hubs/notify with the revoked notify token fails immediately.
      const retryNotify = new HubConnectionBuilder()
        .withUrl(withClientVersionQuery(apiBase + "/hubs/notify", CLIENT_VERSION), {
          transport: HttpTransportType.WebSockets,
          skipNegotiation: true,
          accessTokenFactory: () => notifyToken,
        })
        .build();
      await expect(retryNotify.start()).rejects.toBeTruthy();
    } finally {
      await notifyHub.stop().catch(() => undefined);
    }
  }, 30_000);
});
