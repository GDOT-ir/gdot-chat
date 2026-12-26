import { sqlNormalizeSearchExpr } from "../search-normalize";

const NEW_NORM = sqlNormalizeSearchExpr("new.plaintext");
const COL_NORM = sqlNormalizeSearchExpr("plaintext");

/**
 * SQLCipher schema migration 041 — FEAT-35: Persian/Arabic search normalization.
 *
 * Rebuilds `messages_fts` (trigram) and `messages_fts_words` (unicode61 word-prefix)
 * as standalone FTS5 tables fed by normalized copies of `messages.plaintext`.
 * `messages.plaintext` itself is NEVER modified.
 *
 * Both triggers and the one-time backfill share `sqlNormalizeSearchExpr` from
 * `lib/db/search-normalize.ts` so index-time and query-time folding stay identical.
 */
export const MIGRATION_041_SQL = `
DROP TRIGGER IF EXISTS messages_fts_ai;
DROP TRIGGER IF EXISTS messages_fts_ad;
DROP TRIGGER IF EXISTS messages_fts_au;
DROP TABLE IF EXISTS messages_fts;

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  plaintext,
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, plaintext) VALUES (new.rowid, ${NEW_NORM});
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.rowid;
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF plaintext ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.rowid;
  INSERT INTO messages_fts(rowid, plaintext) VALUES (new.rowid, ${NEW_NORM});
END;

INSERT INTO messages_fts(rowid, plaintext)
  SELECT rowid, ${COL_NORM} FROM messages;

DROP TRIGGER IF EXISTS messages_fts_words_ai;
DROP TRIGGER IF EXISTS messages_fts_words_ad;
DROP TRIGGER IF EXISTS messages_fts_words_au;
DROP TABLE IF EXISTS messages_fts_words;

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts_words USING fts5(
  plaintext,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS messages_fts_words_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts_words(rowid, plaintext) VALUES (new.rowid, ${NEW_NORM});
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_words_ad AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts_words WHERE rowid = old.rowid;
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_words_au AFTER UPDATE OF plaintext ON messages BEGIN
  DELETE FROM messages_fts_words WHERE rowid = old.rowid;
  INSERT INTO messages_fts_words(rowid, plaintext) VALUES (new.rowid, ${NEW_NORM});
END;

INSERT INTO messages_fts_words(rowid, plaintext)
  SELECT rowid, ${COL_NORM} FROM messages;
`;
