/**
 * Safety checkup: turns real stored facts into checklist rows.
 * A fact that could not be read stays "Not checked" instead of being guessed.
 */
import { idleLockLabel, lockTimeoutLabel, type LockPrefs } from "@/lib/session/lock-prefs";
import type { LockMode } from "@/lib/db/kek/types";
import type { SealedDeliveryPolicy } from "@/lib/session/sealed-sender/types";

export type CheckTone = "ok" | "warn" | "info" | "unknown";

export type CheckItem = {
  id: string;
  title: string;
  detail: string;
  tone: CheckTone;
  href: string | null;
};

export type CheckupFacts = {
  lockMode: LockMode | null;
  lockPrefs: LockPrefs | null;
  lastBackupAt: number | null | undefined;
  deviceCount: number | null;
  unverifiedContacts: number | null;
  contactCount: number | null;
  messagePolicy: SealedDeliveryPolicy | null;
  now: number;
};

export function backupAgeLabel(lastBackupAt: number, now: number): string {
  const days = Math.max(0, Math.floor((now - lastBackupAt) / 86_400_000));
  if (days === 0) return "today";
  if (days === 1) return "1 day ago";
  return days + " days ago";
}

export function buildCheckupItems(facts: CheckupFacts): CheckItem[] {
  const items: CheckItem[] = [];

  if (facts.lockMode == null || facts.lockPrefs == null) {
    items.push({
      id: "app-lock",
      title: "App lock",
      detail: "Not checked",
      tone: "unknown",
      href: "/change-pin",
    });
  } else if (facts.lockMode === "none") {
    items.push({
      id: "app-lock",
      title: "App lock",
      detail: "App lock is off.",
      tone: "warn",
      href: "/change-pin",
    });
  } else {
    items.push({
      id: "app-lock",
      title: "App lock",
      detail:
        "On. Locks after leaving: " +
        lockTimeoutLabel(facts.lockPrefs.timeoutMs) +
        ". Locks when idle: " +
        idleLockLabel(facts.lockPrefs.idleMs) +
        ".",
      tone: "ok",
      href: "/change-pin",
    });
  }

  items.push({
    id: "recovery",
    title: "Recovery code",
    detail: "Not checked. This phone does not keep a record of whether you saved your recovery code.",
    tone: "unknown",
    href: null,
  });

  if (facts.lastBackupAt === undefined) {
    items.push({
      id: "backup",
      title: "Chat backup",
      detail: "Not checked",
      tone: "unknown",
      href: "/backup",
    });
  } else if (facts.lastBackupAt == null) {
    items.push({
      id: "backup",
      title: "Chat backup",
      detail: "No backup made on this phone yet.",
      tone: "warn",
      href: "/backup",
    });
  } else {
    items.push({
      id: "backup",
      title: "Chat backup",
      detail: "Last backup " + backupAgeLabel(facts.lastBackupAt, facts.now) + ".",
      tone: "ok",
      href: "/backup",
    });
  }

  if (facts.deviceCount == null) {
    items.push({
      id: "devices",
      title: "Your devices",
      detail: "Not checked",
      tone: "unknown",
      href: "/devices",
    });
  } else {
    items.push({
      id: "devices",
      title: "Your devices",
      detail: facts.deviceCount === 1 ? "1 device on your account." : facts.deviceCount + " devices on your account.",
      tone: "ok",
      href: "/devices",
    });
  }

  if (facts.unverifiedContacts == null || facts.contactCount == null) {
    items.push({
      id: "contacts",
      title: "Contacts not yet verified",
      detail: "Not checked",
      tone: "unknown",
      href: "/privacy",
    });
  } else if (facts.contactCount === 0) {
    items.push({
      id: "contacts",
      title: "Contacts not yet verified",
      detail: "No 1:1 chats to check yet.",
      tone: "ok",
      href: "/privacy",
    });
  } else if (facts.unverifiedContacts === 0) {
    items.push({
      id: "contacts",
      title: "Contacts not yet verified",
      detail: "Every contact in your 1:1 chats is verified with a safety number.",
      tone: "ok",
      href: "/privacy",
    });
  } else {
    items.push({
      id: "contacts",
      title: "Contacts not yet verified",
      detail:
        facts.unverifiedContacts === 1
          ? "1 contact is not verified with a safety number."
          : facts.unverifiedContacts + " contacts are not verified with a safety number.",
      tone: "warn",
      href: "/privacy",
    });
  }

  items.push({
    id: "emergency-erase",
    title: "Emergency erase PIN",
    detail: "Optional. For safety, this phone never shows whether an emergency erase PIN is set.",
    tone: "info",
    href: "/duress-pin",
  });

  if (facts.messagePolicy == null) {
    items.push({
      id: "who-can-message",
      title: "Who can message you",
      detail: "Not checked",
      tone: "unknown",
      href: "/privacy",
    });
  } else {
    items.push({
      id: "who-can-message",
      title: "Who can message you",
      detail:
        facts.messagePolicy === "anyone"
          ? "Anyone can send you a message request, even without your invite code."
          : "Contacts only. Other people need your invite code.",
      tone: "info",
      href: "/privacy",
    });
  }

  return items;
}

export function toneMark(tone: CheckTone): string {
  if (tone === "ok") return "✅";
  if (tone === "warn") return "⚠️";
  if (tone === "info") return "ℹ️";
  return "–";
}
