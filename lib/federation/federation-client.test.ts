import { describe, expect, it, vi } from "vitest";

import {
  applyMembershipOp,
  decodeMembershipBody,
  emptyChain,
  encodeMembershipBody,
  GM_VERSION,
  GM_VERSION_2,
} from "@/lib/identity/group-membership";
import { MemoryFederatedServerTrustStore } from "./federated-trust-store";
import {
  FederationClient,
  type FederationClientTransport,
  FederationVerificationError,
} from "./federation-client";

const UUID_G = "11111111-1111-4111-8111-111111111111";
const UUID_A = "22222222-2222-4222-8222-222222222222";
const UUID_B = "33333333-3333-4333-8333-333333333333";
const UUID_C = "44444444-4444-4444-8444-444444444444";
const UUID_DEV = "55555555-5555-4555-8555-555555555555";

describe("GroupMembershipCodec v2 (federated serverDomain)", () => {
  it("keeps v1 wire format byte-for-byte unchanged when no serverDomain is present", () => {
    const mik = new Uint8Array(32).fill(7);
    const body = encodeMembershipBody({
      groupId: UUID_G,
      epoch: 1,
      prevHash: new Uint8Array(32),
      op: "genesis",
      signerUserId: UUID_A,
      signerDeviceId: UUID_DEV,
      signerListVersion: 1,
      members: [{ userId: UUID_A, role: "admin", mik }],
    });
    expect(body[0]).toBe(GM_VERSION);
    const decoded = decodeMembershipBody(body);
    expect(decoded.members?.[0].serverDomain).toBeUndefined();
  });

  it("encodes v2 with per-member serverDomain on genesis and add ops and replays chain", () => {
    const mikA = new Uint8Array(32).fill(1);
    const mikB = new Uint8Array(32).fill(2);
    const mikC = new Uint8Array(32).fill(3);

    const genesis = encodeMembershipBody({
      groupId: UUID_G,
      epoch: 1,
      prevHash: new Uint8Array(32),
      op: "genesis",
      signerUserId: UUID_A,
      signerDeviceId: UUID_DEV,
      signerListVersion: 1,
      members: [
        { userId: UUID_A, role: "admin", mik: mikA, serverDomain: "server-a.example" },
        { userId: UUID_B, role: "member", mik: mikB, serverDomain: "SERVER-B.EXAMPLE" },
      ],
    });
    expect(genesis[0]).toBe(GM_VERSION_2);
    const decGen = decodeMembershipBody(genesis);
    expect(decGen.members?.find((m) => m.userId === UUID_A)?.serverDomain).toBe("server-a.example");
    expect(decGen.members?.find((m) => m.userId === UUID_B)?.serverDomain).toBe("server-b.example");

    const state1 = applyMembershipOp(emptyChain(), decGen, genesis);
    expect(state1.members.find((m) => m.userId === UUID_B)?.serverDomain).toBe("server-b.example");

    const add = encodeMembershipBody({
      groupId: UUID_G,
      epoch: 2,
      prevHash: state1.lastHash,
      op: "add",
      signerUserId: UUID_A,
      signerDeviceId: UUID_DEV,
      signerListVersion: 1,
      subjectUserId: UUID_C,
      subjectMik: mikC,
      subjectServerDomain: "server-c.example",
    });
    expect(add[0]).toBe(GM_VERSION_2);
    const decAdd = decodeMembershipBody(add);
    expect(decAdd.subjectServerDomain).toBe("server-c.example");

    const state2 = applyMembershipOp(state1, decAdd, add);
    expect(state2.members.find((m) => m.userId === UUID_C)?.serverDomain).toBe("server-c.example");
  });
});

