/** Codec unit tests with fresh, isolated fixtures (random ids/keys per test). */
import { describe, expect, it } from "vitest";

import { bytesToUuid, concatBytes, uuidToBytes } from "@/lib/identity/bytes";
import { decodeDeviceList, decodeSignedDeviceList, encodeDeviceList, encodeSignedDeviceList } from "@/lib/identity/codec";
import { listHash } from "@/lib/identity/hash";
import { p256PublicFromPrivate } from "@/lib/identity/signatures";
import { DEFAULT_POLICY, DeviceListFormatError, MAX_BODY_BYTES, type DeviceEntry, type DeviceList } from "@/lib/identity/types";
import { p256 } from "@noble/curves/nist.js";

const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const uuid = () => crypto.randomUUID();

function freshDevice(o: Partial<DeviceEntry> = {}): DeviceEntry {
  return {
    deviceId: uuid(),
    identityKey: concatBytes(Uint8Array.of(5), rand(32)),
    dskPublic: p256PublicFromPrivate(p256.utils.randomPrivateKey()),
    dskCert: { kind: "MIK", sig: rand(64) },
    hwLevel: "TEE",
    state: "ACTIVE",
    addedInVersion: 1,
    activatesAt: null,
    encName: rand(Math.floor(Math.random() * 40)),
    ...o,
  };
}

function freshList(o: Partial<DeviceList> = {}): DeviceList {
  return {
    accountId: uuid(),
    version: 1,
    prevHash: new Uint8Array(32),
    issuedAt: Date.now(),
    mikPublic: rand(32),
    uskPublic: rand(32),
    uskCertSig: rand(64),
    policy: { ...DEFAULT_POLICY },
    devices: [freshDevice()],
    removed: [],
    ...o,
  };
}

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    if (!(e instanceof DeviceListFormatError)) throw e;
    return e.code;
  }
}

