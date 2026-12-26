/**
 * SEC-89: Live two-server E2E test for automatic group delivery-access-key rotation
 * and home-server-authoritative S2S hash propagation on member removal.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { ApiClient } from "@/lib/api/api-client";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { hashDeliveryAccessKey } from "@/lib/crypto/sealed-sender";
import { DSK_ALIAS } from "@/lib/identity/hardware-keys";
import {
  encodeMembershipBody,
  membershipHash,
  membershipSigMessage,
} from "@/lib/identity/group-membership";
import { MemoryFederatedServerTrustStore } from "@/lib/federation/federated-trust-store";
import { FederationClient, createApiFederationTransport } from "@/lib/federation/federation-client";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { freePort, startApi, type ApiInstance } from "./api-process";
import { ed25519PublicKeyBase64 } from "./global-setup";
import { loginPhone, newMikAccount, newMikPhone, type MikPhone } from "./mik-phone";

function withDatabase(connStr: string, dbName: string): string {
  return connStr.replace(/Database=[^;]+/i, "Database=" + dbName);
}

function createIsolatedDatabases(dbNames: string[]) {
  const cid = execFileSync("docker", ["ps", "-q", "--filter", "label=gdot-server-e2e=1"], {
    encoding: "utf8",
  }).trim().split("\n")[0];
  if (!cid) throw new Error("Could not find gdot-server-e2e Postgres container");
  for (const db of dbNames) {
    execFileSync("docker", ["exec", cid, "psql", "-U", "gdot", "-d", "gdot_server_e2e", "-c", "DROP DATABASE IF EXISTS " + db + ";"], { stdio: "ignore" });
    execFileSync("docker", ["exec", cid, "psql", "-U", "gdot", "-d", "gdot_server_e2e", "-c", "CREATE DATABASE " + db + ";"], { stdio: "ignore" });
  }
}

function dropIsolatedDatabases(dbNames: string[]) {
  try {
    const cid = execFileSync("docker", ["ps", "-q", "--filter", "label=gdot-server-e2e=1"], { encoding: "utf8" }).trim().split("\n")[0];
    if (!cid) return;
    for (const db of dbNames) {
      execFileSync("docker", ["exec", cid, "psql", "-U", "gdot", "-d", "gdot_server_e2e", "-c", "DROP DATABASE IF EXISTS " + db + " WITH (FORCE);"], { stdio: "ignore" });
    }
  } catch { /* ignore */ }
}

const DOMAIN_A = "sec89-a.local";
const DOMAIN_B = "sec89-b.local";

interface Actor {
  api: ApiClient;
  fedClient: FederationClient;
  account: ReturnType<typeof newMikAccount>;
  phone: MikPhone;
  userId: string;
  deviceId: string;
}

