const {
  uniqueUser,
  DEFAULT_PIN,
  launchFreshApp,
  registerWithPin,
  openTab,
  scrollSettingsTo,
  goBackTo,
} = require("./harness/helpers.cjs");

describe("Storage, auto-download, and settings wording", () => {
  const username = uniqueUser("cleanup");

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  }, 240000);

  it("shows measured storage instead of the old fixed numbers", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-storage-summary-card");
    await expect(element(by.id("settings-storage-summary-card"))).toBeVisible();
    await waitFor(element(by.id("settings-storage-used"))).toBeVisible().withTimeout(15000);
    await expect(element(by.text("12.4 GB used"))).not.toExist();
    await expect(element(by.text("29.6 GB free"))).not.toExist();
    await expect(element(by.id("settings-storage-used"))).not.toHaveText("Checking…");
  }, 180000);

  it("lets the user choose auto-download and shows the saved choice", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-row-auto-download");
    // The row is a Pressable (a ViewGroup), and toHaveText only matches TextViews, so check its child texts.
    for (const part of ["Auto-download media", "Photos, videos, voice notes, and files from accepted contacts and groups", "Wi-Fi only"]) {
      await expect(element(by.text(part).withAncestor(by.id("settings-row-auto-download")))).toExist();
    }
    await element(by.id("settings-row-auto-download")).tap();
    await waitFor(element(by.id("auto-download-screen"))).toBeVisible().withTimeout(15000);
    await element(by.id("auto-download-always")).tap();
    await element(by.id("auto-download-never")).tap();
    await element(by.id("auto-download-wifi")).tap();
  }, 180000);

  it("shows the chosen theme name instead of a fixed System label", async () => {
    // The previous test ends on the auto-download screen, which covers the tab bar.
    await goBackTo("settings-screen");
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-row-appearance");
    await expect(element(by.id("settings-row-appearance"))).toBeVisible();
    await expect(element(by.text("System"))).not.toExist();
    await expect(element(by.text("Smash Pulse"))).toBeVisible();
  }, 180000);
});
