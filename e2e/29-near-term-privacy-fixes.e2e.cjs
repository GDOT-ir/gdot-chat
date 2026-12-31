const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchFreshApp,
  registerWithPin,
  openTab,
  sendChatMessage,
  waitAndType,
  waitAndTap,
  sleep,
  scrollSettingsTo,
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
  await openTab(tab);
}

describe("Near-term privacy fixes (keyboard learning, 1 KiB padding, sealed key shares)", () => {
  const username = uniqueUser("privfix");

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  }, 240000);

  it("defaults Keyboard learning to ON in Privacy and allows toggling OFF cleanly", async () => {
    await openTab("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-row-privacy");
    await element(by.id("settings-row-privacy")).tap();
    await waitFor(element(by.id("privacy-screen"))).toBeVisible().withTimeout(20000);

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
    await sendChatMessage(shortMsg);

    const longMsg = "padded-" + "x".repeat(1100);
    // A >1 KiB bubble is taller than the visible list area, so it can never be >=75% visible.
    // Send it the same way, then check that the bubble exists in the chat.
    await waitAndType("chat-composer-input", longMsg, 20000);
    await waitAndTap("chat-composer-send", 20000);
    await sleep(800);
    try {
      await expect(element(by.id("chat-composer-send"))).toBeVisible();
      await element(by.id("chat-composer-send")).tap();
      await sleep(500);
    } catch {}
    await waitFor(element(by.id("chat-composer-send"))).not.toBeVisible().withTimeout(15000);
    await waitFor(element(by.text(longMsg))).toExist().withTimeout(30000);
  }, 180000);

  it("creates a group and sends a padded message with Keyboard learning OFF (1:1/group parity)", async () => {
    const peer = await peerApi.createPeer(uniqueUser("privgrp"));
    await returnToTab("chats");
    await element(by.id("create-group-button")).tap();
    await waitFor(element(by.id("create-group-name"))).toBeVisible().withTimeout(20000);

    const groupName = "PrivGroup-" + Date.now();
    await element(by.id("create-group-name")).replaceText(groupName);
    await element(by.id("create-group-search")).replaceText(peer.username);
    await waitFor(element(by.id("pick-user-" + peer.username))).toBeVisible().withTimeout(20000);
    await element(by.id("pick-user-" + peer.username)).tap();
    await element(by.id("create-group-submit")).tap();

    const grpMsg = "grp-padded-" + Date.now();
    await waitFor(element(by.id("group-composer-input"))).toBeVisible().withTimeout(20000);
    await sendChatMessage(grpMsg, "group-composer-input", "group-composer-send-button");
  }, 180000);
});