describe("FederationClient", () => {
  const makeLookupPayload = (overrides?: Partial<{ ktWitnessQuorum: number; fedKey: string }>) => ({
    userId: UUID_B,
    username: "bob",
    serverDomain: "server-b.example",
    serverId: "srv-b",
    latestDeviceList: null,
    ktInclusion: null,
    ktCheckpoint: null,
    serverInfo: {
      protocolVersion: 1,
      enabled: true,
      serverDomain: "server-b.example",
      serverId: "srv-b",
      federationPublicKey: overrides?.fedKey ?? "fed-pub-b",
      ktPublicKey: "kt-pub-b",
      senderCertPublicKey: "sc-pub-b",
      libSignalTrustRootPublicKey: null,
      ktWitnesses: [],
      ktWitnessQuorum: overrides?.ktWitnessQuorum ?? 0,
      caPins: [],
    },
  });

  it("pins remote server on first lookup with M=0 warning, and rejects key swap on second lookup", async () => {
    const trust = new MemoryFederatedServerTrustStore();
    let payload = makeLookupPayload({ ktWitnessQuorum: 0, fedKey: "fed-pub-b-1" });
    const transport: FederationClientTransport = {
      getJson: vi.fn(async () => payload as never),
      postJson: vi.fn(),
      getBinary: vi.fn(),
    };
    const client = new FederationClient(transport, trust);

    const first = await client.lookupFederatedUser("bob@server-b.example", "server-a.example", 1000);
    expect(first.newlyPinned).toBe(true);
    expect(first.ktPolicy.allowed).toBe(true);
    expect(first.ktPolicy.unwitnessedWarning).toBe(true);
    expect(first.canonicalHandle).toBe("bob@server-b.example");

    payload = makeLookupPayload({ ktWitnessQuorum: 0, fedKey: "EVIL-KEY" });
    await expect(
      client.lookupFederatedUser("bob@server-b.example", "server-a.example", 2000),
    ).rejects.toThrow(FederationVerificationError);
  });

  it("fails closed when remote server requires M > 0 witnesses but provides no checkpoint", async () => {
    const trust = new MemoryFederatedServerTrustStore();
    const transport: FederationClientTransport = {
      getJson: vi.fn(async () => makeLookupPayload({ ktWitnessQuorum: 2 }) as never),
      postJson: vi.fn(),
      getBinary: vi.fn(),
    };
    const client = new FederationClient(transport, trust);

    await expect(
      client.lookupFederatedUser("bob@server-b.example", "server-a.example", 1000),
    ).rejects.toMatchObject({ code: "KT_WITNESS_QUORUM_FAILED" });
  });

  it("downloads federated attachment with X-Gdot-Download-Token and syncs/sends federated group messages", async () => {
    const trust = new MemoryFederatedServerTrustStore();
    const expectedBytes = new Uint8Array([1, 2, 3, 4]);
    const transport: FederationClientTransport = {
      getJson: vi.fn(async (path: string) => {
        if (path.includes("/groups/")) {
          return { groupId: UUID_G, homeServerDomain: "server-a.example", members: [], ops: [] } as never;
        }
        return { enabled: true, serverDomain: "server-a.example", peers: ["server-b.example"] } as never;
      }),
      postJson: vi.fn(async (path: string) => {
        if (path === "/federation/groups") {
          return {
            groupId: UUID_G,
            homeServerDomain: "server-a.example",
            peerResults: [{ serverDomain: "server-b.example", synced: true }],
          } as never;
        }
        return {
          groupId: UUID_G,
          deliveries: [{ targetServerDomain: "server-b.example", outboxId: "o1", idempotencyKey: "k1", status: "delivered", envelopeCount: 1 }],
        } as never;
      }),
      getBinary: vi.fn(async (_path, headers) => {
        expect(headers["X-Gdot-Download-Token"]).toBe("tok-abc");
        return {
          bytes: expectedBytes,
          headers: { "x-gdot-chunk-count": "1", "x-gdot-chunk-size": "65536", "x-gdot-plain-size": "4" },
        };
      }),
    };
    const client = new FederationClient(transport, trust);

    const status = await client.getFederationStatus();
    expect(status.enabled).toBe(true);

    const dl = await client.downloadFederatedAttachment({
      serverDomain: "server-b.example",
      attachmentId: UUID_G,
      downloadToken: "tok-abc",
    });
    expect(dl.bytes).toEqual(expectedBytes);
    expect(dl.chunkCount).toBe(1);

    const synced = await client.syncFederatedGroup({
      groupId: UUID_G,
      members: [{ userId: UUID_A, serverDomain: "server-a.example", role: "admin" }],
      ops: [],
    });
    expect(synced.peerResults[0].synced).toBe(true);

    const ops = await client.fetchFederatedGroupOps(UUID_G, "server-a.example");
    expect(ops.homeServerDomain).toBe("server-a.example");

    const sent = await client.sendFederatedGroupMessage(UUID_G, [
      {
        recipientServerDomain: "server-b.example",
        recipientUserId: UUID_B,
        recipientDeviceId: UUID_DEV,
        messageType: 4,
        ciphertextBase64: "AQID",
      },
    ]);
    expect(sent.deliveries[0].status).toBe("delivered");
  });
});
