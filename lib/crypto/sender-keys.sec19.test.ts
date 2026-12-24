
import { gcm } from "@noble/ciphers/aes.js";
import { hmac } from "@noble/hashes/hmac.js";
import { describe, expect, it, vi } from "vitest";

import {
  advanceChainKey,
  createSendingSenderKeyState,
  decryptSenderKey,
  deriveMessageKeyForTests,
  encryptSenderKey,
  resolveMaxSkip,
  stateFromDistribution,
  toDistribution,
  SenderKeyError,
  DEFAULT_MAX_SKIP,
  MAX_HARD_SKIP,
  type SenderKeyCiphertextWire,
  type SenderKeyState,
} from "./sender-keys";
import { bytesToText, textToBytes } from "./encoding";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const isZero = (b: Uint8Array) => b.every((x) => x === 0);

/**
 * Record the contents of every buffer right BEFORE something zeroes it with
 * .fill(0) (our zeroize helper and @noble's internal clean()). Observation only.
 */
function watchWipes() {
  const wiped: string[] = [];
  const orig = Uint8Array.prototype.fill;
  const spy = vi.spyOn(Uint8Array.prototype, "fill").mockImplementation(function (
    this: Uint8Array,
    value: number,
    start?: number,
    end?: number,
  ) {
    if (value === 0) wiped.push(hex(this));
    return orig.call(this, value, start, end);
  });
  return { wiped, restore: () => spy.mockRestore() };
}

/** Independent reference ratchet (same HKDF-like construction), for expectations only. */
async function refChain(chain0: Uint8Array, steps: number): Promise<Uint8Array> {
  let ck: Uint8Array = new Uint8Array(chain0);
  for (let i = 0; i < steps; i++) {
    const prk = hmac((await import("@noble/hashes/sha2.js")).sha256, new Uint8Array(32), ck);
    ck = hmac((await import("@noble/hashes/sha2.js")).sha256, prk, textToBytes("gdot-sender-chain-v1"));
  }
  return ck;
}

async function freshPair() {
  const sending = await createSendingSenderKeyState();
  const receiving = stateFromDistribution(
    toDistribution(crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), sending),
  );
  return { sending, receiving };
}

async function sendN(state: SenderKeyState, n: number) {
  const wires: SenderKeyCiphertextWire[] = [];
  let s = state;
  for (let i = 0; i < n; i++) {
    const r = await encryptSenderKey(s, textToBytes('m' + i + '_' + crypto.randomUUID()));
    wires.push(r.wire);
    s = r.nextState;
  }
  return { wires, state: s };
}

describe("SEC-19: sender key zeroization", () => {
  it("encrypt wipes the one-time message key and keeps nextState usable", async () => {
    const { sending, receiving } = await freshPair();
    const mk = deriveMessageKeyForTests(sending, sending.iteration);
    const w = watchWipes();
    let wire: SenderKeyCiphertextWire;
    let nextState: SenderKeyState;
    try {
      ({ wire, nextState } = await encryptSenderKey(sending, textToBytes("secret")));
    } finally {
      w.restore();
    }
    expect(w.wiped).toContain(hex(mk));
    expect(isZero(nextState.chainKey)).toBe(false);
    expect(bytesToText((await decryptSenderKey(receiving, wire)).plaintext)).toBe("secret");
    // Caller's state is untouched.
    expect(isZero(sending.chainKey)).toBe(false);
  });

  it("encrypt wipes the message key and next chain key when signing fails", async () => {
    const { sending } = await freshPair();
    const mk = deriveMessageKeyForTests(sending, 0);
    const nextCk = await refChain(sending.chainKey, 1);
    const provider = (await import("./resolve-signal-provider")).getSignalCryptoProvider();
    const spy = vi
      .spyOn(provider, "xeddsaSign")
      .mockRejectedValueOnce(new Error("sign boom"));
    const w = watchWipes();
    try {
      await expect(encryptSenderKey(sending, textToBytes("x"))).rejects.toThrow("sign boom");
    } finally {
      w.restore();
      spy.mockRestore();
    }
    expect(w.wiped).toContain(hex(mk));
    expect(w.wiped).toContain(hex(nextCk));
  });

  it("decrypt wipes skipped message keys, intermediate chain keys and the final message key", async () => {
    const { sending, receiving } = await freshPair();
    const { wires } = await sendN(sending, 4);
    const skipped = [0, 1, 2].map((i) => deriveMessageKeyForTests(receiving, i));
    const finalMk = deriveMessageKeyForTests(receiving, 3);
    const intermediates = await Promise.all([1, 2, 3].map((i) => refChain(receiving.chainKey, i)));
    const w = watchWipes();
    let dec: Awaited<ReturnType<typeof decryptSenderKey>>;
    try {
      dec = await decryptSenderKey(receiving, wires[3]!);
    } finally {
      w.restore();
    }
    for (const k of skipped) expect(w.wiped).toContain(hex(k));
    for (const c of intermediates) expect(w.wiped).toContain(hex(c));
    expect(w.wiped).toContain(hex(finalMk));
    // Returned next chain key (iteration 4) is intact and usable.
    expect(isZero(dec.nextState.chainKey)).toBe(false);
    expect(hex(dec.nextState.chainKey)).toBe(hex(await refChain(receiving.chainKey, 4)));
    expect(isZero(receiving.chainKey)).toBe(false);
  });

  it("decrypt wipes transient keys on the DECRYPT_FAILED path", async () => {
    const { sending, receiving } = await freshPair();
    const { wires } = await sendN(sending, 3);
    // Same signing key (signature verifies) but a different chain key → GCM tag fails.
    const wrongChain: SenderKeyState = {
      ...receiving,
      chainKey: crypto.getRandomValues(new Uint8Array(32)),
    };
    const skipped = [0, 1].map((i) => deriveMessageKeyForTests(wrongChain, i));
    const finalMk = deriveMessageKeyForTests(wrongChain, 2);
    const finalCk = await refChain(wrongChain.chainKey, 3);
    const w = watchWipes();
    try {
      await expect(decryptSenderKey(wrongChain, wires[2]!)).rejects.toMatchObject({
        code: "DECRYPT_FAILED",
      });
    } finally {
      w.restore();
    }
    for (const k of skipped) expect(w.wiped).toContain(hex(k));
    expect(w.wiped).toContain(hex(finalMk));
    // On failure the advanced chain key is not returned, so it must be wiped too.
    expect(w.wiped).toContain(hex(finalCk));
    expect(isZero(wrongChain.chainKey)).toBe(false);
  });

  it("advanceChainKey wipes every intermediate chain key and discarded message key", async () => {
    const ck0 = crypto.getRandomValues(new Uint8Array(32));
    const inter = await Promise.all([1, 2].map((i) => refChain(ck0, i)));
    const w = watchWipes();
    let out: Uint8Array;
    try {
      out = advanceChainKey(ck0, 3);
    } finally {
      w.restore();
    }
    expect(w.wiped).toContain(hex(ck0));
    for (const c of inter) expect(w.wiped).toContain(hex(c));
    expect(hex(out)).toBe(hex(await refChain(ck0, 3)));
    expect(isZero(ck0)).toBe(false);
  });

  it("deriveMessageKeyForTests wipes its intermediate chain keys", async () => {
    const { receiving } = await freshPair();
    const ck2 = await refChain(receiving.chainKey, 2);
    const ck3 = await refChain(receiving.chainKey, 3);
    const w = watchWipes();
    let mk: Uint8Array;
    try {
      mk = deriveMessageKeyForTests(receiving, 2);
    } finally {
      w.restore();
    }
    expect(w.wiped).toContain(hex(ck2));
    expect(w.wiped).toContain(hex(ck3));
    expect(isZero(mk)).toBe(false);
  });
});

