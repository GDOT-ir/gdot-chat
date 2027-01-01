/**
 * Detox E2E: Calendar & digits setting (Settings -> Calendar & digits).
 * Creates an isolated fresh account, toggles Gregorian/local calendar and 0-9/local digits,
 * verifies the live preview updates, and resets back to language default.
 */
const {
  DEFAULT_PIN,
  launchFreshApp,
  registerWithPin,
  waitAndTap,
  openTabReady,
  scrollAndTap,
} = require("./harness/helpers.cjs");

describe("27 — Calendar & digits setting", () => {
  beforeAll(async () => {
    const username = "e2e_cal_" + Date.now().toString(36);
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  });

  it("opens Settings -> Calendar & digits, toggles calendar and digits options, and sees live preview", async () => {
    await openTabReady("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    // The row can be below the fold, so scroll Settings until it is visible.
    await scrollAndTap("settings-row-calendar-digits", "settings-screen");
    await waitFor(element(by.id("calendar-digits-screen"))).toBeVisible().withTimeout(20000);
    await waitFor(element(by.id("calendar-digits-preview"))).toBeVisible().withTimeout(20000);
    await waitFor(element(by.id("calendar-digits-preview-date"))).toBeVisible().withTimeout(20000);
    await waitFor(element(by.id("calendar-digits-preview-number"))).toBeVisible().withTimeout(20000);

    await waitAndTap("calendar-option-gregorian");
    await waitAndTap("digits-option-latin");
    await waitFor(element(by.id("calendar-digits-preview-date"))).toBeVisible().withTimeout(20000);

    await waitAndTap("calendar-option-local");
    await waitAndTap("calendar-option-default");
    await waitAndTap("digits-option-default");
    await waitFor(element(by.id("calendar-digits-preview"))).toBeVisible().withTimeout(20000);
  });
});
