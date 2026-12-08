import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { AuthApi, LoginChallenge } from "@/lib/api/auth-api";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { getSignalCurve } from "@/lib/crypto/init-signal";
import { bytesToHex, hexToBytes } from "@/lib/identity/bytes";
import { DSK_ALIAS, HardwareKeyError, HardwareKeys } from "@/lib/identity/hardware-keys";
import { verifyP256 } from "@/lib/identity/signatures";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { generateLoginVectors, type LoginVectors } from "@/lib/test/login-vectors";

import { challengeLogin, ChallengeLoginError, loginChallengeMessage, signLoginChallenge } from "./challenge-login";

const FILE = path.resolve(__dirname, "../../test-vectors/identity/login-v1.json");
const ab = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

async function xeddsaValid(pub: Uint8Array, msg: Uint8Array, sig: Uint8Array) {
  // NOTE: libsignal-protocol-typescript's verifySignature returns TRUE when the signature is INVALID.
  return !(await getSignalCurve()).verifySignature(ab(pub), ab(msg), ab(sig));
}

async function device() {
  const native = new MemoryNativeKeyBackend("SE");
  const hw = new HardwareKeys({ native, software: new SoftwareKeyBackend(new MemorySecretStorage()) });
  const dsk = await hw.createSigningKey(DSK_ALIAS);
  const pair = (await getSignalCurve()).generateKeyPair();
  return {
    native,
    hw,
    dskPublic: dsk.publicKey,
    identityPublic: new Uint8Array(pair.pubKey),
    identityPrivate: new Uint8Array(pair.privKey),
    deviceId: crypto.randomUUID(),
  };
}

function challenge(origin = "gdot-chat"): LoginChallenge {
  return {
    challengeId: crypto.randomUUID(),
    nonceBase64: bytesToBase64(crypto.getRandomValues(new Uint8Array(32))),
    issuedAtMs: Date.now(),
    expiresAtMs: Date.now() + 120_000,
    origin,
  };
}

describe("login-v1 vectors (shared with C#)", () => {
  it("the committed file matches the generator", async () => {
    const previous = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, "utf8")) as LoginVectors) : undefined;
    const fresh = `${JSON.stringify(await generateLoginVectors(previous), null, 2)}\n`;
    if (process.env.GDOT_WRITE_VECTORS === "1") {
      mkdirSync(path.dirname(FILE), { recursive: true });
      writeFileSync(FILE, fresh);
    }
    expect(readFileSync(FILE, "utf8")).toBe(fresh);
  });

  it("every case's message, identity signature and DSK signature check out (and tampering fails)", async () => {
    const v = JSON.parse(readFileSync(FILE, "utf8")) as LoginVectors;
    expect(v.cases.length).toBeGreaterThanOrEqual(3);
    for (const c of v.cases) {
      const msg = loginChallengeMessage(hexToBytes(c.nonceHex), c.deviceId, c.origin, c.issuedAtMs);
      expect(bytesToHex(msg)).toBe(c.messageHex);
      expect(await xeddsaValid(hexToBytes(c.identityPublicHex), msg, hexToBytes(c.identitySignatureHex))).toBe(true);
      expect(verifyP256(hexToBytes(c.dskPublicHex), msg, hexToBytes(c.dskSignatureHex))).toBe(true);
      const other = loginChallengeMessage(hexToBytes(c.nonceHex), c.deviceId, `${c.origin}x`, c.issuedAtMs);
      expect(await xeddsaValid(hexToBytes(c.identityPublicHex), other, hexToBytes(c.identitySignatureHex))).toBe(false);
      expect(verifyP256(hexToBytes(c.dskPublicHex), other, hexToBytes(c.dskSignatureHex))).toBe(false);
    }
  });
});

