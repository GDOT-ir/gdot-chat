/**
 * Account export file IO with the real Expo File type: Expo 58 `File.write` is asynchronous, so
 * the export must be fully written before the share sheet reads it. Uses the in-memory Expo file-system stub with isolated random file names.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetFileSystemStub } from "@/lib/test/expo-file-system-stub";
import * as Sharing from "expo-sharing";
import { Directory, File, Paths } from "expo-file-system";
import { ACCOUNT_EXPORT_TMP_DIR, accountExportFileIo, clearAccountExportCache } from "./account-export-io";

vi.mock("expo-sharing", () => ({
  isAvailableAsync: vi.fn(async () => true),
  shareAsync: vi.fn(async () => {}),
}));
vi.mock("react-native", () => ({ Share: { share: vi.fn(async () => ({ action: "sharedAction" })) } }));


beforeEach(() => {
  __resetFileSystemStub();
  vi.mocked(Sharing.shareAsync).mockReset();
  vi.mocked(Sharing.shareAsync).mockResolvedValue(undefined);
});

describe("account export writes before sharing", () => {
  it("the shared export file holds the complete JSON of random size when the share sheet opens", async () => {
    const payload = JSON.stringify({
      userId: "u-" + randomUUID(),
      blob: randomUUID().repeat(200 + Math.floor(Math.random() * 2000)),
    });
    const name = "export-" + randomUUID().slice(0, 8) + ".json";
    let seen: string | null = null;
    vi.mocked(Sharing.shareAsync).mockImplementation(async (uri: string) => {
      seen = await new File(uri).text();
    });

    await accountExportFileIo.shareJsonFile(name, payload);

    expect(Sharing.shareAsync).toHaveBeenCalledTimes(1);
    expect(seen).toBe(payload);
    // SEC-27: plaintext temp file and its empty folder are removed afterwards.
    const dir = new Directory(Paths.cache, ACCOUNT_EXPORT_TMP_DIR);
    expect(dir.exists).toBe(false);
  });

  it("waits for an asynchronous write to finish before opening the share sheet", async () => {
    const payload = JSON.stringify({ marker: randomUUID() });
    const proto = File.prototype as unknown as { write?: (c: string) => Promise<void> | void };
    const original = proto.write;
    let finished = false;
    proto.write = async function (this: File, contents: string) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      original!.call(this, contents);
      finished = true;
    };
    let finishedWhenShared: boolean | null = null;
    vi.mocked(Sharing.shareAsync).mockImplementation(async () => {
      finishedWhenShared = finished;
    });
    try {
      await accountExportFileIo.shareJsonFile("export-" + randomUUID().slice(0, 8) + ".json", payload);
    } finally {
      proto.write = original;
    }
    expect(finishedWhenShared).toBe(true);
  });

  it("clearAccountExportCache removes the export folder and is a no-op when absent", async () => {
    await expect(clearAccountExportCache()).resolves.toBeUndefined();
    const dir = new Directory(Paths.cache, ACCOUNT_EXPORT_TMP_DIR);
    dir.create();
    const f = new File(Paths.cache, ACCOUNT_EXPORT_TMP_DIR, "leftover-" + randomUUID() + ".json");
    f.create();
    await clearAccountExportCache();
    expect(new Directory(Paths.cache, ACCOUNT_EXPORT_TMP_DIR).exists).toBe(false);
  });
});
