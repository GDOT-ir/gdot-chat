/**
 * Phase 2 round 6 — disappearing messages: the pure rules (D7 = A, D8 = A).
 *
 *  - Per conversation, default Off; values 5 min … 4 weeks.
 *  - The sender's timer travels in every message (`exp.ttlSec`); the receiver acts on that value.
 *  - Outgoing messages start their clock when sent; incoming ones when first displayed, but a
 *    message that is never displayed still goes after 4 weeks (unread cap).
 *  - Timer changes: the highest `rev` wins, ties broken by device id.
 */
import { MAX_EXPIRY_TTL_SEC } from "@/lib/protocol/payload";

import { t } from "@/lib/i18n";
export const DISAPPEARING_OPTIONS_SEC = [0, 300, 3600, 8 * 3600, 86400, 7 * 86400, MAX_EXPIRY_TTL_SEC] as const;

/** A never-displayed incoming message is removed this long after it arrived. */
export const UNREAD_CAP_MS = MAX_EXPIRY_TTL_SEC * 1000;

/** Ids of disappeared messages are remembered this long (≥ the server's 7-day envelope TTL). */
export const TOMBSTONE_TTL_MS = 8 * 86400 * 1000;

export type TimerState = { ttlSec: number; rev: number; dev: string; updatedAt: number };

export function isAllowedTtl(ttlSec: number): boolean {
  return (DISAPPEARING_OPTIONS_SEC as readonly number[]).includes(ttlSec);
}

/** Is `incoming` a newer timer than `current`? Highest rev wins; equal rev → higher device id. */
export function isNewerTimer(incoming: { rev: number; dev: string }, current: { rev: number; dev: string } | null): boolean {
  if (!current) return true;
  if (incoming.rev !== current.rev) return incoming.rev > current.rev;
  return incoming.dev > current.dev;
}

export function outgoingExpiresAt(sentAtMs: number, ttlSec: number): number {
  return sentAtMs + ttlSec * 1000;
}

/** Before it is displayed an incoming message only has the unread cap. */
export function incomingExpiresAt(receivedAtMs: number, ttlSec: number, displayedAtMs?: number): number {
  const cap = receivedAtMs + UNREAD_CAP_MS;
  if (displayedAtMs == null) return cap;
  return Math.min(cap, displayedAtMs + ttlSec * 1000);
}

export function ttlLabel(ttlSec: number): string {
  if (ttlSec <= 0) return t("mesh.off");
  if (ttlSec % (7 * 86400) === 0) {
    const w = ttlSec / (7 * 86400);
    return w === 1 ? t("ttl.weekOne") : `${w} weeks`;
  }
  if (ttlSec % 86400 === 0) {
    const d = ttlSec / 86400;
    return d === 1 ? t("ttl.dayOne") : `${d} days`;
  }
  if (ttlSec % 3600 === 0) {
    const h = ttlSec / 3600;
    return h === 1 ? t("time.hourOne") : `${h} hours`;
  }
  const m = Math.max(1, Math.round(ttlSec / 60));
  return m === 1 ? t("ttl.minuteOne") : `${m} minutes`;
}

/** Short chip text: "5m", "1h", "8h", "1d", "1w", "4w". */
export function ttlChip(ttlSec: number): string {
  if (ttlSec <= 0) return t("mesh.off");
  if (ttlSec % (7 * 86400) === 0) return `${ttlSec / (7 * 86400)}w`;
  if (ttlSec % 86400 === 0) return `${ttlSec / 86400}d`;
  if (ttlSec % 3600 === 0) return `${ttlSec / 3600}h`;
  return `${Math.max(1, Math.round(ttlSec / 60))}m`;
}

/** The system line shown in the chat on every side. */
export function timerSystemLine(who: string, ttlSec: number): string {
  return ttlSec > 0 ? `${who} set messages to disappear after ${ttlLabel(ttlSec)}` : `${who} turned off disappearing messages`;
}

export function tombstoneKeys(m: { serverEnvelopeId?: string | null; clientId?: string | null }): string[] {
  const keys: string[] = [];
  if (m.serverEnvelopeId) keys.push(`env:${m.serverEnvelopeId}`);
  if (m.clientId) keys.push(`cid:${m.clientId}`);
  return keys;
}
