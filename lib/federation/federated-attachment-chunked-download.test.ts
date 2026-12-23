/**
 * PERF-10 Option 2: federated attachment downloads fetch one encrypted chunk per request
 * (?chunk=0..N-1) with per-chunk bounded retry, so a transient drop on chunk k only re-fetches
 * chunk k. Every test builds its own isolated fixture data (random ids, random chunk bytes).
 */
import { describe, expect, it, vi } from "vitest";

import {
  FederationClient,
  FederatedAttachmentDownloadError,
  type FederationClientTransport,
  isTransientFederatedDownloadError,
} from "./federation-client";
import { MemoryFederatedServerTrustStore } from "./federated-trust-store";

const DOMAIN = "server-a.example";

function uuid(): string {
  return crypto.randomUUID();
}

function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.byteLength, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

function chunkIndexOf(path: string): number | null {
  const m = /[?&]chunk=(\d+)/.exec(path);
  return m ? Number.parseInt(m[1]!, 10) : null;
}

type Failure = { status: number | null; times: number; retryAfterSeconds?: number };

/** Fake home-server proxy: serves per-chunk bytes, records every requested path, injects failures per chunk. */
function makeServer(chunks: Uint8Array[], opts: { omitChunkCountHeader?: boolean } = {}) {
  const calls: string[] = [];
  const failures = new Map<number, Failure>();
  const transport: FederationClientTransport = {
    getJson: vi.fn(async () => {
      throw new Error("not used");
    }) as never,
    postJson: vi.fn(async () => {
      throw new Error("not used");
    }) as never,
    getBinary: vi.fn(async (path: string, headers: Record<string, string>) => {
      expect(headers["X-Gdot-Download-Token"]).toBeTruthy();
      calls.push(path);
      const idx = chunkIndexOf(path);
      if (idx === null) {
        // Legacy full-file request (must no longer be used by the client).
        return { bytes: concat(chunks), headers: { "x-gdot-chunk-count": String(chunks.length) } };
      }
      const f = failures.get(idx);
      if (f && f.times > 0) {
        f.times--;
        if (f.status === null) throw new TypeError("Network request failed");
        throw new FederatedAttachmentDownloadError(
          "Federated attachment download failed (HTTP " + f.status + ")",
          f.status,
          f.retryAfterSeconds,
        );
      }
      if (idx < 0 || idx >= chunks.length) {
        throw new FederatedAttachmentDownloadError("Federated attachment download failed (HTTP 400)", 400);
      }
      const h: Record<string, string> = {
        "x-gdot-chunk-size": "4194304",
        "x-gdot-plain-size": "12345",
      };
      if (!opts.omitChunkCountHeader) h["x-gdot-chunk-count"] = String(chunks.length);
      return { bytes: chunks[idx]!, headers: h };
    }),
  };
  const client = new FederationClient(transport, new MemoryFederatedServerTrustStore());
  return { client, calls, failures, requestedChunks: () => calls.map(chunkIndexOf) };
}

const noSleepRetry = () => {
  const delays: number[] = [];
  return {
    delays,
    retry: {
      baseDelayMs: 100,
      maxDelayMs: 1000,
      sleep: async (ms: number) => {
        delays.push(ms);
      },
    },
  };
};

