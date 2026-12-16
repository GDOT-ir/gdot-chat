/**
 * SQLCipher schema migration 020 — group messages vs. the 1:1 conversations table.
 *
 * messages.conversation_id references conversations(id) and the app opens the database with
 * foreign keys ON, so every group message needs a parent row in `conversations` whose id is the
 * group id (a "group anchor"). Until now that row was written by the incoming-group path with
 * peer_user_id = the sender, which (a) fails with UNIQUE(peer_user_id) when that sender already has
 * a 1:1 chat, and (b) shows the group as a fake 1:1 chat in the chat list.
 *
 * From now on anchors use peer_user_id = 'group:' || id (never a user id). This migration converts
 * anchors that already exist (rows whose id is a known group) and creates the missing ones for
 * groups that already have messages. Additive in effect; no table changes.
 */
export const GROUP_ANCHOR_PREFIX = "group:";

export const MIGRATION_020_SQL = `
UPDATE conversations
   SET peer_user_id = 'group:' || id, peer_username = 'group', peer_device_id = 'group'
 WHERE id IN (SELECT id FROM local_groups)
   AND peer_user_id <> 'group:' || id;
INSERT OR IGNORE INTO conversations (id, peer_user_id, peer_username, peer_device_id, last_message_preview, last_message_at, unread_count)
  SELECT g.id, 'group:' || g.id, 'group', 'group', '', 0, 0
    FROM local_groups g
   WHERE EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = g.id);
`;
