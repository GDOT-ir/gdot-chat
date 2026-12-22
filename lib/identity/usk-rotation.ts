/**
 * Phase 2 round 8 wiring shared by the app and the server-e2e client stack: what happens after
 * the USK is replaced (a device removed with the recovery code).
 *
 *  - On the device that removed it: re-sign our contact cross-signatures with the new USK, push
 *    the new USK to our other active devices, refresh the devices screen.
 *  - On a device that adopts the new USK (pushed or requested): re-sign its cross-signatures made
 *    with the old key, broadcast them to our other active devices (P2-11), and ask the others for
 *    any it missed.
 *
 * Every step is best effort and never undoes or blocks the removal itself.
 */
import type { UskRotatedEvent } from "./device-linking";

type Trust = {
  resignAfterUskRotation(oldUskPublic: Uint8Array | null, opts?: { broadcast?: boolean }): Promise<number>;
  requestSync(): Promise<number>;
};

export function afterLocalUskRotation(d: {
  contactTrust: Pick<Trust, "resignAfterUskRotation">;
  ownDeviceControl: { pushUskUpdate(): Promise<number> };
  refresh?: () => Promise<unknown>;
}) {
  return async (e: UskRotatedEvent): Promise<void> => {
    await d.contactTrust.resignAfterUskRotation(e.oldUskPublic).catch(() => 0);
    await d.ownDeviceControl.pushUskUpdate().catch(() => 0);
    await d.refresh?.().catch(() => undefined);
  };
}

export function afterUskAdopted(contactTrust: Trust) {
  return async (e: { oldUskPublic: Uint8Array | null }): Promise<void> => {
    if (!e.oldUskPublic) return; // first USK of a newly linked device: contact sync runs on activation
    await contactTrust.resignAfterUskRotation(e.oldUskPublic, { broadcast: true }).catch(() => 0);
    await contactTrust.requestSync().catch(() => 0);
  };
}
