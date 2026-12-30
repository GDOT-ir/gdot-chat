import { describe, expect, it, vi } from "vitest";
import { PeerSealedDeliveryPendingError } from "@/lib/session/sealed-sender-service";
import {
  sendSealedDirectControl,
  sendSealedOwnDeviceControl,
} from "./sealed-control-transport";

function makePayload(uid: string, did: string) {
  return {
    recipientUserId: uid,
    recipientDeviceId: did,
    messageType: 3,
    ciphertextBase64: "BBBB",
  };
}

describe("sealed-control-transport", () => {
  it("refuses delivery when sealed sender returns null envelope", async () => {
    const uid = crypto.randomUUID();
    const did = crypto.randomUUID();
    await expect(
      sendSealedDirectControl(
        {
          sendableDevices: async () => [{ deviceId: did }],
          encryptOutgoing: async (u, d) => makePayload(u, d),
          getSealedSender: () => ({
            isConfigured: () => true,
            sendSealedMessageOrThrow: async () => null,
          }),
        },
        uid,
        "revocation",
      ),
    ).rejects.toThrow(/refusing identified delivery/i);
  });

  it("refuses own-device delivery when peer device is unsupported", async () => {
    const uid = crypto.randomUUID();
    const localDid = crypto.randomUUID();
    const targetDid = crypto.randomUUID();
    await expect(
      sendSealedOwnDeviceControl(
        {
          getLocalIdentity: async () => ({ userId: uid, deviceId: localDid }),
          encryptOutgoing: async (u, d) => makePayload(u, d),
          getSealedSender: () => ({
            isConfigured: () => true,
            sendSealedMessageOrThrow: async () => {
              throw new PeerSealedDeliveryPendingError("unsupported", uid, targetDid, "unsupported");
            },
          }),
        },
        targetDid,
        "status-sync",
      ),
    ).rejects.toBeInstanceOf(PeerSealedDeliveryPendingError);
  });

  it("silently returns on own-device sync when no local identity exists", async () => {
    const sendSealedMessageOrThrow = vi.fn();
    await sendSealedOwnDeviceControl(
      {
        getLocalIdentity: async () => null,
        encryptOutgoing: vi.fn(),
        getSealedSender: () => ({ isConfigured: () => true, sendSealedMessageOrThrow }),
      },
      crypto.randomUUID(),
      "sync",
    );
    expect(sendSealedMessageOrThrow).not.toHaveBeenCalled();
  });
});
