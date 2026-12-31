import { bytesToBase64 } from "@/lib/crypto/encoding";
import {
  decryptProfilePhotoBlob,
  encryptProfileDisplayName,
  encryptProfilePhotoBlob,
  encryptProfilePreview,
  generateProfileDownloadToken,
  generateProfileKey,
  hashProfileDownloadToken,
  sanitizeProfileDisplayName,
} from "@/lib/crypto/profile-photo-crypto";
import { randomUUID } from "@/lib/crypto/random-id";
import type { OwnProfilePhotoRecord } from "@/lib/db/profile-photo-store";
import {
  prepareProfilePhoto,
  validateReceivedProfilePhoto,
  validateReceivedProfilePreview,
} from "@/lib/media/profile-photo-pipeline";
import {
  isVisibilityNarrower,
  OWN_PROFILE_SYNC_TYPE,
  PROFILE_CONTROL_TYPE,
  serializeOwnProfileSync,
  serializeProfileControl,
  type ProfileControlPayload,
  type ProfilePhotoDescriptor,
  type ProfileVisibility,
} from "@/lib/protocol/profile-payload";
import { ProfilePhotoInboundHandler } from "./profile-photo-inbound";
import type {
  ProfilePhotoAudienceSources,
  ProfilePhotoFileStore,
  ProfilePhotoServiceDeps,
  ProfilePhotoTransport,
  ResolvedPeerProfile,
} from "./profile-photo-types";

export type {
  ProfilePhotoAudienceSources,
  ProfilePhotoFileStore,
  ProfilePhotoServiceDeps,
  ProfilePhotoTransport,
  ResolvedPeerProfile,
};

