/**
 * REST API bundle, hardware-wrapped Signal stores, and identity provisioning
 * (fresh registration, MIK instant link, QR device link, or existing session).
 */
import { ApiClient } from "@/lib/api/api-client";
import type { AuthResult } from "@/lib/api/api-types";
import { AccountsApi } from "@/lib/api/accounts-api";
import { AttachmentsApi } from "@/lib/api/attachments-api";
import { AuthApi } from "@/lib/api/auth-api";
import { DevicesApi } from "@/lib/api/devices-api";
import { GroupsApi } from "@/lib/api/groups-api";
import { LinkSessionsApi } from "@/lib/api/link-sessions-api";
import { MessagesApi } from "@/lib/api/messages-api";
import { SessionResetApi } from "@/lib/api/session-reset-api";
import { UsersApi } from "@/lib/api/users-api";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import type { ISessionStore } from "@/lib/db/session-store";
import {
  approveLinkPending,
  approveLinkWithMik,
  checkCosignRequest,
  completeLink,
  cosignLink,
  inspectLink,
  pollLink,
  startCosign,
  startLink,
  type ApproverDeps,
  type CompletedLink,
} from "@/lib/identity/device-linking";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { contactSnapshot, importLinkedContacts } from "@/lib/identity/linked-contacts";
import {
  HardwareWrappedLibSignalSenderKeyStore,
  HardwareWrappedSessionStore,
  RecordCipher,
} from "@/lib/identity/record-protection";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import {
  linkTestIdentity,
  registerTestIdentity,
  type PhoneIdentityDeps,
  type RegisteredIdentity,
} from "@/lib/test/identity-fixtures";
import type { PhoneStores } from "@/lib/test/memory-phone";
import { e2eClock, uniqueUsername } from "./test-hooks";

/** Approver-side deps (step 8) of an existing, signed-in stack. */
export type ApproverSource = {
  label: string;
  username: string;
  signingKeys: HardwareKeys | null;
  stores: PhoneStores;
  linkSessionsApi: LinkSessionsApi;
  accountsApi: AccountsApi;
};

export type ExistingSession = {
  /** The phone's local stores (identity + keys already saved by the sign-in flow). */
  stores: PhoneStores;
  authStore: MemoryAuthStore;
  auth: AuthResult;
  username: string;
};

export type QrLinkOptions = {
  from: ApproverSource & { identity: RegisteredIdentity | null };
  mode: "pending" | "mik" | "cosign";
  cosigner?: ApproverSource;
};

export type CreateClientStackOptions = {
  linkFrom?: {
    identity: RegisteredIdentity | null;
    signingKeys: HardwareKeys | null;
    username: string;
    accountsApi: AccountsApi;
  };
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
  qrLinkFrom?: QrLinkOptions;
  /** Pinned KT public key: enables the KT verifier + head gossip on this phone (like the app with the flag on). */
  ktPublicKey?: Uint8Array | null;
  /** Clock of the inbound pipeline + group sender keys (default: system clock). Lets a test age held envelopes. */
  inboxClock?: () => number;
  /**
   * Round 6: real voice/video sending and receiving on this phone (MediaTransferService over
   * the real attachments API, files in memory). Off by default (older tests expect no media).
   */
  media?: boolean;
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

export function createApiBundle(authStore: MemoryAuthStore, baseUrl?: string) {
  const apiClient = new ApiClient(authStore, baseUrl);
  return {
    apiClient,
    authApi: new AuthApi(apiClient),
    devicesApi: new DevicesApi(apiClient),
    messagesApi: new MessagesApi(apiClient),
    usersApi: new UsersApi(apiClient),
    groupsApi: new GroupsApi(apiClient),
    attachmentsApi: new AttachmentsApi(apiClient),
    sessionResetApi: new SessionResetApi(apiClient),
    linkSessionsApi: new LinkSessionsApi(apiClient),
    accountsApi: new AccountsApi(apiClient),
  };
}

export type ApiBundle = ReturnType<typeof createApiBundle>;

export function createCryptoEngine(stores: PhoneStores, hardwareKeysOpt?: HardwareKeys | false) {
  const hardwareKeys =
    hardwareKeysOpt === false
      ? null
      : (hardwareKeysOpt ??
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
  return {
    hardwareKeys,
    cryptoKeyStore,
    recordCipher,
    sessionStore,
    libSignalSenderKeyStore,
    engine,
  };
}

export type CryptoEngineBundle = ReturnType<typeof createCryptoEngine>;

export async function provisionIdentity(params: {
  label: string;
  opts?: CreateClientStackOptions;
  stores: PhoneStores;
  authStore: MemoryAuthStore;
  apis: ApiBundle;
  crypto: CryptoEngineBundle;
}) {
  const { label, opts, stores, authStore, apis, crypto } = params;
  const { identityStore } = stores;
  const { hardwareKeys, cryptoKeyStore, engine } = crypto;
  /** Keys holding this phone's DSK (= hardwareKeys unless that is disabled). */
  let signingKeys: HardwareKeys | null = hardwareKeys;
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
      authApi: apis.authApi,
      accountsApi: apis.accountsApi,
    };
    if (opts?.qrLinkFrom) {
      const { from, mode, cosigner } = opts.qrLinkFrom;
      if (!from.identity) throw new Error("qrLinkFrom needs a stack with its own identity");
      const started = await startLink({ linkApi: apis.linkSessionsApi, engine, hardwareKeys: deviceKeys, deviceName: `${label}-device`, otkCount: 30 });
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
      const outcome = await pollLink(apis.linkSessionsApi, started);
      if (outcome.status !== "approved") throw new Error(`link not approved: ${outcome.status}`);
      linked = await completeLink({
        started,
        outcome,
        authApi: apis.authApi,
        accountsApi: apis.accountsApi,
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

  return { auth, username, identity, linked, signingKeys };
}
