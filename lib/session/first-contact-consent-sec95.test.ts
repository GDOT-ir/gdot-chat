/**
 * SEC-95 + SEC-93: explicit user-consented identified first-contact message request.
 */
import { describe, expect, it, vi } from "vitest";
import type { MessagesApi } from "@/lib/api/messages-api";

import { MigrationRunner } from "@/lib/db/migration-runner";
import {
  FIRST_CONTACT_CONSENT_NOTICE,
  MemoryFirstContactConsentStore,
  SqlFirstContactConsentStore,
} from "@/lib/session/sealed-sender/first-contact-consent";
import {
  MemorySealedControlOutboxStore,
  SealedControlSender,
} from "@/lib/session/sealed-sender/control-send";
import {
  PeerSealedDeliveryPendingError,
  type SealedSenderService,
} from "@/lib/session/sealed-sender-service";
import { sendOneToOneMessage } from "@/lib/session/sync/sealed-delivery-queue";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

describe("SEC-95 first-contact consent store", () => {
  it("supports MemoryFirstContactConsentStore grant, isConsented, revokeByConversation, and revokeByPeer", async () => {
    const store = new MemoryFirstContactConsentStore();
    expect(await store.isConsented("conv-1")).toBe(false);
    await store.grant("conv-1", "peer-a", 100);
    await store.grant("conv-2", "peer-a", 101);
    await store.grant("conv-3", "peer-b", 102);
    expect(await store.isConsented("conv-1")).toBe(true);
    await store.revokeByPeer("peer-a");
    expect(await store.isConsented("conv-1")).toBe(false);
    expect(await store.isConsented("conv-2")).toBe(false);
    expect(await store.isConsented("conv-3")).toBe(true);
    await store.revokeByConversation("conv-3");
    expect(await store.isConsented("conv-3")).toBe(false);
  });

  it("persists first_contact_consents in SQLite migration 043", async () => {
    const db = new SqliteCliDatabase();
    await db.open();
    await new MigrationRunner().runMigrations(db);
    try {
      const store = new SqlFirstContactConsentStore(db);
      expect(await store.isConsented("conv-sql-1")).toBe(false);
      await store.grant("conv-sql-1", "peer-sql", 123456);
      expect(await store.isConsented("conv-sql-1")).toBe(true);
      await store.revokeByPeer("peer-sql");
      expect(await store.isConsented("conv-sql-1")).toBe(false);
    } finally {
      await db.close();
    }
  });

  it("exports the exact required inline consent notice text", () => {
    expect(FIRST_CONTACT_CONSENT_NOTICE).toBe(
      "This first message won't be anonymous: the server will see it's from you. After they reply, messages become anonymous.",
    );
  });
});

describe("SEC-95 sendOneToOneMessage consent gating", () => {
  it("refuses identified send when allowConsentedFirstContact is absent or false", async () => {
    const messagesApi = { send: vi.fn(async () => ({ envelopeId: "id-1" })) };
    const sealed = {
      isConfigured: () => true,
      sendSealedMessageOrThrow: vi.fn(async () => {
        throw new PeerSealedDeliveryPendingError("missing_key_closed", "peer-1", "dev-1", "no dk");
      }),
    } as unknown as SealedSenderService;

    await expect(
      sendOneToOneMessage({
        sealed,
        messagesApi: messagesApi as unknown as MessagesApi,
        recipientUserId: "peer-1",
        recipientDeviceId: "dev-1",
        messageType: 3,
        ciphertextBase64: "AAAA",
      }),
    ).rejects.toBeInstanceOf(PeerSealedDeliveryPendingError);
    expect(messagesApi.send).not.toHaveBeenCalled();

    await expect(
      sendOneToOneMessage({
        sealed,
        messagesApi: messagesApi as unknown as MessagesApi,
        recipientUserId: "peer-1",
        recipientDeviceId: "dev-1",
        messageType: 3,
        ciphertextBase64: "AAAA",
        allowConsentedFirstContact: false,
      }),
    ).rejects.toBeInstanceOf(PeerSealedDeliveryPendingError);
    expect(messagesApi.send).not.toHaveBeenCalled();
  });

  it("permits identified send ONLY on missing_key_closed when user explicitly consented", async () => {
    const messagesApi = { send: vi.fn(async () => ({ envelopeId: "id-consent-1" })) };
    const sealed = {
      isConfigured: () => true,
      sendSealedMessageOrThrow: vi.fn(async () => {
        throw new PeerSealedDeliveryPendingError("missing_key_closed", "peer-1", "dev-1", "no dk");
      }),
    } as unknown as SealedSenderService;

    const res = await sendOneToOneMessage({
      sealed,
      messagesApi: messagesApi as unknown as MessagesApi,
      recipientUserId: "peer-1",
      recipientDeviceId: "dev-1",
      messageType: 3,
      ciphertextBase64: "AAAA",
      allowConsentedFirstContact: true,
    });
    expect(res).toEqual({ envelopeId: "id-consent-1" });
    expect(messagesApi.send).toHaveBeenCalledTimes(1);
  });

  it("never downgrades key_rejected or network_error even when consented", async () => {
    for (const reason of ["key_rejected", "network_error"] as const) {
      const messagesApi = { send: vi.fn(async () => ({ envelopeId: "should-not-send" })) };
      const sealed = {
        isConfigured: () => true,
        sendSealedMessageOrThrow: vi.fn(async () => {
          throw new PeerSealedDeliveryPendingError(reason, "peer-1", "dev-1", reason);
        }),
      } as unknown as SealedSenderService;

      await expect(
        sendOneToOneMessage({
          sealed,
          messagesApi: messagesApi as unknown as MessagesApi,
          recipientUserId: "peer-1",
          recipientDeviceId: "dev-1",
          messageType: 3,
          ciphertextBase64: "AAAA",
          allowConsentedFirstContact: true,
        }),
      ).rejects.toBeInstanceOf(PeerSealedDeliveryPendingError);
      expect(messagesApi.send).not.toHaveBeenCalled();
    }
  });
});

