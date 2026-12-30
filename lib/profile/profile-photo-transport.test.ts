import { describe, expect, it, vi } from "vitest";
import { PeerSealedDeliveryPendingError } from "@/lib/session/sealed-sender-service";
import { sendDirectProfileControl, sendOwnProfileControl } from "./profile-photo-transport";

function fakeOutgoing(recipientUserId: string, recipientDeviceId: string) {
  return {
    recipientUserId,
    recipientDeviceId,
    messageType: 3,
    ciphertextBase64: "AAAA",
  };
}

function makeSealed(impl?: (p: ReturnType<typeof fakeOutgoing>) => Promise<{ envelopeId: string } | null>) {
  return {
    isConfigured: vi.fn(() => true),
    sendSealedMessageOrThrow: vi.fn(
      impl ?? (async () => ({ envelopeId: crypto.randomUUID() })),
    ),
  };
}

describe("sendDirectProfileControl (sealed-only)", () => {
  it("encrypts and sends strictly via sealed sender to every active peer device", async () => {
    const peerId = crypto.randomUUID();
    const dev1 = crypto.randomUUID();
    const dev2 = crypto.randomUUID();
    const sendableDevices = vi.fn(async () => [{ deviceId: dev1 }, { deviceId: dev2 }]);
    const encryptOutgoing = vi.fn(async (uid: string, did: string) => fakeOutgoing(uid, did));
    const sealed = makeSealed();

    await sendDirectProfileControl(
      { sendableDevices, encryptOutgoing, getSealedSender: () => sealed },
      peerId,
      "payload-1",
    );

    expect(sendableDevices).toHaveBeenCalledWith(peerId);
    expect(encryptOutgoing).toHaveBeenCalledTimes(2);
    expect(sealed.sendSealedMessageOrThrow).toHaveBeenCalledTimes(2);
    expect(sealed.sendSealedMessageOrThrow).toHaveBeenCalledWith(fakeOutgoing(peerId, dev1));
    expect(sealed.sendSealedMessageOrThrow).toHaveBeenCalledWith(fakeOutgoing(peerId, dev2));
  });

  it("throws when sealed sender is unconfigured and never attempts identified delivery", async () => {
    const peerId = crypto.randomUUID();
    const sendableDevices = vi.fn(async () => [{ deviceId: crypto.randomUUID() }]);
    const sealed = {
      isConfigured: vi.fn(() => false),
      sendSealedMessageOrThrow: vi.fn(),
    };

    await expect(
      sendDirectProfileControl(
        { sendableDevices, encryptOutgoing: vi.fn(), getSealedSender: () => sealed },
        peerId,
        "payload-2",
      ),
    ).rejects.toThrow(/Sealed sender is not configured/i);
    expect(sendableDevices).not.toHaveBeenCalled();
    expect(sealed.sendSealedMessageOrThrow).not.toHaveBeenCalled();
  });

  it("throws when a peer device is missing a delivery key so caller keeps share pending", async () => {
    const peerId = crypto.randomUUID();
    const dev1 = crypto.randomUUID();
    const dev2 = crypto.randomUUID();
    const sealed = makeSealed(async (p) => {
      if (p.recipientDeviceId === dev2) {
        throw new PeerSealedDeliveryPendingError("missing_key_closed", peerId, dev2, "no dk");
      }
      return { envelopeId: crypto.randomUUID() };
    });

    await expect(
      sendDirectProfileControl(
        {
          sendableDevices: async () => [{ deviceId: dev1 }, { deviceId: dev2 }],
          encryptOutgoing: async (uid, did) => fakeOutgoing(uid, did),
          getSealedSender: () => sealed,
        },
        peerId,
        "payload-3",
      ),
    ).rejects.toBeInstanceOf(PeerSealedDeliveryPendingError);

    // Still delivered sealed to the device that did have a dk.
    expect(sealed.sendSealedMessageOrThrow).toHaveBeenCalledTimes(2);
  });

  it("throws when no sendable devices exist", async () => {
    const peerId = crypto.randomUUID();
    await expect(
      sendDirectProfileControl(
        {
          sendableDevices: async () => [],
          encryptOutgoing: vi.fn(),
          getSealedSender: () => makeSealed(),
        },
        peerId,
        "payload-4",
      ),
    ).rejects.toThrow(/No sendable devices/i);
  });
});

describe("sendOwnProfileControl (sealed-only)", () => {
  it("sends own-device sync strictly via sealed sender", async () => {
    const userId = crypto.randomUUID();
    const localDev = crypto.randomUUID();
    const otherDev = crypto.randomUUID();
    const sealed = makeSealed();
    const encryptOutgoing = vi.fn(async (uid: string, did: string) => fakeOutgoing(uid, did));

    await sendOwnProfileControl(
      {
        getLocalIdentity: async () => ({ userId, deviceId: localDev }),
        encryptOutgoing,
        getSealedSender: () => sealed,
      },
      otherDev,
      "own-sync",
    );

    expect(encryptOutgoing).toHaveBeenCalledWith(userId, otherDev, "own-sync");
    expect(sealed.sendSealedMessageOrThrow).toHaveBeenCalledWith(fakeOutgoing(userId, otherDev));
  });

  it("throws when own-device sealed delivery is unavailable or unconfigured", async () => {
    const userId = crypto.randomUUID();
    const localDev = crypto.randomUUID();
    const otherDev = crypto.randomUUID();
    await expect(
      sendOwnProfileControl(
        {
          getLocalIdentity: async () => ({ userId, deviceId: localDev }),
          encryptOutgoing: async (uid, did) => fakeOutgoing(uid, did),
          getSealedSender: () => null,
        },
        otherDev,
        "own-sync",
      ),
    ).rejects.toThrow(/Sealed sender is not configured/i);
  });
});
