/**
 * Round 9 Phase 9b: Live Two-Server Federation E2E Suite.
 *
 * Spawns two completely isolated real GdotChat.Api .NET processes (Server A & Server B)
 * on free localhost ports with separate PostgreSQL databases, distinct Ed25519 S2S keys,
 * AllowPrivateAddresses = true, and mutual allow-lists, and verifies all 5 live flows:
 *   1. Federated lookup, signed device list & KT witness policy (M=0 warning, M>0 fail-closed) + pinning
 *   2. Real libsignal PQXDH/Kyber-1024 1:1 bidirectional messaging & Sealed Sender across servers
 *   3. Cross-server encrypted .genc media upload + capability-token proxy download (and wrong-token rejection)
 *   4. Home-Server Anchored federated groups (GroupMembershipCodec v2 sync, ops fetch, batched group messages)
 *   5. Unauthorized/revoked peer rejection & local blast-radius isolation
 */
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, randomBytes, randomUUID, sign as edSign } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { ApiClient } from "@/lib/api/api-client";
import { GroupsApi } from "@/lib/api/groups-api";
import { DSK_ALIAS } from "@/lib/identity/hardware-keys";
import { MessagesApi } from "@/lib/api/messages-api";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { GroupSyncService } from "@/lib/session/group-sync-service";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import {
  evaluateRemoteKtWitnessPolicy,
  MemoryFederatedServerTrustStore,
} from "@/lib/federation/federated-trust-store";
import {
  createApiFederationTransport,
  FederationClient,
} from "@/lib/federation/federation-client";
import {
  decodeMembershipBody,
  encodeMembershipBody,
  encodeSignedMembership,
  GM_VERSION_2,
  membershipSigMessage,
} from "@/lib/identity/group-membership";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { freePort, startApi, type ApiInstance } from "./api-process";
import { ed25519PublicKeyBase64 } from "./global-setup";
import { loginPhone, newMikAccount, newMikPhone, type MikPhone } from "./mik-phone";

/**
 * Creating an attachment requires X-Gdot-Download-Token-Hash: base64 of the SHA-256 of a fresh
 * 32-byte download token (same as the app sends). Each call makes its own random token.
 */
function downloadTokenHashHeader(): Record<string, string> {
  return { "X-Gdot-Download-Token-Hash": createHash("sha256").update(randomBytes(32)).digest("base64") };
}

function withDatabase(connStr: string, dbName: string): string {
  return connStr.replace(/Database=[^;]+/i, "Database=" + dbName);
}

