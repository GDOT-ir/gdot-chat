import { devWarn } from "@/lib/ui/logger";
import type { MessageEnvelopeDto } from "@/lib/api/api-types";
import { base64ToBytes } from "@/lib/crypto/encoding";
import { SealedSenderError } from "@/lib/crypto/sealed-sender";
import type { BlockedSender } from "@/lib/db/blocked-sender-store";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import type { QuarantinedEnvelope, QuarantinedEnvelopeMetadata } from "@/lib/db/envelope-quarantine-store";
import type { Conversation, LocalMessage } from "@/lib/db/types";
import type { MediaTransferService } from "@/lib/media/media-transfer";
import type { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";

import { type Clock, systemClock } from "./constants";
import { processGroupEnvelope, processGroupPeerDirectEnvelope } from "./decrypt";
import { dispatchPlaintext } from "./dispatch";
import { applyReads as applyReadsImpl } from "./own-sync";
import {
  acceptMessageRequestsFromSender as acceptMessageRequestsFromSenderImpl,
  blockSender as blockSenderImpl,
  handleDecryptFailure,
  handlePermanentFailure,
  quarantineMessageRequest,
  rejectMessageRequestsFromSender as rejectMessageRequestsFromSenderImpl,
  retryIdentityQuarantine as retryIdentityQuarantineImpl,
} from "./quarantine";
import {
  OWN_SYNC_PARK_TTL_MS,
  PREDECRYPTED_QUARANTINE_MESSAGE_TYPE,
  type InboundLogFn,
  type InboundProcessorDeps,
  type InboundRuntime,
  type SessionResetCooldown,
} from "./types";
import {
  emitMessageRequestsChanged,
  findConversationForSender,
  isGroupPeer,
} from "./verify";

export {
  OWN_SYNC_PARK_TTL_MS,
  PREDECRYPTED_QUARANTINE_MESSAGE_TYPE,
  type InboundLogFn,
  type InboundProcessorDeps,
  type SessionResetCooldown,
};

export class InboundEnvelopeProcessor {
  private readonly clock: Clock;
  private deps: InboundProcessorDeps;
  private readonly runtime: InboundRuntime;

  constructor(deps: InboundProcessorDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? systemClock;
    const self = this;
    this.runtime = {
      clock: this.clock,
      get deps() {
        return self.deps;
      },
    };
  }

  setMediaTransfer(mediaTransfer: MediaTransferService | null): void {
    this.deps.mediaTransfer = mediaTransfer;
  }

  setDisappearing(svc: DisappearingService | null): void {
    this.deps.disappearing = svc;
  }

  setSealedSender(svc: SealedSenderService | null): void {
    this.deps.sealedSender = svc;
  }

  /** Expire stale message requests; wipe ciphertext. */
  async expireStaleMessageRequests(): Promise<void> {
    const now = this.clock();
    // R3-2: remember which requesters are about to expire so profile access can be re-checked.
    const expiringSenders = new Set<string>();
    if (this.deps.onMessageRequestRejected) {
      const qs = this.deps.quarantineStore;
      const rows = qs.listPendingMessageRequestMetadata ? await qs.listPendingMessageRequestMetadata() : await qs.listPendingMessageRequests();
      for (const r of rows) {
        if (r.kind === "message_request" && r.expiresAt != null && r.expiresAt < now && r.senderUserId) expiringSenders.add(r.senderUserId);
      }
    }
    const expired = await this.deps.quarantineStore.expireBefore(now);
    if (expired > 0) {
      emitMessageRequestsChanged(this.runtime);
    }
    for (const uid of expiringSenders) await this.deps.onMessageRequestRejected!(uid).catch(() => undefined);
  }

  async processEnvelope(env: MessageEnvelopeDto): Promise<void> {
    // Per-envelope isolation — never throw out to abort the batch.
    try {
      await this.processEnvelopeInner(env);
    } catch (e) {
      if (isQuietDbCancel(e)) {
        // Lock/close race: leave on server, retry after unlock (no ack).
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      if (__DEV__) {
        devWarn("[InboundEnvelopeProcessor] envelope failed", env.id, msg);
      }
      this.deps.logFailure?.({
        envelopeId: env.id,
        errorClass: "unexpected",
        errorName: e instanceof Error ? e.name : "Error",
      });
    }
  }

  async acceptMessageRequest(quarantineId: string): Promise<Conversation> {
    const conv = await this.acceptMessageRequestsFromSender([quarantineId]);
    if (!conv) throw new Error("Message request not found");
    return conv;
  }

  async acceptMessageRequestsFromSender(
    quarantineIds: string[],
  ): Promise<Conversation | null> {
    return acceptMessageRequestsFromSenderImpl(this.runtime, quarantineIds);
  }

  async rejectMessageRequest(quarantineId: string): Promise<void> {
    await this.rejectMessageRequestsFromSender([quarantineId]);
  }

  async rejectMessageRequestsFromSender(quarantineIds: string[]): Promise<void> {
    return rejectMessageRequestsFromSenderImpl(this.runtime, quarantineIds);
  }

  async blockSender(input: {
    senderUserId?: string;
    senderDeviceId?: string;
    senderUsername?: string;
    quarantineIds?: string[];
  }): Promise<BlockedSender> {
    const res = await blockSenderImpl(this.runtime, input);
    if (res.senderUserId && this.deps.onSenderBlocked) {
      await this.deps.onSenderBlocked(res.senderUserId).catch(() => undefined);
    }
    return res;
  }

  listBlockedSenders(): Promise<BlockedSender[]> {
    if (!this.deps.blockedSenderStore) return Promise.resolve([]);
    return this.deps.blockedSenderStore.list();
  }

  async unblockSender(senderKey: string): Promise<void> {
    if (!this.deps.blockedSenderStore) return;
    await this.deps.blockedSenderStore.unblock(senderKey);
    emitMessageRequestsChanged(this.runtime);
    if (this.deps.onSenderUnblocked && senderKey.startsWith("user:")) {
      const uid = senderKey.slice("user:".length);
      if (uid) await this.deps.onSenderUnblocked(uid).catch(() => undefined);
    }
  }

  listMessageRequests(): Promise<QuarantinedEnvelope[]> {
    return this.deps.quarantineStore.listPendingMessageRequests();
  }

  listMessageRequestMetadata(): Promise<QuarantinedEnvelopeMetadata[]> {
    const store = this.deps.quarantineStore;
    if (store.listPendingMessageRequestMetadata) return store.listPendingMessageRequestMetadata();
    return store.listPendingMessageRequests();
  }

  async retryIdentityQuarantine(peerUserId: string): Promise<void> {
    return retryIdentityQuarantineImpl(this.runtime, peerUserId);
  }

  async applyReads(
    entries: readonly { message: LocalMessage; readAtMs: number }[],
    opts: { isGroup: boolean },
  ): Promise<LocalMessage[]> {
    return applyReadsImpl(this.runtime, entries, opts);
  }

  private async processEnvelopeInner(env: MessageEnvelopeDto): Promise<void> {
    if (!this.deps.isDbReady()) {
      // Transient: leave on server, retry after unlock.
      return;
    }

    // Round 6 & 7: unseal anonymous sealed-sender envelopes before any routing.
    let preDecryptedPlaintext: string | undefined;
    if (env.sealed) {
      if (!this.deps.sealedSender) {
        this.deps.logFailure?.({ envelopeId: env.id, errorClass: "permanent", errorName: "SealedSenderNotConfigured" });
        await this.deps.messagesApi.ack(env.id);
        return;
      }
      try {
        const unsealed = await this.deps.sealedSender.unsealInboundEnvelope(env);
        if (unsealed.isOwnGroupEcho) {
          // Sender own device was included in group fan-out to hide sender; drop echo copy.
          await this.deps.attemptStore.clear(env.id);
          await this.deps.messagesApi.ack(env.id);
          return;
        }
        env = unsealed.envelope;
        preDecryptedPlaintext = unsealed.decryptedPlaintext;
      } catch (e) {
        if (e instanceof SealedSenderError) {
          if (e.code === "MISSING_SENDER_KEY") {
            // Leave on server so it retries once the sender key distribution arrives.
            return;
          }
          this.deps.logFailure?.({ envelopeId: env.id, errorClass: "permanent", errorName: e.code });
          await this.deps.attemptStore.clear(env.id);
          await this.deps.messagesApi.ack(env.id);
          return;
        }
        throw e;
      }
    }

    if (env.groupId && env.messageType === 4) {
      if (preDecryptedPlaintext !== undefined) {
        await this.deps.attemptStore.clear(env.id);
        const groupConv: Conversation = {
          id: env.groupId,
          peerUserId: env.senderUserId,
          peerUsername: env.senderUserId.slice(0, 8),
          peerDeviceId: env.senderDeviceId,
          lastMessagePreview: "",
          lastMessageAt: 0,
          unreadCount: 0,
        };
        await dispatchPlaintext(this.runtime, env, groupConv, preDecryptedPlaintext, { channel: "group" });
        return;
      }
      await processGroupEnvelope(this.runtime, env);
      return;
    }

    if (
      this.deps.blockedSenderStore &&
      (await this.deps.blockedSenderStore.isBlocked({
        senderUserId: env.senderUserId || undefined,
        senderDeviceId: env.senderDeviceId || undefined,
      }))
    ) {
      await this.deps.attemptStore.clear(env.id);
      await this.deps.messagesApi.ack(env.id);
      return;
    }

    const conversation = await findConversationForSender(
      this.runtime,
      env.senderDeviceId,
      env.senderUserId || undefined,
    );
    if (!conversation) {
      if (await isGroupPeer(this.runtime, env.senderUserId)) {
        // BUG-01: group members (and our own linked devices) exchange sender-key
        // control traffic and group receipts 1:1 without being contacts.
        await processGroupPeerDirectEnvelope(this.runtime, env, preDecryptedPlaintext);
        return;
      }
      let plaintextForQuarantine = preDecryptedPlaintext;
      if (env.senderUserId && this.deps.ingestStrangerProfileRevocation) {
        let candidate = preDecryptedPlaintext;
        if (
          candidate === undefined &&
          (env.messageType === 2 || env.messageType === 3) &&
          this.deps.hasCachedPeerProfile &&
          (await this.deps.hasCachedPeerProfile(env.senderUserId).catch(() => false))
        ) {
          try {
            const ct = base64ToBytes(env.ciphertextBase64);
            candidate = await this.deps.signalService.decryptIncoming(
              env.senderUserId,
              env.senderDeviceId,
              env.messageType,
              ct,
            );
            plaintextForQuarantine = candidate;
          } catch {
            // Leave candidate undefined; fall through to normal quarantine without mutating cache.
          }
        }
        if (
          candidate !== undefined &&
          (await this.deps.ingestStrangerProfileRevocation(candidate, {
            senderUserId: env.senderUserId,
            senderDeviceId: env.senderDeviceId,
          }))
        ) {
          await this.deps.attemptStore.clear(env.id);
          await this.deps.messagesApi.ack(env.id);
          return;
        }
      }
      await quarantineMessageRequest(this.runtime, env, plaintextForQuarantine);
      await this.deps.messagesApi.ack(env.id);
      return;
    }

    if (preDecryptedPlaintext !== undefined) {
      await this.deps.attemptStore.clear(env.id);
      await dispatchPlaintext(this.runtime, env, conversation, preDecryptedPlaintext);
      return;
    }

    let ciphertext: Uint8Array;
    try {
      ciphertext = base64ToBytes(env.ciphertextBase64);
    } catch (e) {
      await handlePermanentFailure(this.runtime, env, conversation, e, "corrupt_base64");
      return;
    }

    if (env.messageType !== 2 && env.messageType !== 3) {
      await handlePermanentFailure(
        this.runtime,
        env,
        conversation,
        new Error("Invalid message type"),
        "bad_message_type",
      );
      return;
    }

    let plaintext: string;
    try {
      plaintext = await this.deps.signalService.decryptIncoming(
        conversation.peerUserId,
        env.senderDeviceId,
        env.messageType,
        ciphertext,
      );
    } catch (e) {
      if (isQuietDbCancel(e)) {
        // Do not burn attempt budget or ack — retry after unlock.
        return;
      }
      await handleDecryptFailure(this.runtime, env, conversation, ciphertext, e);
      return;
    }

    await this.deps.attemptStore.clear(env.id);
    await dispatchPlaintext(this.runtime, env, conversation, plaintext);
  }
}
