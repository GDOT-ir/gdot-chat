import { base64ToBytes } from "@/lib/crypto/encoding";
import {
  decryptProfileDisplayName,
  decryptProfilePhotoBlob,
  decryptProfilePreview,
  sanitizeProfileDisplayName,
} from "@/lib/crypto/profile-photo-crypto";
import type { PeerProfilePhotoRecord } from "@/lib/db/profile-photo-store";
import {
  validateReceivedProfilePhoto,
  validateReceivedProfilePreview,
} from "@/lib/media/profile-photo-pipeline";
import {
  isNewerProfileRevision,
  parseOwnProfileSync,
  parseProfileControl,
} from "@/lib/protocol/profile-payload";
import type { ProfilePhotoInboundContext, ResolvedPeerProfile } from "./profile-photo-types";

export class ProfilePhotoInboundHandler {
  constructor(private readonly ctx: ProfilePhotoInboundContext) {}

  /**
   * Silently handles a `gdot.profile.v1` key:null revocation from a sender with no accepted
   * 1:1 chat and no shared group (e.g. an ex-group peer). Strictly validates size, schema,
   * and revision ordering; deletes cached ciphertext file, DB row, and RAM cache.
   */
  async handleStrangerRevocation(
    plaintext: string,
    ctx: { senderUserId?: string; senderDeviceId: string },
  ): Promise<boolean> {
    if (plaintext.length === 0 || plaintext.length > 4096) return false;
    const parsed = parseProfileControl(plaintext);
    if (!parsed || parsed.key !== null) return false;
    const senderUserId = ctx.senderUserId;
    if (!senderUserId) return false;
    const blocked = await this.ctx.deps.blockedSenderStore.isBlocked({
      senderUserId,
      senderDeviceId: ctx.senderDeviceId,
    });
    if (blocked) return true;
    const existing = await this.ctx.deps.store.getPeer(senderUserId);
    if (
      existing &&
      !isNewerProfileRevision(
        { rev: parsed.rev, dev: parsed.dev },
        { rev: existing.rev, dev: existing.senderDeviceId },
      )
    ) {
      return true;
    }
    if (existing) {
      if (existing.cipherPath) {
        await this.ctx.deps.files.deleteCiphertext(existing.cipherPath).catch(() => undefined);
      }
      if (existing.blobId) this.ctx.decryptedMemoryCache.delete(`peer:${senderUserId}:${existing.blobId}`);
      await this.ctx.deps.store.deletePeer(senderUserId);
      this.ctx.deps.onChanged?.();
    }
    return true;
  }

