/**
 * SQLCipher schema migration 018 — GC-15 attachments (photos and files).
 *
 * local_attachments.kind had CHECK (kind IN ('voice','video')); SQLite cannot change a CHECK, so
 * the table is rebuilt with the same columns plus:
 *   - file_name           original (sanitized) file name of a photo / file
 *   - thumbnail           small JPEG preview (inside SQLCipher only; removed with the row)
 *   - metadata_unchecked  the sender confirmed sending a file whose metadata cannot be removed
 * Every existing row is copied unchanged. Runs inside the migration transaction.
 */
export const MIGRATION_018_SQL = `
CREATE TABLE local_attachments_v18 (
    attachment_id       TEXT PRIMARY KEY,
    message_id          TEXT NOT NULL,
    kind                TEXT NOT NULL CHECK (kind IN ('voice','video','image','file')),
    mime_type           TEXT NOT NULL,
    plain_size_bytes    INTEGER NOT NULL,
    duration_ms         INTEGER,
    width               INTEGER,
    height              INTEGER,
    chunk_size          INTEGER NOT NULL,
    chunk_count         INTEGER NOT NULL,
    media_key           BLOB NOT NULL,
    nonce_prefix        BLOB NOT NULL,
    local_uri           TEXT,
    source_uri          TEXT,
    transfer_state      TEXT NOT NULL,
    uploaded_chunks     TEXT NOT NULL DEFAULT '[]',
    downloaded_chunks   TEXT NOT NULL DEFAULT '[]',
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL,
    group_id            TEXT,
    at_rest_encrypted   INTEGER NOT NULL DEFAULT 0,
    file_name           TEXT,
    thumbnail           BLOB,
    metadata_unchecked  INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (message_id) REFERENCES messages(id)
);

INSERT INTO local_attachments_v18 (
    attachment_id, message_id, kind, mime_type, plain_size_bytes, duration_ms, width, height,
    chunk_size, chunk_count, media_key, nonce_prefix, local_uri, source_uri, transfer_state,
    uploaded_chunks, downloaded_chunks, created_at, updated_at, group_id, at_rest_encrypted
)
SELECT
    attachment_id, message_id, kind, mime_type, plain_size_bytes, duration_ms, width, height,
    chunk_size, chunk_count, media_key, nonce_prefix, local_uri, source_uri, transfer_state,
    uploaded_chunks, downloaded_chunks, created_at, updated_at, group_id, at_rest_encrypted
FROM local_attachments;

DROP TABLE local_attachments;

ALTER TABLE local_attachments_v18 RENAME TO local_attachments;

CREATE INDEX IF NOT EXISTS idx_local_attachments_message ON local_attachments (message_id);
CREATE INDEX IF NOT EXISTS idx_local_attachments_state ON local_attachments (transfer_state);
`;
