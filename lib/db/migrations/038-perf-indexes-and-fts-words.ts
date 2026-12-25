/**
 * SQLCipher schema migration 038 — PERF-28 (Option 3).
 *
 * Indexes & virtual table added:
 *  - idx_conversations_last_message_at: covers ConversationStore.listAll ORDER BY last_message_at DESC.
 *  - idx_local_groups_last_message_created: covers GroupStore.listGroups ORDER BY last_message_at DESC, created_at DESC.
 *  - messages_fts_words: external-content FTS5 index (content='messages', content_rowid='rowid')
 *    using the unicode61 tokenizer (remove_diacritics 2) so 1-2 code point searches use fast
 *    word-prefix MATCH queries instead of full-table LIKE '%term%' scans. Triggers mirror
 *    messages_fts (migration 029) strictly on INSERT, DELETE (including disappearing-message
 *    expiry), and UPDATE OF plaintext. No plaintext body is duplicated inside the FTS table.
 */
export const MIGRATION_038_SQL = `
CREATE INDEX IF NOT EXISTS idx_conversations_last_message_at
  ON conversations (last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_local_groups_last_message_created
  ON local_groups (last_message_at DESC, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts_words USING fts5(
  plaintext,
  content='messages',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS messages_fts_words_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts_words(rowid, plaintext) VALUES (new.rowid, new.plaintext);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_words_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts_words(messages_fts_words, rowid, plaintext) VALUES ('delete', old.rowid, old.plaintext);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_words_au AFTER UPDATE OF plaintext ON messages BEGIN
  INSERT INTO messages_fts_words(messages_fts_words, rowid, plaintext) VALUES ('delete', old.rowid, old.plaintext);
  INSERT INTO messages_fts_words(rowid, plaintext) VALUES (new.rowid, new.plaintext);
END;

INSERT INTO messages_fts_words(messages_fts_words) VALUES ('rebuild');
`;
