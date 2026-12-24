/**
 * A real client stack for server E2E tests: real REST clients against the test
 * API, real libsignal 1:1 sessions, real Sender Keys v2, real GroupSyncService,
 * GroupSenderKeyService, InboundEnvelopeProcessor and SyncService — only the
 * persistence layer is in-memory and SignalR is replaced by explicit pulls.
 * Every stack registers its own fresh MIK account (fresh recovery code, hardware DSK, signed
 * device list v1, challenge login — the production registration path; no password anywhere), so
 * tests are isolated. `linkFrom` adds the stack as a second phone of that account (MIK instant
 * add); `existing` runs on a phone that an app flow (registerUser / signInOnThisPhone) prepared.
 */
import { memorySenderKeyShareLog } from "@/lib/session/sender-key-share-log";
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from "@/lib/config";
import { ApiClient } from "@/lib/api/api-client";
import { MemoryOwnSyncStore } from "@/lib/db/own-sync-store";
import type { AuthResult } from "@/lib/api/api-types";
import { AttachmentsApi } from "@/lib/api/attachments-api";
import { AuthApi } from "@/lib/api/auth-api";
import { DevicesApi } from "@/lib/api/devices-api";
import { GroupsApi } from "@/lib/api/groups-api";
import { MessagesApi } from "@/lib/api/messages-api";
import { SessionResetApi } from "@/lib/api/session-reset-api";
import { UsersApi } from "@/lib/api/users-api";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { PreKeyManager } from "@/lib/crypto/pre-key-manager";
import { SignalService } from "@/lib/crypto/signal-service";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import {
  GroupSenderKeyService,
  type ControlIngestOutcome,
  type ControlPlaintextContext,
} from "@/lib/session/group-sender-key-service";
import { randomUUID } from "@/lib/crypto/random-id";
import { GroupSyncService } from "@/lib/session/group-sync-service";
import { installMembershipSigning } from "@/lib/session/group-membership-sign";
import { deviceListSignerKey } from "@/lib/identity/group-membership-verify";
import { GroupMikGuard } from "@/lib/session/group-mik-guard";
import { memberLeftNotice, membershipWarningNotice } from "@/lib/session/group-membership-notices";
import type { InboundEnvelopeProcessor } from "@/lib/session/inbound/inbound-envelope-processor";
import { SyncService } from "@/lib/session/sync-service";
import { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import { MemoryDisappearingStore } from "@/lib/session/disappearing/disappearing-store";
import { MediaTransferService } from "@/lib/media/media-transfer";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { createPhoneStores, type PhoneStores } from "@/lib/test/memory-phone";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import type { ISenderKeyStore } from "@/lib/db/sender-key-store";
import type { ISessionStore } from "@/lib/db/session-store";
import { AccountsApi } from "@/lib/api/accounts-api";
import {
  linkTestIdentity,
  registerTestIdentity,
  type PhoneIdentityDeps,
  type RegisteredIdentity,
} from "@/lib/test/identity-fixtures";
import { KtApi } from "@/lib/api/kt-api";
import { LinkSessionsApi } from "@/lib/api/link-sessions-api";
import { DeviceLinkService, isOwnDevicePending } from "@/lib/identity/device-link-service";
import { approveLinkPending, approveLinkWithMik, changePolicyWithMik, checkCosignRequest, completeLink, cosignLink, inspectLink, pollLink, revokeDeviceWithMik, startCosign, startLink, strengthenPolicyWithDsk, type ApproverDeps, type CompletedLink } from "@/lib/identity/device-linking";
import { contactSnapshot, importLinkedContacts } from "@/lib/identity/linked-contacts";
import { OwnDeviceControl } from "@/lib/identity/own-device-control";
import { RemovalCosignService } from "@/lib/identity/removal-cosign-service";
import { MemoryRemovalCosignStore } from "@/lib/identity/removal-cosign-store";
import type { DevicePolicy } from "@/lib/identity/types";
import { afterLocalUskRotation, afterUskAdopted } from "@/lib/identity/usk-rotation";
import { IdentityAlertStore } from "@/lib/identity/identity-alerts";
import { ContactTrustService } from "@/lib/identity/contact-trust-service";
import { PeerDirectory } from "@/lib/identity/peer-directory";
import { softwareFallbackGuard } from "@/lib/identity/send-block";
import { HistoryBlobsApi } from "@/lib/api/history-blobs-api";
import { MemoryHistoryTransferStore } from "@/lib/db/history-transfer-store";
import { createMissingMediaFetcher } from "@/lib/history/fetch-missing-media";
import { HistoryTransferService } from "@/lib/history/history-transfer-service";
import { BackupService } from "@/lib/backup/backup-service";
import { sha256 } from "@noble/hashes/sha256";
import { concatBytes } from "@/lib/identity/bytes";
import type { BackupSettings } from "@/lib/backup/backup-records";
import { MemoryBackupStore } from "@/lib/db/backup-store";
import { KtVerifier, MemoryKtStateStore, ktGossipFor } from "@/lib/identity/kt-verifier";
import {
  HardwareWrappedSenderKeyStore,
  HardwareWrappedLibSignalSenderKeyStore,
  HardwareWrappedSessionStore,
  RecordCipher,
} from "@/lib/identity/record-protection";

/** SignalR is not used: tests pull explicitly. All setters are no-ops. */
function signalrStub() {
  return new Proxy(
    {
      runWithTransportPaused: async <T>(fn: () => Promise<T>) => fn(),
      isConnected: () => false,
    } as Record<string, unknown>,
    {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        return () => undefined;
      },
    },
  ) as never;
}

