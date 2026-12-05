/**
 * A real client stack for server E2E tests: real REST clients against the test
 * API, real libsignal 1:1 sessions, real Sender Keys v2, real GroupSyncService,
 * GroupSenderKeyService, InboundEnvelopeProcessor and SyncService — only the
 * persistence layer is in-memory and SignalR is replaced by explicit pulls.
 * Every stack registers its own fresh user/device, so tests are isolated.
 */
import { ApiClient } from "@/lib/api/api-client";
import type { AuthResult, RegisterDevicePayload } from "@/lib/api/api-types";
import { AttachmentsApi } from "@/lib/api/attachments-api";
import { AuthApi } from "@/lib/api/auth-api";
import { DevicesApi } from "@/lib/api/devices-api";
import { GroupsApi } from "@/lib/api/groups-api";
import { MessagesApi } from "@/lib/api/messages-api";
import { SessionResetApi } from "@/lib/api/session-reset-api";
import { UsersApi } from "@/lib/api/users-api";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { PreKeyManager } from "@/lib/crypto/pre-key-manager";
import { SignalService } from "@/lib/crypto/signal-service";
import {
  MemoryEnvelopeAttemptStore,
} from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { MemoryGroupReceiptStore } from "@/lib/db/group-receipt-store";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { MemoryOutboxStore } from "@/lib/db/outbox-store";
import { MemorySenderKeyStore } from "@/lib/db/sender-key-store";
import { AuthStore } from "@/lib/session/auth-store";
import {
  GroupSenderKeyService,
  type ControlIngestOutcome,
  type ControlPlaintextContext,
} from "@/lib/session/group-sender-key-service";
import { GroupSyncService } from "@/lib/session/group-sync-service";
import type { InboundEnvelopeProcessor } from "@/lib/session/inbound/inbound-envelope-processor";
import { SyncService } from "@/lib/session/sync-service";
import {
  MemoryConversationStore,
  MemoryCryptoKeyStore,
  MemoryIdentityStore,
  MemoryMessageStore,
  MemoryReactionStore,
  MemorySessionStore,
} from "@/lib/test/memory-stores";

/** Per-stack token storage (the app's AuthStore uses a process-global SecureStore). */
class MemoryAuthStore extends AuthStore {
  private auth: AuthResult | null = null;
  override async getAccessToken() {
    return this.auth?.accessToken ?? null;
  }
  override async getRefreshToken() {
    return this.auth?.refreshToken ?? null;
  }
  override async getAccessTokenExpiresAt() {
    return this.auth?.accessTokenExpiresAt ?? null;
  }
  override async getDeviceId() {
    return this.auth?.deviceId ?? null;
  }
  override async getUserId() {
    return this.auth?.userId ?? null;
  }
  override async setTokens(auth: AuthResult) {
    this.auth = { ...auth };
  }
  override async clear() {
    this.auth = null;
  }
}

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

let counter = 0;
function uniqueUsername(label: string) {
  counter += 1;
  return `e2e${label.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 8)}${Date.now().toString(36)}${counter}${Math.random().toString(36).slice(2, 6)}`.slice(0, 30);
}

