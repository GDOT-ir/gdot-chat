/**
 * E2E-level check of the format: a client walks the whole shared vector chain the way it will
 * walk a contact's history — pin the MIK from v1, then for every next version require
 * version+1, prevHash = listHash(prev), the same account and MIK, signer keys taken only from
 * devices active in the previous version, and valid certificates — and every way of
 * tampering with the history is caught. (Transition semantics proper arrive in step 7.)
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { bytesEqual, hexToBytes } from "@/lib/identity/bytes";
import { decodeSignedDeviceList, encodeDeviceList, encodeSignedDeviceList } from "@/lib/identity/codec";
import { listHash, listSigMessage } from "@/lib/identity/hash";
import { isActiveAt, signP256Software, verifyAllCerts, verifyListSignatures } from "@/lib/identity/signatures";
import type { SignedDeviceList } from "@/lib/identity/types";
import type { DeviceListVectors } from "@/lib/test/identity-vectors";

const v = JSON.parse(
  readFileSync(path.resolve(__dirname, "../../test-vectors/identity/device-list-v1.json"), "utf8"),
) as DeviceListVectors;

function walk(signedHex: string[]): { ok: true } | { ok: false; at: number; why: string } {
  let prev: SignedDeviceList | null = null;
  let pinnedMik: Uint8Array | null = null;
  for (let i = 0; i < signedHex.length; i++) {
    const cur = decodeSignedDeviceList(hexToBytes(signedHex[i]));
    const l = cur.list;
    if (!verifyAllCerts(l)) return { ok: false, at: i, why: "certs" };
    if (!prev) {
      if (l.version !== 1 || cur.signer.kind !== "MIK") return { ok: false, at: i, why: "genesis" };
      pinnedMik = l.mikPublic; // TOFU pin
      if (!verifyListSignatures(cur, { mikPublic: pinnedMik })) return { ok: false, at: i, why: "sig" };
    } else {
      const p = prev.list;
      if (l.accountId !== p.accountId) return { ok: false, at: i, why: "account" };
      if (l.version !== p.version + 1) return { ok: false, at: i, why: "version" };
      if (!bytesEqual(l.prevHash, listHash(prev.body))) return { ok: false, at: i, why: "prevHash" };
      if (!bytesEqual(l.mikPublic, pinnedMik!)) return { ok: false, at: i, why: "mik-changed" };
      if (l.issuedAt < p.issuedAt) return { ok: false, at: i, why: "time" };
      const prevActive = new Map(
        p.devices.filter((d) => isActiveAt(d, l.issuedAt)).map((d) => [d.deviceId, d.dskPublic]),
      );
      if (!verifyListSignatures(cur, { mikPublic: pinnedMik, dskPublicFor: (id) => prevActive.get(id) ?? null })) {
        return { ok: false, at: i, why: "sig" };
      }
    }
    prev = cur;
  }
  return { ok: true };
}

const chainHex = v.chain.map((c) => c.signedHex);

describe("device list chain (E2E over the shared vectors)", () => {
  it("the honest history verifies end to end", () => {
    expect(walk(chainHex)).toEqual({ ok: true });
  });

  it("a skipped version is detected", () => {
    expect(walk([chainHex[0], chainHex[2]])).toMatchObject({ ok: false, at: 1, why: "version" });
  });

  it("re-ordered history is detected", () => {
    expect(walk([chainHex[0], chainHex[2], chainHex[1]])).toMatchObject({ ok: false, at: 1 });
  });

  it("a server-forged v2 with a correct prevHash but signed by an unknown device is rejected", () => {
    const real = decodeSignedDeviceList(hexToBytes(chainHex[1]));
    const attackerDsk = hexToBytes(v.keys.devices.E.dskPrivate);
    const forged = encodeSignedDeviceList(real.body, real.signer, [signP256Software(attackerDsk, listSigMessage(real.body))]);
    expect(walk([chainHex[0], Buffer.from(forged).toString("hex")])).toMatchObject({ ok: false, at: 1, why: "sig" });
  });

  it("a fork that rewrites history (different v2 body, same signer key) breaks the next link", () => {
    const real2 = decodeSignedDeviceList(hexToBytes(chainHex[1]));
    const changed = { ...real2.list, issuedAt: real2.list.issuedAt + 1 };
    const body = encodeDeviceList(changed);
    const aPriv = hexToBytes(v.keys.devices.A.dskPrivate);
    const fork = encodeSignedDeviceList(body, real2.signer, [signP256Software(aPriv, listSigMessage(body))]);
    // The forked v2 alone is self-consistent (A really signed it) …
    expect(walk([chainHex[0], Buffer.from(fork).toString("hex")])).toEqual({ ok: true });
    // … but the honest v3 does not chain onto it: forks are visible to anyone holding both.
    expect(walk([chainHex[0], Buffer.from(fork).toString("hex"), chainHex[2]])).toMatchObject({
      ok: false,
      at: 2,
      why: "prevHash",
    });
  });

  it("a pending device cannot sign before its window ends", () => {
    // v3 is signed by A+B after B's window; replay it with issuedAt inside the window.
    const real3 = decodeSignedDeviceList(hexToBytes(chainHex[2]));
    const early = { ...real3.list, issuedAt: real3.list.devices.find((d) => d.addedInVersion === 2)!.activatesAt! - 1 };
    const body = encodeDeviceList(early);
    const sig = (label: "A" | "B") => signP256Software(hexToBytes(v.keys.devices[label].dskPrivate), listSigMessage(body));
    const s = real3.signer as { kind: "DSK2"; deviceIdA: string; deviceIdB: string };
    const order = s.deviceIdA === v.keys.devices.A.deviceId ? (["A", "B"] as const) : (["B", "A"] as const);
    const early3 = encodeSignedDeviceList(body, s, [sig(order[0]), sig(order[1])]);
    expect(walk([chainHex[0], chainHex[1], Buffer.from(early3).toString("hex")])).toMatchObject({ ok: false, at: 2, why: "sig" });
  });

  it("a vetoed device's key cannot sign the following version", () => {
    // D was vetoed in v5: a v6 signed by D is not accepted.
    const real6 = decodeSignedDeviceList(hexToBytes(chainHex[5]));
    const dPriv = hexToBytes(v.keys.devices.D.dskPrivate);
    const byD = encodeSignedDeviceList(real6.body, { kind: "DSK", deviceId: v.keys.devices.D.deviceId }, [
      signP256Software(dPriv, listSigMessage(real6.body)),
    ]);
    expect(walk([...chainHex.slice(0, 5), Buffer.from(byD).toString("hex")])).toMatchObject({ ok: false, at: 5, why: "sig" });
  });
});
