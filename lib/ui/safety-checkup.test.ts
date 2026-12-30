import { describe, expect, it } from "vitest";
import { defaultLockPrefs } from "@/lib/session/lock-prefs";
import { backupAgeLabel, buildCheckupItems, type CheckupFacts } from "@/lib/ui/safety-checkup";

function facts(over: Partial<CheckupFacts> = {}): CheckupFacts {
  return {
    lockMode: "pin",
    lockPrefs: defaultLockPrefs("android"),
    lastBackupAt: null,
    deviceCount: 1,
    unverifiedContacts: 0,
    contactCount: 0,
    messagePolicy: "contacts",
    now: 1_700_000_000_000,
    ...over,
  };
}

function item(list: ReturnType<typeof buildCheckupItems>, id: string) {
  const found = list.find((row) => row.id === id);
  if (!found) throw new Error("missing " + id);
  return found;
}

describe("safety checkup facts", () => {
  it("reports app lock on with its timers", () => {
    const row = item(buildCheckupItems(facts()), "app-lock");
    expect(row.tone).toBe("ok");
    expect(row.detail).toBe("On. Locks after leaving: Immediately. Locks when idle: Off.");
    expect(row.href).toBe("/change-pin");
  });

  it("warns when app lock is off", () => {
    const row = item(buildCheckupItems(facts({ lockMode: "none" })), "app-lock");
    expect(row.tone).toBe("warn");
    expect(row.detail).toBe("App lock is off.");
  });

  it("does not invent a recovery-code status", () => {
    const row = item(buildCheckupItems(facts()), "recovery");
    expect(row.tone).toBe("unknown");
    expect(row.detail).toContain("Not checked");
    expect(row.href).toBeNull();
  });

  it("warns when no backup exists and reports backup age otherwise", () => {
    expect(item(buildCheckupItems(facts({ lastBackupAt: null })), "backup")).toMatchObject({
      tone: "warn",
      detail: "No backup made on this phone yet.",
    });
    const now = 1_700_000_000_000;
    expect(backupAgeLabel(now - 2 * 86_400_000, now)).toBe("2 days ago");
    expect(item(buildCheckupItems(facts({ lastBackupAt: now - 86_400_000, now })), "backup")).toMatchObject({
      tone: "ok",
      detail: "Last backup 1 day ago.",
    });
  });

  it("shows the real device count and leaves an unread list unchecked", () => {
    expect(item(buildCheckupItems(facts({ deviceCount: 3 })), "devices").detail).toBe("3 devices on your account.");
    expect(item(buildCheckupItems(facts({ deviceCount: null })), "devices")).toMatchObject({
      tone: "unknown",
      detail: "Not checked",
    });
  });

  it("counts contacts that are not verified with a safety number", () => {
    expect(item(buildCheckupItems(facts({ contactCount: 4, unverifiedContacts: 2 })), "contacts")).toMatchObject({
      tone: "warn",
      detail: "2 contacts are not verified with a safety number.",
    });
    expect(item(buildCheckupItems(facts({ contactCount: 2, unverifiedContacts: 0 })), "contacts").tone).toBe("ok");
  });

  it("keeps the emergency erase PIN informational, never a warning", () => {
    const row = item(buildCheckupItems(facts()), "emergency-erase");
    expect(row.tone).toBe("info");
    expect(row.detail).toContain("never shows whether an emergency erase PIN is set");
    expect(row.href).toBe("/duress-pin");
  });

  it("describes who can message you from the stored policy", () => {
    expect(item(buildCheckupItems(facts({ messagePolicy: "contacts" })), "who-can-message").detail).toContain("Contacts only");
    expect(item(buildCheckupItems(facts({ messagePolicy: "anyone" })), "who-can-message").detail).toContain("Anyone");
    expect(item(buildCheckupItems(facts({ messagePolicy: null })), "who-can-message").detail).toBe("Not checked");
  });
});
