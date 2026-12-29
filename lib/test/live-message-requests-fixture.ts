import type { MessageEnvelopeDto } from "@/lib/api/api-types";
import { base64ToBytes, bytesToBase64, bytesToText } from "@/lib/crypto/encoding";
import { randomUUID } from "node:crypto";
import { MemoryBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import {
  MemoryEnvelopeAttemptStore,
  MemorySessionResetCooldownStore,
} from "@/lib/db/envelope-attempt-store";
import {
  MemoryEnvelopeQuarantineStore,
  type QuarantinedEnvelope,
} from "@/lib/db/envelope-quarantine-store";
import { MemoryGroupStore, type LocalGroup } from "@/lib/db/group-store";
import { serializeTextPayload } from "@/lib/protocol/payload";
import { InboundEnvelopeProcessor } from "@/lib/session/inbound/inbound-envelope-processor";
import {
  MemoryConversationStore,
  MemoryMessageStore,
  MemoryReactionStore,
} from "@/lib/test/memory-stores";

export type RequestSenderKind = "stranger" | "accepted" | "pending";

export const CONTROL_PAYLOAD = JSON.stringify({ t: "sender_key_distribution" });

/** Fresh, isolated inbound runtime for live message-request tests. */
export async function createLiveRequestFixture(options: { withInitialGroups?: boolean } = {}) {
  const me = randomUUID();
  const users = {
    stranger: { id: randomUUID(), device: randomUUID(), name: `stranger_${randomUUID().slice(0, 8)}` },
    accepted: { id: randomUUID(), device: randomUUID(), name: `member_${randomUUID().slice(0, 8)}` },
    pending: { id: randomUUID(), device: randomUUID(), name: `inviter_${randomUUID().slice(0, 8)}` },
  };
  let now = Date.now();
  const groupStore = new MemoryGroupStore();
  const conversationStore = new MemoryConversationStore();
  const messageStore = new MemoryMessageStore();
  const quarantineStore = new MemoryEnvelopeQuarantineStore();
  const blockedSenderStore = new MemoryBlockedSenderStore();
  const acked: string[] = [];
  const ingested: string[] = [];
  const failures: { envelopeId: string; errorClass: string; errorName: string }[] = [];
  const listeners = new Set<() => void>();
  const snapshots: Promise<{ rows: QuarantinedEnvelope[]; acked: string[] }>[] = [];
  const sealedPayloads = new Map<string, { envelope: MessageEnvelopeDto; plaintext: string }>();

  async function addGroup(
    sender: RequestSenderKind,
    inviteState: "accepted" | "pending",
    title = `Group ${randomUUID().slice(0, 8)}`,
  ): Promise<LocalGroup> {
    const user = users[sender];
    const group: LocalGroup = {
      id: randomUUID(),
      encryptedMetadata: null,
      createdByUserId: user.id,
      createdAt: now,
      myRole: "member",
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
      inviteState,
      invitedByUserId: inviteState === "pending" ? user.id : null,
      title,
    };
    await groupStore.upsertGroup(group);
    for (const u of [
      { id: me, name: me.slice(0, 8) },
      { id: user.id, name: user.name },
    ]) {
      await groupStore.upsertMember({
        groupId: group.id,
        userId: u.id,
        username: u.name,
        role: "member",
        joinedAt: now,
        leftAt: null,
      });
    }
    return group;
  }

  const groups =
    options.withInitialGroups === false
      ? null
      : {
          accepted: await addGroup("accepted", "accepted"),
          pending: await addGroup("pending", "pending"),
        };

  const processor = new InboundEnvelopeProcessor({
    messagesApi: { ack: async (id: string) => void acked.push(id) } as never,
    signalService: {
      decryptIncoming: async (
        _userId: string,
        _deviceId: string,
        _messageType: number,
        ciphertext: Uint8Array,
      ) => bytesToText(ciphertext),
      getIdentityTrust: async () => ({ keyChanged: false, verified: false, hasRemote: true }),
    } as never,
    sealedSender: {
      unsealInboundEnvelope: async (env: MessageEnvelopeDto) => {
        const item = sealedPayloads.get(env.id);
        if (!item) throw new Error("Unknown sealed fixture envelope");
        return { envelope: item.envelope, decryptedPlaintext: item.plaintext };
      },
    } as never,
    messageStore,
    conversationStore,
    reactionStore: new MemoryReactionStore(),
    quarantineStore,
    blockedSenderStore,
    attemptStore: new MemoryEnvelopeAttemptStore(),
    sessionResetApi: { request: async () => undefined } as never,
    sessionResetCooldown: new MemorySessionResetCooldownStore(),
    mediaTransfer: null,
    isDbReady: () => true,
    clock: () => now,
    groupStore,
    localUserId: () => me,
    resolveUsername: async (id: string) =>
      Object.values(users).find((u) => u.id === id)?.name ?? null,
    decryptGroupCiphertext: async ({ ciphertextBase64 }: { ciphertextBase64: string }) => ({
      text: bytesToText(base64ToBytes(ciphertextBase64)),
    }),
    ingestSenderKeyDistribution: async (plaintext: string) => {
      if (plaintext !== CONTROL_PAYLOAD) return false;
      ingested.push(plaintext);
      return true;
    },
    logFailure: (e: { envelopeId: string; errorClass: string; errorName: string }) =>
      void failures.push(e),
    onMessageRequestsChanged: () => {
      snapshots.push(
        quarantineStore
          .listPendingMessageRequests()
          .then((rows) => ({ rows, acked: [...acked] })),
      );
      for (const listener of listeners) listener();
    },
  });

  function envelope(
    sender: RequestSenderKind,
    plaintext: string = serializeTextPayload(`hello ${randomUUID()}`),
    options: { sealed?: boolean; groupId?: string } = {},
  ): MessageEnvelopeDto {
    const user = users[sender];
    const env: MessageEnvelopeDto = {
      id: randomUUID(),
      senderUserId: user.id,
      senderDeviceId: user.device,
      messageType: options.groupId ? 4 : 3,
      ciphertextBase64: bytesToBase64(new TextEncoder().encode(plaintext)),
      createdAt: new Date(now).toISOString(),
      ...(options.groupId ? { groupId: options.groupId } : {}),
    };
    if (!options.sealed) return env;
    sealedPayloads.set(env.id, { envelope: env, plaintext });
    return {
      ...env,
      senderUserId: "",
      senderDeviceId: "",
      ciphertextBase64: "",
      sealed: true,
    };
  }

  return {
    me,
    users,
    groups,
    groupStore,
    conversationStore,
    messageStore,
    quarantineStore,
    blockedSenderStore,
    processor,
    acked,
    ingested,
    failures,
    snapshots,
    addGroup,
    envelope,
    advance: (ms: number) => {
      now += ms;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    events: async () => Promise.all(snapshots),
  };
}