export type ClientStack = Awaited<ReturnType<typeof createClientStack>>;

/**
 * Client-side view of the server's test clock (POST /v1/test-hooks/clock). Tests that shift the
 * server clock set the same offset here so device-list activation is derived consistently, and
 * reset both afterwards (`setE2eClockOffset(0)`).
 */
export const e2eClock = { offsetMs: 0, now: () => Date.now() + e2eClock.offsetMs };

export async function setE2eClockOffset(apiUrl: string, offsetMs: number): Promise<void> {
  const res = await fetch(`${apiUrl}/test-hooks/clock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [CLIENT_VERSION_HEADER]: CLIENT_VERSION },
    body: JSON.stringify({ offsetMs }),
  });
  if (res.status !== 204 && res.status !== 200) throw new Error(`test clock hook failed: ${res.status}`);
  e2eClock.offsetMs = offsetMs;
}

/** Withholding simulation: GET /membership for `viewerUserId` stops at `maxEpoch` (null resets). */
export async function hideGroupMembership(apiUrl: string, groupId: string, viewerUserId: string, maxEpoch: number | null): Promise<void> {
  const res = await fetch(`${apiUrl}/test-hooks/groups/hide-membership`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [CLIENT_VERSION_HEADER]: CLIENT_VERSION },
    body: JSON.stringify({ groupId, viewerUserId, maxEpoch }),
  });
  if (res.status !== 204) throw new Error(`hide membership hook failed: ${res.status}`);
}

/** Malicious-server simulation: add `userId` to the group's member rows with no signed statement. */
export async function addGhostGroupMember(apiUrl: string, groupId: string, userId: string): Promise<void> {
  const res = await fetch(`${apiUrl}/test-hooks/groups/ghost-member`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [CLIENT_VERSION_HEADER]: CLIENT_VERSION },
    body: JSON.stringify({ groupId, userId }),
  });
  if (res.status !== 204) throw new Error(`ghost member hook failed: ${res.status}`);
}

/** Approver-side deps (step 8) of an existing, signed-in stack. */
type ApproverSource = {
  label: string;
  username: string;
  signingKeys: HardwareKeys | null;
  stores: PhoneStores;
  linkSessionsApi: LinkSessionsApi;
  accountsApi: AccountsApi;
};

export async function approverDepsOf(s: ApproverSource): Promise<ApproverDeps> {
  const own = await s.stores.ownIdentityStore.get();
  if (!own || !s.signingKeys) throw new Error(`${s.label} has no own identity`);
  return {
    linkApi: s.linkSessionsApi,
    accountsApi: s.accountsApi,
    hardwareKeys: s.signingKeys,
    own,
    username: s.username,
    deviceListStore: s.stores.deviceListStore,
    contacts: await contactSnapshot(s.stores.conversationStore),
    now: e2eClock.now,
  };
}

let counter = 0;
export function uniqueUsername(label: string) {
  counter += 1;
  return `e2e${label.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 8)}${Date.now().toString(36)}${counter}${Math.random().toString(36).slice(2, 6)}`.slice(0, 30);
}

export type ExistingSession = {
  /** The phone's local stores (identity + keys already saved by the sign-in flow). */
  stores: PhoneStores;
  authStore: MemoryAuthStore;
  auth: AuthResult;
  username: string;
};

export async function createClientStack(
  label: string,
  opts?: {
    linkFrom?: ClientStack;
    /** API base URL (default: the shared server-e2e API). */
    baseUrl?: string;
    /** Build the stack on top of an already signed-in phone instead of registering. */
    existing?: ExistingSession;
    /**
     * Device-bound keys of this phone. Default: a fresh simulated hardware backend per stack, so
     * the identity private key is stored hardware-wrapped like in the app. `false` = raw store.
     */
    hardwareKeys?: HardwareKeys | false;
    /**
     * Step 8: link this phone by the real QR flow — this phone starts a link session, `from`
     * approves it (pending 48 h, recovery code, or co-signed with `cosigner`).
     */
    qrLinkFrom?: {
      from: ApproverSource & { identity: RegisteredIdentity | null };
      mode: "pending" | "mik" | "cosign";
      cosigner?: ApproverSource;
    };
    /** Pinned KT public key: enables the KT verifier + head gossip on this phone (like the app with the flag on). */
    ktPublicKey?: Uint8Array | null;
    /** Clock of the inbound pipeline + group sender keys (default: system clock). Lets a test age held envelopes. */
    inboxClock?: () => number;
    /**
     * Round 6: real voice/video sending and receiving on this phone (MediaTransferService over
     * the real attachments API, files in memory). Off by default (older tests expect no media).
     */
    media?: boolean;
  },
) {
  await ensureSignalInitialized();
  const inboxClock: (() => number) | undefined = opts?.inboxClock;
  const stores = opts?.existing?.stores ?? createPhoneStores();
  const authStore = opts?.existing?.authStore ?? new MemoryAuthStore();
  const apiClient = new ApiClient(authStore, opts?.baseUrl);
  const authApi = new AuthApi(apiClient);
  const devicesApi = new DevicesApi(apiClient);
  const messagesApi = new MessagesApi(apiClient);
  const usersApi = new UsersApi(apiClient);
  const groupsApi = new GroupsApi(apiClient);
  const attachmentsApi = new AttachmentsApi(apiClient);
  const sessionResetApi = new SessionResetApi(apiClient);
  const linkSessionsApi = new LinkSessionsApi(apiClient);

  const hardwareKeys =
    opts?.hardwareKeys === false
      ? null
      : (opts?.hardwareKeys ??
        new HardwareKeys({
          native: new MemoryNativeKeyBackend("STRONGBOX"),
          software: new SoftwareKeyBackend(new MemorySecretStorage()),
        }));
  const { identityStore } = stores;
  const cryptoKeyStore = hardwareKeys
    ? new HardwareWrappedCryptoKeyStore(stores.cryptoKeyStore, new IdentityKeyProtector(hardwareKeys))
    : stores.cryptoKeyStore;
  // Like the app: Signal session records + sender-key secrets sealed with the hardware-bound key.
  const recordCipher: RecordCipher | null = hardwareKeys ? new RecordCipher(() => cryptoKeyStore.getIdentityPrivateKey()) : null;
  const sessionStore: ISessionStore = recordCipher
    ? new HardwareWrappedSessionStore(stores.sessionStore, recordCipher)
    : stores.sessionStore;
  const libSignalSenderKeyStore = recordCipher
    ? new HardwareWrappedLibSignalSenderKeyStore(stores.libSignalSenderKeyStore, recordCipher)
    : stores.libSignalSenderKeyStore;
  const engine = new LibSignalAdapter(identityStore, cryptoKeyStore, sessionStore, { senderKeyStore: libSignalSenderKeyStore });
  /** Keys holding this phone's DSK (= hardwareKeys unless that is disabled). */
  let signingKeys: HardwareKeys | null = hardwareKeys;

  const accountsApi = new AccountsApi(apiClient);
  let auth: AuthResult;
  let username: string;
  /** Test-only identity handle (recovery code + own identity) when this stack made the account. */
  let identity: RegisteredIdentity | null = null;
  /** Step 8 QR link result (state PENDING / ACTIVE) when this stack was linked by QR. */
  let linked: CompletedLink | null = null;
  if (opts?.existing) {
    auth = opts.existing.auth;
    username = opts.existing.username;
  } else {
    // The DSK always needs a key backend; `hardwareKeys: false` only leaves the identity key raw.
    const deviceKeys =
      hardwareKeys ??
      new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
    const deps: PhoneIdentityDeps = {
      engine,
      hardwareKeys: deviceKeys,
      identityStore,
      cryptoKeyStore,
      ownIdentityStore: stores.ownIdentityStore,
      deviceListStore: stores.deviceListStore,
      authApi,
      accountsApi,
    };
    if (opts?.qrLinkFrom) {
      const { from, mode, cosigner } = opts.qrLinkFrom;
      if (!from.identity) throw new Error("qrLinkFrom needs a stack with its own identity");
      const started = await startLink({ linkApi: linkSessionsApi, engine, hardwareKeys: deviceKeys, deviceName: `${label}-device`, otkCount: 30 });
      const scanned = await inspectLink(from.linkSessionsApi, started.qr);
      if (scanned.safetyCode !== started.safetyCode) throw new Error("safety codes differ");
      const fromDeps = await approverDepsOf(from);
      if (mode === "pending") await approveLinkPending(fromDeps, scanned);
      else if (mode === "mik") await approveLinkWithMik(fromDeps, scanned, { entropy: from.identity.recoveryEntropy });
      else {
        if (!cosigner) throw new Error("cosign needs a cosigner");
        await startCosign(fromDeps, scanned);
        const req = (await cosigner.linkSessionsApi.cosignRequests()).find((r) => r.linkId === scanned.qr.linkId);
        if (!req) throw new Error("cosign request not visible to the second device");
        const cosignerDeps = await approverDepsOf(cosigner);
        await cosignLink(cosignerDeps, await checkCosignRequest(cosignerDeps, req));
      }
      const outcome = await pollLink(linkSessionsApi, started);
      if (outcome.status !== "approved") throw new Error(`link not approved: ${outcome.status}`);
      linked = await completeLink({
        started,
        outcome,
        authApi,
        accountsApi,
        setTokens: (a) => authStore.setTokens(a),
        hardwareKeys: deviceKeys,
        identityStore,
        cryptoKeyStore,
        ownIdentityStore: stores.ownIdentityStore,
        deviceListStore: stores.deviceListStore,
        loginOrigin: "gdot-chat",
        now: e2eClock.now,
      });
      await importLinkedContacts(stores.conversationStore, linked.contacts, linked.own.userId);
      identity = { auth: linked.auth, username: from.username, recoveryEntropy: from.identity.recoveryEntropy, own: linked.own };
    } else if (opts?.linkFrom) {
      const from = opts.linkFrom;
      if (!from.identity || !from.signingKeys) throw new Error("linkFrom needs a stack that registered its own account");
      identity = await linkTestIdentity(deps, { ...from.identity, hardwareKeys: from.signingKeys, username: from.username, accountsApi: from.accountsApi });
    } else {
      identity = await registerTestIdentity(deps, { username: uniqueUsername(label), deviceName: `${label}-device` });
    }
    auth = identity.auth;
    username = identity.username;
    await authStore.setTokens(auth);
    signingKeys = deviceKeys;
  }
  const preKeyManager = new PreKeyManager(engine, cryptoKeyStore, identityStore, devicesApi);
  // SEC-26: pending linked devices already sent SPK+OTKs in LinkSession; replenish on activation.
  if (!opts?.existing && linked?.state !== "PENDING") await preKeyManager.replenishOneTimePreKeys();
  const signalService = new SignalService(engine, identityStore, devicesApi, preKeyManager, sessionStore, {
    isDevicePending: () => isOwnDevicePending({ ownIdentityStore: stores.ownIdentityStore, deviceListStore: stores.deviceListStore, now: e2eClock.now }),
  });
  const { groupStore, messageStore, conversationStore, quarantineStore } = stores;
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
    onUskReceived: () => void deviceLinkService.refresh(),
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
    onRemoved: () => deviceLinkService.refresh(),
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
        (await historyTransfer.handleControl(plaintext, ctx)) ||
        (await contactTrust.handleControl(plaintext, ctx)),
      ktGossip: ktVerifier.enabled ? ktGossipFor(ktVerifier) : null,
    },
  );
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

  /** In-memory media files: `mediaFiles.set(uri, bytes)` before sending; downloads land in `downloads`. */
  const mediaFiles = new Map<string, Uint8Array>();
  const mediaDownloads = new Map<string, MemoryRandomAccessFile>();
  let mediaTransfer: MediaTransferService | null = null;
  if (opts?.media) {
    mediaTransfer = new MediaTransferService(
      attachmentsApi,
      messageStore,
      stores.attachmentStore,
      conversationStore,
      identityStore,
      (conversation, plaintext) => syncService.encryptAndPost(conversation, plaintext),
      {
        openExistingFile: async (uri) => {
          const b = mediaFiles.get(uri);
          if (!b) throw new Error(`no test file ${uri}`);
          return new MemoryRandomAccessFile(b);
        },
        createOutputFile: async (id, _e, size) => {
          const f = new MemoryRandomAccessFile(new Uint8Array(size));
          mediaDownloads.set(id, f);
          return { file: f, uri: `mem://${label}/${id}` };
        },
      },
      {
        outboxStore: stores.outboxStore,
        sendGroupPlaintext: (groupId, plaintext) => groupSenderKeyService.encryptAndSendGroupPlaintext(groupId, plaintext),
      },
    );
    syncService.setMediaTransfer(mediaTransfer);
    mediaTransfer.setDisappearing(disappearing);
  }
  // Phase 3 round 1b: chat-history transfer, wired like the app (memory transfer store, the real
  // history-blob API; the app PIN is a test value; media files live in the maps above).
  const historyPin = { value: "2468" };
  const historyStore = new MemoryHistoryTransferStore();
  const historyBlobsApi = new HistoryBlobsApi(apiClient);
  const memFile = async (uri: string) => {
    const b = mediaFiles.get(uri);
    if (b) return new MemoryRandomAccessFile(b);
    const id = uri.split("/").pop() ?? "";
    const f = mediaDownloads.get(id);
    if (f && uri === `mem://${label}/${id}`) return new MemoryRandomAccessFile(f.bytes().slice());
    throw new Error(`no test file ${uri}`);
  };
  const historyTransfer: HistoryTransferService = new HistoryTransferService({
    ownIdentityStore: stores.ownIdentityStore,
    accountsApi,
    hardwareKeys: signingKeys!,
    distribute: sendSignal,
    blobs: historyBlobsApi,
    store: historyStore,
    confirmPin: async (pin) => {
      if (pin !== historyPin.value) throw new Error("AUTH_FAILED");
    },
    exportDeps: {
      conversationStore,
      groupStore,
      messageStore,
      reactionStore: stores.reactionStore,
      attachmentStore: stores.attachmentStore,
      groupReceiptStore: stores.groupReceiptStore,
      ownSyncStore,
      disappearingStore,
      openFile: memFile,
      // Like the app: fetch media this phone never downloaded (only phones with media wired).
      fetchMissingMedia: mediaTransfer
        ? createMissingMediaFetcher({ downloadAttachment: (id) => mediaTransfer!.downloadAttachment(id), attachmentStore: stores.attachmentStore, getStatus: (id) => attachmentsApi.getStatus(id) })
        : null,
    },
    importDeps: {
      conversationStore,
      groupStore,
      messageStore,
      reactionStore: stores.reactionStore,
      attachmentStore: stores.attachmentStore,
      groupReceiptStore: stores.groupReceiptStore,
      ownSyncStore,
      disappearingStore,
      createOutputFile: async (id, _e, size) => {
        const f = new MemoryRandomAccessFile(new Uint8Array(size));
        mediaDownloads.set(id, f);
        return { file: f, uri: `mem://${label}/${id}` };
      },
      deleteFile: async (uri) => {
        mediaDownloads.delete(uri.split("/").pop() ?? "");
      },
    },
    now: () => Date.now() + disappearingClock.offsetMs,
    chunkBytes: 4096,
    chunksPerSegment: 4,
    ackTimeoutMs: 20_000,
    otherJobBusy: () => backupRef.current?.isBusy() ?? false,
  });

  // Phase 3 round 3: encrypted backup file (files in memory; a fast stand-in KDF — the real
  // Argon2id parameters and vectors are covered by the unit tests).
  const backupRef: { current: BackupService | null } = { current: null };
  const backupFiles = new Map<string, MemoryRandomAccessFile>();
  const backupSettings: { value: BackupSettings | null; applied: BackupSettings | null } = { value: null, applied: null };
  const backupStore = new MemoryBackupStore();
  const backupService = new BackupService({
    store: backupStore,
    exportDeps: {
      conversationStore,
      groupStore,
      messageStore,
      reactionStore: stores.reactionStore,
      attachmentStore: stores.attachmentStore,
      groupReceiptStore: stores.groupReceiptStore,
      ownSyncStore,
      disappearingStore,
      openFile: memFile,
      fetchMissingMedia: mediaTransfer
        ? createMissingMediaFetcher({ downloadAttachment: (id) => mediaTransfer!.downloadAttachment(id), attachmentStore: stores.attachmentStore, getStatus: (id) => attachmentsApi.getStatus(id) })
        : null,
      trustStore: stores.contactTrustStore,
      deviceListStore: stores.deviceListStore,
      alerts: identityAlerts,
      settings: () => backupSettings.value,
    },
    importDeps: {
      conversationStore,
      groupStore,
      messageStore,
      reactionStore: stores.reactionStore,
      attachmentStore: stores.attachmentStore,
      groupReceiptStore: stores.groupReceiptStore,
      ownSyncStore,
      disappearingStore,
      createOutputFile: async (id, _e, size) => {
        const f = new MemoryRandomAccessFile(new Uint8Array(size));
        mediaDownloads.set(id, f);
        return { file: f, uri: `mem://${label}/${id}` };
      },
      deleteFile: async (uri) => {
        mediaDownloads.delete(uri.split("/").pop() ?? "");
      },
      now: () => Date.now() + disappearingClock.offsetMs,
      trustStore: stores.contactTrustStore,
      deviceListStore: stores.deviceListStore,
      alerts: identityAlerts,
      ownUskPublic: async () => (await stores.ownIdentityStore.get())?.uskPublic ?? null,
      membershipSignerKey: () =>
        deviceListSignerKey({
          deviceListStore: stores.deviceListStore,
          refresh: (userId) => peerDirectory.verifiedDevices(userId, { force: true }),
          now: Date.now,
        }),
    },
    // Round 4: backups bound to this (single) test server.
    serverBinding: () => ({ serverId: "e2e-local-server", isDefault: true }),
    ownIdentity: async () => {
      const own = await stores.ownIdentityStore.get();
      return own ? { userId: own.userId, deviceId: own.deviceId } : null;
    },
    confirmPin: async (pin) => {
      if (pin !== historyPin.value) throw new Error("AUTH_FAILED");
    },
    sweep: () => disappearing.sweep(),
    historyBusy: () => historyTransfer.transferBusy(),
    files: {
      createTemp: async (name) => {
        const uri = `backup://${label}/${name}`;
        const f = new MemoryRandomAccessFile(new Uint8Array(0));
        backupFiles.set(uri, f);
        let off = 0;
        return {
          uri,
          sink: {
            write: async (b: Uint8Array) => {
              await f.write(off, b);
              off += b.length;
            },
            close: async () => undefined,
          },
        };
      },
      open: async (uri) => {
        const f = backupFiles.get(uri);
        if (!f) throw new Error(`no backup file ${uri}`);
        return new MemoryRandomAccessFile(f.bytes().slice());
      },
      deleteFile: async (uri) => {
        backupFiles.delete(uri);
      },
    },
    applySettings: (s) => {
      backupSettings.applied = s;
    },
    onRestored: () => {
      disappearing.schedule();
    },
    now: () => Date.now() + disappearingClock.offsetMs,
    app: "gdot-e2e",
    deriveFn: async (pw, salt) => sha256(concatBytes(pw, salt)),
  });
  backupRef.current = backupService;

  const caughtUp = new Set<string>();
  const deviceLinkService: DeviceLinkService = new DeviceLinkService({
    accountsApi,
    linkApi: linkSessionsApi,
    ownIdentityStore: stores.ownIdentityStore,
    deviceListStore: stores.deviceListStore,
    hardwareKeys: signingKeys!,
    replenishPreKeys: () => signalService.replenishLocalPreKeysIfNeeded(),
    catchUpGroups: () => syncService.catchUpAllGroups(),
    requestUsk: () => ownDeviceControl.requestUskIfMissing(),
    requestContactSync: () => contactTrust.requestSync(),
    onUskRotated: afterLocalUskRotation({ contactTrust, ownDeviceControl }),
    groupsCaughtUp: { has: async (id) => caughtUp.has(id), mark: async (id) => void caughtUp.add(id) },
    now: e2eClock.now,
    // No real timers in tests: activation is driven by explicit refresh() calls.
    setTimer: () => null,
    clearTimer: () => undefined,
  });

  installMembershipSigning(groupsApi, {
    signer: async () => {
      const own = await stores.ownIdentityStore.get();
      if (!own || !signingKeys) throw new Error(`${label} cannot sign group membership`);
      return {
        own,
        hardwareKeys: signingKeys,
        deviceListStore: stores.deviceListStore,
        mikOf: async (userId: string) => {
          await peerDirectory.verifiedDevices(userId, { force: true });
          const row = await stores.deviceListStore.latest(userId);
          if (!row) throw new Error(`no device list for ${userId}`);
          return row.signed.list.mikPublic;
        },
        localOps: (groupId: string) => groupStore.listMembershipOps!(groupId),
        isVerified: async (userId: string) => !!(await contactTrust.status(userId)).verified,
      };
    },
    syncGroup: (groupId) => groupSyncService.syncGroup(groupId),
    newGroupId: () => randomUUID(),
  });

  const stack = {
    label,
    username,
    /** Served membership chains this phone refused (rollback, fork, bad signature…). */
    membershipRejections,
    /** Possible-withholding warnings this phone raised (hidden changes, diverged, stale signer). */
    membershipWarnings,
    userId: auth.userId,
    deviceId: auth.deviceId,
    authStore,
    authApi,
    apiClient,
    stores,
    /** The crypto key store the stack actually uses (hardware-wrapped unless disabled). */
    cryptoKeyStore,
    /** libsignal key generation / sessions of this phone. */
    engine,
    hardwareKeys,
    /** The key backend holding this phone's DSK (used for challenge logins / endorsements). */
    signingKeys,
    /** Test-only: recovery code + own identity of an account this stack created or linked. */
    identity,
    /** Session store the stack uses (sealed at rest unless hardwareKeys === false). */
    sessionStore,
    accountsApi,
    linkSessionsApi,
    ownDeviceControl,
    removalCosign,
    deviceLinkService,
    /** Step 8: the QR link result when this stack was linked by QR (else null). */
    linked,
    ktApi,
    ktVerifier,
    identityAlerts,
    peerDirectory,
    contactTrust,
    /**
     * Remove another own device with the recovery code — the same flow as the app's devices
     * screen (lib/auth/link-flows.ts revokeDeviceFromServices): also replaces the USK, re-signs
     * cross-signatures and pushes the new USK to our other devices.
     */
    async removeOwnDeviceWithRecovery(deviceId: string, entropy?: Uint8Array) {
      const own = await stores.ownIdentityStore.get();
      if (!own || !signingKeys || !identity) throw new Error(`${label} has no own identity`);
      return revokeDeviceWithMik(
        {
          accountsApi,
          own,
          hardwareKeys: signingKeys,
          deviceListStore: stores.deviceListStore,
          ownIdentityStore: stores.ownIdentityStore,
          submit: accountsApi,
          now: e2eClock.now,
          onUskRotated: afterLocalUskRotation({ contactTrust, ownDeviceControl, refresh: () => deviceLinkService.refresh() }),
        },
        deviceId,
        { entropy: (entropy ?? identity.recoveryEntropy).slice() },
      );
    },
    /** Round 9: stricter policy by this one device (same flow as the policy screen). */
    async strengthenPolicy(policy: DevicePolicy) {
      const own = await stores.ownIdentityStore.get();
      if (!own || !signingKeys) throw new Error(`${label} has no own identity`);
      const r = await strengthenPolicyWithDsk(
        { accountsApi, own, hardwareKeys: signingKeys, deviceListStore: stores.deviceListStore, submit: accountsApi, now: e2eClock.now },
        policy,
      );
      await deviceLinkService.refresh();
      return r;
    },
    /** Round 9: any policy change with the recovery code. */
    async changePolicyWithRecovery(policy: DevicePolicy, entropy?: Uint8Array) {
      const own = await stores.ownIdentityStore.get();
      if (!own || !signingKeys || !identity) throw new Error(`${label} has no own identity`);
      const r = await changePolicyWithMik(
        { accountsApi, own, hardwareKeys: signingKeys, deviceListStore: stores.deviceListStore, submit: accountsApi, now: e2eClock.now },
        policy,
        { entropy: (entropy ?? identity.recoveryEntropy).slice() },
      );
      await deviceLinkService.refresh();
      return r;
    },
    /** Device ids of `userId` in its verified device list that may receive messages now. */
    async verifiedDeviceIds(userId: string): Promise<string[]> {
      return (await peerDirectory.verifiedDevices(userId, { force: true })).devices.map((d) => d.deviceId).sort();
    },
    devicesApi,
    messagesApi,
    usersApi,
    groupsApi,
    attachmentsApi,
    signalService,
    groupStore,
    senderKeyStore,
    messageStore,
    conversationStore,
    quarantineStore,
    groupSenderKeyService,
    groupSyncService,
    syncService,
    disappearing,
    disappearingStore,
    disappearingClock,
    deletedAttachmentFiles,
    mediaTransfer,
    mediaFiles,
    ownSyncStore,
    mediaDownloads,
    /** Phase 3 round 1b: chat-history transfer (small chunks / segments so tests cross boundaries). */
    historyTransfer,
    historyStore,
    /** Phase 3 round 3: encrypted backup file (in-memory files keyed by uri). */
    backupService,
    backupStore,
    backupFiles,
    backupSettings,
    historyPin,
    historyBlobsApi,
    senderKeyShareLog,
    controlLog,
    /** The real inbound processor inside SyncService (to inject crafted envelopes). */
    get inbound(): InboundEnvelopeProcessor {
      return (syncService as unknown as { inbound: InboundEnvelopeProcessor }).inbound;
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
  for (let round = 0; round < maxRounds; round++) {
    let pending = 0;
    for (const s of stacks) {
      await s.syncService.pullPending();
    }
    // Delivery / read receipts go out in the background (never inside the inbox loop): let
    // them reach the server before deciding whether anything is still pending.
    for (const s of stacks) {
      await s.syncService.whenReceiptsFlushed();
    }
    for (const s of stacks) {
      pending += await countPending(s);
    }
    if (pending === 0) return;
  }
}

/**
 * The pending check is a background request, so a send that runs in the
 * background on the same client (a receipt after a media download, for
 * example) can abort it on purpose. That is not a failure: ask again.
 */
async function countPending(s: ClientStack, attempts = 5): Promise<number> {
  for (let i = 1; ; i++) {
    try {
      return (await s.messagesApi.getPending()).length;
    } catch (e) {
      const aborted = /aborted/i.test((e as Error).message);
      if (!aborted || i >= attempts) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}
