/**
 * Step 10: a phone that was revoked (recovery on a new phone, or "remove with recovery code" from
 * another phone) loses its tokens; when its session expires it checks — through the anonymous
 * recovery lookup, with its own pinned MIK — whether the signed list really dropped it. Only then
 * does it wipe itself (the same destructive sign-out as a logout). A lying server cannot trigger
 * this: the list must be signed by our pinned MIK or a device key from our verified chain.
 */
import type { AccountsApi } from "@/lib/api/accounts-api";
import { isThisDeviceRemoved } from "@/lib/identity/account-recovery";
import type { IDeviceListStore } from "@/lib/identity/device-list-store";
import type { IOwnIdentityStore } from "@/lib/identity/own-identity-store";

export async function wipeIfRemoved(d: {
  ownIdentityStore: Pick<IOwnIdentityStore, "get">;
  deviceListStore: Pick<IDeviceListStore, "latest">;
  accountsApi: Pick<AccountsApi, "recoveryLookup">;
  wipe: () => Promise<unknown>;
}): Promise<boolean> {
  let own;
  try {
    own = await d.ownIdentityStore.get();
  } catch {
    return false; // DB locked / closed: check again next time
  }
  if (!own) return false;
  const known = await d.deviceListStore.latest(own.userId).catch(() => null);
  if (!(await isThisDeviceRemoved({ own, accountsApi: d.accountsApi, knownLatest: known?.signed ?? null }))) return false;
  await d.wipe();
  return true;
}
