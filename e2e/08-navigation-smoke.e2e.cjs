const {
  uniqueUser,
  DEFAULT_PIN,
  launchFreshApp,
  relaunchAppKeepingData,
  registerWithPin,
  unlockWithPin,
  openTab,
  scrollSettingsTo,
} = require("./harness/helpers.cjs");

describe("08 — Navigation Smoke (Tabs, Devices, Mesh Diagnostics & Lock Stability)", () => {
  const username = uniqueUser("nav");

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  }, 240000);

  it("navigates cleanly across all 4 tabs, Devices, and Mesh Diagnostics", async () => {
    await openTab("contacts");
    await waitFor(element(by.id("contacts-add-button"))).toBeVisible().withTimeout(20000);

    await openTab("profile");
    await waitFor(element(by.id("profile-screen"))).toBeVisible().withTimeout(20000);

    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);

    await scrollSettingsTo("settings-devices-row");
    await element(by.id("settings-devices-row")).tap();
    await waitFor(element(by.id("devices-link-new"))).toBeVisible().withTimeout(20000);
    await device.pressBack();
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);

    // Plain-language UI (B): nearby messaging details moved to Settings → Advanced.
    await scrollSettingsTo("settings-advanced-toggle");
    await element(by.id("settings-advanced-toggle")).tap();
    await scrollSettingsTo("settings-mesh-open-diagnostics");
    await element(by.id("settings-mesh-open-diagnostics")).tap();
    await waitFor(element(by.id("mesh-diag-capabilities"))).toBeVisible().withTimeout(20000);
    await device.pressBack();
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);

    await openTab("chats");
    await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(20000);
  }, 240000);

  it("survives two consecutive cold lock/unlock cycles without losing navigation state", async () => {
    for (let i = 0; i < 2; i++) {
      await device.terminateApp();
      await relaunchAppKeepingData();
      await unlockWithPin(DEFAULT_PIN);
      await expect(element(by.id("chats-screen"))).toBeVisible();
    }
  }, 240000);
});
