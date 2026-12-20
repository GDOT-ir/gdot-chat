const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchFreshApp,
  registerWithPin,
  waitAndTap,
  waitAndType,
  goBackTo,
  sleep,
} = require("./harness/helpers.cjs");

describe("04 — Group E2EE Messaging, Sender Keys & LastActivityAt Ordering", () => {
  const username = uniqueUser("grp");
  let peer1;
  let peer2;

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
    peer1 = await peerApi.createPeer("gpeer1");
    peer2 = await peerApi.createPeer("gpeer2");
  }, 240000);

  it("creates two groups, sends E2EE Sender Keys messages, opens GroupInfo, and floats older group on send", async () => {
    const groupA = "Alpha-" + Date.now().toString(36);
    const groupB = "Beta-" + Date.now().toString(36);

    // Create Group A
    await waitAndTap("create-group-button", 20000);
    await waitAndType("create-group-name", groupA, 20000);
    await waitAndType("create-group-search", peer1.username, 20000);
    await waitAndTap("pick-user-" + peer1.username, 30000);
    await sleep(500);
    await waitAndTap("create-group-submit", 20000);
    await waitFor(element(by.id("group-composer-input"))).toBeVisible().withTimeout(45000);

    // Open GroupInfo and confirm peer1 is a verified member
    await waitAndTap("group-info-button", 15000);
    await waitFor(element(by.id("member-safety-" + peer1.username))).toBeVisible().withTimeout(20000);
    await goBackTo("chats-screen");

    // Create Group B (newer -> sits at chat-row-0 above Group A at chat-row-1)
    await waitAndTap("create-group-button", 20000);
    await waitAndType("create-group-name", groupB, 20000);
    await waitAndType("create-group-search", peer2.username, 20000);
    await waitAndTap("pick-user-" + peer2.username, 30000);
    await sleep(500);
    await waitAndTap("create-group-submit", 20000);
    await waitFor(element(by.id("group-composer-input"))).toBeVisible().withTimeout(45000);
    await goBackTo("chats-screen");

    // Open older Group A at chat-row-1 and send an E2EE message -> Group A must float to chat-row-0
    await waitAndTap("chat-row-1", 20000);
    await waitFor(element(by.id("group-composer-input"))).toBeVisible().withTimeout(30000);
    const grpMsg = "hello-group-" + Date.now();
    await waitAndType("group-composer-input", grpMsg, 20000);
    await waitAndTap("group-composer-send-button", 15000);
    await waitFor(element(by.text(grpMsg))).toBeVisible().withTimeout(30000);
    await sleep(1500);
    await goBackTo("chats-screen");

    // Re-open chat-row-0 and verify it is now Group A containing grpMsg
    await waitAndTap("chat-row-0", 20000);
    await waitFor(element(by.text(grpMsg))).toBeVisible().withTimeout(30000);
  }, 240000);
});
