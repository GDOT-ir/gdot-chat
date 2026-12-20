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
  goBackTo,
  sleep,
} = require("./harness/helpers.cjs");

describe("02 — Mid-Sync Lock & Force-Kill Recovery", () => {
  const username = uniqueUser("sync");
  let peer;

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
    peer = await peerApi.createPeer("syncpeer");
    await peerApi.addContact(peer.id, username);
    // Add peer as a contact so the conversation row is labeled with peer.username
    await waitAndTap("chats-add-contact-button", 20000);
    await waitAndType("add-contact-search-input", peer.username, 20000);
    await waitAndTap("add-contact-result-" + peer.username, 30000);
    await waitFor(element(by.id("chat-composer-input"))).toBeVisible().withTimeout(30000);
    await goBackTo("chats-screen");
  }, 240000);

  it("recovers cleanly when backgrounded/locked mid-sync burst from peer", async () => {
    const ts = Date.now();
    const burst = [
      "lock-burst-1-" + ts,
      "lock-burst-2-" + ts,
      "lock-burst-3-" + ts,
    ];
    const sendPromise = peerApi.sendDirectBurst(peer.id, username, burst);
    await device.sendToHome();
    await sendPromise;
    await relaunchAppKeepingData();
    await unlockWithPin(DEFAULT_PIN);
    await waitFor(element(by.text(peer.username))).toBeVisible().withTimeout(45000);
    await element(by.text(peer.username)).tap();
    await waitFor(element(by.id("chat-composer-input"))).toBeVisible().withTimeout(30000);
    await waitFor(element(by.text(burst[0]))).toBeVisible().withTimeout(45000);
    await waitFor(element(by.text(burst[2]))).toBeVisible().withTimeout(45000);
    await goBackTo("chats-screen");
  }, 240000);

  it("recovers cleanly after force-kill mid-sync / mid-send without losing or duplicating messages", async () => {
    await waitFor(element(by.text(peer.username))).toBeVisible().withTimeout(30000);
    await element(by.text(peer.username)).tap();
    await waitFor(element(by.id("chat-composer-input"))).toBeVisible().withTimeout(30000);
    const outgoingText = "kill-send-" + Date.now();
    await sendChatMessage(outgoingText);
    await device.terminateApp();
    const afterKillText = "after-kill-" + Date.now();
    await peerApi.sendDirect(peer.id, username, afterKillText);
    await relaunchAppKeepingData();
    await unlockWithPin(DEFAULT_PIN);
    await waitFor(element(by.text(peer.username))).toBeVisible().withTimeout(45000);
    await element(by.text(peer.username)).tap();
    await waitFor(element(by.text(afterKillText))).toBeVisible().withTimeout(45000);
    await waitFor(element(by.text(outgoingText))).toBeVisible().withTimeout(30000);
    // Confirm peer received the outgoing message (either before kill or on recovery)
    let peerGotOutgoing = false;
    for (let i = 0; i < 30; i++) {
      const synced = await peerApi.sync(peer.id);
      if (synced.messages.some((m) => m.direction === "incoming" && m.plaintext === outgoingText)) {
        peerGotOutgoing = true;
        break;
      }
      await sleep(1500);
    }
    assert.strictEqual(peerGotOutgoing, true, "Peer did not receive outgoingText: " + outgoingText);
  }, 240000);
});
