/**
 * FEAT-47: Ephemeral in-memory slot for an incoming gdotchat://contact#<payload> invite link.
 *
 * The raw fragment (which contains the sender's rotatable delivery access key) is NEVER persisted
 * to disk, NEVER passed through Expo Router query params, and NEVER logged.
 */
import { parseContactInviteLink } from "@/lib/identity/contact-qr";

let pendingLink: string | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      // Never break navigation state updates.
    }
  }
}

export function setPendingContactInvite(rawUrl: string): boolean {
  const parsed = parseContactInviteLink(rawUrl);
  if (!parsed.ok) return false;
  pendingLink = rawUrl.trim();
  emit();
  return true;
}

export function hasPendingContactInvite(): boolean {
  return pendingLink !== null;
}

export function consumePendingContactInvite(): string | null {
  const value = pendingLink;
  pendingLink = null;
  return value;
}

export function subscribePendingContactInvite(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