function createIsolatedDatabases(dbNames: string[]) {
  const cid = execFileSync("docker", ["ps", "-q", "--filter", "label=gdot-server-e2e=1"], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")[0];
  if (!cid) {
    throw new Error("Could not find gdot-server-e2e Postgres container for two-server federation test");
  }
  for (const db of dbNames) {
    execFileSync(
      "docker",
      ["exec", cid, "psql", "-U", "gdot", "-d", "gdot_server_e2e", "-c", "DROP DATABASE IF EXISTS " + db + ";"],
      { stdio: "ignore" },
    );
    execFileSync(
      "docker",
      ["exec", cid, "psql", "-U", "gdot", "-d", "gdot_server_e2e", "-c", "CREATE DATABASE " + db + ";"],
      { stdio: "ignore" },
    );
  }
}

async function makeAuthedContext(apiUrl: string, phone: MikPhone, account: ReturnType<typeof newMikAccount>) {
  await account.create(phone);
  const authRes = await loginPhone(phone, apiUrl);
  const authStore = new MemoryAuthStore();
  await authStore.setTokens(authRes);
  await phone.stores.identityStore.saveLocalIdentity({
    userId: authRes.userId,
    deviceId: authRes.deviceId,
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
  const messagesApi = new MessagesApi(api);
  const signal = new LibSignalAdapter(
    phone.stores.identityStore,
    phone.cryptoKeyStore,
    phone.stores.sessionStore,
  );
  return { authRes, authStore, api, trustStore, fedClient, messagesApi, signal, phone, account };
}

describe("Round 9 Live Two-Server Federation E2E (Server A <-> Server B)", () => {
  let serverA: ApiInstance | null = null;
  let serverB: ApiInstance | null = null;
  let alice: Awaited<ReturnType<typeof makeAuthedContext>>;
  let alice2: Awaited<ReturnType<typeof makeAuthedContext>>;
  let bob: Awaited<ReturnType<typeof makeAuthedContext>>;

  const DOMAIN_A = "server-a.local";
  const DOMAIN_B = "server-b.local";

  beforeAll(async () => {
    const basePg = inject("pgConnectionString");
    expect(basePg).toBeTruthy();

    const suffix = randomBytes(4).toString("hex");
    const dbA = "gdot_fed_a_" + suffix;
    const dbB = "gdot_fed_b_" + suffix;
    createIsolatedDatabases([dbA, dbB]);

    const portA = await freePort();
    const portB = await freePort();
    const fedSeedA = randomBytes(32);
    const fedSeedB = randomBytes(32);
    const fedPubA = ed25519PublicKeyBase64(fedSeedA);
    const fedPubB = ed25519PublicKeyBase64(fedSeedB);
    const ktSeedA = randomBytes(32);
    const ktSeedB = randomBytes(32);

    const commonEnv = (
      domain: string,
      fedSeed: Buffer,
      ktSeed: Buffer,
      peerDomain: string,
      peerPort: number,
      peerPub: string,
    ) => ({
      Jwt__SigningKey: randomBytes(32).toString("hex"),
      Kt__SigningKey: ktSeed.toString("base64"),
      Federation__Enabled: "true",
      Federation__ServerDomain: domain,
      Federation__SigningPrivateKeyBase64: fedSeed.toString("base64"),
      Federation__AllowPrivateAddresses: "true",
      Federation__OutboxPollIntervalMs: "60000",
      Federation__Peers__0__Domain: peerDomain,
      Federation__Peers__0__BaseUrl: "http://127.0.0.1:" + peerPort,
      Federation__Peers__0__PublicKeyBase64: peerPub,
      Federation__Peers__0__Enabled: "true",
    });

    [serverA, serverB] = await Promise.all([
      startApi({
        environment: "Testing",
        connectionString: withDatabase(basePg, dbA),
        port: portA,
        env: commonEnv(DOMAIN_A, fedSeedA, ktSeedA, DOMAIN_B, portB, fedPubB),
      }),
      startApi({
        environment: "Testing",
        connectionString: withDatabase(basePg, dbB),
        port: portB,
        env: commonEnv(DOMAIN_B, fedSeedB, ktSeedB, DOMAIN_A, portA, fedPubA),
      }),
    ]);

    const [alicePhone, alice2Phone, bobPhone] = await Promise.all([
      newMikPhone(),
      newMikPhone(),
      newMikPhone(),
    ]);

    alice = await makeAuthedContext(serverA.apiUrl, alicePhone, newMikAccount(serverA.apiUrl));
    alice2 = await makeAuthedContext(serverA.apiUrl, alice2Phone, newMikAccount(serverA.apiUrl));
    bob = await makeAuthedContext(serverB.apiUrl, bobPhone, newMikAccount(serverB.apiUrl));
  }, 180_000);

  afterAll(async () => {
    await Promise.all([serverA?.stop(), serverB?.stop()]);
  });

  it("1. looks up Bob@server-b.local via Server A, verifies KT policy (M=0 warning & M>0 fail-closed), and pins Server B", async () => {
    const statusA = await alice.fedClient.getFederationStatus();
    expect(statusA.enabled).toBe(true);
    expect(statusA.serverDomain).toBe(DOMAIN_A);
    expect(statusA.peers).toContain(DOMAIN_B);

    const lookup = await alice.fedClient.lookupFederatedUser(
      bob.account.username + "@" + DOMAIN_B,
      DOMAIN_A,
    );
    expect(lookup.userId).toBe(bob.authRes.userId);
    expect(lookup.serverDomain).toBe(DOMAIN_B);
    expect(lookup.newlyPinned).toBe(true);
    expect(lookup.raw.latestDeviceList).toBeTruthy();
    expect(lookup.raw.ktInclusion).toBeTruthy();
    expect(lookup.raw.ktCheckpoint).toBeTruthy();
    // M = 0 witness policy: allowed with explicit warning
    expect(lookup.ktPolicy.allowed).toBe(true);
    expect(lookup.ktPolicy.unwitnessedWarning).toBe(true);

    // Verify M > 0 fail-closed policy rejects when no witnesses are present
    const failClosed = evaluateRemoteKtWitnessPolicy({
      serverId: lookup.serverId,
      witnesses: [],
      quorum: 1,
      checkpoint: lookup.raw.ktCheckpoint ?? null,
    });
    expect(failClosed.allowed).toBe(false);

    // Second lookup confirms pin persisted
    const pinned = await alice.trustStore.get(DOMAIN_B);
    expect(pinned?.federationPublicKey).toBe(lookup.raw.serverInfo.federationPublicKey);
  });

  it("2. exchanges real libsignal PQXDH/Kyber-1024 1:1 messages bidirectionally & Sealed Sender across Server A <-> Server B", async () => {
    // Alice fetches Bob's prekeys via Server A's federation proxy
    const prekeys = await alice.fedClient.fetchFederatedPreKeys(DOMAIN_B, bob.authRes.userId);
    expect(prekeys.bundles.length).toBeGreaterThan(0);
    const bobBundle = prekeys.bundles.find((b) => b.deviceId === bob.authRes.deviceId) ?? prekeys.bundles[0]!;

    const bobAddr = bob.authRes.userId + ":" + bobBundle.deviceId;
    const aliceAddr = alice.authRes.userId + ":" + alice.authRes.deviceId;

    // Establish real libsignal PQXDH/Kyber-1024 session on Alice's phone
    await alice.signal.ensureSession(bobAddr, bobBundle);

    // Alice encrypts & sends 1:1 message to Bob@server-b.local via Server A
    const aliceMsg = "Hello Bob across servers! " + randomUUID();
    const enc1 = await alice.signal.encrypt(bobAddr, aliceMsg);
    const send1 = await alice.fedClient.sendFederatedMessage({
      recipientServerDomain: DOMAIN_B,
      recipientUserId: bob.authRes.userId,
      recipientDeviceId: bobBundle.deviceId,
      messageType: enc1.messageType,
      ciphertextBase64: bytesToBase64(enc1.ciphertext),
      sealed: false,
      clientMessageId: "fed-1to1-" + randomUUID(),
    });
    expect(send1.status).toBe("delivered");
    expect(send1.remoteEnvelopeId).toBeTruthy();

    // Bob pulls from Server B and decrypts with libsignal
    const bobPending = await bob.messagesApi.getPending();
    const env1 = bobPending.find((e) => e.id === send1.remoteEnvelopeId);
    expect(env1).toBeTruthy();
    const dec1 = await bob.signal.decrypt(
      aliceAddr,
      base64ToBytes(env1!.ciphertextBase64),
      env1!.messageType as 2 | 3,
    );
    expect(dec1).toBe(aliceMsg);
    await bob.messagesApi.ack(env1!.id);

    // Bob replies back to Alice@server-a.local via Server B -> Server A
    const bobReply = "Hi Alice back from Server B! " + randomUUID();
    const enc2 = await bob.signal.encrypt(aliceAddr, bobReply);
    const send2 = await bob.fedClient.sendFederatedMessage({
      recipientServerDomain: DOMAIN_A,
      recipientUserId: alice.authRes.userId,
      recipientDeviceId: alice.authRes.deviceId,
      messageType: enc2.messageType,
      ciphertextBase64: bytesToBase64(enc2.ciphertext),
      sealed: false,
      clientMessageId: "fed-reply-" + randomUUID(),
    });
    expect(send2.status).toBe("delivered");

    const alicePending = await alice.messagesApi.getPending();
    const env2 = alicePending.find((e) => e.id === send2.remoteEnvelopeId);
    expect(env2).toBeTruthy();
    const dec2 = await alice.signal.decrypt(
      bobAddr,
      base64ToBytes(env2!.ciphertextBase64),
      env2!.messageType as 2 | 3,
    );
    expect(dec2).toBe(bobReply);
    await alice.messagesApi.ack(env2!.id);

    // Sealed Sender delivery across servers (when recipient allows unidentified)
    await bob.api.put("/devices/me/delivery-access", { deliveryAccessKeyHashBase64: null, allowUnidentifiedFromAnyone: true });
    const sealedSend = await alice.fedClient.sendFederatedMessage({
      recipientServerDomain: DOMAIN_B,
      recipientUserId: bob.authRes.userId,
      recipientDeviceId: bob.authRes.deviceId,
      messageType: 0,
      ciphertextBase64: bytesToBase64(new Uint8Array([9, 8, 7, 6, 5])),
      sealed: true,
      clientMessageId: "fed-sealed-" + randomUUID(),
    });
    expect(sealedSend.status).toBe("delivered");
    const bobPending2 = await bob.messagesApi.getPending();
    const sealedEnv = bobPending2.find((e) => e.id === sealedSend.remoteEnvelopeId);
    expect(sealedEnv?.sealed).toBe(true);
    await bob.messagesApi.ack(sealedEnv!.id);
  });

  it("3. proxies encrypted .genc media from Server A to Bob@server-b.local with capability token and rejects bad tokens", async () => {
    const plainBytes = randomBytes(2048);
    // Create federated attachment on Server A
    const created = await alice.api.postPriority<{
      attachmentId: string;
      chunkSizeBytes: number;
      chunkCount: number;
      federationDownloadToken?: string;
    }>("/attachments", {
      recipientUserId: bob.authRes.userId,
      sizeBytes: plainBytes.length,
      federated: true,
    }, downloadTokenHashHeader());
    expect(created.attachmentId).toBeTruthy();
    expect(created.federationDownloadToken).toBeTruthy();

    // Upload encrypted chunk (plainSize + 16-byte GCM tag)
    const encryptedChunk = new Uint8Array(plainBytes.length + 16);
    encryptedChunk.set(plainBytes, 0);
    encryptedChunk.set(randomBytes(16), plainBytes.length);

    const aliceToken = await alice.authStore.getAccessToken();
    const putRes = await fetch(
      serverA!.apiUrl + "/attachments/" + created.attachmentId + "/chunks/0",
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + aliceToken,
          "Content-Type": "application/octet-stream",
          "Content-Length": String(encryptedChunk.length),
          "X-Gdot-Client": "0.4.0",
        },
        body: encryptedChunk,
      },
    );
    expect(putRes.status).toBe(204);

    await alice.api.post("/attachments/" + created.attachmentId + "/complete", {});

    // Bob downloads via Server B proxy with valid capability token -> exact ciphertext bytes
    const downloaded = await bob.fedClient.downloadFederatedAttachment({
      serverDomain: DOMAIN_A,
      attachmentId: created.attachmentId,
      downloadToken: created.federationDownloadToken!,
    });
    expect(downloaded.bytes).toEqual(encryptedChunk);
    expect(downloaded.chunkCount).toBe(1);

    // Wrong capability token is rejected
    await expect(
      bob.fedClient.downloadFederatedAttachment({
        serverDomain: DOMAIN_A,
        attachmentId: created.attachmentId,
        downloadToken: "tampered-invalid-token",
      }),
    ).rejects.toThrow(/403/);
  });

  it("4. syncs Home-Server Anchored federated group (GroupMembershipCodec v2) and delivers batched group messages", async () => {
    const groupId = randomUUID();
    const genesisBody = encodeMembershipBody({
      groupId,
      epoch: 1,
      prevHash: new Uint8Array(32),
      op: "genesis",
      signerUserId: alice.authRes.userId,
      signerDeviceId: alice.authRes.deviceId,
      signerListVersion: 1,
      members: [
        { userId: alice.authRes.userId, role: "admin", mik: alice.account.mikPublic, serverDomain: DOMAIN_A },
        { userId: bob.authRes.userId, role: "member", mik: bob.account.mikPublic, serverDomain: DOMAIN_B },
      ],
    });
    expect(genesisBody[0]).toBe(GM_VERSION_2);
    const decodedGenesis = decodeMembershipBody(genesisBody);
    expect(decodedGenesis.members?.find((m) => m.userId === bob.authRes.userId)?.serverDomain).toBe(DOMAIN_B);

    // Alice syncs the group on Server A (which pushes /v1/s2s/groups/{id}/sync to Server B)
    const syncRes = await alice.fedClient.syncFederatedGroup({
      groupId,
      encryptedMetadataBase64: null,
      members: [
        { userId: alice.authRes.userId, serverDomain: DOMAIN_A, role: "admin", active: true },
        { userId: bob.authRes.userId, serverDomain: DOMAIN_B, role: "member", active: true },
      ],
      ops: [
        {
          epoch: 1,
          bodyBase64: bytesToBase64(genesisBody),
          signatureBase64: bytesToBase64(await alice.phone.hardwareKeys.sign(DSK_ALIAS, membershipSigMessage(genesisBody))),
          signerUserId: alice.authRes.userId,
          signerDeviceId: alice.authRes.deviceId,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    expect(syncRes.homeServerDomain).toBe(DOMAIN_A);
    expect(syncRes.peerResults).toEqual([{ serverDomain: DOMAIN_B, synced: true, error: null }]);

    // Bob fetches the signed membership ops from Server A through Server B's proxy
    const ops = await bob.fedClient.fetchFederatedGroupOps(groupId, 0);
    expect(ops.homeServerDomain).toBe(DOMAIN_A);
    expect(ops.ops.length).toBe(1);
    expect(ops.ops[0].epoch).toBe(1);

    // Alice sends a batched federated group message to Bob@server-b.local
    const grpPayload = bytesToBase64(new TextEncoder().encode("group-sender-key-ciphertext"));
    const grpSend = await alice.fedClient.sendFederatedGroupMessage(groupId, [
      {
        recipientServerDomain: DOMAIN_B,
        recipientUserId: bob.authRes.userId,
        recipientDeviceId: bob.authRes.deviceId,
        messageType: 4,
        ciphertextBase64: grpPayload,
        sealed: false,
        clientMessageId: "grp-msg-" + randomUUID(),
      },
    ]);
    expect(grpSend.deliveries).toHaveLength(1);
    expect(grpSend.deliveries[0].targetServerDomain).toBe(DOMAIN_B);
    expect(grpSend.deliveries[0].status).toBe("delivered");

    // Bob receives the group envelope on Server B with groupId intact
    const bobPending = await bob.messagesApi.getPending();
    const grpEnv = bobPending.find((e) => e.groupId === groupId);
    expect(grpEnv).toBeTruthy();
    expect(grpEnv!.ciphertextBase64).toBe(grpPayload);
    await bob.messagesApi.ack(grpEnv!.id);
  });

  it("4b. SEC-53/54/55: rejects non-members on federated group sync, ops (local & remote), and send without modifying group state", async () => {
    const groupId = randomUUID();
    const malloryB = await makeAuthedContext(serverB!.apiUrl, await newMikPhone(), newMikAccount(serverB!.apiUrl));
    const genesisBody = encodeMembershipBody({
      groupId,
      epoch: 1,
      prevHash: new Uint8Array(32),
      op: "genesis",
      signerUserId: alice.authRes.userId,
      signerDeviceId: alice.authRes.deviceId,
      signerListVersion: 1,
      members: [
        { userId: alice.authRes.userId, role: "admin", mik: alice.account.mikPublic, serverDomain: DOMAIN_A },
        { userId: bob.authRes.userId, role: "member", mik: bob.account.mikPublic, serverDomain: DOMAIN_B },
      ],
    });

    await alice.fedClient.syncFederatedGroup({
      groupId,
      encryptedMetadataBase64: null,
      members: [
        { userId: alice.authRes.userId, serverDomain: DOMAIN_A, role: "admin", active: true },
        { userId: bob.authRes.userId, serverDomain: DOMAIN_B, role: "member", active: true },
      ],
      ops: [
        {
          epoch: 1,
          bodyBase64: bytesToBase64(genesisBody),
          signatureBase64: bytesToBase64(await alice.phone.hardwareKeys.sign(DSK_ALIAS, membershipSigMessage(genesisBody))),
          signerUserId: alice.authRes.userId,
          signerDeviceId: alice.authRes.deviceId,
          createdAt: new Date().toISOString(),
        },
      ],
    });

    // Non-member on home Server A (alice2) is rejected on sync, ops (local), and send
    await expect(
      alice2.fedClient.syncFederatedGroup({
        groupId,
        encryptedMetadataBase64: null,
        members: [{ userId: alice2.authRes.userId, serverDomain: DOMAIN_A, role: "admin", active: true }],
        ops: [],
      }),
    ).rejects.toMatchObject({ status: 403, message: expect.stringContaining("NOT_A_MEMBER") });
    await expect(alice2.fedClient.fetchFederatedGroupOps(groupId, 0)).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining("NOT_A_MEMBER"),
    });
    await expect(
      alice2.fedClient.sendFederatedGroupMessage(groupId, [
        {
          recipientServerDomain: DOMAIN_B,
          recipientUserId: bob.authRes.userId,
          recipientDeviceId: bob.authRes.deviceId,
          messageType: 4,
          ciphertextBase64: bytesToBase64(new TextEncoder().encode("forged-group-msg")),
          sealed: false,
          clientMessageId: "forged-" + randomUUID(),
        },
      ]),
    ).rejects.toMatchObject({ status: 403, message: expect.stringContaining("NOT_A_MEMBER") });

    // Non-member on remote peer Server B (malloryB) is rejected on remote ops proxy branch
    await expect(malloryB.fedClient.fetchFederatedGroupOps(groupId, 0)).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining("NOT_A_MEMBER"),
    });

    // Legitimate member Bob still sees untouched ops and receives no forged message from alice2
    const opsAfter = await bob.fedClient.fetchFederatedGroupOps(groupId, 0);
    expect(opsAfter.ops).toHaveLength(1);
    expect(opsAfter.members.some((m) => m.userId === alice2.authRes.userId)).toBe(false);
    const bobPending = await bob.messagesApi.getPending();
    expect(bobPending.some((e) => e.groupId === groupId)).toBe(false);
  });

  it("4c. FEAT-34: emits homeServerDomain and member serverDomain across both servers and populates GroupSyncService store", async () => {
    const groupId = randomUUID();
    const genesisBody = encodeMembershipBody({
      groupId,
      epoch: 1,
      prevHash: new Uint8Array(32),
      op: "genesis",
      signerUserId: alice.authRes.userId,
      signerDeviceId: alice.authRes.deviceId,
      signerListVersion: 1,
      members: [
        { userId: alice.authRes.userId, role: "admin", mik: alice.account.mikPublic, serverDomain: DOMAIN_A },
        { userId: bob.authRes.userId, role: "member", mik: bob.account.mikPublic, serverDomain: DOMAIN_B },
      ],
    });
    const genesisSig = await alice.phone.hardwareKeys.sign(DSK_ALIAS, membershipSigMessage(genesisBody));

    await alice.fedClient.syncFederatedGroup({
      groupId,
      members: [
        { userId: alice.authRes.userId, serverDomain: DOMAIN_A, role: "admin", active: true },
        { userId: bob.authRes.userId, serverDomain: DOMAIN_B, role: "member", active: true },
      ],
      ops: [
        {
          epoch: 1,
          bodyBase64: bytesToBase64(genesisBody),
          signatureBase64: bytesToBase64(genesisSig),
          signerUserId: alice.authRes.userId,
          signerDeviceId: alice.authRes.deviceId,
          createdAt: new Date().toISOString(),
        },
      ],
    });

    const aliceGroupsApi = new GroupsApi(alice.api);
    const bobGroupsApi = new GroupsApi(bob.api);

    // Home server A: homeServerDomain is null (group is local-home), remote Bob carries DOMAIN_B
    const alicePage = await aliceGroupsApi.listMine();
    const aliceSummary = alicePage.items.find((g) => g.id === groupId);
    expect(aliceSummary).toBeTruthy();
    expect(aliceSummary!.homeServerDomain ?? null).toBeNull();
    expect(aliceSummary!.memberCount).toBe(2);

    const aliceMembers = await aliceGroupsApi.listMembers(groupId);
    expect(aliceMembers.find((m) => m.userId === alice.authRes.userId)?.serverDomain ?? null).toBeNull();
    expect(aliceMembers.find((m) => m.userId === bob.authRes.userId)?.serverDomain).toBe(DOMAIN_B);

    // Remote peer server B: homeServerDomain is DOMAIN_A, remote Alice carries DOMAIN_A, local Bob is null
    const bobPage = await bobGroupsApi.listMine();
    const bobSummary = bobPage.items.find((g) => g.id === groupId);
    expect(bobSummary).toBeTruthy();
    expect(bobSummary!.homeServerDomain).toBe(DOMAIN_A);
    expect(bobSummary!.memberCount).toBe(2);

    const bobMembers = await bobGroupsApi.listMembers(groupId);
    expect(bobMembers.find((m) => m.userId === bob.authRes.userId)?.serverDomain ?? null).toBeNull();
    expect(bobMembers.find((m) => m.userId === alice.authRes.userId)?.serverDomain).toBe(DOMAIN_A);

    // Verify real GroupSyncService populates local stores on both sides
    const noopKeys = {
      distributeOwnKey: async () => undefined,
      rotateOwnSenderKey: async () => undefined,
      shareOwnKeyWithUser: async () => undefined,
      requestCatchUp: async () => undefined,
    };
    const aliceStore = new MemoryGroupStore();
    const aliceSync = new GroupSyncService({
      groupsApi: aliceGroupsApi,
      groupStore: aliceStore,
      senderKeys: noopKeys,
      localUserId: () => alice.authRes.userId,
      federationClient: alice.fedClient,
    });
    await aliceSync.syncAll();
    expect((await aliceStore.getGroup(groupId))?.homeServerDomain ?? null).toBeNull();
    const aliceSyncedMembers = await aliceStore.listMembers(groupId, true);
    expect(aliceSyncedMembers.find((m) => m.userId === bob.authRes.userId)?.serverDomain).toBe(DOMAIN_B);
    expect(aliceSyncedMembers.find((m) => m.userId === alice.authRes.userId)?.serverDomain ?? null).toBeNull();

    const bobStore = new MemoryGroupStore();
    const bobSync = new GroupSyncService({
      groupsApi: bobGroupsApi,
      groupStore: bobStore,
      senderKeys: noopKeys,
      localUserId: () => bob.authRes.userId,
      federationClient: bob.fedClient,
    });
    await bobSync.syncAll();
    expect((await bobStore.getGroup(groupId))?.homeServerDomain).toBe(DOMAIN_A);
    const bobSyncedMembers = await bobStore.listMembers(groupId, true);
    expect(bobSyncedMembers.find((m) => m.userId === alice.authRes.userId)?.serverDomain).toBe(DOMAIN_A);
    expect(bobSyncedMembers.find((m) => m.userId === bob.authRes.userId)?.serverDomain ?? null).toBeNull();

    // Purely local group on Server A stays null everywhere
    const localGroupId = randomUUID();
    const localGenesis = encodeMembershipBody({
      groupId: localGroupId,
      epoch: 1,
      prevHash: new Uint8Array(32),
      op: "genesis",
      signerUserId: alice.authRes.userId,
      signerDeviceId: alice.authRes.deviceId,
      signerListVersion: 1,
      members: [
        { userId: alice.authRes.userId, role: "admin", mik: alice.account.mikPublic },
        { userId: alice2.authRes.userId, role: "member", mik: alice2.account.mikPublic },
      ],
    });
    const localSig = await alice.phone.hardwareKeys.sign(DSK_ALIAS, membershipSigMessage(localGenesis));
    const createdLocal = await aliceGroupsApi.create({
      memberUserIds: [alice2.authRes.userId],
      signedMembershipBase64: bytesToBase64(encodeSignedMembership(localGenesis, localSig)),
    });
    expect(createdLocal.homeServerDomain ?? null).toBeNull();
    expect(createdLocal.memberCount).toBe(2);
    const localMembers = await aliceGroupsApi.listMembers(localGroupId);
    expect(localMembers).toHaveLength(2);
    expect(localMembers.every((m) => (m.serverDomain ?? null) === null)).toBe(true);
  });

  it("5. rejects unauthorized/unlisted peers on S2S while keeping local Server A messaging unaffected", async () => {
    // Direct S2S call claiming to be an unlisted/revoked peer -> rejected immediately
    const rogueRes = await fetch(serverA!.origin + "/v1/s2s/users/" + alice.account.username, {
      method: "GET",
      headers: {
        "X-Gdot-Origin": "rogue-server.evil",
        "X-Gdot-Destination": DOMAIN_A,
        "X-Gdot-Timestamp": String(Date.now()),
        "X-Gdot-Nonce": randomUUID(),
        // negative-sig-test: rogue peer with random signature must be rejected with 401/403
        "X-Gdot-Signature": bytesToBase64(randomBytes(64)),
      },
    });
    expect([401, 403]).toContain(rogueRes.status);

    // Outbound lookup to an unlisted peer is rejected by Server A's allow-list
    await expect(
      alice.fedClient.lookupFederatedUser("mallory@unlisted.evil", DOMAIN_A),
    ).rejects.toThrow();

    // Local messaging on Server A (Alice -> Alice2) continues working normally
    const localSent = await alice.messagesApi.send({
      recipientUserId: alice2.authRes.userId,
      recipientDeviceId: alice2.authRes.deviceId,
      messageType: 3,
      ciphertextBase64: bytesToBase64(new TextEncoder().encode("local-still-works")),
    });
    expect(localSent.envelopeId).toBeTruthy();
    const pendingA2 = await alice2.messagesApi.getPending();
    expect(pendingA2.some((m) => m.id === localSent.envelopeId)).toBe(true);
  });

  it("6. SEC-01 Option 2: blocks Pending devices on /v1/federation/* and enforces per-(device, peer) fair-share 429 without tripping circuit breaker", async () => {
    // 6a. Link a real PENDING device onto Alice's account on Server A
    const pendingPhone = await newMikPhone();
    await alice.account.addPending(pendingPhone, alice.phone);
    const pendingAuth = await loginPhone(pendingPhone, serverA!.apiUrl);

    const authHeaders = (token: string | null) => ({
      Authorization: "Bearer " + (token ?? ""),
      "X-Gdot-Client": "0.4.0",
    });

    // Pending device can still read /v1/federation/status
    const statusRes = await fetch(serverA!.origin + "/v1/federation/status", {
      headers: authHeaders(pendingAuth.accessToken),
    });
    expect(statusRes.status).toBe(200);

    // Pending device is blocked with 403 DEVICE_PENDING on operational federation routes
    const lookupRes = await fetch(
      serverA!.origin + "/v1/federation/lookup?handle=" + encodeURIComponent(bob.account.username + "@" + DOMAIN_B),
      { headers: authHeaders(pendingAuth.accessToken) },
    );
    expect(lookupRes.status).toBe(403);
    expect(await lookupRes.text()).toContain("DEVICE_PENDING");

    // 6b. Per-(deviceId, destinationDomain) fair-share budget (default 15 lookups/min)
    const noisyUser = await makeAuthedContext(
      serverA!.apiUrl,
      await newMikPhone(),
      newMikAccount(serverA!.apiUrl),
    );
    const noisyToken = await noisyUser.authStore.getAccessToken();
    const lookupUrl =
      serverA!.origin + "/v1/federation/lookup?handle=" + encodeURIComponent(bob.account.username + "@" + DOMAIN_B);

    for (let i = 0; i < 15; i++) {
      const okRes = await fetch(lookupUrl, {
        headers: authHeaders(noisyToken),
      });
      expect(okRes.status).toBe(200);
    }

    // 16th lookup from noisyUser -> 429 with Retry-After and structured JSON error
    const throttledRes = await fetch(lookupUrl, {
      headers: authHeaders(noisyToken),
    });
    expect(throttledRes.status).toBe(429);
    const retryAfter = Number(throttledRes.headers.get("retry-after"));
    expect(Number.isFinite(retryAfter) && retryAfter >= 1).toBe(true);
    const throttledJson = (await throttledRes.json()) as {
      error: string;
      peer: string;
      retryAfterSeconds: number;
    };
    expect(throttledJson.error).toBe("FEDERATION_PEER_RATE_LIMITED");
    expect(throttledJson.peer).toBe(DOMAIN_B);
    expect(throttledJson.retryAfterSeconds).toBeGreaterThanOrEqual(1);

    // Another active user on Server A (alice2) is completely unaffected and circuit breaker is still closed
    const alice2Token = await alice2.authStore.getAccessToken();
    const unaffectedRes = await fetch(lookupUrl, {
      headers: authHeaders(alice2Token),
    });
    expect(unaffectedRes.status).toBe(200);
  });
});


describe("SEC-03 Live S2S header pre-validation + strict body cap (real Kestrel)", () => {
  let serverC: ApiInstance | null = null;
  const DOMAIN_C = "server-c-sec03.local";
  const PEER = "peer-sec03.local";
  const MAX = 4096;
  const peerSeed = randomBytes(32);
  const peerKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), peerSeed]),
    format: "der",
    type: "pkcs8",
  });

  function signedHeaders(method: string, pathAndQuery: string, body: Buffer): Record<string, string> {
    const ts = String(Date.now());
    const nonce = randomBytes(16).toString("base64url");
    const bodyHex = createHash("sha256").update(body).digest("hex");
    const canonical = ["gdot/s2s-req/v1", method.toUpperCase(), pathAndQuery, bodyHex, PEER, DOMAIN_C, ts, nonce].join("\n");
    return {
      "X-Gdot-Origin": PEER,
      "X-Gdot-Destination": DOMAIN_C,
      "X-Gdot-Timestamp": ts,
      "X-Gdot-Nonce": nonce,
      "X-Gdot-Signature": edSign(null, Buffer.from(canonical, "utf8"), peerKey).toString("base64"),
    };
  }

  beforeAll(async () => {
    const basePg = inject("pgConnectionString");
    expect(basePg).toBeTruthy();
    const dbC = "gdot_fed_sec03_" + randomBytes(4).toString("hex");
    createIsolatedDatabases([dbC]);
    serverC = await startApi({
      environment: "Testing",
      connectionString: withDatabase(basePg, dbC),
      env: {
        Jwt__SigningKey: randomBytes(32).toString("hex"),
        Kt__SigningKey: randomBytes(32).toString("base64"),
        Federation__Enabled: "true",
        Federation__ServerDomain: DOMAIN_C,
        Federation__SigningPrivateKeyBase64: randomBytes(32).toString("base64"),
        Federation__AllowPrivateAddresses: "true",
        Federation__OutboxPollIntervalMs: "60000",
        Federation__MaxS2SRequestBodyBytes: String(MAX),
        Federation__Peers__0__Domain: PEER,
        Federation__Peers__0__BaseUrl: "http://127.0.0.1:9",
        Federation__Peers__0__PublicKeyBase64: ed25519PublicKeyBase64(peerSeed),
        Federation__Peers__0__Enabled: "true",
      },
    });
  }, 180_000);

  afterAll(async () => {
    await serverC?.stop();
  });

  it("1. unauthenticated oversized POST /v1/s2s/messages with no headers is rejected with 401 INVALID_ORIGIN (header check fires first)", async () => {
    const res = await fetch(serverC!.origin + "/v1/s2s/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: Buffer.alloc(512 * 1024, 0x61),
    });
    expect(res.status).toBe(401);
    const json = (await res.json()) as { error?: string };
    expect(json.error).toBe("INVALID_ORIGIN");
  });

  it("2. allow-listed peer: oversized signed requests get 413 S2S_BODY_TOO_LARGE (Content-Length and chunked) while normal-sized signed requests still pass auth", async () => {
    const path = "/v1/s2s/messages";

    const big = Buffer.alloc(MAX * 4, 0x62);
    const bigRes = await fetch(serverC!.origin + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signedHeaders("POST", path, big) },
      body: big,
    });
    expect(bigRes.status).toBe(413);
    const bigJson = (await bigRes.json()) as { error?: string; maxBytes?: number };
    expect(bigJson.error).toBe("S2S_BODY_TOO_LARGE");
    expect(bigJson.maxBytes).toBe(MAX);

    // Chunked upload (no Content-Length) must hit the streaming cap too.
    const chunked = Buffer.alloc(MAX * 3, 0x63);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < chunked.length; i += 1024) controller.enqueue(chunked.subarray(i, i + 1024));
        controller.close();
      },
    });
    const chunkedRes = await fetch(serverC!.origin + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signedHeaders("POST", path, chunked) },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    expect(chunkedRes.status).toBe(413);
    expect(((await chunkedRes.json()) as { error?: string }).error).toBe("S2S_BODY_TOO_LARGE");

    // Normal-sized signed requests (under the cap) pass S2S auth and reach the controller.
    for (let i = 0; i < 3; i++) {
      const small = Buffer.from(JSON.stringify({ probe: randomUUID(), pad: "z".repeat(1024) }), "utf8");
      expect(small.length).toBeLessThan(MAX);
      const okRes = await fetch(serverC!.origin + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signedHeaders("POST", path, small) },
        body: small,
      });
      expect([401, 403, 413, 429]).not.toContain(okRes.status);
    }

    const userPath = "/v1/s2s/users/nobody" + randomBytes(3).toString("hex");
    const getRes = await fetch(serverC!.origin + userPath, {
      headers: signedHeaders("GET", userPath, Buffer.alloc(0)),
    });
    expect([401, 403, 413, 429]).not.toContain(getRes.status);
  });
});


