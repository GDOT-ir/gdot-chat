import { GestureHandlerRootView } from "react-native-gesture-handler";
import React from "react";
import { render, type RenderOptions } from "@testing-library/react-native";

import { createStore } from "zustand/vanilla";

import type { ContactTrustStatus } from "@/lib/identity/contact-trust-service";
import type { DeviceLinkState } from "@/lib/identity/device-link-service";
import type { HistoryUiState } from "@/lib/history/history-transfer-service";
import { DEFAULT_POLICY } from "@/lib/identity/types";
import { IdentityAlertStore } from "@/lib/identity/identity-alerts";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import type { AppServices } from "@/lib/services/app-services";

export function randomId(prefix = "id"): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
}

export const EMPTY_DEVICE_LINK_STATE: DeviceLinkState = {
  loaded: true,
  thisDevice: null,
  devices: [],
  pendingOthers: [],
  cosignRequests: [],
  hasUsk: true,
  uskStale: false,
  policy: DEFAULT_POLICY,
  policyHistory: [],
  error: null,
};

/** A RemovalCosignService stand-in (round 9): a real zustand store + jest fns. */
export function mockRemovalCosignService(incoming: { requestId: string; targetDeviceId: string; firstDeviceId: string; receivedAt: number }[] = []) {
  return {
    store: createStore<{ incoming: typeof incoming }>(() => ({ incoming })),
    request: jest.fn(async () => 1),
    receive: jest.fn(async () => undefined),
    incoming: jest.fn(() => incoming),
    dismiss: jest.fn(),
    approve: jest.fn(async () => undefined),
    reset: jest.fn(),
  };
}

/** A DeviceLinkService stand-in: a real zustand store (tests set state) + jest fns. */
/** A HistoryTransferService stand-in (round 1b): the real zustand UI store + jest fns. */
export function mockHistoryTransfer(state: Partial<HistoryUiState> = {}) {
  return {
    ui: createStore<HistoryUiState>(() => ({ ...IDLE_HISTORY_UI, ...state })),
    startReceive: jest.fn(async () => "gdot-hist:v1:test"),
    stopReceive: jest.fn(),
    inspectQr: jest.fn(),
    discardScan: jest.fn(),
    approveSend: jest.fn(async () => undefined),
    cancel: jest.fn(async () => undefined),
    resume: jest.fn(async () => undefined),
    dismiss: jest.fn(),
    whenIdle: jest.fn(async () => undefined),
  };
}

export const IDLE_HISTORY_UI: HistoryUiState = {
  phase: "idle",
  role: null,
  transferId: null,
  peerDeviceId: null,
  qrText: null,
  qrExpiresAt: null,
  mediaMode: null,
  segments: 0,
  messages: 0,
  bytes: 0,
  estimateBytes: 0,
  error: null,
};

export function mockDeviceLinkService(state: Partial<DeviceLinkState> = {}) {
  return {
    store: createStore<DeviceLinkState>(() => ({ ...EMPTY_DEVICE_LINK_STATE, ...state })),
    refresh: jest.fn(async () => undefined),
    reset: jest.fn(),
    handleEvent: jest.fn(),
  };
}

/** A contact's trust status as ContactTrustService.status returns it (override any field). */
export function trustStatus(userId: string, over: Partial<ContactTrustStatus> = {}): ContactTrustStatus {
  return {
    userId,
    safetyNumber: "123456789012345678901234567890123456789012345678901234567890",
    verified: false,
    strict: false,
    mikChanged: false,
    sendBlocked: null,
    deviceCount: 1,
    withheldCount: 0,
    unseenAlerts: [],
    ...over,
  };
}

/** ContactTrustService stand-in: `statuses` map (mutable by tests) + jest fns. */
export function mockContactTrust(statuses: Map<string, ContactTrustStatus> = new Map()) {
  return {
    statuses,
    status: jest.fn(async (userId: string) => statuses.get(userId) ?? trustStatus(userId)),
    markVerified: jest.fn(async (_userId: string): Promise<void> => undefined),
    unverify: jest.fn(async (_userId: string): Promise<void> => undefined),
    acknowledge: jest.fn(async (_userId: string): Promise<void> => undefined),
    setStrict: jest.fn(async (_userId: string, _strict: boolean): Promise<void> => undefined),
    acceptMikChange: jest.fn(async (_userId: string): Promise<void> => undefined),
  };
}

/** A real IdentityAlertStore (in memory) so banners react to raise / markSeenFor like in the app. */
export function mockIdentityAlerts() {
  return new IdentityAlertStore(() => Date.now());
}

