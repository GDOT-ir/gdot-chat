/**
 * Step 10 identity-key rotation wired to the app services (used by the Devices screen): picks the
 * app's stores, the sealed session store, the SQL record repo and the Signal engine, and rotates
 * our own group sender keys afterwards. The logic lives in identity-key-rotation.ts.
 */
import type { SignalKeyGenerator } from "@/lib/identity/account-setup";
import { IdentityRotationError, rotateDeviceIdentityKey } from "@/lib/identity/identity-key-rotation";
import { sqlRecordRepo, type SealedRecordRepo } from "@/lib/identity/record-protection";
import type { AppServices } from "@/lib/services/app-services";

export type RotationServices = Pick<
  AppServices,
  "ownIdentityStore" | "accountsApi" | "cryptoKeyStore" | "identityStore" | "sessionStore" | "deviceListStore" | "groupSenderKeyService" | "db" | "crypto"
>;

export async function rotateIdentityKeyWithServices(
  services: RotationServices,
  recovery: { entropy: Uint8Array; passphrase?: string },
  opts: { recordRepo?: SealedRecordRepo; otkCount?: number } = {},
) {
  const own = await services.ownIdentityStore.get();
  if (!own) throw new IdentityRotationError("No account on this phone.");
  return rotateDeviceIdentityKey({
    own,
    recovery,
    engine: services.crypto as unknown as SignalKeyGenerator,
    accountsApi: services.accountsApi,
    cryptoKeyStore: services.cryptoKeyStore,
    identityStore: services.identityStore,
    recordRepo: opts.recordRepo ?? sqlRecordRepo(services.db),
    sessionStore: services.sessionStore,
    deviceListStore: services.deviceListStore,
    otkCount: opts.otkCount,
    afterRotation: async () => void (await services.groupSenderKeyService.rotateForAccountChange(own.userId)),
  });
}
