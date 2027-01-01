const assert = require("node:assert/strict");
const {
  uniqueUser,
  DEFAULT_PIN,
  launchFreshApp,
  registerWithPin,
  relaunchAppKeepingData,
  enterLockSecret,
  waitAndTap,
  goBackTo,
  openTab,
  sleep,
  adb,
} = require("./harness/helpers.cjs");

const TOLERANCE = 3;

function densityScale() {
  if (device.getPlatform() !== "android") return 1;
  const values = [...adb(["shell", "wm", "density"]).matchAll(/(\d+)/g)].map((m) => Number(m[1]));
  return (values.at(-1) || 160) / 160;
}

function child(id, text) {
  return element(by.text(text).withAncestor(by.id(id)));
}

async function frameOf(target, description) {
  const el = typeof target === "string" ? element(by.id(target)) : target;
  let attrs = await el.getAttributes();
  if (attrs.elements) {
    assert.strictEqual(attrs.elements.length, 1, "Expected one element for " + description);
    attrs = attrs.elements[0];
  }
  const frame = attrs.frame;
  assert.ok(frame, "No frame for " + description + ": " + JSON.stringify(attrs));
  for (const key of ["x", "y", "width", "height"]) {
    assert.ok(Number.isFinite(frame[key]), "Invalid " + key + " for " + description);
  }
  assert.ok(frame.width > 0 && frame.height > 0, "Empty frame for " + description);
  return frame;
}

function near(actual, expected, description, details) {
  assert.ok(
    Math.abs(actual - expected) <= TOLERANCE,
    description + ": " + actual + " differs from " + expected + " " + JSON.stringify(details),
  );
}

function assertInside(inner, outer, description, horizontalInset = 0) {
  const details = JSON.stringify({ inner, outer });
  assert.ok(
    inner.x >= outer.x + horizontalInset - TOLERANCE &&
      inner.x + inner.width <= outer.x + outer.width - horizontalInset + TOLERANCE,
    description + " violates horizontal bounds or padding: " + details,
  );
  assert.ok(
    inner.y >= outer.y - TOLERANCE &&
      inner.y + inner.height <= outer.y + outer.height + TOLERANCE,
    description + " is outside its button vertically: " + details,
  );
}

async function assertCentered(id, text, options = {}) {
  const labelElement = typeof text === "string" || text instanceof RegExp ? child(id, text) : text;
  await waitFor(element(by.id(id))).toBeVisible(50).withTimeout(30000);
  await sleep(400);
  const button = await frameOf(id, id);
  const label = await frameOf(labelElement, id + " label");
  const details = { button, label };
  assertInside(label, button, id, options.horizontalInset ?? 0);
  near(label.x + label.width / 2, button.x + button.width / 2, id + " horizontal center", details);
  if (options.vertical !== false) {
    near(label.y + label.height / 2, button.y + button.height / 2, id + " vertical center", details);
  }
}

async function reveal(id, scrollId) {
  try {
    await waitFor(element(by.id(id))).toBeVisible(80).withTimeout(1500);
    return;
  } catch {}
  await element(by.id(scrollId)).scrollTo("top");
  await waitFor(element(by.id(id)))
    .toBeVisible(80)
    .whileElement(by.id(scrollId))
    .scroll(250, "down");
}

async function openSettings() {
  try {
    await expect(element(by.id("settings-screen"))).toBeVisible();
  } catch {
    try {
      await expect(element(by.id("tab-settings"))).toBeVisible();
    } catch {
      await goBackTo("tab-settings");
    }
    await openTab("settings");
  }
  await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
}

