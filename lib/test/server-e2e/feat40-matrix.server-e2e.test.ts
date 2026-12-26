/**
 * FEAT-40 live server E2E matrix (isolated fixtures):
 *  - Multi-device Contact QR invite bundling two active own devices' delivery keys:
 *    Alice verifies Bob's QR against Bob's server-backed MIK device list.
 *  - Foreign-account QR rejected with `mik_mismatch` (0 keys stored).
 *  - Invite containing a revoked or unknown device ID fails closed with `device_not_active`
 *    (0 keys stored).
 *  - Clean invite with Bob's two active devices succeeds and stores both verified dks.
 */
import { describe, expect, it } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import {
  acceptContactInvite,
  createSignedContactInvite,
  encodeContactInviteLink,
} from "@/lib/identity/contact-qr";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { SqlSealedSenderStore } from "@/lib/db/sealed-sender-store";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
import { newMikAccount, newMikPhone, newMikUser, signInMikPhone } from "./mik-phone";

describe("FEAT-40 live server E2E: multi-device Contact QR & foreign-account rejection", () => {
  it("verifies active multi-device Contact QR and fails closed on foreign, revoked, or unknown devices", async () => {
    const alice = await newMikUser("f40_alice");
    const eve = await newMikUser("f40_eve");

    const bobAcct = newMikAccount();
    const bobPhone1 = await newMikPhone();
    await bobAcct.create(bobPhone1);
    const bobPhone2 = await newMikPhone();
    await bobAcct.addActive(bobPhone2);
    const bobPhoneRevoked = await newMikPhone();
    await bobAcct.addActive(bobPhoneRevoked);
    await bobAcct.revoke(bobPhoneRevoked);
    const bob1 = await signInMikPhone("f40_bob1", bobAcct, bobPhone1);
    await signInMikPhone("f40_bob2", bobAcct, bobPhone2);

    const dk1 = bytesToBase64(new Uint8Array(16).fill(0x11));
    const dk2 = bytesToBase64(new Uint8Array(16).fill(0x22));
    const dkRevoked = bytesToBase64(new Uint8Array(16).fill(0x44));
    const dkFake = bytesToBase64(new Uint8Array(16).fill(0x33));
    const fakeDeviceId = "00000000-0000-4000-8000-000000000099";

    const db = new SqliteCliDatabase();
    await db.open();
    try {
      await new MigrationRunner().runMigrations(db);
      const sealedStore = new SqlSealedSenderStore(db);

      const acceptDeps = {
        localUserId: alice.stack.userId,
        peerDirectory: alice.stack.peerDirectory,
        deviceListStore: alice.stack.stores.deviceListStore,
        rememberPeerDeliveryKey: async (d: string, k: string, u?: number) => {
          await sealedStore.setPeerDeliveryKey(d, k, u);
          return true;
        },
      };

      // Refresh Bob's & Eve's verified device lists on Alice's client stack.
      await alice.stack.peerDirectory.verifiedDevices(bob1.userId, { force: true });
      await alice.stack.peerDirectory.verifiedDevices(eve.stack.userId, { force: true });

      const cleanInvite = createSignedContactInvite({
        userId: bob1.userId,
        serverDomain: "",
        mikPublic: bobAcct.mikPublic,
        uskSeed: bobAcct.uskSeed,
        devices: [
          { deviceId: bobPhone1.deviceId, dk: dk1 },
          { deviceId: bobPhone2.deviceId, dk: dk2 },
        ],
      });

      // 1. Foreign-account claim (Eve's userId signed with Bob's key) must be rejected.
      const foreignLink = encodeContactInviteLink({ ...cleanInvite, userId: eve.stack.userId });
      const foreignRes = await acceptContactInvite(foreignLink, acceptDeps);
      expect(foreignRes).toEqual({ ok: false, reason: "mik_mismatch" });
      expect(await sealedStore.getPeerDeliveryKey(bobPhone1.deviceId)).toBeNull();

      // 2. Invite containing a revoked device fails closed (0 keys stored).
      const revokedInvite = createSignedContactInvite({
        userId: bob1.userId,
        serverDomain: "",
        mikPublic: bobAcct.mikPublic,
        uskSeed: bobAcct.uskSeed,
        devices: [
          { deviceId: bobPhone1.deviceId, dk: dk1 },
          { deviceId: bobPhoneRevoked.deviceId, dk: dkRevoked },
        ],
      });
      const revokedRes = await acceptContactInvite(encodeContactInviteLink(revokedInvite), acceptDeps);
      expect(revokedRes).toEqual({ ok: false, reason: "device_not_active" });
      expect(await sealedStore.getPeerDeliveryKey(bobPhone1.deviceId)).toBeNull();
      expect(await sealedStore.getPeerDeliveryKey(bobPhoneRevoked.deviceId)).toBeNull();

      // 3. Invite containing an unknown/fake device ID fails closed (0 keys stored).
      const fakeInvite = createSignedContactInvite({
        userId: bob1.userId,
        serverDomain: "",
        mikPublic: bobAcct.mikPublic,
        uskSeed: bobAcct.uskSeed,
        devices: [
          { deviceId: bobPhone1.deviceId, dk: dk1 },
          { deviceId: fakeDeviceId, dk: dkFake },
        ],
      });
      const fakeRes = await acceptContactInvite(encodeContactInviteLink(fakeInvite), acceptDeps);
      expect(fakeRes).toEqual({ ok: false, reason: "device_not_active" });
      expect(await sealedStore.getPeerDeliveryKey(bobPhone1.deviceId)).toBeNull();
      expect(await sealedStore.getPeerDeliveryKey(fakeDeviceId)).toBeNull();

      // 4. Clean multi-device Bob invite succeeds and stores ONLY the 2 active devices' dks.
      const okRes = await acceptContactInvite(encodeContactInviteLink(cleanInvite), acceptDeps);
      expect(okRes.ok).toBe(true);
      expect(await sealedStore.getPeerDeliveryKey(bobPhone1.deviceId)).toBe(dk1);
      expect(await sealedStore.getPeerDeliveryKey(bobPhone2.deviceId)).toBe(dk2);
      expect(await sealedStore.getPeerDeliveryKey(bobPhoneRevoked.deviceId)).toBeNull();
      expect(await sealedStore.getPeerDeliveryKey(fakeDeviceId)).toBeNull();
    } finally {
      await db.close();
    }
  });
});
