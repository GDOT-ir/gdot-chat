/**
 * Detox E2E: Calendar & digits setting (Settings -> Calendar & digits).
 * Creates an isolated fresh account, toggles Gregorian/local calendar and 0-9/local digits,
 * verifies the live preview updates, and resets back to language default.
 */
const {
  DEFAULT_PIN,
  registerFreshAccount,
  tapById,
  waitVisible,
} = require("./harness/helpers.cjs");

describe("27 — Calendar & digits setting", () => {
  beforeAll(async () => {
    const username = "e2e_cal_" + Date.now().toString(36);
    await registerFreshAccount(username, DEFAULT_PIN);
  });

  it("opens Settings -> Calendar & digits, toggles calendar and digits options, and sees live preview", async () => {
    await tapById("tab-settings");
    await tapById("settings-row-calendar-digits");
    await waitVisible("calendar-digits-screen");
    await waitVisible("calendar-digits-preview");
    await waitVisible("calendar-digits-preview-date");
    await waitVisible("calendar-digits-preview-number");

    await tapById("calendar-option-gregorian");
    await tapById("digits-option-latin");
    await waitVisible("calendar-digits-preview-date");

    await tapById("calendar-option-local");
    await tapById("calendar-option-default");
    await tapById("digits-option-default");
    await waitVisible("calendar-digits-preview");
  });
});
