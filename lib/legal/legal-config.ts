/**
 * Centralized legal & support configuration for GDOT Chat.
 *
 * Owner-provided public URLs live here so updating them for store listings
 * requires changing only this file.
 */
import type { SupportContact } from "./types";

/** Owner-configured public support link shown in About & Legal and legal documents. */
export const SUPPORT_CONTACT: SupportContact = {
  type: "url",
  label: "GitHub",
  url: "https://github.com/amirmatinjamshidi-rgb/gdot-chat",
};

/** TODO(owner): Set the public HTTPS URL for the Privacy Policy before store submission. */
export const PRIVACY_POLICY_URL: string | null = null;

/** TODO(owner): Set the public HTTPS URL for the Terms of Use before store submission. */
export const TERMS_OF_USE_URL: string | null = null;

const MAX_URL_LENGTH = 500;
const MAX_CONTACT_LENGTH = 200;

/**
 * Strictly accepts only HTTPS URLs without embedded credentials or control characters.
 * Returns the trimmed URL string, or null when absent/invalid.
 */
export function validateHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return null;
  // Strict regex compatible with React Native's incomplete URL implementation.
  const m = /^https:\/\/([^/?#\s]+)([^#\s]*)?(#[^\s]*)?$/i.exec(trimmed);
  if (!m) return null;
  const authority = m[1]!;
  if (authority.includes("@")) return null;
  const hostMatch = /^(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.-]+)(?::(\d+))?$/.exec(authority);
  if (!hostMatch) return null;
  const host = hostMatch[1]!;
  if (!host || host === "." || host === "..") return null;
  const port = hostMatch[2];
  if (port !== undefined) {
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  }
  return trimmed;
}

/**
 * Validates an operator contact value advertised by a server:
 * - HTTPS URL (no userinfo)
 * - mailto: address
 * - Plain contact text (e.g. email/handle) with no URL scheme prefix and no control chars
 */
export function sanitizeOperatorContact(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CONTACT_LENGTH) return null;
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return null;
  if (/^mailto:/i.test(trimmed)) {
    return /^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(trimmed) ? trimmed : null;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return validateHttpsUrl(trimmed);
  }
  return trimmed;
}

/** Returns an openable https:// or mailto: URI for a sanitized operator contact, or null. */
export function operatorContactHref(contact: string | null | undefined): string | null {
  const clean = sanitizeOperatorContact(contact);
  if (!clean) return null;
  if (/^https:\/\//i.test(clean) || /^mailto:/i.test(clean)) return clean;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return "mailto:" + clean;
  return null;
}

/** Validates a configured support link (https:// or mailto:). */
export function resolveSupportUrl(contact: SupportContact | null): string | null {
  if (!contact) return null;
  if (contact.type === "url") return validateHttpsUrl(contact.url);
  if (contact.type === "email") {
    const href = contact.url.startsWith("mailto:") ? contact.url : "mailto:" + contact.url;
    return sanitizeOperatorContact(href);
  }
  return null;
}
