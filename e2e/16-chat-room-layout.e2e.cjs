const assert = require("node:assert/strict");
const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchFreshApp,
  registerWithPin,
  goBackTo,
  openTab,
  waitAndTap,
  waitAndType,
  sendChatMessage,
  sleep,
  adb,
} = require("./harness/helpers.cjs");

const TOLERANCE = 3;

async function attrsOf(target) {
  const el = typeof target === "string" ? element(by.id(target)) : target;
  const attrs = await el.getAttributes();
  if (attrs.elements) {
    assert.strictEqual(attrs.elements.length, 1, "Expected one matching element");
    return attrs.elements[0];
  }
  return attrs;
}

async function frameOf(testId) {
  const frame = (await attrsOf(testId)).frame;
  assert.ok(frame, "No frame for " + testId);
  for (const key of ["x", "y", "width", "height"]) {
    assert.ok(Number.isFinite(frame[key]), "Invalid " + key + " for " + testId);
  }
  assert.ok(frame.width > 0 && frame.height > 0, "Empty frame for " + testId);
  return frame;
}

const bottom = (f) => f.y + f.height;

function near(actual, expected, description, tolerance = TOLERANCE) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    description + ": " + actual + " differs from " + expected,
  );
}

function isKeyboardOpen() {
  // mIsInputViewShown stays true with a hardware keyboard even when the soft keyboard is not on
  // screen (mInputShown=false), so only mInputShown tells whether the keyboard is actually shown.
  return /\bmInputShown=true/.test(
    adb(["shell", "dumpsys", "input_method"]),
  );
}

async function waitKeyboard(open, timeout = 10000) {
  if (device.getPlatform() !== "android") {
    await sleep(800);
    return;
  }
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (isKeyboardOpen() === open) {
      await sleep(400);
      return;
    }
    await sleep(200);
  }
  assert.fail("Keyboard did not become " + (open ? "visible" : "hidden"));
}

async function hideKeyboard() {
  if (device.getPlatform() === "android" && isKeyboardOpen()) {
    await device.pressBack();
  }
  await waitKeyboard(false);
}

async function openKeyboard(room) {
  await element(by.id(room + "-composer-input")).tap();
  await waitKeyboard(true);
}

