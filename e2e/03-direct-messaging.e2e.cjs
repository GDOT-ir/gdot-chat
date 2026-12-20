const assert = require("node:assert/strict");
const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchFreshApp,
  relaunchAppKeepingData,
  registerWithPin,
  unlockWithPin,
  waitAndTap,
  waitAndType,
  sendChatMessage,
  sleep,
} = require("./harness/helpers.cjs");

describe("03 — Direct 1:1 E2EE Messaging & Persistence", () => {
  const username = uniqueUser("dm");
  let peer;
  const outboundMsg = "hello-e2ee-" + Date.now();
  const inboundMsg = "reply-e2ee-" + Date.now();

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
    peer = await peerApi.createPeer("dmpeer");
    await peerApi.addContact(peer.id, username);
  }, 240000);

  it("adds a contact via search, exchanges E2EE 1:1 messages, and persists across cold restart", async () => {
    await waitAndTap("chats-add-contact-button", 20000);
    await waitAndType("add-contact-search-input", peer.username, 20000);
    await waitAndTap("add-contact-result-" + peer.username, 30000);
    await waitFor(element(by.id("chat-composer-input"))).toBeVisible().withTimeout(30000);

    await sendChatMessage(outboundMsg);

    // Verify peer decrypts our E2EE message and replies
    let peerGotIt = false;
    for (let i = 0; i < 15; i++) {
      const synced = await peerApi.sync(peer.id);
      if (synced.messages.some((m) => m.direction === "incoming" && m.plaintext === outboundMsg)) {
        peerGotIt = true;
        break;
      }
      await sleep(1500);
    }
    assert.strictEqual(peerGotIt, true, "Peer did not receive outboundMsg");

    await peerApi.sendDirect(peer.id, username, inboundMsg);
    await waitFor(element(by.text(inboundMsg))).toBeVisible().withTimeout(45000);

    // Cold restart and verify SQLCipher persisted both messages
    await device.terminateApp();
    await relaunchAppKeepingData();
    await unlockWithPin(DEFAULT_PIN);
    await waitFor(element(by.text(peer.username))).toBeVisible().withTimeout(30000);
    await element(by.text(peer.username)).tap();
    await waitFor(element(by.text(outboundMsg))).toBeVisible().withTimeout(30000);
    await waitFor(element(by.text(inboundMsg))).toBeVisible().withTimeout(30000);
  }, 240000);
});
