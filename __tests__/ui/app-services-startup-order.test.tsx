jest.unmock("@/lib/services/app-services");

const mockEvents: string[] = [];
const mockRec = (label: string) => mockEvents.push(label);

function mockMakeClass(name: string, methods: string[] = []) {
  return class {
    constructor() {
      mockRec(`new ${name}`);
      for (const m of methods) {
        (this as Record<string, unknown>)[m] = () => {
          mockRec(`${name}.${m}`);
          if (m === "manifestPath") return "/tmp/expiry-reaper-manifest.json";
          if (m === "ensureLoaded" || m === "reload" || m === "configureExpiryReaper") {
            return Promise.resolve();
          }
          if (m === "get" || m === "post") return Promise.resolve({});
          if (m === "refreshActive") return Promise.resolve({ ok: true, boundNow: false });
          if (m === "serverBinding") return { serverId: "srv" };
          return undefined;
        };
      }
      if (name === "ApiClient") {
        (this as Record<string, unknown>).get = () => Promise.resolve({});
        (this as Record<string, unknown>).post = () => Promise.resolve({});
      }
    }
  };
}

function mockMakeFn(name: string, ret?: unknown) {
  return () => {
    mockRec(name);
    return ret;
  };
}

jest.mock("gdot-encrypted-media", () => ({
  registerSession: mockMakeFn("GdotEncryptedMedia.registerSession", Promise.resolve()),
  unregisterSession: mockMakeFn("GdotEncryptedMedia.unregisterSession", Promise.resolve()),
  clearAll: mockMakeFn("GdotEncryptedMedia.clearAll", Promise.resolve()),
}));
jest.mock("gdot-background-sync", () => ({
  __esModule: true,
  default: {
    configureExpiryReaper: mockMakeFn("nativeBgSync.configureExpiryReaper", Promise.resolve()),
    cancelAllNotifications: mockMakeFn("nativeBgSync.cancelAllNotifications", Promise.resolve(false)),
    showLocalNotification: mockMakeFn("nativeBgSync.showLocalNotification", Promise.resolve()),
  },
}));
jest.mock("@/lib/db/database", () => ({
  sqlCipherDatabase: { getFirst: mockMakeFn("db.getFirst", Promise.resolve(null)) },
}));
jest.mock("@/lib/session/auth-store", () => ({
  authStore: {
    onTokensUpdated: mockMakeFn("authStore.onTokensUpdated"),
    lock: mockMakeFn("authStore.lock"),
    isUnlocked: () => false,
    getAccessToken: () => Promise.resolve(null),
    getNotifyToken: () => Promise.resolve(null),
    setNotifyToken: () => Promise.resolve(),
  },
}));
jest.mock("@/lib/session/app-lock-store", () => ({
  appLockStore: {
    isUnlocked: false,
    onLock: mockMakeFn("appLockStore.onLock"),
    onUnlock: mockMakeFn("appLockStore.onUnlock"),
  },
}));
jest.mock("@/lib/api/signalr-client", () => ({
  SignalRClient: mockMakeClass("SignalRClient", ["reconnect", "setIdentityEventHandler"]),
  withClientVersionQuery: (u: string) => u,
}));
jest.mock("@/lib/api/api-client", () => ({
  ApiClient: mockMakeClass("ApiClient", ["setReauthenticator"]),
}));
jest.mock("@/lib/db/identity-store", () => ({ IdentityStore: mockMakeClass("IdentityStore") }));
jest.mock("@/lib/db/crypto-key-store", () => ({ CryptoKeyStore: mockMakeClass("CryptoKeyStore") }));
jest.mock("@/lib/identity/identity-key-protector", () => ({
  HardwareWrappedCryptoKeyStore: mockMakeClass("HardwareWrappedCryptoKeyStore", ["forgetCachedIdentityKey", "getIdentityPrivateKey"]),
  IdentityKeyProtector: mockMakeClass("IdentityKeyProtector"),
}));
jest.mock("@/lib/identity/own-identity-store", () => ({ OwnIdentityStore: mockMakeClass("OwnIdentityStore") }));
jest.mock("@/lib/identity/device-list-store", () => ({ DeviceListStore: mockMakeClass("DeviceListStore") }));
jest.mock("@/lib/api/accounts-api", () => ({ AccountsApi: mockMakeClass("AccountsApi") }));
jest.mock("@/lib/api/link-sessions-api", () => ({ LinkSessionsApi: mockMakeClass("LinkSessionsApi") }));
jest.mock("@/lib/auth/registration", () => ({ createChallengeReauthenticator: mockMakeFn("createChallengeReauthenticator", {}) }));
jest.mock("@/lib/identity/record-protection", () => ({
  RecordCipher: mockMakeClass("RecordCipher"),
  HardwareWrappedSessionStore: mockMakeClass("HardwareWrappedSessionStore"),
  HardwareWrappedSenderKeyStore: mockMakeClass("HardwareWrappedSenderKeyStore"),
  HardwareWrappedLibSignalSenderKeyStore: mockMakeClass("HardwareWrappedLibSignalSenderKeyStore"),
  migrateRecordsToSealed: mockMakeFn("migrateRecordsToSealed", Promise.resolve()),
}));
jest.mock("@/lib/db/session-store", () => ({ SessionStore: mockMakeClass("SessionStore") }));
jest.mock("@/lib/db/libsignal-sender-key-store", () => ({ LibSignalSenderKeyStore: mockMakeClass("LibSignalSenderKeyStore") }));
jest.mock("@/lib/crypto/libsignal-adapter", () => ({ LibSignalAdapter: mockMakeClass("LibSignalAdapter") }));
jest.mock("@/lib/api/devices-api", () => ({ DevicesApi: mockMakeClass("DevicesApi") }));
jest.mock("@/lib/api/messages-api", () => ({ MessagesApi: mockMakeClass("MessagesApi") }));
jest.mock("@/lib/api/session-reset-api", () => ({ SessionResetApi: mockMakeClass("SessionResetApi") }));
jest.mock("@/lib/api/users-api", () => ({ UsersApi: mockMakeClass("UsersApi") }));
jest.mock("@/lib/api/groups-api", () => ({ GroupsApi: mockMakeClass("GroupsApi") }));
jest.mock("@/lib/session/disappearing/expiry-reaper-manifest", () => ({
  ExpiryReaperManifest: mockMakeClass("ExpiryReaperManifest", ["ensureLoaded", "manifestPath", "reload"]),
}));
jest.mock("@/lib/session/disappearing/expiry-reaper-manifest-fs", () => ({
  createExpiryManifestStorage: mockMakeFn("createExpiryManifestStorage", {}),
}));
jest.mock("@/lib/db/group-store", () => ({ GroupStore: mockMakeClass("GroupStore") }));
jest.mock("@/lib/db/group-receipt-store", () => ({ GroupReceiptStore: mockMakeClass("GroupReceiptStore") }));
jest.mock("@/lib/db/sender-key-store", () => ({ SenderKeyStore: mockMakeClass("SenderKeyStore") }));
jest.mock("@/lib/db/envelope-quarantine-store", () => ({ EnvelopeQuarantineStore: mockMakeClass("EnvelopeQuarantineStore") }));
jest.mock("@/lib/db/blocked-sender-store", () => ({ SqlBlockedSenderStore: mockMakeClass("SqlBlockedSenderStore") }));
jest.mock("@/lib/db/envelope-attempt-store", () => ({ EnvelopeAttemptStore: mockMakeClass("EnvelopeAttemptStore") }));
jest.mock("@/lib/chat/message-change-bus", () => ({
  MessageChangeBus: mockMakeClass("MessageChangeBus"),
  withMessageChangeNotifications: (s: unknown) => {
    mockRec("withMessageChangeNotifications");
    return s;
  },
  withAttachmentChangeNotifications: (s: unknown) => {
    mockRec("withAttachmentChangeNotifications");
    return s;
  },
}));
jest.mock("@/lib/db/message-store", () => ({ MessageStore: mockMakeClass("MessageStore") }));
jest.mock("@/lib/db/outbox-store", () => ({ OutboxStore: mockMakeClass("OutboxStore") }));
jest.mock("@/lib/db/pending-receipt-store", () => ({ PendingReceiptStore: mockMakeClass("PendingReceiptStore") }));
jest.mock("@/lib/db/pending-outgoing-send-store", () => ({ PendingOutgoingSendStore: mockMakeClass("PendingOutgoingSendStore") }));
jest.mock("@/lib/media/media-blob-cache", () => ({ MediaBlobCacheStore: mockMakeClass("MediaBlobCacheStore") }));
jest.mock("@/lib/media/chunk-file", () => ({
  createNativeVaultFileAccess: mockMakeFn("createNativeVaultFileAccess", {}),
  createOutputFile: jest.fn(),
  deleteLocalFile: jest.fn(),
  openExistingFile: jest.fn(),
  wipeMediaPlaybackTemp: mockMakeFn("wipeMediaPlaybackTemp", Promise.resolve()),
}));
jest.mock("@/lib/media/media-playback-vault", () => ({
  MediaPlaybackVault: mockMakeClass("MediaPlaybackVault", ["setOnShareTempCreated"]),
}));
jest.mock("@/lib/db/reaction-store", () => ({ ReactionStore: mockMakeClass("ReactionStore") }));
jest.mock("@/lib/db/conversation-store", () => ({ ConversationStore: mockMakeClass("ConversationStore") }));
jest.mock("@/lib/db/attachment-store", () => ({ AttachmentStore: mockMakeClass("AttachmentStore") }));
jest.mock("@/lib/api/attachments-api", () => ({ AttachmentsApi: mockMakeClass("AttachmentsApi") }));
jest.mock("@/lib/crypto/pre-key-manager", () => ({ PreKeyManager: mockMakeClass("PreKeyManager") }));
jest.mock("@/lib/crypto/signal-service", () => ({ SignalService: mockMakeClass("SignalService", ["setDeviceGate"]) }));
jest.mock("@/lib/identity/identity-alerts", () => ({
  IdentityAlertStore: mockMakeClass("IdentityAlertStore"),
  SqlIdentityAlertPersistence: mockMakeClass("SqlIdentityAlertPersistence"),
}));
jest.mock("@/lib/api/kt-api", () => ({ KtApi: mockMakeClass("KtApi") }));
jest.mock("@/lib/identity/kt-verifier", () => ({ KtVerifier: mockMakeClass("KtVerifier") }));
jest.mock("@/lib/identity/kt-state-store", () => ({ SqlKtStateStore: mockMakeClass("SqlKtStateStore") }));
jest.mock("@/lib/identity/contact-trust-store", () => ({ ContactTrustStore: mockMakeClass("ContactTrustStore") }));
jest.mock("@/lib/identity/peer-directory", () => ({ PeerDirectory: mockMakeClass("PeerDirectory") }));
jest.mock("@/lib/session/group-membership-sign", () => ({ installMembershipSigning: mockMakeFn("installMembershipSigning") }));
jest.mock("@/lib/identity/contact-trust-service", () => ({ ContactTrustService: mockMakeClass("ContactTrustService") }));
jest.mock("@/lib/session/group-sender-key-service", () => ({
  GroupSenderKeyService: mockMakeClass("GroupSenderKeyService", ["setMembershipRefresher", "setSealedSender", "setOnDeliveryKeyAvailable"]),
}));
jest.mock("@/lib/session/sender-key-share-log", () => ({ sqlCipherSenderKeyShareLog: mockMakeFn("sqlCipherSenderKeyShareLog", {}) }));
jest.mock("@/lib/session/group-mik-guard", () => ({ GroupMikGuard: mockMakeClass("GroupMikGuard") }));
jest.mock("@/lib/identity/own-device-control", () => ({ OwnDeviceControl: mockMakeClass("OwnDeviceControl", ["setDeliveryKeySync"]) }));
jest.mock("@/lib/identity/removal-cosign-store", () => ({ RemovalCosignStore: mockMakeClass("RemovalCosignStore") }));
jest.mock("@/lib/identity/removal-cosign-service", () => ({ RemovalCosignService: mockMakeClass("RemovalCosignService") }));
jest.mock("@/lib/session/group-sync-service", () => ({ GroupSyncService: mockMakeClass("GroupSyncService", ["setInvitePolicyDeps", "setFederationClient"]) }));
jest.mock("@/lib/session/sync-service", () => ({
  SyncService: mockMakeClass("SyncService", [
    "setGroupSenderKeyService",
    "setMediaTransfer",
    "setDisappearing",
    "setSealedSender",
    "addPeerDeliveryKeyListener",
  ]),
}));
jest.mock("@/lib/db/own-sync-store", () => ({ SqlOwnSyncStore: mockMakeClass("SqlOwnSyncStore") }));
jest.mock("@/lib/identity/send-block", () => ({ softwareFallbackGuard: mockMakeFn("softwareFallbackGuard", () => Promise.resolve(null)) }));
jest.mock("@/lib/identity/device-link-service", () => ({ DeviceLinkService: mockMakeClass("DeviceLinkService") }));
jest.mock("@/lib/identity/usk-rotation", () => ({
  afterLocalUskRotation: mockMakeFn("afterLocalUskRotation", () => Promise.resolve()),
  afterUskAdopted: mockMakeFn("afterUskAdopted", () => Promise.resolve()),
}));
jest.mock("@/lib/identity/group-catchup-marker", () => ({ groupCatchUpMarker: mockMakeFn("groupCatchUpMarker", {}) }));
jest.mock("@/lib/media/media-transfer", () => ({
  MediaTransferService: mockMakeClass("MediaTransferService", ["setDisappearing", "setSealedSender"]),
}));
jest.mock("@/lib/session/disappearing/disappearing-store", () => ({ SqlDisappearingStore: mockMakeClass("SqlDisappearingStore") }));
jest.mock("@/lib/session/disappearing/disappearing-service", () => ({ DisappearingService: mockMakeClass("DisappearingService") }));
jest.mock("@/lib/api/history-blobs-api", () => ({ HistoryBlobsApi: mockMakeClass("HistoryBlobsApi") }));
jest.mock("@/lib/db/history-transfer-store", () => ({ SqlHistoryTransferStore: mockMakeClass("SqlHistoryTransferStore") }));
jest.mock("@/lib/history/fetch-missing-media", () => ({ createMissingMediaFetcher: mockMakeFn("createMissingMediaFetcher", () => Promise.resolve()) }));
jest.mock("@/lib/history/history-transfer-service", () => ({ HistoryTransferService: mockMakeClass("HistoryTransferService") }));
jest.mock("@/lib/history/free-disk", () => ({ freeDiskBytes: () => Promise.resolve(1e9) }));
jest.mock("@/lib/db/backup-store", () => ({ BackupStore: mockMakeClass("BackupStore") }));
jest.mock("@/lib/backup/backup-service", () => ({ BackupService: mockMakeClass("BackupService") }));
jest.mock("@/lib/backup/backup-file-io", () => ({
  backupFilesIo: {},
  wipeTempBackups: mockMakeFn("wipeTempBackups", Promise.resolve()),
}));
jest.mock("@/lib/account/account-export-io", () => ({
  clearAccountExportCache: mockMakeFn("clearAccountExportCache", Promise.resolve()),
}));
jest.mock("@/lib/backup/backup-destinations", () => ({
  INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID: "intranet-backup",
  makeDynamicDestinationPolicy: mockMakeFn("makeDynamicDestinationPolicy", {}),
}));
jest.mock("@/lib/backup/backup-settings", () => ({ applyBackupSettings: jest.fn(), readBackupSettings: jest.fn() }));
jest.mock("@/lib/servers/app-profiles", () => ({
  createAppProfiles: mockMakeFn("createAppProfiles", {
    refreshActive: mockMakeFn("profiles.refreshActive", Promise.resolve({ ok: true, boundNow: false })),
    serverBinding: () => ({ serverId: "srv" }),
  }),
}));
jest.mock("@/lib/db/profile-meta-store", () => ({ ProfileMetaStore: mockMakeClass("ProfileMetaStore") }));
jest.mock("@/lib/servers/active-profile", () => ({
  activeNames: () => ({ profileId: "default", asyncPrefix: (base: string) => base }),
  activeProfile: () => ({ id: "default", serverId: "srv", ktWitnesses: [], ktWitnessQuorum: 0 }),
  profileRegistry: () => ({
    ensure: mockMakeFn("profileRegistry.ensure", Promise.resolve()),
  }),
}));
jest.mock("@/lib/servers/pin-status", () => ({ reportTrustBlock: jest.fn() }));
jest.mock("@/lib/api/sealed-sender-api", () => ({ SealedSenderApi: mockMakeClass("SealedSenderApi") }));
jest.mock("@/lib/db/sealed-sender-store", () => ({
  SqlSealedSenderStore: mockMakeClass("SqlSealedSenderStore"),
}));
jest.mock("@/lib/session/sealed-sender-service", () => ({
  SealedSenderService: mockMakeClass("SealedSenderService", ["setOnOwnDeliveryKeyRotated"]),
}));
jest.mock("@/lib/session/libsignal-cutover", () => ({
  LibSignalCutoverService: mockMakeClass("LibSignalCutoverService"),
  SqlLibSignalCutoverPersistence: mockMakeClass("SqlLibSignalCutoverPersistence"),
}));
jest.mock("@/lib/api/push-api", () => ({ PushApi: mockMakeClass("PushApi") }));
jest.mock("@/lib/updates/update-service", () => ({ UpdateService: mockMakeClass("UpdateService") }));
jest.mock("@/lib/push/push-transport", () => ({
  createExpoApnsAdapter: mockMakeFn("createExpoApnsAdapter", {}),
  PushFallbackController: mockMakeClass("PushFallbackController"),
}));
jest.mock("@/lib/api/auth-api", () => ({ AuthApi: mockMakeClass("AuthApi") }));
jest.mock("@/lib/federation/federated-trust-store", () => ({ FederatedServerTrustStore: mockMakeClass("FederatedServerTrustStore") }));
jest.mock("@/lib/federation/federation-client", () => ({
  createApiFederationTransport: mockMakeFn("createApiFederationTransport", {}),
  FederationClient: mockMakeClass("FederationClient"),
}));
jest.mock("@/lib/db/mesh-relay-store", () => ({ MeshRelayStore: mockMakeClass("MeshRelayStore") }));
jest.mock("@/lib/mesh/mesh-relay-service", () => ({ MeshRelayService: mockMakeClass("MeshRelayService") }));
jest.mock("@/lib/mesh/resolve-mesh-transport", () => ({ getMeshTransport: mockMakeFn("getMeshTransport", {}) }));
jest.mock("@/lib/session/pending-revoke-store", () => ({ SecureStorePendingRevokeStore: mockMakeClass("SecureStorePendingRevokeStore") }));
jest.mock("@/lib/db/profile-store", () => ({ ProfileStore: mockMakeClass("ProfileStore") }));
jest.mock("@/lib/db/draft-store", () => ({ DraftStore: mockMakeClass("DraftStore") }));
jest.mock("@/lib/db/kek-manager", () => ({ kekManager: {} }));
jest.mock("@/lib/identity/app-hardware-keys", () => ({ appHardwareKeys: {} }));
jest.mock("@/stores/settings-store", () => ({
  READ_RECEIPTS_TOGGLE_ID: "read-receipts",
  useSettingsStore: { getState: () => ({ getToggle: () => false }) },
}));

