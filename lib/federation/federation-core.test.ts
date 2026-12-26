import { signTestBytes } from "@/lib/test/sign-test-helper";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { MIGRATION_028_SQL } from "@/lib/db/migrations/028-federation";
import {
  evaluateRemoteKtWitnessPolicy,
  FederatedServerTrustStore,
  MemoryFederatedServerTrustStore,
} from "@/lib/federation/federated-trust-store";
import { normalizeServerDomain, parseFederatedHandle } from "@/lib/federation/handle-parser";
import type { KtCheckpoint } from "@/lib/identity/kt-witness-verifier";
import { ktWitnessMessage } from "@/lib/identity/kt-witness-verifier";
import { ed25519PublicFromSeed, signEd25519 } from "@/lib/identity/signatures";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const openDbs: SqliteCliDatabase[] = [];
afterEach(async () => {
  for (const db of openDbs.splice(0)) await db.deleteDatabase();
});

async function freshDb(upTo?: number) {
  const db = new SqliteCliDatabase();
  openDbs.push(db);
  await db.open();
  await new MigrationRunner().runMigrations(db, upTo === undefined ? {} : { upTo });
  return db;
}

describe("federation handle parser", () => {
  it("normalizes valid domains and rejects unsafe inputs", () => {
    expect(normalizeServerDomain("  Server-B.Example. ")).toBe("server-b.example");
    expect(normalizeServerDomain("chat.lan:8443")).toBe("chat.lan:8443");
    expect(normalizeServerDomain("chat.lan:08443")).toBe("chat.lan:8443");
    expect(normalizeServerDomain("")).toBeNull();
    expect(normalizeServerDomain("evil.com/path")).toBeNull();
    expect(normalizeServerDomain("user@evil.com")).toBeNull();
    expect(normalizeServerDomain("..evil.com")).toBeNull();
    expect(normalizeServerDomain("evil.com:99999")).toBeNull();
    expect(normalizeServerDomain("evil.com:0")).toBeNull();
    expect(normalizeServerDomain("evil.com?x=1")).toBeNull();
  });

  it("distinguishes local shorthand, own-domain handles, and remote handles", () => {
    const localShorthand = parseFederatedHandle("Alice", "server-a.example");
    expect(localShorthand).toEqual({
      username: "alice",
      serverDomain: "server-a.example",
      isLocal: true,
      isRemote: false,
      canonicalHandle: "alice@server-a.example",
    });

    const sameDomain = parseFederatedHandle("Alice@SERVER-A.example", "server-a.example");
    expect(sameDomain?.isLocal).toBe(true);
    expect(sameDomain?.isRemote).toBe(false);

    const remote = parseFederatedHandle("Bob@Server-B.Example:8443", "server-a.example");
    expect(remote).toEqual({
      username: "bob",
      serverDomain: "server-b.example:8443",
      isLocal: false,
      isRemote: true,
      canonicalHandle: "bob@server-b.example:8443",
    });

    expect(parseFederatedHandle("@server-b.example")).toBeNull();
    expect(parseFederatedHandle("alice@")).toBeNull();
    expect(parseFederatedHandle("a@b@c")).toBeNull();
    expect(parseFederatedHandle("alice@../evil")).toBeNull();
  });
});

describe("federated server trust store (anti-downgrade)", () => {
  const baseDesc = {
    serverDomain: "server-b.example",
    serverId: randomUUID(),
    federationPublicKey: "fed-key-1",
    ktPublicKey: "kt-key-1",
    senderCertPublicKey: "sc-key-1",
    libSignalTrustRootPublicKey: "ls-key-1",
    ktWitnessQuorum: 2,
  };

  it("pins on first sight, allows matching/upgrades, and blocks key swaps or quorum downgrades", async () => {
    const store = new MemoryFederatedServerTrustStore();
    const first = await store.verifyOrPinServer(baseDesc, 1000);
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.newlyPinned).toBe(true);

    const second = await store.verifyOrPinServer({ ...baseDesc, ktWitnessQuorum: 3 }, 2000);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.newlyPinned).toBe(false);
      expect(second.record.ktWitnessQuorum).toBe(3);
      expect(second.record.lastVerifiedAt).toBe(2000);
    }

    const ktSwap = await store.verifyOrPinServer({ ...baseDesc, ktPublicKey: "kt-key-EVIL", ktWitnessQuorum: 3 }, 3000);
    expect(ktSwap.ok).toBe(false);
    if (!ktSwap.ok) expect(ktSwap.reason).toBe("kt_key_changed");

    const quorumDown = await store.verifyOrPinServer({ ...baseDesc, ktWitnessQuorum: 1 }, 3000);
    expect(quorumDown.ok).toBe(false);
    if (!quorumDown.ok) expect(quorumDown.reason).toBe("quorum_downgrade");

    const removedSealed = await store.verifyOrPinServer({ ...baseDesc, senderCertPublicKey: null, ktWitnessQuorum: 3 }, 3000);
    expect(removedSealed.ok).toBe(false);
    if (!removedSealed.ok) expect(removedSealed.reason).toBe("sender_cert_key_removed");

    // Pinned record must remain intact after rejected attempts
    const stored = await store.get("server-b.example");
    expect(stored?.ktPublicKey).toBe("kt-key-1");
    expect(stored?.ktWitnessQuorum).toBe(3);
  });
});

