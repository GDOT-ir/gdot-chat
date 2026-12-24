import { describe, expect, it, vi } from "vitest";

import {
  AccountExportValidationError,
  AccountsApi,
  parseAccountExportJson,
  validateAccountExport,
  type AccountExportDto,
  type DeleteAccountRequest,
} from "@/lib/api/accounts-api";
import type { ApiClient } from "@/lib/api/api-client";
import type { LoginChallenge } from "@/lib/api/auth-api";
import {
  ACCOUNT_DELETE_DOMAIN,
  accountDeleteChallengeMessage,
  ChallengeLoginError,
  loginChallengeMessage,
  signAccountDeleteChallenge,
  type AccountDeleteChallengeProof,
  type ChallengeSigner,
} from "@/lib/auth/challenge-login";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { getSignalCryptoProvider } from "@/lib/crypto/resolve-signal-provider";
import { DSK_ALIAS, HardwareKeys } from "@/lib/identity/hardware-keys";
import { verifyP256 } from "@/lib/identity/signatures";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

import {
  ACCOUNT_EXPORT_FILENAME,
  createDeviceStepUpProofProvider,
  deleteAccountFlow,
  exportAndShareAccountData,
  matchesConfirmUsername,
  normalizeConfirmUsername,
} from "./account-lifecycle";

function sampleExport(): AccountExportDto {
  return {
    schemaVersion: 2,
    exportedAtUtc: "2026-12-24T12:00:00Z",
    e2eeNotice: "GDOT Chat uses end-to-end encryption.",
    account: {
      userId: "11111111-1111-1111-1111-111111111111",
      username: "alice",
      createdAtUtc: "2026-12-01T00:00:00Z",
      currentDeviceListVersion: 1,
      hasMasterIdentityKey: true,
      hasUserSigningKey: true,
    },
    devices: [],
    deviceLists: [],
    groups: [],
    pendingEnvelopesCount: 2,
    historyBlobs: [],
    attachments: [],
    complete: true,
  };
}

function sampleProof(): AccountDeleteChallengeProof {
  return {
    challengeId: "22222222-2222-2222-2222-222222222222",
    nonceBase64: bytesToBase64(new Uint8Array(32).fill(7)),
    identitySignatureBase64: "aWRzaWc=",
    dskSignatureBase64: "ZHNrc2ln",
  };
}

async function makeDeviceSigner() {
  const native = new MemoryNativeKeyBackend("SE");
  const hw = new HardwareKeys({ native, software: new SoftwareKeyBackend(new MemorySecretStorage()) });
  const dsk = await hw.createSigningKey(DSK_ALIAS);
  const pair = await getSignalCryptoProvider().generateEcKeyPair();
  const deviceId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const privCopy = pair.privateKey.slice();
  const signer: ChallengeSigner = {
    deviceId,
    identityPrivateKey: async () => privCopy,
    hardwareKeys: hw,
    expectedOrigin: "gdot-chat",
  };
  return { signer, userId, deviceId, privCopy, identityPublic: pair.publicKey, dskPublic: dsk.publicKey };
}

function makeChallenge(origin = "gdot-chat"): LoginChallenge {
  return {
    challengeId: crypto.randomUUID(),
    nonceBase64: bytesToBase64(crypto.getRandomValues(new Uint8Array(32))),
    issuedAtMs: Date.now(),
    expiresAtMs: Date.now() + 120_000,
    origin,
  };
}

