import * as SQLite from "expo-sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SqlCipherDatabase } from "./database.native";

type MockHandle = {
  applyKeyFromNativeVaultAsync: ReturnType<typeof vi.fn>;
  applyKeyBytesAsync: ReturnType<typeof vi.fn>;
  execAsync: ReturnType<typeof vi.fn>;
  getFirstAsync: ReturnType<typeof vi.fn>;
  getAllAsync: ReturnType<typeof vi.fn>;
  runAsync: ReturnType<typeof vi.fn>;
  closeAsync: ReturnType<typeof vi.fn>;
};

const state = vi.hoisted(() => ({
  handle: null as MockHandle | null,
}));

vi.mock("expo-sqlite", async () => {
  const { vi: v } = await import("vitest");
  return {
    openDatabaseAsync: v.fn(async () => state.handle),
    deleteDatabaseAsync: v.fn(async () => 0),
  };
});

describe("SqlCipherDatabase D-03 openWithNativeVault", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.handle = {
      applyKeyFromNativeVaultAsync: vi.fn(async () => 0),
      applyKeyBytesAsync: vi.fn(async () => 0),
      execAsync: vi.fn(async () => 0),
      getFirstAsync: vi.fn(async () => ({ ok: 1 })),
      getAllAsync: vi.fn(async () => []),
      runAsync: vi.fn(async () => ({ changes: 0, lastInsertRowId: 0 })),
      closeAsync: vi.fn(async () => 0),
    };
  });

  it("calls applyKeyFromNativeVaultAsync with vault handle and profileId without touching applyKeyBytesAsync or PRAGMA key", async () => {
    const profileId = "0123456789abcdef0123456789abcdef";
    const db = new SqlCipherDatabase(async () => 0, profileId);

    await db.openWithNativeVault("nv-42");

    expect(SQLite.openDatabaseAsync).toHaveBeenCalledWith("gdot-p-" + profileId + ".db");
    expect(state.handle?.applyKeyFromNativeVaultAsync).toHaveBeenCalledTimes(1);
    expect(state.handle?.applyKeyFromNativeVaultAsync).toHaveBeenCalledWith("nv-42", profileId);
    expect(state.handle?.applyKeyBytesAsync).not.toHaveBeenCalled();

    const execSqls = (state.handle?.execAsync.mock.calls ?? []).map((c) => String(c[0]));
    expect(execSqls.some((s) => /PRAGMA\s+key/i.test(s))).toBe(false);
    expect(db.isOpen()).toBe(true);
  });

  it("fails clearly when the native SQLite build lacks applyKeyFromNativeVaultAsync", async () => {
    state.handle = {
      ...state.handle!,
      applyKeyFromNativeVaultAsync: undefined as unknown as ReturnType<typeof vi.fn>,
    };
    const db = new SqlCipherDatabase(async () => 0, "default");
    await expect(db.openWithNativeVault("nv-99")).rejects.toThrow(
      /Native key-vault SQLCipher bridge is unavailable/,
    );
    expect(db.isOpen()).toBe(false);
  });
});
