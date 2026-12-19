import { afterEach, describe, expect, it, vi } from "vitest";
import type { IDatabase } from "@/lib/db/database-types";
import { MediaBlobCacheStore } from "@/lib/media/media-blob-cache";

type Row = Record<string, unknown>;

/** Minimal isolated in-memory stand-in for the media_blob_cache table. */
function fakeDb(): { db: IDatabase; rows: Map<string, Row> } {
  const rows = new Map<string, Row>();
  const db = {
    async run(sql: string, params: unknown[] = []) {
      if (sql.includes("INSERT INTO media_blob_cache")) {
        const [id, b64, created, expires, len] = params;
        rows.set(String(id), {
          client_message_id: id,
          ciphertext_b64: b64,
          created_at: created,
          expires_at: expires,
          byte_length: len,
        });
      } else if (sql.includes("DELETE")) {
        rows.delete(String(params[0]));
      }
      return { changes: 1, lastInsertRowId: 0 };
    },
    async getFirst(_sql: string, params: unknown[] = []) {
      return rows.get(String(params[0])) ?? null;
    },
  };
  return { db: db as unknown as IDatabase, rows };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MediaBlobCacheStore Base64 on Hermes (no Buffer)", () => {
  it("round-trips a multi-MB ciphertext with Buffer undefined", async () => {
    const NodeBuffer = globalThis.Buffer;
    const big = new Uint8Array(2 * 1024 * 1024 + 2);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 255;
    const id = "perf06-" + crypto.randomUUID();
    const { db, rows } = fakeDb();
    vi.stubGlobal("Buffer", undefined);
    const store = new MediaBlobCacheStore(db);
    expect(await store.put(id, big, 1000, { maxBytes: 8 * 1024 * 1024 })).toBe(
      "stored",
    );
    expect(rows.get(id)?.ciphertext_b64).toBe(
      NodeBuffer.from(big).toString("base64"),
    );
    const got = await store.get(id, 1001);
    expect(got?.byteLength).toBe(big.length);
    expect(
      NodeBuffer.compare(
        NodeBuffer.from(got!.ciphertext),
        NodeBuffer.from(big),
      ),
    ).toBe(0);
  });
});
