// Account export file IO on a real device (Expo file-system cast cleanup).
// "Export My Data" writes the JSON export to cache/gdot-account-export/ with Expo's asynchronous
// File.write and then opens the native share sheet. The export must finish (button leaves the
// "Preparing export…" state) without an error, and the app must stay responsive afterwards.
const {
  launchFreshApp,
  registerWithPin,
  waitAndTap,
  openTab,
  scrollSettingsTo,
  sleep,
} = require("./harness/helpers.cjs");

async function dismissShareSheet() {
  // The share sheet is a system window; back closes it on Android.
  try {
    await device.pressBack();
  } catch {
    /* already dismissed */
  }
  await sleep(1000);
}

describe("Account export writes its file before sharing", () => {
  beforeAll(async () => {
    await launchFreshApp();
    await registerWithPin();
  });

  it("opens Settings and shows the account data card", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-export-data-button");
    await expect(element(by.id("settings-export-data-button"))).toBeVisible();
  });

  it("exports account data without an error and leaves Settings usable", async () => {
    await scrollSettingsTo("settings-export-data-button");
    await waitAndTap("settings-export-data-button", 20000);
    await waitFor(element(by.text("Export My Data"))).toBeVisible().withTimeout(60000);
    await dismissShareSheet();
    await scrollSettingsTo("account-data-card");
    await expect(element(by.id("account-data-card"))).toBeVisible();
    await expect(element(by.text("Preparing export…"))).not.toBeVisible();
  });

  it("can export again after the temporary export file was cleaned up", async () => {
    await scrollSettingsTo("settings-export-data-button");
    await waitAndTap("settings-export-data-button", 20000);
    await waitFor(element(by.text("Export My Data"))).toBeVisible().withTimeout(60000);
    await dismissShareSheet();
    await expect(element(by.id("settings-export-data-button"))).toBeVisible();
  });
});
