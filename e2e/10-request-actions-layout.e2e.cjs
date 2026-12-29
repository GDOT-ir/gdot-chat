const assert = require("node:assert/strict");
const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchFreshApp,
  registerWithPin,
  goBackTo,
  openTab,
  sleep,
} = require("./harness/helpers.cjs");

const TOLERANCE = 2;

async function attrsOf(testId) {
  const attrs = await element(by.id(testId)).getAttributes();
  if (attrs.elements) {
    assert.strictEqual(attrs.elements.length, 1, `Expected one element for ${testId}`);
    return attrs.elements[0];
  }
  return attrs;
}

async function frameOf(testId) {
  const attrs = await attrsOf(testId);
  const frame = attrs.frame;
  assert.ok(frame, `No frame for ${testId}: ${JSON.stringify(attrs)}`);
  for (const key of ["x", "y", "width", "height"]) {
    assert.ok(Number.isFinite(frame[key]), `Invalid ${key} for ${testId}`);
  }
  assert.ok(frame.width > 0 && frame.height > 0, `Empty frame for ${testId}`);
  return frame;
}

function near(actual, expected, description) {
  assert.ok(
    Math.abs(actual - expected) <= TOLERANCE,
    `${description}: ${actual} differs from ${expected} by more than ${TOLERANCE}px`,
  );
}

/** Locate a newly created request by its displayed name; refocusing also refreshes the list. */
async function openRequestRow(title, expectedPreview, timeout = 90000) {
  const deadline = Date.now() + timeout;
  let lastRefresh = Date.now();
  await goBackTo("chats-screen");
  while (Date.now() < deadline) {
    for (let i = 0; i < 10; i++) {
      let name;
      let preview;
      try {
        name = (await attrsOf(`chat-row-${i}-name`)).text;
        preview = (await attrsOf(`chat-row-${i}-preview`)).text;
      } catch {
        continue;
      }
      if (String(name) === title && String(preview) === expectedPreview) {
        await element(by.id(`chat-row-${i}`)).tap();
        return;
      }
    }
    await sleep(1000);
    if (Date.now() - lastRefresh > 5000) {
      await openTab("contacts");
      await openTab("chats");
      lastRefresh = Date.now();
    }
  }
  throw new Error(`No chats-list request found for "${title}"`);
}

async function assertCenteredActions(buttonIds) {
  for (const id of buttonIds) {
    await waitFor(element(by.id(id))).toBeVisible().withTimeout(30000);
  }
  // Allow navigation transitions to finish before measuring screen coordinates.
  await sleep(1000);

  const buttons = [];
  for (const id of buttonIds) {
    const button = await frameOf(id);
    const label = await frameOf(id + "-label");
    buttons.push(button);

    near(
      label.x + label.width / 2,
      button.x + button.width / 2,
      `${id} label horizontal center`,
    );
    near(
      label.y + label.height / 2,
      button.y + button.height / 2,
      `${id} label vertical center`,
    );
    assert.ok(
      label.x >= button.x - TOLERANCE &&
        label.x + label.width <= button.x + button.width + TOLERANCE &&
        label.y >= button.y - TOLERANCE &&
        label.y + label.height <= button.y + button.height + TOLERANCE,
      `${id} label should be inside its button`,
    );
    assert.ok(button.height >= 44 - TOLERANCE, `${id} should be at least 44px tall`);
  }

  const first = buttons[0];
  for (let i = 1; i < buttons.length; i++) {
    const button = buttons[i];
    near(button.height, first.height, `${buttonIds[i]} height`);
    near(button.width, first.width, `${buttonIds[i]} width`);
    near(button.y, first.y, `${buttonIds[i]} top`);
    const previous = buttons[i - 1];
    assert.ok(
      button.x >= previous.x + previous.width - TOLERANCE,
      `${buttonIds[i]} should not overlap the previous button`,
    );
  }
}

describe("10 — Message request and group invite action layout", () => {
  const username = uniqueUser("reqlay");
  let directPeer;
  let groupPeer;
  let groupId;

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
    directPeer = await peerApi.createPeer("reqpeer");
    groupPeer = await peerApi.createPeer("invpeer");

    await peerApi.sendDirect(directPeer.id, username, "request-" + uniqueUser("msg"));
    const group = await peerApi.createGroup(groupPeer.id, "Invite-" + uniqueUser("grp"), [username]);
    groupId = group.groupId;
    assert.ok(groupId, "Peer did not return the created group ID");
  }, 240000);

  it("centers the labels of equal-sized Accept, Reject, and Block buttons on a 1:1 request", async () => {
    await openRequestRow(directPeer.username, "Message request");
    await waitFor(element(by.id("chat-request-action-bar"))).toBeVisible().withTimeout(30000);
    await assertCenteredActions([
      "chat-request-accept-button",
      "chat-request-reject-button",
      "chat-request-block-button",
    ]);
    await goBackTo("chats-screen");
  }, 180000);

  it("centers the labels of equal-sized Accept, Leave, and Leave & block buttons on a group invite", async () => {
    await openRequestRow("Group " + groupId.slice(0, 8), "Group invite request");
    await waitFor(element(by.id("group-invite-banner"))).toBeVisible().withTimeout(30000);
    await assertCenteredActions([
      "group-invite-accept",
      "group-invite-leave",
      "group-invite-leave-block",
    ]);
    await goBackTo("chats-screen");
  }, 180000);
});
