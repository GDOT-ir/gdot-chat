import { describe, expect, it, vi } from "vitest";

import { AccountsApi, type AccountExportDto } from "@/lib/api/accounts-api";
import type { ApiClient } from "@/lib/api/api-client";

import {
  ACCOUNT_EXPORT_FILENAME,
  deleteAccountFlow,
  exportAndShareAccountData,
  matchesConfirmUsername,
  normalizeConfirmUsername,
} from "./account-lifecycle";

function sampleExport(): AccountExportDto {
  return {
    schemaVersion: 1,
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
  };
}

describe("SEC-22 AccountsApi & account-lifecycle", () => {
  it("AccountsApi calls GET /accounts/me/export and DELETE /accounts/me with body", async () => {
    const mockGet = vi.fn().mockResolvedValue(sampleExport());
    const mockDelete = vi.fn().mockResolvedValue({ deleted: true, deletedAtUtc: "2026-12-24T12:01:00Z" });
    const api = new AccountsApi({ get: mockGet, delete: mockDelete } as unknown as ApiClient);

    const exported = await api.exportMyAccountData();
    expect(mockGet).toHaveBeenCalledWith("/accounts/me/export");
    expect(exported.account.username).toBe("alice");

    const del = await api.deleteMyAccount("alice");
    expect(mockDelete).toHaveBeenCalledWith("/accounts/me", { confirmUsername: "alice" });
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

  it("deleteAccountFlow calls server first and wipes local ONLY on confirmed deletion", async () => {
    const order: string[] = [];
    const deleteMyAccount = vi.fn(async (confirm: string) => {
      order.push("server:" + confirm);
      return { deleted: true, deletedAtUtc: "2026-12-24T12:02:00Z" };
    });
    const wipeLocal = vi.fn(async () => {
      order.push("local-wipe");
      return { server: "no-session" as const, failures: [] };
    });

    const result = await deleteAccountFlow({
      confirmUsername: " @Alice ",
      accountsApi: { deleteMyAccount },
      wipeLocal,
    });

    expect(order).toEqual(["server:Alice", "local-wipe"]);
    expect(result.server.deleted).toBe(true);
    expect(wipeLocal).toHaveBeenCalledTimes(1);
  });

  it("deleteAccountFlow never wipes local storage when server deletion fails", async () => {
    const wipeLocal = vi.fn(async () => ({ server: "no-session" as const, failures: [] }));
    await expect(
      deleteAccountFlow({
        confirmUsername: "alice",
        accountsApi: { deleteMyAccount: vi.fn().mockRejectedValue(new Error("Network error")) },
        wipeLocal,
      }),
    ).rejects.toThrow("Network error");
    expect(wipeLocal).not.toHaveBeenCalled();

    await expect(
      deleteAccountFlow({
        confirmUsername: "alice",
        accountsApi: { deleteMyAccount: vi.fn().mockResolvedValue({ deleted: false, deletedAtUtc: "" }) },
        wipeLocal,
      }),
    ).rejects.toThrow(/did not confirm/i);
    expect(wipeLocal).not.toHaveBeenCalled();

    await expect(
      deleteAccountFlow({
        confirmUsername: "   ",
        accountsApi: { deleteMyAccount: vi.fn() },
        wipeLocal,
      }),
    ).rejects.toThrow(/enter your username/i);
    expect(wipeLocal).not.toHaveBeenCalled();
  });
});
