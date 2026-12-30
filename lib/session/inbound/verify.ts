import { devWarn } from "@/lib/ui/logger";
import type { Conversation } from "@/lib/db/types";

import { SESSION_RESET_CLIENT_COOLDOWN_MS } from "./constants";
import type { InboundRuntime } from "./types";

export function emitMessageRequestsChanged(rt: InboundRuntime): void {
  try {
    rt.deps.onMessageRequestsChanged?.();
  } catch {
    // Never let UI listener errors break inbound sync.
  }
}

export async function isGroupPeer(
  rt: InboundRuntime,
  senderUserId: string | undefined): Promise<boolean> {
  if (senderUserId && ((rt.deps.ingestOwnDeviceControl && rt.deps.ingestSenderKeyDistribution) || rt.deps.ownSyncStore)) {
    const self = (await rt.deps.localUserId?.()) ?? null;
    if (self && self === senderUserId) return true;
  }
  if (
    !senderUserId ||
    !rt.deps.groupStore ||
    !rt.deps.ingestSenderKeyDistribution ||
    typeof rt.deps.groupStore.listActiveGroupIdsForMember !== "function"
  ) {
    return false;
  }
  const theirs = await rt.deps.groupStore.listActiveGroupIdsForMember(senderUserId);
  if (theirs.length === 0) return false;
  const localId = (await rt.deps.localUserId?.()) ?? null;
  if (!localId) return false;
  if (localId === senderUserId) return true;
  const mine = new Set(
    await rt.deps.groupStore.listActiveGroupIdsForMember(localId),
  );
  return theirs.some((g) => mine.has(g));
}


export async function touchGroupPreview(
  rt: InboundRuntime,
  groupId: string, preview: string, at: number): Promise<void> {
  const g = await rt.deps.groupStore?.getGroup(groupId);
  if (g && at >= g.lastMessageAt) await rt.deps.groupStore!.touchPreview(groupId, preview.slice(0, 120), at);
}


export async function findConversationForSender(
  rt: InboundRuntime,
  
  senderDeviceId: string,
  senderUserId?: string,
): Promise<Conversation | null> {
  const all = await rt.deps.conversationStore.listAll();
  const byDevice = all.find((c) => c.peerDeviceId === senderDeviceId);
  if (byDevice) return byDevice;
  // Multi-device: same peer user, different device — attach to existing conversation.
  if (senderUserId) {
    const byUser = all.find((c) => c.peerUserId === senderUserId);
    if (byUser) {
      const updated = { ...byUser, peerDeviceId: senderDeviceId };
      await rt.deps.conversationStore.upsert(updated);
      return updated;
    }
  }
  return null;
}

export async function maybeSendSessionReset(
  rt: InboundRuntime,
  
  peerDeviceId: string,
  now: number,
): Promise<void> {
  if (
    !rt.deps.sessionResetCooldown.canSend(
      peerDeviceId,
      now,
      SESSION_RESET_CLIENT_COOLDOWN_MS,
    )
  ) {
    return;
  }
  try {
    await rt.deps.sessionResetApi.request(peerDeviceId);
    rt.deps.sessionResetCooldown.markSent(peerDeviceId, now);
  } catch (e) {
    if (__DEV__) {
      devWarn(
        "[InboundEnvelopeProcessor] session reset request failed",
        e instanceof Error ? e.message : e,
      );
    }
  }
}
