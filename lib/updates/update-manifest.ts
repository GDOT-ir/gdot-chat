import { ed25519 } from "@noble/curves/ed25519";
import { base64ToBytes } from "@/lib/crypto/encoding";

export const UPDATE_STATEMENT_TYPE = "gdot/apk-update/v1" as const;

export type SignedUpdateManifestEnvelope = {
  statement: string;
  signature: string;
};

export type VerifiedUpdateManifest = {
  type: typeof UPDATE_STATEMENT_TYPE;
  channel: string;
  versionName: string;
  versionCode: number;
  minSupportedVersionCode: number;
  apkSha256: string;
  apkSizeBytes: number;
  apkPath: string;
  publishedAt: string;
  releaseNotes: string;
};

export type ManifestVerifyErrorCode =
  | "MISSING_PUBLIC_KEY"
  | "INVALID_PUBLIC_KEY"
  | "INVALID_ENVELOPE"
  | "INVALID_SIGNATURE"
  | "INVALID_STATEMENT"
  | "ROLLBACK_REJECTED";

export type ManifestVerifyResult =
  | { ok: true; manifest: VerifiedUpdateManifest; isNewer: boolean }
  | { ok: false; code: ManifestVerifyErrorCode; message: string };

function decodeBase64(b64: string): Uint8Array | null {
  try {
    const trimmed = b64.trim();
    if (!trimmed) return null;
    return base64ToBytes(trimmed);
  } catch {
    return null;
  }
}

/**
 * Verify a server-served signed update manifest envelope against the build-time Ed25519 public key
 * and enforce strict anti-rollback against `currentVersionCode`.
 */
export function verifySignedUpdateManifest(
  rawEnvelope: unknown,
  publicKeyBase64: string | null | undefined,
  currentVersionCode: number,
  expectedChannel = "stable",
): ManifestVerifyResult {
  if (!publicKeyBase64 || !publicKeyBase64.trim()) {
    return {
      ok: false,
      code: "MISSING_PUBLIC_KEY",
      message: "This build does not have an update-signing public key configured.",
    };
  }

  const pubKeyBytes = decodeBase64(publicKeyBase64);
  if (!pubKeyBytes || pubKeyBytes.length !== 32) {
    return {
      ok: false,
      code: "INVALID_PUBLIC_KEY",
      message: "Embedded update-signing public key is malformed.",
    };
  }

  if (
    !rawEnvelope ||
    typeof rawEnvelope !== "object" ||
    typeof (rawEnvelope as Record<string, unknown>).statement !== "string" ||
    typeof (rawEnvelope as Record<string, unknown>).signature !== "string"
  ) {
    return {
      ok: false,
      code: "INVALID_ENVELOPE",
      message: "Update manifest envelope is missing statement or signature.",
    };
  }

  const { statement, signature } = rawEnvelope as SignedUpdateManifestEnvelope;
  const sigBytes = decodeBase64(signature);
  if (!sigBytes || sigBytes.length !== 64) {
    return {
      ok: false,
      code: "INVALID_SIGNATURE",
      message: "Update manifest signature is not a valid 64-byte Ed25519 signature.",
    };
  }

  const msgBytes = new TextEncoder().encode(statement);
  let validSig = false;
  try {
    validSig = ed25519.verify(sigBytes, msgBytes, pubKeyBytes);
  } catch {
    validSig = false;
  }
  if (!validSig) {
    return {
      ok: false,
      code: "INVALID_SIGNATURE",
      message: "Update manifest signature verification failed.",
    };
  }

  let parsed: Record<string, unknown>;
  try {
    const json = JSON.parse(statement) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      throw new Error("not object");
    }
    parsed = json as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      code: "INVALID_STATEMENT",
      message: "Update manifest statement is not valid JSON.",
    };
  }

  if (parsed.type !== UPDATE_STATEMENT_TYPE) {
    return {
      ok: false,
      code: "INVALID_STATEMENT",
      message: `Unexpected update statement type: ${String(parsed.type)}`,
    };
  }

  const channel = typeof parsed.channel === "string" ? parsed.channel.trim().toLowerCase() : "";
  if (!/^[a-z0-9_-]{1,32}$/.test(channel) || channel !== expectedChannel.toLowerCase()) {
    return {
      ok: false,
      code: "INVALID_STATEMENT",
      message: `Update manifest channel mismatch (expected ${expectedChannel}).`,
    };
  }

  const versionName = typeof parsed.versionName === "string" ? parsed.versionName.trim() : "";
  const versionCode = typeof parsed.versionCode === "number" ? parsed.versionCode : NaN;
  const minSupportedVersionCode =
    typeof parsed.minSupportedVersionCode === "number" ? parsed.minSupportedVersionCode : 1;
  const apkSha256 = typeof parsed.apkSha256 === "string" ? parsed.apkSha256.trim().toLowerCase() : "";
  const apkSizeBytes = typeof parsed.apkSizeBytes === "number" ? parsed.apkSizeBytes : NaN;
  const apkPath = typeof parsed.apkPath === "string" ? parsed.apkPath.trim() : "";
  const publishedAt = typeof parsed.publishedAt === "string" ? parsed.publishedAt : "";
  const releaseNotes = typeof parsed.releaseNotes === "string" ? parsed.releaseNotes : "";

  if (!versionName || !Number.isInteger(versionCode) || versionCode <= 0) {
    return {
      ok: false,
      code: "INVALID_STATEMENT",
      message: "Update manifest has invalid versionName or versionCode.",
    };
  }
  if (!/^[0-9a-f]{64}$/.test(apkSha256)) {
    return {
      ok: false,
      code: "INVALID_STATEMENT",
      message: "Update manifest apkSha256 must be a 64-character hex SHA-256 digest.",
    };
  }
  if (!Number.isInteger(apkSizeBytes) || apkSizeBytes <= 0) {
    return {
      ok: false,
      code: "INVALID_STATEMENT",
      message: "Update manifest apkSizeBytes must be a positive integer.",
    };
  }
  if (apkPath !== `/v1/updates/apk/${versionCode}`) {
    return {
      ok: false,
      code: "INVALID_STATEMENT",
      message: "Update manifest apkPath must match /v1/updates/apk/<versionCode>.",
    };
  }

  if (versionCode < currentVersionCode) {
    return {
      ok: false,
      code: "ROLLBACK_REJECTED",
      message: `Refusing downgrade from versionCode ${currentVersionCode} to ${versionCode}.`,
    };
  }

  return {
    ok: true,
    isNewer: versionCode > currentVersionCode,
    manifest: {
      type: UPDATE_STATEMENT_TYPE,
      channel,
      versionName,
      versionCode,
      minSupportedVersionCode,
      apkSha256,
      apkSizeBytes,
      apkPath,
      publishedAt,
      releaseNotes,
    },
  };
}
