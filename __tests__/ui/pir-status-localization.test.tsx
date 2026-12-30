/**
 * UI test: the online-status privacy card renders PIR strings from the normal catalogs in English and Persian.
 */
import React from "react";
import { act, render, screen } from "@testing-library/react-native";

import { OnlineStatusPrivacyCard } from "@/components/privacy/online-status-privacy-card";
import { ensureLocaleLoaded, getActiveLocale, setActiveLocale, t } from "@/lib/i18n";
import { clearPackCache } from "@/lib/i18n/pack-loader";
import { pirText } from "@/lib/status/pir-status-format";
import { EN_MESSAGES } from "@/locales/en";
import { FA_MESSAGES } from "@/locales/fa";

describe("PIR online-status localization", () => {
  afterEach(() => {
    setActiveLocale("en");
    clearPackCache();
  });

  it("renders the privacy card in English, switches to Persian, and returns to English", async () => {
    setActiveLocale("en");
    clearPackCache();
    await render(<OnlineStatusPrivacyCard />);

    for (const locale of ["en", "fa", "en"] as const) {
      await act(async () => {
        await ensureLocaleLoaded(locale);
      });
      const catalog = locale === "fa" ? FA_MESSAGES : EN_MESSAGES;
      expect(getActiveLocale()).toBe(locale);
      expect(screen.getByText(catalog["privacy.onlineStatusTitle"])).toBeTruthy();
      expect(screen.getByText(catalog["privacy.onlineStatusSub"])).toBeTruthy();
      expect(screen.getByText(catalog["privacy.onlineStatusContacts"])).toBeTruthy();
      expect(screen.getByText(catalog["privacy.onlineStatusNobody"])).toBeTruthy();
      expect(screen.getByText(catalog["privacy.onlineStatusReciprocalHint"])).toBeTruthy();

      const count = 6 + Math.floor(Math.random() * 50);
      const expected = locale === "fa"
        ? catalog["status.groupOnlineCount"].replace("{count}", String(count).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]))
        : catalog["status.groupOnlineCount"].replace("{count}", String(count));
      expect(pirText("status.groupOnlineCount", { count })).toBe(expected);
      expect(t("status.groupOnlineCount", { count })).toBe(expected);
    }
  });
});
