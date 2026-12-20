const assert = require("node:assert/strict");
const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchFreshApp,
  registerWithPin,
  waitAndTap,
  waitAndType,
  setNetworkOnline,
  reversePorts,
  sleep,
} = require("./harness/helpers.cjs");

describe("07 — Offline Outbox Queue & Network Reconnect Delivery", () => {
  const username = uniqueUser("off");
  let peer;

  beforeAll(async () => {
    setNetworkOnline(true);
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
    peer = await peerApi.createPeer("offpeer");
    await peerApi.addContact(peer.id, username);
  }, 240000);

  afterAll(() => {
    setNetworkOnline(true);
    reversePorts();
  });

  it("queues an outgoing E2EE message while offline and delivers it once network returns", async () => {
    await waitAndTap("chats-add-contact-button", 20000);
    await waitAndType("add-contact-search-input", peer.username, 20000);
    await waitAndTap(`add-contact-result-${peer.username}`, 30000);
    await waitFor(element(by.id("chat-composer-input"))).toBeVisible().withTimeout(30000);

    // Send one online message first to establish the Signal session
    const warmup = `warmup-${Date.now()}`;
    await waitAndType("chat-composer-input", warmup, 20000);
    await waitAndTap("chat-composer-send", 15000);
    await waitFor(element(by.text(warmup))).toBeVisible().withTimeout(30000);
    await sleep(2000);

    // Drop network, queue offline message, verify optimistic local row
    setNetworkOnline(false);
    await sleep(2000);
    const offlineMsg = `offline-queued-${Date.now()}`;
    await waitFor(element(by.id("chat-composer-input"))).toBeVisible().withTimeout(15000);
    await waitAndType("chat-composer-input", offlineMsg, 20000);
    await waitAndTap("chat-composer-send", 15000);
    await waitFor(element(by.text(offlineMsg))).toBeVisible().withTimeout(20000);

    // Restore network and verify peer receives the queued E2EE message
    setNetworkOnline(true);
    reversePorts();
    let delivered = false;
    for (let i = 0; i < 10; i++) {
      await sleep(2500);
      const synced = await peerApi.sync(peer.id);
      if (synced.messages.some((m) => m.direction === "incoming" && m.plaintext === offlineMsg)) {
        delivered = true;
        break;
      }
    }
    assert.strictEqual(delivered, true, "Peer did not receive offlineMsg after reconnect");
  }, 240000);
});