  /**
   * Handles incoming `gdot.profile.v1` control messages from both 1:1 and group channels.
   * Returns true if the plaintext was a `gdot.profile.v1` message (consumed silently).
   */
  async handleIncomingControl(
    plaintext: string,
    ctx: { senderUserId?: string; senderDeviceId: string; channel: "direct" | "group"; groupId?: string },
  ): Promise<boolean> {
    const parsed = parseProfileControl(plaintext);
    if (!parsed || parsed.key === undefined) return false;
    const senderUserId = ctx.senderUserId;
    if (!senderUserId) return true;

    // Never accept profile updates from blocked users.
    const blocked = await this.ctx.deps.blockedSenderStore.isBlocked({
      senderUserId,
      senderDeviceId: ctx.senderDeviceId,
    });
    if (blocked) return true;

    const existing = await this.ctx.deps.store.getPeer(senderUserId);
    if (!isNewerProfileRevision({ rev: parsed.rev, dev: parsed.dev }, existing ? { rev: existing.rev, dev: existing.senderDeviceId } : null)) {
      return true;
    }

    const now = this.ctx.clock();

    // Removal message: clear photo, preview, and shared name.
    if (parsed.key === null) {
      if (existing?.cipherPath) {
        await this.ctx.deps.files.deleteCiphertext(existing.cipherPath).catch(() => undefined);
      }
      if (existing?.blobId) this.ctx.decryptedMemoryCache.delete(`peer:${senderUserId}:${existing.blobId}`);
      await this.ctx.deps.store.upsertPeer({
        userId: senderUserId,
        profileKey: null,
        versionId: null,
        blobId: null,
        rev: parsed.rev,
        senderDeviceId: parsed.dev,
        serverDomain: null,
        downloadToken: null,
        blobSha256: null,
        blobSize: null,
        cipherPath: null,
        preview: null,
        displayName: null,
        state: "none",
        updatedAt: now,
      });
      this.ctx.deps.onChanged?.();
      return true;
    }

    const profileKey = base64ToBytes(parsed.key);
    const versionId = parsed.versionId!;

    let displayName: string | null = null;
    if (parsed.name) {
      try {
        displayName = decryptProfileDisplayName({ profileKey, versionId, encoded: parsed.name }) || null;
      } catch {
        displayName = null;
      }
    }

    let preview: Uint8Array | null = null;
    if (parsed.photo?.preview) {
      try {
        const rawPreview = decryptProfilePreview({ profileKey, versionId, encoded: parsed.photo.preview });
        const check = validateReceivedProfilePreview(rawPreview);
        if (check.ok) preview = rawPreview;
      } catch {
        preview = null;
      }
    }

    const photo = parsed.photo ?? null;
    const isKnownPeer = await this.isKnownAcceptedOrGroupPeer(senderUserId, ctx.channel);

    // Clean up previous ciphertext file if blob changed.
    if (existing?.cipherPath && existing.blobId !== photo?.blobId) {
      await this.ctx.deps.files.deleteCiphertext(existing.cipherPath).catch(() => undefined);
      if (existing.blobId) this.ctx.decryptedMemoryCache.delete(`peer:${senderUserId}:${existing.blobId}`);
    }

    const state: PeerProfilePhotoRecord["state"] = !photo
      ? "none"
      : existing?.blobId === photo.blobId && existing.state === "ready" && existing.cipherPath
        ? "ready"
        : isKnownPeer
          ? "pending"
          : "deferred"; // Unknown sender (message request): do NOT auto-download full blob.

    await this.ctx.deps.store.upsertPeer({
      userId: senderUserId,
      profileKey,
      versionId,
      blobId: photo?.blobId ?? null,
      rev: parsed.rev,
      senderDeviceId: parsed.dev,
      serverDomain: photo?.serverDomain ?? null,
      downloadToken: photo?.downloadToken ?? null,
      blobSha256: photo ? base64ToBytes(photo.sha256) : null,
      blobSize: photo?.size ?? null,
      cipherPath: state === "ready" ? existing?.cipherPath ?? null : null,
      preview,
      displayName,
      state,
      updatedAt: now,
    });
    this.ctx.deps.onChanged?.();

    if (state === "pending") {
      void this.fetchPeerPhoto(senderUserId);
    }
    return true;
  }