function navigationBarHeight() {
  if (device.getPlatform() !== "android") return 0;
  const densityText = adb(["shell", "wm", "density"]);
  const densities = [...densityText.matchAll(/(\d+)/g)].map((m) => Number(m[1]));
  const density = (densities.at(-1) || 160) / 160;
  const dump = adb(["shell", "dumpsys", "window"]);
  // Android reports inset sources such as:
  // type=navigationBars frame=[0,1512][1080,1584] ... visible=true
  for (const line of dump.split("\n")) {
    if (!line.includes("type=navigationBars")) continue;
    const m = line.match(/frame=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
    if (!m) continue;
    const width = Number(m[3]) - Number(m[1]);
    const height = Number(m[4]) - Number(m[2]);
    if (height > 0 && width > height) return height / density;
  }
  return 0;
}

async function assertClosedBar(room, barId, controlId) {
  const root = await frameOf(room + "-bottom-inset");
  const bar = await frameOf(barId);
  const control = await frameOf(controlId);
  near(bottom(bar), bottom(root), barId + " extends to the bottom of the room");
  near(bar.x, root.x, barId + " left edge");
  near(bar.width, root.width, barId + " width");
  assert.ok(control.y >= bar.y - TOLERANCE, controlId + " starts inside its bottom bar");
  const nav = navigationBarHeight();
  assert.ok(
    bottom(control) <= bottom(root) - nav + TOLERANCE,
    controlId + " overlaps the system navigation area",
  );
  return { root, bar, control };
}

async function assertEntry(room, barId, controlId) {
  await waitFor(element(by.id(barId))).toBeVisible().withTimeout(30000);
  const early = await frameOf(barId);
  await sleep(1000);
  await waitKeyboard(false);
  const settled = await assertClosedBar(room, barId, controlId);
  // Horizontal screen transitions can change x; the vertical position must remain stable.
  near(bottom(early), bottom(settled.bar), room + " bottom bar vertical position on entry", 6);
  return settled;
}

async function findRow(title, timeout = 90000) {
  await goBackTo("chats-screen");
  const deadline = Date.now() + timeout;
  let lastRefresh = Date.now();
  while (Date.now() < deadline) {
    for (let i = 0; i < 30; i++) {
      try {
        const name = (await attrsOf("chat-row-" + i + "-name")).text;
        if (String(name) === title) return "chat-row-" + i;
      } catch {
        // Later rows may not exist yet.
      }
    }
    await sleep(1000);
    if (Date.now() - lastRefresh > 5000) {
      await openTab("contacts");
      await openTab("chats");
      lastRefresh = Date.now();
    }
  }
  throw new Error("No chat row found for " + title);
}

async function openRow(title) {
  await element(by.id(await findRow(title))).tap();
}

async function tapInputAt(room, position) {
  const inputId = room + "-composer-input";
  const input = await frameOf(inputId);
  let x;
  if (position === "left") {
    x = input.x + input.width * 0.15;
  } else if (position === "center") {
    x = input.x + input.width * 0.5;
  } else {
    // The record button itself remains interactive; tap immediately to its left.
    x = input.x + input.width * 0.85;
    try {
      const record = await frameOf("composer-record-voice");
      if (record.x > input.x + input.width * 0.5) {
        x = Math.min(x, record.x - 10);
      }
    } catch (error) {
      try {
        const record = await frameOf("composer-record-video");
        if (record.x > input.x + input.width * 0.5) {
          x = Math.min(x, record.x - 10);
        }
      } catch {
        throw error;
      }
    }
  }
  assert.ok(x > input.x && x < input.x + input.width, "Tap point is outside the input");
  const y = input.y + input.height / 2;
  if (device.getPlatform() === "android") {
    // Detox frames on Android are already in physical pixels, so the old code, which scaled
    // them by the density again, tapped below the screen. tapAtPoint is no alternative: its
    // injected touches low on the screen were taken by the gesture-navigation handler
    // (y around 2946 of 2992) and never focused the input. An unscaled adb tap lands on the spot.
    adb(["shell", "input", "tap", String(Math.round(x)), String(Math.round(y))]);
  } else {
    await element(by.id(inputId)).tapAtPoint({ x: x - input.x, y: y - input.y });
  }
}

function keyboardTop() {
  if (device.getPlatform() !== "android") return null;
  const dump = adb(["shell", "dumpsys", "window"]);
  for (const line of dump.split("\n")) {
    if (!line.includes("type=ime ") || !/visible=true/.test(line)) continue;
    const m = line.match(/frame=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
    if (m && Number(m[4]) > Number(m[2])) {
      // dumpsys reports pixels and Detox frames on Android are pixels too, so no density scaling.
      return Number(m[2]);
    }
  }
  return null;
}

async function withSoftwareKeyboardDisabled(fn) {
  const enabled = adb(["shell", "ime", "list", "-s"])
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const current = adb(["shell", "settings", "get", "secure", "default_input_method"]).trim();
  const previous = adb([
    "shell",
    "settings",
    "get",
    "secure",
    "show_ime_with_hard_keyboard",
  ]).trim();
  assert.ok(enabled.length > 0, "No enabled Android input method");
  try {
    adb(["shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", "0"]);
    // Disable software input methods temporarily to reproduce hardware-keyboard focus.
    for (const ime of enabled) adb(["shell", "ime", "disable", ime]);
    await sleep(400);
    await fn();
  } finally {
    for (const ime of enabled) adb(["shell", "ime", "enable", ime]);
    if (current && current !== "null") adb(["shell", "ime", "set", current]);
    if (previous === "null" || previous === "") {
      adb(["shell", "settings", "delete", "secure", "show_ime_with_hard_keyboard"]);
    } else {
      adb(["shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", previous]);
    }
  }
}

describe("16 — Chat room bottom bars and first-message layout", () => {
  const username = uniqueUser("layout");

  let previousShowIme = null;

  beforeAll(async () => {
    if (device.getPlatform() === "android") {
      // The emulator has a hardware keyboard (hw.keyboard=yes) and hides the soft keyboard
      // unless this setting is on, so make the soft keyboard show deterministically.
      previousShowIme = adb(["shell", "settings", "get", "secure", "show_ime_with_hard_keyboard"]).trim();
      adb(["shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", "1"]);
    }
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
  }, 240000);

  afterAll(async () => {
    if (device.getPlatform() !== "android" || previousShowIme === null) return;
    if (previousShowIme === "null" || previousShowIme === "") {
      adb(["shell", "settings", "delete", "secure", "show_ime_with_hard_keyboard"]);
    } else {
      adb(["shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", previousShowIme]);
    }
  });

  beforeEach(async () => {
    await hideKeyboard();
    await goBackTo("chats-screen");
  });

  async function createDirect() {
    const peer = await peerApi.createPeer("laypeer");
    await peerApi.addContact(peer.id, username);
    await waitAndTap("chats-add-contact-button", 20000);
    await waitAndType("add-contact-search-input", peer.username, 20000);
    await waitAndTap("add-contact-result-" + peer.username, 30000);
    await waitFor(element(by.id("chat-composer-input"))).toBeVisible().withTimeout(30000);
    await hideKeyboard();
    await goBackTo("chats-screen");
    return { room: "chat", peer, title: peer.username };
  }

  async function createGroup() {
    const peer = await peerApi.createPeer("laygroup");
    await peerApi.addContact(peer.id, username);
    const title = "Layout-" + uniqueUser("grp");
    await waitAndTap("create-group-button", 20000);
    await waitAndType("create-group-name", title, 20000);
    await waitAndType("create-group-search", peer.username, 20000);
    await waitAndTap("pick-user-" + peer.username, 30000);
    await sleep(500);
    await waitAndTap("create-group-submit", 20000);
    await waitFor(element(by.id("group-composer-input"))).toBeVisible().withTimeout(45000);
    await hideKeyboard();
    await goBackTo("chats-screen");
    return { room: "group", peer, title };
  }

  async function assertMessageInside(fx, text) {
    await waitFor(element(by.text(text))).toBeVisible().withTimeout(45000);
    const attrs = await attrsOf(element(by.text(text)));
    const frame = attrs.frame;
    const list = await frameOf(fx.room + "-message-list");
    const bar = await frameOf(fx.room + "-composer-bar");
    assert.ok(frame, "No frame for message " + text);
    assert.ok(frame.y >= list.y - TOLERANCE, "Message starts above the list");
    assert.ok(bottom(frame) <= bottom(list) + TOLERANCE, "Message extends below the list");
    assert.ok(bottom(frame) <= bar.y + TOLERANCE, "Message overlaps the composer");
    const listStyleGap = bottom(list) - bottom(frame);
    assert.ok(listStyleGap < 180, "First message is not anchored near the bottom of the list");
    return frame;
  }

  async function assertStableMessage(fx, text) {
    const first = await assertMessageInside(fx, text);
    for (let i = 0; i < 3; i++) {
      await peerApi.sync(fx.peer.id);
      await sleep(800);
      const next = await assertMessageInside(fx, text);
      near(next.x, first.x, "message x after delivery update");
      near(next.y, first.y, "message y after delivery update", 4);
      near(next.width, first.width, "message width after delivery update");
    }
    return first;
  }

  for (const kind of ["chat", "group"]) {
    describe(kind, () => {
      it("keeps the composer and first sent message stable across keyboard cycles", async () => {
        const fx = kind === "chat" ? await createDirect() : await createGroup();
        await openRow(fx.title);
        const barId = kind + "-composer-bar";
        const inputId = kind + "-composer-input";
        const initial = await assertEntry(kind, barId, inputId);

        for (let i = 0; i < 2; i++) {
          await openKeyboard(kind);
          const opened = await frameOf(barId);
          const input = await frameOf(inputId);
          assert.ok(bottom(opened) < bottom(initial.bar) - 50, "Composer did not move above the keyboard");
          assert.ok(input.y >= opened.y - TOLERANCE && bottom(input) <= bottom(opened) + TOLERANCE);
          assert.ok(opened.height <= initial.bar.height + TOLERANCE, "Safe-area padding remained while keyboard was open");

          await hideKeyboard();
          const closed = await assertClosedBar(kind, barId, inputId);
          near(closed.bar.y, initial.bar.y, "composer returns to its original position");
          near(closed.bar.height, initial.bar.height, "composer restores a single bottom inset");
        }

        const text = "Hi " + Math.random().toString(36).slice(2, 5);
        await sendChatMessage(
          text,
          inputId,
          kind === "chat" ? "chat-composer-send" : "group-composer-send-button",
        );
        await hideKeyboard();
        const first = await assertStableMessage(fx, text);

        // Reopening a conversation must render its first message in the same place.
        await goBackTo("chats-screen");
        await openRow(fx.title);
        await assertEntry(kind, barId, inputId);
        const reopened = await assertMessageInside(fx, text);
        near(reopened.y, first.y, "first message position after reopening", 4);
        near(reopened.width, first.width, "first message width after reopening");

        const second = uniqueUser("second");
        await sendChatMessage(
          second,
          inputId,
          kind === "chat" ? "chat-composer-send" : "group-composer-send-button",
        );
        await hideKeyboard();
        await sleep(800);
        const a = (await attrsOf(element(by.text(text)))).frame;
        const b = (await attrsOf(element(by.text(second)))).frame;
        assert.ok(b.y >= bottom(a) + 12 - TOLERANCE, "Messages are not separated vertically");
      }, 240000);

      it("shows stored messages quickly and focuses the input from its left, center and right", async () => {
        const fx = kind === "chat" ? await createDirect() : await createGroup();
        const inputId = kind + "-composer-input";
        const barId = kind + "-composer-bar";
        const sendId = kind === "chat" ? "chat-composer-send" : "group-composer-send-button";
        await openRow(fx.title);
        await assertEntry(kind, barId, inputId);
        const message = uniqueUser("stored");
        await sendChatMessage(message, inputId, sendId);
        await hideKeyboard();

        for (let i = 0; i < 2; i++) {
          await goBackTo("chats-screen");
          const row = await findRow(fx.title);
          const started = Date.now();
          await element(by.id(row)).tap();
          await waitFor(element(by.text(message))).toBeVisible().withTimeout(2000);
          assert.ok(
            Date.now() - started < 3000,
            kind + " stored messages took too long to become visible",
          );
        }

        for (const position of ["left", "center", "right"]) {
          // Reopen for each point so the input starts unfocused.
          await hideKeyboard();
          await goBackTo("chats-screen");
          await openRow(fx.title);
          const initial = await assertEntry(kind, barId, inputId);

          await tapInputAt(kind, position);
          await waitKeyboard(true);

          const input = await frameOf(inputId);
          const bar = await frameOf(barId);
          assert.ok(
            bottom(bar) < bottom(initial.bar) - 50,
            kind + " " + position + " tap did not focus the input and lift the composer",
          );
          assert.ok(
            input.y >= bar.y - TOLERANCE && bottom(input) <= bottom(bar) + TOLERANCE,
            "Input is outside the lifted composer",
          );
          assert.ok(
            bar.height <= initial.bar.height + TOLERANCE,
            "Composer kept safe-area padding above the keyboard",
          );
          const top = keyboardTop();
          if (top !== null) {
            assert.ok(
              bottom(input) <= top + TOLERANCE,
              kind + " input is covered by the software keyboard",
            );
          }

          const draft = "draft" + Math.random().toString(36).slice(2, 7);
          await element(by.id(inputId)).replaceText(draft);
          await waitFor(element(by.id(sendId))).toBeVisible().withTimeout(10000);
          const send = await frameOf(sendId);
          if (top !== null) {
            assert.ok(
              bottom(send) <= top + TOLERANCE,
              kind + " send button is covered by the software keyboard",
            );
          }
          await element(by.id(inputId)).replaceText("");
          await hideKeyboard();
          const closed = await assertClosedBar(kind, barId, inputId);
          near(closed.bar.y, initial.bar.y, kind + " composer restores position after closing");
        }
      }, 240000);

      it("does not drop the composer when focusing with a hardware keyboard", async () => {
        if (device.getPlatform() !== "android") return;
        const fx = kind === "chat" ? await createDirect() : await createGroup();
        const inputId = kind + "-composer-input";
        const barId = kind + "-composer-bar";
        await openRow(fx.title);
        const initial = await assertEntry(kind, barId, inputId);

        await withSoftwareKeyboardDisabled(async () => {
          for (const position of ["center", "left", "right"]) {
            await tapInputAt(kind, position);
            await sleep(600);
            const current = await assertClosedBar(kind, barId, inputId);
            near(current.bar.y, initial.bar.y, kind + " composer moved on hardware-keyboard focus");
            near(bottom(current.bar), bottom(initial.bar), kind + " composer bottom moved");
            near(current.control.y, initial.control.y, kind + " input moved on hardware-keyboard focus");
          }
          adb(["shell", "input", "text", "hardware"]);
          await waitFor(element(by.id(inputId))).toHaveText("hardware").withTimeout(10000);
          await element(by.id(inputId)).replaceText("");
        });

        const restored = await assertClosedBar(kind, barId, inputId);
        near(restored.bar.height, initial.bar.height, kind + " composer inset after hardware focus");
      }, 240000);

      it("positions the first received message at the bottom without shifting", async () => {
        const fx = kind === "chat" ? await createDirect() : await createGroup();
        await openRow(fx.title);
        await assertEntry(kind, kind + "-composer-bar", kind + "-composer-input");
        const text = "In " + Math.random().toString(36).slice(2, 6);

        if (kind === "chat") {
          await peerApi.sendDirect(fx.peer.id, username, text);
        } else {
          const groups = await peerApi.mediaGroups(fx.peer.id);
          const group = groups.groups.find((g) => g.title === fx.title);
          // The peer bridge may not expose the locally stored title; fall back to the only group.
          const target = group || (groups.groups.length === 1 ? groups.groups[0] : null);
          assert.ok(target, "Peer could not find the created group");
          await peerApi.sendGroup(fx.peer.id, target.id, text);
        }
        await assertStableMessage(fx, text);
        await assertClosedBar(kind, kind + "-composer-bar", kind + "-composer-input");
      }, 240000);
    });
  }

  it("extends a fresh message request to the bottom and opens its accepted chat without auto-focus", async () => {
    const peer = await peerApi.createPeer("layreq");
    await peerApi.sendDirect(peer.id, username, uniqueUser("request"));
    await openRow(peer.username);
    await waitFor(element(by.id("chat-request-action-bar"))).toBeVisible().withTimeout(30000);
    await assertEntry("chat", "chat-request-action-bar", "chat-request-accept-button");
    for (const action of ["accept", "reject", "block"]) {
      await assertClosedBar("chat", "chat-request-action-bar", "chat-request-" + action + "-button");
    }
    await waitAndTap("chat-request-accept-button");
    await assertEntry("chat", "chat-composer-bar", "chat-composer-input");
  }, 240000);

  it("shows a fresh pending group invite with a continuous bottom bar and accepts it", async () => {
    const peer = await peerApi.createPeer("layinv");
    const group = await peerApi.createGroup(peer.id, "Invite-" + uniqueUser("grp"), [username]);
    assert.ok(group.groupId, "Peer did not return the created group ID");
    await openRow("Group " + group.groupId.slice(0, 8));
    await waitFor(element(by.id("group-invite-banner"))).toBeVisible().withTimeout(30000);
    await sleep(1000);
    await expect(element(by.id("group-composer-input"))).not.toExist();

    const root = await frameOf("group-bottom-inset");
    const banner = await frameOf("group-invite-banner");
    const list = await frameOf("group-message-list");
    assert.ok(bottom(banner) <= bottom(root) + TOLERANCE);
    assert.ok(bottom(list) <= bottom(root) + TOLERANCE);
    if (navigationBarHeight() > 0) {
      const bar = await frameOf("group-invite-bottom-bar");
      near(bottom(bar), bottom(root), "group invite bottom bar reaches the room bottom");
      assert.ok(bottom(list) <= bar.y + TOLERANCE);
    }

    await waitAndTap("group-invite-accept");
    await assertEntry("group", "group-composer-bar", "group-composer-input");
  }, 240000);
});
