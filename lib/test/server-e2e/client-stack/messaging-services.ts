/**
 * Signal prekeys, KT verifier, peer directory, contact trust, group sender keys,
 * group sync, own-device control, removal co-sign, SyncService, and disappearing timer.
 */
import { KtApi } from "@/lib/api/kt-api";
import type { AuthResult } from "@/lib/api/api-types";
import { PreKeyManager } from "@/lib/crypto/pre-key-manager";
import { SignalService } from "@/lib/crypto/signal-service";
import { MemoryOwnSyncStore } from "@/lib/db/own-sync-store";
import type { ISenderKeyStore } from "@/lib/db/sender-key-store";
import { ContactTrustService } from "@/lib/identity/contact-trust-service";
import { isOwnDevicePending } from "@/lib/identity/device-link-service";
import type { CompletedLink } from "@/lib/identity/device-linking";
import { deviceListSignerKey } from "@/lib/identity/group-membership-verify";
import type { HardwareKeys } from "@/lib/identity/hardware-keys";
import { IdentityAlertStore } from "@/lib/identity/identity-alerts";
import { KtVerifier, MemoryKtStateStore, ktGossipFor } from "@/lib/identity/kt-verifier";
import { OwnDeviceControl } from "@/lib/identity/own-device-control";
import { PeerDirectory } from "@/lib/identity/peer-directory";
import { HardwareWrappedSenderKeyStore } from "@/lib/identity/record-protection";
import { RemovalCosignService } from "@/lib/identity/removal-cosign-service";
import { MemoryRemovalCosignStore } from "@/lib/identity/removal-cosign-store";
import { softwareFallbackGuard } from "@/lib/identity/send-block";
import { afterUskAdopted } from "@/lib/identity/usk-rotation";
import { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import { MemoryDisappearingStore } from "@/lib/session/disappearing/disappearing-store";
import { GroupMikGuard } from "@/lib/session/group-mik-guard";
import { memberLeftNotice, membershipWarningNotice } from "@/lib/session/group-membership-notices";
import {
  GroupSenderKeyService,
  type ControlIngestOutcome,
  type ControlPlaintextContext,
} from "@/lib/session/group-sender-key-service";
import { MemoryNotificationRouteStore } from "@/lib/db/notification-route-store";
import { MessageNotificationCoordinator } from "@/lib/notifications/message-notifications";
import { GroupSyncService } from "@/lib/session/group-sync-service";
import type { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { memorySenderKeyShareLog } from "@/lib/session/sender-key-share-log";
import { SyncService } from "@/lib/session/sync-service";
import type { PhoneStores } from "@/lib/test/memory-phone";
import type { ApiBundle, CreateClientStackOptions, CryptoEngineBundle } from "./api-and-identity";
import { e2eClock, signalrStub } from "./test-hooks";

export async function createMessagingStack(params: {
  opts?: CreateClientStackOptions;
  stores: PhoneStores;
  authStore: MemoryAuthStore;
  auth: AuthResult;
  linked: CompletedLink | null;
  signingKeys: HardwareKeys | null;
  apis: ApiBundle;
  crypto: CryptoEngineBundle;
  onRefreshDeviceLink: () => void;
  onHistoryControl: (plaintext: string, ctx: ControlPlaintextContext) => Promise<boolean>;
}) {
  const { opts, stores, authStore, auth, linked, signingKeys, apis, crypto } = params;
  const { apiClient, devicesApi, messagesApi, usersApi, groupsApi, sessionResetApi, accountsApi } = apis;
  const { hardwareKeys, cryptoKeyStore, recordCipher, sessionStore, engine } = crypto;
  const { identityStore, groupStore, messageStore, conversationStore, quarantineStore } = stores;
  const inboxClock: (() => number) | undefined = opts?.inboxClock;

  const preKeyManager = new PreKeyManager(engine, cryptoKeyStore, identityStore, devicesApi);
  // SEC-26 / SEC-50: pending linked devices already sent SPK+OTKs in LinkSession; replenish on activation.
  if (!opts?.existing && linked?.state !== "PENDING") await preKeyManager.replenishOneTimePreKeys();
  const signalService = new SignalService(engine, identityStore, devicesApi, preKeyManager, sessionStore, {
    isDevicePending: () => isOwnDevicePending({ ownIdentityStore: stores.ownIdentityStore, deviceListStore: stores.deviceListStore, now: e2eClock.now }),
  });
  const senderKeyStore: ISenderKeyStore = recordCipher
    ? new HardwareWrappedSenderKeyStore(stores.senderKeyStore, recordCipher)
    : stores.senderKeyStore;
  const ktApi = new KtApi(apiClient);
  const identityAlerts = new IdentityAlertStore(e2eClock.now, stores.identityAlertRows);
  await identityAlerts.hydrate();
  const ktVerifier: KtVerifier = new KtVerifier({
    source: ktApi,
    publicKey: opts?.ktPublicKey ?? null,
    state: new MemoryKtStateStore(),
    alerts: identityAlerts,
  });

  // Step 9 (same as the app): verified, MIK-pinned device lists gate every encryption.
  const contactTrustRef: { current: ContactTrustService | null } = { current: null };
  const groupKeysRef: { current: GroupSenderKeyService | null } = { current: null };
  const peerDirectory = new PeerDirectory({
    accountsApi,
    deviceListStore: stores.deviceListStore,
    trustStore: stores.contactTrustStore,
    ownIdentityStore: stores.ownIdentityStore,
    alerts: identityAlerts,
    kt: ktVerifier,
    now: e2eClock.now,
    // Tests change device lists and expect the next send to see it (the app uses SignalR + 30 s).
    maxAgeMs: 0,
    afterRefresh: async (userId) => {
      await contactTrustRef.current?.migrateLegacy(userId);
    },
    // Round-6 decision 2: a removed / re-keyed device of a member → rotate our group sender keys.
    onDevicesShrunk: async (userId) => {
      await groupKeysRef.current?.rotateForAccountChange(userId);
    },
  });
  signalService.setDeviceGate(peerDirectory);
  const sendSignal = async ({ recipientUserId, recipientDeviceId, plaintext }: { recipientUserId: string; recipientDeviceId: string; plaintext: string }) => {
    const payload = await signalService.encryptOutgoing(recipientUserId, recipientDeviceId, plaintext);
    await messagesApi.send({
      recipientUserId: payload.recipientUserId,
      recipientDeviceId: payload.recipientDeviceId,
      messageType: payload.messageType,
      ciphertextBase64: payload.ciphertextBase64,
    });
  };
  const contactTrust = new ContactTrustService({
    directory: peerDirectory,
    trustStore: stores.contactTrustStore,
    ownIdentityStore: stores.ownIdentityStore,
    hardwareKeys: signingKeys!,
    alerts: identityAlerts,
    identityStore,
    distribute: sendSignal,
    onDevicesReleased: (userId, deviceIds) => groupSenderKeyService.shareOwnKeysWithReleasedDevices(userId, deviceIds),
    onIdentityAccepted: async (userId) => {
      for (const groupId of await groupMikGuard.accept(userId)) {
        await groupSenderKeyService.shareOwnKeyWithUser(groupId, userId).catch(() => undefined);
      }
    },
    now: e2eClock.now,
  });
  contactTrustRef.current = contactTrust;
  const controlLog: { ctx: ControlPlaintextContext; outcome: ControlIngestOutcome }[] = [];

  // BUG-08: like the app (AsyncStorage there), persisted across a simulated app restart.
  const senderKeyShareLog = memorySenderKeyShareLog();
  const membershipRejections: { groupId: string; reason: string; epoch: number; detail: string }[] = [];
  const groupSenderKeyService: GroupSenderKeyService = new GroupSenderKeyService({
    store: senderKeyStore,
    libSignal: { provider: engine.provider, stores: engine.stores },
    groupStore,
    groupsApi,
    localUserId: "",
    localDeviceId: "",
    // Like the app: a quarantined (server-only) member, or one whose identity key does not match
    // the signed chain, never gets our sender key.
    shouldShareWith: async (groupId, userId) => {
      const m = (await groupStore.listMembers(groupId, false)).find((x) => x.userId === userId);
      return m?.authState !== "quarantine" && !m?.mikMismatch;
    },
    shareLog: senderKeyShareLog,
    onPeerMembershipHead: (groupId, userId, head) => groupSyncService.handlePeerMembershipHead(groupId, userId, head),
    checkMemberIdentity: async (groupId, userId) => {
      const r = await groupMikGuard.checkMember(groupId, userId);
      if (r.newMismatch) await groupSenderKeyService.rotateOwnSenderKey(groupId);
    },
    listMemberDevices: async (userId) =>
      (await peerDirectory.sendableDevices(userId)).map((d) => ({ deviceId: d.deviceId })),
    distribute: sendSignal,
    messageStore,
    ...(inboxClock ? { clock: inboxClock } : {}),
    resolveUsername: async (userId) => {
      try {
        return (await usersApi.getProfile(userId)).username;
      } catch {
        return null;
      }
    },
  });
  groupKeysRef.current = groupSenderKeyService;
  const groupMikGuard = new GroupMikGuard({
    groupStore,
    currentMik: async (userId) => {
      await peerDirectory.verifiedDevices(userId).catch(() => null);
      const trust = await stores.contactTrustStore.get(userId);
      return trust ? (trust.mikChangedTo ?? trust.mikPublic) : null;
    },
    localUserId: () => groupSenderKeyService.getLocalUserId(),
    notice: (groupId, text, key) => groupSenderKeyService.insertSystemNotice(groupId, text, key),
  });
  const membershipWarnings: { groupId: string; kind: string; epoch: number }[] = [];
  const groupSyncService = new GroupSyncService({
    groupsApi,
    groupStore,
    senderKeys: groupSenderKeyService,
    localUserId: () => groupSenderKeyService.getLocalUserId(),
    // Phase 3 round 2, like the app: the verified signed chain decides who is in the group.
    membershipSignerKey: () =>
      deviceListSignerKey({
        deviceListStore: stores.deviceListStore,
        refresh: (userId) => peerDirectory.verifiedDevices(userId, { force: true }),
        now: e2eClock.now,
      }),
    onMembershipRejected: async (groupId, info) => {
      membershipRejections.push({ groupId, ...info });
    },
    onMembershipWarning: async (groupId, info) => {
      membershipWarnings.push({ groupId, kind: info.kind, epoch: info.epoch });
      const n = membershipWarningNotice(groupId, info);
      await groupSenderKeyService.insertSystemNotice(groupId, n.text, n.key);
    },
    onMembersLeft: async (groupId, departures) => {
      const members = await groupStore.listMembers(groupId, false);
      for (const d of departures) {
        const n = memberLeftNotice(groupId, d.userId, d.epoch, members.find((m) => m.userId === d.userId)?.username || "A member");
        await groupSenderKeyService.insertSystemNotice(groupId, n.text, n.key);
      }
    },
    mikGuard: { checkGroup: (groupId) => groupMikGuard.checkGroup(groupId) },
  });
  groupSenderKeyService.setMembershipRefresher(async (groupId) => {
    await groupSyncService.syncGroup(groupId);
  });

  const ownDeviceControl: OwnDeviceControl = new OwnDeviceControl({
    ownIdentityStore: stores.ownIdentityStore,
    hardwareKeys: signingKeys!,
    accountsApi,
    distribute: sendSignal,
    onUskShared: (deviceId) => contactTrust.shareAllWith(deviceId),
    // Round 8: same wiring as the app (lib/services/app-services.ts).
    onUskAdopted: afterUskAdopted(contactTrust),
    onUskReceived: () => void params.onRefreshDeviceLink(),
    onRemovalCosign: (request, senderDeviceId) => removalCosign.receive(request, senderDeviceId),
    now: e2eClock.now,
  });
  const removalCosign: RemovalCosignService = new RemovalCosignService({
    accountsApi,
    ownIdentityStore: stores.ownIdentityStore,
    hardwareKeys: signingKeys!,
    deviceListStore: stores.deviceListStore,
    store: new MemoryRemovalCosignStore(),
    distribute: sendSignal,
    now: e2eClock.now,
    onRemoved: () => params.onRefreshDeviceLink(),
  });

  // Phase 3 round 1: read marks / read-notice queue (memory, like the other stores here).
  const ownSyncStore = new MemoryOwnSyncStore(() => messageStore.messages.values());
  const syncService = new SyncService(
    messagesApi,
    signalrStub(),
    signalService,
    messageStore,
    conversationStore,
    identityStore,
    authStore,
    stores.reactionStore,
    null,
    {
      quarantineStore,
      attemptStore: stores.attemptStore,
      sessionResetApi,
      sessionStore,
      outboxStore: stores.outboxStore,
      ...(inboxClock ? { clock: inboxClock } : {}),
      // Phase 3 round 1: no random wait for read notices in tests (tests may also flushReadSync()).
      readSyncDelayMs: () => 0,
      ownSyncStore,
      deviceDirectory: {
        sendableDevices: (userId) => peerDirectory.sendableDevices(userId),
      },
      resolveUsername: async (userId) => {
        try {
          return (await usersApi.getProfile(userId)).username;
        } catch {
          return null;
        }
      },
      // Same wiring as the app, plus a log of every control decision for assertions.
      ingestSenderKeyDistribution: async (plaintext, ctx) => {
        const outcome = await groupSenderKeyService.ingestControlPlaintextDetailed(plaintext, ctx);
        if (outcome.consumed) controlLog.push({ ctx, outcome });
        return outcome.consumed;
      },
      groupSenderKeyService,
      groupSyncService,
      groupStore,
      groupReceiptStore: stores.groupReceiptStore,
      // Step 11: like the app — a real software fallback blocks every user send.
      sendGuard: hardwareKeys ? softwareFallbackGuard(hardwareKeys) : null,
      ingestOwnDeviceControl: async (plaintext, ctx) =>
        (await ownDeviceControl.handle(plaintext, ctx)) ||
        (await params.onHistoryControl(plaintext, ctx)) ||
        (await contactTrust.handleControl(plaintext, ctx)),
      ktGossip: ktVerifier.enabled ? ktGossipFor(ktVerifier) : null,
      onIncomingMessage: async (target) => {
        await notificationCoordinator.notifyIncomingMessage(target);
      },
      onConversationRead: (conversationId) => notificationCoordinator.clearForConversation(conversationId),
    },
  );
  const notificationRouteStore = new MemoryNotificationRouteStore();
  const postedNotifications: {
    title: string;
    body: string;
    tag: string;
    token: string | null;
    replaceGenericPending: boolean;
  }[] = [];
  const cancelledNotificationTags: string[] = [];
  const notificationCoordinator = new MessageNotificationCoordinator({
    isDbOpen: () => true,
    isUnlocked: () => true,
    isNotificationsEnabled: () => true,
    routeStore: notificationRouteStore,
    native: {
      showCoalescedLocalNotification: async (title, body, tag, token, replaceGenericPending) => {
        postedNotifications.push({
          title,
          body,
          tag,
          token: token ?? null,
          replaceGenericPending: Boolean(replaceGenericPending),
        });
        return true;
      },
      cancelLocalNotification: async (tag) => {
        cancelledNotificationTags.push(tag);
        return true;
      },
      cancelGenericPendingNotification: async () => true,
    },
  });
  notificationCoordinator.setAppInForeground(false);
  // What SyncService.start() does for identity (start() itself is not used: no timers/SignalR).
  groupSenderKeyService.setLocalIdentity(auth.userId, auth.deviceId);

  // Round 6: disappearing messages, wired like the app (memory stores; the test drives sweeps and
  // the clock — `disappearingClock.offsetMs` moves this phone's expiry clock forward).
  const disappearingClock = { offsetMs: 0 };
  const disappearingStore = new MemoryDisappearingStore();
  const deletedAttachmentFiles: string[] = [];
  const disappearing = new DisappearingService({
    store: disappearingStore,
    messageStore,
    reactionStore: stores.reactionStore,
    attachmentStore: stores.attachmentStore,
    conversationStore,
    groupStore,
    outboxStore: stores.outboxStore,
    groupReceiptStore: stores.groupReceiptStore,
    deleteAttachmentFiles: async (row) => void deletedAttachmentFiles.push(row.attachmentId),
    localIdentity: async () => ({ userId: auth.userId, deviceId: auth.deviceId }),
    sendDirect: (conversation, plaintext) => syncService.encryptAndPost(conversation, plaintext),
    sendGroup: (groupId, plaintext) => groupSenderKeyService.encryptAndSendGroupPlaintext(groupId, plaintext),
    displayName: async (userId) => (await conversationStore.getByPeer(userId))?.peerUsername ?? null,
    now: () => Date.now() + disappearingClock.offsetMs,
    setTimer: () => null,
    clearTimer: () => undefined,
  });
  syncService.setDisappearing(disappearing);

  return {
    signalService,
    senderKeyStore,
    ktApi,
    identityAlerts,
    ktVerifier,
    peerDirectory,
    sendSignal,
    contactTrust,
    controlLog,
    senderKeyShareLog,
    membershipRejections,
    membershipWarnings,
    groupSenderKeyService,
    groupSyncService,
    ownDeviceControl,
    removalCosign,
    ownSyncStore,
    syncService,
    notificationRouteStore,
    notificationCoordinator,
    postedNotifications,
    cancelledNotificationTags,
    disappearingClock,
    disappearingStore,
    deletedAttachmentFiles,
    disappearing,
  };
}

export type MessagingStack = Awaited<ReturnType<typeof createMessagingStack>>;
