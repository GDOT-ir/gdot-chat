import { AccountsApi } from "@/lib/api/accounts-api";
import { ApiClient } from "@/lib/api/api-client";
import { DevicesApi } from "@/lib/api/devices-api";
import { GroupsApi } from "@/lib/api/groups-api";
import { KtApi } from "@/lib/api/kt-api";
import { LinkSessionsApi } from "@/lib/api/link-sessions-api";
import { MessagesApi } from "@/lib/api/messages-api";
import { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import { SessionResetApi } from "@/lib/api/session-reset-api";
import { SignalRClient } from "@/lib/api/signalr-client";
import { UsersApi } from "@/lib/api/users-api";
import { createChallengeReauthenticator } from "@/lib/auth/registration";
import { ENABLE_SIGNALR, KT_PUBLIC_KEY_BASE64, LOGIN_ORIGIN } from "@/lib/config";
import { base64ToBytes } from "@/lib/crypto/encoding";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { randomUUID } from "@/lib/crypto/random-id";
import type { SignalService } from "@/lib/crypto/signal-service";
import { SqlBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import { CryptoKeyStore } from "@/lib/db/crypto-key-store";
// eslint-disable-next-line import/no-unresolved -- platform file (database.native.ts / database.web.ts), resolved by Metro
import { sqlCipherDatabase } from "@/lib/db/database";
import type { GroupStore } from "@/lib/db/group-store";
import { IdentityStore } from "@/lib/db/identity-store";
import { NotificationRouteStore } from "@/lib/db/notification-route-store";
import { postRoutedLocalNotification } from "@/lib/notifications/local-notification";
import {
  checkOptionalNotificationPermission,
  MessageNotificationCoordinator,
  NOTIFICATIONS_TOGGLE_ID,
} from "@/lib/notifications/message-notifications";
import { LibSignalSenderKeyStore } from "@/lib/db/libsignal-sender-key-store";
import type { IMessageStore } from "@/lib/db/message-store";
import { ProfileStore } from "@/lib/db/profile-store";
import type { ConversationStore } from "@/lib/db/conversation-store";
import { resolveGroupMemberDisplay } from "@/lib/session/group-member-display";

import { SessionStore } from "@/lib/db/session-store";
import { appHardwareKeys } from "@/lib/identity/app-hardware-keys";
import { ContactTrustService } from "@/lib/identity/contact-trust-service";
import { ContactTrustStore } from "@/lib/identity/contact-trust-store";
import { isOwnDevicePending, type DeviceLinkService } from "@/lib/identity/device-link-service";
import { DeviceListStore } from "@/lib/identity/device-list-store";
import { deviceListSignerKey } from "@/lib/identity/group-membership-verify";
import { IdentityAlertStore, SqlIdentityAlertPersistence } from "@/lib/identity/identity-alerts";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { SqlKtStateStore } from "@/lib/identity/kt-state-store";
import { KtVerifier } from "@/lib/identity/kt-verifier";
import { OwnDeviceControl } from "@/lib/identity/own-device-control";
import { OwnIdentityStore } from "@/lib/identity/own-identity-store";
import { PeerDirectory } from "@/lib/identity/peer-directory";
import {
  HardwareWrappedLibSignalSenderKeyStore,
  HardwareWrappedSenderKeyStore,
  HardwareWrappedSessionStore,
  RecordCipher,
  migrateRecordsToSealed,
} from "@/lib/identity/record-protection";
import { RemovalCosignService } from "@/lib/identity/removal-cosign-service";
import { RemovalCosignStore } from "@/lib/identity/removal-cosign-store";
import { afterUskAdopted } from "@/lib/identity/usk-rotation";
import type { MediaTransferService } from "@/lib/media/media-transfer";
import { activeProfile } from "@/lib/servers/active-profile";
import { appLockStore } from "@/lib/session/app-lock-store";
import { authStore } from "@/lib/session/auth-store";
import { migrateLegacySmashAuthIfNeeded } from "@/lib/session/legacy-auth-migration";
import { migrateLockPrefsAccessibility } from "@/lib/session/lock-prefs";
import { installMembershipSigning } from "@/lib/session/group-membership-sign";
import { MEMBERSHIP_REJECTED_TEXT, memberLeftNotice, membershipWarningNotice } from "@/lib/session/group-membership-notices";
import { GroupMikGuard } from "@/lib/session/group-mik-guard";
import { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import { GroupSyncService } from "@/lib/session/group-sync-service";
import { LibSignalCutoverService, SqlLibSignalCutoverPersistence } from "@/lib/session/libsignal-cutover";
import { SqlSealedSenderStore } from "@/lib/db/sealed-sender-store";
import { SealedSenderService } from "@/lib/session/sealed-sender-service";
import { SealedControlSender, SqlSealedControlOutboxStore } from "@/lib/session/sealed-sender/control-send";
import { SqlFirstContactConsentStore } from "@/lib/session/sealed-sender/first-contact-consent";
import { sqlCipherSenderKeyShareLog } from "@/lib/session/sender-key-share-log";
import type { SyncService } from "@/lib/session/sync-service";
import { useSettingsStore } from "@/stores/settings-store";
import gdotBackgroundSync from "gdot-background-sync";

export function wireCoreAndCrypto() {
  const signalr = new SignalRClient(authStore);
  const apiClient = new ApiClient(authStore);

  authStore.onTokensUpdated(() => {
    if (ENABLE_SIGNALR) {
      void signalr.reconnect();
    }
  });
  const identityStore = new IdentityStore(sqlCipherDatabase);
  // Phase 1 step 2: the Signal identity private key is stored hardware-wrapped (SE / StrongBox /
  // TEE; software only on devices without hardware) inside SQLCipher; the plaintext copy is dropped from memory on lock.
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(
    new CryptoKeyStore(sqlCipherDatabase),
    new IdentityKeyProtector(appHardwareKeys),
  );
  appLockStore.onLock(() => cryptoKeyStore.forgetCachedIdentityKey());
  // Phase 1 step 7: this phone's identity hierarchy (MIK/USK public keys, wrapped USK, DSK) and
  // the verified signed device lists (migration 015).
  const ownIdentityStore = new OwnIdentityStore(sqlCipherDatabase);
  const deviceListStore = new DeviceListStore(sqlCipherDatabase);
  const accountsApi = new AccountsApi(apiClient);
  const linkSessionsApi = new LinkSessionsApi(apiClient);
  // No password anywhere: when the refresh token is rejected, re-login with the device keys.
  apiClient.setReauthenticator(
    createChallengeReauthenticator({
      db: sqlCipherDatabase,
      identityStore,
      cryptoKeyStore,
      ownIdentityStore,
      hardwareKeys: appHardwareKeys,
      loginOrigin: LOGIN_ORIGIN,
      isUnlocked: () => appLockStore.isUnlocked,
    }),
  );
  // Decision 2026-12-06 (2): Signal session records and sender-key secrets are sealed with a key
  // derived from the hardware-unwrapped identity key, so a copied DB cannot decrypt old chats/groups.
  const recordCipher = new RecordCipher(() => cryptoKeyStore.getIdentityPrivateKey());
  const sessionStore = new HardwareWrappedSessionStore(new SessionStore(sqlCipherDatabase), recordCipher);
  let legacyRecordsSealed = false;
  let softwareFallbackAudited = false;
  appLockStore.onUnlock(() => {
    // Round 3 decision (3): no grandfathering — keys in software storage on a phone with secure
    // hardware raise the "set this phone up again" warning (HardwareKeyWarning). Once per process.
    if (!softwareFallbackAudited) {
      softwareFallbackAudited = true;
      void appHardwareKeys.auditSoftwareFallback().catch(() => undefined);
    }
    if (legacyRecordsSealed) return;
    void migrateRecordsToSealed(sqlCipherDatabase, recordCipher)
      .then(() => {
        legacyRecordsSealed = true;
      })
      // Not signed in yet / key unavailable: legacy rows stay readable and seal on their next save.
      .catch(() => undefined);
  });
  const rawLibSignalSenderKeyStore = new LibSignalSenderKeyStore(sqlCipherDatabase);
  const libSignalSenderKeyStore = new HardwareWrappedLibSignalSenderKeyStore(rawLibSignalSenderKeyStore, recordCipher);
  const crypto = new LibSignalAdapter(
    identityStore,
    cryptoKeyStore,
    sessionStore,
    { senderKeyStore: libSignalSenderKeyStore },
  );
  const devicesApi = new DevicesApi(apiClient);
  const messagesApi = new MessagesApi(apiClient);
  const sessionResetApi = new SessionResetApi(apiClient);
  const usersApi = new UsersApi(apiClient);
  const groupsApi = new GroupsApi(apiClient);

  return {
    signalr,
    apiClient,
    identityStore,
    cryptoKeyStore,
    ownIdentityStore,
    deviceListStore,
    accountsApi,
    linkSessionsApi,
    recordCipher,
    sessionStore,
    libSignalSenderKeyStore,
    crypto,
    devicesApi,
    messagesApi,
    sessionResetApi,
    usersApi,
    groupsApi,
  };
}

export type CoreAndCrypto = ReturnType<typeof wireCoreAndCrypto>;

export function wireIdentityAndGroups(deps: {
  core: CoreAndCrypto;
  signalService: SignalService;
  groupStore: GroupStore;
  senderKeyStore: HardwareWrappedSenderKeyStore;
  messageStore: IMessageStore;
  getDeviceLinkService: () => DeviceLinkService;
  getConversationStore?: () => ConversationStore | null;
  getLocalServerDomain?: () => Promise<string | null>;
  getProfilePhotoService?: () => { onAccessPossiblyLost(userId: string): Promise<void> } | null;
  getPirStatusService?: () => { onAccessPossiblyLost(userId: string): Promise<void> } | null;
}) {
  const {
    getConversationStore,
    getLocalServerDomain,
    getProfilePhotoService,
    getPirStatusService,
    core: {
      apiClient,
      identityStore,
      ownIdentityStore,
      deviceListStore,
      accountsApi,
      crypto,
      messagesApi,
      usersApi,
      groupsApi,
    },
    signalService,
    groupStore,
    senderKeyStore,
    messageStore,
    getDeviceLinkService,
  } = deps;

  // Step 9: identity alerts + KT head are persisted; every device that receives ciphertext comes
  // from a verified, MIK-pinned (and, with KT on, logged) device list.
  const identityAlerts = new IdentityAlertStore(Date.now, new SqlIdentityAlertPersistence(sqlCipherDatabase));
  appLockStore.onUnlock(() => void identityAlerts.hydrate());
  const ktVerifier = new KtVerifier({
    source: new KtApi(apiClient),
    publicKey: KT_PUBLIC_KEY_BASE64 ? base64ToBytes(KT_PUBLIC_KEY_BASE64) : null,
    state: new SqlKtStateStore(sqlCipherDatabase),
    alerts: identityAlerts,
    witnessPolicy: () => {
      const p = activeProfile();
      return {
        serverId: p.serverId,
        witnesses: p.ktWitnesses ?? [],
        quorum: p.ktWitnessQuorum ?? 0,
      };
    },
  });
  const contactTrustStore = new ContactTrustStore(sqlCipherDatabase);
  const contactTrustRef: { current: ContactTrustService | null } = { current: null };
  const groupKeysRef: { current: GroupSenderKeyService | null } = { current: null };
  const controlSenderRef: { current: SealedControlSender | null } = { current: null };
  const peerDirectory = new PeerDirectory({
    accountsApi,
    deviceListStore,
    trustStore: contactTrustStore,
    ownIdentityStore,
    alerts: identityAlerts,
    kt: ktVerifier,
    afterRefresh: async (userId) => {
      await contactTrustRef.current?.migrateLegacy(userId);
    },
    // Round-6 decision 2 + PERF-46: a removed / re-keyed device → purge queued sealed control
    // payloads for removed devices and rotate our group sender keys.
    onDevicesShrunk: async (userId, change) => {
      for (const deviceId of change.removed) {
        await controlSenderRef.current?.purgeForDevice(deviceId).catch(() => undefined);
      }
      await groupKeysRef.current?.rotateForAccountChange(userId);
    },
  });
  signalService.setDeviceGate(peerDirectory);
  // Phase 3 round 2: create / add / remove / leave are always signed on top of the verified chain.
  installMembershipSigning(groupsApi, {
    signer: async () => {
      const own = await ownIdentityStore.get();
      if (!own) throw new Error("This phone cannot sign group membership yet");
      return {
        own,
        hardwareKeys: appHardwareKeys,
        deviceListStore,
        mikOf: async (userId: string) => {
          await peerDirectory.verifiedDevices(userId, { force: true });
          const row = await deviceListStore.latest(userId);
          if (!row) throw new Error("This member's device list could not be verified");
          return row.signed.list.mikPublic;
        },
        localOps: (groupId: string) => groupStore.listMembershipOps(groupId),
        isVerified: async (userId: string) => !!(await contactTrust.status(userId)).verified,
      };
    },
    syncGroup: (groupId) => groupSyncService.syncGroup(groupId),
    newGroupId: () => randomUUID(),
  });
  // SEC-93: route contact-trust / own-device control payloads and group SKDM distributions
  // strictly through sealed sender + durable queue when sealed sender is configured.
  const controlSender = new SealedControlSender({
    messagesApi,
    store: new SqlSealedControlOutboxStore(sqlCipherDatabase),
  });
  controlSenderRef.current = controlSender;
  const sendSignal = async (args: { recipientUserId: string; recipientDeviceId: string; plaintext: string }) => {
    const payload = await signalService.encryptOutgoing(args.recipientUserId, args.recipientDeviceId, args.plaintext);
    await controlSender.send({
      kind: "contact_trust",
      recipientUserId: payload.recipientUserId,
      recipientDeviceId: payload.recipientDeviceId,
      messageType: payload.messageType,
      ciphertextBase64: payload.ciphertextBase64,
    });
  };
  const contactTrust = new ContactTrustService({
    directory: peerDirectory,
    trustStore: contactTrustStore,
    ownIdentityStore,
    hardwareKeys: appHardwareKeys,
    alerts: identityAlerts,
    identityStore,
    distribute: sendSignal,
    // Strict-mode acknowledgement / accepted identity: the released devices get our group keys.
    onDevicesReleased: (userId, deviceIds) => groupSenderKeyService.shareOwnKeysWithReleasedDevices(userId, deviceIds),
    // Round 2b: accepting a member's new identity releases them in groups where it did not match.
    onIdentityAccepted: async (userId) => {
      for (const groupId of await groupMikGuard.accept(userId)) {
        await groupSenderKeyService.shareOwnKeyWithUser(groupId, userId).catch(() => undefined);
      }
    },
  });
  contactTrustRef.current = contactTrust;
  const mediaTransferRef: { current: MediaTransferService | null } = { current: null };

  const groupSenderKeyService: GroupSenderKeyService = new GroupSenderKeyService({
    store: senderKeyStore,
    libSignal: { provider: crypto.provider, stores: crypto.stores },
    groupStore,
    groupsApi,
    localUserId: "",
    localDeviceId: "",
    assertCanSend: async (groupId) => {
      if (!useSettingsStore.getState().getToggle("group-unverified-block")) return null;
      const me = (await ownIdentityStore.get())?.userId;
      const members = await groupStore.listMembers(groupId, true);
      for (const m of members) {
        if (m.userId === me || m.reviewState !== "pending") continue;
        const status = await contactTrust.status(m.userId).catch(() => null);
        if (!status?.verified) {
          return `Review ${m.username || "the new member"} before sending. Their safety number is not verified.`;
        }
      }
      return null;
    },
    shouldShareWith: async (groupId, userId) => {
      const members = await groupStore.listMembers(groupId, false);
      const m = members.find((x) => x.userId === userId);
      if (m?.authState === "quarantine" || m?.mikMismatch) return false;
      if (!useSettingsStore.getState().getToggle("group-unverified-block")) return true;
      if (!m || m.reviewState !== "pending") return true;
      const status = await contactTrust.status(userId).catch(() => null);
      return !!status?.verified;
    },
    // FEAT-47: never store a 1:1 delivery key received via a group from a blocked sender.
    isBlockedSender: (sender) => new SqlBlockedSenderStore(sqlCipherDatabase).isBlocked(sender),
    // BUG-08: app open only shares / requests the sender keys that are still missing.
    shareLog: sqlCipherSenderKeyShareLog(sqlCipherDatabase),
    // Round 2b: membership heads in members' messages, and the identity-key check on inbound.
    onPeerMembershipHead: (groupId, userId, head) => groupSyncService.handlePeerMembershipHead(groupId, userId, head),
    checkMemberIdentity: async (groupId, userId) => {
      const r = await groupMikGuard.checkMember(groupId, userId);
      if (r.newMismatch) await groupSenderKeyService.rotateOwnSenderKey(groupId);
    },
    listMemberDevices: async (userId) =>
      (await peerDirectory.sendableDevices(userId)).map((d) => ({ deviceId: d.deviceId })),
    distribute: async ({ recipientUserId, recipientDeviceId, plaintext }) => {
      const payload = await signalService.encryptOutgoing(
        recipientUserId,
        recipientDeviceId,
        plaintext,
      );
      await controlSender.send({
        kind: "group_skdm",
        recipientUserId: payload.recipientUserId,
        recipientDeviceId: payload.recipientDeviceId,
        messageType: payload.messageType,
        ciphertextBase64: payload.ciphertextBase64,
      });
    },
    messageStore,
    localUsername: async () => {
      const uid = groupSenderKeyService.getLocalUserId();
      if (!uid) return null;
      try {
        return (await usersApi.getProfile(uid)).username;
      } catch {
        return null;
      }
    },
    localServerDomain: getLocalServerDomain,
    resolveUsername: async (userId) => {
      try {
        const conv = await getConversationStore?.()?.getByPeer(userId);
        if (conv?.peerUsername) {
          const disp = resolveGroupMemberDisplay({ userId, local1to1Username: conv.peerUsername });
          if (disp.source === "local_1to1") return disp.label;
        }
      } catch {
        // ignore
      }
      try {
        const groups = await groupStore.listActiveGroupIdsForMember(userId);
        for (const gid of groups) {
          const members = await groupStore.listMembers(gid, false);
          const m = members.find((x) => x.userId === userId);
          if (m && (m.usernameSource === "self_e2ee" || m.usernameSource === "kt_verified" || m.usernameSource === "kt_failed")) {
            return resolveGroupMemberDisplay({
              userId,
              memberUsername: m.username,
              usernameSource: m.usernameSource,
              serverDomain: m.serverDomain ?? null,
            }).label;
          }
        }
      } catch {
        // ignore
      }
      try {
        return (await usersApi.getProfile(userId)).username;
      } catch {
        return null;
      }
    },
  });
  groupKeysRef.current = groupSenderKeyService;
  // Round 2b: pinned (signed chain) vs current verified master identity key of each group member.
  const groupMikGuard = new GroupMikGuard({
    groupStore,
    currentMik: async (userId) => {
      await peerDirectory.verifiedDevices(userId).catch(() => null);
      const trust = await contactTrustStore.get(userId);
      return trust ? (trust.mikChangedTo ?? trust.mikPublic) : null;
    },
    localUserId: () => groupSenderKeyService.getLocalUserId(),
    notice: (groupId, text, key) => groupSenderKeyService.insertSystemNotice(groupId, text, key),
  });

  // Step 8: USK request / share between this account's own devices (Signal-encrypted).
  const ownDeviceControl: OwnDeviceControl = new OwnDeviceControl({
    ownIdentityStore,
    hardwareKeys: appHardwareKeys,
    accountsApi,
    distribute: sendSignal,
    onUskShared: (deviceId) => contactTrust.shareAllWith(deviceId),
    // Round 8: adopted a replaced USK → re-sign cross-signatures, refresh device names.
    onUskAdopted: afterUskAdopted(contactTrust),
    onUskReceived: () => void getDeviceLinkService().refresh(),
    // Round 9: another own device asks us to co-sign removing a third.
    onRemovalCosign: (request, senderDeviceId) => removalCosignService.receive(request, senderDeviceId),
  });
  const notificationRouteStore = new NotificationRouteStore(sqlCipherDatabase);
  const messageNotificationCoordinator = new MessageNotificationCoordinator({
    isDbOpen: () => sqlCipherDatabase.isOpen(),
    isUnlocked: () => appLockStore.isUnlocked,
    isNotificationsEnabled: () => useSettingsStore.getState().getToggle(NOTIFICATIONS_TOGGLE_ID),
    routeStore: notificationRouteStore,
    native: gdotBackgroundSync,
    hasPermission: checkOptionalNotificationPermission,
  });
  const removalCosignStore = new RemovalCosignStore(sqlCipherDatabase);
  const removalCosignService: RemovalCosignService = new RemovalCosignService({
    accountsApi,
    ownIdentityStore,
    hardwareKeys: appHardwareKeys,
    deviceListStore,
    store: removalCosignStore,
    distribute: sendSignal,
    onRemoved: () => getDeviceLinkService().refresh(),
    onIncomingRequest: () =>
      void postRoutedLocalNotification({
        title: "Device removal approval requested",
        body: "Open Devices to review.",
        route: { kind: "devices" },
        isDbOpen: () => sqlCipherDatabase.isOpen(),
        isUnlocked: () => appLockStore.isUnlocked,
        routeStore: notificationRouteStore,
        native: gdotBackgroundSync,
      }).catch(() => undefined),
  });
  appLockStore.onUnlock(() => {
    void notificationRouteStore.purgeExpired().catch(() => undefined);
    void removalCosignService.hydrate().catch(() => undefined);
  });
  const groupSyncService = new GroupSyncService({
    onMemberLeft: async (userId) => {
      const svc = getProfilePhotoService?.();
      if (svc) await svc.onAccessPossiblyLost(userId);
      const pir = getPirStatusService?.();
      if (pir) await pir.onAccessPossiblyLost(userId).catch(() => undefined);
    },
    groupsApi,
    groupStore,
    senderKeys: groupSenderKeyService,
    // Null until SyncService.start() sets the identity → sync is a no-op before that.
    localUserId: () => groupSenderKeyService.getLocalUserId(),
    membershipSignerKey: () =>
      deviceListSignerKey({
        deviceListStore,
        refresh: (userId) => peerDirectory.verifiedDevices(userId, { force: true }),
        now: Date.now,
      }),
    onMembershipRejected: async (groupId, info) => {
      await groupSenderKeyService.insertSystemNotice(
        groupId,
        MEMBERSHIP_REJECTED_TEXT,
        `gm-reject:${groupId}:${info.reason}:${info.epoch}`,
      );
    },
    onMembershipWarning: async (groupId, info) => {
      const n = membershipWarningNotice(groupId, info);
      await groupSenderKeyService.insertSystemNotice(groupId, n.text, n.key);
    },
    onMembersLeft: async (groupId, departures) => {
      const members = await groupStore.listMembers(groupId, false);
      for (const d of departures) {
        const mem = members.find((m) => m.userId === d.userId);
        const conv = await getConversationStore?.()?.getByPeer(d.userId).catch(() => null);
        const name = mem
          ? resolveGroupMemberDisplay({ userId: d.userId, memberUsername: mem.username, usernameSource: mem.usernameSource, serverDomain: mem.serverDomain, local1to1Username: conv?.peerUsername }).label
          : "A member";
        const n = memberLeftNotice(groupId, d.userId, d.epoch, name);
        await groupSenderKeyService.insertSystemNotice(groupId, n.text, n.key);
      }
    },
    mikGuard: { checkGroup: (groupId) => groupMikGuard.checkGroup(groupId) },
    onMembersAdded: async (groupId, userIds) => {
      const members = await groupStore.listMembers(groupId, false);
      for (const id of userIds) {
        const mem = members.find((m) => m.userId === id);
        const conv = await getConversationStore?.()?.getByPeer(id).catch(() => null);
        const name = mem
          ? resolveGroupMemberDisplay({ userId: id, memberUsername: mem.username, usernameSource: mem.usernameSource, serverDomain: mem.serverDomain, local1to1Username: conv?.peerUsername }).label
          : "A member";
        const status = await contactTrust.status(id).catch(() => null);
        const state = status?.mikChanged ? "safety number changed" : status?.verified ? "verified" : "not verified";
        await groupSenderKeyService.insertSystemNotice(
          groupId,
          `${name} joined the group. Safety number: ${state}.`,
          `join:${groupId}:${id}:${members.find((m) => m.userId === id)?.joinedAt ?? 0}`,
        );
      }
    },
  });
  // SEC-01/06: unknown senders trigger one throttled server-truth membership refresh.
  groupSenderKeyService.setMembershipRefresher(async (groupId) => {
    await groupSyncService.syncGroup(groupId);
  });

  return {
    identityAlerts,
    ktVerifier,
    contactTrustStore,
    peerDirectory,
    controlSender,
    sendSignal,
    contactTrust,
    mediaTransferRef,
    groupSenderKeyService,
    groupMikGuard,
    ownDeviceControl,
    notificationRouteStore,
    messageNotificationCoordinator,
    removalCosignStore,
    removalCosignService,
    groupSyncService,
  };
}

export type IdentityAndGroups = ReturnType<typeof wireIdentityAndGroups>;

export function wireSealedSenderAndCutover(deps: {
  core: CoreAndCrypto;
  identity: IdentityAndGroups;
  signalService: SignalService;
  groupStore: GroupStore;
  syncService: SyncService;
  mediaTransfer: MediaTransferService;
}) {
  const {
    core: { apiClient, identityStore, ownIdentityStore, deviceListStore, cryptoKeyStore, sessionStore, libSignalSenderKeyStore, crypto },
    identity: { peerDirectory, groupSenderKeyService, controlSender, ownDeviceControl },
    signalService,
    groupStore,
    syncService,
    mediaTransfer,
  } = deps;

  const sealedSenderApi = new SealedSenderApi(apiClient);
  const sealedSenderStore = new SqlSealedSenderStore(sqlCipherDatabase, {
    legacyMigration: { profileId: activeProfile().id },
  });
  const sealedSenderService = new SealedSenderService({
    api: sealedSenderApi,
    store: sealedSenderStore,
    libSignal: { provider: crypto.provider, stores: crypto.stores },
    getServerConfig: () => {
      const prof = activeProfile();
      if (!prof.serverId || (!prof.libSignalTrustRootPublicKey && !prof.senderCertPublicKey)) return null;
      return {
        serverId: prof.serverId,
        senderCertPublicKey: prof.senderCertPublicKey ?? null,
        libSignalTrustRootPublicKey: prof.libSignalTrustRootPublicKey ?? null,
      };
    },
    getLocalIdentity: async () => {
      const local = await identityStore.getLocalIdentity();
      const priv = await cryptoKeyStore.getIdentityPrivateKey();
      if (!local || !priv) return null;
      return {
        userId: local.userId,
        deviceId: local.deviceId,
        identityPublicKey: local.identityKeyPublic,
        identityPrivateKey: priv,
      };
    },
    isDevicePending: () => isOwnDevicePending({ ownIdentityStore, deviceListStore }),
    lookupVerifiedDevice: async (userId: string, deviceId: string) => {
      try {
        const identityKey = await peerDirectory.requireSendable(userId, deviceId);
        return { active: true, identityKey };
      } catch {
        return null;
      }
    },
  });
  controlSender.setSealedSender(sealedSenderService);
  ownDeviceControl.setDeliveryKeySync({
    getOwnDeliveryKey: () => sealedSenderService.getOwnDeliveryKeyBase64(),
    rememberOwnDeviceDeliveryKey: (deviceId, keyBase64, updatedAt) =>
      sealedSenderService.rememberPeerDeliveryKey(deviceId, keyBase64, updatedAt),
  });
  sealedSenderService.setOnOwnDeliveryKeyRotated((freshKey) => {
    void groupSenderKeyService.broadcastOwnPeerDeliveryKeyToAllGroups().catch(() => undefined);
    void ownDeviceControl.pushOwnDeliveryKeyUpdate(freshKey).catch(() => undefined);
  });
  syncService.setFirstContactConsentStore?.(new SqlFirstContactConsentStore(sqlCipherDatabase));
  syncService.setControlOutboxFlusher?.((deviceId) => controlSender.flush(deviceId));
  syncService.setSealedSender(sealedSenderService);
  groupSenderKeyService.setSealedSender(sealedSenderService, async (groupId: string) => {
    const members = await groupStore.listMembers(groupId, true);
    const targets: { userId: string; deviceId: string }[] = [];
    for (const m of members) {
      const devs = await peerDirectory.sendableDevices(m.userId);
      for (const d of devs) targets.push({ userId: m.userId, deviceId: d.deviceId });
    }
    return targets;
  });
  mediaTransfer.setSealedSender(sealedSenderApi, () => sealedSenderService.isConfigured());
  const libSignalCutover = new LibSignalCutoverService({
    persistence: new SqlLibSignalCutoverPersistence(sqlCipherDatabase),
    hasLocalIdentity: async () => Boolean(await identityStore.getLocalIdentity()),
    sessionStore,
    libSignalSenderKeyStore,
    clearCryptoCache: () => crypto.clearCache(),
    replenishPreKeys: () => signalService.replenishLocalPreKeysIfNeeded(),
  });
  const legacyProfileStore = new ProfileStore(sqlCipherDatabase);
  appLockStore.onUnlock(() => {
    void authStore.migrateAccessibilityIfNeeded().catch(() => undefined);
    void migrateLockPrefsAccessibility().catch(() => undefined);
    void migrateLegacySmashAuthIfNeeded({ profileStore: legacyProfileStore }).catch(() => undefined);
    void libSignalCutover.runIfNeeded().catch(() => undefined);
  });
  appLockStore.onUnlock(() =>
    void sealedSenderStore
      .migrateFromLegacyAsyncStorageIfNeeded()
      .then(() => sealedSenderService.ensureRegistered())
      .then(() => controlSender.flush())
      .catch(() => undefined),
  );

  return {
    sealedSenderApi,
    sealedSenderService,
    libSignalCutover,
  };
}
