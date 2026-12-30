const {
  uniqueUser,
  DEFAULT_PIN,
  launchFreshApp,
  registerWithPin,
  openTab,
  scrollSettingsTo,
} = require("./harness/helpers.cjs");

describe("Lighter mode", () => {
  const username = uniqueUser("lighter");

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  }, 240000);

  it("shows Lighter mode in the normal settings list and remembers the switch", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-row-fast-mode");
    await expect(element(by.id("settings-row-fast-mode"))).toBeVisible();
    await expect(element(by.text("Lighter mode"))).toBeVisible();
    await expect(element(by.text("Fewer animations and effects, for slower phones"))).toBeVisible();
    await expect(element(by.text("Fast mode"))).not.toExist();

    const toggle = element(by.id("settings-toggle-fast-mode"));
    await expect(toggle).toHaveToggleValue(false);
    await element(by.id("settings-row-fast-mode")).tap();
    await expect(toggle).toHaveToggleValue(true);

    await openTab("chats");
    await openTab("settings");
    await scrollSettingsTo("settings-toggle-fast-mode");
    await expect(element(by.id("settings-toggle-fast-mode"))).toHaveToggleValue(true);

    await element(by.id("settings-row-fast-mode")).tap();
    await expect(element(by.id("settings-toggle-fast-mode"))).toHaveToggleValue(false);
  }, 180000);
});