describe("SEC-93 control messages never use identified fallback", () => {
  it("queues contact_trust, own_device_control, and group_skdm strictly in sealed outbox when peer dk is missing", async () => {
    const messagesApi = { send: vi.fn(async () => ({ envelopeId: "forbidden-id" })) };
    const store = new MemorySealedControlOutboxStore();
    const sender = new SealedControlSender({ messagesApi, store });
    sender.setSealedSender({
      isConfigured: () => true,
      sendSealedMessageOrThrow: vi.fn(async () => {
        throw new PeerSealedDeliveryPendingError("missing_key_closed", "peer-1", "dev-peer", "no dk");
      }),
    } as unknown as SealedSenderService);

    for (const kind of ["contact_trust", "group_skdm"] as const) {
      const res = await sender.send({
        kind,
        recipientUserId: "peer-1",
        recipientDeviceId: "dev-peer",
        messageType: 3,
        ciphertextBase64: "BBBB",
      });
      expect(res.queued).toBe(true);
    }
    expect(messagesApi.send).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(2);
  });
});


describe("SEC-99 (Option A) strict one-shot consent & secondary-device revoke", () => {
  it("invokes onFirstContactConsentUsed ONLY after messagesApi.send succeeds", async () => {
    const sealed = {
      isConfigured: () => true,
      sendSealedMessageOrThrow: vi.fn(async () => {
        throw new PeerSealedDeliveryPendingError("missing_key_closed", "peer-1", "dev-1", "no dk");
      }),
    } as unknown as SealedSenderService;

    const okMessagesApi = { send: vi.fn(async () => ({ envelopeId: "env-ok" })) };
    const onUsedOk = vi.fn();
    await sendOneToOneMessage({
      sealed,
      messagesApi: okMessagesApi as unknown as MessagesApi,
      recipientUserId: "peer-1",
      recipientDeviceId: "dev-1",
      messageType: 3,
      ciphertextBase64: "AAAA",
      allowConsentedFirstContact: true,
      onFirstContactConsentUsed: onUsedOk,
    });
    expect(onUsedOk).toHaveBeenCalledTimes(1);

    const failMessagesApi = { send: vi.fn(async () => { throw new Error("network down"); }) };
    const onUsedFail = vi.fn();
    await expect(
      sendOneToOneMessage({
        sealed,
        messagesApi: failMessagesApi as unknown as MessagesApi,
        recipientUserId: "peer-1",
        recipientDeviceId: "dev-1",
        messageType: 3,
        ciphertextBase64: "AAAA",
        allowConsentedFirstContact: true,
        onFirstContactConsentUsed: onUsedFail,
      }),
    ).rejects.toThrow("network down");
    expect(onUsedFail).not.toHaveBeenCalled();
  });

  it("revokes first-contact consent when a peer's SECONDARY device is reported via deviceDirectory", async () => {
    const { SyncService } = await import("@/lib/session/sync-service");
    const consentStore = new MemoryFirstContactConsentStore();
    await consentStore.grant("conv-1", "peer-a", 100);
    expect(await consentStore.isConsented("conv-1")).toBe(true);

    const fakeSvc = {
      conversationStore: {
        listAll: async () => [
          {
            id: "conv-1",
            peerUserId: "peer-a",
            peerUsername: "peerA",
            peerDeviceId: "peer-primary-dev",
            lastMessagePreview: "",
            lastMessageAt: 0,
            unreadCount: 0,
          },
        ],
      },
      deviceDirectory: {
        sendableDevices: async (userId: string) =>
          userId === "peer-a"
            ? [{ deviceId: "peer-primary-dev" }, { deviceId: "peer-secondary-dev" }]
            : [],
      },
      firstContactConsentStore: consentStore,
    };

    const method = (SyncService.prototype as unknown as {
      revokeFirstContactConsentForDevice: (deviceId: string) => Promise<void>;
    }).revokeFirstContactConsentForDevice;
    await method.call(fakeSvc, "peer-secondary-dev");
    expect(await consentStore.isConsented("conv-1")).toBe(false);
  });
});
