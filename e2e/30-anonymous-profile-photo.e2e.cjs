const crypto = require("node:crypto");
const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchFreshApp,
  registerWithPin,
  openTab,
  scrollSettingsTo,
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
  await openTab(tab);
}

describe("Anonymous profile photo downloads (Option A capability token)", () => {
  const username = uniqueUser("anonpp");

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  }, 240000);

  it("returns 404 with private, no-store on anonymous photo route without valid token and removes old signed-in GET", async () => {
    const missingBlobId = crypto.randomUUID();
    const randomToken = crypto.randomBytes(32).toString("base64");

    const noTokenRes = await apiFetch(API_BASE + "/profile-photos/" + missingBlobId + "/anonymous");
    if (noTokenRes.status !== 404) {
      throw new Error("Expected 404 without token, got " + noTokenRes.status);
    }
    const cc = (noTokenRes.headers.get("cache-control") || "").toLowerCase();
    if (!cc.includes("private") || !cc.includes("no-store")) {
      throw new Error("Expected Cache-Control: private, no-store, got " + cc);
    }

    const wrongTokenRes = await apiFetch(API_BASE + "/profile-photos/" + missingBlobId + "/anonymous", {
      headers: { "X-Gdot-Download-Token": randomToken },
    });
    if (wrongTokenRes.status !== 404) {
      throw new Error("Expected 404 with wrong token, got " + wrongTokenRes.status);
    }

    const oldRouteRes = await apiFetch(API_BASE + "/profile-photos/" + missingBlobId);
    if (![401, 404, 405].includes(oldRouteRes.status)) {
      throw new Error("Expected old signed-in GET route removed (401/404/405; 401 = auth challenge on the remaining PUT/POST-only path), got " + oldRouteRes.status);
    }
  }, 60000);

  it("preserves profile privacy controls, 1:1 chats, and clears peer photo on block", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-row-privacy");
    await element(by.id("settings-row-privacy")).tap();
    await waitFor(element(by.id("privacy-screen"))).toBeVisible().withTimeout(20000);

    await expect(element(by.id("profile-privacy-card"))).toBeVisible();
    await element(by.id("privacy-profile-visibility-chats")).tap();

    await returnToTab("settings");
    await openTab("profile");
    await waitFor(element(by.id("profile-screen"))).toBeVisible().withTimeout(20000);
    await expect(element(by.id("own-profile-avatar"))).toBeVisible();

    const peer = await peerApi.createPeer(uniqueUser("anonpp_peer"));
    await peerApi.sendDirect(peer.id, username, "hello anonymous photo 1:1");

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

    await waitFor(element(by.text("Info"))).toBeVisible().withTimeout(20000);
    await element(by.text("Info")).tap();
    await waitFor(element(by.id("contact-block-button"))).toBeVisible().withTimeout(20000);
    await element(by.id("contact-block-button")).tap();
    try {
      await waitFor(element(by.text("Block"))).toBeVisible().withTimeout(10000);
    } catch {
      // The first tap can land while the safety-number screen is still settling; retry once.
      await element(by.id("contact-block-button")).tap();
      await waitFor(element(by.text("Block"))).toBeVisible().withTimeout(10000);
    }
    await element(by.text("Block")).tap();
    await sleep(500);

    // The badge sits at the bottom of the safety-number ScrollView and can be partly clipped,
    // so check that it exists rather than that 75% of it is visible.
    await waitFor(element(by.id("contact-blocked-badge"))).toExist().withTimeout(15000);
    await expect(element(by.id("contact-info-avatar-image"))).not.toBeVisible();
  }, 180000);
});