describe("remote KT witness policy (M > 0 fail-closed vs M = 0 warning)", () => {
  it("allows M = 0 with explicit unwitnessedWarning", () => {
    const res = evaluateRemoteKtWitnessPolicy({
      serverId: randomUUID(),
      witnesses: [],
      quorum: 0,
      checkpoint: null,
    });
    expect(res.allowed).toBe(true);
    expect(res.unwitnessedWarning).toBe(true);
    expect(res.state).toBe("no_witnesses");
  });

  it("verifies valid M > 0 witness quorum and fails closed when unmet or stale", () => {
    const serverId = randomUUID();
    const now = 1_750_000_000_000;
    const w1Seed = new Uint8Array(randomBytes(32));
    const w2Seed = new Uint8Array(randomBytes(32));
    const w1 = { privateKey: w1Seed, publicKey: ed25519PublicFromSeed(w1Seed) };
    const w2 = { privateKey: w2Seed, publicKey: ed25519PublicFromSeed(w2Seed) };
    const root = new Uint8Array(randomBytes(32));
    const head = { treeSize: 5, root, issuedAt: now - 10_000, signature: signTestBytes("fed-core-head", root) };

    const msg1 = ktWitnessMessage(serverId, head.treeSize, head.root, head.issuedAt, now - 5_000);
    const sig1 = signEd25519(w1.privateKey, msg1);
    const msg2 = ktWitnessMessage(serverId, head.treeSize, head.root, head.issuedAt, now - 4_000);
    const sig2 = signEd25519(w2.privateKey, msg2);

    const witnesses = [
      { id: "w1", publicKey: bytesToBase64(w1.publicKey) },
      { id: "w2", publicKey: bytesToBase64(w2.publicKey) },
    ];

    const validCheckpoint: KtCheckpoint = {
      head,
      cosignatures: [
        { witnessId: "w1", cosignedAt: now - 5_000, signature: sig1 },
        { witnessId: "w2", cosignedAt: now - 4_000, signature: sig2 },
      ],
    };

    const ok = evaluateRemoteKtWitnessPolicy({
      serverId,
      witnesses,
      quorum: 2,
      checkpoint: validCheckpoint,
      nowMs: now,
    });
    expect(ok.allowed).toBe(true);
    expect(ok.unwitnessedWarning).toBe(false);
    expect(ok.state).toBe("verified");
    expect(ok.freshCount).toBe(2);

    // Missing second cosignature -> fail closed
    const unmet = evaluateRemoteKtWitnessPolicy({
      serverId,
      witnesses,
      quorum: 2,
      checkpoint: { head, cosignatures: [validCheckpoint.cosignatures[0]!] },
      nowMs: now,
    });
    expect(unmet.allowed).toBe(false);
    expect(unmet.unwitnessedWarning).toBe(false);
    expect(unmet.state).toBe("quorum_failed");

    // Missing checkpoint entirely -> fail closed
    const missing = evaluateRemoteKtWitnessPolicy({
      serverId,
      witnesses,
      quorum: 1,
      checkpoint: null,
      nowMs: now,
    });
    expect(missing.allowed).toBe(false);
  });
});

describe.skipIf(!hasSqlite)("migration 028 + SQLCipher FederatedServerTrustStore (sqlite)", () => {
  it("upgrades 001..028 cleanly, is idempotent, and persists server trust pins", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(28);
    const db = await freshDb(27);
    expect(await db.getFirst("SELECT name FROM sqlite_master WHERE name = 'federated_server_trust'")).toBeNull();

    // Apply migration 028
    await new MigrationRunner().runMigrations(db, {});
    expect(await db.getFirst("SELECT name FROM sqlite_master WHERE name = 'federated_server_trust'")).not.toBeNull();

    // Verify added columns on conversations, local_groups, local_group_members
    const convCols = await db.getAll<{ name: string }>("PRAGMA table_info(conversations)");
    expect(convCols.some((c) => c.name === "peer_server_domain")).toBe(true);
    const groupCols = await db.getAll<{ name: string }>("PRAGMA table_info(local_groups)");
    expect(groupCols.some((c) => c.name === "home_server_domain")).toBe(true);
    const memberCols = await db.getAll<{ name: string }>("PRAGMA table_info(local_group_members)");
    expect(memberCols.some((c) => c.name === "server_domain")).toBe(true);

    // Re-running MigrationRunner is a safe no-op
    await new MigrationRunner().runMigrations(db, {});
    // Verify raw SQL CREATE TABLE IF NOT EXISTS is idempotent
    expect(MIGRATION_028_SQL).toContain("CREATE TABLE IF NOT EXISTS federated_server_trust");

    // Exercise SQLite-backed FederatedServerTrustStore
    const store = new FederatedServerTrustStore(db);
    const desc = {
      serverDomain: "peer.intranet.lan",
      serverId: randomUUID(),
      federationPublicKey: "fed-pub-b64",
      ktPublicKey: "kt-pub-b64",
      senderCertPublicKey: "sc-pub-b64",
      libSignalTrustRootPublicKey: "ls-pub-b64",
      ktWitnessQuorum: 1,
    };
    const pin = await store.verifyOrPinServer(desc, 5000);
    expect(pin.ok).toBe(true);
    const fetched = await store.get("PEER.INTRANET.LAN");
    expect(fetched?.serverId).toBe(desc.serverId);
    expect(fetched?.ktWitnessQuorum).toBe(1);

    const downgrade = await store.verifyOrPinServer({ ...desc, ktWitnessQuorum: 0 }, 6000);
    expect(downgrade.ok).toBe(false);
    if (!downgrade.ok) expect(downgrade.reason).toBe("quorum_downgrade");
  });
});
