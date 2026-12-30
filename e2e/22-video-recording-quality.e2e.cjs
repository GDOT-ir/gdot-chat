const assert = require("node:assert/strict");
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
} = require("./harness/helpers.cjs");

// Video message recording quality (Settings -> Chats, data & backup -> Voice and video messages).
// The same setting applies to video messages recorded in 1:1 chats and in groups, because both
// rooms use the shared VideoMessageRecorder in components/video-message.tsx.
const OPTIONS = ["original", "hd", "standard"];
const LABELS = { original: "Original", hd: "HD", standard: "Standard" };

async function openSettings() {
  await openTab("settings");
  await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
}

async function openQualityScreen() {
  await openSettings();
  await scrollSettingsTo("settings-row-voice-video");
  await element(by.id("settings-row-voice-video")).tap();
  await waitFor(element(by.id("video-quality-screen"))).toBeVisible().withTimeout(15000);
}

async function isSelected(q) {
  const attrs = await element(by.id("video-quality-" + q)).getAttributes();
  const node = attrs.elements ? attrs.elements[0] : attrs;
  const state = node.accessibilityState || {};
  if (typeof state.selected === "boolean") return state.selected;
  return node.selected === true;
}

async function expectSelected(q) {
  for (const other of OPTIONS) {
    const selected = await isSelected(other);
    assert.strictEqual(selected, other === q, "video-quality-" + other + " selected=" + selected + ", expected choice " + q);
  }
}

async function expectRowLabel(q) {
  await goBackTo("settings-screen");
  await scrollSettingsTo("settings-row-voice-video");
  await expect(element(by.text(LABELS[q])).withAncestor(by.id("settings-row-voice-video"))).toExist();
}

describe("22 video message recording quality", () => {
  beforeAll(async () => {
    await launchFreshApp();
    await registerWithPin({ username: uniqueUser("vq") });
  }, 300000);

  it("opens from Settings and defaults to HD", async () => {
    await openQualityScreen();
    for (const q of OPTIONS) {
      await expect(element(by.id("video-quality-" + q))).toBeVisible();
    }
    await expectSelected("hd");
    await expectRowLabel("hd");
  }, 300000);

  it("lets the user pick Original (no quality cap) and shows it on the Settings row", async () => {
    await openQualityScreen();
    await element(by.id("video-quality-original")).tap();
    await expectSelected("original");
    await expectRowLabel("original");
  }, 300000);

  it("keeps Original after restarting the app", async () => {
    await device.terminateApp();
    await relaunchAppKeepingData();
    await unlockWithPin(DEFAULT_PIN);
    await openQualityScreen();
    await expectSelected("original");
  }, 300000);

  it("lets the user switch to Standard", async () => {
    await element(by.id("video-quality-standard")).tap();
    await expectSelected("standard");
    await expectRowLabel("standard");
    await openQualityScreen();
    await element(by.id("video-quality-hd")).tap();
    await expectSelected("hd");
  }, 300000);
});
