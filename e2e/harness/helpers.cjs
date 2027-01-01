const { execFileSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

const METRO_PORT = Number(process.env.GDOT_E2E_METRO_PORT || 8081);
const API_PORT = Number(process.env.GDOT_E2E_API_PORT || 5066);
const BRIDGE_URL = process.env.GDOT_E2E_BRIDGE_URL || "http://127.0.0.1:5099";
const ANDROID_SDK = process.env.ANDROID_HOME || path.join(os.homedir(), "Library/Android/sdk");
const ADB = path.join(ANDROID_SDK, "platform-tools/adb");
const DEV_CLIENT_URL = `exp+gdot-chat://expo-development-client/?url=${encodeURIComponent(`http://127.0.0.1:${METRO_PORT}`)}`;

const DEFAULT_PIN = "12345678";
const DEFAULT_DURESS_PIN = "87654321";

function uniqueUser(prefix = "e2e") {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function adb(args) {
  const serial = device.id;
  const fullArgs = serial ? ["-s", serial, ...args] : args;
  // `dumpsys input_method` alone is over 1 MB on this emulator, above execFileSync's default
  // 1 MB maxBuffer, which made adb fail with ENOBUFS.
  return execFileSync(ADB, fullArgs, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function reversePorts() {
  try {
    adb(["reverse", `tcp:${METRO_PORT}`, `tcp:${METRO_PORT}`]);
    adb(["reverse", `tcp:${API_PORT}`, `tcp:${API_PORT}`]);
  } catch {}
}

function setNetworkOnline(online) {
  const mode = online ? "enable" : "disable";
  adb(["shell", "svc", "wifi", mode]);
  adb(["shell", "svc", "data", mode]);
  try {
    if (online) {
      adb(["reverse", "tcp:" + API_PORT, "tcp:" + API_PORT]);
    } else {
      adb(["reverse", "--remove", "tcp:" + API_PORT]);
    }
  } catch {}
}

async function bridgePost(endpoint, body = {}) {
  const res = await fetch(`${BRIDGE_URL}${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(`peer-bridge ${endpoint} failed (${res.status}): ${json.error || JSON.stringify(json)}`);
  }
  return json;
}

const peerApi = {
  createPeer: (label, options = {}) => bridgePost("/peers", { label, media: options.media === true }),
  receivedMedia: (peerId) => bridgePost("/peers/" + encodeURIComponent(peerId) + "/received-media"),
  mediaGroups: (peerId) => bridgePost("/peers/" + encodeURIComponent(peerId) + "/media-groups"),
  addContact: (peerId, username) =>
    bridgePost("/peers/" + encodeURIComponent(peerId) + "/add-contact", { username }),
  sendDirect: (peerId, toUsername, text) =>
    bridgePost(`/peers/${encodeURIComponent(peerId)}/send-direct`, { toUsername, text }),
  sendDirectBurst: (peerId, toUsername, texts) =>
    bridgePost(`/peers/${encodeURIComponent(peerId)}/send-direct-burst`, { toUsername, texts }),
  sync: (peerId) => bridgePost(`/peers/${encodeURIComponent(peerId)}/sync`),
  createGroup: (peerId, name, memberUsernames) =>
    bridgePost(`/peers/${encodeURIComponent(peerId)}/create-group`, { name, memberUsernames }),
  sendGroup: (peerId, groupId, text) =>
    bridgePost(`/peers/${encodeURIComponent(peerId)}/send-group`, { groupId, text }),
};

async function launchFreshApp({ deleteData = true } = {}) {
  reversePorts();
  await device.launchApp({
    newInstance: true,
    delete: deleteData,
    url: DEV_CLIENT_URL,
    launchArgs: { detoxEnableSynchronization: 0 },
  });
  await device.disableSynchronization();
  await dismissDevMenuIfPresent(25000);
}

async function relaunchAppKeepingData() {
  reversePorts();
  await device.launchApp({
    newInstance: true,
    delete: false,
    url: DEV_CLIENT_URL,
    launchArgs: { detoxEnableSynchronization: 0 },
  });
  await device.disableSynchronization();
  await dismissDevMenuIfPresent(25000);
}

async function waitAndTap(testId, timeout = 30000) {
  await waitFor(element(by.id(testId))).toBeVisible().withTimeout(timeout);
  await element(by.id(testId)).tap();
}

async function waitAndType(testId, text, timeout = 30000) {
  await waitFor(element(by.id(testId))).toBeVisible().withTimeout(timeout);
  await element(by.id(testId)).replaceText(text);
  await sleep(200);
}

async function dismissDevMenuIfPresent(timeoutMs = 35000) {
  const until = Date.now() + timeoutMs;
  let pressedBack = 0;
  while (Date.now() < until) {
    await dismissSystemDialogs();
    for (const id of ["login-register-link", "register-username-input", "lock-pin-input", "secure-pin-keypad", "enable-biometrics-skip", "chats-screen"]) {
      try {
        await expect(element(by.id(id))).toBeVisible();
        return;
      } catch {}
    }
    try {
      await expect(element(by.text("Continue"))).toBeVisible();
      await element(by.text("Continue")).tap();
      await sleep(800);
    } catch {}
    try {
      await expect(element(by.text("Close"))).toBeVisible();
      await element(by.text("Close")).tap();
      await sleep(500);
    } catch {}
    // Expo SDK 58 dev-menu onboarding sheet lives in a Compose overlay inside MainActivity:
    // send at most ONE Back (KEYCODE_BACK = 4) after 7s so we dismiss the overlay without ever exiting MainActivity.
    if (Date.now() > until - timeoutMs + 7000 && pressedBack < 1) {
      try {
        // Back would also close the 16 KB compatibility dialog, which must fail the test instead.
        assertNoPageSizeDialog();
        adb(["shell", "input", "keyevent", "4"]);
        pressedBack++;
        await sleep(1200);
      } catch {}
    }
    await sleep(1000);
  }
}

async function completeRecoveryCodeSetup() {
  await waitFor(element(by.id("recovery-word-1"))).toBeVisible().withTimeout(30000);
  const words = {};
  for (let i = 1; i <= 24; i++) {
    const attrs = await element(by.id(`recovery-word-${i}`)).getAttributes();
    const raw = String(attrs.text || attrs.label || "");
    words[i] = raw.replace(/^\d+\.\s*/, "").trim();
  }
  try {
    await waitFor(element(by.id("recovery-wrote-down-button"))).toBeVisible().withTimeout(5000);
  } catch {
    await element(by.id("recovery-word-12")).swipe("up", "fast", 0.7);
    await waitFor(element(by.id("recovery-wrote-down-button"))).toBeVisible().withTimeout(10000);
  }
  await element(by.id("recovery-wrote-down-button")).tap();

  for (let i = 0; i < 3; i++) {
    const id = `recovery-confirm-input-${i}`;
    await waitFor(element(by.id(id))).toBeVisible().withTimeout(15000);
    const attrs = await element(by.id(id)).getAttributes();
    const hint = String(attrs.placeholder || attrs.hint || attrs.label || "");
    const m = hint.match(/Word #(\d+)/i);
    if (!m) throw new Error(`Could not parse word position from ${id}: ${JSON.stringify(attrs)}`);
    const pos = Number(m[1]);
    await element(by.id(id)).replaceText(words[pos]);
    await sleep(150);
  }
  await sleep(250);
  await waitAndTap("recovery-confirm-button", 15000);
  // Retry tap once if soft-keyboard dismissal absorbed the first tap
  await sleep(1000);
  try {
    await expect(element(by.id("recovery-confirm-button"))).toBeVisible();
    await element(by.id("recovery-confirm-button")).tap();
  } catch {}
  return words;
}

async function registerWithPin({ username, pin = DEFAULT_PIN, onPinSubmit }) {
  await dismissDevMenuIfPresent();
  try {
    await waitFor(element(by.id("login-register-link"))).toBeVisible().withTimeout(25000);
    await element(by.id("login-register-link")).tap();
  } catch {}
  await waitAndType("register-username-input", username, 30000);
  await waitAndTap("register-continue-button", 15000);
  // Retry tap once if soft-keyboard dismissal absorbed the first tap
  await sleep(1200);
  try {
    await expect(element(by.id("register-continue-button"))).toBeVisible();
    await element(by.id("register-continue-button")).tap();
  } catch {}

  await completeRecoveryCodeSetup();

  await waitAndType("set-pin-input", pin, 30000);
  await waitAndType("set-pin-confirm-input", pin, 15000);
  if (onPinSubmit) {
    await waitFor(element(by.id("set-pin-submit-button"))).toBeVisible().withTimeout(15000);
    onPinSubmit();
    await element(by.id("set-pin-submit-button")).tap();
    await skipBiometricsStepIfShown(90000);
  } else {
    await waitAndTap("set-pin-submit-button", 15000);
    await skipBiometricsStepIfShown();
  }
  await dismissSystemDialogs();
  await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(90000);
}

async function isVisible(id, timeout = 800) {
  try {
    await waitFor(element(by.id(id))).toBeVisible().withTimeout(timeout);
    return true;
  } catch {
    return false;
  }
}

/** After signup the optional biometrics step may appear; skip it so the flow reaches Chats. */
async function skipBiometricsStepIfShown(timeoutMs = 8000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await isVisible("chats-screen", 500)) return;
    if (await isVisible("enable-biometrics-skip", 500)) {
      await element(by.id("enable-biometrics-skip")).tap();
      return;
    }
  }
}

/**
 * Types the lock secret. A digits-only PIN shows the numeric keypad (secure-pin-keypad);
 * a password, or a legacy install without a stored kind switched to text, shows lock-pin-input.
 */
async function enterLockSecret(secret, timeoutMs = 45000) {
  const until = Date.now() + timeoutMs;
  let mode = null;
  while (Date.now() < until && !mode) {
    if (await isVisible("secure-pin-keypad", 700)) mode = "keypad";
    else if (await isVisible("lock-pin-input", 700)) mode = "text";
  }
  if (!mode) throw new Error("Lock screen input did not appear");
  if (mode === "keypad") {
    if (!/^\d+$/.test(secret)) throw new Error("Numeric keypad cannot type a non-digit secret");
    for (const ch of secret) await element(by.id(`pin-key-${ch}`)).tap();
  } else {
    await element(by.id("lock-pin-input")).replaceText(secret);
    await sleep(250);
  }
  await element(by.id("pin-unlock-button")).tap();
  await sleep(1500);
  try {
    await expect(element(by.id("pin-unlock-button"))).toBeVisible();
    await element(by.id("pin-unlock-button")).tap();
  } catch {}
}

async function unlockWithPin(pin = DEFAULT_PIN) {
  await enterLockSecret(pin);
  await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(60000);
}

async function openTab(tabName) {
  await waitAndTap(`tab-${tabName}`, 20000);
}

async function scrollSettingsTo(testId) {
  try {
    await waitFor(element(by.id(testId))).toBeVisible().whileElement(by.id("settings-screen")).scroll(350, "down");
  } catch {
    await waitFor(element(by.id(testId))).toBeVisible().whileElement(by.id("settings-screen")).scroll(350, "up");
  }
}


async function goBackTo(testId, maxPresses = 4) {
  for (let i = 0; i < maxPresses; i++) {
    try {
      await waitFor(element(by.id(testId))).toBeVisible().withTimeout(4000);
      return;
    } catch {
      await device.pressBack();
      await sleep(1500);
    }
  }
  await waitFor(element(by.id(testId))).toBeVisible().withTimeout(15000);
}

async function sendChatMessage(text, inputId = "chat-composer-input", sendId = "chat-composer-send") {
  await waitAndType(inputId, text, 20000);
  await waitAndTap(sendId, 20000);
  // Confirm the send button actually fired (composer cleared -> send button hides).
  // If soft-keyboard dismissal absorbed the first tap, retry once.
  await sleep(800);
  try {
    await expect(element(by.id(sendId))).toBeVisible();
    await element(by.id(sendId)).tap();
    await sleep(500);
  } catch {}
  await waitFor(element(by.id(sendId))).not.toBeVisible().withTimeout(15000);
  await waitFor(element(by.text(text))).toBeVisible().withTimeout(30000);
}

// Send a chat/group message and confirm it landed in the message list.
// A >1 KiB bubble is taller than the visible list (especially with the keyboard open), so
// requiring >=75% visibility is flaky. Close the keyboard first, then check the bubble exists.
// If it is missing, report whether the composer error modal is showing (real send failure).
async function sendChatMessageExists(text, inputId = "chat-composer-input", sendId = "chat-composer-send") {
  await waitAndType(inputId, text, 20000);
  // The send button only exists once the draft has text. replaceText occasionally does not
  // reach the draft, so the record button stays and the send button never shows. Retry by
  // typing into the focused input before giving up.
  let sendReady = false;
  for (let attempt = 0; attempt < 3 && !sendReady; attempt++) {
    if (attempt > 0) {
      await element(by.id(inputId)).tap();
      await sleep(300);
      // replaceText sets the text directly. typeText goes through the keyboard, and the
      // composer capitalizes the first letter (CapSentences), so the sent text would not match.
      await element(by.id(inputId)).replaceText(text);
      await sleep(400);
    }
    try {
      await waitFor(element(by.id(sendId))).toExist().withTimeout(attempt === 0 ? 8000 : 6000);
      sendReady = true;
    } catch {}
  }
  if (!sendReady) {
    throw new Error("Send button " + sendId + " never appeared after typing the message (draft stayed empty)");
  }
  await element(by.id(sendId)).tap();
  await sleep(800);
  try {
    await expect(element(by.id(sendId))).toBeVisible();
    await element(by.id(sendId)).tap();
    await sleep(500);
  } catch {}
  await waitFor(element(by.id(sendId))).not.toBeVisible().withTimeout(15000);
  try {
    // KEYCODE_ESCAPE closes the soft keyboard without navigating back.
    adb(["shell", "input", "keyevent", "111"]);
    await sleep(600);
  } catch {}
  try {
    await waitFor(element(by.text(text))).toExist().withTimeout(30000);
  } catch (e) {
    let sendError = false;
    try {
      await expect(element(by.id("composer-error-modal-card"))).toExist();
      sendError = true;
    } catch {}
    throw new Error(
      "Sent message did not appear in the chat" +
        (sendError ? " (composer error modal is showing: the send failed)" : " (no send error shown)") +
        ": " + (e && e.message ? e.message : String(e)),
    );
  }
}

// Read the focused Android window without UiAutomator, which conflicts with Detox.
function focusedWindow() {
  try {
    const dump = execFileSync(ADB, ["-s", device.id, "shell", "dumpsys window | grep -E 'mCurrentFocus=|mFocusedApp='"], {
      encoding: "utf8",
      timeout: 10000,
    });
    return dump.trim().replace(/\s+/g, " ");
  } catch {
    return "";
  }
}

// The emulator uses 16 KB pages. If a native library is still built for 4 KB pages,
// Android shows PageSizeMismatchDialog over the app. Do not dismiss it: fail the test.
function pageSizeDialogShowing() {
  const focus = focusedWindow();
  const current = (focus.match(/mCurrentFocus=(.*?)(?: mFocusedApp=|$)/) || [])[1] || "";
  // Android names this system dialog's window "android" (the dialog title itself is the app label).
  return (/u0 android\}/.test(current) && /mFocusedApp=.*com\.gdotchat\.app/.test(focus)) ||
    /PageSize|16.?KB/i.test(current);
}

function assertNoPageSizeDialog() {
  if (pageSizeDialogShowing()) {
    throw new Error("Android PageSizeMismatchDialog is showing: " + focusedWindow());
  }
}

async function dismissSystemDialogs() {
  assertNoPageSizeDialog();
  const focus = focusedWindow();
  const current = (focus.match(/mCurrentFocus=(.*?)(?: mFocusedApp=|$)/) || [])[1] || "";
  if (/Application Not Responding|Application Error/.test(current)) {
    console.log("[e2e] System dialog: " + current);
  }
  return false;
}

async function dismissBlockingDialogs() {
  let dismissed = await dismissSystemDialogs();
  // Expo's development menu is drawn inside the app.
  for (const label of ["Developer menu", "This is the developer menu"]) {
    try {
      await expect(element(by.text(label))).toBeVisible();
    } catch {
      continue;
    }
    try {
      await element(by.text("Close")).tap();
      dismissed = true;
      await sleep(500);
    } catch {}
  }
  return dismissed;
}

const START_SCREENS = ["login-register-link", "register-username-input", "lock-pin-input", "secure-pin-keypad", "enable-biometrics-skip", "chats-screen"];

async function anyVisible(ids) {
  for (const id of ids) {
    try {
      await expect(element(by.id(id))).toBeVisible();
      return id;
    } catch {}
  }
  return null;
}

// Launch and make sure the app shows a known screen. If it does not, relaunch once.
async function launchReadyApp({ deleteData = true } = {}) {
  await launchFreshApp({ deleteData });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      console.log("[e2e] App start screen not visible; relaunching. " + focusedWindow());
      await relaunchAppKeepingData();
    }
    const until = Date.now() + 30000;
    while (Date.now() < until) {
      await dismissBlockingDialogs();
      if (await anyVisible(START_SCREENS)) return;
      await sleep(1000);
    }
  }
  throw new Error("App did not show a start screen after launch. " + focusedWindow());
}

// Wait until a root element is visible, closing any blocking dialog found meanwhile.
async function waitForReady(id = "chats-screen", timeoutMs = 30000) {
  const until = Date.now() + timeoutMs;
  let stable = 0;
  while (Date.now() < until) {
    const dismissed = await dismissBlockingDialogs();
    if (!dismissed && (await anyVisible([id]))) {
      stable++;
      if (stable >= 2) return;
    } else {
      stable = 0;
    }
    await sleep(500);
  }
  throw new Error("App was not ready: " + id + " is not visible. " + focusedWindow());
}

async function hideKeyboardIfShown() {
  try {
    const out = adb(["shell", "dumpsys input_method | grep mInputShown"]);
    if (/mInputShown=true/.test(out)) {
      adb(["shell", "input", "keyevent", "111"]);
      await sleep(500);
    }
  } catch {}
}

// Scroll a container until the target is fully visible, then tap it. Retry once if the
// target moved (for example because the screen finished loading) between the check and the tap.
async function scrollAndTap(targetId, containerId, timeoutMs = 20000) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    await waitFor(element(by.id(targetId))).toExist().withTimeout(timeoutMs);
    await dismissBlockingDialogs();
    try {
      await expect(element(by.id(targetId))).toBeVisible(90);
    } catch {
      try {
        await waitFor(element(by.id(targetId))).toBeVisible(90).whileElement(by.id(containerId)).scroll(300, "down");
      } catch {
        await waitFor(element(by.id(targetId))).toBeVisible(90).whileElement(by.id(containerId)).scroll(300, "up");
      }
    }
    await sleep(400);
    try {
      await element(by.id(targetId)).tap();
      return;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

// Tap a control that is not inside a scrollable list after making sure it is visible.
async function tapReady(targetId, { hideKeyboard = false, timeoutMs = 20000 } = {}) {
  await dismissBlockingDialogs();
  if (hideKeyboard) await hideKeyboardIfShown();
  await waitFor(element(by.id(targetId))).toBeVisible().withTimeout(timeoutMs);
  try {
    await element(by.id(targetId)).tap();
  } catch {
    await dismissBlockingDialogs();
    if (hideKeyboard) await hideKeyboardIfShown();
    await sleep(500);
    await waitFor(element(by.id(targetId))).toBeVisible().withTimeout(timeoutMs);
    await element(by.id(targetId)).tap();
  }
}

async function openTabReady(tabName) {
  await dismissBlockingDialogs();
  const screen = tabName + "-screen";
  const hasScreen = ["chats", "settings", "profile"].includes(tabName);
  for (let attempt = 0; attempt < 2; attempt++) {
    await tapReady("tab-" + tabName);
    if (!hasScreen) return;
    try {
      await waitFor(element(by.id(screen))).toBeVisible().withTimeout(10000);
      return;
    } catch (e) {
      const locked = await anyVisible(["lock-pin-input", "secure-pin-keypad"]);
      if (locked) {
        await unlockWithPin(DEFAULT_PIN);
        if (tabName === "chats") return;
      }
      await dismissBlockingDialogs();
      if (attempt === 1) throw new Error("Could not open tab " + tabName + ". " + focusedWindow() + " Original: " + (e && e.message ? e.message : e));
    }
  }
}

async function openPrivacyReady() {
  await openTabReady("settings");
  await scrollAndTap("settings-row-privacy", "settings-screen");
  try {
    await waitFor(element(by.id("privacy-screen"))).toBeVisible().withTimeout(10000);
  } catch {
    await dismissBlockingDialogs();
    let alreadyOpen = false;
    try {
      await expect(element(by.id("privacy-screen"))).toExist();
      alreadyOpen = true;
    } catch {}
    if (!alreadyOpen) await scrollAndTap("settings-row-privacy", "settings-screen");
    await waitFor(element(by.id("privacy-screen"))).toBeVisible().withTimeout(20000);
  }
}

function decodeXmlText(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#10;/g, " ")
    .replace(/&amp;/g, "&");
}

/** Visible accessibility nodes from the current Android screen (works while another app, such as the photo picker, is in front). */
function androidScreenNodes() {
  let xml = "";
  try {
    xml = adb(["exec-out", "uiautomator", "dump", "/dev/tty"]);
  } catch {
    return [];
  }
  return [...xml.matchAll(/<node\s+([^>]*?)\/?\s*>/g)]
    .map((match) => {
      const attrs = {};
      for (const a of match[1].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = decodeXmlText(a[2]);
      const bounds = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(attrs.bounds || "");
      return {
        text: attrs.text || "",
        desc: attrs["content-desc"] || "",
        id: attrs["resource-id"] || "",
        pkg: attrs.package || "",
        clickable: attrs.clickable === "true",
        bounds: bounds ? bounds.slice(1).map(Number) : null,
      };
    })
    .filter((n) => n.bounds && n.bounds[2] > n.bounds[0] && n.bounds[3] > n.bounds[1]);
}

function tapAndroidNode(node) {
  const [x1, y1, x2, y2] = node.bounds;
  adb(["shell", "input", "tap", String(Math.round((x1 + x2) / 2)), String(Math.round((y1 + y2) / 2))]);
}

/**
 * Selects the test's own generated video in the real Android gallery / photo picker.
 * The caller has already tapped the composer's attach and gallery buttons.
 *
 * Each fixture lives in its own unique folder (fixture.album, e.g. "gdot<token>").
 * On the Android photo picker that folder is not listed under Collections; it is listed
 * by name under Collections -> "From this device". The helper opens that folder, which
 * holds only this fixture, and picks the video inside it, so the choice is matched by the
 * fixture's unique folder name rather than by position. Older document-style pickers and
 * pickers that show file names directly are still handled by name.
 *
 * isDone() resolves true once the app has taken the selection (for example the composer is
 * back, or the expected result is shown). Throws if the fixture cannot be selected in time.
 */
async function pickGalleryFixture(fixture, { isDone, timeout = 60000 } = {}) {
  let openedCollections = false;
  let openedDeviceFolders = false;
  let openedAlbum = false;
  let selectedVideo = false;
  let scrolls = 0;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await sleep(700);
    if (selectedVideo && isDone && (await isDone())) return;
    const nodes = androidScreenNodes();
    const inPicker = (n) => !n.pkg.startsWith("com.gdotchat.app");

    // The tap on Gallery can be lost while the attachment menu is still animating in; tap it again.
    const galleryStillOpen = nodes.find(
      (n) => n.pkg.startsWith("com.gdotchat.app") && (n.id.endsWith("-attach-gallery") || n.desc === "Gallery") && n.clickable,
    );
    if (galleryStillOpen && !selectedVideo) {
      tapAndroidNode(galleryStillOpen);
      continue;
    }

    if (selectedVideo) {
      const confirm = nodes.find(
        (n) => inPicker(n) && (/^(Add|Done|Select|OK)( \(\d+\))?$/i.test(n.text) || /^(Add|Done)$/i.test(n.desc)),
      );
      if (confirm) tapAndroidNode(confirm);
      continue;
    }

    const permission = nodes.find(
      (n) =>
        n.id.endsWith(":id/permission_allow_all_button") ||
        n.id.endsWith(":id/permission_allow_button") ||
        n.id.endsWith(":id/permission_allow_foreground_only_button"),
    );
    if (permission) {
      tapAndroidNode(permission);
      continue;
    }

    const exact = nodes.find((n) => inPicker(n) && (n.text === fixture.name || n.desc === fixture.name));
    if (exact) {
      tapAndroidNode(exact);
      selectedVideo = true;
      continue;
    }

    if (openedAlbum) {
      // Inside the fixture's own folder: it contains only this fixture.
      const titled = nodes.some((n) => n.text === fixture.album || n.desc === fixture.album);
      const videos = nodes.filter(
        (n) =>
          inPicker(n) &&
          (/^(Video|Photo)/i.test(n.desc) ||
            (n.clickable && (n.id.endsWith("/icon_thumbnail") || n.id.endsWith("/icon_thumb")))),
      );
      if (videos.length > 0 && (titled || videos.length === 1)) {
        tapAndroidNode(videos[0]);
        selectedVideo = true;
      }
      continue;
    }

    const album = nodes.find(
      (n) => inPicker(n) && (n.text === fixture.album || n.desc === fixture.album || n.desc.startsWith(fixture.album + ",")),
    );
    if (album) {
      tapAndroidNode(album);
      openedAlbum = true;
      continue;
    }

    const deviceFolders = nodes.find((n) => inPicker(n) && (n.text === "From this device" || n.desc === "From this device"));
    if (deviceFolders && !openedDeviceFolders) {
      tapAndroidNode(deviceFolders);
      openedDeviceFolders = true;
      continue;
    }

    if (!openedCollections && !deviceFolders) {
      const collections = nodes.find(
        (n) => inPicker(n) && (/^(Albums|Collections)$/i.test(n.text) || /^(Albums|Collections)$/i.test(n.desc)),
      );
      if (collections) {
        tapAndroidNode(collections);
        openedCollections = true;
        continue;
      }
    }

    // Legacy Android picker: browse to the file through the searchable document UI.
    const search = nodes.find(
      (n) => n.id.endsWith("option_menu_search") || /^(Search|Search media|Search files)$/i.test(n.desc),
    );
    if (search && nodes.some((n) => n.pkg.includes("documentsui"))) {
      tapAndroidNode(search);
      await sleep(800);
      adb(["shell", "input", "text", fixture.name]);
      continue;
    }

    // The folder list can be longer than the screen once several fixtures exist.
    if (openedDeviceFolders && scrolls < 6) {
      const size = adb(["shell", "wm", "size"]);
      const m = /(\d+)x(\d+)/.exec(size.split("\n").pop() || "");
      if (m) {
        const w = Number(m[1]);
        const h = Number(m[2]);
        adb(["shell", "input", "swipe", String(Math.round(w / 2)), String(Math.round(h * 0.8)), String(Math.round(w / 2)), String(Math.round(h * 0.45)), "400"]);
        scrolls++;
      }
    }
  }
  await closeGalleryPickerIfOpen();
  throw new Error("Could not select the generated video in the Android gallery: " + fixture.name);
}

/**
 * Removes leftover fixture folders (gdot + 16 hex chars) under /sdcard/Movies that earlier
 * cut-off runs left behind, plus their MediaStore rows, then rescans. Only those folders are touched.
 */
function cleanupStaleGalleryFixtures() {
  let listing = "";
  try {
    listing = adb(["shell", "ls", "-1", "/sdcard/Movies"]);
  } catch {
    return [];
  }
  const stale = listing
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^gdot[0-9a-f]{16}$/.test(s));
  for (const dir of stale) {
    try {
      adb(["shell", "rm", "-rf", "/sdcard/Movies/" + dir]);
    } catch {}
  }
  for (const uri of ["content://media/external/video/media", "content://media/external/file"]) {
    try {
      adb(["shell", "content", "delete", "--uri", uri, "--where", "relative_path LIKE 'Movies/gdot%'"]);
    } catch {}
  }
  try {
    adb(["shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", "file:///sdcard/Movies"]);
  } catch {}
  return stale;
}

/** Presses Back while the gallery / photo picker is still in front, so a failed pick does not block the next test. */
async function closeGalleryPickerIfOpen() {
  for (let i = 0; i < 5; i++) {
    const nodes = androidScreenNodes();
    const pickerInFront = nodes.some((n) => /photopicker|documentsui|gallery/i.test(n.pkg) && !n.pkg.startsWith("com.gdotchat.app"));
    if (!pickerInFront) return;
    adb(["shell", "input", "keyevent", "4"]);
    await sleep(900);
  }
}

module.exports = {
  dismissBlockingDialogs,
  launchReadyApp,
  waitForReady,
  scrollAndTap,
  tapReady,
  openTabReady,
  openPrivacyReady,
  sendChatMessageExists,
  sendChatMessage,
  goBackTo,
  DEFAULT_PIN,
  DEFAULT_DURESS_PIN,
  uniqueUser,
  sleep,
  adb,
  reversePorts,
  setNetworkOnline,
  peerApi,
  launchFreshApp,
  relaunchAppKeepingData,
  waitAndTap,
  waitAndType,
  dismissDevMenuIfPresent,
  completeRecoveryCodeSetup,
  registerWithPin,
  unlockWithPin,
  enterLockSecret,
  openTab,
  scrollSettingsTo,
  pickGalleryFixture,
  cleanupStaleGalleryFixtures,
};
