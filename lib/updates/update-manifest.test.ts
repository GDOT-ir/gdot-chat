import { ed25519 } from "@noble/curves/ed25519";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { describe, expect, it } from "vitest";

import { verifySignedUpdateManifest } from "@/lib/updates/update-manifest";

function makeSignedEnvelope(
  overrides: Record<string, unknown> = {},
  signerSeed?: Uint8Array,
) {
  const seed = signerSeed ?? ed25519.utils.randomPrivateKey();
  const pub = ed25519.getPublicKey(seed);
  const statementObj = {
    type: "gdot/apk-update/v1",
    channel: "stable",
    versionName: "0.4.0",
    versionCode: 4,
    minSupportedVersionCode: 1,
    apkSha256: "a".repeat(64),
    apkSizeBytes: 12_345_678,
    apkPath: "/v1/updates/apk/4",
    publishedAt: "2026-12-20T12:00:00Z",
    releaseNotes: "Intranet release",
    ...overrides,
  };
  const statement = JSON.stringify(statementObj);
  const sig = ed25519.sign(new TextEncoder().encode(statement), seed);
  return {
    publicKeyBase64: bytesToBase64(pub),
    envelope: {
      statement,
      signature: bytesToBase64(sig),
    },
  };
}

describe("verifySignedUpdateManifest", () => {
  it("accepts a validly signed newer manifest", () => {
    const { publicKeyBase64, envelope } = makeSignedEnvelope({ versionCode: 5, apkPath: "/v1/updates/apk/5" });
    const res = verifySignedUpdateManifest(envelope, publicKeyBase64, 3);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.isNewer).toBe(true);
      expect(res.manifest.versionCode).toBe(5);
      expect(res.manifest.versionName).toBe("0.4.0");
    }
  });

  it("treats equal versionCode as up-to-date (isNewer=false)", () => {
    const { publicKeyBase64, envelope } = makeSignedEnvelope({ versionCode: 4, apkPath: "/v1/updates/apk/4" });
    const res = verifySignedUpdateManifest(envelope, publicKeyBase64, 4);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.isNewer).toBe(false);
  });

  it("rejects rollback attempts (versionCode < currentVersionCode)", () => {
    const { publicKeyBase64, envelope } = makeSignedEnvelope({ versionCode: 3, apkPath: "/v1/updates/apk/3" });
    const res = verifySignedUpdateManifest(envelope, publicKeyBase64, 5);
    expect(res).toMatchObject({ ok: false, code: "ROLLBACK_REJECTED" });
  });

  it("rejects tampered statement or wrong signing key", () => {
    const { publicKeyBase64, envelope } = makeSignedEnvelope();
    const tampered = {
      ...envelope,
      statement: envelope.statement.replace("0.4.0", "0.4.1"),
    };
    expect(verifySignedUpdateManifest(tampered, publicKeyBase64, 1)).toMatchObject({
      ok: false,
      code: "INVALID_SIGNATURE",
    });

    const otherKey = bytesToBase64(ed25519.getPublicKey(ed25519.utils.randomPrivateKey()));
    expect(verifySignedUpdateManifest(envelope, otherKey, 1)).toMatchObject({
      ok: false,
      code: "INVALID_SIGNATURE",
    });
  });

  it("rejects missing/malformed public key, bad channel, bad sha256, and mismatched apkPath", () => {
    const { publicKeyBase64, envelope } = makeSignedEnvelope();
    expect(verifySignedUpdateManifest(envelope, null, 1)).toMatchObject({ ok: false, code: "MISSING_PUBLIC_KEY" });
    expect(verifySignedUpdateManifest(envelope, "not-32-bytes", 1)).toMatchObject({ ok: false, code: "INVALID_PUBLIC_KEY" });

    const badPath = makeSignedEnvelope({ apkPath: "/evil/path.apk" });
    expect(verifySignedUpdateManifest(badPath.envelope, badPath.publicKeyBase64, 1)).toMatchObject({
      ok: false,
      code: "INVALID_STATEMENT",
    });

    const badHash = makeSignedEnvelope({ apkSha256: "xyz" });
    expect(verifySignedUpdateManifest(badHash.envelope, badHash.publicKeyBase64, 1)).toMatchObject({
      ok: false,
      code: "INVALID_STATEMENT",
    });

    const badChannel = makeSignedEnvelope({ channel: "beta" });
    expect(verifySignedUpdateManifest(badChannel.envelope, badChannel.publicKeyBase64, 1, "stable")).toMatchObject({
      ok: false,
      code: "INVALID_STATEMENT",
    });
  });
});
