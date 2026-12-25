/**
 * A real client stack for server E2E tests: real REST clients against the test
 * API, real libsignal 1:1 sessions, real Sender Keys v2, real GroupSyncService,
 * GroupSenderKeyService, InboundEnvelopeProcessor and SyncService — only the
 * persistence layer is in-memory and SignalR is replaced by explicit pulls.
 * Every stack registers its own fresh MIK account (fresh recovery code, hardware DSK, signed
 * device list v1, challenge login — the production registration path; no password anywhere), so
 * tests are isolated. `linkFrom` adds the stack as a second phone of that account (MIK instant
 * add); `existing` runs on a phone that an app flow (registerUser / signInOnThisPhone) prepared.
 *
 * Facade delegating construction to focused modules under `./client-stack/`.
 */
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import type { HistoryTransferService } from "@/lib/history/history-transfer-service";
import type { DeviceLinkService } from "@/lib/identity/device-link-service";
import type { InboundEnvelopeProcessor } from "@/lib/session/inbound/inbound-envelope-processor";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { createPhoneStores } from "@/lib/test/memory-phone";
import {
  approverDepsOf,
  createApiBundle,
  createCryptoEngine,
  provisionIdentity,
  type CreateClientStackOptions,
  type ExistingSession,
} from "./client-stack/api-and-identity";
import { createDeviceLinkServiceAndSigning } from "./client-stack/device-actions";
import { createMediaHistoryBackupStack } from "./client-stack/media-and-backup";
import { createMessagingStack } from "./client-stack/messaging-services";
import {
  addGhostGroupMember,
  e2eClock,
  hideGroupMembership,
  pumpAll as pumpAllBase,
  setE2eClockOffset,
  uniqueUsername,
} from "./client-stack/test-hooks";

export {
  addGhostGroupMember,
  approverDepsOf,
  e2eClock,
  hideGroupMembership,
  setE2eClockOffset,
  uniqueUsername,
  type ExistingSession,
};

export type ClientStack = Awaited<ReturnType<typeof createClientStack>>;

