/**
 * Phase 3 round 4 — GET /v1/server/info, version gate, and format-2 backup server binding
 * against the real .NET API + Postgres (server E2E).
 */
import { describe, expect, it } from "vitest";

import { BackupError } from "@/lib/backup/backup-crypto";
import { BackupFileReader, BackupFileWriter } from "@/lib/backup/backup-format";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { concatBytes } from "@/lib/identity/bytes";
import { fetchServerInfo } from "@/lib/servers/server-info";

const API_BASE = (process.env.EXPO_PUBLIC_API_URL || "http://127.0.0.1:5066/v1").replace(/\/v1\/?$/, "");

describe("Round 4 server info & server-bound backups (server E2E)", () => {
  it("GET /v1/server/info returns valid ServerInfo with stable serverId and enforces version gate", async () => {
    const info1 = await fetchServerInfo(API_BASE, (url) =>
      fetch(url, { headers: { "X-Gdot-Client": "0.3.0" } }),
    );
    const info2 = await fetchServerInfo(API_BASE, (url) =>
      fetch(url, { headers: { "X-Gdot-Client": "0.3.0" } }),
    );

    expect(info1.serverId).toBe(info2.serverId);
    expect(info1.serverId).toMatch(/^[0-9a-f-]{16,64}$/);
    expect(info1.minClientVersion).toBeTruthy();
    expect(info1.ktPublicKey).toBeTruthy();
    expect(Array.isArray(info1.pinRotations)).toBe(true);

    // Round 5: /v1/server/info is exempted from 426 so outdated clients can inspect the server and self-update,
    // while other /v1/* routes still enforce 426 Upgrade Required.
    const oldClientInfo = await fetchServerInfo(API_BASE, (url) =>
      fetch(url, { headers: { "X-Gdot-Client": "0.1.0" } }),
    );
    expect(oldClientInfo.serverId).toBe(info1.serverId);
    const gated = await fetch(`${API_BASE}/v1/kt/public-key`, { headers: { "X-Gdot-Client": "0.1.0" } });
    expect(gated.status).toBe(426);
  });

  it("format-2 backup binds to the real serverId and refuses restore on a different serverId", async () => {
    const info = await fetchServerInfo(API_BASE, (url) =>
      fetch(url, { headers: { "X-Gdot-Client": "0.3.0" } }),
    );

    const parts: Uint8Array[] = [];
    const pass = "round4 server binding test passphrase";
    const acct = "acct-" + crypto.randomUUID();
    const writer = await BackupFileWriter.create({
      sink: { write: async (b) => void parts.push(b.slice()) },
      passphrase: pass,
      accountId: acct,
      serverId: info.serverId,
      app: "0.3.0",
      now: Date.now(),
    });
    await writer.push({ k: "ext", t: 16, v: { acct, dev: "dev-1", at: 1, app: "0.3.0", srv: info.serverId } });
    await writer.finish({ messages: 0 });
    const bytes = concatBytes(...parts);

    // Same server succeeds
    const readerOk = await BackupFileReader.open(new MemoryRandomAccessFile(bytes), pass, {
      accountId: acct,
      server: { serverId: info.serverId, isDefault: true },
    });
    readerOk.close();

    // Different server refuses with WRONG_SERVER
    await expect(
      BackupFileReader.open(new MemoryRandomAccessFile(bytes), pass, {
        accountId: acct,
        server: { serverId: "99999999-9999-4999-8999-999999999999", isDefault: false },
      }),
    ).rejects.toMatchObject({ code: "WRONG_SERVER" } satisfies Partial<BackupError>);
  });
});
