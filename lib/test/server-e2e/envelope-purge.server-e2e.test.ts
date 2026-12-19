/**
 * PERF-01 end to end: real Kestrel + the throwaway server-e2e Postgres. Verifies that the
 * IX_message_envelopes_ExpiresAt B-tree index exists after migrations, and that a freshly booted
 * API (EnvelopePurgeWorker runs once at startup) purges expired envelopes in small SQL batches
 * while unexpired envelopes survive and are still delivered / acked over the HTTP API.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";

import { afterEach, describe, expect, inject, it } from "vitest";

import { sleep, startApi, type ApiInstance } from "@/lib/test/server-e2e/api-process";
import { createClientStack } from "@/lib/test/server-e2e/client-stack";

const running: ApiInstance[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((a) => a.stop()));
});

/** The server-e2e Postgres container (matched by label and the host port of the injected connection string). */
function pgContainer(): string {
  const cs = inject("pgConnectionString");
  const port = /Port=(\d+)/.exec(cs)?.[1];
  const ids = execFileSync("docker", ["ps", "-q", "--filter", "label=gdot-server-e2e=1"], { encoding: "utf8" })
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const id of ids) {
    const mapped = execFileSync("docker", ["port", id, "5432/tcp"], { encoding: "utf8" });
    if (port && mapped.includes(":" + port)) return id;
  }
  throw new Error("server-e2e postgres container not found");
}

function psql(container: string, sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", container, "psql", "-U", "gdot", "-d", "gdot_server_e2e", "-At", "-v", "ON_ERROR_STOP=1", "-c", sql],
    { encoding: "utf8" },
  ).trim();
}

function baseEnv(): Record<string, string> {
  return {
    Database__MigrateOnStartup: "false",
    Jwt__SigningKey: randomBytes(32).toString("hex"),
    Kt__SigningKey: randomBytes(32).toString("base64"),
    SealedSender__CertSigningKey: randomBytes(32).toString("base64"),
  };
}

describe("PERF-01 batched envelope purge (live Kestrel + Postgres)", () => {
  it("has the ExpiresAt B-tree index and the planner can use it for the purge predicate", () => {
    const c = pgContainer();
    const def = psql(c, "SELECT indexdef FROM pg_indexes WHERE tablename = 'message_envelopes' AND indexname = 'IX_message_envelopes_ExpiresAt'");
    expect(def).toMatch(/USING btree \("ExpiresAt"\)/);
    const plan = psql(
      c,
      "SET enable_seqscan = off; EXPLAIN SELECT \"Id\" FROM message_envelopes WHERE \"ExpiresAt\" < now() ORDER BY \"ExpiresAt\" LIMIT 1000",
    );
    expect(plan).toContain("IX_message_envelopes_ExpiresAt");
  });

  it("purges expired envelopes in batches on a live server and still delivers unexpired ones", async () => {
    const c = pgContainer();
    const alice = await createClientStack("perfa");
    const bob = await createClientStack("perfb");

    const expiredIds: string[] = Array.from({ length: 7 }, () => randomUUID());
    const liveId = randomUUID();
    const rows = [
      ...expiredIds.map((id, i) => "('" + id + "', now() - interval '8 days', now() - interval '" + (i + 1) + " minutes', 65536)"),
      "('" + liveId + "', now(), now() + interval '7 days', 64)",
    ].join(",");
    psql(
      c,
      'INSERT INTO message_envelopes ("Id","SenderDeviceId","RecipientDeviceId","MessageType","Sealed","Ciphertext","CreatedAt","ExpiresAt") ' +
        "SELECT v.id::uuid, '" + alice.deviceId + "'::uuid, '" + bob.deviceId + "'::uuid, 3, false, decode(repeat('ab', v.size), 'hex'), v.created, v.expires " +
        "FROM (VALUES " + rows + ") AS v(id, created, expires, size)",
    );
    const idList = [...expiredIds, liveId].map((i) => "'" + i + "'").join(",");
    expect(psql(c, 'SELECT count(*) FROM message_envelopes WHERE "Id" IN (' + idList + ")")).toBe("8");

    // Expired envelopes are never handed out, even before the purge runs.
    const before = await bob.messagesApi.getPending(100);
    expect(before.some((e) => expiredIds.includes(e.id))).toBe(false);
    expect(before.some((e) => e.id === liveId)).toBe(true);

    // A fresh server runs EnvelopePurgeWorker immediately; batch size 2 forces several DELETE batches.
    const purger = await startApi({
      environment: "Testing",
      connectionString: inject("pgConnectionString"),
      env: { ...baseEnv(), Relay__PurgeBatchSize: "2" },
    });
    running.push(purger);

    const expiredList = expiredIds.map((i) => "'" + i + "'").join(",");
    const until = Date.now() + 30_000;
    let left = "7";
    while (Date.now() < until) {
      left = psql(c, 'SELECT count(*) FROM message_envelopes WHERE "Id" IN (' + expiredList + ")");
      if (left === "0") break;
      await sleep(250);
    }
    expect(left).toBe("0");
    expect(psql(c, "SELECT count(*) FROM message_envelopes WHERE \"Id\" = '" + liveId + "'")).toBe("1");

    // Normal delivery still works end to end: pull, then ack removes it.
    const after = await bob.messagesApi.getPending(100);
    expect(after.some((e) => e.id === liveId)).toBe(true);
    await bob.messagesApi.ack(liveId);
    expect(psql(c, "SELECT count(*) FROM message_envelopes WHERE \"Id\" = '" + liveId + "'")).toBe("0");
  });
});
