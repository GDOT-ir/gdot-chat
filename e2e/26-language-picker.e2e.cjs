/**
 * Detox E2E: Searchable 68-language picker (Settings -> Language), RTL restart notice, and switching back to English.
 */
const {
  DEFAULT_PIN,
  launchFreshApp,
  registerWithPin,
  waitAndTap,
  openTabReady,
  scrollAndTap,
  waitAndType,
} = require("./harness/helpers.cjs");

describe("26 — Language picker (68 languages)", () => {
  beforeAll(async () => {
    const username = "e2e_lang_" + Date.now().toString(36);
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  });

  it("opens Settings -> Language, searches and picks RTL Persian, sees restart notice, searches Arabic, and switches back to English", async () => {
    await openTabReady("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    // The row can be below the fold, so scroll Settings until it is visible.
    await scrollAndTap("settings-row-language", "settings-screen");
    await waitFor(element(by.id("language-screen"))).toBeVisible().withTimeout(20000);
    await waitFor(element(by.id("language-search-input"))).toBeVisible().withTimeout(20000);
    await waitFor(element(by.id("language-option-system"))).toBeVisible().withTimeout(20000);
    await waitFor(element(by.id("language-option-en"))).toBeVisible().withTimeout(20000);
    await waitFor(element(by.id("language-option-fa"))).toBeVisible().withTimeout(20000);

    await waitAndTap("language-option-fa");
    await waitFor(element(by.id("language-restart-notice"))).toBeVisible().withTimeout(20000);

    await waitAndType("language-search-input", "Arabic");
    await waitFor(element(by.id("language-option-ar"))).toBeVisible().withTimeout(20000);

    await element(by.id("language-search-input")).clearText();
    await waitAndTap("language-option-en");
    await waitFor(element(by.id("language-option-en"))).toBeVisible().withTimeout(20000);
  });
});
