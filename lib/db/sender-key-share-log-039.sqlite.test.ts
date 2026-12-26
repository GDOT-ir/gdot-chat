import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import {
  shareLogDeviceRef,
  sqlCipherSenderKeyShareLog,
} from "@/lib/session/sender-key-share-log";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
import { getBuildCrashTelemetryDsn, createCrashReporter } from "@/lib/telemetry/crash-reporter";
import { useSettingsStore } from "@/stores/settings-store";

const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const open: SqliteCliDatabase[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.deleteDatabase();
});

describe.skipIf(!hasSqlite)("SEC-69 migration 039 + sqlCipherSenderKeyShareLog", () => {
  it("upgrades 038 -> 039, round-trips entries, resets sharedWith on key rotation, serializes writes, and wipes cleanly", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(39);
    const db = new SqliteCliDatabase();
    open.push(db);
    await new MigrationRunner().runMigrations(db, { upTo: 38 });
    expect(
      await db.getFirst("SELECT name FROM sqlite_master WHERE name = 'sender_key_share_log'"),
    ).toBeNull();

    await new MigrationRunner().runMigrations(db);
    expect(
      await db.getFirst("SELECT name FROM sqlite_master WHERE name = 'sender_key_share_log'"),
    ).not.toBeNull();

    const log = sqlCipherSenderKeyShareLog(db);
    const localDev = randomUUID();
    const groupId = randomUUID();
    const refs = Array.from({ length: 8 }, () => shareLogDeviceRef(randomUUID(), randomUUID()));

    // Concurrent writes must all survive serialization.
    await Promise.all(refs.map((r) => log.recordShared(localDev, groupId, 1, [r])));
    expect(await log.sharedWith(localDev, groupId, 1)).toEqual(new Set(refs));

    // A new key id starts a fresh sharedWith set.
    expect(await log.sharedWith(localDev, groupId, 2)).toEqual(new Set());
    await log.recordShared(localDev, groupId, 2, [refs[0]!]);
    expect(await log.sharedWith(localDev, groupId, 2)).toEqual(new Set([refs[0]!]));

    // requestedAt round-trips timestamps per device ref.
    const now = Date.now();
    await log.recordRequested(localDev, groupId, [refs[0]!, refs[1]!], now);
    const asked = await log.requestedAt(localDev, groupId);
    expect(asked.get(refs[0]!)).toBe(now);
    expect(asked.get(refs[1]!)).toBe(now);

    // Clear wipes every row (sign-out / duress / wipe path).
    await log.clear();
    expect(await log.sharedWith(localDev, groupId, 2)).toEqual(new Set());
    expect((await log.requestedAt(localDev, groupId)).size).toBe(0);
  });
});

describe("SEC-69 crash reporter DSN comes from build config, not persisted settings", () => {
  it("reads EXPO_PUBLIC_CRASH_TELEMETRY_DSN and exposes no crashTelemetryDsn field on settings store", () => {
    const prev = process.env.EXPO_PUBLIC_CRASH_TELEMETRY_DSN;
    try {
      process.env.EXPO_PUBLIC_CRASH_TELEMETRY_DSN = "  https://buildkey@crash.build.test/7  ";
      expect(getBuildCrashTelemetryDsn()).toBe("https://buildkey@crash.build.test/7");
      const reporter = createCrashReporter({
        storage: {
          getItem: async () => null,
          setItem: async () => {},
          removeItem: async () => {},
        },
      });
      expect(reporter.getConfiguredDsn()).toBe("https://buildkey@crash.build.test/7");
      expect("crashTelemetryDsn" in useSettingsStore.getState()).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.EXPO_PUBLIC_CRASH_TELEMETRY_DSN;
      else process.env.EXPO_PUBLIC_CRASH_TELEMETRY_DSN = prev;
    }
  });

  it("strips stale crashTelemetryDsn during Zustand persist migrate", () => {
    const migrate = useSettingsStore.persist.getOptions().migrate;
    expect(typeof migrate).toBe("function");
    const migrated = migrate!(
      { toggles: { "crash-telemetry": true }, crashTelemetryDsn: "https://old@evil.test/1" },
      1,
    ) as Record<string, unknown>;
    expect("crashTelemetryDsn" in migrated).toBe(false);
    expect((migrated.toggles as Record<string, boolean>)["crash-telemetry"]).toBe(true);
  });
});