describe("SEC-19: skip bounds", () => {
  it("exports DEFAULT_MAX_SKIP = 500 and MAX_HARD_SKIP = 2000", () => {
    expect(DEFAULT_MAX_SKIP).toBe(500);
    expect(MAX_HARD_SKIP).toBe(2000);
  });

  it("default maxSkip accepts +500 and rejects +501 with TOO_OLD", async () => {
    const { sending, receiving } = await freshPair();
    const { wires } = await sendN(sending, 502);
    const ok = await decryptSenderKey(receiving, wires[500]!);
    expect(ok.nextState.iteration).toBe(501);
    await expect(decryptSenderKey(receiving, wires[501]!)).rejects.toMatchObject({
      code: "TOO_OLD",
    });
  });

  it("caller maxSkip is capped at MAX_HARD_SKIP (2000)", async () => {
    const { sending, receiving } = await freshPair();
    const { wires } = await sendN(sending, 2002);
    const ok = await decryptSenderKey(receiving, wires[2000]!, { maxSkip: 10_000 });
    expect(ok.nextState.iteration).toBe(2001);
    await expect(
      decryptSenderKey(receiving, wires[2001]!, { maxSkip: 10_000 }),
    ).rejects.toMatchObject({ code: "TOO_OLD" });
    // A caller may still choose a smaller value.
    await expect(decryptSenderKey(receiving, wires[10]!, { maxSkip: 5 })).rejects.toMatchObject({
      code: "TOO_OLD",
    });
  });

  it("rejects invalid maxSkip values", async () => {
    const { sending, receiving } = await freshPair();
    const { wire } = await encryptSenderKey(sending, textToBytes("x"));
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(decryptSenderKey(receiving, wire, { maxSkip: bad })).rejects.toMatchObject({
        code: "INTERNAL",
      });
    }
    expect(resolveMaxSkip(undefined)).toBe(500);
    expect(resolveMaxSkip(0)).toBe(0);
    expect(resolveMaxSkip(5000)).toBe(2000);
  });

  it("advanceChainKey rejects negative, non-integer and over-bound steps", () => {
    const ck = crypto.getRandomValues(new Uint8Array(32));
    for (const bad of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => advanceChainKey(ck, bad)).toThrow(SenderKeyError);
      try {
        advanceChainKey(ck, bad);
      } catch (e) {
        expect((e as SenderKeyError).code).toBe("INTERNAL");
      }
    }
    expect(advanceChainKey(ck, 0)).toEqual(ck);
    expect(advanceChainKey(ck, 500)).toHaveLength(32);
    expect(() => advanceChainKey(ck, 501)).toThrow(expect.objectContaining({ code: "TOO_OLD" }));
    expect(advanceChainKey(ck, 2000, MAX_HARD_SKIP)).toHaveLength(32);
    expect(() => advanceChainKey(ck, 2001, MAX_HARD_SKIP)).toThrow(
      expect.objectContaining({ code: "TOO_OLD" }),
    );
    // maxSteps itself can never lift the hard ceiling.
    expect(() => advanceChainKey(ck, 2001, 1_000_000)).toThrow(
      expect.objectContaining({ code: "TOO_OLD" }),
    );
    expect(() => advanceChainKey(ck, 11, 10)).toThrow(expect.objectContaining({ code: "TOO_OLD" }));
  });

  it("gcm import stays usable (sanity)", () => {
    const k = crypto.getRandomValues(new Uint8Array(32));
    const n = crypto.getRandomValues(new Uint8Array(12));
    expect(gcm(k, n).decrypt(gcm(k, n).encrypt(textToBytes("a")))).toEqual(textToBytes("a"));
  });
});
