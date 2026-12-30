import {
  sendSealedDirectControl,
  sendSealedOwnDeviceControl,
  type SealedDirectControlDeps,
  type SealedOwnDeviceControlDeps,
} from "@/lib/session/sealed-sender/sealed-control-transport";

export type DirectProfileControlDeps = SealedDirectControlDeps;
export type OwnProfileControlDeps = SealedOwnDeviceControlDeps;

/**
 * Sends a hidden profile or status control message to a peer strictly via sealed sender.
 * Never routes through the 1:1 chat sender (avoiding first-contact consent and per-chat
 * identified delivery) and never falls back to identified messagesApi.send.
 */
export async function sendDirectProfileControl(
  deps: DirectProfileControlDeps,
  peerUserId: string,
  plaintext: string,
): Promise<void> {
  return sendSealedDirectControl(deps, peerUserId, plaintext);
}

/**
 * Sends a hidden profile or status sync message to one of the user's own other devices
 * strictly via sealed sender.
 */
export async function sendOwnProfileControl(
  deps: OwnProfileControlDeps,
  deviceId: string,
  plaintext: string,
): Promise<void> {
  return sendSealedOwnDeviceControl(deps, deviceId, plaintext);
}
