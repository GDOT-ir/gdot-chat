/**
 * DeviceLinkService wiring, signed group membership installation, and helper
 * actions exposed on each ClientStack (revocation, policy changes, verified devices).
 */
import { randomUUID } from "@/lib/crypto/random-id";
import { DeviceLinkService } from "@/lib/identity/device-link-service";
import {
  changePolicyWithMik,
  revokeDeviceWithMik,
  strengthenPolicyWithDsk,
} from "@/lib/identity/device-linking";
import type { HardwareKeys } from "@/lib/identity/hardware-keys";
import type { DevicePolicy } from "@/lib/identity/types";
import { afterLocalUskRotation } from "@/lib/identity/usk-rotation";
import { installMembershipSigning } from "@/lib/session/group-membership-sign";
import type { RegisteredIdentity } from "@/lib/test/identity-fixtures";
import type { PhoneStores } from "@/lib/test/memory-phone";
import type { ApiBundle } from "./api-and-identity";
import type { MessagingStack } from "./messaging-services";
import { e2eClock } from "./test-hooks";

export function createDeviceLinkServiceAndSigning(params: {
  label: string;
  stores: PhoneStores;
  signingKeys: HardwareKeys | null;
  identity: RegisteredIdentity | null;
  apis: ApiBundle;
  messaging: MessagingStack;
}) {
  const { label, stores, signingKeys, identity, apis, messaging } = params;
  const { accountsApi, linkSessionsApi, groupsApi } = apis;
  const {
    signalService,
    syncService,
    ownDeviceControl,
    contactTrust,
    peerDirectory,
    groupSyncService,
  } = messaging;
  const { groupStore } = stores;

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

  return {
    deviceLinkService,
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
    async verifiedDeviceIds(userId: string): Promise<string[]> {
      return (await peerDirectory.verifiedDevices(userId, { force: true })).devices.map((d) => d.deviceId).sort();
    },
  };
}
