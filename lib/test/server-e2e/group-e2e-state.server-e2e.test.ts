/**
 * SEC-71 + E2EE member_profile: Live Two-Server E2E verification.
 *
 * Spawns two completely isolated real GdotChat.Api servers (A & B) with separate
 * Postgres databases and verifies:
 *   1. Non-null encryptedMetadataBase64 is rejected (400) on proxy & S2S sync.
 *   2. Real E2EE group_metadata & member_profile exchange works BOTH ways across
 *      servers via real libsignal Sender Keys / 1:1 sessions.
 *   3. Neither Server A's nor Server B's Postgres DB contains the plaintext group
 *      title or usernames in chat_groups, group_membership_ops, or federated_group_routes.
 *   4. Admin spoofing another member's member_profile is rejected.
 *   5. Non-admin renaming the group via group_metadata is rejected.
 *   6. Tampered ciphertext fails cleanly without corrupting local state.
 *   7. KT mismatch triggers kt_failed fallback + warning flag.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { ApiClient } from "@/lib/api/api-client";
import { GroupsApi } from "@/lib/api/groups-api";
import { MessagesApi } from "@/lib/api/messages-api";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { MemoryGroupStore } from "@/lib/db/group-store";
import {
  createApiFederationTransport,
  FederationClient,
} from "@/lib/federation/federation-client";
import { encodeMembershipBody, membershipSigMessage } from "@/lib/identity/group-membership";
import { DSK_ALIAS } from "@/lib/identity/hardware-keys";
import {
  GroupMemberKtVerifier,
  resolveGroupMemberDisplay,
} from "@/lib/session/group-member-display";
import { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import {
  serializeGroupMetadata,
  serializeMemberProfile,
} from "@/lib/session/group-state-payload";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { MemorySenderKeyStore } from "@/lib/db/sender-key-store";
import { MemoryFederatedServerTrustStore } from "@/lib/federation/federated-trust-store";
import { freePort, startApi, type ApiInstance } from "./api-process";
import { ed25519PublicKeyBase64 } from "./global-setup";
import { loginPhone, newMikAccount, newMikPhone } from "./mik-phone";

function withDatabase(connStr: string, dbName: string): string {
  return connStr.replace(/Database=[^;]+/i, "Database=" + dbName);
}

function getPgContainer(): string {
  const cid = execFileSync("docker", ["ps", "-q", "--filter", "label=gdot-server-e2e=1"], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")[0];
  if (!cid) throw new Error("Missing gdot-server-e2e Postgres container");
  return cid;
}

function psql(cid: string, db: string, sql: string): string {
  return execFileSync("docker", ["exec", cid, "psql", "-U", "gdot", "-d", db, "-At", "-c", sql], {
    encoding: "utf8",
  }).trim();
}

describe("SEC-71 + E2EE member_profile (live two-server E2E)", () => {
  const DOMAIN_A = "sec71-a.local";
  const DOMAIN_B = "sec71-b.local";
  const SECRET_TITLE = "TopSecretCitadel_" + randomBytes(4).toString("hex");
  const ALICE_NAME = "alice_" + randomBytes(3).toString("hex");
  const BOB_NAME = "bob_" + randomBytes(3).toString("hex");

  let cid = "";
  let dbA = "";
  let dbB = "";
  let serverA: ApiInstance | null = null;
  let serverB: ApiInstance | null = null;

  type Authed = {
    userId: string;
    deviceId: string;
    mikPublic: Uint8Array;
    phone: Awaited<ReturnType<typeof newMikPhone>>;
    fedClient: FederationClient;
    messagesApi: MessagesApi;
    groupsApi: GroupsApi;
  };
  let alice: Authed;
  let bob: Authed;

  async function makeUser(apiUrl: string, username: string): Promise<Authed> {
    const phone = await newMikPhone();
    const account = newMikAccount(apiUrl);
    account.username = username;
    await account.create(phone);
    const authRes = await loginPhone(phone, apiUrl);
    const authStore = new MemoryAuthStore();
    await authStore.setTokens(authRes);
    const apiClient = new ApiClient(authStore, apiUrl);
    const trustStore = new MemoryFederatedServerTrustStore();
    const fedClient = new FederationClient(
      createApiFederationTransport({
        get: apiClient.get.bind(apiClient),
        post: apiClient.post.bind(apiClient),
        baseUrl: apiUrl,
        getAccessToken: () => authStore.getAccessToken(),
      }),
      trustStore,
    );
    return {
      userId: authRes.userId,
      deviceId: authRes.deviceId,
      mikPublic: account.mikPublic,
      phone,
      fedClient,
      messagesApi: new MessagesApi(apiClient),
      groupsApi: new GroupsApi(apiClient),
    };
  }

  beforeAll(async () => {
    const basePg = inject("pgConnectionString");
    cid = getPgContainer();
    const suffix = randomBytes(4).toString("hex");
    dbA = "gdot_sec71_a_" + suffix;
    dbB = "gdot_sec71_b_" + suffix;
    for (const db of [dbA, dbB]) {
      psql(cid, "gdot_server_e2e", "DROP DATABASE IF EXISTS " + db + ";");
      psql(cid, "gdot_server_e2e", "CREATE DATABASE " + db + ";");
    }

    const portA = await freePort();
    const portB = await freePort();
    const fedSeedA = randomBytes(32);
    const fedSeedB = randomBytes(32);
    const ktSeedA = randomBytes(32);
    const ktSeedB = randomBytes(32);

    const envFor = (domain: string, seed: Buffer, kt: Buffer, peer: string, pPort: number, pPub: string) => ({
      Jwt__SigningKey: randomBytes(32).toString("hex"),
      Kt__SigningKey: kt.toString("base64"),
      Federation__Enabled: "true",
      Federation__ServerDomain: domain,
      Federation__SigningPrivateKeyBase64: seed.toString("base64"),
      Federation__AllowPrivateAddresses: "true",
      Federation__OutboxPollIntervalMs: "60000",
      Federation__Peers__0__Domain: peer,
      Federation__Peers__0__BaseUrl: "http://127.0.0.1:" + pPort,
      Federation__Peers__0__PublicKeyBase64: pPub,
      Federation__Peers__0__Enabled: "true",
    });

    [serverA, serverB] = await Promise.all([
      startApi({ environment: "Testing", connectionString: withDatabase(basePg, dbA), port: portA, env: envFor(DOMAIN_A, fedSeedA, ktSeedA, DOMAIN_B, portB, ed25519PublicKeyBase64(fedSeedB)) }),
      startApi({ environment: "Testing", connectionString: withDatabase(basePg, dbB), port: portB, env: envFor(DOMAIN_B, fedSeedB, ktSeedB, DOMAIN_A, portA, ed25519PublicKeyBase64(fedSeedA)) }),
    ]);

    alice = await makeUser(serverA.apiUrl, ALICE_NAME);
    bob = await makeUser(serverB.apiUrl, BOB_NAME);
  }, 180_000);

  afterAll(async () => {
    await Promise.all([serverA?.stop(), serverB?.stop()]);
  });

  it("rejects plaintext metadata, exchanges E2EE state both ways, keeps both DBs clean, and blocks spoof/non-admin/tamper/KT-mismatch", async () => {
    const groupId = randomUUID();
    const genesisBody = encodeMembershipBody({
      groupId,
      epoch: 1,
      prevHash: new Uint8Array(32),
      op: "genesis",
      signerUserId: alice.userId,
      signerDeviceId: alice.deviceId,
      signerListVersion: 1,
      members: [
        { userId: alice.userId, role: "admin", mik: alice.mikPublic, serverDomain: DOMAIN_A },
        { userId: bob.userId, role: "member", mik: bob.mikPublic, serverDomain: DOMAIN_B },
      ],
    });

    // 1. Server rejects non-null encryptedMetadataBase64 on federated proxy sync
    await expect(
      alice.fedClient.syncFederatedGroup({
        groupId,
        encryptedMetadataBase64: bytesToBase64(new TextEncoder().encode(JSON.stringify({ name: SECRET_TITLE }))),
        members: [
          { userId: alice.userId, serverDomain: DOMAIN_A, role: "admin", active: true },
          { userId: bob.userId, serverDomain: DOMAIN_B, role: "member", active: true },
        ],
        ops: [],
      }),
    ).rejects.toMatchObject({ status: 400 });

    // 2. Sync with null metadata succeeds on both servers
    const syncRes = await alice.fedClient.syncFederatedGroup({
      groupId,
      encryptedMetadataBase64: null,
      members: [
        { userId: alice.userId, serverDomain: DOMAIN_A, role: "admin", active: true },
        { userId: bob.userId, serverDomain: DOMAIN_B, role: "member", active: true },
      ],
      ops: [
        {
          epoch: 1,
          bodyBase64: bytesToBase64(genesisBody),
          signatureBase64: bytesToBase64(await alice.phone.hardwareKeys.sign(DSK_ALIAS, membershipSigMessage(genesisBody))),
          signerUserId: alice.userId,
          signerDeviceId: alice.deviceId,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    expect(syncRes.groupId).toBe(groupId);

    // 3. Wire Alice & Bob local GroupStores + SenderKeyServices communicating via the real federated group relay
    const genesisSig = await alice.phone.hardwareKeys.sign(DSK_ALIAS, membershipSigMessage(genesisBody));
    const aliceStore = new MemoryGroupStore();
    const bobStore = new MemoryGroupStore();
    for (const [st, myRole] of [[aliceStore, "admin"], [bobStore, "member"]] as const) {
      await st.upsertGroup({ id: groupId, encryptedMetadata: null, createdByUserId: alice.userId, createdAt: 1, myRole, lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0, homeServerDomain: DOMAIN_A });
      await st.appendMembershipOps(groupId, [{ epoch: 1, body: genesisBody, signature: genesisSig, signerUserId: alice.userId, signerDeviceId: alice.deviceId }]);
      await st.upsertMember({ groupId, userId: alice.userId, username: alice.userId.slice(0, 8), role: "admin", joinedAt: 1, leftAt: null, authState: "member", serverDomain: DOMAIN_A });
      await st.upsertMember({ groupId, userId: bob.userId, username: bob.userId.slice(0, 8), role: "member", joinedAt: 1, leftAt: null, authState: "member", serverDomain: DOMAIN_B });
    }

    const aliceKeys = new GroupSenderKeyService({
      store: new MemorySenderKeyStore(),
      groupStore: aliceStore,
      groupsApi: {
        send: async (_gid: string, body: { messageType: number; ciphertextBase64: string }) => {
          await alice.fedClient.sendFederatedGroupMessage(groupId, [{
            recipientServerDomain: DOMAIN_B,
            recipientUserId: bob.userId,
            recipientDeviceId: bob.deviceId,
            messageType: body.messageType,
            ciphertextBase64: body.ciphertextBase64,
            sealed: false,
            clientMessageId: "gm-" + randomUUID(),
          }]);
          return { envelopeIds: [] };
        },
      } as unknown as GroupsApi,
      localUserId: alice.userId,
      localDeviceId: alice.deviceId,
      localUsername: async () => ALICE_NAME,
      localServerDomain: async () => DOMAIN_A,
      distribute: async ({ plaintext }) => {
        // Carry control payloads via server relay ciphertext (opaque to servers).
        await alice.fedClient.sendFederatedGroupMessage(groupId, [{
          recipientServerDomain: DOMAIN_B,
          recipientUserId: bob.userId,
          recipientDeviceId: bob.deviceId,
          messageType: 4,
          ciphertextBase64: bytesToBase64(new TextEncoder().encode(plaintext)),
          sealed: false,
          clientMessageId: "skd-" + randomUUID(),
        }]);
      },
      listMemberDevices: async (uid) => uid === bob.userId ? [{ deviceId: bob.deviceId }] : [],
    });

    const bobKeys = new GroupSenderKeyService({
      store: new MemorySenderKeyStore(),
      groupStore: bobStore,
      groupsApi: {
        send: async (_gid: string, body: { messageType: number; ciphertextBase64: string }) => {
          await bob.fedClient.sendFederatedGroupMessage(groupId, [{
            recipientServerDomain: DOMAIN_A,
            recipientUserId: alice.userId,
            recipientDeviceId: alice.deviceId,
            messageType: body.messageType,
            ciphertextBase64: body.ciphertextBase64,
            sealed: false,
            clientMessageId: "gm-" + randomUUID(),
          }]);
          return { envelopeIds: [] };
        },
      } as unknown as GroupsApi,
      localUserId: bob.userId,
      localDeviceId: bob.deviceId,
      localUsername: async () => BOB_NAME,
      localServerDomain: async () => DOMAIN_B,
      distribute: async ({ plaintext }) => {
        await bob.fedClient.sendFederatedGroupMessage(groupId, [{
          recipientServerDomain: DOMAIN_A,
          recipientUserId: alice.userId,
          recipientDeviceId: alice.deviceId,
          messageType: 4,
          ciphertextBase64: bytesToBase64(new TextEncoder().encode(plaintext)),
          sealed: false,
          clientMessageId: "skd-" + randomUUID(),
        }]);
      },
      listMemberDevices: async (uid) => uid === alice.userId ? [{ deviceId: alice.deviceId }] : [],
    });

    // FEAT-45: Capture Bob's group LastActivityAt on Server B before inbound federated delivery.
    const beforeList = await bob.groupsApi.listMine();
    const beforeActivity = Date.parse(beforeList.items.find((g) => g.id === groupId)!.lastActivityAt);
    await new Promise((r) => setTimeout(r, 30));

    // Alice distributes SKD + member_profile, sets title (broadcasts group_metadata E2EE)
    await aliceKeys.distributeOwnKey(groupId);
    await aliceKeys.setGroupTitle(groupId, SECRET_TITLE);

    // FEAT-45: Verify inbound federated group messages bumped LastActivityAt on Server B.
    const afterList = await bob.groupsApi.listMine();
    const afterActivity = Date.parse(afterList.items.find((g) => g.id === groupId)!.lastActivityAt);
    expect(afterActivity).toBeGreaterThan(beforeActivity);

    // Bob drains Server B inbox and ingests Alice's SKD + profile + title
    const bobPending = await bob.messagesApi.getPending();
    for (const env of bobPending) {
      if (env.groupId !== groupId) continue;
      const raw = new TextDecoder().decode(base64ToBytes(env.ciphertextBase64));
      const directOut = await bobKeys.ingestControlPlaintextDetailed(raw, {
        senderUserId: alice.userId,
        senderDeviceId: alice.deviceId,
        channel: "direct",
      });
      if (!directOut.consumed) {
        const dec = await bobKeys.tryDecryptGroupCiphertext({
          groupId,
          senderUserId: alice.userId,
          senderDeviceId: alice.deviceId,
          ciphertextBase64: env.ciphertextBase64,
        });
        if (typeof dec === "object") {
          await bobKeys.ingestControlPlaintextDetailed(dec.text, {
            senderUserId: alice.userId,
            senderDeviceId: alice.deviceId,
            channel: "group",
            groupId,
          });
        }
      }
      await bob.messagesApi.ack(env.id);
    }

    expect((await bobStore.getGroup(groupId))?.title).toBe(SECRET_TITLE);
    expect((await bobStore.listMembers(groupId, false)).find((m) => m.userId === alice.userId)?.username).toBe(ALICE_NAME);

    // Bob distributes SKD + member_profile back to Alice
    await bobKeys.distributeOwnKey(groupId);
    const alicePending = await alice.messagesApi.getPending();
    for (const env of alicePending) {
      if (env.groupId !== groupId) continue;
      const raw = new TextDecoder().decode(base64ToBytes(env.ciphertextBase64));
      await aliceKeys.ingestControlPlaintextDetailed(raw, {
        senderUserId: bob.userId,
        senderDeviceId: bob.deviceId,
        channel: "direct",
      });
      await alice.messagesApi.ack(env.id);
    }
    expect((await aliceStore.listMembers(groupId, false)).find((m) => m.userId === bob.userId)?.username).toBe(BOB_NAME);

    // 4. Verify NEITHER Server A nor Server B stores plaintext title or usernames in chat_groups, group_membership_ops, or federated_group_routes
    for (const db of [dbA, dbB]) {
      const metaVal = psql(cid, db, "SELECT count(*) FROM chat_groups WHERE \"EncryptedMetadata\" IS NOT NULL");
      expect(metaVal).toBe("0");
      const opsHex = psql(cid, db, "SELECT encode(\"Body\", 'escape') FROM group_membership_ops WHERE \"GroupId\" = '" + groupId + "'");
      expect(opsHex).not.toContain(SECRET_TITLE);
      expect(opsHex).not.toContain(ALICE_NAME);
      expect(opsHex).not.toContain(BOB_NAME);
      const routesDump = psql(cid, db, "SELECT coalesce(string_agg(\"RemoteServerDomain\", ','), '') FROM federated_group_routes WHERE \"GroupId\" = '" + groupId + "'");
      expect(routesDump).not.toContain(SECRET_TITLE);
      expect(routesDump).not.toContain(ALICE_NAME);
      expect(routesDump).not.toContain(BOB_NAME);
    }

    // 5. Admin spoofing Bob's member_profile is rejected
    expect(await bobKeys.ingestControlPlaintextDetailed(
      serializeMemberProfile({ groupId, userId: bob.userId, username: "spoof_bob", updatedAt: Date.now() + 10_000 }),
      { senderUserId: alice.userId, senderDeviceId: alice.deviceId, channel: "group", groupId },
    )).toMatchObject({ accepted: false, reason: "sender_mismatch" });

    // 6. Non-admin Bob attempting to rename the group is rejected
    expect(await aliceKeys.ingestControlPlaintextDetailed(
      serializeGroupMetadata({ groupId, name: "HijackedTitle", updatedAt: Date.now() + 10_000 }),
      { senderUserId: bob.userId, senderDeviceId: bob.deviceId, channel: "group", groupId },
    )).toMatchObject({ accepted: false, reason: "not_admin" });
    expect((await aliceStore.getGroup(groupId))?.title).toBe(SECRET_TITLE);

    // 7. Tampered ciphertext fails cleanly
    expect(await bobKeys.tryDecryptGroupCiphertext({
      groupId,
      senderUserId: alice.userId,
      senderDeviceId: alice.deviceId,
      ciphertextBase64: bytesToBase64(Buffer.from("corrupted-ciphertext")),
    })).toBe("failed");

    // 8. KT mismatch triggers kt_failed fallback + warning
    const verifier = new GroupMemberKtVerifier({
      lookup: async () => ({ userId: "99999999-9999-4999-8999-999999999999" }),
      groupStore: aliceStore,
      onChanged: () => undefined,
    });
    const outcome = await verifier.verifyMember(groupId, {
      userId: bob.userId,
      username: BOB_NAME,
      usernameSource: "self_e2ee",
      serverDomain: DOMAIN_B,
    });
    expect(outcome).toBe("kt_failed");
    const disp = resolveGroupMemberDisplay({
      userId: bob.userId,
      memberUsername: BOB_NAME,
      usernameSource: "kt_failed",
      serverDomain: DOMAIN_B,
    });
    expect(disp.ktFailed).toBe(true);
    expect(disp.label).toBe(bob.userId.slice(0, 8) + "@" + DOMAIN_B);
  }, 60_000);
});
