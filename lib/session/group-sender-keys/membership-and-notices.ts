import { randomUUID } from "@/lib/crypto/random-id";
import type { SenderKeyState } from "@/lib/crypto/sender-keys";
import type { LocalMessage } from "@/lib/db/types";
import type { GroupControlEvent } from "@/lib/protocol/payload";
import {
  formatGroupSystemMessage,
  type GroupSystemEvent,
} from "@/lib/session/group-control-payload";
import { rotateGroupDeliveryKeyOnRemoval } from "./delivery-key-rotation";
import { rotateOwnSenderKey } from "./own-keys";
import {
  distributeOwnKey,
  requestCatchUp,
  shareOwnKeyWithUser,
} from "./sharing";
import type { GroupSenderKeyHost } from "./types";

/**
 * Legacy SignalR GroupMembershipChanged handling (used only when the
 * server-truth GroupSyncService cannot reach the API).
 * Remaining members rotate; new members get our key; we request catch-up if added.
 */
export async function handleMembershipChanged(
  host: GroupSenderKeyHost,
  payload: {
    groupId: string;
    change: string;
    actorUserId: string;
    subjectUserId?: string | null;
    at?: string | number;
  },
): Promise<void> {
  const boundDistribute = (g: string, s?: SenderKeyState) => distributeOwnKey(host, g, s);
  const groupId = payload.groupId;
  const change = payload.change as GroupSystemEvent;
  const at =
    typeof payload.at === "number"
      ? payload.at
      : payload.at
        ? Date.parse(payload.at) || host.clock()
        : host.clock();

  if (change === "removed" || change === "left") {
    const subject = payload.subjectUserId ?? null;
    if (subject) {
      await host.getDeps().groupStore.markMemberLeft(groupId, subject, at);
    }
    // Remaining active members (including us if still in) rotate.
    const deps = host.getDeps();
    const stillIn = (await deps.groupStore.listMembers(groupId, true)).some(
      (m) => m.userId === deps.localUserId,
    );
    if (stillIn) {
      await rotateOwnSenderKey(host, groupId, boundDistribute);
      await rotateGroupDeliveryKeyOnRemoval(host, groupId, subject ? [subject] : []).catch(() => undefined);
    }
  } else if (change === "added") {
    const subject = payload.subjectUserId;
    if (subject) {
      const deps = host.getDeps();
      const username =
        (await deps.resolveUsername?.(subject)) ?? subject.slice(0, 8);
      await deps.groupStore.upsertMember({
        groupId,
        userId: subject,
        username,
        role: "member",
        joinedAt: at,
        leftAt: null,
      });
    }
    const deps = host.getDeps();
    const stillIn = (await deps.groupStore.listMembers(groupId, true)).some(
      (m) => m.userId === deps.localUserId,
    );
    if (stillIn) {
      // Share our current key with the new member's devices.
      if (subject && subject !== deps.localUserId) {
        await shareOwnKeyWithUser(host, groupId, subject);
      }
      // If we were the one added (or new linked device joining), request keys.
      if (subject === deps.localUserId) {
        await requestCatchUp(host, groupId);
      }
    }
  }

  // System messages are E2EE group_control payloads from the actor, not SignalR plaintext.
}

/**
 * Apply a verified group_control event as a local system row.
 * Caller must authenticate the actor (admin / self-leave).
 */
export async function applyVerifiedGroupControl(
  host: GroupSenderKeyHost,
  args: {
    groupId: string;
    event: GroupControlEvent;
    actorUserId: string;
    subjectUserId?: string | null;
    name?: string | null;
    serverEnvelopeId?: string;
  },
): Promise<void> {
  const deps = host.getDeps();
  if (!deps.messageStore) return;
  if (args.event === "renamed") {
    const actor =
      (await deps.resolveUsername?.(args.actorUserId)) ??
      args.actorUserId.slice(0, 8);
    const text = args.name
      ? `${actor} renamed the group to "${args.name}"`
      : `${actor} renamed the group`;
    await insertSystemRow(host, args.groupId, text, args.serverEnvelopeId);
    return;
  }
  const change = args.event as GroupSystemEvent;
  const actor =
    (await deps.resolveUsername?.(args.actorUserId)) ??
    args.actorUserId.slice(0, 8);
  const subject = args.subjectUserId
    ? ((await deps.resolveUsername?.(args.subjectUserId)) ??
      args.subjectUserId.slice(0, 8))
    : null;
  const text = formatGroupSystemMessage(change, actor, subject);
  await insertSystemRow(host, args.groupId, text, args.serverEnvelopeId);
}

export async function insertSystemNotice(
  host: GroupSenderKeyHost,
  groupId: string,
  text: string,
  dedupeKey: string,
): Promise<void> {
  const messageStore = host.getDeps().messageStore;
  if (!messageStore) return;
  const existing = await messageStore.getByClientId(dedupeKey);
  if (existing) return;
  await insertSystemRow(host, groupId, text, undefined, dedupeKey);
}

async function insertSystemRow(
  host: GroupSenderKeyHost,
  groupId: string,
  text: string,
  serverEnvelopeId?: string,
  clientId?: string,
): Promise<void> {
  const deps = host.getDeps();
  if (!deps.messageStore) return;
  if (serverEnvelopeId) {
    const existing = await deps.messageStore.getByServerEnvelopeId(
      serverEnvelopeId,
    );
    if (existing) return;
  }
  const now = host.clock();
  const row: LocalMessage = {
    id: randomUUID(),
    clientId: clientId ?? randomUUID(),
    conversationId: groupId,
    direction: "incoming",
    kind: "text",
    plaintext: text,
    status: "sent",
    senderDeviceId: "system",
    serverEnvelopeId,
    createdAt: now,
  };
  await deps.messageStore.insert(row);
  await deps.groupStore.touchPreview(groupId, text, now);
}
