/**
 * Transition rules — shared vectors (same file runs in .NET) plus fresh-fixture unit tests.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { hexToBytes } from "@/lib/identity/bytes";
import { decodeSignedDeviceList } from "@/lib/identity/codec";
import { TRANSITION_ERROR_CODES, validateChain, validateTransition } from "@/lib/identity/transition";
import { generateTransitionVectors, type TransitionVectors } from "@/lib/test/identity-transition-vectors";

const FILE = path.resolve(__dirname, "../../test-vectors/identity/device-list-transitions-v1.json");

describe("device list transitions — shared vectors", () => {
  it("the committed vectors are exactly what the generator produces", () => {
    const fresh = `${JSON.stringify(generateTransitionVectors(), null, 2)}\n`;
    if (process.env.GDOT_WRITE_VECTORS === "1") {
      mkdirSync(path.dirname(FILE), { recursive: true });
      writeFileSync(FILE, fresh);
    }
    expect(readFileSync(FILE, "utf8")).toBe(fresh);
  });

  const v = JSON.parse(readFileSync(FILE, "utf8")) as TransitionVectors;

  it("covers every error code at least once and has accepted cases", () => {
    const seen = new Set(v.cases.map((c) => c.expect));
    for (const code of TRANSITION_ERROR_CODES) expect(seen, code).toContain(code);
    expect(v.cases.filter((c) => c.expect === "OK").length).toBeGreaterThan(8);
    expect(new Set(v.cases.map((c) => c.name)).size).toBe(v.cases.length);
  });

  it.each(v.cases.map((c) => [c.name, c] as const))("%s", (_n, c) => {
    const prev = c.prevSignedHex ? decodeSignedDeviceList(hexToBytes(c.prevSignedHex)) : null;
    const next = decodeSignedDeviceList(hexToBytes(c.nextSignedHex));
    const r = validateTransition(prev, next);
    expect(r.ok ? "OK" : r.code).toBe(c.expect);
  });
});

describe("validateChain", () => {
  it("accepts the honest chain and points at the first bad link", () => {
    const v = JSON.parse(readFileSync(FILE, "utf8")) as TransitionVectors;
    const chain = v.cases.filter((c) => c.name.startsWith("chain-")).map((c) => decodeSignedDeviceList(hexToBytes(c.nextSignedHex)));
    expect(chain.length).toBe(6);
    expect(validateChain(chain)).toEqual({ ok: true });
    expect(validateChain([chain[0]!, chain[2]!])).toMatchObject({ ok: false, at: 1, code: "VERSION_NOT_NEXT" });
    expect(validateChain([chain[1]!])).toMatchObject({ ok: false, at: 0, code: "GENESIS_INVALID" });
  });
});
