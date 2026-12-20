const {
  uniqueUser,
  DEFAULT_PIN,
  DEFAULT_DURESS_PIN,
  launchFreshApp,
  relaunchAppKeepingData,
  registerWithPin,
  openTab,
  scrollSettingsTo,
  waitAndTap,
  waitAndType,
  sleep,
} = require("./harness/helpers.cjs");

describe("05 — Privacy Cards (Sealed Sender / KT Witness) & Duress PIN Wipe", () => {
  const username = uniqueUser("priv");

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  }, 240000);

  it("verifies Sealed Sender & Key Transparency witness cards in Settings", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-sealed-sender-card");
    await expect(element(by.id("settings-sealed-sender-status"))).toBeVisible();
    await scrollSettingsTo("settings-kt-witness-card");
    await expect(element(by.id("settings-kt-witness-status"))).toBeVisible();
  }, 180000);

  it("configures duress PIN and confirms entering duress PIN wipes local data cleanly", async () => {
    await scrollSettingsTo("settings-duress-row");
    await element(by.id("settings-duress-row")).tap();
    await waitAndType("duress-app-pin", DEFAULT_PIN, 20000);
    await waitAndType("duress-new-pin", DEFAULT_DURESS_PIN, 15000);
    await waitAndType("duress-confirm-pin", DEFAULT_DURESS_PIN, 15000);
    await waitAndTap("duress-save", 15000);
    await sleep(1200);
    await waitFor(element(by.text("OK"))).toBeVisible().withTimeout(45000);
    await element(by.text("OK")).tap();

    // Relaunch and unlock with duress PIN -> local data wiped -> lands back on login/auth
    await device.terminateApp();
    await relaunchAppKeepingData();
    await waitFor(element(by.id("lock-pin-input"))).toBeVisible().withTimeout(45000);
    await waitAndType("lock-pin-input", DEFAULT_DURESS_PIN, 20000);
    await waitAndTap("pin-unlock-button", 15000);
    await sleep(1500);
    try {
      await expect(element(by.id("pin-unlock-button"))).toBeVisible();
      await element(by.id("pin-unlock-button")).tap();
    } catch {}
    await waitFor(element(by.id("login-register-link"))).toBeVisible().withTimeout(90000);
  }, 240000);
});
