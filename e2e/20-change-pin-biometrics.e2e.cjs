const assert = require("node:assert/strict");
const { randomInt } = require("node:crypto");
const {
  uniqueUser,
  DEFAULT_PIN,
  launchFreshApp,
  registerWithPin,
  relaunchAppKeepingData,
  unlockWithPin,
  goBackTo,
  openTab,
  scrollSettingsTo,
  waitAndTap,
  waitAndType,
  adb,
  sleep,
} = require("./harness/helpers.cjs");

const newPin = () => {
  let pin = "";
  do {
    pin = Array.from({ length: 8 }, () => String(randomInt(10))).join("");
  } while (pin === DEFAULT_PIN);
  return pin;
};

async function visible(id, timeout = 1500) {
  try {
    await waitFor(element(by.id(id))).toBeVisible().withTimeout(timeout);
    return true;
  } catch {
    return false;
  }
}

async function openSecuritySettings() {
  await openTab("settings");
  await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
  await scrollSettingsTo("settings-change-pin-row");
}

async function openChangePin() {
  await openSecuritySettings();
  await waitAndTap("settings-change-pin-row", 20000);
  await waitFor(element(by.id("change-pin-screen"))).toBeVisible().withTimeout(20000);
}

async function submit(current, next) {
  await waitAndType("change-pin-current", current, 20000);
  await waitAndType("change-pin-new", next, 20000);
  await waitAndType("change-pin-confirm", next, 20000);
  await scrollToSubmit();
  await waitAndTap("change-pin-submit", 20000);
}

async function scrollToSubmit() {
  if (await visible("change-pin-submit", 500)) return;
  await element(by.id("change-pin-screen")).scroll(300, "down");
}

async function dismissChangedAlert() {
  await waitFor(element(by.text("OK"))).toBeVisible().withTimeout(60000);
  await element(by.text("OK")).tap();
  await waitFor(element(by.id("change-pin-screen"))).toBeVisible().withTimeout(20000);
  if (!(await visible("change-pin-success", 1000))) {
    await element(by.id("change-pin-screen")).scroll(300, "up");
  }
  await waitFor(element(by.id("change-pin-success"))).toBeVisible().withTimeout(20000);
}

describe("20 — Change PIN keeps the app usable and reports biometric changes", () => {
  const username = uniqueUser("changepin");
  let activePin = DEFAULT_PIN;

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  }, 240000);

  beforeEach(async () => {
    for (let i = 0; i < 4; i++) {
      if (await visible("chats-screen", 500)) return;
      if (await visible("tab-chats", 500)) {
        await openTab("chats");
        return;
      }
      await device.pressBack();
      await sleep(1000);
    }
    await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(20000);
  });

  it("keeps the screen and shows an error after a wrong current PIN", async () => {
    await openChangePin();
    let wrong = newPin();
    while (wrong === activePin) wrong = newPin();
    let replacement = newPin();
    while (replacement === wrong || replacement === activePin) replacement = newPin();
    await submit(wrong, replacement);
    await waitFor(element(by.id("change-pin-error"))).toHaveText("Wrong current PIN or password.").withTimeout(60000);
    await expect(element(by.id("change-pin-biometric-disabled"))).not.toExist();
    await goBackTo("settings-screen");
  }, 240000);

  it("changes a PIN-only lock without warning that biometrics were disabled", async () => {
    await openChangePin();
    let next = newPin();
    while (next === activePin) next = newPin();
    await submit(activePin, next);
    await dismissChangedAlert();
    activePin = next;
    await expect(element(by.id("change-pin-biometric-disabled"))).not.toExist();
    await goBackTo("settings-screen");

    // Leaving the app outside a biometric prompt must still trigger the immediate lock.
    await device.sendToHome();
    await sleep(1000);
    await device.launchApp({ newInstance: false, launchArgs: { detoxEnableSynchronization: 0 } });
    await unlockWithPin(activePin);
  }, 240000);

  it("explains how to re-enable biometrics when renewal is cancelled", async () => {
    await openSecuritySettings();
    try {
      await scrollSettingsTo("app-lock-biometric-switch");
    } catch {
      // Devices without strong biometrics do not render the switch.
      console.log("Skipping biometric renewal: this device has no strong biometric switch.");
      return;
    }
    if (!(await visible("app-lock-biometric-switch"))) {
      console.log("Skipping biometric renewal: this device has no strong biometric switch.");
      return;
    }
    if (device.getPlatform() !== "android") {
      console.log("Skipping biometric renewal: cancellation in this test uses Android system navigation.");
      return;
    }

    await element(by.id("app-lock-biometric-switch")).tap();
    let enabled = false;
    for (let i = 0; i < 10 && !enabled; i++) {
      try {
        adb(["emu", "finger", "touch", "1"]);
      } catch {}
      await sleep(1000);
      try {
        await expect(element(by.id("app-lock-biometric-switch"))).toHaveToggleValue(true);
        enabled = true;
      } catch {}
    }
    if (!enabled) {
      adb(["shell", "input", "keyevent", "4"]);
      console.log("Skipping biometric renewal: no enrolled emulator fingerprint could enable it.");
      return;
    }

    await openChangePin();
    let next = newPin();
    while (next === activePin) next = newPin();
    await submit(activePin, next);
    activePin = next;

    // Wait for the system biometric prompt, then cancel it.
    let cancelled = false;
    for (let i = 0; i < 40; i++) {
      try {
        const screen = adb(["shell", "dumpsys", "window"]);
        if (/BiometricPrompt|BiometricDialog|AuthContainerView|BiometricView/i.test(screen)) {
          adb(["shell", "input", "keyevent", "4"]);
          cancelled = true;
          break;
        }
      } catch {}
      await sleep(500);
    }
    assert.ok(cancelled, "Changing the PIN did not open the biometric renewal prompt");

    await dismissChangedAlert();
    if (!(await visible("change-pin-biometric-disabled", 1000))) {
      await element(by.id("change-pin-screen")).scroll(250, "down");
    }
    await waitFor(element(by.id("change-pin-biometric-disabled"))).toBeVisible().withTimeout(20000);
    await expect(element(by.text(/To turn biometric unlock back on/))).toBeVisible();

    await goBackTo("settings-screen");
    await scrollSettingsTo("app-lock-biometric-switch");
    await expect(element(by.id("app-lock-biometric-switch"))).toHaveToggleValue(false);
  }, 300000);

  it("unlocks with the latest PIN after restarting the app", async () => {
    await relaunchAppKeepingData();
    await unlockWithPin(activePin);
    await expect(element(by.id("chats-screen"))).toBeVisible();
  }, 180000);
});