describe("SEC-06 Live per-peer AllowedCidrs SSRF guard at connect time (real Kestrel)", () => {
  let serverE: ApiInstance | null = null; // target peer
  let serverBlocked: ApiInstance | null = null; // AllowedCidrs does NOT match loopback
  let serverAllowed: ApiInstance | null = null; // AllowedCidrs matches loopback
  const sfx = randomBytes(3).toString("hex");
  const DOMAIN_E = "server-e-sec06-" + sfx + ".local";
  const DOMAIN_BLOCKED = "server-blk-sec06-" + sfx + ".local";
  const DOMAIN_ALLOWED = "server-ok-sec06-" + sfx + ".local";
  let target: Awaited<ReturnType<typeof makeAuthedContext>>;
  let blockedUser: Awaited<ReturnType<typeof makeAuthedContext>>;
  let allowedUser: Awaited<ReturnType<typeof makeAuthedContext>>;

  beforeAll(async () => {
    const basePg = inject("pgConnectionString");
    expect(basePg).toBeTruthy();
    const dbs = ["e", "blk", "ok"].map((n) => "gdot_fed_sec06_" + n + "_" + sfx);
    createIsolatedDatabases(dbs);

    const [portE, portBlk, portOk] = await Promise.all([freePort(), freePort(), freePort()]);
    const seeds = { e: randomBytes(32), blk: randomBytes(32), ok: randomBytes(32) };
    const pub = {
      e: ed25519PublicKeyBase64(seeds.e),
      blk: ed25519PublicKeyBase64(seeds.blk),
      ok: ed25519PublicKeyBase64(seeds.ok),
    };
    const base = (domain: string, seed: Buffer) => ({
      Jwt__SigningKey: randomBytes(32).toString("hex"),
      Kt__SigningKey: randomBytes(32).toString("base64"),
      Federation__Enabled: "true",
      Federation__ServerDomain: domain,
      Federation__SigningPrivateKeyBase64: seed.toString("base64"),
      Federation__AllowPrivateAddresses: "true",
      Federation__OutboxPollIntervalMs: "60000",
    });

    [serverE, serverBlocked, serverAllowed] = await Promise.all([
      startApi({
        environment: "Testing",
        connectionString: withDatabase(basePg, dbs[0]),
        port: portE,
        env: {
          ...base(DOMAIN_E, seeds.e),
          Federation__Peers__0__Domain: DOMAIN_BLOCKED,
          Federation__Peers__0__BaseUrl: "http://127.0.0.1:" + portBlk,
          Federation__Peers__0__PublicKeyBase64: pub.blk,
          Federation__Peers__0__Enabled: "true",
          Federation__Peers__1__Domain: DOMAIN_ALLOWED,
          Federation__Peers__1__BaseUrl: "http://127.0.0.1:" + portOk,
          Federation__Peers__1__PublicKeyBase64: pub.ok,
          Federation__Peers__1__Enabled: "true",
        },
      }),
      startApi({
        environment: "Testing",
        connectionString: withDatabase(basePg, dbs[1]),
        port: portBlk,
        env: {
          ...base(DOMAIN_BLOCKED, seeds.blk),
          Federation__Peers__0__Domain: DOMAIN_E,
          Federation__Peers__0__BaseUrl: "http://127.0.0.1:" + portE,
          Federation__Peers__0__PublicKeyBase64: pub.e,
          Federation__Peers__0__Enabled: "true",
          Federation__Peers__0__AllowedCidrs__0: "10.255.0.0/16",
        },
      }),
      startApi({
        environment: "Testing",
        connectionString: withDatabase(basePg, dbs[2]),
        port: portOk,
        env: {
          ...base(DOMAIN_ALLOWED, seeds.ok),
          Federation__Peers__0__Domain: DOMAIN_E,
          Federation__Peers__0__BaseUrl: "http://127.0.0.1:" + portE,
          Federation__Peers__0__PublicKeyBase64: pub.e,
          Federation__Peers__0__Enabled: "true",
          Federation__Peers__0__AllowedCidrs__0: "127.0.0.1/32",
        },
      }),
    ]);

    target = await makeAuthedContext(serverE.apiUrl, await newMikPhone(), newMikAccount(serverE.apiUrl));
    blockedUser = await makeAuthedContext(serverBlocked.apiUrl, await newMikPhone(), newMikAccount(serverBlocked.apiUrl));
    allowedUser = await makeAuthedContext(serverAllowed.apiUrl, await newMikPhone(), newMikAccount(serverAllowed.apiUrl));
  }, 240_000);

  afterAll(async () => {
    await Promise.all([serverE?.stop(), serverBlocked?.stop(), serverAllowed?.stop()]);
  });

  const lookup = async (server: ApiInstance, ctx: Awaited<ReturnType<typeof makeAuthedContext>>) =>
    fetch(
      server.origin + "/v1/federation/lookup?handle=" + encodeURIComponent(target.account.username + "@" + DOMAIN_E),
      {
        headers: {
          Authorization: "Bearer " + ((await ctx.authStore.getAccessToken()) ?? ""),
          "X-Gdot-Client": "0.4.0",
        },
      },
    );

  it("1. non-matching AllowedCidrs (10.255.0.0/16) fails closed: outbound lookup to loopback peer is blocked by the SSRF guard", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await lookup(serverBlocked!, blockedUser);
      expect(res.status).not.toBe(200);
      expect([403, 502]).toContain(res.status);
      const json = (await res.json()) as { error?: string; detail?: string };
      expect(json.error).toBe("FEDERATED_LOOKUP_FAILED");
      expect(json.detail ?? "").toContain("AllowedCidrs");
    }
    // Policy block must not trip the peer circuit breaker (detail stays the SSRF reason, not "Circuit breaker is open").
    const again = (await (await lookup(serverBlocked!, blockedUser)).json()) as { detail?: string };
    expect(again.detail ?? "").not.toContain("Circuit breaker");
  });

  it("2. matching AllowedCidrs (127.0.0.1/32) connects to the loopback peer and the lookup succeeds (200)", async () => {
    const res = await lookup(serverAllowed!, allowedUser);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { userId?: string };
    expect(json.userId).toBe(target.authRes.userId);
  });
});
describe("PERF-02 Streaming federated attachment proxy & MaxAttachmentProxyBytes (real Kestrel)", () => {
  let serverHost: ApiInstance | null = null;
  let serverNormal: ApiInstance | null = null;
  let serverSmallCap: ApiInstance | null = null;
  const sfx = randomBytes(3).toString("hex");
  const DOMAIN_HOST = "server-host-perf02-" + sfx + ".local";
  const DOMAIN_NORMAL = "server-norm-perf02-" + sfx + ".local";
  const DOMAIN_SMALL = "server-small-perf02-" + sfx + ".local";
  let sender: Awaited<ReturnType<typeof makeAuthedContext>>;
  let normalReader: Awaited<ReturnType<typeof makeAuthedContext>>;
  let smallCapReader: Awaited<ReturnType<typeof makeAuthedContext>>;

  beforeAll(async () => {
    const basePg = inject("pgConnectionString");
    expect(basePg).toBeTruthy();
    const dbs = ["host", "norm", "small"].map((n) => "gdot_fed_perf02_" + n + "_" + sfx);
    createIsolatedDatabases(dbs);

    const [portHost, portNorm, portSmall] = await Promise.all([freePort(), freePort(), freePort()]);
    const seeds = { host: randomBytes(32), norm: randomBytes(32), small: randomBytes(32) };
    const pub = {
      host: ed25519PublicKeyBase64(seeds.host),
      norm: ed25519PublicKeyBase64(seeds.norm),
      small: ed25519PublicKeyBase64(seeds.small),
    };
    const base = (domain: string, seed: Buffer) => ({
      Jwt__SigningKey: randomBytes(32).toString("hex"),
      Kt__SigningKey: randomBytes(32).toString("base64"),
      Federation__Enabled: "true",
      Federation__ServerDomain: domain,
      Federation__SigningPrivateKeyBase64: seed.toString("base64"),
      Federation__AllowPrivateAddresses: "true",
      Federation__OutboxPollIntervalMs: "60000",
    });

    [serverHost, serverNormal, serverSmallCap] = await Promise.all([
      startApi({
        environment: "Testing",
        connectionString: withDatabase(basePg, dbs[0]),
        port: portHost,
        env: {
          ...base(DOMAIN_HOST, seeds.host),
          Federation__Peers__0__Domain: DOMAIN_NORMAL,
          Federation__Peers__0__BaseUrl: "http://127.0.0.1:" + portNorm,
          Federation__Peers__0__PublicKeyBase64: pub.norm,
          Federation__Peers__0__Enabled: "true",
          Federation__Peers__1__Domain: DOMAIN_SMALL,
          Federation__Peers__1__BaseUrl: "http://127.0.0.1:" + portSmall,
          Federation__Peers__1__PublicKeyBase64: pub.small,
          Federation__Peers__1__Enabled: "true",
        },
      }),
      startApi({
        environment: "Testing",
        connectionString: withDatabase(basePg, dbs[1]),
        port: portNorm,
        env: {
          ...base(DOMAIN_NORMAL, seeds.norm),
          Federation__Peers__0__Domain: DOMAIN_HOST,
          Federation__Peers__0__BaseUrl: "http://127.0.0.1:" + portHost,
          Federation__Peers__0__PublicKeyBase64: pub.host,
          Federation__Peers__0__Enabled: "true",
        },
      }),
      startApi({
        environment: "Testing",
        connectionString: withDatabase(basePg, dbs[2]),
        port: portSmall,
        env: {
          ...base(DOMAIN_SMALL, seeds.small),
          Federation__MaxAttachmentProxyBytes: "2048",
          Federation__Peers__0__Domain: DOMAIN_HOST,
          Federation__Peers__0__BaseUrl: "http://127.0.0.1:" + portHost,
          Federation__Peers__0__PublicKeyBase64: pub.host,
          Federation__Peers__0__Enabled: "true",
        },
      }),
    ]);

    sender = await makeAuthedContext(serverHost.apiUrl, await newMikPhone(), newMikAccount(serverHost.apiUrl));
    normalReader = await makeAuthedContext(serverNormal.apiUrl, await newMikPhone(), newMikAccount(serverNormal.apiUrl));
    smallCapReader = await makeAuthedContext(serverSmallCap.apiUrl, await newMikPhone(), newMikAccount(serverSmallCap.apiUrl));
  }, 240_000);

  afterAll(async () => {
    await Promise.all([serverHost?.stop(), serverNormal?.stop(), serverSmallCap?.stop()]);
  });

  const uploadFederatedAttachment = async (plainSize: number) => {
    const plainBytes = randomBytes(plainSize);
    const created = await sender.api.postPriority<{
      attachmentId: string;
      federationDownloadToken?: string;
    }>("/attachments", {
      recipientUserId: normalReader.authRes.userId,
      sizeBytes: plainBytes.length,
      federated: true,
    }, downloadTokenHashHeader());
    expect(created.attachmentId).toBeTruthy();
    expect(created.federationDownloadToken).toBeTruthy();

    const encryptedChunk = new Uint8Array(plainBytes.length + 16);
    encryptedChunk.set(plainBytes, 0);
    encryptedChunk.set(randomBytes(16), plainBytes.length);

    const senderToken = await sender.authStore.getAccessToken();
    const putRes = await fetch(
      serverHost!.apiUrl + "/attachments/" + created.attachmentId + "/chunks/0",
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + (senderToken ?? ""),
          "X-Gdot-Client": "0.4.0",
          "Content-Type": "application/octet-stream",
        },
        body: encryptedChunk,
      },
    );
    expect(putRes.status).toBe(204);
    await sender.api.post("/attachments/" + created.attachmentId + "/complete", {});

    return {
      attachmentId: created.attachmentId,
      downloadToken: created.federationDownloadToken!,
      encryptedChunk,
    };
  };

  it("1. streams federated attachment through home server with Content-Length and exact bytes when under MaxAttachmentProxyBytes", async () => {
    const { attachmentId, downloadToken, encryptedChunk } = await uploadFederatedAttachment(8192);
    const readerToken = await normalReader.authStore.getAccessToken();
    const res = await fetch(
      serverNormal!.origin + "/v1/federation/attachments/" + encodeURIComponent(DOMAIN_HOST) + "/" + attachmentId,
      {
        headers: {
          Authorization: "Bearer " + (readerToken ?? ""),
          "X-Gdot-Client": "0.4.0",
          "X-Gdot-Download-Token": downloadToken,
        },
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(encryptedChunk.byteLength));
    expect(res.headers.get("x-gdot-chunk-count")).toBe("1");
    const body = new Uint8Array(await res.arrayBuffer());
    expect(Buffer.from(body).equals(Buffer.from(encryptedChunk))).toBe(true);
  });

  it("2. rejects federated attachment exceeding Federation__MaxAttachmentProxyBytes (2048) with HTTP 413", async () => {
    const { attachmentId, downloadToken } = await uploadFederatedAttachment(8192);
    const readerToken = await smallCapReader.authStore.getAccessToken();
    const res = await fetch(
      serverSmallCap!.origin + "/v1/federation/attachments/" + encodeURIComponent(DOMAIN_HOST) + "/" + attachmentId,
      {
        headers: {
          Authorization: "Bearer " + (readerToken ?? ""),
          "X-Gdot-Client": "0.4.0",
          "X-Gdot-Download-Token": downloadToken,
        },
      },
    );
    expect(res.status).toBe(413);
    const json = (await res.json()) as { error?: string };
    expect(json.error ?? "").toContain("2048");
  });
});

