const {
  uniqueUser,
  DEFAULT_PIN,
  launchFreshApp,
  relaunchAppKeepingData,
  registerWithPin,
  unlockWithPin,
  waitAndTap,
  waitAndType,
} = require("./harness/helpers.cjs");

describe("01 — Auth, Recovery Code, PIN & Auto-Lock", () => {
  const username = uniqueUser("auth");

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
  }, 240000);

  it("completes passwordless signup, recovery code confirmation, and single PIN setup", async () => {
    await registerWithPin({ username, pin: DEFAULT_PIN });
    await expect(element(by.id("chats-screen"))).toBeVisible();
    await expect(element(by.id("lock-pin-input"))).not.toBeVisible();
  }, 240000);

  it("cold start requires one PIN unlock and returns to Chats", async () => {
    await device.terminateApp();
    await relaunchAppKeepingData();
    await unlockWithPin(DEFAULT_PIN);
    await expect(element(by.id("chats-screen"))).toBeVisible();
  }, 180000);

  it("wrong PIN increments attempt counter and rejects unlock before accepting valid PIN", async () => {
    await device.terminateApp();
    await relaunchAppKeepingData();
    await waitFor(element(by.id("lock-pin-input"))).toBeVisible().withTimeout(45000);
    await waitAndType("lock-pin-input", "99999999", 20000);
    await waitAndTap("pin-unlock-button", 15000);
    await waitFor(element(by.text("OK"))).toBeVisible().withTimeout(45000);
    await element(by.text("OK")).tap();
    await waitFor(element(by.id("pin-attempts-left"))).toBeVisible().withTimeout(15000);
    await unlockWithPin(DEFAULT_PIN);
    await expect(element(by.id("chats-screen"))).toBeVisible();
  }, 180000);

  it("backgrounding the app triggers auto-lock and requires PIN on return", async () => {
    await expect(element(by.id("chats-screen"))).toBeVisible();
    await device.sendToHome();
    await relaunchAppKeepingData();
    await unlockWithPin(DEFAULT_PIN);
    await expect(element(by.id("chats-screen"))).toBeVisible();
  }, 180000);
});
