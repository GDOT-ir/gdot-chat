/**
 * Sealed-only transport for hidden profile-photo and PIR online-status key shares
 * (both peer shares and own-device syncs).
 *
 * Security invariant:
 * - NEVER calls identified message delivery (has no dependency on messagesApi at all).
 * - NEVER routes through the 1:1 chat sender (which has consented first-contact and
 *   per-chat identified delivery branches).
 * - When sealed sender is unconfigured or any target device cannot receive a sealed
 *   message (missing dk, unsupported device, transient error), throws so the caller
 *   keeps the share in its durable pending state and retries on unlock / dk arrival.
 */

export interface SealedControlPayload {
  recipientUserId: string;
  recipientDeviceId: string;
  messageType: number;
  ciphertextBase64: string;
}

export interface SealedControlSenderLike {
  isConfigured(): boolean;
  sendSealedMessageOrThrow(
    params: SealedControlPayload,
  ): Promise<{ envelopeId: string } | null>;
}

export interface SealedDirectControlDeps {
  sendableDevices: (peerUserId: string) => Promise<{ deviceId: string }[]>;
  encryptOutgoing: (
    peerUserId: string,
    deviceId: string,
    plaintext: string,
  ) => Promise<SealedControlPayload>;
  getSealedSender: () => SealedControlSenderLike | null;
}

export interface SealedOwnDeviceControlDeps {
  getLocalIdentity: () => Promise<{ userId: string; deviceId: string } | null>;
  encryptOutgoing: (
    userId: string,
    deviceId: string,
    plaintext: string,
  ) => Promise<SealedControlPayload>;
  getSealedSender: () => SealedControlSenderLike | null;
}

function requireConfiguredSealedSender(
  getSealedSender: () => SealedControlSenderLike | null,
  context: string,
): SealedControlSenderLike {
  const sealed = getSealedSender();
  if (!sealed || !sealed.isConfigured()) {
    throw new Error(`Sealed sender is not configured; refusing identified ${context}`);
  }
  return sealed;
}

/**
 * Encrypts and delivers a hidden control payload to every active, verified device of
 * `peerUserId` strictly via sealed sender.
 *
 * If any device fails (e.g. missing delivery key or transient error), continues delivering
 * to the remaining devices and then throws so the caller keeps the share pending and
 * retries once the missing device's delivery key arrives.
 */
export async function sendSealedDirectControl(
  deps: SealedDirectControlDeps,
  peerUserId: string,
  plaintext: string,
): Promise<void> {
  const sealed = requireConfiguredSealedSender(deps.getSealedSender, "peer control delivery");
  const devices = await deps.sendableDevices(peerUserId);
  if (devices.length === 0) {
    throw new Error(`No sendable devices for peer ${peerUserId}`);
  }
  let lastErr: unknown = null;
  let failed = 0;
  for (const d of devices) {
    try {
      const payload = await deps.encryptOutgoing(peerUserId, d.deviceId, plaintext);
      const res = await sealed.sendSealedMessageOrThrow(payload);
      if (!res?.envelopeId) {
        throw new Error(
          `Sealed sender returned empty result for peer device ${d.deviceId}; refusing identified delivery`,
        );
      }
    } catch (err) {
      failed++;
      lastErr = err;
    }
  }
  if (failed > 0) {
    throw (
      lastErr ??
      new Error(`Failed to deliver sealed control to ${failed} device(s) of peer ${peerUserId}`)
    );
  }
}

/**
 * Encrypts and delivers a hidden own-device control payload strictly via sealed sender.
 * Never falls back to identified delivery.
 */
export async function sendSealedOwnDeviceControl(
  deps: SealedOwnDeviceControlDeps,
  targetDeviceId: string,
  plaintext: string,
): Promise<void> {
  const local = await deps.getLocalIdentity();
  if (!local) return;
  const sealed = requireConfiguredSealedSender(deps.getSealedSender, "own-device control delivery");
  const payload = await deps.encryptOutgoing(local.userId, targetDeviceId, plaintext);
  const res = await sealed.sendSealedMessageOrThrow(payload);
  if (!res?.envelopeId) {
    throw new Error(
      `Sealed sender returned empty result for own device ${targetDeviceId}; refusing identified delivery`,
    );
  }
}