describe("SEC-22 / SEC-24 AccountsApi & account-lifecycle", () => {
  it("AccountsApi calls GET /accounts/me/export as text, validates, and calls DELETE /accounts/me with signed step-up body", async () => {
    const mockGetText = vi.fn().mockResolvedValue(JSON.stringify(sampleExport()));
    const mockDelete = vi.fn().mockResolvedValue({ deleted: true, deletedAtUtc: "2026-12-24T12:01:00Z" });
    const api = new AccountsApi({ getText: mockGetText, delete: mockDelete } as unknown as ApiClient);

    const exported = await api.exportMyAccountData();
    expect(mockGetText).toHaveBeenCalledWith("/accounts/me/export");
    expect(exported.schemaVersion).toBe(2);
    expect(exported.complete).toBe(true);
    expect(exported.account.username).toBe("alice");

    const req: DeleteAccountRequest = { confirmUsername: "alice", ...sampleProof() };
    const del = await api.deleteMyAccount(req);
    expect(mockDelete).toHaveBeenCalledWith("/accounts/me", req);
    expect(del.deleted).toBe(true);
  });

  it("normalizes and matches confirmation usernames safely", () => {
    expect(normalizeConfirmUsername("  @@Alice  ")).toBe("Alice");
    expect(matchesConfirmUsername("alice", "alice")).toBe(true);
    expect(matchesConfirmUsername("  @ALICE ", "alice")).toBe(true);
    expect(matchesConfirmUsername("bob", "alice")).toBe(false);
    expect(matchesConfirmUsername("   ", "alice")).toBe(false);
    expect(matchesConfirmUsername("alice", null)).toBe(true);
    expect(matchesConfirmUsername("", null)).toBe(false);
  });

  it("accountDeleteChallengeMessage is domain-separated from login and binds user, device, origin, and issuedAtMs", () => {
    const nonce = new Uint8Array(32).fill(0x42);
    const userA = "11111111-2222-3333-4444-555555555555";
    const userB = "99999999-2222-3333-4444-555555555555";
    const devA = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const devB = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";
    const issuedAtMs = 1_766_572_800_000;

    const delMsg = accountDeleteChallengeMessage(nonce, userA, devA, "gdot-chat", issuedAtMs);
    const loginMsg = loginChallengeMessage(nonce, devA, "gdot-chat", issuedAtMs);

    expect(new TextDecoder().decode(delMsg.slice(0, ACCOUNT_DELETE_DOMAIN.length))).toBe("gdot-account-delete-v1");
    expect(Buffer.from(delMsg).equals(Buffer.from(loginMsg))).toBe(false);
    expect(Buffer.from(delMsg).equals(Buffer.from(accountDeleteChallengeMessage(nonce, userB, devA, "gdot-chat", issuedAtMs)))).toBe(false);
    expect(Buffer.from(delMsg).equals(Buffer.from(accountDeleteChallengeMessage(nonce, userA, devB, "gdot-chat", issuedAtMs)))).toBe(false);
    expect(Buffer.from(delMsg).equals(Buffer.from(accountDeleteChallengeMessage(nonce, userA, devA, "evil.example", issuedAtMs)))).toBe(false);
    expect(Buffer.from(delMsg).equals(Buffer.from(accountDeleteChallengeMessage(nonce, userA, devA, "gdot-chat", issuedAtMs + 1)))).toBe(false);
  });

  it("signAccountDeleteChallenge produces valid XEdDSA + P-256 signatures, zeroizes key, and rejects wrong origin / missing key", async () => {
    const d = await makeDeviceSigner();
    const ch = makeChallenge();
    const proof = await signAccountDeleteChallenge(ch, d.userId, d.signer);

    expect(proof.challengeId).toBe(ch.challengeId);
    expect(proof.nonceBase64).toBe(ch.nonceBase64);
    expect(d.privCopy.every((b) => b === 0)).toBe(true);

    const msg = accountDeleteChallengeMessage(base64ToBytes(ch.nonceBase64), d.userId, d.deviceId, ch.origin, ch.issuedAtMs);
    expect(await getSignalCryptoProvider().xeddsaVerify(d.identityPublic, msg, base64ToBytes(proof.identitySignatureBase64))).toBe(true);
    expect(verifyP256(d.dskPublic, msg, base64ToBytes(proof.dskSignatureBase64))).toBe(true);

    await expect(signAccountDeleteChallenge(makeChallenge("evil.example"), d.userId, d.signer)).rejects.toThrow(ChallengeLoginError);
    await expect(
      signAccountDeleteChallenge(makeChallenge(), d.userId, { ...d.signer, identityPrivateKey: async () => null }),
    ).rejects.toThrow(ChallengeLoginError);
  });

  it("createDeviceStepUpProofProvider fetches a fresh challenge and signs it for the active user/device", async () => {
    const d = await makeDeviceSigner();
    const ch = makeChallenge();
    const createChallenge = vi.fn(async () => ch);

    const getProof = createDeviceStepUpProofProvider({
      authApi: { createChallenge },
      getUserId: async () => d.userId,
      getSigner: async () => d.signer,
    });
    const proof = await getProof();

    expect(createChallenge).toHaveBeenCalledWith(d.deviceId);
    expect(proof.challengeId).toBe(ch.challengeId);

    const missingKeys = createDeviceStepUpProofProvider({
      authApi: { createChallenge },
      getUserId: async () => d.userId,
      getSigner: async () => null,
    });
    await expect(missingKeys()).rejects.toThrow(/device signing keys are unavailable/i);
  });

  it("exportAndShareAccountData fetches JSON and invokes share sheet helper", async () => {
    const dto = sampleExport();
    const shareJsonFile = vi.fn(async () => undefined);
    const out = await exportAndShareAccountData({
      accountsApi: { exportMyAccountData: vi.fn().mockResolvedValue(dto) },
      fileIo: { shareJsonFile },
    });

    expect(out).toEqual(dto);
    expect(shareJsonFile).toHaveBeenCalledTimes(1);
    expect(shareJsonFile).toHaveBeenCalledWith(ACCOUNT_EXPORT_FILENAME, JSON.stringify(dto, null, 2));
  });


  it("PERF-19: rejects truncated JSON, missing/false complete marker, wrong schemaVersion, and missing sections without sharing any file", async () => {
    const valid = sampleExport();
    const validJson = JSON.stringify(valid);
    const shareJsonFile = vi.fn(async () => undefined);

    // Truncated JSON right before complete marker.
    const cutBeforeComplete = validJson.slice(0, validJson.indexOf(',"complete":true}'));
    expect(() => parseAccountExportJson(cutBeforeComplete)).toThrow(AccountExportValidationError);
    expect(() => parseAccountExportJson(cutBeforeComplete)).toThrow(/incomplete or corrupted/i);

    // Empty body.
    expect(() => parseAccountExportJson("")).toThrow(AccountExportValidationError);

    // Valid JSON but missing complete marker.
    const withoutComplete: Record<string, unknown> = { ...valid };
    delete withoutComplete.complete;
    expect(() => parseAccountExportJson(JSON.stringify(withoutComplete))).toThrow(/did not finish completely/i);
    await expect(
      exportAndShareAccountData({
        accountsApi: { exportMyAccountData: vi.fn().mockResolvedValue(withoutComplete as unknown as AccountExportDto) },
        fileIo: { shareJsonFile },
      }),
    ).rejects.toThrow(AccountExportValidationError);

    // Valid JSON with complete: false.
    const incomplete = { ...valid, complete: false };
    expect(() => validateAccountExport(incomplete)).toThrow(/did not finish completely/i);

    // Wrong schemaVersion (old v1, future v3, missing).
    expect(() => parseAccountExportJson(JSON.stringify({ ...valid, schemaVersion: 1 }))).toThrow(/version 1/i);
    expect(() => parseAccountExportJson(JSON.stringify({ ...valid, schemaVersion: 3 }))).toThrow(/version 3/i);
    const noVersion: Record<string, unknown> = { ...valid };
    delete noVersion.schemaVersion;
    expect(() => validateAccountExport(noVersion)).toThrow(/unknown version/i);

    // Missing required array section.
    const missingAttachments: Record<string, unknown> = { ...valid };
    delete missingAttachments.attachments;
    expect(() => validateAccountExport(missingAttachments)).toThrow(/missing required data/i);

    // AccountsApi rejects truncated stream body before returning.
    const brokenApi = new AccountsApi({
      getText: vi.fn().mockResolvedValue(validJson.slice(0, 40)),
    } as unknown as ApiClient);
    await expect(
      exportAndShareAccountData({
        accountsApi: brokenApi,
        fileIo: { shareJsonFile },
      }),
    ).rejects.toThrow(AccountExportValidationError);

    expect(shareJsonFile).not.toHaveBeenCalled();
  });

  it("deleteAccountFlow acquires step-up proof, calls server delete, and wipes local ONLY on confirmed deletion", async () => {
    const order: string[] = [];
    const proof = sampleProof();
    const getStepUpProof = vi.fn(async () => {
      order.push("step-up");
      return proof;
    });
    const deleteMyAccount = vi.fn(async (body: DeleteAccountRequest) => {
      order.push("server:" + body.confirmUsername);
      expect(body).toEqual({ confirmUsername: "Alice", ...proof });
      return { deleted: true, deletedAtUtc: "2026-12-24T12:02:00Z" };
    });
    const wipeLocal = vi.fn(async () => {
      order.push("local-wipe");
      return { server: "no-session" as const, failures: [] };
    });

    const result = await deleteAccountFlow({
      confirmUsername: " @Alice ",
      accountsApi: { deleteMyAccount },
      getStepUpProof,
      wipeLocal,
    });

    expect(order).toEqual(["step-up", "server:Alice", "local-wipe"]);
    expect(result.server.deleted).toBe(true);
    expect(wipeLocal).toHaveBeenCalledTimes(1);
  });

  it("deleteAccountFlow never deletes or wipes local storage when step-up, username, or server deletion fails", async () => {
    const wipeLocal = vi.fn(async () => ({ server: "no-session" as const, failures: [] }));
    const deleteMyAccount = vi.fn();

    // Step-up failure stops before calling DELETE /accounts/me or wiping local.
    await expect(
      deleteAccountFlow({
        confirmUsername: "alice",
        accountsApi: { deleteMyAccount },
        getStepUpProof: vi.fn().mockRejectedValue(new Error("HARDWARE_FAILED")),
        wipeLocal,
      }),
    ).rejects.toThrow("HARDWARE_FAILED");
    expect(deleteMyAccount).not.toHaveBeenCalled();
    expect(wipeLocal).not.toHaveBeenCalled();

    // Server error leaves local untouched.
    await expect(
      deleteAccountFlow({
        confirmUsername: "alice",
        accountsApi: { deleteMyAccount: vi.fn().mockRejectedValue(new Error("Network error")) },
        getStepUpProof: vi.fn().mockResolvedValue(sampleProof()),
        wipeLocal,
      }),
    ).rejects.toThrow("Network error");
    expect(wipeLocal).not.toHaveBeenCalled();

    // Unconfirmed response leaves local untouched.
    await expect(
      deleteAccountFlow({
        confirmUsername: "alice",
        accountsApi: { deleteMyAccount: vi.fn().mockResolvedValue({ deleted: false, deletedAtUtc: "" }) },
        getStepUpProof: vi.fn().mockResolvedValue(sampleProof()),
        wipeLocal,
      }),
    ).rejects.toThrow(/did not confirm/i);
    expect(wipeLocal).not.toHaveBeenCalled();

    // Blank username fails before step-up.
    const getStepUpProof = vi.fn();
    await expect(
      deleteAccountFlow({
        confirmUsername: "   ",
        accountsApi: { deleteMyAccount },
        getStepUpProof,
        wipeLocal,
      }),
    ).rejects.toThrow(/enter your username/i);
    expect(getStepUpProof).not.toHaveBeenCalled();
    expect(wipeLocal).not.toHaveBeenCalled();
  });
});
