/**
 * Signup PIN setup timing plus lock / unlock / change-PIN over the native C Argon2id and the raw
 * SQLCipher key. Uses a fresh install and a fresh user. Only durations are logged.
 */
const {
  uniqueUser,
  launchFreshApp,
  relaunchAppKeepingData,
  registerWithPin,
  unlockWithPin,
  enterLockSecret,
  waitAndTap,
  waitAndType,
  openTab,
  scrollSettingsTo,
} = require("./harness/helpers.cjs");

// Generous ceiling for slow emulators; the logged value is the useful signal.
const MAX_SETUP_MS = Number(process.env.GDOT_E2E_MAX_SETUP_MS || 60000);

function randomPin() {
  return String(10000000 + Math.floor(Math.random() * 89999999));
}

function logTiming(step, startedAt) {
  const ms = Date.now() - startedAt;
  console.log(`[e2e-timing] ${step}: ${ms}ms`);
  return ms;
}

async function coldStart() {
  await device.terminateApp();
  await relaunchAppKeepingData();
}

async function timedUnlock(step, pin) {
  const startedAt = Date.now();
  await unlockWithPin(pin);
  logTiming(step, startedAt);
  await expect(element(by.id("chats-screen"))).toBeVisible();
}

describe("15 — Signup PIN performance, lock, unlock and change PIN", () => {
  const username = uniqueUser("perf");
  const pin = randomPin();
  let nextPin = randomPin();
  while (nextPin === pin) nextPin = randomPin();

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
  }, 240000);

  it("signs up a fresh user and records how long PIN setup takes", async () => {
    let submittedAt = 0;
    await registerWithPin({ username, pin, onPinSubmit: () => { submittedAt = Date.now(); } });
    const ms = logTiming("signup-pin-setup", submittedAt);
    expect(ms).toBeLessThan(MAX_SETUP_MS);
    await expect(element(by.id("chats-screen"))).toBeVisible();
  }, 240000);

  it("unlocks after a cold start", async () => {
    await coldStart();
    await timedUnlock("cold-unlock", pin);
  }, 180000);

  it("locks in the background and unlocks again", async () => {
    await device.sendToHome();
    await relaunchAppKeepingData();
    await timedUnlock("resume-unlock", pin);
  }, 180000);

  it("changes the PIN", async () => {
    await openTab("settings");
    await scrollSettingsTo("settings-change-pin-row");
    await waitAndTap("settings-change-pin-row");
    await waitAndType("change-pin-current", pin);
    await waitAndType("change-pin-new", nextPin);
    await waitAndType("change-pin-confirm", nextPin);
    const startedAt = Date.now();
    await waitAndTap("change-pin-submit");
    await waitFor(element(by.text("OK"))).toBeVisible().withTimeout(60000);
    logTiming("change-pin", startedAt);
    await element(by.text("OK")).tap();
    await waitFor(element(by.id("change-pin-success"))).toBeVisible().withTimeout(15000);
  }, 180000);

  it("rejects the old PIN and opens the same database with the new one", async () => {
    await coldStart();
    await enterLockSecret(pin);
    await waitFor(element(by.text("OK"))).toBeVisible().withTimeout(45000);
    await element(by.text("OK")).tap();
    await timedUnlock("unlock-after-change", nextPin);
  }, 180000);
});