  /**
   * Handles incoming `gdot.own.profile.v1` control messages from another active own device.
   */
  async handleOwnDeviceControl(
    plaintext: string,
    ctx: { senderUserId?: string; senderDeviceId: string; channel: "direct" | "group" },
  ): Promise<boolean> {
    if (ctx.channel !== "direct") return false;
    const parsed = parseOwnProfileSync(plaintext);
    if (!parsed) return false;
    const identity = await this.ctx.deps.audience.getLocalIdentity();
    if (!identity || ctx.senderUserId !== identity.userId) return true;

    const current = await this.ctx.deps.store.getOwn();
    if (!isNewerProfileRevision({ rev: parsed.rev, dev: parsed.dev }, { rev: current.rev, dev: current.authorDeviceId })) {
      return true;
    }

    if (parsed.blockedUserId) {
      await this.ctx.deps.blockedSenderStore.block({
        senderUserId: parsed.blockedUserId,
        blockedAtMs: this.ctx.clock(),
      });
      const existingPeer = await this.ctx.deps.store.getPeer(parsed.blockedUserId);
      if (existingPeer?.cipherPath) {
        await this.ctx.deps.files.deleteCiphertext(existingPeer.cipherPath).catch(() => undefined);
      }
      if (existingPeer?.blobId) {
        this.ctx.decryptedMemoryCache.delete(`peer:${parsed.blockedUserId}:${existingPeer.blobId}`);
      }
      await this.ctx.deps.store.deletePeer(parsed.blockedUserId);
      await this.ctx.deps.store.deleteShare("user", parsed.blockedUserId);
    }
    if (parsed.unblockedUserId) {
      await this.ctx.deps.blockedSenderStore.unblock(`user:${parsed.unblockedUserId.toLowerCase()}`).catch(() => undefined);
    }

    if (typeof parsed.displayName === "string") {
      await this.ctx.deps.profileStore.save({ displayName: sanitizeProfileDisplayName(parsed.displayName) });
    }

    const profileKey = parsed.key ? base64ToBytes(parsed.key) : null;
    const photo = parsed.photo ?? null;
    let preview: Uint8Array | null = null;
    if (profileKey && parsed.versionId && photo?.preview) {
      try {
        const raw = decryptProfilePreview({ profileKey, versionId: parsed.versionId, encoded: photo.preview });
        if (validateReceivedProfilePreview(raw).ok) preview = raw;
      } catch {
        preview = null;
      }
    }

    let cipherPath = current.blobId === photo?.blobId ? current.cipherPath : null;
    if (photo && profileKey && !cipherPath && parsed.visibility !== "nobody") {
      try {
        const blob = await this.ctx.deps.api.downloadAnonymous(photo.blobId, photo.downloadToken);
        const plain = decryptProfilePhotoBlob({
          profileKey,
          blobId: photo.blobId,
          blob,
          expectedSha256: base64ToBytes(photo.sha256),
        });
        if (validateReceivedProfilePhoto(plain).ok) {
          cipherPath = await this.ctx.deps.files.writeCiphertext(photo.blobId, blob);
          this.ctx.decryptedMemoryCache.set(`own:${photo.blobId}`, plain);
        }
      } catch {
        // Will retry when online.
      }
    }

    await this.ctx.deps.store.saveOwn({
      visibility: parsed.visibility,
      shareName: parsed.shareName,
      profileKey,
      versionId: parsed.versionId ?? null,
      blobId: photo?.blobId ?? null,
      blobSha256: photo ? base64ToBytes(photo.sha256) : null,
      blobSize: photo?.size ?? null,
      serverDomain: photo?.serverDomain ?? null,
      downloadToken: photo?.downloadToken ?? null,
      rev: parsed.rev,
      authorDeviceId: parsed.dev,
      cipherPath,
      preview,
      pendingUpload: false,
      pendingRotation: false,
      updatedAt: this.ctx.clock(),
    });
    this.ctx.deps.onChanged?.();
    return true;
  }

  /** Downloads, verifies, decrypts, and caches a peer's full profile photo (single-flight per user). */
  async fetchPeerPhoto(userId: string): Promise<Uint8Array | null> {
    const existingFlight = this.ctx.inFlightDownloads.get(userId);
    if (existingFlight) return existingFlight;

    const promise = this.fetchPeerPhotoInner(userId).finally(() => {
      this.ctx.inFlightDownloads.delete(userId);
    });
    this.ctx.inFlightDownloads.set(userId, promise);
    return promise;
  }

