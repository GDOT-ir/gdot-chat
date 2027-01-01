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
  openTabReady,
  scrollSettingsTo,
} = require("./harness/helpers.cjs");

const { execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");

// Enable when the app was built with EXPO_PUBLIC_SIGNUP_TIMING=1.
function readSignupTimingLogs() {
  const id = device.id;
  const args = id ? ["-s", id] : [];
  const output = execFileSync("adb", [...args, "logcat", "-d", "-v", "brief"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  // Return only fixed timing records; never forward unrelated device logs.
  const timings = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/\[signup-timing\] ([a-z-]+) (ok|failed) (\d+)ms/);
    if (match) timings.push({ step: match[1], outcome: match[2], ms: Number(match[3]) });
  }
  return timings;
}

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
    assert.ok(ms < MAX_SETUP_MS, "signup PIN setup took " + ms + "ms");
    if (device.getPlatform() === "android" && process.env.EXPO_PUBLIC_SIGNUP_TIMING === "1") {
      const timings = readSignupTimingLogs();
      for (const step of ["create-kek", "open-db", "prepare-device", "create-account", "persist-account", "login", "navigate", "total"]) {
        const matches = timings.filter((t) => t.step === step);
        assert.ok(matches.length > 0, "missing signup timing for " + step);
        assert.strictEqual(matches[matches.length - 1].outcome, "ok");
        console.log("[e2e-timing] " + step + ": " + matches[matches.length - 1].ms + "ms");
      }
    }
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
    await openTabReady("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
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