describe("loginChallengeMessage", () => {
  it("has the fixed layout and binds every field", () => {
    const nonce = new Uint8Array(32).fill(7);
    const id = "00112233-4455-6677-8899-aabbccddeeff";
    const m = loginChallengeMessage(nonce, id, "ab", 258);
    expect(bytesToHex(m)).toBe(
      bytesToHex(new TextEncoder().encode("gdot-login-v1")) +
        "07".repeat(32) +
        "00112233445566778899aabbccddeeff" +
        "0002" +
        "6162" +
        "0000000000000102",
    );
    const base = bytesToHex(m);
    expect(bytesToHex(loginChallengeMessage(new Uint8Array(32).fill(8), id, "ab", 258))).not.toBe(base);
    expect(bytesToHex(loginChallengeMessage(nonce, crypto.randomUUID(), "ab", 258))).not.toBe(base);
    expect(bytesToHex(loginChallengeMessage(nonce, id, "ac", 258))).not.toBe(base);
    expect(bytesToHex(loginChallengeMessage(nonce, id, "ab", 259))).not.toBe(base);
  });

  it("rejects a nonce that is not 32 bytes", () => {
    expect(() => loginChallengeMessage(new Uint8Array(31), crypto.randomUUID(), "o", 1)).toThrow(ChallengeLoginError);
  });
});

describe("signLoginChallenge / challengeLogin", () => {
  it("signs with the identity key AND the hardware DSK; zeroises the identity key copy", async () => {
    const d = await device();
    const ch = challenge();
    const copy = d.identityPrivate.slice();
    const signed = await signLoginChallenge(ch, {
      deviceId: d.deviceId,
      identityPrivateKey: async () => copy,
      hardwareKeys: d.hw,
      expectedOrigin: "gdot-chat",
    });
    const msg = loginChallengeMessage(base64ToBytes(ch.nonceBase64), d.deviceId, ch.origin, ch.issuedAtMs);
    expect(signed).toMatchObject({ challengeId: ch.challengeId, deviceId: d.deviceId, nonceBase64: ch.nonceBase64 });
    expect(await xeddsaValid(d.identityPublic, msg, base64ToBytes(signed.identitySignatureBase64))).toBe(true);
    expect(verifyP256(d.dskPublic, msg, base64ToBytes(signed.dskSignatureBase64))).toBe(true);
    expect(copy.every((b) => b === 0)).toBe(true);
  });

  it("refuses to sign for a foreign origin (phishing relay) and never touches the keys", async () => {
    const d = await device();
    const getKey = vi.fn(async () => d.identityPrivate.slice());
    await expect(
      signLoginChallenge(challenge("evil.example"), { deviceId: d.deviceId, identityPrivateKey: getKey, hardwareKeys: d.hw, expectedOrigin: "gdot-chat" }),
    ).rejects.toMatchObject({ code: "WRONG_ORIGIN" });
    expect(getKey).not.toHaveBeenCalled();
  });

  it("fails cleanly without an identity key, and hard-fails when the DSK is gone", async () => {
    const d = await device();
    await expect(
      signLoginChallenge(challenge(), { deviceId: d.deviceId, identityPrivateKey: async () => null, hardwareKeys: d.hw, expectedOrigin: "gdot-chat" }),
    ).rejects.toMatchObject({ code: "NO_IDENTITY_KEY" });
    d.native.failAlways("sign");
    await expect(
      signLoginChallenge(challenge(), { deviceId: d.deviceId, identityPrivateKey: async () => d.identityPrivate.slice(), hardwareKeys: d.hw, expectedOrigin: "gdot-chat" }),
    ).rejects.toBeInstanceOf(HardwareKeyError);
  });

  it("challengeLogin asks for a challenge for this device, then posts the signed answer", async () => {
    const d = await device();
    const ch = challenge();
    const api = {
      createChallenge: vi.fn(async () => ch),
      verifyChallenge: vi.fn(async () => ({ accessToken: "a", refreshToken: "r" })),
    } as unknown as AuthApi;
    const res = await challengeLogin(api, {
      deviceId: d.deviceId,
      identityPrivateKey: async () => d.identityPrivate.slice(),
      hardwareKeys: d.hw,
      expectedOrigin: "gdot-chat",
    });
    expect(res).toMatchObject({ accessToken: "a" });
    expect(api.createChallenge).toHaveBeenCalledWith(d.deviceId);
    expect(vi.mocked(api.verifyChallenge).mock.calls[0][0]).toMatchObject({ challengeId: ch.challengeId, deviceId: d.deviceId });
  });
});
