const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchReadyApp,
  waitForReady,
  dismissBlockingDialogs,
  registerWithPin,
  openTabReady,
  openPrivacyReady,
  sendChatMessageExists,
  tapReady,
  sleep,
} = require("./harness/helpers.cjs");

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

describe("Near-term privacy fixes (keyboard learning, 1 KiB padding, sealed key shares)", () => {
  const username = uniqueUser("privfix");

  beforeAll(async () => {
    await launchReadyApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
    await waitForReady("chats-screen");
  }, 240000);

  beforeEach(async () => {
    await dismissBlockingDialogs();
  }, 30000);

  it("defaults Keyboard learning to ON in Privacy and allows toggling OFF cleanly", async () => {
    await openPrivacyReady();

    await waitFor(element(by.id("privacy-keyboard-learning-card")))
      .toBeVisible()
      .whileElement(by.id("privacy-screen"))
      .scroll(220, "down");

    const toggle = element(by.id("privacy-keyboard-learning-toggle"));
    await expect(toggle).toHaveToggleValue(true);
    await toggle.tap();
    await expect(toggle).toHaveToggleValue(false);
  }, 180000);

  it("sends short and >1 KiB padded messages in 1:1 chat with Keyboard learning OFF", async () => {
    const peer = await peerApi.createPeer(uniqueUser("privpeer"));
    await peerApi.sendDirect(peer.id, username, "hello from peer");

    await returnToTab("chats");
    await waitFor(element(by.text(peer.username))).toBeVisible().withTimeout(60000);
    await element(by.text(peer.username)).tap();
    try {
      await waitFor(element(by.text("Accept"))).toBeVisible().withTimeout(10000);
      await element(by.text("Accept")).tap();
    } catch {
      // Already accepted
    }

    const shortMsg = "short-ok-" + Date.now();
    await waitFor(element(by.id("chat-composer-input"))).toBeVisible().withTimeout(20000);
    await sendChatMessageExists(shortMsg);

    const longMsg = "padded-" + "x".repeat(1100);
    await sendChatMessageExists(longMsg);
  }, 180000);

  it("creates a group and sends a padded message with Keyboard learning OFF (1:1/group parity)", async () => {
    const peer = await peerApi.createPeer(uniqueUser("privgrp"));
    await returnToTab("chats");
    await tapReady("create-group-button");
    await waitFor(element(by.id("create-group-name"))).toBeVisible().withTimeout(20000);

    const groupName = "PrivGroup-" + Date.now();
    await element(by.id("create-group-name")).replaceText(groupName);
    await element(by.id("create-group-search")).replaceText(peer.username);
    await waitFor(element(by.id("pick-user-" + peer.username))).toBeVisible().withTimeout(20000);
    await tapReady("pick-user-" + peer.username, { hideKeyboard: true });
    await tapReady("create-group-submit", { hideKeyboard: true });

    const grpMsg = "grp-padded-" + Date.now();
    await waitFor(element(by.id("group-composer-input"))).toBeVisible().withTimeout(20000);
    await sendChatMessageExists(grpMsg, "group-composer-input", "group-composer-send-button");
  }, 180000);
});
