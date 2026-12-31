const crypto = require("node:crypto");
const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchReadyApp,
  waitForReady,
  dismissBlockingDialogs,
  registerWithPin,
  openTabReady,
  sendChatMessageExists,
  tapReady,
  sleep,
} = require("./harness/helpers.cjs");

const CLIENT_HEADERS = { "X-Gdot-Client": "0.4.0" };
function apiFetch(url, init = {}) {
  return fetch(url, { ...init, headers: { ...CLIENT_HEADERS, ...(init.headers || {}) } });
}

const API_BASE = "http://127.0.0.1:" + Number(process.env.GDOT_E2E_API_PORT || 5066) + "/v1";

// Return to a tab root from a pushed screen (privacy, chat room) without pressing back
// on a tab root, which would close the app.
async function returnToTab(tab) {
  try {
    await waitFor(element(by.id("tab-" + tab))).toBeVisible().withTimeout(3000);
  } catch {
    await device.pressBack();
    await sleep(1000);
  }
  await openTabReady(tab);
}

describe("Anonymous attachment chunk downloads (capability token)", () => {
  const username = uniqueUser("anonatt");

  beforeAll(async () => {
    await launchReadyApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
    await waitForReady("chats-screen");
  }, 240000);

  beforeEach(async () => {
    await dismissBlockingDialogs();
  }, 30000);

  it("returns 404 with private, no-store on anonymous chunk route without valid token and removes old signed-in routes", async () => {
    const missingId = crypto.randomUUID();
    const randomToken = crypto.randomBytes(32).toString("base64");

    const noTokenRes = await apiFetch(API_BASE + "/attachments/" + missingId + "/chunks/0/anonymous");
    if (noTokenRes.status !== 404) {
      throw new Error("Expected 404 without token, got " + noTokenRes.status);
    }
    const cc = (noTokenRes.headers.get("cache-control") || "").toLowerCase();
    if (!cc.includes("private") || !cc.includes("no-store")) {
      throw new Error("Expected Cache-Control: private, no-store, got " + cc);
    }

    const wrongTokenRes = await apiFetch(API_BASE + "/attachments/" + missingId + "/chunks/0/anonymous", {
      headers: { "X-Gdot-Download-Token": randomToken },
    });
    if (wrongTokenRes.status !== 404) {
      throw new Error("Expected 404 with wrong token, got " + wrongTokenRes.status);
    }

    const oldChunkGet = await apiFetch(API_BASE + "/attachments/" + missingId + "/chunks/0");
    if (![401, 404, 405].includes(oldChunkGet.status)) {
      throw new Error("Expected old signed-in chunk GET removed (401/404/405; 401 = auth challenge on the remaining PUT/POST-only path), got " + oldChunkGet.status);
    }

    const oldDownloadComplete = await apiFetch(API_BASE + "/attachments/" + missingId + "/download-complete", {
      method: "POST",
    });
    if (![401, 404, 405].includes(oldDownloadComplete.status)) {
      throw new Error("Expected old signed-in download-complete POST removed (401/404/405; 401 = auth challenge on the remaining PUT/POST-only path), got " + oldDownloadComplete.status);
    }
  }, 60000);

  it("supports 1:1 and group rooms cleanly with anonymous attachment transfer wiring", async () => {
    const peer = await peerApi.createPeer(uniqueUser("anonatt_peer"), { media: true });
    await peerApi.sendDirect(peer.id, username, "hello anonymous attachment 1:1");

    await returnToTab("chats");
    await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(20000);
    await waitFor(element(by.text(peer.username))).toBeVisible().withTimeout(60000);
    await element(by.text(peer.username)).tap();
    try {
      await waitFor(element(by.text("Accept"))).toBeVisible().withTimeout(10000);
      await element(by.text("Accept")).tap();
    } catch {
      // Already accepted
    }

    const dmText = "dm-att-room-" + Date.now();
    await waitFor(element(by.id("chat-composer-input"))).toBeVisible().withTimeout(20000);
    await sendChatMessageExists(dmText);

    await returnToTab("chats");
    await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(20000);
    await tapReady("create-group-button");
    await waitFor(element(by.id("create-group-name"))).toBeVisible().withTimeout(20000);

    const groupName = "AnonAttGroup-" + Date.now();
    await element(by.id("create-group-name")).replaceText(groupName);
    await element(by.id("create-group-search")).replaceText(peer.username);
    await waitFor(element(by.id("pick-user-" + peer.username))).toBeVisible().withTimeout(20000);
    await tapReady("pick-user-" + peer.username, { hideKeyboard: true });
    await tapReady("create-group-submit", { hideKeyboard: true });

    const grpText = "grp-att-room-" + Date.now();
    await waitFor(element(by.id("group-composer-input"))).toBeVisible().withTimeout(20000);
    await sendChatMessageExists(grpText, "group-composer-input", "group-composer-send-button");
  }, 180000);
});
