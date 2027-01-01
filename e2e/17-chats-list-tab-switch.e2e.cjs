const assert = require("node:assert/strict");
const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchFreshApp,
  registerWithPin,
  openTab,
  waitAndTap,
  waitAndType,
  sleep,
  adb,
} = require("./harness/helpers.cjs");

async function textOf(testId) {
  const attrs = await element(by.id(testId)).getAttributes();
  if (attrs.elements) {
    assert.strictEqual(attrs.elements.length, 1, "Expected one element for " + testId);
    return attrs.elements[0].text;
  }
  return attrs.text;
}

async function visibleRowNames(max = 30) {
  const names = [];
  for (let i = 0; i < max; i++) {
    try {
      names.push(String(await textOf("chat-row-" + i + "-name")));
    } catch {
      break;
    }
  }
  return names;
}

async function findRow(title) {
  const names = await visibleRowNames();
  return names.indexOf(title);
}

async function waitForRow(title, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const index = await findRow(title);
    if (index >= 0) return index;
    await sleep(1000);
  }
  throw new Error('Chats row did not appear for "' + title + '"');
}

async function previewOfRow(title) {
  const index = await findRow(title);
  if (index < 0) return null;
  return String(await textOf("chat-row-" + index + "-preview"));
}

/** Rows must stay on screen right after returning (no spinner replacing the list). */
async function expectRowsKept(expectedNames) {
  await expect(element(by.id("chats-screen"))).toBeVisible();
  const names = await visibleRowNames();
  for (const name of expectedNames) {
    assert.ok(names.includes(name), 'Row "' + name + '" disappeared after switching tabs: ' + JSON.stringify(names));
  }
  return names;
}

// Detox refuses to swipe a view that is less than 90% visible, and the chats screen is partly
// covered by the tab bar. Swipe across the middle of the screen with adb instead.
async function swipeTabs(direction) {
  const size = adb(["shell", "wm", "size"]);
  const m = [...size.matchAll(/(\d+)x(\d+)/g)].at(-1);
  const width = Number(m[1]);
  const height = Number(m[2]);
  const y = Math.round(height * 0.45);
  const from = direction === "left" ? 0.85 : 0.15;
  const to = direction === "left" ? 0.15 : 0.85;
  adb(["shell", "input", "swipe", String(Math.round(width * from)), String(y), String(Math.round(width * to)), String(y), "150"]);
  await sleep(1200);
}

async function addContactFromChats(username) {
  await openTab("chats");
  await waitAndTap("chats-add-contact-button", 20000);
  await waitAndType("add-contact-search-input", username, 20000);
  await waitAndTap("add-contact-result-" + username, 30000);
  await waitFor(element(by.id("chat-composer-input"))).toBeVisible().withTimeout(30000);
  await device.pressBack();
  await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(20000);
}

