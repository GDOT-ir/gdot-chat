const assert = require("node:assert/strict");
const {
  uniqueUser,
  DEFAULT_PIN,
  launchFreshApp,
  registerWithPin,
  relaunchAppKeepingData,
  unlockWithPin,
  goBackTo,
  openTab,
  sleep,
} = require("./harness/helpers.cjs");

const TOLERANCE = 2;
const categories = [
  {
    id: "account",
    title: "Account",
    items: [["settings-row-edit-profile"]],
  },
  {
    id: "privacy",
    title: "Privacy",
    items: [
      ["settings-read-receipts-card", "settings-read-receipts-switch"],
      ["settings-group-add-policy-card", "settings-group-add-policy-everyone", "settings-group-add-policy-contacts", "settings-group-add-policy-nobody"],
      ["settings-blocked-users-card"],
      ["settings-row-group-unverified-block", "settings-toggle-group-unverified-block"],
      ["settings-sealed-sender-card"],
      ["settings-row-privacy"],
    ],
  },
  {
    id: "security",
    title: "Security",
    items: [
      [
        "app-lock-card",
        "app-lock-limit-5",
        "app-lock-limit-10",
        "app-lock-limit-20",
        "auto-lock-timeout-0",
        "auto-lock-timeout-30000",
        "auto-lock-timeout-60000",
        "auto-lock-timeout-300000",
        "auto-lock-timeout-900000",
        "settings-change-pin-row",
        "settings-duress-row",
        "settings-devices-row",
        "settings-link-device-row",
      ],
      ["settings-kt-witness-card"],
      ["settings-security-summary-card"],
    ],
  },
  {
    id: "appearance",
    title: "Appearance & notifications",
    items: [
      ["settings-themes-card"],
      ["settings-row-appearance"],
      ["settings-row-fast-mode", "settings-toggle-fast-mode"],
      ["settings-row-notifications", "settings-toggle-notifications"],
      ["settings-background-delivery-card"],
    ],
  },
  {
    id: "network",
    title: "Servers & offline messaging",
    items: [
      ["settings-servers-card"],
      ["settings-row-devices"],
      ["settings-mesh-card", "settings-mesh-master-toggle"],
    ],
  },
  {
    id: "data",
    title: "Chats, data & backup",
    items: [
      ["settings-backup-card"],
      ["settings-storage-summary-card"],
      ["settings-row-auto-download"],
      ["settings-row-voice-video"],
    ],
  },
  {
    id: "about",
    title: "About & help",
    items: [
      ["settings-update-card"],
      ["settings-about-legal-card"],
      ["settings-crash-reports-card", "settings-crash-count", "settings-crash-export-btn", "settings-crash-clear-btn"],
    ],
  },
  {
    id: "account-management",
    title: "Account management & danger zone",
    items: [
      ["account-data-card", "settings-export-data-button", "settings-delete-account-button"],
      ["settings-logout-button"],
    ],
  },
  {
    id: "advanced",
    title: "Advanced",
    items: [["settings-advanced-toggle"]],
  },
];

async function attrsOf(id) {
  const attrs = await element(by.id(id)).getAttributes();
  if (attrs.elements) {
    assert.strictEqual(attrs.elements.length, 1, "Expected one element for " + id);
    return attrs.elements[0];
  }
  return attrs;
}

async function frameOf(id) {
  const attrs = await attrsOf(id);
  const frame = attrs.frame;
  assert.ok(frame, "No frame for " + id + ": " + JSON.stringify(attrs));
  for (const key of ["x", "y", "width", "height"]) {
    assert.ok(Number.isFinite(frame[key]), "Invalid " + key + " for " + id);
  }
  assert.ok(frame.width > 0 && frame.height > 0, "Empty frame for " + id);
  return frame;
}

function within(inner, outer, name) {
  assert.ok(
    inner.x >= outer.x - TOLERANCE &&
      inner.x + inner.width <= outer.x + outer.width + TOLERANCE,
    name + " overflows horizontally: " + JSON.stringify({ inner, outer }),
  );
}

async function reveal(id) {
  try {
    await waitFor(element(by.id(id))).toBeVisible(10).withTimeout(300);
    return;
  } catch {}
  try {
    await waitFor(element(by.id(id)))
      .toBeVisible(25)
      .whileElement(by.id("settings-screen"))
      .scroll(250, "down");
  } catch {
    await waitFor(element(by.id(id)))
      .toBeVisible(25)
      .whileElement(by.id("settings-screen"))
      .scroll(250, "up");
  }
}

async function checkBounds(id, parentId) {
  await reveal(id);
  const viewport = await frameOf("settings-screen");
  const frame = await frameOf(id);
  within(frame, viewport, id);
  if (parentId) {
    within(frame, await frameOf(parentId), id + " inside " + parentId);
  }
  return frame;
}

async function openSettings() {
  await openTab("settings");
  await waitFor(element(by.id("settings-screen"))).toBeVisible().withTimeout(20000);
}

async function expectToggle(id, value) {
  let lastError;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await expect(element(by.id(id))).toHaveToggleValue(value);
      return;
    } catch (error) {
      lastError = error;
      await sleep(250);
    }
  }
  throw lastError;
}