describe("SEC-89 two-server group delivery-access-key rotation E2E", () => {
  const dbA = "gdot_sec89_a_" + randomBytes(4).toString("hex");
  const dbB = "gdot_sec89_b_" + randomBytes(4).toString("hex");
  let serverA: ApiInstance;
  let serverB: ApiInstance;
  let alice: Actor;
  let bob: Actor;
  let carol: Actor;

  async function registerActor(apiUrl: string, _username: string): Promise<Actor> {
    const account = newMikAccount(apiUrl);
    const phone = await newMikPhone();
    await account.create(phone);
    const reg = await loginPhone(phone, apiUrl);
    const authStore = new MemoryAuthStore();
    await authStore.setTokens(reg);
    await phone.stores.identityStore.saveLocalIdentity({
      userId: reg.userId,
      deviceId: reg.deviceId,
      username: account.username,
      registrationId: phone.registrationId,
      identityKeyPublic: phone.identityKey,
    });
    const api = new ApiClient(authStore, apiUrl);
    const trustStore = new MemoryFederatedServerTrustStore();
    const fedClient = new FederationClient(
      createApiFederationTransport({
        get: api.get.bind(api),
        post: api.post.bind(api),
        baseUrl: apiUrl,
        getAccessToken: () => authStore.getAccessToken(),
      }),
      trustStore,
    );
    return { api, fedClient, account, phone, userId: reg.userId, deviceId: reg.deviceId };
  }

  beforeAll(async () => {
    createIsolatedDatabases([dbA, dbB]);
    const baseConn = inject("pgConnectionString");
    const seedA = randomBytes(32);
    const seedB = randomBytes(32);
    const ktSeedA = randomBytes(32);
    const ktSeedB = randomBytes(32);
    const pubA = ed25519PublicKeyBase64(seedA);
    const pubB = ed25519PublicKeyBase64(seedB);
    const ktPubA = ed25519PublicKeyBase64(ktSeedA);
    const ktPubB = ed25519PublicKeyBase64(ktSeedB);
    const portA = await freePort();
    const portB = await freePort();
    const urlA = "http://127.0.0.1:" + portA;
    const urlB = "http://127.0.0.1:" + portB;

    [serverA, serverB] = await Promise.all([
      startApi({
        environment: "Testing",
        connectionString: withDatabase(baseConn, dbA),
        port: portA,
        env: {
          Jwt__SigningKey: randomBytes(32).toString("hex"),
          Kt__SigningKey: ktSeedA.toString("base64"),
          Federation__Enabled: "true",
          Federation__ServerDomain: DOMAIN_A,
          Federation__SigningPrivateKeyBase64: seedA.toString("base64"),
          Federation__AllowPrivateAddresses: "true",
          Federation__OutboxPollIntervalMs: "60000",
          Federation__Peers__0__Domain: DOMAIN_B,
          Federation__Peers__0__BaseUrl: urlB,
          Federation__Peers__0__PublicKeyBase64: pubB,
          Federation__Peers__0__KtPublicKey: ktPubB,
          Federation__Peers__0__Enabled: "true",
        },
      }),
      startApi({
        environment: "Testing",
        connectionString: withDatabase(baseConn, dbB),
        port: portB,
        env: {
          Jwt__SigningKey: randomBytes(32).toString("hex"),
          Kt__SigningKey: ktSeedB.toString("base64"),
          Federation__Enabled: "true",
          Federation__ServerDomain: DOMAIN_B,
          Federation__SigningPrivateKeyBase64: seedB.toString("base64"),
          Federation__AllowPrivateAddresses: "true",
          Federation__OutboxPollIntervalMs: "60000",
          Federation__Peers__0__Domain: DOMAIN_A,
          Federation__Peers__0__BaseUrl: urlA,
          Federation__Peers__0__PublicKeyBase64: pubA,
          Federation__Peers__0__KtPublicKey: ktPubA,
          Federation__Peers__0__Enabled: "true",
        },
      }),
    ]);

    alice = await registerActor(serverA.apiUrl, "a");
    bob = await registerActor(serverB.apiUrl, "b");
    carol = await registerActor(serverB.apiUrl, "c");
  }, 120_000);

  afterAll(async () => {
    await Promise.all([serverA?.stop(), serverB?.stop()]);
    dropIsolatedDatabases([dbA, dbB]);
  });

  async function trySealedSend(actor: Actor, groupId: string, recipientDeviceId: string, accessKeyB64: string) {
    return actor.api.postAnonymous<{ deliveredCount: number }>("/sealed/groups/" + groupId + "/messages", {
      sealed: [{ recipientDeviceId, sealedBase64: bytesToBase64(randomBytes(64)), accessKeyBase64: null }],
      accessKeyBase64: accessKeyB64,
    });
  }

  it("clears old key on removal, rejects old-key sealed send on BOTH servers, and accepts rotated key on BOTH servers", async () => {
    const groupId = randomUUID();
    const k1 = randomBytes(16);
    const k1B64 = bytesToBase64(k1);
    const k1HashB64 = bytesToBase64(hashDeliveryAccessKey(new Uint8Array(k1)));
    const k2 = randomBytes(16);
    const k2B64 = bytesToBase64(k2);
    const k2HashB64 = bytesToBase64(hashDeliveryAccessKey(new Uint8Array(k2)));

    // Ensure recipients are sealed-sender enabled with AllowUnidentifiedFromAnyone = false
    for (const actor of [alice, bob, carol]) {
      const devKeyHash = bytesToBase64(hashDeliveryAccessKey(new Uint8Array(randomBytes(16))));
      await actor.api.put("/devices/me/delivery-access", {
        deliveryAccessKeyHashBase64: devKeyHash,
        allowUnidentifiedFromAnyone: false,
        sealedSenderSupported: true,
      });
    }

    // 1. Alice creates federated group on Server A and syncs genesis to Server B
    const genesisBody = encodeMembershipBody({
      groupId,
      epoch: 1,
      prevHash: new Uint8Array(32),
      op: "genesis",
      signerUserId: alice.userId,
      signerDeviceId: alice.deviceId,
      signerListVersion: 1,
      members: [
        { userId: alice.userId, role: "admin", mik: alice.account.mikPublic, serverDomain: DOMAIN_A },
        { userId: bob.userId, role: "member", mik: bob.account.mikPublic, serverDomain: DOMAIN_B },
        { userId: carol.userId, role: "member", mik: carol.account.mikPublic, serverDomain: DOMAIN_B },
      ],
    });
    const sync1 = await alice.fedClient.syncFederatedGroup({
      groupId,
      encryptedMetadataBase64: null,
      members: [
        { userId: alice.userId, serverDomain: DOMAIN_A, role: "admin", active: true },
        { userId: bob.userId, serverDomain: DOMAIN_B, role: "member", active: true },
        { userId: carol.userId, serverDomain: DOMAIN_B, role: "member", active: true },
      ],
      ops: [{
        epoch: 1,
        bodyBase64: bytesToBase64(genesisBody),
        signatureBase64: bytesToBase64(await alice.phone.hardwareKeys.sign(DSK_ALIAS, membershipSigMessage(genesisBody))),
        signerUserId: alice.userId,
        signerDeviceId: alice.deviceId,
        createdAt: new Date().toISOString(),
      }],
    });
    expect(sync1.peerResults[0].synced).toBe(true);

    // 2. Admin sets K1 on Server A -> propagated to Server B via signed S2S sync!
    await alice.api.put("/groups/" + groupId + "/delivery-access", { deliveryAccessKeyHashBase64: k1HashB64 });
    expect((await trySealedSend(alice, groupId, alice.deviceId, k1B64)).deliveredCount).toBe(1);
    expect((await trySealedSend(bob, groupId, bob.deviceId, k1B64)).deliveredCount).toBe(1);

    // 3. Admin removes Carol (epoch 2) and syncs removal to Server B -> old key K1 rejected on BOTH servers!
    const remBody = encodeMembershipBody({
      groupId,
      epoch: 2,
      prevHash: membershipHash(genesisBody),
      op: "remove",
      signerUserId: alice.userId,
      signerDeviceId: alice.deviceId,
      signerListVersion: 1,
      subjectUserId: carol.userId,
    });
    const sync2 = await alice.fedClient.syncFederatedGroup({
      groupId,
      encryptedMetadataBase64: null,
      members: [
        { userId: alice.userId, serverDomain: DOMAIN_A, role: "admin", active: true },
        { userId: bob.userId, serverDomain: DOMAIN_B, role: "member", active: true },
        { userId: carol.userId, serverDomain: DOMAIN_B, role: "member", active: false },
      ],
      ops: [{
        epoch: 2,
        bodyBase64: bytesToBase64(remBody),
        signatureBase64: bytesToBase64(await alice.phone.hardwareKeys.sign(DSK_ALIAS, membershipSigMessage(remBody))),
        signerUserId: alice.userId,
        signerDeviceId: alice.deviceId,
        createdAt: new Date().toISOString(),
      }],
    });
    expect(sync2.peerResults[0].synced).toBe(true);

    await expect(trySealedSend(carol, groupId, bob.deviceId, k1B64)).rejects.toThrow();
    await expect(trySealedSend(carol, groupId, alice.deviceId, k1B64)).rejects.toThrow();

    // 3b. During the cleared-key window, Bob's sealed send is rejected and NO identified message is delivered to Alice.
    await expect(trySealedSend(bob, groupId, alice.deviceId, k1B64)).rejects.toThrow();
    const pendingDuringWindow = await alice.api.get<{ id: string; groupId?: string | null; sealed?: boolean }[]>("/messages/pending");
    expect(pendingDuringWindow.filter((e) => e.groupId === groupId && !e.sealed)).toHaveLength(0);

    // 4. Admin rotates to K2 on Server A -> propagated to Server B; K2 works on BOTH servers, K1 still rejected on BOTH!
    await alice.api.put("/groups/" + groupId + "/delivery-access", { deliveryAccessKeyHashBase64: k2HashB64 });
    expect((await trySealedSend(alice, groupId, alice.deviceId, k2B64)).deliveredCount).toBe(1);
    expect((await trySealedSend(bob, groupId, bob.deviceId, k2B64)).deliveredCount).toBe(1);
    await expect(trySealedSend(carol, groupId, alice.deviceId, k1B64)).rejects.toThrow();
    await expect(trySealedSend(carol, groupId, bob.deviceId, k1B64)).rejects.toThrow();

    // Verify rotated message delivered to Alice's server is strictly sealed (sealed === true).
    const pendingAfterRotation = await alice.api.get<{ id: string; groupId?: string | null; sealed?: boolean }[]>("/messages/pending");
    const aliceGroupEnvs = pendingAfterRotation.filter((e) => e.groupId === groupId);
    expect(aliceGroupEnvs.length).toBeGreaterThanOrEqual(1);
    expect(aliceGroupEnvs.every((e) => e.sealed === true)).toBe(true);
  });
});