describe("PERF-10 Option 2: per-chunk federated attachment download", () => {
  it("fetches ?chunk=0..N-1 in order and reassembles the exact full ciphertext", async () => {
    const chunks = [randomBytes(64), randomBytes(64), randomBytes(64), randomBytes(17)];
    const s = makeServer(chunks);
    const id = uuid();

    const res = await s.client.downloadFederatedAttachment({
      serverDomain: DOMAIN,
      attachmentId: id,
      downloadToken: "tok-" + uuid(),
    });

    expect(s.requestedChunks()).toEqual([0, 1, 2, 3]);
    for (const p of s.calls) {
      expect(p.startsWith("/federation/attachments/" + DOMAIN + "/" + id + "?chunk=")).toBe(true);
    }
    expect(res.bytes).toEqual(concat(chunks));
    expect(res.chunkCount).toBe(4);
    expect(res.chunkSize).toBe(4194304);
    expect(res.plainSize).toBe(12345);
  });

  it("discovers the chunk count from the pointer/metadata when the header is absent", async () => {
    const chunks = [randomBytes(32), randomBytes(32), randomBytes(5)];
    const s = makeServer(chunks, { omitChunkCountHeader: true });

    const res = await s.client.downloadFederatedAttachment({
      serverDomain: DOMAIN,
      attachmentId: uuid(),
      downloadToken: "tok",
      chunkCount: 3,
    });

    expect(s.requestedChunks()).toEqual([0, 1, 2]);
    expect(res.bytes).toEqual(concat(chunks));
    expect(res.chunkCount).toBe(3);
  });

  it("single-chunk attachments (chunkCount 1) make exactly one request and return the same bytes", async () => {
    const chunks = [randomBytes(40)];
    const s = makeServer(chunks);

    const res = await s.client.downloadFederatedAttachment({
      serverDomain: DOMAIN,
      attachmentId: uuid(),
      downloadToken: "tok",
    });

    expect(s.requestedChunks()).toEqual([0]);
    expect(res.bytes).toEqual(chunks[0]);
    expect(res.chunkCount).toBe(1);
  });

  it("explicit chunk parameter still fetches only that one chunk", async () => {
    const chunks = [randomBytes(10), randomBytes(11), randomBytes(12)];
    const s = makeServer(chunks);

    const res = await s.client.downloadFederatedAttachment({
      serverDomain: DOMAIN,
      attachmentId: uuid(),
      downloadToken: "tok",
      chunk: 2,
    });

    expect(s.requestedChunks()).toEqual([2]);
    expect(res.bytes).toEqual(chunks[2]);
  });

  it("transient failure on chunk k retries only chunk k (earlier chunks are not re-fetched)", async () => {
    const chunks = [randomBytes(20), randomBytes(20), randomBytes(20), randomBytes(20), randomBytes(9)];
    const s = makeServer(chunks);
    s.failures.set(3, { status: 503, times: 2 });
    s.failures.set(1, { status: null, times: 1 }); // network drop on chunk 1
    const r = noSleepRetry();

    const res = await s.client.downloadFederatedAttachment({
      serverDomain: DOMAIN,
      attachmentId: uuid(),
      downloadToken: "tok",
      retry: r.retry,
    });

    expect(s.requestedChunks()).toEqual([0, 1, 1, 2, 3, 3, 3, 4]);
    expect(res.bytes).toEqual(concat(chunks));
    // Exponential backoff: chunk 1 -> 100; chunk 3 -> 100, then 200.
    expect(r.delays).toEqual([100, 100, 200]);
  });

  it("429 is retried and honours Retry-After (capped at maxDelayMs)", async () => {
    const chunks = [randomBytes(8), randomBytes(8)];
    const s = makeServer(chunks);
    s.failures.set(1, { status: 429, times: 1, retryAfterSeconds: 30 });
    const r = noSleepRetry();

    const res = await s.client.downloadFederatedAttachment({
      serverDomain: DOMAIN,
      attachmentId: uuid(),
      downloadToken: "tok",
      retry: r.retry,
    });

    expect(s.requestedChunks()).toEqual([0, 1, 1]);
    expect(r.delays).toEqual([1000]);
    expect(res.bytes).toEqual(concat(chunks));
  });

  it.each([401, 403, 404, 413])("non-retryable HTTP %i fails fast without retries", async (status) => {
    const chunks = [randomBytes(8), randomBytes(8), randomBytes(8)];
    const s = makeServer(chunks);
    s.failures.set(1, { status, times: 10 });
    const r = noSleepRetry();

    await expect(
      s.client.downloadFederatedAttachment({
        serverDomain: DOMAIN,
        attachmentId: uuid(),
        downloadToken: "tok",
        retry: r.retry,
      }),
    ).rejects.toThrow(new RegExp("HTTP " + status));

    expect(s.requestedChunks()).toEqual([0, 1]);
    expect(r.delays).toEqual([]);
  });

  it("gives up after maxAttempts on a persistent transient failure and surfaces the last error", async () => {
    const chunks = [randomBytes(8), randomBytes(8)];
    const s = makeServer(chunks);
    s.failures.set(1, { status: 502, times: 100 });
    const r = noSleepRetry();

    await expect(
      s.client.downloadFederatedAttachment({
        serverDomain: DOMAIN,
        attachmentId: uuid(),
        downloadToken: "tok",
        retry: { ...r.retry, maxAttempts: 3 },
      }),
    ).rejects.toThrow(/HTTP 502/);

    expect(s.requestedChunks()).toEqual([0, 1, 1, 1]);
    expect(r.delays).toEqual([100, 200]);
  });

  it("classifies transient vs permanent errors, including legacy '(HTTP nnn)' messages", () => {
    expect(isTransientFederatedDownloadError(new TypeError("Network request failed"))).toBe(true);
    expect(isTransientFederatedDownloadError(new Error("Federated attachment download failed (HTTP 503)"))).toBe(true);
    expect(isTransientFederatedDownloadError(new Error("Federated attachment download failed (HTTP 429)"))).toBe(true);
    expect(isTransientFederatedDownloadError(new Error("Federated attachment download failed (HTTP 403)"))).toBe(false);
    expect(isTransientFederatedDownloadError(new FederatedAttachmentDownloadError("x", 404))).toBe(false);
    const abort = new Error("aborted");
    abort.name = "AbortError";
    expect(isTransientFederatedDownloadError(abort)).toBe(false);
  });
});