describe("device list codec", () => {
  it("round-trips a single-device registration list", () => {
    const l = freshList();
    const body = encodeDeviceList(l);
    expect(decodeDeviceList(body)).toEqual(l);
  });

  it("canonicalises device and removed order; the encoding is independent of input order", () => {
    const devs = Array.from({ length: 6 }, (_, i) =>
      freshDevice({ addedInVersion: 1 + (i % 3), state: i % 2 ? "PENDING" : "ACTIVE", activatesAt: i % 2 ? Date.now() + 1 : null }),
    );
    const removed = [uuid(), uuid(), uuid()].map((deviceId) => ({ deviceId, reason: "VETO" as const }));
    const l = freshList({ version: 3, prevHash: rand(32), devices: devs, removed });
    const a = encodeDeviceList(l);
    const b = encodeDeviceList({ ...l, devices: [...devs].reverse(), removed: [...removed].reverse() });
    expect(b).toEqual(a);
    const d = decodeDeviceList(a);
    const sortedIds = [...d.devices.map((x) => x.deviceId)];
    expect(sortedIds).toEqual(
      [...devs.map((x) => x.deviceId)].sort((x, y) => Buffer.compare(Buffer.from(uuidToBytes(x)), Buffer.from(uuidToBytes(y)))),
    );
    expect(encodeDeviceList(d)).toEqual(a);
  });

  it("upper-case UUIDs are accepted on encode and come back lower-case", () => {
    const dev = freshDevice();
    const l = freshList({ accountId: uuid().toUpperCase(), devices: [{ ...dev, deviceId: dev.deviceId.toUpperCase() }] });
    const d = decodeDeviceList(encodeDeviceList(l));
    expect(d.accountId).toBe(l.accountId.toLowerCase());
    expect(d.devices[0].deviceId).toBe(dev.deviceId.toLowerCase());
  });

  it("the encoder refuses what the decoder would refuse", () => {
    expect(codeOf(() => encodeDeviceList(freshList({ devices: [] })))).toBe("BAD_VALUE");
    expect(codeOf(() => encodeDeviceList(freshList({ version: 0 })))).toBe("BAD_VALUE");
    expect(codeOf(() => encodeDeviceList(freshList({ version: 2 })))).toBe("BAD_VALUE"); // zero prevHash
    expect(codeOf(() => encodeDeviceList(freshList({ prevHash: rand(32) })))).toBe("BAD_VALUE"); // v1 with prevHash
    expect(codeOf(() => encodeDeviceList(freshList({ issuedAt: -1 })))).toBe("BAD_VALUE");
    expect(codeOf(() => encodeDeviceList(freshList({ version: 2 ** 53, prevHash: rand(32) })))).toBe("BAD_VALUE");
    expect(codeOf(() => encodeDeviceList(freshList({ mikPublic: rand(31) })))).toBe("BAD_LENGTH");
    expect(codeOf(() => encodeDeviceList(freshList({ devices: [freshDevice({ identityKey: rand(32) })] })))).toBe("BAD_LENGTH");
    expect(codeOf(() => encodeDeviceList(freshList({ devices: [freshDevice({ encName: rand(257) })] })))).toBe("BAD_LENGTH");
    expect(codeOf(() => encodeDeviceList(freshList({ devices: [freshDevice({ state: "PENDING" })] })))).toBe("BAD_VALUE");
    expect(codeOf(() => encodeDeviceList(freshList({ accountId: "not-a-uuid" })))).toBe("BAD_VALUE");
    const many = Array.from({ length: 65 }, () => freshDevice());
    expect(codeOf(() => encodeDeviceList(freshList({ devices: many })))).toBe("TOO_MANY");
    const dup = freshDevice();
    expect(codeOf(() => encodeDeviceList(freshList({ devices: [dup, { ...dup }] })))).toBe("DUPLICATE_ID");
    expect(
      codeOf(() => encodeDeviceList(freshList({ devices: [dup], removed: [{ deviceId: dup.deviceId, reason: "REVOKE" }] }))),
    ).toBe("DUPLICATE_ID");
  });

  it("accepts the limits exactly (64 devices, 64 removed, 256-byte names)", () => {
    const devices = Array.from({ length: 64 }, () => freshDevice({ encName: rand(256) }));
    const removed = Array.from({ length: 64 }, () => ({ deviceId: uuid(), reason: "REVOKE" as const }));
    const l = freshList({ version: 9, prevHash: rand(32), devices, removed });
    const body = encodeDeviceList(l);
    expect(body.length).toBeLessThanOrEqual(MAX_BODY_BYTES);
    expect(decodeDeviceList(body).devices).toHaveLength(64);
  });

  it("rejects a body larger than 64 KiB before parsing", () => {
    const big = new Uint8Array(MAX_BODY_BYTES + 1);
    big[0] = 1;
    expect(codeOf(() => decodeDeviceList(big))).toBe("BAD_LENGTH");
  });

  it("signed envelope round-trips for MIK, DSK and DSK2 and enforces signer rules", () => {
    const l = freshList();
    const body = encodeDeviceList(l);
    const [a, b] = [uuid(), uuid()].sort((x, y) => Buffer.compare(Buffer.from(uuidToBytes(x)), Buffer.from(uuidToBytes(y))));
    for (const [signer, sigs] of [
      [{ kind: "MIK" }, [rand(64)]],
      [{ kind: "DSK", deviceId: a }, [rand(64)]],
      [{ kind: "DSK2", deviceIdA: a, deviceIdB: b }, [rand(64), rand(64)]],
    ] as const) {
      const bytes = encodeSignedDeviceList(body, signer, [...sigs]);
      const d = decodeSignedDeviceList(bytes);
      expect(d.signer).toEqual(signer);
      expect(d.body).toEqual(body);
      expect(d.sigs).toEqual(sigs);
      expect(d.list).toEqual(l);
    }
    expect(codeOf(() => encodeSignedDeviceList(body, { kind: "DSK2", deviceIdA: b, deviceIdB: a }, [rand(64), rand(64)]))).toBe(
      "NOT_CANONICAL_ORDER",
    );
    expect(codeOf(() => encodeSignedDeviceList(body, { kind: "DSK2", deviceIdA: a, deviceIdB: a }, [rand(64), rand(64)]))).toBe(
      "DUPLICATE_ID",
    );
    expect(codeOf(() => encodeSignedDeviceList(body, { kind: "MIK" }, [rand(64), rand(64)]))).toBe("BAD_LENGTH");
    expect(codeOf(() => encodeSignedDeviceList(body, { kind: "MIK" }, [rand(63)]))).toBe("BAD_LENGTH");
  });

  it("listHash changes with any body byte and is domain-separated from plain SHA-256", async () => {
    const body = encodeDeviceList(freshList());
    const h = listHash(body);
    const { sha256 } = await import("@noble/hashes/sha2.js");
    expect(h).not.toEqual(sha256(body));
    const changed = new Uint8Array(body);
    changed[body.length - 3] ^= 1;
    expect(listHash(changed)).not.toEqual(h);
  });

  it("fuzz: every truncation and random mutation either decodes or throws a DeviceListFormatError", () => {
    const l = freshList({
      version: 4,
      prevHash: rand(32),
      devices: [
        freshDevice({ addedInVersion: 4, state: "PENDING", activatesAt: Date.now() + 1000 }),
        freshDevice({ dskCert: { kind: "ENDORSED", endorserDeviceId: uuid(), sig: rand(64) } }),
      ],
      removed: [{ deviceId: uuid(), reason: "VETO" }],
    });
    const body = encodeDeviceList(l);
    const signed = encodeSignedDeviceList(body, { kind: "MIK" }, [rand(64)]);
    for (let n = 0; n < body.length; n++) expect(codeOf(() => decodeDeviceList(body.slice(0, n)))).toBe("TRUNCATED");
    for (let n = 0; n < signed.length; n++) expect(codeOf(() => decodeSignedDeviceList(signed.slice(0, n)))).not.toBeNull();
    for (let i = 0; i < 3000; i++) {
      const m = new Uint8Array(i % 2 ? body : signed);
      const flips = 1 + (i % 3);
      for (let f = 0; f < flips; f++) m[Math.floor(Math.random() * m.length)] = Math.floor(Math.random() * 256);
      const decode = i % 2 ? decodeDeviceList : decodeSignedDeviceList;
      let out: unknown;
      try {
        out = decode(m);
      } catch (e) {
        expect(e).toBeInstanceOf(DeviceListFormatError);
        continue;
      }
      // Whatever decodes must be canonical: re-encoding reproduces the exact bytes.
      if (i % 2) expect(encodeDeviceList(out as DeviceList)).toEqual(m);
    }
  });

  it("uuid helpers are exact inverses", () => {
    for (let i = 0; i < 50; i++) {
      const u = uuid();
      expect(bytesToUuid(uuidToBytes(u))).toBe(u);
    }
  });
});
