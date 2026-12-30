import { describe, expect, it, vi } from "vitest";
import type { Conversation } from "@/lib/db/types";
import { sendDirectProfileControl } from "./profile-photo-transport";

function fakeOutgoing(recipientUserId: string, recipientDeviceId: string) {
  return {
    recipientUserId,
    recipientDeviceId,
    messageType: 3,
    ciphertextBase64: "AAAA",
  };
}

describe("sendDirectProfileControl fallback", () => {
  it("uses existing 1:1 conversation via encryptAndPost when present", async () => {
    const peerId = crypto.randomUUID();
    const conv = { id: crypto.randomUUID(), peerUserId: peerId, peerUsername: "alice", peerDeviceId: crypto.randomUUID(), lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 } satisfies Conversation;
    const encryptAndPost = vi.fn(async () => undefined);
    const sendableDevices = vi.fn(async () => []);

    await sendDirectProfileControl(
      {
        getConversationByPeer: async () => conv,
        encryptAndPost,
        sendableDevices,
        encryptOutgoing: vi.fn(),
        sendMessage: vi.fn(),
      },
      peerId,
      "payload-1",
    );

    expect(encryptAndPost).toHaveBeenCalledWith(conv, "payload-1");
    expect(sendableDevices).not.toHaveBeenCalled();
  });

  it("falls back to sendableDevices (excluding revoked), encrypts, and sends to each active device", async () => {
    const peerId = crypto.randomUUID();
    const dev1 = crypto.randomUUID();
    const dev2 = crypto.randomUUID();
    const revokedDev = crypto.randomUUID();
    const allDevices = [
      { deviceId: dev1, status: "active" },
      { deviceId: revokedDev, status: "revoked" },
      { deviceId: dev2, status: "active" },
    ];
    const sendableDevices = vi.fn(async () => allDevices.filter((d) => d.status === "active"));
    const encryptOutgoing = vi.fn(async (uid: string, did: string) => fakeOutgoing(uid, did));
    const sendMessage = vi.fn(async () => undefined);

    await sendDirectProfileControl(
      {
        getConversationByPeer: async () => null,
        encryptAndPost: vi.fn(),
        sendableDevices,
        encryptOutgoing,
        sendMessage,
      },
      peerId,
      "payload-2",
    );

    expect(sendableDevices).toHaveBeenCalledWith(peerId);
    expect(encryptOutgoing).toHaveBeenCalledTimes(2);
    expect(encryptOutgoing).toHaveBeenCalledWith(peerId, dev1, "payload-2");
    expect(encryptOutgoing).toHaveBeenCalledWith(peerId, dev2, "payload-2");
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it("throws when sendableDevices returns no devices", async () => {
    const peerId = crypto.randomUUID();
    await expect(
      sendDirectProfileControl(
        {
          getConversationByPeer: async () => null,
          encryptAndPost: vi.fn(),
          sendableDevices: async () => [],
          encryptOutgoing: vi.fn(),
          sendMessage: vi.fn(),
        },
        peerId,
        "payload-3",
      ),
    ).rejects.toThrow(/No sendable devices/);
  });

  it("throws when all device sends fail, and succeeds if at least one device succeeds", async () => {
    const peerId = crypto.randomUUID();
    const dev1 = crypto.randomUUID();
    const dev2 = crypto.randomUUID();

    await expect(
      sendDirectProfileControl(
        {
          getConversationByPeer: async () => null,
          encryptAndPost: vi.fn(),
          sendableDevices: async () => [{ deviceId: dev1 }, { deviceId: dev2 }],
          encryptOutgoing: async (uid, did) => fakeOutgoing(uid, did),
          sendMessage: async () => {
            throw new Error("network down");
          },
        },
        peerId,
        "payload-4",
      ),
    ).rejects.toThrow("network down");

    let attempt = 0;
    const sendMessage = vi.fn(async () => {
      attempt++;
      if (attempt === 1) throw new Error("first failed");
    });
    await expect(
      sendDirectProfileControl(
        {
          getConversationByPeer: async () => null,
          encryptAndPost: vi.fn(),
          sendableDevices: async () => [{ deviceId: dev1 }, { deviceId: dev2 }],
          encryptOutgoing: async (uid, did) => fakeOutgoing(uid, did),
          sendMessage,
        },
        peerId,
        "payload-5",
      ),
    ).resolves.toBeUndefined();
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });
});