export class ProfilePhotoService {
  private readonly clock: () => number;
  private readonly decryptedMemoryCache = new Map<string, Uint8Array>();
  private readonly inFlightDownloads = new Map<string, Promise<Uint8Array | null>>();
  private readonly inbound: ProfilePhotoInboundHandler;
  private readonly listeners = new Set<() => void>();
  private pendingPreviousBlobId: string | null | undefined = undefined;
  constructor(private readonly deps: ProfilePhotoServiceDeps) {
    this.clock = deps.clock ?? (() => Date.now());
    this.inbound = new ProfilePhotoInboundHandler({
      deps: { ...this.deps, onChanged: () => this.notifyChanged() },
      clock: this.clock,
      decryptedMemoryCache: this.decryptedMemoryCache,
      inFlightDownloads: this.inFlightDownloads,
    });
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private notifyChanged(): void {
    this.deps.onChanged?.();
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // Ignore subscriber errors.
      }
    }
  }
  clearOnLock(): void {
    this.decryptedMemoryCache.clear();
    this.inFlightDownloads.clear();
  }
  async wipeAll(): Promise<void> {
    this.clearOnLock();
    try {
      const own = await this.deps.store.getOwn();
      if (own.cipherPath) await this.deps.files.deleteCiphertext(own.cipherPath).catch(() => undefined);
      const peers = await this.deps.store.listPeers();
      for (const peer of peers) {
        if (peer.cipherPath) await this.deps.files.deleteCiphertext(peer.cipherPath).catch(() => undefined);
      }
    } catch {
      // Best-effort per-path delete before full wipe.
    }
    await this.deps.store.clearAll().catch(() => undefined);
    await this.deps.files.wipeAll().catch(() => undefined);
    this.notifyChanged();
  }
  getOwnSettings(): Promise<OwnProfilePhotoRecord> {
    return this.deps.store.getOwn();
  }
  async getOwnDecryptedPhoto(): Promise<Uint8Array | null> {
    const own = await this.deps.store.getOwn();
    if (!own.profileKey || !own.blobId || !own.cipherPath) return null;
    const cacheKey = `own:${own.blobId}`;
    const cached = this.decryptedMemoryCache.get(cacheKey);
    if (cached) return cached;
    const blob = await this.deps.files.readCiphertext(own.cipherPath);
    if (!blob) return null;
    try {
      const plain = decryptProfilePhotoBlob({
        profileKey: own.profileKey,
        blobId: own.blobId,
        blob,
        expectedSha256: own.blobSha256 ?? undefined,
      });
      this.decryptedMemoryCache.set(cacheKey, plain);
      return plain;
    } catch {
      return null;
    }
  }
  async computeEligibility(visibility: ProfileVisibility): Promise<{
    eligibleUsers: Set<string>;
    eligibleGroupsForSenderKey: string[];
    pairwiseOnlyGroupUsers: Set<string>;
    blockedUserIds: Set<string>;
  }> {
    const identity = await this.deps.audience.getLocalIdentity();
    const selfId = identity?.userId ?? "";
    const blockedRows = await this.deps.blockedSenderStore.list();
    const blockedUserIds = new Set<string>();
    for (const b of blockedRows) {
      if (b.senderUserId) blockedUserIds.add(b.senderUserId);
    }
    const eligibleUsers = new Set<string>();
    const eligibleGroupsForSenderKey: string[] = [];
    const pairwiseOnlyGroupUsers = new Set<string>();
    if (visibility === "nobody") {
      return { eligibleUsers, eligibleGroupsForSenderKey, pairwiseOnlyGroupUsers, blockedUserIds };
    }
    const accepted = await this.deps.audience.listAcceptedPeerUserIds();
    for (const uid of accepted) {
      if (uid && uid !== selfId && !blockedUserIds.has(uid)) {
        eligibleUsers.add(uid);
      }
    }
    if (visibility === "chats_and_groups" || visibility === "chats_groups_requests") {
      const groups = await this.deps.audience.listActiveGroups();
      for (const g of groups) {
        let hasBlockedMember = false;
        const groupEligible: string[] = [];
        for (const memberId of g.memberUserIds) {
          if (!memberId || memberId === selfId) continue;
          if (blockedUserIds.has(memberId)) {
            hasBlockedMember = true;
          } else {
            groupEligible.push(memberId);
            eligibleUsers.add(memberId);
          }
        }
        if (groupEligible.length === 0) continue;
        if (hasBlockedMember) {
          // Never send profile key over a group sender-key channel if a blocked user is in the group.
          for (const uid of groupEligible) pairwiseOnlyGroupUsers.add(uid);
        } else {
          eligibleGroupsForSenderKey.push(g.groupId);
        }
      }
    }
    if (visibility === "chats_groups_requests") {
      const reqUsers = await this.deps.audience.listPendingMessageRequestUserIds();
      for (const uid of reqUsers) {
        if (uid && uid !== selfId && !blockedUserIds.has(uid)) {
          eligibleUsers.add(uid);
        }
      }
    }
    return { eligibleUsers, eligibleGroupsForSenderKey, pairwiseOnlyGroupUsers, blockedUserIds };
  }
  async isUserEligible(userId: string): Promise<boolean> {
    const own = await this.deps.store.getOwn();
    const { eligibleUsers } = await this.computeEligibility(own.visibility);
    return eligibleUsers.has(userId);
  }
  async setPhotoFromUri(sourceUri: string): Promise<OwnProfilePhotoRecord> {
    const prepared = await prepareProfilePhoto(sourceUri, this.deps.prepareDeps);
    return this.setPreparedPhoto(prepared.imageBytes, prepared.previewBytes);
  }
  async setPreparedPhoto(
    imageBytes: Uint8Array,
    previewBytes: Uint8Array | null,
  ): Promise<OwnProfilePhotoRecord> {
    const validated = validateReceivedProfilePhoto(imageBytes);
    if (!validated.ok) {
      throw new Error(`Invalid profile photo: ${validated.reason}`);
    }
    if (previewBytes) {
      const pv = validateReceivedProfilePreview(previewBytes);
      if (!pv.ok) previewBytes = null;
    }
    const identity = await this.deps.audience.getLocalIdentity();
    const devId = identity?.deviceId ?? randomUUID();
    const prev = await this.deps.store.getOwn();
    const now = this.clock();
    const profileKey = generateProfileKey();
    const blobId = randomUUID();
    const versionId = randomUUID();
    const { blob, sha256 } = encryptProfilePhotoBlob({ profileKey, blobId, imageBytes });
    const cipherPath = await this.deps.files.writeCiphertext(blobId, blob);
    const localToken = generateProfileDownloadToken();
    const localTokenHash = hashProfileDownloadToken(localToken);
    let serverDomain: string | null = null;
    let downloadToken: string | null = localToken;
    let pendingUpload = false;
    if (prev.visibility !== "nobody") {
      try {
        const res = await this.deps.api.upload(blobId, blob, prev.blobId, localTokenHash);
        serverDomain = res.federationDomain ?? null;
        downloadToken = res.federationDomain && res.federationToken ? res.federationToken : localToken;
        this.pendingPreviousBlobId = undefined;
      } catch {
        pendingUpload = true;
        if (this.pendingPreviousBlobId === undefined) this.pendingPreviousBlobId = prev.blobId;
      }
    } else if (prev.blobId) {
      await this.deps.api.deleteOwn().catch(() => undefined);
    }
    if (prev.cipherPath && prev.cipherPath !== cipherPath) {
      await this.deps.files.deleteCiphertext(prev.cipherPath).catch(() => undefined);
      if (prev.blobId) this.decryptedMemoryCache.delete(`own:${prev.blobId}`);
    }
    const next: OwnProfilePhotoRecord = {
      ...prev,
      profileKey,
      versionId,
      blobId,
      blobSha256: sha256,
      blobSize: blob.length,
      serverDomain,
      downloadToken,
      rev: prev.rev + 1,
      authorDeviceId: devId,
      cipherPath,
      preview: previewBytes,
      pendingUpload,
      pendingRotation: pendingUpload && prev.pendingRotation,
      updatedAt: now,
    };
    await this.deps.store.saveOwn(next);
    this.decryptedMemoryCache.set(`own:${blobId}`, imageBytes);
    this.notifyChanged();
    if (!pendingUpload) {
      await this.distributeOwnProfile(next, { sendRevocationsToExcluded: prev.pendingRotation });
    }
    await this.syncToOwnDevices(next);
    return next;
  }
  async removePhoto(): Promise<OwnProfilePhotoRecord> {
    const identity = await this.deps.audience.getLocalIdentity();
    const devId = identity?.deviceId ?? randomUUID();
    const prev = await this.deps.store.getOwn();
    const now = this.clock();
    await this.deps.api.deleteOwn().catch(() => undefined);
    if (prev.cipherPath) {
      await this.deps.files.deleteCiphertext(prev.cipherPath).catch(() => undefined);
    }
    if (prev.blobId) this.decryptedMemoryCache.delete(`own:${prev.blobId}`);
    const localProfile = await this.deps.profileStore.get();
    const hasSharedName = prev.shareName && sanitizeProfileDisplayName(localProfile.displayName).length > 0;
    const nextKey = hasSharedName ? generateProfileKey() : null;
    const next: OwnProfilePhotoRecord = {
      ...prev,
      profileKey: nextKey,
      versionId: nextKey ? randomUUID() : null,
      blobId: null,
      blobSha256: null,
      blobSize: null,
      serverDomain: null,
      downloadToken: null,
      rev: prev.rev + 1,
      authorDeviceId: devId,
      cipherPath: null,
      preview: null,
      pendingUpload: false,
      pendingRotation: false,
      updatedAt: now,
    };
    await this.deps.store.saveOwn(next);
    this.notifyChanged();
    await this.distributeOwnProfile(next, { sendRevocationsToExcluded: true });
    await this.syncToOwnDevices(next);
    return next;
  }
  async setVisibility(nextVisibility: ProfileVisibility): Promise<OwnProfilePhotoRecord> {
    const prev = await this.deps.store.getOwn();
    if (prev.visibility === nextVisibility) return prev;
    const narrowed = isVisibilityNarrower(prev.visibility, nextVisibility);
    const identity = await this.deps.audience.getLocalIdentity();
    const devId = identity?.deviceId ?? randomUUID();
    const updatedBase: OwnProfilePhotoRecord = {
      ...prev,
      visibility: nextVisibility,
      rev: narrowed ? prev.rev : prev.rev + 1,
      authorDeviceId: narrowed ? prev.authorDeviceId : devId,
      updatedAt: this.clock(),
    };
    if (narrowed) {
      return this.rotateProfileKeyInternal(updatedBase, {
        sendRevocationsToExcluded: true,
        deleteServerBlobFirst: true,
      });
    }
    // Widened audience: upload if coming from 'nobody' and we have a local photo.
    if (prev.visibility === "nobody" && prev.cipherPath && prev.blobId) {
      const blob = await this.deps.files.readCiphertext(prev.cipherPath);
      if (blob) {
        const localToken = prev.downloadToken ?? generateProfileDownloadToken();
        const localTokenHash = hashProfileDownloadToken(localToken);
        try {
          const res = await this.deps.api.upload(prev.blobId, blob, null, localTokenHash);
          updatedBase.serverDomain = res.federationDomain ?? null;
          updatedBase.downloadToken = res.federationDomain && res.federationToken ? res.federationToken : localToken;
          updatedBase.pendingUpload = false;
        } catch {
          updatedBase.pendingUpload = true;
        }
      }
    }
    await this.deps.store.saveOwn(updatedBase);
    this.notifyChanged();
    if (!updatedBase.pendingUpload) {
      await this.distributeOwnProfile(updatedBase, { sendRevocationsToExcluded: false });
    }
    await this.syncToOwnDevices(updatedBase);
    return updatedBase;
  }
  async setShareName(shareName: boolean): Promise<OwnProfilePhotoRecord> {
    const prev = await this.deps.store.getOwn();
    if (prev.shareName === shareName) return prev;
    const identity = await this.deps.audience.getLocalIdentity();
    const devId = identity?.deviceId ?? randomUUID();
    if (!shareName) {
      return this.rotateProfileKeyInternal(
        { ...prev, shareName: false, updatedAt: this.clock() },
        { sendRevocationsToExcluded: true, deleteServerBlobFirst: false },
      );
    }
    const nextKey = prev.profileKey ?? generateProfileKey();
    const next: OwnProfilePhotoRecord = {
      ...prev,
      shareName: true,
      profileKey: nextKey,
      versionId: randomUUID(),
      rev: prev.rev + 1,
      authorDeviceId: devId,
      updatedAt: this.clock(),
    };
    await this.deps.store.saveOwn(next);
    this.notifyChanged();
    await this.distributeOwnProfile(next, { sendRevocationsToExcluded: false });
    await this.syncToOwnDevices(next);
    return next;
  }
  async onDisplayNameChanged(): Promise<void> {
    const prev = await this.deps.store.getOwn();
    if (!prev.shareName) return;
    const identity = await this.deps.audience.getLocalIdentity();
    const devId = identity?.deviceId ?? randomUUID();
    const nextKey = prev.profileKey ?? generateProfileKey();
    const next: OwnProfilePhotoRecord = {
      ...prev,
      profileKey: nextKey,
      versionId: randomUUID(),
      rev: prev.rev + 1,
      authorDeviceId: devId,
      updatedAt: this.clock(),
    };
    await this.deps.store.saveOwn(next);
    await this.distributeOwnProfile(next, { sendRevocationsToExcluded: false });
    await this.syncToOwnDevices(next);
  }
  async onContactBlocked(userId: string): Promise<void> {
    // Clear local view of blocked peer immediately.
    const peer = await this.deps.store.getPeer(userId);
    if (peer?.cipherPath) {
      await this.deps.files.deleteCiphertext(peer.cipherPath).catch(() => undefined);
    }
    if (peer?.blobId) this.decryptedMemoryCache.delete(`peer:${userId}:${peer.blobId}`);
    await this.deps.store.deletePeer(userId);
    await this.deps.store.deleteShare("user", userId);
    const own = await this.deps.store.getOwn();
    if (own.profileKey) {
      await this.rotateProfileKeyInternal(own, {
        sendRevocationsToExcluded: false, // Never notify blocked user.
        deleteServerBlobFirst: true,
        syncBlockedUserId: userId,
      });
    } else {
      const id = await this.deps.audience.getLocalIdentity();
      const bumped: OwnProfilePhotoRecord = {
        ...own,
        rev: own.rev + 1,
        authorDeviceId: id?.deviceId ?? randomUUID(),
        updatedAt: this.clock(),
      };
      await this.deps.store.saveOwn(bumped);
      await this.syncToOwnDevices(bumped, { blockedUserId: userId });
    }
    this.notifyChanged();
  }
  async onContactUnblocked(userId: string): Promise<void> {
    const own = await this.deps.store.getOwn();
    const id = await this.deps.audience.getLocalIdentity();
    const bumped: OwnProfilePhotoRecord = {
      ...own,
      rev: own.rev + 1,
      authorDeviceId: id?.deviceId ?? randomUUID(),
      updatedAt: this.clock(),
    };
    await this.deps.store.saveOwn(bumped);
    if (bumped.profileKey && (await this.isUserEligible(userId))) {
      await this.sendProfileToSingleUser(bumped, userId);
    }
    await this.syncToOwnDevices(bumped, { unblockedUserId: userId });
  }
  async onPeerBecameEligible(userId: string): Promise<void> {
    const own = await this.deps.store.getOwn();
    if (own.profileKey && !own.pendingUpload && (await this.isUserEligible(userId))) {
      await this.sendProfileToSingleUser(own, userId);
    }
    // If we had a deferred profile from this peer (e.g. while they were a message request), fetch it now.
    const peer = await this.deps.store.getPeer(userId);
    if (peer && peer.state === "deferred" && peer.blobId && peer.profileKey) {
      await this.deps.store.upsertPeer({ ...peer, state: "pending", updatedAt: this.clock() });
      void this.fetchPeerPhoto(userId);
    }
  }
  async onAccessPossiblyLost(userId: string): Promise<void> {
    const shares = await this.deps.store.listShares("user");
    const hadShare = shares.some((s) => s.targetId === userId);
    if (!hadShare) return;
    if (await this.isUserEligible(userId)) return;
    const own = await this.deps.store.getOwn();
    if (!own.profileKey) return;
    await this.rotateProfileKeyInternal(own, {
      sendRevocationsToExcluded: true,
      deleteServerBlobFirst: true,
    });
  }
  async onOwnDeviceRemoved(deviceId: string): Promise<void> {
    await this.deps.store.deleteShare("own_device", deviceId);
    const own = await this.deps.store.getOwn();
    if (!own.profileKey) return;
    await this.rotateProfileKeyInternal(own, {
      sendRevocationsToExcluded: false,
      deleteServerBlobFirst: true,
    });
  }
  async flushPending(): Promise<void> {
    let own = await this.deps.store.getOwn();
    if (own.visibility === "nobody" && own.pendingUpload) {
      await this.deps.api.deleteOwn().catch(() => undefined);
      own = { ...own, pendingUpload: false, updatedAt: this.clock() };
      await this.deps.store.saveOwn(own);
    } else if (own.pendingUpload && own.cipherPath && own.blobId && own.visibility !== "nobody") {
      const blob = await this.deps.files.readCiphertext(own.cipherPath);
      if (blob) {
        const localToken = own.downloadToken ?? generateProfileDownloadToken();
        const localTokenHash = hashProfileDownloadToken(localToken);
        try {
          let res;
          if (this.pendingPreviousBlobId !== undefined) {
            res = await this.deps.api.upload(own.blobId, blob, this.pendingPreviousBlobId, localTokenHash);
          } else {
            await this.deps.api.deleteOwn();
            res = await this.deps.api.upload(own.blobId, blob, null, localTokenHash);
          }
          this.pendingPreviousBlobId = undefined;
          const revoke = own.pendingRotation;
          const nextToken = res.federationDomain && res.federationToken ? res.federationToken : localToken;
          own = { ...own, serverDomain: res.federationDomain ?? null, downloadToken: nextToken, pendingUpload: false, pendingRotation: false, updatedAt: this.clock() };
          await this.deps.store.saveOwn(own);
          await this.distributeOwnProfile(own, { sendRevocationsToExcluded: revoke });
          await this.syncToOwnDevices(own);
          return;
        } catch {
          return;
        }
      }
    }
    if (own.pendingUpload && (!own.cipherPath || !own.blobId)) {
      own = { ...own, pendingUpload: false, updatedAt: this.clock() };
      await this.deps.store.saveOwn(own);
    }
    if (own.pendingUpload) return;
    if (own.pendingRotation) {
      own = { ...own, pendingRotation: false, updatedAt: this.clock() };
      await this.deps.store.saveOwn(own);
      await this.distributeOwnProfile(own, { sendRevocationsToExcluded: true });
    }
    const pendingUserShares = (await this.deps.store.listShares("user")).filter((sh) => sh.state === "pending");
    if (own.profileKey && pendingUserShares.length > 0) {
      const elig = await this.computeEligibility(own.visibility);
      const wire = serializeProfileControl(await this.buildControlPayload(own));
      for (const sh of pendingUserShares) {
        if (!elig.eligibleUsers.has(sh.targetId)) {
          await this.deps.store.deleteShare("user", sh.targetId);
          continue;
        }
        try {
          await this.deps.transport.sendDirectControl(sh.targetId, wire);
          await this.deps.store.upsertShare({ targetKind: "user", targetId: sh.targetId, rev: own.rev, state: "sent", updatedAt: this.clock() });
        } catch { /* Remains pending for next reconnect/unlock. */ }
      }
    }
    const pendingOwnShares = (await this.deps.store.listShares("own_device")).filter((sh) => sh.state === "pending");
    if (pendingOwnShares.length > 0) {
      const activeIds = new Set(await this.deps.audience.listActiveOwnDeviceIds());
      let anyActive = false;
      for (const sh of pendingOwnShares) {
        if (!activeIds.has(sh.targetId)) await this.deps.store.deleteShare("own_device", sh.targetId);
        else anyActive = true;
      }
      if (anyActive) await this.syncToOwnDevices(own);
    }
  }

  handleIncomingControl(
    plaintext: string,
    ctx: { senderUserId?: string; senderDeviceId: string; channel: "direct" | "group"; groupId?: string },
  ): Promise<boolean> {
    return this.inbound.handleIncomingControl(plaintext, ctx);
  }

  handleOwnDeviceControl(plaintext: string, ctx: { senderUserId?: string; senderDeviceId: string; channel: "direct" | "group" }): Promise<boolean> {
    return this.inbound.handleOwnDeviceControl(plaintext, ctx);
  }
  async hasCachedPeerProfile(userId: string): Promise<boolean> {
    return (await this.deps.store.getPeer(userId)) !== null;
  }
  handleStrangerRevocation(plaintext: string, ctx: { senderUserId?: string; senderDeviceId: string }): Promise<boolean> {
    return this.inbound.handleStrangerRevocation(plaintext, ctx);
  }

  fetchPeerPhoto(userId: string): Promise<Uint8Array | null> {
    return this.inbound.fetchPeerPhoto(userId);
  }

  resolvePeerProfile(userId: string): Promise<ResolvedPeerProfile> {
    return this.inbound.resolvePeerProfile(userId);
  }
  private async rotateProfileKeyInternal(
    base: OwnProfilePhotoRecord,
    opts: {
      sendRevocationsToExcluded: boolean;
      deleteServerBlobFirst: boolean;
      syncBlockedUserId?: string;
    },
  ): Promise<OwnProfilePhotoRecord> {
    const identity = await this.deps.audience.getLocalIdentity();
    const devId = identity?.deviceId ?? randomUUID();
    const now = this.clock();
    // Delete old server blob first when narrowing or blocking so old key cannot fetch while re-uploading.
    let deletedOld = false;
    if (opts.deleteServerBlobFirst && base.blobId) {
      try { await this.deps.api.deleteOwn(); deletedOld = true; } catch { deletedOld = false; }
    }
    const oldPlain = await this.getOwnDecryptedPhoto();
    const newKey = generateProfileKey();
    const versionId = randomUUID();
    let nextBlobId: string | null = null;
    let nextSha256: Uint8Array | null = null;
    let nextSize: number | null = null;
    let nextCipherPath: string | null = null;
    let serverDomain: string | null = null;
    let downloadToken: string | null = null;
    let pendingUpload = false;
    const revokeExcluded = opts.sendRevocationsToExcluded || base.pendingRotation;
    if (oldPlain) {
      nextBlobId = randomUUID();
      const { blob, sha256 } = encryptProfilePhotoBlob({
        profileKey: newKey,
        blobId: nextBlobId,
        imageBytes: oldPlain,
      });
      nextSha256 = sha256;
      nextSize = blob.length;
      nextCipherPath = await this.deps.files.writeCiphertext(nextBlobId, blob);
      const localToken = generateProfileDownloadToken();
      const localTokenHash = hashProfileDownloadToken(localToken);
      downloadToken = localToken;
      if (base.visibility !== "nobody") {
        const prevBlob = deletedOld ? null : base.blobId;
        try {
          const res = await this.deps.api.upload(nextBlobId, blob, prevBlob, localTokenHash);
          serverDomain = res.federationDomain ?? null;
          downloadToken = res.federationDomain && res.federationToken ? res.federationToken : localToken;
          this.pendingPreviousBlobId = undefined;
        } catch {
          pendingUpload = true;
          if (this.pendingPreviousBlobId === undefined) this.pendingPreviousBlobId = prevBlob;
        }
      }
      if (base.cipherPath && base.cipherPath !== nextCipherPath) {
        await this.deps.files.deleteCiphertext(base.cipherPath).catch(() => undefined);
      }
      if (base.blobId) this.decryptedMemoryCache.delete(`own:${base.blobId}`);
      this.decryptedMemoryCache.set(`own:${nextBlobId}`, oldPlain);
    } else if (base.visibility === "nobody") {
      await this.deps.api.deleteOwn().catch(() => undefined);
    }
    const next: OwnProfilePhotoRecord = {
      ...base,
      profileKey: newKey,
      versionId,
      blobId: nextBlobId,
      blobSha256: nextSha256,
      blobSize: nextSize,
      serverDomain,
      downloadToken,
      rev: base.rev + 1,
      authorDeviceId: devId,
      cipherPath: nextCipherPath,
      pendingUpload,
      pendingRotation: pendingUpload && revokeExcluded,
      updatedAt: now,
    };
    await this.deps.store.saveOwn(next);
    this.notifyChanged();
    if (!pendingUpload) {
      await this.distributeOwnProfile(next, { sendRevocationsToExcluded: revokeExcluded });
    }
    await this.syncToOwnDevices(next, { blockedUserId: opts.syncBlockedUserId });
    return next;
  }
  private async buildControlPayload(own: OwnProfilePhotoRecord): Promise<ProfileControlPayload> {
    const dev = own.authorDeviceId ?? (await this.deps.audience.getLocalIdentity())?.deviceId ?? randomUUID();
    if (!own.profileKey || !own.versionId) {
      return { type: PROFILE_CONTROL_TYPE, rev: Math.max(1, own.rev), dev, key: null };
    }
    let photo: ProfilePhotoDescriptor | null = null;
    if (own.blobId && own.blobSha256 && own.blobSize && own.downloadToken) {
      let encryptedPreview: string | null = null;
      if (own.preview && own.preview.length > 0) {
        encryptedPreview = encryptProfilePreview({
          profileKey: own.profileKey,
          versionId: own.versionId,
          previewBytes: own.preview,
        });
      }
      photo = {
        blobId: own.blobId,
        sha256: bytesToBase64(own.blobSha256),
        size: own.blobSize,
        preview: encryptedPreview,
        serverDomain: own.serverDomain,
        downloadToken: own.downloadToken,
      };
    }
    let encryptedName: string | null = null;
    if (own.shareName) {
      const localProfile = await this.deps.profileStore.get();
      const clean = sanitizeProfileDisplayName(localProfile.displayName);
      if (clean) {
        encryptedName = encryptProfileDisplayName({
          profileKey: own.profileKey,
          versionId: own.versionId,
          displayName: clean,
        });
      }
    }
    if (!photo && !encryptedName) {
      return { type: PROFILE_CONTROL_TYPE, rev: Math.max(1, own.rev), dev, key: null };
    }
    return {
      type: PROFILE_CONTROL_TYPE,
      rev: Math.max(1, own.rev),
      dev,
      versionId: own.versionId,
      key: bytesToBase64(own.profileKey),
      photo,
      name: encryptedName,
    };
  }
  private async sendProfileToSingleUser(own: OwnProfilePhotoRecord, userId: string): Promise<void> {
    // Re-check eligibility right before sending.
    if (!(await this.isUserEligible(userId))) return;
    const payload = await this.buildControlPayload(own);
    const json = serializeProfileControl(payload);
    await this.deps.transport.sendDirectControl(userId, json);
    await this.deps.store.upsertShare({
      targetKind: "user",
      targetId: userId,
      rev: payload.rev,
      state: "sent",
      updatedAt: this.clock(),
    });
  }
  private async distributeOwnProfile(
    own: OwnProfilePhotoRecord,
    opts: { sendRevocationsToExcluded: boolean },
  ): Promise<void> {
    const { eligibleUsers, eligibleGroupsForSenderKey, blockedUserIds } =
      await this.computeEligibility(own.visibility);
    const existingShares = await this.deps.store.listShares("user");
    const dev = own.authorDeviceId ?? (await this.deps.audience.getLocalIdentity())?.deviceId ?? randomUUID();
    const now = this.clock();
    // 1. Revoke previously shared users who lost access (never blocked users).
    const revocationJson = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: Math.max(1, own.rev),
      dev,
      key: null,
    });
    for (const share of existingShares) {
      if (!eligibleUsers.has(share.targetId)) {
        if (opts.sendRevocationsToExcluded && !blockedUserIds.has(share.targetId)) {
          await this.deps.transport.sendDirectControl(share.targetId, revocationJson).catch(() => undefined);
        }
        await this.deps.store.deleteShare("user", share.targetId);
      }
    }
    if (eligibleUsers.size === 0) return;
    const payload = await this.buildControlPayload(own);
    const json = serializeProfileControl(payload);
    const coveredByGroup = new Set<string>();
    // 2. Send over group sender-key channels for groups with NO blocked members.
    if (eligibleGroupsForSenderKey.length > 0) {
      const activeGroups = await this.deps.audience.listActiveGroups();
      const groupMap = new Map(activeGroups.map((g) => [g.groupId, g.memberUserIds]));
      for (const gid of eligibleGroupsForSenderKey) {
        try {
          await this.deps.transport.sendGroupControl(gid, json);
          for (const uid of groupMap.get(gid) ?? []) {
            if (eligibleUsers.has(uid)) {
              coveredByGroup.add(uid);
              await this.deps.store.upsertShare({
                targetKind: "user",
                targetId: uid,
                rev: payload.rev,
                state: "sent",
                updatedAt: now,
              });
            }
          }
        } catch {
          // Fall back to direct sends for uncovered members below.
        }
      }
    }
    // 3. Send directly to remaining eligible users (1:1 chats, message requests, and groups containing a blocked user).
    const shareByUser = new Map(existingShares.map((s) => [s.targetId, s]));
    for (const uid of eligibleUsers) {
      if (coveredByGroup.has(uid)) continue;
      const prevShare = shareByUser.get(uid);
      if (prevShare && prevShare.rev >= payload.rev && prevShare.state === "sent") continue;
      try {
        await this.deps.transport.sendDirectControl(uid, json);
        await this.deps.store.upsertShare({ targetKind: "user", targetId: uid, rev: payload.rev, state: "sent", updatedAt: now });
      } catch {
        await this.deps.store.upsertShare({ targetKind: "user", targetId: uid, rev: payload.rev, state: "pending", updatedAt: now });
      }
    }
  }
  private async syncToOwnDevices(
    own: OwnProfilePhotoRecord,
    extra?: { blockedUserId?: string; unblockedUserId?: string },
  ): Promise<void> {
    const identity = await this.deps.audience.getLocalIdentity();
    if (!identity) return;
    const ownDevices = await this.deps.audience.listActiveOwnDeviceIds();
    const targets = ownDevices.filter((d) => d && d !== identity.deviceId);
    if (targets.length === 0) return;
    const localProfile = await this.deps.profileStore.get();
    const payload = await this.buildControlPayload(own);
    const syncJson = serializeOwnProfileSync({
      type: OWN_PROFILE_SYNC_TYPE,
      rev: Math.max(1, own.rev),
      dev: identity.deviceId,
      visibility: own.visibility,
      shareName: own.shareName,
      displayName: sanitizeProfileDisplayName(localProfile.displayName),
      versionId: own.versionId,
      key: own.profileKey ? bytesToBase64(own.profileKey) : null,
      photo: payload.photo ?? null,
      blockedUserId: extra?.blockedUserId,
      unblockedUserId: extra?.unblockedUserId,
    });
    const now = this.clock();
    for (const devId of targets) {
      try {
        await this.deps.transport.sendOwnDeviceControl(devId, syncJson);
        await this.deps.store.upsertShare({ targetKind: "own_device", targetId: devId, rev: Math.max(1, own.rev), state: "sent", updatedAt: now });
      } catch {
        await this.deps.store.upsertShare({ targetKind: "own_device", targetId: devId, rev: Math.max(1, own.rev), state: "pending", updatedAt: now });
      }
    }
  }
}