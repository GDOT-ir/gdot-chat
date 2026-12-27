const {
  uniqueUser,
  DEFAULT_PIN,
  launchFreshApp,
  relaunchAppKeepingData,
  registerWithPin,
  unlockWithPin,
  enterLockSecret,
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
    await expect(element(by.id("secure-pin-keypad"))).not.toBeVisible();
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
    // DEFAULT_PIN is digits only, so the lock screen shows the numeric keypad.
    await enterLockSecret("99999999");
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