describe("PERF-03 Fair outbox claiming, lease/completion columns & retention purge (real Kestrel)", () => {
  let serverA: ApiInstance | null = null;
  let serverB: ApiInstance | null = null;
  const sfx = randomBytes(3).toString("hex");
  const DOMAIN_A = "server-a-perf03-" + sfx + ".local";
  const DOMAIN_B = "server-b-perf03-" + sfx + ".local";
  const dbs = ["a", "b"].map((n) => "gdot_fed_perf03_" + n + "_" + sfx);
  let pgContainer = "";
  let bob: Awaited<ReturnType<typeof makeAuthedContext>>;
  const oldIds = [randomUUID(), randomUUID(), randomUUID()];
  const recentId = randomUUID();
  const queuedId = randomUUID();
  const queuedKey = "perf03-e2e-" + randomUUID().replace(/-/g, "");
  const queuedCiphertext = randomBytes(48).toString("base64");

  const psqlA = (sql: string): string =>
    execFileSync(
      "docker",
      ["exec", "-i", pgContainer, "psql", "-U", "gdot", "-d", dbs[0], "-At", "-v", "ON_ERROR_STOP=1", "-c", sql],
      { encoding: "utf8" },
    ).trim();

  beforeAll(async () => {
    const basePg = inject("pgConnectionString");
    expect(basePg).toBeTruthy();
    createIsolatedDatabases(dbs);
    pgContainer = execFileSync("docker", ["ps", "-q", "--filter", "label=gdot-server-e2e=1"], { encoding: "utf8" })
      .trim()
      .split("\n")[0];

    const [portA, portB] = await Promise.all([freePort(), freePort()]);
    const seedA = randomBytes(32);
    const seedB = randomBytes(32);
    const base = (domain: string, seed: Buffer) => ({
      Jwt__SigningKey: randomBytes(32).toString("hex"),
      Kt__SigningKey: randomBytes(32).toString("base64"),
      Federation__Enabled: "true",
      Federation__ServerDomain: domain,
      Federation__SigningPrivateKeyBase64: seed.toString("base64"),
      Federation__AllowPrivateAddresses: "true",
    });
    const envA = {
      ...base(DOMAIN_A, seedA),
      Federation__OutboxPollIntervalMs: "300",
      Federation__OutboxRetentionDays: "1",
      Federation__OutboxPurgeIntervalMinutes: "1",
      Federation__OutboxPurgeBatchSize: "2",
      Federation__Peers__0__Domain: DOMAIN_B,
      Federation__Peers__0__BaseUrl: "http://127.0.0.1:" + portB,
      Federation__Peers__0__PublicKeyBase64: ed25519PublicKeyBase64(seedB),
      Federation__Peers__0__Enabled: "true",
    };

    // First boot of A only applies migrations (creates federated_outbox with the PERF-03 columns).
    const firstA = await startApi({
      environment: "Testing",
      connectionString: withDatabase(basePg, dbs[0]),
      port: portA,
      env: envA,
    });
    // Wait until the migration that adds the PERF-03 columns is visible before stopping.
    const migrated = () =>
      psqlA(
        "SELECT count(*) FROM information_schema.columns WHERE table_name = 'federated_outbox' AND column_name IN ('LockedUntil','CompletedAt')",
      ) === "2";
    for (let i = 0; i < 120 && !migrated(); i++) await new Promise((r) => setTimeout(r, 250));
    expect(migrated()).toBe(true);
    await firstA.stop();

    serverB = await startApi({
      environment: "Testing",
      connectionString: withDatabase(basePg, dbs[1]),
      port: portB,
      env: {
        ...base(DOMAIN_B, seedB),
        Federation__OutboxPollIntervalMs: "60000",
        Federation__Peers__0__Domain: DOMAIN_A,
        Federation__Peers__0__BaseUrl: "http://127.0.0.1:" + portA,
        Federation__Peers__0__PublicKeyBase64: ed25519PublicKeyBase64(seedA),
        Federation__Peers__0__Enabled: "true",
      },
    });
    bob = await makeAuthedContext(serverB.apiUrl, await newMikPhone(), newMikAccount(serverB.apiUrl));

    // Seed A's outbox while A is down: 3 old completed rows (one legacy NULL CompletedAt),
    // 1 recent delivered row, and 1 real queued message for Bob on B.
    const ins = (id: string, key: string, status: string, completedAt: string, created: string, payload: string) =>
      "INSERT INTO federated_outbox (\"Id\",\"IdempotencyKey\",\"TargetServerDomain\",\"EndpointPath\",\"PayloadJson\",\"AttemptCount\",\"NextAttemptAt\",\"Status\",\"CreatedAt\",\"ExpiresAt\",\"CompletedAt\") VALUES ('" +
      id + "','" + key + "','" + DOMAIN_B + "','/v1/s2s/messages','" + payload + "',1," + created + ",'" + status + "'," + created + ",now() + interval '3 days'," + completedAt + ");";
    const oldTs = "now() - interval '10 days'";
    const payload = JSON.stringify({
      idempotencyKey: queuedKey,
      originServerDomain: DOMAIN_A,
      recipientUserId: bob.authRes.userId,
      recipientDeviceId: bob.authRes.deviceId,
      messageType: 3,
      ciphertextBase64: queuedCiphertext,
      sealed: false,
    });
    psqlA(
      ins(oldIds[0], "old-a-" + sfx, "delivered", oldTs, oldTs, "{}") +
        ins(oldIds[1], "old-b-" + sfx, "dead_letter", oldTs, oldTs, "{}") +
        ins(oldIds[2], "old-c-" + sfx, "delivered", "NULL", oldTs, "{}") +
        ins(recentId, "recent-" + sfx, "delivered", "now() - interval '1 hour'", oldTs, "{}") +
        ins(queuedId, queuedKey, "pending", "NULL", "now() - interval '1 second'", payload).replace(",1,now() - interval '1 second'", ",0,now() - interval '1 second'"),
    );
    expect(psqlA("SELECT count(*) FROM federated_outbox")).toBe("5");

    serverA = await startApi({
      environment: "Testing",
      connectionString: withDatabase(basePg, dbs[0]),
      port: portA,
      env: envA,
    });
  }, 240_000);

  afterAll(async () => {
    await Promise.all([serverA?.stop(), serverB?.stop()]);
  });

  it("1. creates IX_federated_outbox_Status_CompletedAt and IX_federated_outbox_Status_LockedUntil on live Postgres", () => {
    const idx = psqlA("SELECT indexname FROM pg_indexes WHERE tablename = 'federated_outbox' ORDER BY indexname").split("\n");
    expect(idx).toContain("IX_federated_outbox_Status_CompletedAt");
    expect(idx).toContain("IX_federated_outbox_Status_LockedUntil");
  });

  it("2. worker delivers the queued row to the real peer (delivered, CompletedAt set, LockedUntil cleared) and boot purge removes old completed rows", async () => {
    const deadline = Date.now() + 30_000;
    let row = "";
    while (Date.now() < deadline) {
      row = psqlA(
        "SELECT \"Status\" || '|' || (\"CompletedAt\" IS NOT NULL) || '|' || (\"LockedUntil\" IS NULL) || '|' || \"AttemptCount\" FROM federated_outbox WHERE \"Id\" = '" + queuedId + "'",
      );
      if (row.startsWith("delivered") || row.startsWith("dead_letter")) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(row).toBe("delivered|true|true|1");

    const pending = await bob.messagesApi.getPending();
    expect(pending.some((m) => JSON.stringify(m).includes(queuedCiphertext))).toBe(true);

    expect(psqlA("SELECT count(*) FROM federated_outbox WHERE \"Id\" IN ('" + oldIds.join("','") + "')")).toBe("0");
    expect(psqlA("SELECT count(*) FROM federated_outbox WHERE \"Id\" = '" + recentId + "'")).toBe("1");
  });
});

describe("Round 3 / SEC-90 Option B: two-server GROUP_NOT_SYNCED retry + automatic signed re-sync", () => {
  let serverA: ApiInstance | null = null;
  let serverB: ApiInstance | null = null;
  let alice: Awaited<ReturnType<typeof makeAuthedContext>>;
  let bob: Awaited<ReturnType<typeof makeAuthedContext>>;
  let psqlA: (sql: string) => string;
  let psqlB: (sql: string) => string;

  const DOMAIN_A = "sec90-a.local";
  const DOMAIN_B = "sec90-b.local";

  beforeAll(async () => {
    const basePg = inject("pgConnectionString");
    expect(basePg).toBeTruthy();
    const cid = execFileSync("docker", ["ps", "-q", "--filter", "label=gdot-server-e2e=1"], {
      encoding: "utf8",
    }).trim().split("\n")[0];
    const sfx = randomBytes(4).toString("hex");
    const dbA = "gdot_sec90_a_" + sfx;
    const dbB = "gdot_sec90_b_" + sfx;
    createIsolatedDatabases([dbA, dbB]);
    const mkPsql = (db: string) => (sql: string) =>
      execFileSync("docker", ["exec", cid, "psql", "-U", "gdot", "-d", db, "-At", "-c", sql], { encoding: "utf8" }).trim();
    psqlA = mkPsql(dbA);
    psqlB = mkPsql(dbB);

    const portA = await freePort();
    const portB = await freePort();
    const seedA = randomBytes(32);
    const seedB = randomBytes(32);
    const envFor = (domain: string, seed: Buffer, peer: string, peerPort: number, peerSeed: Buffer, pollMs: string) => ({
      Jwt__SigningKey: randomBytes(32).toString("hex"),
      Kt__SigningKey: randomBytes(32).toString("base64"),
      Federation__Enabled: "true",
      Federation__ServerDomain: domain,
      Federation__SigningPrivateKeyBase64: seed.toString("base64"),
      Federation__AllowPrivateAddresses: "true",
      Federation__OutboxPollIntervalMs: pollMs,
      Federation__Peers__0__Domain: peer,
      Federation__Peers__0__BaseUrl: "http://127.0.0.1:" + peerPort,
      Federation__Peers__0__PublicKeyBase64: ed25519PublicKeyBase64(peerSeed),
      Federation__Peers__0__Enabled: "true",
    });

    serverA = await startApi({
      environment: "Testing",
      connectionString: withDatabase(basePg, dbA),
      port: portA,
      env: envFor(DOMAIN_A, seedA, DOMAIN_B, portB, seedB, "200"),
    });
    serverB = await startApi({
      environment: "Testing",
      connectionString: withDatabase(basePg, dbB),
      port: portB,
      env: envFor(DOMAIN_B, seedB, DOMAIN_A, portA, seedA, "60000"),
    });

    alice = await makeAuthedContext(serverA.apiUrl, await newMikPhone(), newMikAccount(serverA.apiUrl));
    bob = await makeAuthedContext(serverB.apiUrl, await newMikPhone(), newMikAccount(serverB.apiUrl));
    // Pre-fetch Bob via Server A so Server A caches Bob's verified device list for re-sync verification.
    // Device list is already cached from syncFederatedGroup below.
  }, 180_000);

  afterAll(async () => {
    await Promise.all([serverA?.stop(), serverB?.stop()]);
  });

  it("retries exact 403 GROUP_NOT_SYNCED, re-pushes signed group sync, and delivers once synced", async () => {
    const groupId = randomUUID();
    const genesisBody = encodeMembershipBody({
      groupId,
      epoch: 1,
      prevHash: new Uint8Array(32),
      op: "genesis",
      signerUserId: alice.authRes.userId,
      signerDeviceId: alice.authRes.deviceId,
      signerListVersion: 1,
      members: [
        { userId: alice.authRes.userId, role: "admin", mik: alice.account.mikPublic, serverDomain: DOMAIN_A },
        { userId: bob.authRes.userId, role: "member", mik: bob.account.mikPublic, serverDomain: DOMAIN_B },
      ],
    });
    const syncRes = await alice.fedClient.syncFederatedGroup({
      groupId,
      encryptedMetadataBase64: null,
      members: [
        { userId: alice.authRes.userId, serverDomain: DOMAIN_A, role: "admin", active: true },
        { userId: bob.authRes.userId, serverDomain: DOMAIN_B, role: "member", active: true },
      ],
      ops: [
        {
          epoch: 1,
          bodyBase64: bytesToBase64(genesisBody),
          signatureBase64: bytesToBase64(await alice.phone.hardwareKeys.sign(DSK_ALIAS, membershipSigMessage(genesisBody))),
          signerUserId: alice.authRes.userId,
          signerDeviceId: alice.authRes.deviceId,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    expect(syncRes.peerResults).toEqual([{ serverDomain: DOMAIN_B, synced: true, error: null }]);

    // Simulate Server B having the route anchored but missing the local ChatGroup + ops/members
    // (the exact state that returns HTTP 403 GROUP_NOT_SYNCED on DeliverGroupMessagesCoreAsync).
    psqlB(
      "DELETE FROM group_members WHERE \"GroupId\" = '" + groupId + "';" +
        "ALTER TABLE group_membership_ops DISABLE TRIGGER group_membership_ops_append_only;" +
        "DELETE FROM group_membership_ops WHERE \"GroupId\" = '" + groupId + "';" +
        "ALTER TABLE group_membership_ops ENABLE TRIGGER group_membership_ops_append_only;" +
        "DELETE FROM chat_groups WHERE \"Id\" = '" + groupId + "';",
    );
    expect(psqlB("SELECT count(*) FROM chat_groups WHERE \"Id\" = '" + groupId + "'")).toBe("0");

    // 1. Alice sends group message before Server B has the sync -> Server B returns 403 GROUP_NOT_SYNCED,
    //    Server A MUST keep the outbox item pending (NOT dead_letter).
    const payload = bytesToBase64(new TextEncoder().encode("sec90-before-sync-ciphertext"));
    const sendRes = await alice.fedClient.sendFederatedGroupMessage(groupId, [
      {
        recipientServerDomain: DOMAIN_B,
        recipientUserId: bob.authRes.userId,
        recipientDeviceId: bob.authRes.deviceId,
        messageType: 4,
        ciphertextBase64: payload,
        sealed: false,
        clientMessageId: "sec90-msg-" + randomUUID(),
      },
    ]);
    expect(sendRes.deliveries).toHaveLength(1);
    expect(sendRes.deliveries[0].status).toBe("pending");
    const outboxId = sendRes.deliveries[0].outboxId;
    expect(psqlA("SELECT \"LastError\" FROM federated_outbox WHERE \"Id\" = '" + outboxId + "'")).toBe("GROUP_NOT_SYNCED");

    // 2. Deterministically advance both retries past backoff (no flaky 5s/10s sleeps):
    //    First worker poll hits 403 GROUP_NOT_SYNCED and automatically pushes the signed /sync to Server B.
    psqlA("UPDATE federated_outbox SET \"NextAttemptAt\" = now() - interval '1 second' WHERE \"Id\" = '" + outboxId + "'");
    const syncDeadline = Date.now() + 20_000;
    while (Date.now() < syncDeadline) {
      if (psqlB("SELECT count(*) FROM chat_groups WHERE \"Id\" = '" + groupId + "'") === "1") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(psqlB("SELECT count(*) FROM chat_groups WHERE \"Id\" = '" + groupId + "'")).toBe("1");
    expect(psqlB("SELECT count(*) FROM group_membership_ops WHERE \"GroupId\" = '" + groupId + "'")).toBe("1");

    // 3. Trigger the post-sync retry immediately -> delivered to Bob!
    psqlA("UPDATE federated_outbox SET \"NextAttemptAt\" = now() - interval '1 second' WHERE \"Id\" = '" + outboxId + "'");
    const deliverDeadline = Date.now() + 20_000;
    let status = "";
    while (Date.now() < deliverDeadline) {
      status = psqlA("SELECT \"Status\" FROM federated_outbox WHERE \"Id\" = '" + outboxId + "'");
      if (status === "delivered" || status === "dead_letter") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(status).toBe("delivered");

    const bobPending = await bob.messagesApi.getPending();
    const env = bobPending.find((e) => e.groupId === groupId);
    expect(env).toBeTruthy();
    expect(env!.ciphertextBase64).toBe(payload);
    await bob.messagesApi.ack(env!.id);
  }, 120_000);
});
