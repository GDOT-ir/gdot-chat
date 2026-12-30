import type { Conversation } from "@/lib/db/types";

export interface DirectProfileControlDeps<TPayload = unknown> {
  getConversationByPeer: (peerUserId: string) => Promise<Conversation | null>;
  encryptAndPost: (conv: Conversation, plaintext: string) => Promise<unknown>;
  sendableDevices: (peerUserId: string) => Promise<{ deviceId: string }[]>;
  encryptOutgoing: (peerUserId: string, deviceId: string, plaintext: string) => Promise<TPayload>;
  sendMessage: (payload: TPayload) => Promise<unknown>;
}

/**
 * Sends a hidden profile control message to a peer.
 * Uses the existing 1:1 conversation when present; otherwise falls back to encrypting
 * directly to every verified, non-revoked device of peerUserId (group-only peers,
 * message-request senders, and revocations) and throws if none succeed.
 */
export async function sendDirectProfileControl<TPayload = unknown>(
  deps: DirectProfileControlDeps<TPayload>,
  peerUserId: string,
  plaintext: string,
): Promise<void> {
  const conv = await deps.getConversationByPeer(peerUserId);
  if (conv) {
    await deps.encryptAndPost(conv, plaintext);
    return;
  }
  const devices = await deps.sendableDevices(peerUserId);
  if (devices.length === 0) {
    throw new Error(`No sendable devices for peer ${peerUserId}`);
  }
  let sent = 0;
  let lastErr: unknown = null;
  for (const d of devices) {
    try {
      const payload = await deps.encryptOutgoing(peerUserId, d.deviceId, plaintext);
      await deps.sendMessage(payload);
      sent++;
    } catch (err) {
      lastErr = err;
    }
  }
  if (sent === 0) {
    throw lastErr ?? new Error(`Failed to send profile control to peer ${peerUserId}`);
  }
}