describe("17 — Chats list survives tab switches", () => {
  describe("direct chats only", () => {
    const username = uniqueUser("tabdm");
    const peers = [];

    beforeAll(async () => {
      await launchFreshApp({ deleteData: true });
      await registerWithPin({ username, pin: DEFAULT_PIN });
      for (let i = 0; i < 3; i++) {
        const peer = await peerApi.createPeer("tabpeer" + i);
        await peerApi.addContact(peer.id, username);
        peers.push(peer);
      }
      await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(30000);
      for (const peer of peers) {
        await addContactFromChats(peer.username);
        await peerApi.sendDirect(peer.id, username, "hello-" + uniqueUser("m"));
      }
      for (const peer of peers) await waitForRow(peer.username);
    }, 600000);

    it("keeps rows when switching to Contacts, Profile and Settings and back by tap", async () => {
      const before = await visibleRowNames();
      for (const tab of ["contacts", "profile", "settings"]) {
        await openTab(tab);
        await sleep(800);
        await openTab("chats");
        const after = await expectRowsKept(peers.map((p) => p.username));
        assert.deepStrictEqual(after, before, "Row order changed after visiting " + tab);
      }
    }, 240000);

    it("keeps rows when swiping between tabs", async () => {
      const before = await visibleRowNames();
      await swipeTabs("right"); // Chats -> Contacts
      await swipeTabs("left"); // Contacts -> Chats
      let after = await expectRowsKept(peers.map((p) => p.username));
      assert.deepStrictEqual(after, before);
      await swipeTabs("left"); // Chats -> Profile
      await swipeTabs("right"); // Profile -> Chats
      after = await expectRowsKept(peers.map((p) => p.username));
      assert.deepStrictEqual(after, before);
    }, 240000);

    it("keeps the scroll position after switching tabs", async () => {
      try {
        await element(by.id("chats-screen")).scroll(400, "down");
      } catch {
        // Short list: nothing to scroll, the top row check below still applies.
      }
      await sleep(600);
      const topBefore = String(await textOf("chat-row-0-name"));
      await openTab("settings");
      await sleep(800);
      await openTab("chats");
      await expect(element(by.id("chats-screen"))).toBeVisible();
      const topAfter = String(await textOf("chat-row-0-name"));
      assert.strictEqual(topAfter, topBefore, "Scroll position was lost after switching tabs");
    }, 240000);
  });

  describe("groups, message request and pending invite", () => {
    const username = uniqueUser("tabgrp");
    let friend;
    let groupAdmin;
    let stranger;
    let groupTitle;

    beforeAll(async () => {
      await launchFreshApp({ deleteData: true });
      await registerWithPin({ username, pin: DEFAULT_PIN });
      friend = await peerApi.createPeer("tabfriend");
      groupAdmin = await peerApi.createPeer("tabadmin");
      stranger = await peerApi.createPeer("tabstranger");
      await peerApi.addContact(friend.id, username);
      await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(30000);
      await addContactFromChats(friend.username);
      await peerApi.sendDirect(friend.id, username, "hi-" + uniqueUser("m"));
      await waitForRow(friend.username);

      // groupAdmin adds us: policy keeps it as a pending invite (request area).
      const group = await peerApi.createGroup(groupAdmin.id, "TabInvite-" + uniqueUser("g"), [username]);
      assert.ok(group.groupId, "Peer did not return the created group ID");
      groupTitle = "Group " + group.groupId.slice(0, 8);
      const idx = await waitForRow(groupTitle);
      assert.strictEqual(String(await textOf("chat-row-" + idx + "-preview")), "Group invite request");

      await peerApi.sendDirect(stranger.id, username, "stranger-" + uniqueUser("m"));
      await waitForRow(stranger.username);
      assert.strictEqual(await previewOfRow(stranger.username), "Message request");
    }, 600000);

    it("shows a new message and a new invite received while away, invite stays a request", async () => {
      await openTab("profile");
      await sleep(800);
      const newText = "away-" + uniqueUser("m");
      await peerApi.sendDirect(friend.id, username, newText);
      const second = await peerApi.createGroup(stranger.id, "TabInvite2-" + uniqueUser("g"), [username]);
      assert.ok(second.groupId);
      const secondTitle = "Group " + second.groupId.slice(0, 8);

      await openTab("chats");
      await expectRowsKept([friend.username, groupTitle, stranger.username]);
      const deadline = Date.now() + 60000;
      let updated = false;
      while (Date.now() < deadline) {
        if ((await previewOfRow(friend.username)) === newText) {
          updated = true;
          break;
        }
        await sleep(1000);
      }
      assert.ok(updated, "New message preview did not update after returning to Chats");
      const secondIdx = await waitForRow(secondTitle);
      assert.strictEqual(
        String(await textOf("chat-row-" + secondIdx + "-preview")),
        "Group invite request",
        "A pending group invite must stay a request row",
      );
      assert.strictEqual(await previewOfRow(groupTitle), "Group invite request");
    }, 300000);

    it("rapid repeated switches keep the list and the invite as a request", async () => {
      for (let i = 0; i < 4; i++) {
        await openTab(i % 2 === 0 ? "contacts" : "settings");
        await sleep(300);
        await openTab("chats");
        await expectRowsKept([friend.username, groupTitle, stranger.username]);
      }
      assert.strictEqual(await previewOfRow(groupTitle), "Group invite request");
    }, 300000);
  });
});
