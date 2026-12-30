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

describe("Safety checkup, Privacy, and Settings QR", () => {
  const username = uniqueUser("checkup");

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  }, 240000);

  it("opens the Safety checkup checklist from Settings", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-security-summary-card");
    await element(by.id("settings-security-summary-card")).tap();
    await waitFor(element(by.id("safety-checkup-screen"))).toBeVisible().withTimeout(15000);
    await expect(element(by.id("safety-checkup-app-lock"))).toBeVisible();
    await expect(element(by.id("safety-checkup-recovery-detail"))).toHaveText("Not checked. This phone does not keep a record of whether you saved your recovery code.");
    await expect(element(by.id("safety-checkup-emergency-erase"))).toBeVisible();
    await element(by.id("safety-checkup-privacy")).tap();
    await waitFor(element(by.id("privacy-screen"))).toBeVisible().withTimeout(15000);
    await expect(element(by.id("settings-blocked-users-card"))).toBeVisible();
    await expect(element(by.id("privacy-group-unverified-toggle"))).toBeVisible();
    await expect(element(by.id("privacy-cancel-invite-links"))).toBeVisible();
  }, 180000);

  it("opens Privacy from its Settings row and Contact QR from the header button", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-row-privacy");
    await expect(element(by.text("Strict"))).not.toExist();
    await element(by.id("settings-row-privacy")).tap();
    await waitFor(element(by.id("privacy-screen"))).toBeVisible().withTimeout(15000);
    await element(by.id("privacy-cancel-invite-links")).tap();
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(15000);
    await scrollSettingsTo("settings-sealed-rotate-key");
    await expect(element(by.id("settings-sealed-rotate-key"))).toBeVisible();

    await element(by.id("settings-header-qr")).tap();
    await waitFor(element(by.id("contact-qr-tab-my"))).toBeVisible().withTimeout(15000);
  }, 180000);

  it("shows the real linked-device count instead of a fixed 2 when the list differs", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-row-devices");
    await expect(element(by.id("settings-row-devices"))).toBeVisible();
    await expect(element(by.text("1").withAncestor(by.id("settings-row-devices")))).toBeVisible();
  }, 180000);
});