export function mockAppServices(
  overrides: Partial<AppServices> = {},
): AppServices {
  const base = {
    authApi: {},
    authStore: {
      isLoggedIn: jest.fn(async () => false),
      hasOfflineTokens: jest.fn(async () => false),
      isUnlocked: jest.fn(() => false),
      unlock: jest.fn(async () => undefined),
      lock: jest.fn(),
      getAccessToken: jest.fn(async () => null),
      getRefreshToken: jest.fn(async () => null),
      getAccessTokenExpiresAt: jest.fn(async () => null),
      getNotifyToken: jest.fn(async () => null),
      getNotifyTokenExpiresAt: jest.fn(async () => null),
      setNotifyToken: jest.fn(async () => undefined),
      getDeviceId: jest.fn(async () => null),
      getUserId: jest.fn(async () => null),
      setTokens: jest.fn(async () => undefined),
      clear: jest.fn(async () => undefined),
      clearSessionExpired: jest.fn(async () => undefined),
      onSessionExpired: jest.fn(() => () => undefined),
      onTokensUpdated: jest.fn(() => () => undefined),
    },
    kekManager: {
      hasKek: jest.fn(async () => true),
      getLockMode: jest.fn(async () => "pin" as const),
      getPassphraseForDb: jest.fn(async () => "pass"),
      clearCachedPassphrase: jest.fn(),
      hasCachedPassphrase: jest.fn(() => false),
      createKek: jest.fn(async () => ({ biometricEnabled: false })),
      setRequiredPin: jest.fn(async () => undefined),
      enableBiometric: jest.fn(async () => undefined),
      disableBiometric: jest.fn(async () => undefined),
      canUseBiometric: jest.fn(async () => false),
      changePin: jest.fn(async () => ({ biometricEnabled: false })),
      getLocalKeyProtection: jest.fn(async () => "hardware" as const),
      getPinAttemptStatus: jest.fn(async () => ({ failedCount: 0, limit: 10, attemptsLeft: 10, waitMs: 0 })),
      getPinAttemptLimit: jest.fn(async () => 10),
      setPinAttemptLimit: jest.fn(async () => undefined),
      setAttemptLimitHandler: jest.fn(),
      setDuressPin: jest.fn(async () => undefined),
      removeDuressPin: jest.fn(async () => undefined),
      wipeKek: jest.fn(async () => undefined),
    },
    db: {
      isOpen: jest.fn(() => false),
      open: jest.fn(async () => undefined),
      close: jest.fn(async () => undefined),
      deleteDatabase: jest.fn(async () => undefined),
    },
    identityStore: { getLocalIdentity: jest.fn(async () => null) },
    cryptoKeyStore: { forgetCachedIdentityKey: jest.fn() },
    hardwareKeys: { deleteAll: jest.fn(async () => undefined) },
    crypto: {},
    groupsApi: { listMine: jest.fn(async () => ({ items: [], nextCursor: null })) },
    groupStore: { upsertGroup: jest.fn(), upsertMember: jest.fn(), getGroup: jest.fn(async () => null), touchPreview: jest.fn(), listMembers: jest.fn(async () => []) },
    groupSenderKeyService: { setLocalIdentity: jest.fn(), rotateOwnSenderKey: jest.fn() },
    // Phase 3 round 3: backup service stand-in (screen tests that need more pass their own).
    updateService: {
      getState: () => ({
        status: "idle" as const,
        currentVersionName: "0.3.0",
        currentVersionCode: 1,
        available: null,
        downloadedPath: null,
        lastCheckedAt: null,
        error: null,
        supported: true,
      }),
      subscribe: jest.fn(() => () => undefined),
      checkForUpdate: jest.fn(async () => ({ status: "up_to_date" })),
      downloadUpdate: jest.fn(async () => ({ status: "idle" })),
      installDownloadedUpdate: jest.fn(async () => false),
      clearCachedUpdates: jest.fn(async () => undefined),
    },
    pushController: {
      getState: () => ({
        mode: "auto" as const,
        activeTransport: "direct_ws" as const,
        fcmConfigured: false,
        fallbackReason: "fcm_not_configured",
        lastProbeAt: null,
        supported: true,
        batteryExempt: false,
      }),
      subscribe: jest.fn(() => () => undefined),
      setMode: jest.fn(async () => undefined),
      requestBatteryExemption: jest.fn(async () => true),
      stopAndClear: jest.fn(async () => undefined),
    },
    backupService: {
      ui: createStore(() => ({ phase: "idle", messages: 0, bytes: 0, estimateBytes: 0, error: null, errorCode: null, report: null })),
      status: jest.fn(async () => ({ lastBackupAt: null, lastBackupBytes: null })),
      retryAt: jest.fn(async () => null),
      resetUi: jest.fn(),
      cancel: jest.fn(),
    },
    groupSyncService: {
      syncAll: jest.fn(async () => undefined),
      syncGroup: jest.fn(async () => undefined),
      syncFromSummaries: jest.fn(async () => undefined),
    },
    blockedSenderStore: {
      block: jest.fn(async () => ({ senderKey: "user:blocked", blockedAtMs: Date.now() })),
      unblock: jest.fn(async () => undefined),
      isBlocked: jest.fn(async () => false),
      list: jest.fn(async () => []),
    },
    conversationStore: {
      listAll: jest.fn(async () => []),
    },
    syncService: {
      sendGroupOutgoing: jest.fn(async () => undefined),
      sendGroupOutgoingMedia: jest.fn(async () => undefined),
      sendReaction: jest.fn(async () => undefined),
      getGroupReceiptAggregate: jest.fn(async () => null),
      markGroupMessagesRead: jest.fn(async () => undefined),
      sendDirectReadReceipts: jest.fn(async () => true),
      setReactionAppliedHandler: jest.fn(),
      listMessageRequests: jest.fn(async () => []),
      acceptMessageRequest: jest.fn(async () => undefined),
      acceptMessageRequestsFromSender: jest.fn(async () => null),
      rejectMessageRequest: jest.fn(async () => undefined),
      rejectMessageRequestsFromSender: jest.fn(async () => undefined),
      blockSender: jest.fn(async () => ({ senderKey: "user:blocked", blockedAtMs: Date.now() })),
      listBlockedSenders: jest.fn(async () => []),
      unblockSender: jest.fn(async () => undefined),
      onMessageRequestsChanged: jest.fn(() => () => undefined),
      retryIdentityQuarantine: jest.fn(async () => undefined),
      stop: jest.fn(async () => undefined),
    },
    signalService: {
      getSafetyNumber: jest.fn(async () => "12345678901234567890"),
      getIdentityTrust: jest.fn(async () => ({ keyChanged: false })),
      acceptNewIdentityKey: jest.fn(async () => undefined),
    },
    appLockStore: {
      lock: jest.fn(),
      unlock: jest.fn(),
      beginSuppressBackgroundLock: jest.fn(),
      endSuppressBackgroundLock: jest.fn(),
      isSuppressingBackgroundLock: jest.fn(() => false),
      onBackground: jest.fn(),
      onForeground: jest.fn(),
      onLock: jest.fn(() => () => undefined),
    },
    mediaTransfer: {
      downloadAttachment: jest.fn(async () => undefined),
    },
    mediaVault: {
      clearOnLock: jest.fn(async () => undefined),
      ensurePlaybackUri: jest.fn(async () => undefined),
      registerForPlayback: jest.fn(async () => true),
      unregister: jest.fn(async () => undefined),
      persistPackedCipher: jest.fn(async () => "memory://x.genc"),
      getCachedPlaybackUri: jest.fn(() => undefined),
    },
    messageStore: {
      listByConversation: jest.fn(async () => []),
    },
    attachmentStore: {
      get: jest.fn(async () => null),
    },
    draftStore: {
      get: jest.fn(async () => ""),
      set: jest.fn(async () => undefined),
      clear: jest.fn(async () => undefined),
    },
    accountsApi: {
      usernameAvailable: jest.fn(async (username: string) => ({ username: username.toLowerCase(), available: true, reason: null })),
      getDeviceLists: jest.fn(async () => []),
      submitDeviceList: jest.fn(async () => ({ userId: "", version: 0, listHashBase64: "" })),
    },
    linkSessionsApi: {
      create: jest.fn(),
      result: jest.fn(),
      get: jest.fn(),
      approve: jest.fn(),
      cosignDraft: jest.fn(),
      cosignRequests: jest.fn(async () => []),
      cosign: jest.fn(),
    },
    deviceLinkService: mockDeviceLinkService(),
    removalCosignService: mockRemovalCosignService(),
    historyTransfer: mockHistoryTransfer(),
    contactTrust: mockContactTrust(),
    identityAlerts: mockIdentityAlerts(),
    peerDirectory: {
      subscribe: jest.fn(() => () => undefined),
      policyHistoryFor: jest.fn(async () => []),
    },
    ownIdentityStore: { get: jest.fn(async () => null) },
    deviceListStore: { save: jest.fn(async () => undefined) },
    reactionStore: {
      listForConversation: jest.fn(async () => new Map()),
      userHasReaction: jest.fn(async () => false),
      apply: jest.fn(async () => []),
    },
  } as unknown as AppServices;

  return { ...base, ...overrides } as AppServices;
}

export function renderWithServices(
  ui: React.ReactElement,
  services: AppServices = mockAppServices(),
  options?: RenderOptions,
) {
  return render(
    <GestureHandlerRootView style={{ flex: 1 }}><AppServicesProvider value={services}>{ui}</AppServicesProvider></GestureHandlerRootView>,
    options,
  );
}
