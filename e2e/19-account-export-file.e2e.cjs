// Account export file IO on a real device (Expo file-system cast cleanup).
// "Export My Data" writes the JSON export to cache/gdot-account-export/ with Expo's asynchronous
// File.write and then opens the native share sheet. The export must finish (button leaves the
// "Preparing export…" state) without an error, and the app must stay responsive afterwards.
const {
  uniqueUser,
  DEFAULT_PIN,
  enterLockSecret,
  launchFreshApp,
  registerWithPin,
  waitAndTap,
  openTab,
  scrollSettingsTo,
  sleep,
  adb,
} = require("./harness/helpers.cjs");

function focusedWindow() {
  try {
    return adb(["shell", "dumpsys", "window"]);
  } catch {
    return "";
  }
}

// The share sheet is a separate system window on top of the app. While it is open, Detox cannot
// see the app ("No activities in stage RESUMED"), so detect it from the focused window instead.
async function waitForShareSheet(timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const dump = focusedWindow();
    const focus = (dump.match(/mCurrentFocus=(.*)/) || [])[1] || "";
    if (/chooser|ResolverActivity|ShareSheet|intentresolver/i.test(focus)) return;
    await sleep(500);
  }
  throw new Error("Share sheet did not open after export. " + focusedWindow().split("\n").filter((l) => l.includes("mCurrentFocus")).join(" "));
}

async function dismissShareSheet() {
  // The share sheet is a system window; back closes it on Android.
  try {
    await device.pressBack();
  } catch {
    /* already dismissed */
  }
  await sleep(1000);
  // Opening the share sheet sends the app to the background, and the default
  // "Lock when I leave the app: Immediately" then shows the PIN lock screen.
  // That is intended security behaviour, so unlock and continue on Settings.
  try {
    await waitFor(element(by.id("lock-screen"))).toBeVisible().withTimeout(5000);
  } catch {
    return;
  }
  await enterLockSecret(DEFAULT_PIN);
  await waitFor(element(by.id("lock-screen"))).not.toBeVisible().withTimeout(30000);
  // After unlocking, the app opens the Chats tab, so go back to Settings.
  await openTab("settings");
  await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
}

describe("Account export writes its file before sharing", () => {
  beforeAll(async () => {
    await launchFreshApp();
    await registerWithPin({ username: uniqueUser("export") });
  });

  it("opens Settings and shows the account data card", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-export-data-button");
    await expect(element(by.id("settings-export-data-button"))).toBeVisible();
  });

  it("exports account data without an error and leaves Settings usable", async () => {
    await scrollSettingsTo("settings-export-data-button");
    await waitAndTap("settings-export-data-button", 20000);
    await waitForShareSheet();
    await dismissShareSheet();
    // The button label returns to "Export My Data" once the export finished; check it by id,
    // because the label is a child text and the button may be scrolled.
    await waitFor(element(by.id("settings-export-data-button"))).toExist().withTimeout(60000);
    await scrollSettingsTo("settings-export-data-button");
    await waitFor(element(by.text("Export My Data").withAncestor(by.id("settings-export-data-button")))).toExist().withTimeout(60000);
    await scrollSettingsTo("account-data-card");
    await expect(element(by.id("account-data-card"))).toBeVisible();
    await expect(element(by.text("Preparing export…"))).not.toBeVisible();
  });

  it("can export again after the temporary export file was cleaned up", async () => {
    await scrollSettingsTo("settings-export-data-button");
    await waitAndTap("settings-export-data-button", 20000);
    await waitForShareSheet();
    await dismissShareSheet();
    // The button label returns to "Export My Data" once the export finished; check it by id,
    // because the label is a child text and the button may be scrolled.
    await waitFor(element(by.id("settings-export-data-button"))).toExist().withTimeout(60000);
    await scrollSettingsTo("settings-export-data-button");
    await waitFor(element(by.text("Export My Data").withAncestor(by.id("settings-export-data-button")))).toExist().withTimeout(60000);
    await expect(element(by.id("settings-export-data-button"))).toBeVisible();
  });
});
