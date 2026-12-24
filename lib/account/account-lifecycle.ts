import type { AccountExportDto, AccountsApi, DeleteAccountResponse } from "@/lib/api/accounts-api";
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
 * SEC-22: fetches the authenticated user's GDPR metadata export from the server,
 * serializes it as formatted JSON, and hands it to the platform share/save sheet.
 */
export async function exportAndShareAccountData(deps: {
  accountsApi: Pick<AccountsApi, "exportMyAccountData">;
  fileIo: AccountExportFileIo;
}): Promise<AccountExportDto> {
  const data = await deps.accountsApi.exportMyAccountData();
  const json = JSON.stringify(data, null, 2);
  await deps.fileIo.shareJsonFile(ACCOUNT_EXPORT_FILENAME, json);
  return data;
}

/**
 * SEC-22: deletes the account on the server FIRST and ONLY invokes local wipe
 * once the server confirms deletion. If the server call fails (offline, 400, 429, 5xx),
 * local device data is left untouched and the error is rethrown for display.
 */
export async function deleteAccountFlow(deps: {
  confirmUsername: string;
  accountsApi: Pick<AccountsApi, "deleteMyAccount">;
  wipeLocal: () => Promise<DestructiveSignOutResult>;
}): Promise<{ server: DeleteAccountResponse; local: DestructiveSignOutResult }> {
  const cleaned = normalizeConfirmUsername(deps.confirmUsername);
  if (!cleaned) {
    throw new Error("Please enter your username to confirm account deletion.");
  }
  const server = await deps.accountsApi.deleteMyAccount(cleaned);
  if (!server?.deleted) {
    throw new Error("Server did not confirm account deletion.");
  }
  const local = await deps.wipeLocal();
  return { server, local };
}