  async resolvePeerProfile(userId: string): Promise<ResolvedPeerProfile> {
    const peer = await this.ctx.deps.store.getPeer(userId);
    if (!peer) {
      return { userId, displayName: null, fullPhotoBytes: null, previewBytes: null, state: "none" };
    }
    let fullPhotoBytes: Uint8Array | null = null;
    if (peer.state === "ready" && peer.blobId && peer.profileKey && peer.cipherPath) {
      const key = `peer:${userId}:${peer.blobId}`;
      const cached = this.ctx.decryptedMemoryCache.get(key);
      if (cached) {
        fullPhotoBytes = cached;
      } else {
        const blob = await this.ctx.deps.files.readCiphertext(peer.cipherPath);
        if (blob) {
          try {
            const plain = decryptProfilePhotoBlob({
              profileKey: peer.profileKey,
              blobId: peer.blobId,
              blob,
              expectedSha256: peer.blobSha256 ?? undefined,
            });
            if (validateReceivedProfilePhoto(plain).ok) {
              this.ctx.decryptedMemoryCache.set(key, plain);
              fullPhotoBytes = plain;
            }
          } catch {
            fullPhotoBytes = null;
          }
        }
      }
    }
    return {
      userId,
      displayName: peer.displayName,
      fullPhotoBytes,
      previewBytes: peer.preview,
      state: peer.state,
    };
  }

  private async fetchPeerPhotoInner(userId: string): Promise<Uint8Array | null> {
    const peer = await this.ctx.deps.store.getPeer(userId);
    if (!peer || !peer.blobId || !peer.profileKey) return null;

    const cacheKey = `peer:${userId}:${peer.blobId}`;
    const cached = this.ctx.decryptedMemoryCache.get(cacheKey);
    if (cached) return cached;

    try {
      if (!peer.downloadToken) return null;
      const blob = peer.serverDomain
        ? await this.ctx.deps.api.downloadFederated(peer.serverDomain, peer.blobId, peer.downloadToken)
        : await this.ctx.deps.api.downloadAnonymous(peer.blobId, peer.downloadToken);

      const plain = decryptProfilePhotoBlob({
        profileKey: peer.profileKey,
        blobId: peer.blobId,
        blob,
        expectedSha256: peer.blobSha256 ?? undefined,
      });
      const check = validateReceivedProfilePhoto(plain);
      if (!check.ok) {
        const cur = await this.ctx.deps.store.getPeer(userId);
        if (cur && cur.blobId === peer.blobId && cur.rev === peer.rev) {
          await this.ctx.deps.store.upsertPeer({ ...cur, state: "failed", updatedAt: this.ctx.clock() });
        }
        return null;
      }

      const latest = await this.ctx.deps.store.getPeer(userId);
      if (!latest || latest.blobId !== peer.blobId || latest.rev !== peer.rev) {
        return null;
      }
      const cipherPath = await this.ctx.deps.files.writeCiphertext(peer.blobId, blob);
      const afterWrite = await this.ctx.deps.store.getPeer(userId);
      if (!afterWrite || afterWrite.blobId !== peer.blobId || afterWrite.rev !== peer.rev) {
        await this.ctx.deps.files.deleteCiphertext(cipherPath).catch(() => undefined);
        return null;
      }
      await this.ctx.deps.store.upsertPeer({
        ...afterWrite,
        cipherPath,
        state: "ready",
        updatedAt: this.ctx.clock(),
      });
      this.ctx.decryptedMemoryCache.set(cacheKey, plain);
      this.ctx.deps.onChanged?.();
      return plain;
    } catch {
      const cur = await this.ctx.deps.store.getPeer(userId);
      if (cur && cur.blobId === peer.blobId && cur.rev === peer.rev) {
        await this.ctx.deps.store.upsertPeer({ ...cur, state: "failed", updatedAt: this.ctx.clock() });
      }
      return null;
    }
  }

  private async isKnownAcceptedOrGroupPeer(userId: string, channel: "direct" | "group"): Promise<boolean> {
    if (channel === "group") return true;
    const accepted = await this.ctx.deps.audience.listAcceptedPeerUserIds();
    if (accepted.includes(userId)) return true;
    const groups = await this.ctx.deps.audience.listActiveGroups();
    return groups.some((g) => g.memberUserIds.includes(userId));
  }

}
