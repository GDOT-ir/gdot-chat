import { beforeEach, describe, expect, it, vi } from "vitest";

import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { Share } from "react-native";

import {
  __fileSystemStubPaths,
  __resetFileSystemStub,
} from "@/lib/test/expo-file-system-stub";

import { ACCOUNT_EXPORT_TMP_DIR, accountExportFileIo, clearAccountExportCache } from "./account-export-io";

const EXPORT_DIR = "file:///cache/" + ACCOUNT_EXPORT_TMP_DIR;
const EXPORT_FILE = EXPORT_DIR + "/gdot-account-export.json";

function seedLeftoverExport(name = "gdot-account-export.json"): void {
  const dir = new Directory(Paths.cache, ACCOUNT_EXPORT_TMP_DIR);
  if (!dir.exists) dir.create();
  const f = new File(Paths.cache, ACCOUNT_EXPORT_TMP_DIR, name);
  f.create();
  f.write('{"leftover":true}');
}

beforeEach(() => {
  __resetFileSystemStub();
  vi.restoreAllMocks();
  vi.spyOn(Sharing, "isAvailableAsync").mockResolvedValue(true);
  vi.spyOn(Sharing, "shareAsync").mockResolvedValue(undefined);
});

describe("SEC-27 accountExportFileIo.shareJsonFile", () => {
  it("writes to cache/gdot-account-export/<safe-filename>, shares it, and deletes the temp file afterwards", async () => {
    let existedDuringShare = false;
    let contentDuringShare = "";
    vi.spyOn(Sharing, "shareAsync").mockImplementation(async (uri) => {
      const f = new File(uri);
      existedDuringShare = f.exists;
      contentDuringShare = await f.text();
    });

    await accountExportFileIo.shareJsonFile("../gdot account/export.json", '{"userId":"u1"}');

    expect(Sharing.shareAsync).toHaveBeenCalledTimes(1);
    expect(Sharing.shareAsync).toHaveBeenCalledWith(
      EXPORT_DIR + "/.._gdot_account_export.json",
      expect.objectContaining({ mimeType: "application/json" }),
    );
    expect(existedDuringShare).toBe(true);
    expect(contentDuringShare).toBe('{"userId":"u1"}');
    // finally: the plaintext file and its (now empty) temp directory are gone.
    expect(__fileSystemStubPaths()).toEqual([]);
  });

  it("still deletes the temp file when Sharing.shareAsync rejects, and rethrows the original share error", async () => {
    const shareError = new Error("share sheet failed");
    let existedDuringShare = false;
    vi.spyOn(Sharing, "shareAsync").mockImplementation(async (uri) => {
      existedDuringShare = new File(uri).exists;
      throw shareError;
    });

    await expect(accountExportFileIo.shareJsonFile("gdot-account-export.json", "{}")).rejects.toBe(shareError);

    expect(existedDuringShare).toBe(true);
    expect(new File(EXPORT_FILE).exists).toBe(false);
    expect(__fileSystemStubPaths()).toEqual([]);
  });

  it("a failure while deleting the temp file never masks the share result", async () => {
    const realDelete = File.prototype.delete;
    vi.spyOn(File.prototype, "delete").mockImplementation(function (this: File) {
      if (shared) throw new Error("EBUSY");
      realDelete.call(this);
    });

    let shared = false;
    vi.spyOn(Sharing, "shareAsync").mockImplementation(async () => {
      shared = true;
    });
    await expect(accountExportFileIo.shareJsonFile("gdot-account-export.json", "{}")).resolves.toBeUndefined();

    shared = false;
    const shareError = new Error("share failed");
    vi.spyOn(Sharing, "shareAsync").mockImplementation(async () => {
      shared = true;
      throw shareError;
    });
    await expect(accountExportFileIo.shareJsonFile("gdot-account-export.json", "{}")).rejects.toBe(shareError);
  });

  it("replaces a stale export with the same name before writing the new one", async () => {
    seedLeftoverExport();
    let contentDuringShare = "";
    vi.spyOn(Sharing, "shareAsync").mockImplementation(async (uri) => {
      contentDuringShare = await new File(uri).text();
    });
    await accountExportFileIo.shareJsonFile("gdot-account-export.json", '{"fresh":true}');
    expect(contentDuringShare).toBe('{"fresh":true}');
    expect(__fileSystemStubPaths()).toEqual([]);
  });

  it("fallback (file sharing unavailable): shares the JSON text and writes no temp file", async () => {
    vi.spyOn(Sharing, "isAvailableAsync").mockResolvedValue(false);
    const share = vi.spyOn(Share, "share").mockResolvedValue({ action: "sharedAction" } as never);
    await accountExportFileIo.shareJsonFile("gdot-account-export.json", '{"a":1}');
    expect(share).toHaveBeenCalledWith({ title: "gdot-account-export.json", message: '{"a":1}' });
    expect(Sharing.shareAsync).not.toHaveBeenCalled();
    expect(__fileSystemStubPaths()).toEqual([]);
  });
});

describe("SEC-27 clearAccountExportCache", () => {
  it("removes cache/gdot-account-export/ and every file in it when it exists", async () => {
    seedLeftoverExport();
    seedLeftoverExport("older-export.json");
    new Directory(Paths.cache, "unrelated").create();
    expect(__fileSystemStubPaths()).toContain(EXPORT_FILE);

    await clearAccountExportCache();

    expect(new Directory(EXPORT_DIR).exists).toBe(false);
    expect(__fileSystemStubPaths()).toEqual(["file:///cache/unrelated"]);
  });

  it("is a clean no-op when the directory is absent", async () => {
    await expect(clearAccountExportCache()).resolves.toBeUndefined();
    expect(__fileSystemStubPaths()).toEqual([]);
  });

  it("propagates a real delete failure (so destructive sign-out can record it)", async () => {
    seedLeftoverExport();
    vi.spyOn(Directory.prototype, "delete").mockImplementation(() => {
      throw new Error("EACCES");
    });
    await expect(clearAccountExportCache()).rejects.toThrow("EACCES");
  });
});
