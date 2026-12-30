/**
 * Cleaned-up native file IO paths (Expo file-system cast guard): the media directory helpers,
 * temporary playback copies, SQLite sidecar removal and profile directory wipe now use the real
 * Expo File/Directory types. Runs against the disk-backed Expo SDK 58 fake with isolated,
 * randomly named fixtures.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  Directory,
  Paths,
  cleanupDisk,
  diskBytes,
  diskPath,
  resetDisk,
  seedFile,
} from "@/lib/test/native-expo-fs";
import { patternBytes } from "@/lib/test/media-fixtures";
import { removeSqliteSidecarFiles } from "@/lib/db/sqlite-sidecar-files.native";
import { createNativeVaultFileAccess, wipeMediaPlaybackTemp } from "@/lib/media/chunk-file.native";
import { profileWipeIo } from "@/lib/servers/profile-wipe-io.native";

vi.mock("expo-file-system", async () => await import("@/lib/test/native-expo-fs"));
vi.mock("@/lib/media/chunk-file", async () => await import("@/lib/media/chunk-file.native"));

const sqliteDir = vi.hoisted(() => ({ value: "" as string }));
vi.mock("expo-sqlite", () => ({
  get defaultDatabaseDirectory() {
    return sqliteDir.value;
  },
  deleteDatabaseAsync: vi.fn(async () => {}),
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getAllKeys: vi.fn(async () => []), multiRemove: vi.fn(async () => {}) },
}));
vi.mock("expo-secure-store", async (importOriginal) => ({ ...(await importOriginal<object>()), deleteItemAsync: vi.fn(async () => {}) }));


const data = (n: number) => patternBytes(n, 1 + Math.floor(Math.random() * 10000));
const bytes = (b: Uint8Array) => Buffer.from(b);

beforeEach(() => {
  resetDisk();
});

afterEach(() => {
  cleanupDisk();
});

describe("native media directories with real Expo Directory types", () => {
  it("creates media folders on demand and lists durable and temporary files by uri", async () => {
    const access = createNativeVaultFileAccess();
    const id = randomUUID();
    const durable = data(64);
    const durableUri = await (async () => {
      const uri = access.durableUri(id);
      await access.writeFileBytes(uri, durable);
      return uri;
    })();
    expect(bytes(diskBytes(durableUri))).toEqual(bytes(durable));
    expect(await access.listDurableFiles()).toEqual([durableUri]);

    const tmpBytes = data(40);
    const tmpUri = await access.writeTmpNamedFile!(id, "clip-" + randomUUID().slice(0, 6) + ".mp4", tmpBytes);
    expect(bytes(diskBytes(tmpUri))).toEqual(bytes(tmpBytes));
    // Named temporary copies live in a per-attachment folder inside the temp root.
    const tmpRoot = tmpUri.slice(0, tmpUri.lastIndexOf("/", tmpUri.lastIndexOf("/") - 1));
    expect(await access.listTmpFiles()).toContain(tmpRoot + "/" + id);

    await access.deleteTmpForAttachment!(id);
    expect(await access.listTmpFiles()).not.toContain(tmpUri);
    expect(fs.existsSync(diskPath(tmpUri))).toBe(false);
    // Durable media is untouched by temporary cleanup.
    expect(bytes(diskBytes(durableUri))).toEqual(bytes(durable));
  });

  it("deleting a temporary folder that does not exist is a no-op", async () => {
    const access = createNativeVaultFileAccess();
    await expect(access.deleteTmpForAttachment!(randomUUID())).resolves.toBeUndefined();
  });

  it("wipeMediaPlaybackTemp removes every temporary playback file and counts them", async () => {
    const access = createNativeVaultFileAccess();
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const uris: string[] = [];
    for (const id of ids) uris.push(await access.writeTmpNamedFile!(id, "v.mp4", data(16)));
    const removed = await wipeMediaPlaybackTemp();
    expect(removed).toBeGreaterThanOrEqual(ids.length);
    for (const uri of uris) expect(fs.existsSync(diskPath(uri))).toBe(false);
    expect(await wipeMediaPlaybackTemp()).toBe(0);
  });
});

describe("SQLite sidecar removal with real Expo File type", () => {
  it("removes existing -wal/-shm/-journal files of only the named database and counts them", async () => {
    sqliteDir.value = diskPath(Paths.document.uri) + "/SQLite-" + randomUUID().slice(0, 8);
    fs.mkdirSync(sqliteDir.value, { recursive: true });
    const db = "profile-" + randomUUID().slice(0, 8) + ".db";
    const other = "other-" + randomUUID().slice(0, 8) + ".db";
    for (const suffix of ["-wal", "-shm"]) fs.writeFileSync(path.join(sqliteDir.value, db + suffix), "x");
    fs.writeFileSync(path.join(sqliteDir.value, other + "-wal"), "y");
    fs.writeFileSync(path.join(sqliteDir.value, db), "main");

    const removed = await removeSqliteSidecarFiles(db);

    expect(removed).toBe(2);
    expect(fs.existsSync(path.join(sqliteDir.value, db + "-wal"))).toBe(false);
    expect(fs.existsSync(path.join(sqliteDir.value, db + "-shm"))).toBe(false);
    expect(fs.existsSync(path.join(sqliteDir.value, other + "-wal"))).toBe(true);
    expect(fs.existsSync(path.join(sqliteDir.value, db))).toBe(true);
  });

  it("returns 0 when the database directory is unknown", async () => {
    sqliteDir.value = "";
    await expect(removeSqliteSidecarFiles("anything.db")).resolves.toBe(0);
  });
});

describe("profile directory wipe with real Expo Directory type", () => {
  it("deletes an existing profile directory with its contents and ignores a missing one", async () => {
    const io = profileWipeIo({ deleteAll: async () => {} });
    const name = "profile-media-" + randomUUID().slice(0, 8);
    const dir = new Directory(Paths.document, name);
    dir.create();
    const uri = seedFile("unused-" + randomUUID() + ".bin", data(4));
    fs.writeFileSync(path.join(diskPath(dir.uri), "inside.bin"), "z");
    expect(dir.exists).toBe(true);

    await io.deleteDirectory("document", name);
    expect(new Directory(Paths.document, name).exists).toBe(false);
    await expect(io.deleteDirectory("cache", "missing-" + randomUUID())).resolves.toBeUndefined();
    expect(fs.existsSync(diskPath(uri))).toBe(true);
  });
});
