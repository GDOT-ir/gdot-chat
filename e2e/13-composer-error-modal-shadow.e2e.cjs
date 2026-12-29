const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  uniqueUser,
  DEFAULT_PIN,
  peerApi,
  launchFreshApp,
  registerWithPin,
  waitAndTap,
  waitAndType,
  sleep,
  adb,
} = require("./harness/helpers.cjs");

const BACKDROP = "composer-error-modal-backdrop";
const SHADOW = "composer-error-modal-shadow";
const CARD = "composer-error-modal-card";
const REFUSAL = "Could not remove location and device info — not sent.";
const ADB = path.join(
  process.env.ANDROID_HOME || path.join(os.homedir(), "Library/Android/sdk"),
  "platform-tools/adb",
);

async function attrsOf(id) {
  const attrs = await element(by.id(id)).getAttributes();
  if (attrs.elements) {
    assert.strictEqual(attrs.elements.length, 1, "Expected one element for " + id);
    return attrs.elements[0];
  }
  return attrs;
}

function capture() {
  const serial = device.id;
  const png = execFileSync(
    ADB,
    [...(serial ? ["-s", serial] : []), "exec-out", "screencap", "-p"],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  assert.strictEqual(png.subarray(1, 4).toString("ascii"), "PNG", "Invalid device screenshot");
  return png;
}

function decode(png) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const pixels = execFileSync(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
    { input: png, maxBuffer: 128 * 1024 * 1024 },
  );
  assert.strictEqual(pixels.length, width * height * 3);
  return {
    width,
    height,
    pixel(x, y) {
      const px = Math.round(x);
      const py = Math.round(y);
      assert.ok(px >= 0 && px < width && py >= 0 && py < height, "Sample outside screenshot");
      const i = (py * width + px) * 3;
      return [pixels[i], pixels[i + 1], pixels[i + 2]];
    },
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  assert.ok(sorted.length > 0);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function medianColor(colors) {
  return [0, 1, 2].map((channel) => median(colors.map((c) => c[channel])));
}

function colorDistance(a, b) {
  return Math.max(...a.map((value, i) => Math.abs(value - b[i])));
}

function sum(color) {
  return color[0] + color[1] + color[2];
}

function screenNodes() {
  let xml = "";
  try {
    xml = adb(["exec-out", "uiautomator", "dump", "/dev/tty"]);
  } catch {
    return [];
  }
  return [...xml.matchAll(/<node\s+([^>]*?)\/?\s*>/g)].map((match) => {
    const attrs = {};
    for (const a of match[1].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    const bounds = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(attrs.bounds || "");
    return {
      text: attrs.text || "",
      desc: attrs["content-desc"] || "",
      id: attrs["resource-id"] || "",
      pkg: attrs.package || "",
      clickable: attrs.clickable === "true",
      bounds: bounds ? bounds.slice(1).map(Number) : null,
    };
  }).filter((n) => n.bounds);
}

function tapNode(node) {
  const [x1, y1, x2, y2] = node.bounds;
  adb([
    "shell", "input", "tap",
    String(Math.round((x1 + x2) / 2)),
    String(Math.round((y1 + y2) / 2)),
  ]);
}

function describeRoom(room) {
  const prefix = room === "group" ? "group" : "chat";
  describe("13 — Composer error modal shadow: " + room, () => {
    const username = uniqueUser(room === "group" ? "errgrp" : "errdm");
    let temp;
    let density;
    let apiLevel;
    let screenSize;
    const remoteFiles = [];

    beforeAll(async () => {
      temp = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-error-modal-e2e-"));
      await launchFreshApp({ deleteData: true });
      await registerWithPin({ username, pin: DEFAULT_PIN });
      const peer = await peerApi.createPeer("errpeer");
      await peerApi.addContact(peer.id, username);

      if (room === "group") {
        await waitAndTap("create-group-button", 20000);
        await waitAndType("create-group-name", "Errors-" + randomUUID().slice(0, 8), 20000);
        await waitAndType("create-group-search", peer.username, 20000);
        await waitAndTap("pick-user-" + peer.username, 30000);
        await sleep(500);
        await waitAndTap("create-group-submit", 20000);
      } else {
        await waitAndTap("chats-add-contact-button", 20000);
        await waitAndType("add-contact-search-input", peer.username, 20000);
        await waitAndTap("add-contact-result-" + peer.username, 30000);
      }
      await waitFor(element(by.id(prefix + "-composer-input"))).toBeVisible().withTimeout(45000);

      const densities = [...adb(["shell", "wm", "density"]).matchAll(/(\d+)/g)].map((m) => Number(m[1]));
      density = densities[densities.length - 1] / 160;
      assert.ok(density > 0, "Could not read Android screen density");
      apiLevel = Number(adb(["shell", "getprop", "ro.build.version.sdk"]).trim());
    }, 240000);

    afterAll(async () => {
      for (const file of remoteFiles) {
        try {
          adb(["shell", "rm", "-f", file.remote]);
          adb(["shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", "file://" + file.remote]);
          adb(["shell", "rmdir", file.directory]);
        } catch {
          // Continue cleaning other files created by this suite.
        }
      }
      if (temp) fs.rmSync(temp, { recursive: true, force: true });
    });

    function makeRejectedVideo() {
      const token = randomUUID().replace(/-/g, "").slice(0, 16);
      const album = "gdot" + token;
      const name = "clip" + token + ".webm";
      const local = path.join(temp, name);
      execFileSync(
        "ffmpeg",
        [
          "-hide_banner", "-loglevel", "error", "-y",
          "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=5",
          "-frames:v", "2", "-an", "-c:v", "libvpx-vp9", local,
        ],
        { stdio: "pipe" },
      );
      const directory = "/sdcard/Movies/" + album;
      const remote = directory + "/" + name;
      adb(["shell", "mkdir", "-p", directory]);
      remoteFiles.push({ directory, remote });
      adb(["push", local, remote]);
      adb(["shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", "file://" + remote]);
      return { album, name };
    }

    async function modalVisible() {
      try {
        await expect(element(by.id(CARD))).toBeVisible();
        return true;
      } catch {
        return false;
      }
    }

    async function triggerError() {
      await waitFor(element(by.id(CARD))).not.toExist().withTimeout(10000);
      await waitFor(element(by.id(prefix + "-composer-input"))).toBeVisible().withTimeout(20000);
      const fixture = makeRejectedVideo();
      await sleep(300);
      const baseline = capture();

      await waitAndTap(prefix + "-composer-attach", 20000);
      await waitAndTap(prefix + "-attach-gallery", 20000);

      let selectedAlbum = false;
      let selectedVideo = false;
      let openedAlbums = false;
      const deadline = Date.now() + 45000;
      while (Date.now() < deadline) {
        if (selectedVideo && await modalVisible()) {
          return { baseline, modal: capture() };
        }
        const nodes = screenNodes();

        if (selectedVideo) {
          if (await modalVisible()) return { baseline, modal: capture() };
          const confirm = nodes.find((n) =>
            (/^(Add|Done|Select|OK)( \(\d+\))?$/i.test(n.text) || /^(Add|Done)$/i.test(n.desc)) &&
            !n.pkg.startsWith("com.gdotchat.app"));
          if (confirm) tapNode(confirm);
          await sleep(150);
          continue;
        }

        const permission = nodes.find((n) =>
          n.id.endsWith(":id/permission_allow_all_button") ||
          n.id.endsWith(":id/permission_allow_button") ||
          n.id.endsWith(":id/permission_allow_foreground_only_button"));
        if (permission) {
          tapNode(permission);
          continue;
        }

        const exact = nodes.find((n) => n.text === fixture.name || n.desc === fixture.name);
        if (exact) {
          selectedVideo = true;
          tapNode(exact);
          continue;
        }

        if (!selectedAlbum) {
          const album = nodes.find((n) => n.text === fixture.album || n.desc.startsWith(fixture.album));
          if (album) {
            tapNode(album);
            selectedAlbum = true;
            continue;
          }
          if (!openedAlbums) {
            const albums = nodes.find((n) =>
              /^(Albums|Collections)$/i.test(n.text) || /^(Albums|Collections)$/i.test(n.desc));
            if (albums) {
              tapNode(albums);
              openedAlbums = true;
              continue;
            }
          }
          const search = nodes.find((n) =>
            n.id.endsWith("option_menu_search") || /^(Search|Search media|Search files)$/i.test(n.desc));
          if (search && nodes.some((n) => n.pkg.includes("documentsui"))) {
            tapNode(search);
            await sleep(300);
            adb(["shell", "input", "text", fixture.name]);
            continue;
          }
        } else {
          const video = nodes.find((n) =>
            /^Video/i.test(n.desc) ||
            n.id.endsWith("/icon_thumbnail") ||
            n.id.endsWith("/icon_thumb")) ||
            nodes.find((n) =>
              !n.pkg.startsWith("com.gdotchat.app") &&
              n.clickable &&
              /\d{1,2}:\d{2}|video/i.test(n.desc));
          if (video) {
            selectedVideo = true;
            tapNode(video);
            continue;
          }
        }
        await sleep(300);
      }
      throw new Error("Rejected video did not show the composer error modal: " + fixture.name);
    }

    async function measure() {
      const backdrop = await attrsOf(BACKDROP);
      const shadow = await attrsOf(SHADOW);
      const card = await attrsOf(CARD);
      for (const [name, attrs] of Object.entries({ backdrop, shadow, card })) {
        assert.ok(attrs.frame, "Missing frame for " + name);
        for (const key of ["x", "y", "width", "height"]) {
          assert.ok(Number.isFinite(attrs.frame[key]), "Invalid " + key + " for " + name);
        }
        assert.ok(attrs.frame.width > 0 && attrs.frame.height > 0);
      }
      for (const key of ["x", "y", "width", "height"]) {
        assert.ok(
          Math.abs(shadow.frame[key] - card.frame[key]) <= 2,
          "Shadow wrapper and card differ in " + key,
        );
      }
      for (const attrs of [shadow, card]) {
        if (attrs.elevation !== undefined) {
          assert.strictEqual(Number(attrs.elevation), 0, "Modal must not use Android elevation");
        }
      }
      return { backdrop: backdrop.frame, card: card.frame };
    }

    function toPixels(frame, backdrop, image) {
      const scale = image.width / backdrop.width;
      return {
        x: frame.x * scale,
        y: frame.y * scale,
        width: frame.width * scale,
        height: frame.height * scale,
      };
    }

    function assertUniformEdges(before, after, geometry) {
      const card = toPixels(geometry.card, geometry.backdrop, after);
      const backdrop = toPixels(geometry.backdrop, geometry.backdrop, after);
      assert.ok(Math.abs(backdrop.x) <= 2 && Math.abs(backdrop.width - after.width) <= 2);
      assert.ok(Math.abs(backdrop.y) <= 2 && Math.abs(backdrop.height - after.height) <= 4,
        "Backdrop should cover the whole screen");

      const left = card.x;
      const top = card.y;
      const right = card.x + card.width;
      const bottom = card.y + card.height;
      assert.ok(
        Math.abs((left + right) / 2 - after.width / 2) <= 2 * density,
        "Card should be horizontally centered",
      );

      // Positive distance is outside the card; negative distance is inside it.
      // The first pixel adjacent to each edge is sampled symmetrically.
      function point(side, fraction, distanceDp) {
        const x = left + card.width * fraction;
        const y = top + card.height * fraction;
        const inside = distanceDp < 0;
        const offset = Math.max(0, Math.round(Math.abs(distanceDp) * density - 0.5));
        switch (side) {
          case "top": return [x, inside ? top + offset : top - 1 - offset];
          case "bottom": return [x, inside ? bottom - 1 - offset : bottom + offset];
          case "left": return [inside ? left + offset : left - 1 - offset, y];
          case "right": return [inside ? right - 1 - offset : right + offset, y];
          default: throw new Error("Unknown side " + side);
        }
      }

      const sides = ["top", "right", "bottom", "left"];
      const fractions = [0.3, 0.4, 0.5, 0.6, 0.7];
      const farDp = Math.min(
        21,
        (left / density) - 2,
        (after.width - right) / density - 2,
      );
      assert.ok(farDp >= 16, "Not enough space around the modal to sample its shadow");

      const edges = {};
      for (const side of sides) {
        const samples = (distances, image = after) =>
          fractions.flatMap((f) => distances.map((d) => image.pixel(...point(side, f, d))));

        const transmission = (distances) =>
          fractions.flatMap((f) => distances.map((d) => {
            const [x, y] = point(side, f, d);
            const base = before.pixel(x, y);
            const shown = after.pixel(x, y);
            return { base: sum(base), shown: sum(shown) };
          }));

        const normalized = (distances) =>
          median(transmission(distances).map(({ base, shown }) => (shown + 12) / (base + 12)));

        edges[side] = {
          inner: medianColor(samples([-2, -3, -4, -5])),
          border: medianColor(samples([-0.5])),
          near: normalized([1, 2, 3]),
          middle: normalized([6, 8]),
          far: normalized([farDp - 1, farDp]),
        };
        edges[side].shading = edges[side].near / edges[side].far;
      }

      const interior = medianColor([
        after.pixel(left + 10 * density, top + 10 * density),
        after.pixel(right - 10 * density, top + 10 * density),
        after.pixel(left + 10 * density, bottom - 10 * density),
        after.pixel(right - 10 * density, bottom - 10 * density),
      ]);

      for (const side of sides) {
        const edge = edges[side];
        assert.ok(
          colorDistance(edge.inner, interior) <= 10,
          side + " inner edge should match the card surface: " + JSON.stringify(edges),
        );
        assert.ok(
          colorDistance(edge.border, edges.left.border) <= 24,
          side + " border differs from the other edges: " + JSON.stringify(edges),
        );
        for (const other of sides) {
          assert.ok(
            Math.abs(edge.shading - edges[other].shading) <= 0.08,
            "Uneven outer shading between " + side + " and " + other + ": " + JSON.stringify(edges),
          );
          assert.ok(
            Math.abs(edge.far - edges[other].far) <= 0.08,
            "Backdrop is not uniform near " + side + " and " + other + ": " + JSON.stringify(edges),
          );
        }
        assert.ok(edge.far <= 1.03, side + " backdrop should dim the underlying chat");
        assert.ok(edge.shading <= 1.04, side + " edge should not have a light glow");
        if (apiLevel < 28) {
          assert.ok(
            Math.abs(edge.shading - 1) <= 0.08,
            "Older Android should use only the border and backdrop",
          );
        }
      }

      if (apiLevel >= 28) {
        const baselineBrightness = median(sides.flatMap((side) =>
          fractions.map((f) => sum(before.pixel(...point(side, f, 2))) / 3)));
        // A very dark background cannot visibly darken further.
        if (baselineBrightness >= 40) {
          const average = sides.reduce((total, side) => total + edges[side].shading, 0) / sides.length;
          assert.ok(average < 0.995, "Expected a soft shadow around the card: " + JSON.stringify(edges));
        }
      }
    }

    async function showAndCapture() {
      // The modal expires after 4.5 seconds. Retry only if it disappeared before capture.
      for (let attempt = 0; attempt < 3; attempt++) {
        const shots = await triggerError();
        let geometry;
        try {
          geometry = await measure();
          await expect(element(by.id(BACKDROP))).toBeVisible();
          await expect(element(by.text(REFUSAL))).toBeVisible();
        } catch (error) {
          if (!(await modalVisible()) && attempt < 2) continue;
          throw error;
        }
        return { ...shots, geometry };
      }
      throw new Error("Could not capture the composer error modal");
    }

    async function assertClosed() {
      for (const id of [CARD, SHADOW, BACKDROP]) {
        await waitFor(element(by.id(id))).not.toExist().withTimeout(10000);
      }
      await expect(element(by.text(REFUSAL))).not.toExist();
      await expect(element(by.id(prefix + "-composer-input"))).toBeVisible();
    }

    it("shows a uniform modal for a rejected video and dismisses when the card is tapped", async () => {
      const shots = await showAndCapture();
      const before = decode(shots.baseline);
      const after = decode(shots.modal);
      screenSize = { width: after.width, height: after.height };
      assert.strictEqual(before.width, after.width);
      assert.strictEqual(before.height, after.height);
      assertUniformEdges(before, after, shots.geometry);

      if (await modalVisible()) {
        await element(by.id(CARD)).tap();
      } else {
        // Decoding can outlast the modal; reopen it to exercise the actual card tap.
        await showAndCapture();
        await element(by.id(CARD)).tap();
      }
      await assertClosed();
    }, 180000);

    it("dismisses when the backdrop is tapped", async () => {
      await triggerError();
      const geometry = await measure();
      assert.ok(geometry.card.y > geometry.backdrop.y);
      if (screenSize) {
        const backdrop = toPixels(geometry.backdrop, geometry.backdrop, screenSize);
        const card = toPixels(geometry.card, geometry.backdrop, screenSize);
        const x = Math.round(backdrop.x + backdrop.width / 2);
        const y = Math.round((backdrop.y + card.y) / 2);
        adb(["shell", "input", "tap", String(x), String(y)]);
      } else {
        // Detox tap coordinates are relative to the element.
        await element(by.id(BACKDROP)).tapAtPoint({
          x: 8,
          y: Math.max(8, (geometry.card.y - geometry.backdrop.y) / 2 / density),
        });
      }
      await assertClosed();
    }, 180000);

    it("dismisses with the Android back button and stays in the chat", async () => {
      await triggerError();
      await expect(element(by.id(CARD))).toBeVisible();
      adb(["shell", "input", "keyevent", "4"]);
      await assertClosed();
    }, 180000);

    it("dismisses automatically after its timeout", async () => {
      await triggerError();
      await expect(element(by.id(CARD))).toBeVisible();
      await waitFor(element(by.id(CARD))).not.toExist().withTimeout(8000);
      await assertClosed();
    }, 180000);
  });
}

describeRoom("1:1");
describeRoom("group");
