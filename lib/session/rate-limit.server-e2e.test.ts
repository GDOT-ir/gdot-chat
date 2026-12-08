/**
 * BUG-02 end to end: a dedicated API instance (same throwaway Postgres) with tight limits.
 * Real client stacks, real libsignal. One noisy device hitting its limit must not throttle
 * other users or the same user's other device.
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { ApiError } from "@/lib/api/api-client";
import { startApi, type ApiInstance } from "@/lib/test/server-e2e/api-process";
import { createClientStack, type ClientStack } from "@/lib/test/server-e2e/client-stack";

let api: ApiInstance;

beforeAll(async () => {
  api = await startApi({
    environment: "Testing",
    connectionString: inject("pgConnectionString"),
    env: {
      Jwt__SigningKey: randomBytes(32).toString("hex"),
      // Accounts are MIK accounts (Phase 1 step 7): the identity flag + a KT key are required.
      Identity__MultiDeviceEnabled: "true",
      Kt__SigningKey: randomBytes(32).toString("base64"),
      RateLimits__MessagesSendPermitLimit: "3",
      RateLimits__UsersSearchPermitLimit: "2",
    },
  });
});

afterAll(async () => {
  await api?.stop();
});

async function sendRaw(from: ClientStack, to: ClientStack, text: string): Promise<"ok" | 429> {
  const payload = await from.signalService.encryptOutgoing(to.userId, to.deviceId, text);
  try {
    await from.messagesApi.send({
      recipientUserId: payload.recipientUserId,
      recipientDeviceId: payload.recipientDeviceId,
      messageType: payload.messageType,
      ciphertextBase64: payload.ciphertextBase64,
    });
    return "ok";
  } catch (e) {
    if (e instanceof ApiError && e.status === 429) return 429;
    throw e;
  }
}

describe("BUG-02 per-user / per-device rate limits (server e2e)", () => {
  it("a noisy device is throttled alone: peers and the user's other device keep sending", async () => {
    const baseUrl = api.apiUrl;
    const phone = await createClientStack("rlphone", { baseUrl });
    const tablet = await createClientStack("rltablet", { baseUrl, linkFrom: phone });
    const bob = await createClientStack("rlbob", { baseUrl });

    const results: ("ok" | 429)[] = [];
    for (let i = 0; i < 5; i++) results.push(await sendRaw(phone, bob, `phone-${i}`));
    expect(results).toEqual(["ok", "ok", "ok", 429, 429]);

    expect(await sendRaw(bob, phone, "bob->phone")).toBe("ok");
    expect(await sendRaw(tablet, bob, "tablet->bob")).toBe("ok");

    const pending = await bob.messagesApi.getPending();
    expect(pending.filter((e) => e.senderDeviceId === phone.deviceId)).toHaveLength(3);
    expect(pending.filter((e) => e.senderDeviceId === tablet.deviceId)).toHaveLength(1);
  });

  it("user search is limited per user, not globally", async () => {
    const baseUrl = api.apiUrl;
    const a = await createClientStack("rlsearcha", { baseUrl });
    const b = await createClientStack("rlsearchb", { baseUrl });
    await a.usersApi.search("e2e");
    await a.usersApi.search("e2e");
    await expect(a.usersApi.search("e2e")).rejects.toMatchObject({ status: 429 });
    await expect(b.usersApi.search("e2e")).resolves.toBeInstanceOf(Array);
    await expect(b.usersApi.search("e2e")).resolves.toBeInstanceOf(Array);
  });
});
