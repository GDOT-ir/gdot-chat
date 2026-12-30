/**
 * Step 8 QR linking wired to the app services (new phone side). Logic: device-linking.ts.
 */
import { prepareLinkOnThisPhone } from "@/lib/auth/registration";
import { LOGIN_ORIGIN } from "@/lib/config";
import type { SignalKeyGenerator } from "@/lib/identity/account-setup";
import {
  DeviceLinkError,
  changePolicyWithMik,
  completeLink,
  pollLink,
  renameDevice,
  revokeDeviceWithMik,
  rotateUskWithRecoveryCode,
  startLink,
  strengthenPolicyWithDsk,
  type ApproverDeps,
  type ContactTrustEntry,
  type PollOutcome,
  type StartedLink,
} from "@/lib/identity/device-linking";
import type { DevicePolicy } from "@/lib/identity/types";
import { contactSnapshot, importLinkedContacts } from "@/lib/identity/linked-contacts";
import { afterLocalUskRotation } from "@/lib/identity/usk-rotation";
import type { AppServices } from "@/lib/services/app-services";

/** Step 8 (new phone): app lock + DB, then fresh keys and a link session (QR). */
export async function startLinkWithServices(
  services: AppServices,
  p: { appPin: string; enableBiometric?: boolean; deviceName: string },
): Promise<StartedLink> {
  await prepareLinkOnThisPhone({
    kekManager: services.kekManager,
    db: services.db,
    identityStore: services.identityStore,
    authStore: services.authStore,
    appPin: p.appPin,
    enableBiometric: p.enableBiometric,
  });
  return startLink({
    linkApi: services.linkSessionsApi,
    engine: services.crypto as unknown as SignalKeyGenerator,
    hardwareKeys: services.hardwareKeys,
    deviceName: p.deviceName,
  });
}

export function pollLinkWithServices(services: AppServices, started: StartedLink) {
  return pollLink(services.linkSessionsApi, started);
}

export async function completeLinkWithServices(
  services: AppServices,
  started: StartedLink,
  outcome: Extract<PollOutcome, { status: "approved" }>,
) {
  const done = await completeLink({
    started,
    outcome,
    authApi: services.authApi,
    accountsApi: services.accountsApi,
    setTokens: (auth) => services.authStore.setTokens(auth),
    hardwareKeys: services.hardwareKeys,
    identityStore: services.identityStore,
    cryptoKeyStore: services.cryptoKeyStore,
    ownIdentityStore: services.ownIdentityStore,
    deviceListStore: services.deviceListStore,
    loginOrigin: LOGIN_ORIGIN,
  });
  // Existing contacts become chats on this phone (else their messages would be "requests").
  await importLinkedContacts(services.conversationStore, done.contacts, done.own.userId).catch(() => 0);
  return done;
}


/** Existing phone: everything the approve / co-sign / veto helpers need, from the app services. */
export async function approverDepsFromServices(services: AppServices): Promise<ApproverDeps> {
  const own = await services.ownIdentityStore.get();
  const local = await services.identityStore.getLocalIdentity();
  if (!own || !local) throw new DeviceLinkError("NO_ACCOUNT", "This phone has no account to link from.");
  let contacts: ContactTrustEntry[] = [];
  try {
    contacts = await contactSnapshot(services.conversationStore);
  } catch {
    contacts = [];
  }
  return {
    linkApi: services.linkSessionsApi,
    accountsApi: services.accountsApi,
    hardwareKeys: services.hardwareKeys,
    own,
    username: local.username,
    deviceListStore: services.deviceListStore,
    contacts,
  };
}

/** P2-08: rename a listed device (DSK-signed, sealed under the current USK; no recovery code). */
export async function renameDeviceFromServices(services: AppServices, targetDeviceId: string, newName: string) {
  const deps = await approverDepsFromServices(services);
  const res = await renameDevice({ ...deps, submit: services.accountsApi, ownIdentityStore: services.ownIdentityStore }, targetDeviceId, newName);
  await services.deviceLinkService.refresh();
  return res;
}

/** Round 9: make the account stricter with this one device (no recovery code). */
export async function strengthenPolicyFromServices(services: AppServices, policy: DevicePolicy) {
  const deps = await approverDepsFromServices(services);
  const res = await strengthenPolicyWithDsk({ ...deps, submit: services.accountsApi }, policy);
  await services.deviceLinkService.refresh();
  return res;
}

/** Round 9: any policy change — the only way to make the account less strict — with the recovery code. */
export async function changePolicyFromServices(services: AppServices, policy: DevicePolicy, recovery: { entropy: Uint8Array; passphrase?: string }) {
  const deps = await approverDepsFromServices(services);
  const res = await changePolicyWithMik({ ...deps, submit: services.accountsApi }, policy, recovery);
  await services.deviceLinkService.refresh();
  return res;
}

/**
 * Remove another own device with the recovery code (Phase 2 round 8: also replaces the USK,
 * re-signs our contact cross-signatures and pushes the new USK to our other devices).
 */
export async function revokeDeviceFromServices(services: AppServices, deviceId: string, recovery: { entropy: Uint8Array; passphrase?: string }) {
  const deps = await approverDepsFromServices(services);
  const res = await revokeDeviceWithMik(
    {
      ...deps,
      submit: services.accountsApi,
      ownIdentityStore: services.ownIdentityStore,
      onUskRotated: afterLocalUskRotation({
        contactTrust: services.contactTrust,
        ownDeviceControl: services.ownDeviceControl,
        refresh: () => services.deviceLinkService.refresh(),
      }),
    },
    deviceId,
    recovery,
  );
  await services.pirStatusService?.onOwnDeviceRemoved?.(deviceId).catch(() => undefined);
  return res;
}

/**
 * Standalone USK rotation with the 24-word recovery code (P2-06): keeps every device, replaces
 * the USK, re-signs contact cross-signatures and pushes the new USK to our other devices.
 */
export async function rotateUskFromServices(services: AppServices, recovery: { entropy: Uint8Array; passphrase?: string }) {
  const deps = await approverDepsFromServices(services);
  return rotateUskWithRecoveryCode(
    {
      ...deps,
      submit: services.accountsApi,
      ownIdentityStore: services.ownIdentityStore,
      onUskRotated: afterLocalUskRotation({
        contactTrust: services.contactTrust,
        ownDeviceControl: services.ownDeviceControl,
        refresh: () => services.deviceLinkService.refresh(),
      }),
    },
    recovery,
  );
}