export async function createClientStack(
  label: string,
  opts?: { linkFrom?: ClientStack },
) {
  await ensureSignalInitialized();
  const authStore = new MemoryAuthStore();
  const apiClient = new ApiClient(authStore);
  const authApi = new AuthApi(apiClient);
  const devicesApi = new DevicesApi(apiClient);
  const messagesApi = new MessagesApi(apiClient);
  const usersApi = new UsersApi(apiClient);
  const groupsApi = new GroupsApi(apiClient);
  const attachmentsApi = new AttachmentsApi(apiClient);
  const sessionResetApi = new SessionResetApi(apiClient);

  const identityStore = new MemoryIdentityStore();
  const cryptoKeyStore = new MemoryCryptoKeyStore();
  const sessionStore = new MemorySessionStore();
  const engine = new LibSignalAdapter(identityStore, cryptoKeyStore, sessionStore);

  const idPair = await engine.generateIdentityKeyPair();
  const registrationId = await engine.generateRegistrationId();
  const spk = await engine.generateSignedPreKey(idPair, 1);
  const otks = await engine.generatePreKeys(1, 30);
  const device: RegisterDevicePayload = {
    deviceName: `${label}-device`,
    registrationId,
    identityKeyPublicBase64: bytesToBase64(idPair.publicKey),
    signedPreKey: {
      keyId: spk.keyId,
      publicKeyBase64: bytesToBase64(spk.publicKey),
      signatureBase64: bytesToBase64(spk.signature),
    },
    oneTimePreKeys: otks.map((k) => ({ keyId: k.keyId, publicKeyBase64: bytesToBase64(k.publicKey) })),
  };

  let auth: AuthResult;
  let username: string;
  if (opts?.linkFrom) {
    const link = await opts.linkFrom.devicesApi.createLinkToken();
    auth = await authApi.redeemDeviceLink({ token: link.token, device });
    username = opts.linkFrom.username;
  } else {
    username = uniqueUsername(label);
    auth = await authApi.register({ username, password: "password-123", device });
  }
  await authStore.setTokens(auth);
  await cryptoKeyStore.saveIdentityPrivateKey(idPair.privateKey);
  await cryptoKeyStore.saveSignedPreKey(spk);
  await cryptoKeyStore.saveOneTimePreKeys(otks);
  await identityStore.saveLocalIdentity({
    userId: auth.userId,
    deviceId: auth.deviceId,
    username,
    registrationId,
    identityKeyPublic: idPair.publicKey,
  });

  const preKeyManager = new PreKeyManager(engine, cryptoKeyStore, identityStore, devicesApi);
  const signalService = new SignalService(engine, identityStore, devicesApi, preKeyManager, sessionStore);
  const groupStore = new MemoryGroupStore();
  const senderKeyStore = new MemorySenderKeyStore();
  const messageStore = new MemoryMessageStore();
  const conversationStore = new MemoryConversationStore();
  const quarantineStore = new MemoryEnvelopeQuarantineStore();
  const controlLog: { ctx: ControlPlaintextContext; outcome: ControlIngestOutcome }[] = [];

  const groupSenderKeyService = new GroupSenderKeyService({
    store: senderKeyStore,
    groupStore,
    groupsApi,
    localUserId: "",
    localDeviceId: "",
    listMemberDevices: async (userId) =>
      (await usersApi.listDevices(userId)).map((d) => ({ deviceId: d.deviceId })),
    distribute: async ({ recipientUserId, recipientDeviceId, plaintext }) => {
      const payload = await signalService.encryptOutgoing(recipientUserId, recipientDeviceId, plaintext);
      await messagesApi.send({
        recipientUserId: payload.recipientUserId,
        recipientDeviceId: payload.recipientDeviceId,
        messageType: payload.messageType,
        ciphertextBase64: payload.ciphertextBase64,
      });
    },
    messageStore,
    resolveUsername: async (userId) => {
      try {
        return (await usersApi.getProfile(userId)).username;
      } catch {
        return null;
      }
    },
  });
  const groupSyncService = new GroupSyncService({
    groupsApi,
    groupStore,
    senderKeys: groupSenderKeyService,
    localUserId: () => groupSenderKeyService.getLocalUserId(),
  });
  groupSenderKeyService.setMembershipRefresher(async (groupId) => {
    await groupSyncService.syncGroup(groupId);
  });

  const syncService = new SyncService(
    messagesApi,
    signalrStub(),
    signalService,
    messageStore,
    conversationStore,
    identityStore,
    authStore,
    new MemoryReactionStore(),
    null,
    {
      quarantineStore,
      attemptStore: new MemoryEnvelopeAttemptStore(),
      sessionResetApi,
      sessionStore,
      outboxStore: new MemoryOutboxStore(),
      deviceDirectory: {
        listPeerDevices: async (userId) => usersApi.listDevices(userId),
        listOwnDevices: async () => devicesApi.listMyDevices(),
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
      groupReceiptStore: new MemoryGroupReceiptStore(),
    },
  );
  // What SyncService.start() does for identity (start() itself is not used: no timers/SignalR).
  groupSenderKeyService.setLocalIdentity(auth.userId, auth.deviceId);

  const stack = {
    label,
    username,
    userId: auth.userId,
    deviceId: auth.deviceId,
    authStore,
    apiClient,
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
    for (const s of stacks) {
      pending += (await s.messagesApi.getPending()).length;
    }
    if (pending === 0) return;
  }
}
