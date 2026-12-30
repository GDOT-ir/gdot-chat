const {
  uniqueUser,
  DEFAULT_PIN,
  launchFreshApp,
  registerWithPin,
  openTab,
} = require("./harness/helpers.cjs");

async function scrollSettingsTo(testId) {
  try {
    await waitFor(element(by.id(testId))).toBeVisible().whileElement(by.id("settings-screen")).scroll(350, "down");
  } catch {
    await waitFor(element(by.id(testId))).toBeVisible().whileElement(by.id("settings-screen")).scroll(350, "up");
  }
}

describe("Plain-language Settings: Advanced and renamed items", () => {
  const username = uniqueUser("plain");

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  }, 240000);

  it("keeps Advanced closed by default and shows renamed Settings labels", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-sealed-sender-card");
    await expect(element(by.text("Hiding who sent a message"))).toBeVisible();
    await expect(element(by.id("settings-sealed-rotate-key"))).not.toExist();

    await scrollSettingsTo("settings-mesh-card");
    await expect(element(by.text("Nearby offline messaging"))).toBeVisible();
    await expect(element(by.id("settings-mesh-open-diagnostics"))).not.toExist();

    await scrollSettingsTo("settings-advanced-toggle");
    await expect(element(by.id("settings-advanced-toggle"))).toBeVisible();
    await expect(element(by.id("settings-advanced-content"))).not.toExist();
  }, 180000);

  it("opens Advanced and shows the renamed moved items", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-advanced-toggle");
    await element(by.id("settings-advanced-toggle")).tap();
    await waitFor(element(by.id("settings-advanced-content"))).toExist().withTimeout(10000);

    await scrollSettingsTo("settings-sealed-rotate-key");
    await expect(element(by.text("Cancel old invite links"))).toBeVisible();
    await scrollSettingsTo("settings-advanced-device-rules");
    await expect(element(by.text("Rules for adding and removing devices"))).toBeVisible();
    await scrollSettingsTo("settings-advanced-rotate-account-key");
    await expect(element(by.text("Replace account key"))).toBeVisible();
    await scrollSettingsTo("settings-advanced-rotate-device-key");
    await expect(element(by.text("Replace this phone's security key"))).toBeVisible();
    await scrollSettingsTo("settings-toggle-intranet-local-backup-only");
    await expect(element(by.text("Keep backups on this phone only"))).toBeVisible();
    await scrollSettingsTo("settings-advanced-ids");
    await expect(element(by.id("settings-advanced-ids"))).toBeVisible();
  }, 180000);

  it("opens the device rules screen from Advanced", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-advanced-toggle");
    try {
      await waitFor(element(by.id("settings-advanced-content"))).toExist().withTimeout(1500);
    } catch {
      await element(by.id("settings-advanced-toggle")).tap();
    }
    await scrollSettingsTo("settings-advanced-device-rules");
    await element(by.id("settings-advanced-device-rules")).tap();
    await waitFor(element(by.id("settings-screen"))).not.toBeVisible().withTimeout(15000);
    await device.pressBack();
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
  }, 180000);
});
