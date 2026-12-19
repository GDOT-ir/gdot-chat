/**
 * PERF-07: Full-text search index over local messages using SQLite FTS5 with the trigram tokenizer.
 *
 * - External-content table (`content='messages'`, `content_rowid='rowid'`): stores only the
 *   inverted trigram index inside the same SQLCipher-encrypted database file (no duplicated body).
 * - `tokenize='trigram'`: supports fast substring matching anywhere inside words, including
 *   Persian prefixes/suffixes (e.g. searching "خانه" matches "کتابخانه").
 * - Triggers keep `messages_fts` strictly synchronized on INSERT, DELETE (including disappearing
 *   message expiry), and UPDATE OF plaintext (skipping status/receipt/attachment updates).
 * - One-time `rebuild` backfills all pre-existing messages.
 */
export const MIGRATION_029_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  plaintext,
  content='messages',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, plaintext) VALUES (new.rowid, new.plaintext);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, plaintext) VALUES ('delete', old.rowid, old.plaintext);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF plaintext ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, plaintext) VALUES ('delete', old.rowid, old.plaintext);
  INSERT INTO messages_fts(rowid, plaintext) VALUES (new.rowid, new.plaintext);
END;

INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');
`;
