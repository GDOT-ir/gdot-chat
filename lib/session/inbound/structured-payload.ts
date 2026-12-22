import type { ParsedSignalPlaintext } from "@/lib/protocol/payload";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * P2-07: a raw control envelope ({"type":"gdot.…", …}) that no handler consumed — a control
 * message from a newer app version (or one sent over the wrong channel). It is dropped silently,
 * never shown as a chat bubble. Chat messages are structured payloads ({"v":1,"t":"text",…}) whose
 * user text lives inside the "text" string, so a user typing JSON is never matched here.
 */
export function isUnknownGdotControlPlaintext(plaintext: string): boolean {
  const trimmed = plaintext.trim();
  if (!trimmed.startsWith("{")) return false;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!isRecord(raw)) return false;
  if (raw.v === 1 && typeof raw.t === "string") return false;
  return typeof raw.type === "string" && raw.type.startsWith("gdot.");
}

/**
 * Detects plaintext that claimed a v1 structured Signal payload but failed to parse
 * into text/media/reaction/receipt (so we must not show raw JSON as a message).
 */
export function isInvalidStructuredPayload(
  plaintext: string,
  parsed: ParsedSignalPlaintext,
): boolean {
  if (parsed.kind !== "legacy-text") return false;
  const trimmed = plaintext.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const raw: unknown = JSON.parse(trimmed);
    return isRecord(raw) && raw.v === 1;
  } catch {
    return false;
  }
}
