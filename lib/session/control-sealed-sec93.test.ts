/**
 * SEC-93: contact-trust / own-device control sends (sendSignal) and group sender-key
 * distributions (distribute) route strictly through sealed sender + durable queue when
 * sealed sender is configured, never falling back to identified messagesApi.send.
 */
import { describe, expect, it, vi } from "vitest";

import {
  MemorySealedControlOutboxStore,
  SealedControlSender,
} from "@/lib/session/sealed-sender/control-send";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";

describe("SEC-93 SealedControlSender", () => {
  it("sends strictly sealed when configured and peer key is available", async () => {
    const messagesApi = { send: vi.fn(async () => ({ envelopeId: "id-env" })) };
    const store = new MemorySealedControlOutboxStore();
    const sender = new SealedControlSender({ messagesApi, store });
    const sendSealedMessageOrThrow = vi.fn(async () => ({ envelopeId: "sealed-env-1" }));
    sender.setSealedSender({
      isConfigured: () => true,
      sendSealedMessageOrThrow,
    } as unknown as SealedSenderService);

    const res = await sender.send({
      kind: "contact_trust",
      recipientUserId: "u1",
      recipientDeviceId: "d1",
      messageType: 3,
      ciphertextBase64: "Y2lwaGVy",
    });
    expect(res).toEqual({ queued: false, envelopeId: "sealed-env-1" });
    expect(sendSealedMessageOrThrow).toHaveBeenCalledTimes(1);
    expect(messagesApi.send).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(0);
  });

  it("queues contact_trust and group_skdm on missing key or sealed error without identified fallback, then flushes on device key", async () => {
    let now = 1_000_000;
    const messagesApi = { send: vi.fn(async () => ({ envelopeId: "forbidden" })) };
    const store = new MemorySealedControlOutboxStore();
    const sender = new SealedControlSender({ messagesApi, store, clock: () => now });
    const sendSealedMessageOrThrow = vi
      .fn()
      .mockRejectedValueOnce(new Error("missing peer delivery key"))
      .mockRejectedValueOnce(new Error("401 rejected"));
    sender.setSealedSender({
      isConfigured: () => true,
      sendSealedMessageOrThrow,
    } as unknown as SealedSenderService);

    const r1 = await sender.send({
      kind: "contact_trust",
      recipientUserId: "u1",
      recipientDeviceId: "dev-a",
      messageType: 3,
      ciphertextBase64: "Y3Q=",
    });
    const r2 = await sender.send({
      kind: "group_skdm",
      recipientUserId: "u2",
      recipientDeviceId: "dev-b",
      messageType: 3,
      ciphertextBase64: "c2tkbQ==",
    });

    expect(r1.queued).toBe(true);
    expect(r2.queued).toBe(true);
    expect(store.rows.size).toBe(2);
    expect(messagesApi.send).not.toHaveBeenCalled();

    // Before backoff elapses, generic flush waits without hitting server.
    now += 5_000;
    expect(await sender.flush()).toEqual({ flushed: 0, waiting: 0 });
    expect(store.rows.size).toBe(2);

    // Device-targeted flush fires immediately once dev-a's delivery key arrives.
    sendSealedMessageOrThrow.mockResolvedValueOnce({ envelopeId: "sealed-ct-ok" });
    expect(await sender.flush("dev-a")).toEqual({ flushed: 1, waiting: 0 });
    expect(store.rows.size).toBe(1);

    // Backoff flush delivers queued group_skdm strictly sealed.
    now += 10_000;
    sendSealedMessageOrThrow.mockResolvedValueOnce({ envelopeId: "sealed-skdm-ok" });
    expect(await sender.flush()).toEqual({ flushed: 1, waiting: 0 });
    expect(store.rows.size).toBe(0);
    expect(messagesApi.send).not.toHaveBeenCalled();
  });

  it("uses identified messagesApi.send ONLY when sealed sender is explicitly not configured", async () => {
    const messagesApi = { send: vi.fn(async () => ({ envelopeId: "id-env-ok" })) };
    const store = new MemorySealedControlOutboxStore();
    const sender = new SealedControlSender({ messagesApi, store });
    sender.setSealedSender({
      isConfigured: () => false,
      sendSealedMessageOrThrow: vi.fn(),
    } as unknown as SealedSenderService);

    const res = await sender.send({
      kind: "contact_trust",
      recipientUserId: "u1",
      recipientDeviceId: "d1",
      messageType: 3,
      ciphertextBase64: "Y2lwaGVy",
    });
    expect(res).toEqual({ queued: false, envelopeId: "id-env-ok" });
    expect(messagesApi.send).toHaveBeenCalledTimes(1);
    expect(store.rows.size).toBe(0);
  });
});
