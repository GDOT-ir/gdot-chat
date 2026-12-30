import { MIGRATIONS_TABLE } from "./constants";
import type { IDatabase } from "./database-types";
import { MIGRATION_001_SQL } from "./migrations/001-initial";
import { MIGRATION_002_SQL } from "./migrations/002-key-material";
import { MIGRATION_003_SQL } from "./migrations/003-reactions";
import { MIGRATION_004_SQL } from "./migrations/004-media";
import { MIGRATION_005_SQL } from "./migrations/005-identity-trust";
import { MIGRATION_006_SQL } from "./migrations/006-envelope-quarantine";
import { MIGRATION_007_SQL } from "./migrations/007-message-outbox";
import { MIGRATION_008_SQL } from "./migrations/008-media-blob-outbox";
import { MIGRATION_009_SQL } from "./migrations/009-pending-delivery-receipts";
import { MIGRATION_010_SQL } from "./migrations/010-pending-outgoing-sends";
import { MIGRATION_011_SQL } from "./migrations/011-groups-sender-keys";
import { MIGRATION_012_SQL } from "./migrations/012-group-receipts";
import { MIGRATION_013_SQL } from "./migrations/013-group-outbox-media-at-rest";
import { MIGRATION_014_SQL } from "./migrations/014-sender-keys-v2-signing";
import { MIGRATION_015_SQL } from "./migrations/015-identity-hierarchy";
import { MIGRATION_016_SQL } from "./migrations/016-contact-trust";
import { MIGRATION_017_SQL } from "./migrations/017-disappearing";
import { MIGRATION_018_SQL } from "./migrations/018-attachments";
import { MIGRATION_019_SQL } from "./migrations/019-own-device-sync";
import { MIGRATION_020_SQL } from "./migrations/020-group-conversation-anchor";
import { MIGRATION_021_SQL } from "./migrations/021-history-transfer";
import { MIGRATION_022_SQL } from "./migrations/022-group-membership";
import { MIGRATION_023_SQL } from "./migrations/023-group-member-mik";
import { MIGRATION_024_SQL } from "./migrations/024-backup";
import { MIGRATION_025_SQL } from "./migrations/025-profile-meta";
import { MIGRATION_026_SQL } from "./migrations/026-libsignal-pqxdh-sender-keys";
import { MIGRATION_027_SQL } from "./migrations/027-mesh-relay";
import { MIGRATION_028_SQL } from "./migrations/028-federation";
import { MIGRATION_029_SQL } from "./migrations/029-messages-fts";
import { MIGRATION_030_SQL } from "./migrations/030-blocked-senders";
import { MIGRATION_031_SQL } from "./migrations/031-pending-usk";
import { MIGRATION_032_SQL } from "./migrations/032-removal-cosign-requests";
import { MIGRATION_033_SQL } from "./migrations/033-federated-attachments";
import { MIGRATION_034_SQL } from "./migrations/034-notification-route-tokens";
import { MIGRATION_035_SQL } from "./migrations/035-sealed-sender-state";
import { MIGRATION_036_SQL } from "./migrations/036-group-invite-requests";
import { MIGRATION_037_SQL } from "./migrations/037-perf-indexes";
import { MIGRATION_038_SQL } from "./migrations/038-perf-indexes-and-fts-words";
import { MIGRATION_039_SQL } from "./migrations/039-sender-key-share-log";
import { MIGRATION_040_SQL } from "./migrations/040-group-e2e-state";
import { MIGRATION_041_SQL } from "./migrations/041-fts-persian-normalize";
import { MIGRATION_042_SQL } from "./migrations/042-outbox-waiting-status";
import { MIGRATION_043_SQL } from "./migrations/043-sealed-control-outbox";
import { MIGRATION_044_SQL } from "./migrations/044-allow-identified-delivery";
import { MIGRATION_045_SQL } from "./migrations/045-anonymous-upload-token";
import { MIGRATION_046_SQL } from "./migrations/046-profile-photos";
import { MIGRATION_047_SQL } from "./migrations/047-pir-status";
import { splitStatements } from "./sql-utils";

