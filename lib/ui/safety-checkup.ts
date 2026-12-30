/**
 * Safety checkup: turns real stored facts into checklist rows.
 * A fact that could not be read stays "Not checked" instead of being guessed.
 */
import { idleLockLabel, lockTimeoutLabel, type LockPrefs } from "@/lib/session/lock-prefs";
import type { LockMode } from "@/lib/db/kek/types";
import type { SealedDeliveryPolicy } from "@/lib/session/sealed-sender/types";

import { t } from "@/lib/i18n";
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
  if (days === 0) return t("checkup.today");
  if (days === 1) return t("checkup.dayAgo");
  return days + " days ago";
}

export function buildCheckupItems(facts: CheckupFacts): CheckItem[] {
  const items: CheckItem[] = [];

  if (facts.lockMode == null || facts.lockPrefs == null) {
    items.push({
      id: "app-lock",
      title: t("checkup.appLock"),
      detail: t("common.notChecked"),
      tone: "unknown",
      href: "/change-pin",
    });
  } else if (facts.lockMode === "none") {
    items.push({
      id: "app-lock",
      title: t("checkup.appLock"),
      detail: t("checkup.lockOff"),
      tone: "warn",
      href: "/change-pin",
    });
  } else {
    items.push({
      id: "app-lock",
      title: t("checkup.appLock"),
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
    title: t("recovery.alertTitle"),
    detail: t("checkup.recoveryDetail"),
    tone: "unknown",
    href: null,
  });

  if (facts.lastBackupAt === undefined) {
    items.push({
      id: "backup",
      title: t("backup.title"),
      detail: t("common.notChecked"),
      tone: "unknown",
      href: "/backup",
    });
  } else if (facts.lastBackupAt == null) {
    items.push({
      id: "backup",
      title: t("backup.title"),
      detail: t("backup.none"),
      tone: "warn",
      href: "/backup",
    });
  } else {
    items.push({
      id: "backup",
      title: t("backup.title"),
      detail: "Last backup " + backupAgeLabel(facts.lastBackupAt, facts.now) + ".",
      tone: "ok",
      href: "/backup",
    });
  }

  if (facts.deviceCount == null) {
    items.push({
      id: "devices",
      title: t("nav.devices"),
      detail: t("common.notChecked"),
      tone: "unknown",
      href: "/devices",
    });
  } else {
    items.push({
      id: "devices",
      title: t("nav.devices"),
      detail: facts.deviceCount === 1 ? t("checkup.devicesOne") : facts.deviceCount + " devices on your account.",
      tone: "ok",
      href: "/devices",
    });
  }

  if (facts.unverifiedContacts == null || facts.contactCount == null) {
    items.push({
      id: "contacts",
      title: t("checkup.unverified"),
      detail: t("common.notChecked"),
      tone: "unknown",
      href: "/privacy",
    });
  } else if (facts.contactCount === 0) {
    items.push({
      id: "contacts",
      title: t("checkup.unverified"),
      detail: t("checkup.noChats"),
      tone: "ok",
      href: "/privacy",
    });
  } else if (facts.unverifiedContacts === 0) {
    items.push({
      id: "contacts",
      title: t("checkup.unverified"),
      detail: t("checkup.allVerified"),
      tone: "ok",
      href: "/privacy",
    });
  } else {
    items.push({
      id: "contacts",
      title: t("checkup.unverified"),
      detail:
        facts.unverifiedContacts === 1
          ? t("checkup.unverifiedOne")
          : facts.unverifiedContacts + " contacts are not verified with a safety number.",
      tone: "warn",
      href: "/privacy",
    });
  }

  items.push({
    id: "emergency-erase",
    title: t("nav.duressPin"),
    detail: t("checkup.duressDetail"),
    tone: "info",
    href: "/duress-pin",
  });

  if (facts.messagePolicy == null) {
    items.push({
      id: "who-can-message",
      title: t("checkup.whoCanMessage"),
      detail: t("common.notChecked"),
      tone: "unknown",
      href: "/privacy",
    });
  } else {
    items.push({
      id: "who-can-message",
      title: t("checkup.whoCanMessage"),
      detail:
        facts.messagePolicy === "anyone"
          ? t("checkup.anyone")
          : t("checkup.contactsOnly"),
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