describe("app-services startup and construction order (PERF-29)", () => {
  beforeEach(() => {
    mockEvents.length = 0;
  });

  it("constructs services, wires setters, registers lifecycle hooks, and runs startup sweeps in exact order", () => {
    jest.isolateModules(() => {
      const mod = require("@/lib/services/app-services") as { appServices: Record<string, unknown> };
      expect(mod.appServices).toBeDefined();
    });
    // The app's ProfileStore is created just before the exported object, together with the profile photo
    // service that shares it. Its constructor only stores the database handle: no DB access before unlock.
    expect(mockEvents).toEqual(["new SignalRClient","new ApiClient","authStore.onTokensUpdated","new IdentityStore","new CryptoKeyStore","new IdentityKeyProtector","new HardwareWrappedCryptoKeyStore","appLockStore.onLock","new OwnIdentityStore","new DeviceListStore","new AccountsApi","new LinkSessionsApi","createChallengeReauthenticator","ApiClient.setReauthenticator","new RecordCipher","new SessionStore","new HardwareWrappedSessionStore","appLockStore.onUnlock","new LibSignalSenderKeyStore","new HardwareWrappedLibSignalSenderKeyStore","new LibSignalAdapter","new DevicesApi","new MessagesApi","new SessionResetApi","new UsersApi","new GroupsApi","createExpiryManifestStorage","new ExpiryReaperManifest","ExpiryReaperManifest.ensureLoaded","ExpiryReaperManifest.manifestPath","nativeBgSync.configureExpiryReaper","appLockStore.onUnlock","new GroupStore","new GroupReceiptStore","new SenderKeyStore","new HardwareWrappedSenderKeyStore","new EnvelopeQuarantineStore","new SqlBlockedSenderStore","new EnvelopeAttemptStore","new MessageChangeBus","new MessageStore","withMessageChangeNotifications","new OutboxStore","new PendingReceiptStore","new PendingOutgoingSendStore","new MediaBlobCacheStore","createNativeVaultFileAccess","new MediaPlaybackVault","wipeMediaPlaybackTemp","new ReactionStore","new ConversationStore","new AttachmentStore","withAttachmentChangeNotifications","new AttachmentsApi","new PreKeyManager","new SignalService","new SqlIdentityAlertPersistence","new IdentityAlertStore","appLockStore.onUnlock","new KtApi","new SqlKtStateStore","new KtVerifier","new ContactTrustStore","new PeerDirectory","SignalService.setDeviceGate","installMembershipSigning","new ContactTrustService","sqlCipherSenderKeyShareLog","new GroupSenderKeyService","new GroupMikGuard","afterUskAdopted","new OwnDeviceControl","new RemovalCosignStore","new RemovalCosignService","appLockStore.onUnlock","new GroupSyncService","GroupSenderKeyService.setMembershipRefresher","GroupSyncService.setInvitePolicyDeps","new SqlOwnSyncStore","softwareFallbackGuard","new SyncService","afterLocalUskRotation","groupCatchUpMarker","new DeviceLinkService","SignalRClient.setIdentityEventHandler","SyncService.setGroupSenderKeyService","GroupSenderKeyService.setOnDeliveryKeyAvailable","new MediaTransferService","SyncService.setMediaTransfer","new SqlDisappearingStore","new DisappearingService","SyncService.setDisappearing","MediaTransferService.setDisappearing","MediaPlaybackVault.setOnShareTempCreated","new SqlOwnSyncStore","new HistoryBlobsApi","new SqlHistoryTransferStore","createMissingMediaFetcher","new HistoryTransferService","new BackupStore","createMissingMediaFetcher","new BackupService","createAppProfiles","new ProfileMetaStore","profileRegistry.ensure","appLockStore.onUnlock","appLockStore.onUnlock","wipeTempBackups","clearAccountExportCache","appLockStore.onUnlock","appLockStore.onUnlock","new SealedSenderApi","new SqlSealedSenderStore","new SealedSenderService","OwnDeviceControl.setDeliveryKeySync","SealedSenderService.setOnOwnDeliveryKeyRotated","SyncService.setSealedSender","GroupSenderKeyService.setSealedSender","MediaTransferService.setSealedSender","new SqlLibSignalCutoverPersistence","new LibSignalCutoverService","new ProfileStore","appLockStore.onUnlock","appLockStore.onUnlock","new PushApi","new UpdateService","createExpoApnsAdapter","new PushFallbackController","appLockStore.onLock","new AuthApi","appLockStore.onUnlock","new FederatedServerTrustStore","createApiFederationTransport","new FederationClient","new MeshRelayStore","getMeshTransport","new MeshRelayService","appLockStore.onUnlock","GroupSyncService.setFederationClient","new ProfileStore","SyncService.addPeerDeliveryKeyListener","new SecureStorePendingRevokeStore","makeDynamicDestinationPolicy","new DraftStore"]);
  });
  it("shares one ProfileStore and one profile photo store between the app, profile photos and PIR, without reading the DB before unlock", async () => {
    let services: import("@/lib/services/app-services").AppServices | null = null;
    let db: { getFirst: () => Promise<unknown> } | null = null;
    jest.isolateModules(() => {
      services = (require("@/lib/services/app-services") as typeof import("@/lib/services/app-services")).appServices;
      db = (require("@/lib/db/database") as unknown as { sqlCipherDatabase: { getFirst: () => Promise<unknown> } }).sqlCipherDatabase;
    });
    const s = services! as import("@/lib/services/app-services").AppServices;
    expect(mockEvents.filter((e) => e === "new ProfileStore")).toHaveLength(2);
    expect(mockEvents).not.toContain("db.getFirst");

    const photoDeps = (s.profilePhotoService as unknown as { deps: { profileStore: unknown; store: unknown } }).deps;
    expect(photoDeps.profileStore).toBe(s.profileStore);
    expect(photoDeps.store).toBe(s.profilePhotoStore);

    const pirKeys = (s.pirStatusService as unknown as {
      deps: { keys: { getOwnProfileKey(): Promise<Uint8Array | null>; getContactProfileKey(userId: string): Promise<Uint8Array | null> } };
    }).deps.keys;
    const key = new Uint8Array(32).fill(7);
    const peerId = "peer-" + Math.random().toString(36).slice(2);
    const own = jest.spyOn(s.pirStatusStore, "getOwn").mockResolvedValue({ statusKey: key } as never);
    const peer = jest.spyOn(s.pirStatusStore, "getPeer").mockResolvedValue({ statusKey: key } as never);
    try {
      await expect(pirKeys.getOwnProfileKey()).resolves.toEqual(key);
      await expect(pirKeys.getContactProfileKey(peerId)).resolves.toEqual(key);
      expect(own).toHaveBeenCalledTimes(1);
      expect(peer).toHaveBeenCalledWith(peerId);
      expect(mockEvents).not.toContain("db.getFirst");
      // The database spy is live: an actual read is recorded.
      await db!.getFirst();
      expect(mockEvents).toContain("db.getFirst");
    } finally {
      own.mockRestore();
      peer.mockRestore();
    }
  });
});