describe("14 — Settings categories and horizontal layout", () => {
  const username = uniqueUser("settings");

  beforeAll(async () => {
    await launchFreshApp({ deleteData: true });
    await registerWithPin({ username, pin: DEFAULT_PIN });
    await openSettings();
  }, 240000);

  beforeEach(async () => {
    try {
      await expect(element(by.id("settings-screen"))).toBeVisible();
    } catch {
      // A previous test may have left a stack screen open above the tabs.
      await goBackTo("tab-settings");
      await openSettings();
    }
  });

  it("shows all eight category headings in order", async () => {
    await element(by.id("settings-screen")).scrollTo("top");
    for (let i = 0; i < categories.length; i++) {
      const category = categories[i];
      const id = "settings-category-heading-" + category.id;
      await reveal(id);
      const attrs = await attrsOf(id);
      assert.strictEqual(String(attrs.text || "").toLowerCase(), category.title.toLowerCase());
      const heading = await checkBounds(id, "settings-category-" + category.id);

      // Compare with neighboring headings when the native hierarchy exposes them.
      for (const neighbor of [i - 1, i + 1]) {
        if (neighbor < 0 || neighbor >= categories.length) continue;
        const neighborId = "settings-category-heading-" + categories[neighbor].id;
        let other;
        try {
          other = await frameOf(neighborId);
        } catch {
          continue;
        }
        if (neighbor < i) {
          assert.ok(other.y < heading.y, categories[neighbor].title + " should precede " + category.title);
        } else {
          assert.ok(other.y > heading.y, categories[neighbor].title + " should follow " + category.title);
        }
      }
    }
  }, 180000);

  it("keeps every settings card and control within the screen width", async () => {
    await element(by.id("settings-screen")).scrollTo("top");
    for (const category of categories) {
      const categoryId = "settings-category-" + category.id;
      for (const [cardId, ...controls] of category.items) {
        const cardFrame = await checkBounds(cardId, categoryId);
        const heading = await frameOf("settings-category-heading-" + category.id);
        assert.ok(heading.y < cardFrame.y, cardId + " should be below its category heading");
        for (const control of controls) {
          await checkBounds(control, cardId);
        }
      }
    }
  }, 300000);

  it("keeps wrapped group and mesh controls within their cards", async () => {
    await reveal("settings-group-add-policy-contacts");
    await element(by.id("settings-group-add-policy-contacts")).tap();
    await waitFor(element(by.id("settings-group-add-autoblock-switch"))).toExist().withTimeout(10000);
    await checkBounds("settings-group-add-autoblock-switch", "settings-group-add-policy-card");
    await reveal("settings-group-add-policy-everyone");
    await element(by.id("settings-group-add-policy-everyone")).tap();

    await reveal("settings-mesh-master-toggle");
    await element(by.id("settings-mesh-master-toggle")).tap();
    await waitFor(element(by.id("settings-mesh-warning"))).toExist().withTimeout(10000);
    await checkBounds("settings-mesh-warning-confirm", "settings-mesh-card");
    await checkBounds("settings-mesh-warning-cancel", "settings-mesh-card");
    await element(by.id("settings-mesh-warning-confirm")).tap();
    // Plain-language UI (B): connection options and details moved to Settings → Advanced.
    await reveal("settings-advanced-toggle");
    await element(by.id("settings-advanced-toggle")).tap();
    await waitFor(element(by.id("settings-mesh-transport-lan"))).toExist().withTimeout(10000);
    for (const transport of ["lan", "wifi_direct", "multipeer", "classic_bt", "ble"]) {
      await checkBounds("settings-mesh-transport-" + transport, "settings-mesh-advanced");
    }
    await checkBounds("settings-mesh-open-diagnostics", "settings-mesh-advanced");
    await reveal("settings-advanced-toggle");
    await element(by.id("settings-advanced-toggle")).tap();

    await reveal("settings-mesh-master-toggle");
    await element(by.id("settings-mesh-master-toggle")).tap();
    await waitFor(element(by.id("settings-mesh-transport-lan"))).not.toExist().withTimeout(10000);
  }, 180000);

  it("opens the wired profile, devices, and appearance screens", async () => {
    const destinations = [
      ["settings-row-edit-profile", /Username .* is set at registration.*/],
      ["settings-row-appearance", /Choose a color palette for the app.*/],
      ["settings-row-devices", null],
    ];
    for (const [id, destination] of destinations) {
      await reveal(id);
      await element(by.id(id)).tap();
      await waitFor(element(by.id("settings-screen"))).not.toBeVisible().withTimeout(15000);
      if (destination) {
        // Android matches the whole text against a regex, so each pattern ends with .* to allow the rest of the sentence.
        await waitFor(element(by.text(destination))).toBeVisible().withTimeout(15000);
      }
      await goBackTo("settings-screen");
    }
  }, 180000);

  it("persists a changed preference after switching tabs and restarting the app", async () => {
    const preferences = [
      { id: "fast-mode", initial: false },
      { id: "notifications", initial: true },
    ];
    const preference = preferences[Math.floor(Math.random() * preferences.length)];
    const rowId = "settings-row-" + preference.id;
    const toggleId = "settings-toggle-" + preference.id;

    await reveal(toggleId);
    await expectToggle(toggleId, preference.initial);
    await element(by.id(rowId)).tap();
    await expectToggle(toggleId, !preference.initial);

    await openTab("chats");
    await openSettings();
    await reveal(toggleId);
    await expectToggle(toggleId, !preference.initial);

    await device.terminateApp();
    await relaunchAppKeepingData();
    await unlockWithPin(DEFAULT_PIN);
    await openSettings();
    await reveal(toggleId);
    await expectToggle(toggleId, !preference.initial);

    await element(by.id(rowId)).tap();
    await expectToggle(toggleId, preference.initial);
  }, 300000);
});
