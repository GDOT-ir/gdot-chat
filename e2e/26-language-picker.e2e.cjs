/**
 * Detox E2E: Searchable 68-language picker (Settings -> Language), RTL restart notice, and switching back to English.
 */
const {
  DEFAULT_PIN,
  registerFreshAccount,
  tapById,
  typeTextById,
  waitVisible,
} = require("./harness/helpers.cjs");

describe("26 — Language picker (68 languages)", () => {
  beforeAll(async () => {
    const username = "e2e_lang_" + Date.now().toString(36);
    await registerFreshAccount(username, DEFAULT_PIN);
  });

  it("opens Settings -> Language, searches and picks RTL Persian, sees restart notice, searches Arabic, and switches back to English", async () => {
    await tapById("tab-settings");
    await tapById("settings-row-language");
    await waitVisible("language-screen");
    await waitVisible("language-search-input");
    await waitVisible("language-option-system");
    await waitVisible("language-option-en");
    await waitVisible("language-option-fa");

    await tapById("language-option-fa");
    await waitVisible("language-restart-notice");

    await typeTextById("language-search-input", "Arabic");
    await waitVisible("language-option-ar");

    await element(by.id("language-search-input")).clearText();
    await tapById("language-option-en");
    await waitVisible("language-option-en");
  });
});
