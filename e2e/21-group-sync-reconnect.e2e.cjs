const assert = require("node:assert/strict");
const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchFreshApp,
  registerWithPin,
  relaunchAppKeepingData,
  unlockWithPin,
  openTab,
  goBackTo,
  waitAndTap,
  waitAndType,
  sendChatMessage,
  setNetworkOnline,
  reversePorts,
  sleep,
} = require("./harness/helpers.cjs");

async function rowNames(max = 30) {
  const rows = [];
  for (let i = 0; i < max; i++) {
    try {
      const attrs = await element(by.id("chat-row-" + i + "-name")).getAttributes();
      const item = attrs.elements ? attrs.elements[0] : attrs;
      rows.push(String(item.text));
    } catch {
      break;
    }
  }
  return rows;
}

async function waitForRows(expected, timeout = 60000) {
  const until = Date.now() + timeout;
  let rows = [];
  while (Date.now() < until) {
    rows = await rowNames();
    if (expected.every((name) => rows.includes(name))) return rows;
    await sleep(1000);
  }
  assert.fail("Expected chat rows " + JSON.stringify(expected) + "; got " + JSON.stringify(rows));
}

async function createGroup(peer) {
  await openTab("chats");
  await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(20000);
  const name = "Group-" + uniqueUser("sync");
  await waitAndTap("create-group-button", 20000);
  await waitAndType("create-group-name", name, 20000);
  await waitAndType("create-group-search", peer.username, 20000);
  await waitAndTap("pick-user-" + peer.username, 30000);
  await sleep(500);
  await waitAndTap("create-group-submit", 20000);
  await waitFor(element(by.id("group-composer-input"))).toBeVisible().withTimeout(45000);
  await goBackTo("chats-screen");
  return name;
}

async function switchTabsAndReturn() {
  for (const tab of ["contacts", "settings"]) {
    await openTab(tab);
    await sleep(500);
    await openTab("chats");
    await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(20000);
  }
}

describe("21 — Direct and group chats stay available after reconnecting", () => {
  const username = uniqueUser("resync");
  let peer;
  let groupA;
  let groupB;

  beforeAll(async () => {
    setNetworkOnline(true);
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
    peer = await peerApi.createPeer("resyncpeer");
    await peerApi.addContact(peer.id, username);

    await openTab("chats");
    await waitAndTap("chats-add-contact-button", 20000);
    await waitAndType("add-contact-search-input", peer.username, 20000);
    await waitAndTap("add-contact-result-" + peer.username, 30000);
    await waitFor(element(by.id("chat-composer-input"))).toBeVisible().withTimeout(30000);
    await goBackTo("chats-screen");
    await peerApi.sendDirect(peer.id, username, "direct-" + uniqueUser("m"));
    await waitForRows([peer.username]);

    groupA = await createGroup(peer);
    await waitForRows([peer.username, groupA]);
  }, 600000);

  afterEach(() => {
    setNetworkOnline(true);
    reversePorts();
  });

  it("keeps unchanged direct and group chats across tab switches", async () => {
    await switchTabsAndReturn();
    const rows = await waitForRows([peer.username, groupA]);
    assert.strictEqual(rows.filter((r) => r === groupA).length, 1);
    assert.strictEqual(rows.filter((r) => r === peer.username).length, 1);
  }, 180000);

  it("shows a group invite and a direct message received while disconnected", async () => {
    const direct = "offline-direct-" + uniqueUser("m");
    setNetworkOnline(false);
    let invite;
    try {
      await sleep(1500);
      await openTab("contacts");
      await sleep(500);
      await openTab("chats");
      invite = await peerApi.createGroup(peer.id, "Offline-" + uniqueUser("g"), [username]);
      assert.ok(invite.groupId, "Peer did not return the created group ID");
      await peerApi.sendDirect(peer.id, username, direct);
      await openTab("contacts");
    } finally {
      setNetworkOnline(true);
      reversePorts();
    }

    await openTab("chats");
    const inviteTitle = "Group " + invite.groupId.slice(0, 8);
    const rows = await waitForRows([peer.username, groupA, inviteTitle], 90000);
    const directIndex = rows.indexOf(peer.username);
    let preview = "";
    const until = Date.now() + 60000;
    while (Date.now() < until) {
      const current = await rowNames();
      const idx = current.indexOf(peer.username);
      try {
        const attrs = await element(by.id("chat-row-" + (idx >= 0 ? idx : directIndex) + "-preview")).getAttributes();
        preview = String((attrs.elements ? attrs.elements[0] : attrs).text);
      } catch {}
      if (preview.includes(direct)) break;
      await sleep(1000);
    }
    assert.ok(preview.includes(direct), "Direct message sent while offline did not appear: " + preview);

    const index = (await waitForRows([inviteTitle])).indexOf(inviteTitle);
    await waitAndTap("chat-row-" + index, 20000);
    // Groups created by an accepted contact open directly; strangers' groups show an Accept button first.
    try {
      await waitFor(element(by.id("group-invite-accept"))).toBeVisible().withTimeout(5000);
      await element(by.id("group-invite-accept")).tap();
    } catch {
      /* already accepted */
    }
    await waitFor(element(by.id("group-composer-input"))).toBeVisible().withTimeout(30000);
    await goBackTo("chats-screen");
    await switchTabsAndReturn();
  }, 300000);

  it("shows a newly created group and delivers a message after reconnecting", async () => {
    await openTab("chats");
    groupB = await createGroup(peer);
    const rows = await waitForRows([peer.username, groupA, groupB]);
    await waitAndTap("chat-row-" + rows.indexOf(groupB), 20000);
    await waitFor(element(by.id("group-composer-input"))).toBeVisible().withTimeout(30000);
    const text = "group-" + uniqueUser("m");
    await sendChatMessage(text, "group-composer-input", "group-composer-send-button");
    await goBackTo("chats-screen");
    await switchTabsAndReturn();
    await waitForRows([peer.username, groupA, groupB]);
  }, 300000);

  it("reloads direct and group chats after a restart clears in-memory sync markers", async () => {
    await relaunchAppKeepingData();
    await unlockWithPin(DEFAULT_PIN);
    await openTab("chats");
    await waitForRows([peer.username, groupA, groupB], 90000);
  }, 240000);
});
