/**
 * Server E2E (PERF-22 Option 1): a real signed group whose membership chain exceeds 200 entries
 * (205 ops). Real client stacks against the real API + Postgres; fresh users per test.
 * Pre-signs epochs 2..205 with Alice's real hardware DSK and submits them via the real POST
 * endpoints so the test exercises live server ReplayAsync batching without tripping the
 * production GroupReadPermitLimit (120/min) during fixture setup.
 */
import { describe, expect, it } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import {
  encodeMembershipBody,
  encodeSignedMembership,
  membershipHash,
  membershipSigMessage,
} from "@/lib/identity/group-membership";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { createClientStack, pumpAll } from "@/lib/test/server-e2e/client-stack";

const T = 180_000;

describe("group membership pagination (server E2E, PERF-22)", () => {
  it(
    "pages >200 signed membership ops end-to-end and resumes incrementally from persisted epoch",
    async () => {
      const aliceKeys = new HardwareKeys({
        native: new MemoryNativeKeyBackend("STRONGBOX"),
        software: new SoftwareKeyBackend(new MemorySecretStorage()),
      });
      const alice = await createClientStack("p22alice", { hardwareKeys: aliceKeys });
      const bob = await createClientStack("p22bob");
      const charlie = await createClientStack("p22charlie");

      const group = await alice.groupsApi.create({ memberUserIds: [bob.userId] });
      await alice.groupSyncService.syncGroup(group.id, group);
      await bob.syncService.syncGroups();
      await pumpAll([alice, bob]);

      const aliceOwn = (await alice.stores.ownIdentityStore.get())!;
      const aliceList = (await alice.stores.deviceListStore.latest(alice.userId))!;
      await alice.peerDirectory.verifiedDevices(charlie.userId, { force: true });
      const charlieMik = (await alice.stores.deviceListStore.latest(charlie.userId))!.signed.list.mikPublic;

      const genesisOp = (await alice.groupStore.listMembershipOps!(group.id))[0]!;
      let prevBody = genesisOp.body;
      let prevEpoch = genesisOp.epoch;

      const signOp = async (opKind: "add" | "rejoin" | "remove") => {
        const body = encodeMembershipBody({
          groupId: group.id,
          epoch: prevEpoch + 1,
          prevHash: membershipHash(prevBody),
          op: opKind,
          signerUserId: alice.userId,
          signerDeviceId: alice.deviceId,
          signerListVersion: aliceList.signed.list.version,
          subjectUserId: charlie.userId,
          subjectMik: opKind === "remove" ? undefined : charlieMik,
        });
        const sig = await aliceKeys.sign(aliceOwn.dskAlias, membershipSigMessage(body));
        prevBody = body;
        prevEpoch += 1;
        return bytesToBase64(encodeSignedMembership(body, sig));
      };

      // Perform 102 add/remove cycles for charlie: 1 genesis + 204 ops = 205 total ops (> 200 page size).
      for (let i = 0; i < 102; i++) {
        const addWire = await signOp(i === 0 ? "add" : "rejoin");
        await alice.groupsApi.addMembers(group.id, [charlie.userId], [addWire]);
        const remWire = await signOp("remove");
        await alice.groupsApi.removeMember(group.id, charlie.userId, remWire);
      }

      // 1. Direct single-page request returns 200 ops + X-Has-More: true + X-Next-After-Epoch: 200.
      const page1 = await alice.groupsApi.listMembershipPage(group.id, { afterEpoch: 0, limit: 999 });
      expect(page1.items).toHaveLength(200);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextAfterEpoch).toBe(200);

      // 2. Full client loop fetches all 205 ops ordered by epoch.
      const fullOps = await alice.groupsApi.listMembership(group.id);
      expect(fullOps).toHaveLength(205);
      expect(fullOps.map((o) => o.epoch)).toEqual(Array.from({ length: 205 }, (_, i) => i + 1));

      // 3. Bob syncs across the >200-op chain (starting from epoch 1) and verifies every op.
      await bob.groupSyncService.syncGroup(group.id);
      expect((await bob.groupStore.getGroup(group.id))?.membershipEpoch).toBe(205);
      expect(await bob.groupStore.listMembershipOps!(group.id)).toHaveLength(205);

      // 4. Subsequent sync with 1 more op only fetches epoch 206.
      const finalAdd = await signOp("rejoin");
      await alice.groupsApi.addMembers(group.id, [charlie.userId], [finalAdd]);
      const delta = await bob.groupsApi.listMembership(group.id, { afterEpoch: 205 });
      expect(delta.map((o) => o.epoch)).toEqual([206]);

      await bob.groupSyncService.syncGroup(group.id);
      expect((await bob.groupStore.getGroup(group.id))?.membershipEpoch).toBe(206);
      expect(await bob.groupStore.listMembershipOps!(group.id)).toHaveLength(206);
    },
    T,
  );
});