export async function createClientStack(
  label: string,
  opts?: CreateClientStackOptions,
) {
  await ensureSignalInitialized();
  const stores = opts?.existing?.stores ?? createPhoneStores();
  const authStore = opts?.existing?.authStore ?? new MemoryAuthStore();
  const apis = createApiBundle(authStore, opts?.baseUrl);
  const crypto = createCryptoEngine(stores, opts?.hardwareKeys);

  const { auth, username, identity, linked, signingKeys } = await provisionIdentity({
    label,
    opts,
    stores,
    authStore,
    apis,
    crypto,
  });

  const deviceLinkRef: { current: DeviceLinkService | null } = { current: null };
  const historyRef: { current: HistoryTransferService | null } = { current: null };

  const messaging = await createMessagingStack({
    opts,
    stores,
    authStore,
    auth,
    linked,
    signingKeys,
    apis,
    crypto,
    onRefreshDeviceLink: () => void deviceLinkRef.current?.refresh(),
    onHistoryControl: (plaintext, ctx) => historyRef.current?.handleControl(plaintext, ctx) ?? Promise.resolve(false),
  });

  const mediaBackup = createMediaHistoryBackupStack({
    label,
    enableMedia: opts?.media,
    stores,
    signingKeys,
    apis,
    messaging,
  });
  historyRef.current = mediaBackup.historyTransfer;

  const deviceActions = createDeviceLinkServiceAndSigning({
    label,
    stores,
    signingKeys,
    identity,
    apis,
    messaging,
  });
  deviceLinkRef.current = deviceActions.deviceLinkService;

  const { messageStore, groupStore, conversationStore, quarantineStore } = stores;
  const stack = {
    label,
    username,
    /** Served membership chains this phone refused (rollback, fork, bad signature…). */
    membershipRejections: messaging.membershipRejections,
    /** Possible-withholding warnings this phone raised (hidden changes, diverged, stale signer). */
    membershipWarnings: messaging.membershipWarnings,
    userId: auth.userId,
    deviceId: auth.deviceId,
    authStore,
    authApi: apis.authApi,
    apiClient: apis.apiClient,
    stores,
    /** The crypto key store the stack actually uses (hardware-wrapped unless disabled). */
    cryptoKeyStore: crypto.cryptoKeyStore,
    /** libsignal key generation / sessions of this phone. */
    engine: crypto.engine,
    hardwareKeys: crypto.hardwareKeys,
    /** The key backend holding this phone's DSK (used for challenge logins / endorsements). */
    signingKeys,
    /** Test-only: recovery code + own identity of an account this stack created or linked. */
    identity,
    /** Session store the stack uses (sealed at rest unless hardwareKeys === false). */
    sessionStore: crypto.sessionStore,
    accountsApi: apis.accountsApi,
    linkSessionsApi: apis.linkSessionsApi,
    ownDeviceControl: messaging.ownDeviceControl,
    removalCosign: messaging.removalCosign,
    deviceLinkService: deviceActions.deviceLinkService,
    /** Step 8: the QR link result when this stack was linked by QR (else null). */
    linked,
    ktApi: messaging.ktApi,
    ktVerifier: messaging.ktVerifier,
    identityAlerts: messaging.identityAlerts,
    peerDirectory: messaging.peerDirectory,
    contactTrust: messaging.contactTrust,
    /**
     * Remove another own device with the recovery code — the same flow as the app's devices
     * screen (lib/auth/link-flows.ts revokeDeviceFromServices): also replaces the USK, re-signs
     * cross-signatures and pushes the new USK to our other devices.
     */
    removeOwnDeviceWithRecovery: deviceActions.removeOwnDeviceWithRecovery,
    /** Round 9: stricter policy by this one device (same flow as the policy screen). */
    strengthenPolicy: deviceActions.strengthenPolicy,
    /** Round 9: any policy change with the recovery code. */
    changePolicyWithRecovery: deviceActions.changePolicyWithRecovery,
    /** Device ids of `userId` in its verified device list that may receive messages now. */
    verifiedDeviceIds: deviceActions.verifiedDeviceIds,
    devicesApi: apis.devicesApi,
    messagesApi: apis.messagesApi,
    usersApi: apis.usersApi,
    groupsApi: apis.groupsApi,
    attachmentsApi: apis.attachmentsApi,
    signalService: messaging.signalService,
    groupStore,
    senderKeyStore: messaging.senderKeyStore,
    messageStore,
    conversationStore,
    quarantineStore,
    groupSenderKeyService: messaging.groupSenderKeyService,
    groupSyncService: messaging.groupSyncService,
    syncService: messaging.syncService,
    notificationRouteStore: messaging.notificationRouteStore,
    notificationCoordinator: messaging.notificationCoordinator,
    postedNotifications: messaging.postedNotifications,
    cancelledNotificationTags: messaging.cancelledNotificationTags,
    disappearing: messaging.disappearing,
    disappearingStore: messaging.disappearingStore,
    disappearingClock: messaging.disappearingClock,
    deletedAttachmentFiles: messaging.deletedAttachmentFiles,
    mediaTransfer: mediaBackup.mediaTransfer,
    mediaFiles: mediaBackup.mediaFiles,
    ownSyncStore: messaging.ownSyncStore,
    mediaDownloads: mediaBackup.mediaDownloads,
    /** Phase 3 round 1b: chat-history transfer (small chunks / segments so tests cross boundaries). */
    historyTransfer: mediaBackup.historyTransfer,
    historyStore: mediaBackup.historyStore,
    /** Phase 3 round 3: encrypted backup file (in-memory files keyed by uri). */
    backupService: mediaBackup.backupService,
    backupStore: mediaBackup.backupStore,
    backupFiles: mediaBackup.backupFiles,
    backupSettings: mediaBackup.backupSettings,
    historyPin: mediaBackup.historyPin,
    historyBlobsApi: mediaBackup.historyBlobsApi,
    senderKeyShareLog: messaging.senderKeyShareLog,
    controlLog: messaging.controlLog,
    /** The real inbound processor inside SyncService (to inject crafted envelopes). */
    get inbound(): InboundEnvelopeProcessor {
      return (messaging.syncService as unknown as { inbound: InboundEnvelopeProcessor }).inbound;
    },
    /** Texts this device stored for a group, oldest first. */
    groupTexts(groupId: string): string[] {
      return [...messageStore.messages.values()]
        .filter((m) => m.conversationId === groupId && m.direction === "incoming")
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((m) => m.plaintext);
    },
    /**
     * Phase 3 round 1: group texts this ACCOUNT sent (from this device or synced from another own
     * device — those are stored as outgoing, not incoming), oldest first.
     */
    groupOwnTexts(groupId: string): string[] {
      return [...messageStore.messages.values()]
        .filter((m) => m.conversationId === groupId && m.direction === "outgoing" && m.kind === "text")
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((m) => m.plaintext);
    },
  };
  return stack;
}

/**
 * Deliver everything: each stack pulls its inbox until a full round makes no
 * progress (control replies can trigger more traffic).
 */
export async function pumpAll(stacks: ClientStack[], maxRounds = 8): Promise<void> {
  return pumpAllBase(stacks, maxRounds);
}