const MIGRATIONS: { version: number; sql: string }[] = [
  { version: 1, sql: MIGRATION_001_SQL },
  { version: 2, sql: MIGRATION_002_SQL },
  { version: 3, sql: MIGRATION_003_SQL },
  { version: 4, sql: MIGRATION_004_SQL },
  { version: 5, sql: MIGRATION_005_SQL },
  { version: 6, sql: MIGRATION_006_SQL },
  { version: 7, sql: MIGRATION_007_SQL },
  { version: 8, sql: MIGRATION_008_SQL },
  { version: 9, sql: MIGRATION_009_SQL },
  { version: 10, sql: MIGRATION_010_SQL },
  { version: 11, sql: MIGRATION_011_SQL },
  { version: 12, sql: MIGRATION_012_SQL },
  { version: 13, sql: MIGRATION_013_SQL },
  { version: 14, sql: MIGRATION_014_SQL },
  { version: 15, sql: MIGRATION_015_SQL },
  { version: 16, sql: MIGRATION_016_SQL },
  { version: 17, sql: MIGRATION_017_SQL },
  { version: 18, sql: MIGRATION_018_SQL },
  { version: 19, sql: MIGRATION_019_SQL },
  { version: 20, sql: MIGRATION_020_SQL },
  { version: 21, sql: MIGRATION_021_SQL },
  { version: 22, sql: MIGRATION_022_SQL },
  { version: 23, sql: MIGRATION_023_SQL },
  { version: 24, sql: MIGRATION_024_SQL },
  { version: 25, sql: MIGRATION_025_SQL },
  { version: 26, sql: MIGRATION_026_SQL },
  { version: 27, sql: MIGRATION_027_SQL },
  { version: 28, sql: MIGRATION_028_SQL },
  { version: 29, sql: MIGRATION_029_SQL },
  { version: 30, sql: MIGRATION_030_SQL },
  { version: 31, sql: MIGRATION_031_SQL },
  { version: 32, sql: MIGRATION_032_SQL },
  { version: 33, sql: MIGRATION_033_SQL },
  { version: 34, sql: MIGRATION_034_SQL },
  { version: 35, sql: MIGRATION_035_SQL },
  { version: 36, sql: MIGRATION_036_SQL },
  { version: 37, sql: MIGRATION_037_SQL },
  { version: 38, sql: MIGRATION_038_SQL },
  { version: 39, sql: MIGRATION_039_SQL },
  { version: 40, sql: MIGRATION_040_SQL },
  { version: 41, sql: MIGRATION_041_SQL },
  { version: 42, sql: MIGRATION_042_SQL },
  { version: 43, sql: MIGRATION_043_SQL },
  { version: 44, sql: MIGRATION_044_SQL },
  { version: 45, sql: MIGRATION_045_SQL },
  { version: 46, sql: MIGRATION_046_SQL },
  { version: 47, sql: MIGRATION_047_SQL },
];

/** Highest schema version (tests compare against it instead of a hard-coded number). */
export const LATEST_MIGRATION_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

export class MigrationRunner {
  /** `upTo` stops at that schema version (tests that check an upgrade from an older schema). */
  async runMigrations(db: IDatabase, opts: { upTo?: number } = {}): Promise<void> {
    await db.run(
      `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
        version INTEGER PRIMARY KEY,
        applied_at INTEGER NOT NULL
      )`,
    );
    const row = await db.getFirst<{ version: number | null }>(
      `SELECT MAX(version) as version FROM ${MIGRATIONS_TABLE}`,
    );
    const current = row?.version ?? 0;

    for (const m of MIGRATIONS) {
      if (m.version <= current) continue;
      if (opts.upTo !== undefined && m.version > opts.upTo) break;
      await db.withTransaction(async () => {
        for (const stmt of splitStatements(m.sql)) {
          try {
            await db.run(stmt);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/^\s*ALTER\s+TABLE\b[\s\S]*\bADD\s+COLUMN\b/i.test(stmt) && msg.includes("duplicate column name")) {
              continue;
            }
            throw err;
          }
        }
        await db.run(
          `INSERT INTO ${MIGRATIONS_TABLE} (version, applied_at) VALUES (?, ?)`,
          [m.version, Date.now()],
        );
      });
    }
  }
}
