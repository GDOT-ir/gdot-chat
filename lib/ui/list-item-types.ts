/**
 * PERF-15: stable FlashList item types so recycled cells are only reused for rows with the
 * same layout. FlashList keeps one recycling pool per returned type; mixing layouts in one
 * pool forces the cell to tear down and rebuild its subtree while scrolling.
 *
 * The helpers mirror exactly what the screens branch on when rendering a row.
 */

export type MessageListItemType =
  | "system"
  | "text"
  | "voice"
  | "video"
  | "image"
  | "file"
  | "story"
  | "media";

/** Minimal shape shared by ChatRoom / GroupRoom message rows (`Message` from lib/chat/types). */
export type MessageListItemLike = {
  sender?: string | null;
  kind?: string | null;
  system?: boolean | null;
};

/**
 * Row type for `ChatMessageRow` lists.
 * - `system`: centred system line — `item.system` (ChatMessageRow) or `sender === "System"`
 *   (GroupRoom renders these itself before ChatMessageRow).
 * - `voice` / `video` with and without a playable file share a type: a transfer-state change
 *   must not move the row into another recycling pool.
 * - `story` and any unknown kind get their own pool (`story` / `media`).
 */
export function getMessageItemType(item: MessageListItemLike | null | undefined): MessageListItemType {
  if (!item) return "text";
  if (item.system === true || item.sender === "System") return "system";
  switch (item.kind) {
    case "voice":
    case "video":
    case "image":
    case "file":
    case "story":
    case "text":
      return item.kind;
    case undefined:
    case null:
    case "":
      return "text";
    default:
      return "media";
  }
}

export type ChatRowItemType = "group" | "dm" | "request";

/** Row type for the Chats tab, whose `mergedRows` mix `group`, `dm` and `request` rows. */
export function getChatRowItemType(
  item: { kind?: string | null } | null | undefined,
): ChatRowItemType {
  const kind = item?.kind;
  return kind === "group" || kind === "request" ? kind : "dm";
}
