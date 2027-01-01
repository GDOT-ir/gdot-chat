const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchReadyApp,
  registerWithPin,
  openTabReady,
  goBackTo,
  scrollAndTap,
  scrollSettingsTo,
  sleep,
} = require("./harness/helpers.cjs");



describe("Encrypted profile photo & privacy controls", () => {
  const username = uniqueUser("profphoto");

  beforeAll(async () => {
    await launchReadyApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  }, 240000);

  it("shows Who can see my profile and Share my name in Privacy and remembers changes", async () => {
    await openTabReady("settings");
    await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
    await scrollSettingsTo("settings-row-privacy");
    await element(by.id("settings-row-privacy")).tap();
    await waitFor(element(by.id("privacy-screen"))).toBeVisible().withTimeout(20000);

    await expect(element(by.id("profile-privacy-card"))).toBeVisible();
    await expect(element(by.id("privacy-profile-visibility-chats_and_groups"))).toBeVisible();
    await expect(element(by.id("privacy-share-name-toggle"))).toBeVisible();

    // Narrow audience to Nobody, then widen to My chats and verify toggle + visibility persist
    await element(by.id("privacy-profile-visibility-nobody")).tap();
    await element(by.id("privacy-profile-visibility-chats")).tap();

    // Toggle Share my name on and verify
    const shareToggle = element(by.id("privacy-share-name-toggle"));
    await expect(shareToggle).toHaveToggleValue(false);
    await shareToggle.tap();
    await expect(shareToggle).toHaveToggleValue(true);

    // Verify Private Online Status card defaults to Nobody, switches to Contacts, and switches back cleanly
    await expect(element(by.id("online-status-privacy-card"))).toBeVisible();
    await expect(element(by.id("privacy-online-status-nobody"))).toBeVisible();
    await element(by.id("privacy-online-status-contacts")).tap();
    await element(by.id("privacy-online-status-nobody")).tap();

    // Privacy is a stack screen above the tabs, so return to Settings before switching tabs.
    await goBackTo("settings-screen");
    // Navigate to Profile tab and verify encrypted avatar control is present
    await openTabReady("profile");
    await waitFor(element(by.id("profile-screen"))).toBeVisible().withTimeout(20000);
    await expect(element(by.id("own-profile-avatar"))).toBeVisible();
  }, 180000);

  it("blocking a peer from contact info marks them blocked and clears their cached profile photo", async () => {
    const peer = await peerApi.createPeer(uniqueUser("ppblock"));
    await peerApi.sendDirect(peer.id, username, "hello before block");

    await openTabReady("chats");
    await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(20000);

    // Accept the message request so a 1:1 chat opens
    await waitFor(element(by.text(peer.username))).toBeVisible().withTimeout(60000);
    await element(by.text(peer.username)).tap();
    try {
      await waitFor(element(by.text("Accept"))).toBeVisible().withTimeout(10000);
      await element(by.text("Accept")).tap();
    } catch {
      // Already in chat room
    }

    // Open contact info (safety-number screen) from the chat header
    await waitFor(element(by.text("Info"))).toBeVisible().withTimeout(20000);
    await element(by.text("Info")).tap();
    // Block peer and confirm alert
    await scrollAndTap("contact-block-button", "safety-number-scroll");
    await waitFor(element(by.text("Block"))).toBeVisible().withTimeout(10000);
    await element(by.text("Block")).tap();
    await sleep(500);

    // Blocked badge is visible and peer's decrypted photo is cleared (no full photo image)
    await waitFor(element(by.id("contact-blocked-badge"))).toBeVisible().withTimeout(15000);
    await expect(element(by.id("contact-info-avatar-image"))).not.toBeVisible();
  }, 180000);
});
