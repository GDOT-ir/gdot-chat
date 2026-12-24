import {
  validateAccountExport,
  type AccountExportDto,
  type AccountsApi,
  type DeleteAccountResponse,
} from "@/lib/api/accounts-api";
import type { AuthApi } from "@/lib/api/auth-api";
import {
  signAccountDeleteChallenge,
  type AccountDeleteChallengeProof,
  type ChallengeSigner,
} from "@/lib/auth/challenge-login";
import type { DestructiveSignOutResult } from "@/lib/session/destructive-sign-out";

export const ACCOUNT_EXPORT_FILENAME = "gdot-account-export.json";

export interface AccountExportFileIo {
  shareJsonFile(filename: string, json: string): Promise<void>;
}

/** Strips whitespace and an optional leading '@' for confirmation checks. */
export function normalizeConfirmUsername(value: string): string {
  return value.trim().replace(/^@+/, "");
}

/** Case-insensitive match matching the server's confirmation validation. */
export function matchesConfirmUsername(input: string, expectedUsername: string | null): boolean {
  const normalizedInput = normalizeConfirmUsername(input);
  if (!normalizedInput) return false;
  if (!expectedUsername) return true; // Let the server perform the authoritative check if profile lookup failed.
  return normalizedInput.toLowerCase() === normalizeConfirmUsername(expectedUsername).toLowerCase();
}

/**
 * SEC-24: builds a step-up proof provider that requests a fresh single-use auth challenge
 * for the active device and signs the domain-separated gdot-account-delete-v1 message with
 * both the Signal identity key (XEdDSA) and hardware DSK (P-256).
 */
export function createDeviceStepUpProofProvider(deps: {
  authApi: Pick<AuthApi, "createChallenge">;
  getUserId: () => Promise<string | null>;
  getSigner: () => Promise<ChallengeSigner | null>;
}): () => Promise<AccountDeleteChallengeProof> {
  return async () => {
    const [userId, signer] = await Promise.all([deps.getUserId(), deps.getSigner()]);
    if (!userId || !signer) {
      throw new Error("Your device signing keys are unavailable. Unlock your account and try again.");
    }
    const challenge = await deps.authApi.createChallenge(signer.deviceId);
    return signAccountDeleteChallenge(challenge, userId, signer);
  };
}

/**
 * SEC-22: fetches the authenticated user's GDPR metadata export from the server,
 * serializes it as formatted JSON, and hands it to the platform share/save sheet.
 */
export async function exportAndShareAccountData(deps: {
  accountsApi: Pick<AccountsApi, "exportMyAccountData">;
  fileIo: AccountExportFileIo;
}): Promise<AccountExportDto> {
  const raw = await deps.accountsApi.exportMyAccountData();
  // PERF-19: validate completeness and schema version before creating or sharing any file.
  const data = validateAccountExport(raw);
  const json = JSON.stringify(data, null, 2);
  await deps.fileIo.shareJsonFile(ACCOUNT_EXPORT_FILENAME, json);
  return data;
}

/**
 * SEC-22 / SEC-24: acquires a fresh device-key step-up proof, deletes the account on the server
 * FIRST, and ONLY invokes local wipe once the server confirms deletion. If challenge fetch,
 * signing, or the server call fails (offline, 400, 401, 403, 429, 5xx), local device data is
 * left untouched and the error is rethrown for display.
 */
export async function deleteAccountFlow(deps: {
  confirmUsername: string;
  accountsApi: Pick<AccountsApi, "deleteMyAccount">;
  getStepUpProof: () => Promise<AccountDeleteChallengeProof>;
  wipeLocal: () => Promise<DestructiveSignOutResult>;
}): Promise<{ server: DeleteAccountResponse; local: DestructiveSignOutResult }> {
  const cleaned = normalizeConfirmUsername(deps.confirmUsername);
  if (!cleaned) {
    throw new Error("Please enter your username to confirm account deletion.");
  }
  const proof = await deps.getStepUpProof();
  const server = await deps.accountsApi.deleteMyAccount({
    confirmUsername: cleaned,
    challengeId: proof.challengeId,
    nonceBase64: proof.nonceBase64,
    identitySignatureBase64: proof.identitySignatureBase64,
    dskSignatureBase64: proof.dskSignatureBase64,
  });
  if (!server?.deleted) {
    throw new Error("Server did not confirm account deletion.");
  }
  const local = await deps.wipeLocal();
  return { server, local };
}
