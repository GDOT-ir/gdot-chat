const assert = require("node:assert/strict");
const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchFreshApp,
  registerWithPin,
  sleep,
} = require("./harness/helpers.cjs");

async function textOf(testId) {
  const attrs = await element(by.id(testId)).getAttributes();
  if (attrs.elements) {
    assert.strictEqual(attrs.elements.length, 1, "Expected one element for " + testId);
    return attrs.elements[0].text;
  }
  return attrs.text;
}

async function findRow(title) {
  for (let i = 0; i < 10; i++) {
    try {
      const name = await textOf("chat-row-" + i + "-name");
      if (String(name) === title) return i;
    } catch {
      // Row is not rendered (yet).
    }
  }
  return -1;
}

async function previewOf(index) {
  return String(await textOf("chat-row-" + index + "-preview"));
}

/** Passive polling only: the app must stay on the Chats tab the whole time. */
async function waitForLiveRow(title, expectedPreview, timeout = 90000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await expect(element(by.id("chats-screen"))).toBeVisible();
    const index = await findRow(title);
    if (index >= 0) {
      try {
        if ((await previewOf(index)) === expectedPreview) {
          await expect(element(by.id("chat-row-" + index))).toBeVisible();
          return;
        }
      } catch {
        // The list reordered while reading; poll again.
      }
    }
    await sleep(1000);
  }
  throw new Error('Live chats-list row did not appear for "' + title + '" (' + expectedPreview + ")");
}

describe("11 — Incoming requests and group invites appear live", () => {
  const username = uniqueUser("livereq");
  let groupPeer;
  let stranger;
  let groupId;
  let groupTitle;

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
    groupPeer = await peerApi.createPeer("livegrp");
    stranger = await peerApi.createPeer("livenew");

    await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(30000);
    assert.strictEqual(await findRow(groupPeer.username), -1);
    assert.strictEqual(await findRow(stranger.username), -1);
  }, 240000);

  it("shows a new group invite without leaving the Chats tab", async () => {
    await expect(element(by.id("chats-screen"))).toBeVisible();
    const group = await peerApi.createGroup(groupPeer.id, "Invite-" + uniqueUser("grp"), [username]);
    groupId = group.groupId;
    assert.ok(groupId, "Peer did not return the created group ID");
    groupTitle = "Group " + groupId.slice(0, 8);

    await waitForLiveRow(groupTitle, "Group invite request");
    await expect(element(by.id("chats-screen"))).toBeVisible();
  }, 180000);

  it("shows a direct message request from a shared-group non-contact live", async () => {
    assert.ok(groupId, "The group invite must exist first");
    await peerApi.sync(groupPeer.id);
    await peerApi.sendDirect(groupPeer.id, username, "shared-" + uniqueUser("msg"));

    await waitForLiveRow(groupPeer.username, "Message request");
    await expect(element(by.id("chats-screen"))).toBeVisible();
  }, 180000);

  it("shows a direct message request from an unknown sender live", async () => {
    await peerApi.sendDirect(stranger.id, username, "unknown-" + uniqueUser("msg"));

    await waitForLiveRow(stranger.username, "Message request");
    await expect(element(by.id("chats-screen"))).toBeVisible();
  }, 180000);
});