describe("18 — Button and row content alignment", () => {
  const username = uniqueUser("align");
  let registered = false;

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
  }, 240000);

  async function ensureRegisteredSettings() {
    if (!registered) {
      await registerWithPin({ username, pin: DEFAULT_PIN });
      registered = true;
    }
    await openSettings();
  }

  it("centers the sign-in choices on a fresh installation", async () => {
    await waitFor(element(by.id("login-register-link"))).toBeVisible().withTimeout(30000);
    await assertCentered("login-recover", "Recover with recovery code", { horizontalInset: 8 });
    await assertCentered("login-register-link", "Create account");
  }, 120000);

  it("centers Cancel old invite links and keeps its label clear of the borders", async () => {
    await ensureRegisteredSettings();
    // Plain-language UI (B): moved to Settings → Advanced.
    await reveal("settings-advanced-toggle", "settings-screen");
    await element(by.id("settings-advanced-toggle")).tap();
    await reveal("settings-sealed-rotate-key", "settings-screen");
    await assertCentered("settings-sealed-rotate-key", "Cancel old invite links", {
      horizontalInset: 12,
    });
  }, 240000);

  it("keeps policy options intentionally left-aligned", async () => {
    await ensureRegisteredSettings();
    const options = [
      ["settings-sealed-policy-contacts", "Contacts only"],
      ["settings-sealed-policy-anyone", "Anyone"],
    ];
    for (const [id, text] of options) {
      await reveal(id, "settings-screen");
      const button = await frameOf(id, id);
      const label = await frameOf(child(id, text), id + " label");
      assertInside(label, button, id, 8);
      // Detox reports Android frames in pixels; 13 dp of padding + border becomes 13 * density pixels.
      near(label.x - button.x, 13 * densityScale(), id + " left inset", { button, label });
    }
  }, 240000);

  it("centers backup and device action buttons", async () => {
    await ensureRegisteredSettings();
    await reveal("settings-backup-card", "settings-screen");
    await element(by.id("settings-backup-card")).tap();
    await waitFor(element(by.id("backup-screen"))).toBeVisible().withTimeout(20000);
    await assertCentered("backup-create", "Create a backup");
    await assertCentered("backup-restore", "Restore from a backup");
    await goBackTo("settings-screen");

    await reveal("settings-devices-row", "settings-screen");
    await element(by.id("settings-devices-row")).tap();
    await waitFor(element(by.id("settings-screen"))).not.toBeVisible().withTimeout(15000);
    await assertCentered("devices-link-new", "Link a new device", { horizontalInset: 8 });
    await goBackTo("settings-screen");
  }, 240000);

  it("places About links and the close icon of a legal document correctly", async () => {
    await ensureRegisteredSettings();
    await reveal("settings-about-legal-card", "settings-screen");
    await element(by.id("settings-about-legal-card")).tap();
    await waitFor(element(by.id("about-screen"))).toBeVisible().withTimeout(20000);

    const rows = [
      ["about-privacy-row", "Privacy Policy"],
      ["about-terms-row", "Terms of Use"],
      ["about-licenses-row", "Open-source licenses"],
    ];
    const starts = [];
    for (const [id, title] of rows) {
      await reveal(id, "about-screen");
      await sleep(300);
      const row = await frameOf(id, id);
      const heading = await frameOf(child(id, title), id + " heading");
      assertInside(heading, row, id);
      // The leading icon takes space before the title when the row is horizontal.
      assert.ok(
        heading.x - row.x >= 24,
        id + " title should sit to the right of its icon: " + JSON.stringify({ row, heading }),
      );
      starts.push(heading.x - row.x);
    }
    for (const start of starts.slice(1)) {
      near(start, starts[0], "About row titles share one horizontal start", starts);
    }

    await reveal("about-privacy-row", "about-screen");
    await waitAndTap("about-privacy-row");
    await waitFor(element(by.id("legal-modal-close"))).toBeVisible().withTimeout(20000);
    await element(by.id("legal-modal-close")).tap();
    await waitFor(element(by.id("legal-modal-close"))).not.toExist().withTimeout(10000);
    await goBackTo("settings-screen");
  }, 240000);

  it("centers the lock-screen PIN keys and unlock button after restart", async () => {
    await ensureRegisteredSettings();
    await device.terminateApp();
    await relaunchAppKeepingData();
    await waitFor(element(by.id("secure-pin-keypad"))).toBeVisible().withTimeout(45000);

    const chosen = [0, 1 + Math.floor(Math.random() * 9), 1 + Math.floor(Math.random() * 9)];
    for (const digit of new Set(chosen)) {
      await assertCentered("pin-key-" + digit, String(digit));
    }
    await assertCentered("pin-key-clear", "Clear");
    await assertCentered("pin-unlock-button", "Unlock");

    await enterLockSecret(DEFAULT_PIN);
    await waitFor(element(by.id("chats-screen"))).toBeVisible().withTimeout(60000);
  }, 240000);
});
