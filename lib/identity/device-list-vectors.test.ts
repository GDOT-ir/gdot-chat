/**
 * Shared test vectors: the same JSON file is consumed by the .NET suite
 * (server/GdotChat.Tests/Identity/DeviceListCodecTests.cs), so TS and C# agree on every
 * byte, hash, signature verdict and error code.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { bytesToHex, hexToBytes } from "@/lib/identity/bytes";
import { decodeDeviceList, decodeSignedDeviceList, encodeDeviceList, encodeSignedDeviceList } from "@/lib/identity/codec";
import { listHash } from "@/lib/identity/hash";
import { deviceListFromJson, deviceListToJson } from "@/lib/identity/json";
import { verifyDskCertChain, verifyListSignatures, verifyUskCert } from "@/lib/identity/signatures";
import { DeviceListFormatError } from "@/lib/identity/types";
import { generateDeviceListVectors, serializeVectors, type DeviceListVectors } from "@/lib/test/identity-vectors";

const FILE = path.resolve(__dirname, "../../test-vectors/identity/device-list-v2.json");

function load(): DeviceListVectors {
  return JSON.parse(readFileSync(FILE, "utf8")) as DeviceListVectors;
}

describe("device list v1 — shared vectors", () => {
  it("the committed vectors are exactly what the generator produces (deterministic, no drift)", () => {
    const fresh = serializeVectors(generateDeviceListVectors());
    if (process.env.GDOT_WRITE_VECTORS === "1") {
      mkdirSync(path.dirname(FILE), { recursive: true });
      writeFileSync(FILE, fresh);
    }
    expect(readFileSync(FILE, "utf8")).toBe(fresh);
  });

  it("chain: decode, re-encode, hash and envelope all match byte for byte", () => {
    const v = load();
    expect(v.chain.length).toBeGreaterThanOrEqual(6);
    for (const step of v.chain) {
      const body = hexToBytes(step.bodyHex);
      const decoded = decodeDeviceList(body);
      expect(deviceListToJson(decoded), step.name).toEqual(step.list);
      expect(bytesToHex(encodeDeviceList(deviceListFromJson(step.list))), step.name).toBe(step.bodyHex);
      expect(bytesToHex(listHash(body)), step.name).toBe(step.listHash);

      const signed = decodeSignedDeviceList(hexToBytes(step.signedHex));
      expect(bytesToHex(signed.body)).toBe(step.bodyHex);
      expect(signed.signer).toEqual(step.signer);
      expect(bytesToHex(encodeSignedDeviceList(signed.body, signed.signer, signed.sigs))).toBe(step.signedHex);
    }
  });

  it("chain: every signature and certificate verifies with the keys from the vectors", () => {
    const v = load();
    const dsk = new Map(Object.values(v.keys.devices).map((d) => [d.deviceId, hexToBytes(d.dskPublic)]));
    for (const step of v.chain) {
      const signed = decodeSignedDeviceList(hexToBytes(step.signedHex));
      expect(
        verifyListSignatures(signed, { mikPublic: hexToBytes(v.keys.mik.public), dskPublicFor: (id) => dsk.get(id) ?? null }),
        step.name,
      ).toBe(true);
      expect(verifyUskCert(signed.list), step.name).toBe(true);
      for (const d of signed.list.devices) expect(verifyDskCertChain(signed.list, d.deviceId), `${step.name}/${d.deviceId}`).toBe(true);
    }
  });

  it("bad signatures are rejected", () => {
    const v = load();
    expect(v.badSignatures.length).toBeGreaterThan(0);
    for (const c of v.badSignatures) {
      const signed = decodeSignedDeviceList(hexToBytes(c.signedHex));
      const keys = new Map(Object.entries(c.dsk).map(([id, hex]) => [id, hexToBytes(hex)]));
      expect(
        verifyListSignatures(signed, { mikPublic: hexToBytes(c.pinnedMik), dskPublicFor: (id) => keys.get(id) ?? null }),
        c.name,
      ).toBe(false);
    }
  });

  it("certificate cases give the expected verdict per device", () => {
    const v = load();
    for (const c of v.certCases) {
      const list = decodeDeviceList(hexToBytes(c.bodyHex));
      expect(verifyUskCert(list), c.name).toBe(c.uskCertValid);
      for (const [id, ok] of Object.entries(c.devices)) {
        expect(verifyDskCertChain(list, id), `${c.name}/${id}`).toBe(ok);
      }
    }
  });

  it("malformed inputs are rejected with the shared error code", () => {
    const v = load();
    expect(v.malformed.length).toBeGreaterThan(20);
    for (const c of v.malformed) {
      const bytes = hexToBytes(c.hex);
      let code: string | null = null;
      try {
        if (c.kind === "body") decodeDeviceList(bytes);
        else decodeSignedDeviceList(bytes);
      } catch (e) {
        expect(e, c.name).toBeInstanceOf(DeviceListFormatError);
        code = (e as DeviceListFormatError).code;
      }
      expect(code, c.name).toBe(c.error);
    }
  });
});
