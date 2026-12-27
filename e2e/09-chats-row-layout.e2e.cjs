const assert = require("node:assert/strict");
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

async function frameOf(testId) {
  const attrs = await element(by.id(testId)).getAttributes();
  const frame = attrs.elements ? attrs.elements[0].frame : attrs.frame;
  assert.ok(frame, `No frame for ${testId}: ${JSON.stringify(attrs)}`);
  return frame;
}

/** Find the chats-list row index whose name text equals title. */
async function rowIndexForTitle(title, maxRows = 10) {
  for (let i = 0; i < maxRows; i++) {
    try {
      const attrs = await element(by.id(`chat-row-${i}-name`)).getAttributes();
      const text = attrs.elements ? attrs.elements[0].text : attrs.text;
      if (String(text) === title) return i;
    } catch {}
  }
  throw new Error(`No chats-list row found with name "${title}"`);
}

async function assertAvatarStackedAboveText(index, label) {
  await waitFor(element(by.id(`chat-row-${index}-avatar`))).toBeVisible().withTimeout(20000);
  const avatar = await frameOf(`chat-row-${index}-avatar`);
  const name = await frameOf(`chat-row-${index}-name`);
  const preview = await frameOf(`chat-row-${index}-preview`);

  // Avatar sits directly above the name (and therefore the preview below it).
  assert.ok(
    avatar.y + avatar.height <= name.y + 1,
    `${label}: avatar bottom (${avatar.y + avatar.height}) should be at or above name top (${name.y})`,
  );
  assert.ok(name.y + name.height <= preview.y + 1, `${label}: name should be above the preview`);

  // Avatar, name, and preview share the same left vertical axis.
  assert.ok(
    Math.abs(avatar.x - name.x) <= 2,
    `${label}: avatar.x=${avatar.x} and name.x=${name.x} should share the left axis`,
  );
  assert.ok(
    Math.abs(name.x - preview.x) <= 2,
    `${label}: name.x=${name.x} and preview.x=${preview.x} should share the left axis`,
  );
}

describe("09 — Chats list row layout (avatar above name and preview)", () => {
  const username = uniqueUser("rowlay");
  let peer;
  const groupName = "Layout-" + Date.now().toString(36);

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
    peer = await peerApi.createPeer("rowpeer");
    await peerApi.addContact(peer.id, username);
  }, 240000);

  it("stacks the avatar above the name/preview on one left axis for a 1:1 row and a group row", async () => {
    // 1:1 chat with the peer
    await waitAndTap("chats-add-contact-button", 20000);
    await waitAndType("add-contact-search-input", peer.username, 20000);
    await waitAndTap("add-contact-result-" + peer.username, 30000);
    await waitFor(element(by.id("chat-composer-input"))).toBeVisible().withTimeout(30000);
    await goBackTo("chats-screen");

    // Group chat
    await waitAndTap("create-group-button", 20000);
    await waitAndType("create-group-name", groupName, 20000);
    await waitAndType("create-group-search", peer.username, 20000);
    await waitAndTap("pick-user-" + peer.username, 30000);
    await sleep(500);
    await waitAndTap("create-group-submit", 20000);
    await waitFor(element(by.id("group-composer-input"))).toBeVisible().withTimeout(45000);
    await goBackTo("chats-screen");

    await waitFor(element(by.text(peer.username))).toBeVisible().withTimeout(30000);
    await waitFor(element(by.text(groupName))).toBeVisible().withTimeout(30000);

    const dmIndex = await rowIndexForTitle(peer.username);
    const groupIndex = await rowIndexForTitle(groupName);
    assert.notStrictEqual(dmIndex, groupIndex);

    await assertAvatarStackedAboveText(dmIndex, "1:1 row");
    await assertAvatarStackedAboveText(groupIndex, "group row");
  }, 300000);
});
