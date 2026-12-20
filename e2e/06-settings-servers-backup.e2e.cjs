const {
  uniqueUser,
  DEFAULT_PIN,
  launchFreshApp,
  registerWithPin,
  openTab,
  scrollSettingsTo,
  waitAndTap,
} = require("./harness/helpers.cjs");

describe("06 — Settings, Server Profiles, Encrypted Backup & Destructive Sign-Out", () => {
  const username = uniqueUser("cfg");

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  }, 240000);

  it("opens Server Profiles and Encrypted Backup screens from Settings", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);

    await scrollSettingsTo("settings-servers-card");
    await element(by.id("settings-servers-card")).tap();
    await waitFor(element(by.text("Servers"))).toBeVisible().withTimeout(20000);
    await device.pressBack();
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);

    await scrollSettingsTo("settings-backup-card");
    await element(by.id("settings-backup-card")).tap();
    await waitFor(element(by.id("backup-screen"))).toBeVisible().withTimeout(20000);
    await expect(element(by.id("backup-create"))).toBeVisible();
    await expect(element(by.id("backup-restore"))).toBeVisible();
    await device.pressBack();
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
  }, 180000);

  it("opens destructive sign-out confirmation modal and allows cancelling", async () => {
    await scrollSettingsTo("settings-logout-button");
    await element(by.id("settings-logout-button")).tap();
    await waitFor(element(by.text("Delete and log out"))).toBeVisible().withTimeout(15000);
    await waitFor(element(by.text("Cancel"))).toBeVisible().withTimeout(10000);
    await element(by.text("Cancel")).tap();
    await expect(element(by.id("settings-screen"))).toBeVisible();
  }, 120000);
});
