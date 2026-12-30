/**
 * PIR online-status strings are delivered through the normal typed catalogs and built locale packs.
 */
import { afterEach, describe, expect, it } from "vitest";

import { ensureLocaleLoaded, setActiveLocale, t } from "@/lib/i18n";
import { clearPackCache, loadLocalePack } from "@/lib/i18n/pack-loader";
import {
  formatContactStatusLabel,
  formatGroupOnlineLabel,
  pirText,
  type PirTextKey,
} from "@/lib/status/pir-status-format";
import type { LiveStatusEntry } from "@/lib/status/pir-status-types";
import { EN_MESSAGES } from "@/locales/en";
import { FA_MESSAGES } from "@/locales/fa";

const keys: PirTextKey[] = [
  "privacy.onlineStatusTitle",
  "privacy.onlineStatusSub",
  "privacy.onlineStatusContacts",
  "privacy.onlineStatusNobody",
  "privacy.onlineStatusReciprocalHint",
  "status.online",
  "status.lastActiveRecently",
  "status.lastActiveMinutes",
  "status.lastActiveHours",
  "status.groupOnlineCount",
];
const counted = new Set<PirTextKey>([
  "status.lastActiveMinutes",
  "status.lastActiveHours",
  "status.groupOnlineCount",
]);

afterEach(() => {
  setActiveLocale("en");
  clearPackCache();
});

describe("PIR strings through normal i18n", () => {
  it.each([
    { locale: "en" as const, catalog: EN_MESSAGES as Record<string, string>, digits: "7" },
    { locale: "fa" as const, catalog: FA_MESSAGES as Record<string, string>, digits: "۷" },
  ])("renders every PIR string in $locale", async ({ locale, catalog, digits }) => {
    expect(await ensureLocaleLoaded(locale)).toBe(locale);
    const packed = await loadLocalePack(locale);
    expect(packed).not.toBeNull();

    for (const key of keys) {
      const actual = counted.has(key) ? pirText(key, { count: 7 }) : pirText(key);
      const normal = counted.has(key)
        ? t(key as "status.lastActiveMinutes", { count: 7 })
        : t(key as "status.online");
      expect(actual, key).toBe(catalog[key].replace("{count}", digits));
      expect(actual, key).toBe(normal);
      expect(packed![key], key).toBe(catalog[key]);
      expect(actual, key).not.toContain("{count}");
    }

    const now = Date.UTC(2026, 11, 30, 12, 0, 0);
    const entry = (id: string, online: boolean, minutesAgo: number): LiveStatusEntry => ({
      contactId: id,
      online,
      lastActiveBucketUnixS: Math.floor(now / 1000) - minutesAgo * 60,
      fetchedAtMs: now,
    });
    const online = entry("online", true, 0);
    const offline = entry("offline", false, 7);
    expect(formatContactStatusLabel(online, now)).toEqual({ label: catalog["status.online"], online: true });
    expect(formatContactStatusLabel(offline, now)).toEqual({
      label: catalog["status.lastActiveMinutes"].replace("{count}", digits),
      online: false,
    });
    expect(formatContactStatusLabel(entry("hours", false, 120), now)?.label).toBe(
      catalog["status.lastActiveHours"].replace("{count}", locale === "fa" ? "۲" : "2"),
    );
    expect(formatContactStatusLabel(entry("recent", false, 2), now)?.label).toBe(catalog["status.lastActiveRecently"]);
    expect(formatGroupOnlineLabel(["online", "offline"], { online, offline })).toEqual({
      label: catalog["status.groupOnlineCount"].replace("{count}", locale === "fa" ? "۱" : "1"),
      online: true,
    });
  });

  it("includes the PIR strings in every extra locale pack", async () => {
    const { ALL_LOCALE_CODES } = await import("@/lib/i18n");
    for (const locale of ALL_LOCALE_CODES) {
      expect(await ensureLocaleLoaded(locale), locale).toBe(locale);
      const packed = await loadLocalePack(locale);
      expect(packed, locale).not.toBeNull();
      for (const key of keys) {
        expect(packed![key]?.trim(), locale + " " + key).toBeTruthy();
      }
      expect(pirText("status.groupOnlineCount", { count: 3 }), locale).not.toContain("{count}");
      if (locale !== "en") {
        expect(pirText("privacy.onlineStatusNobody"), locale).toBe(packed!["privacy.profileVisibilityNobody"]);
      }
    }
  });
});
