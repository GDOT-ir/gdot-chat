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
  pickGalleryFixture,
  cleanupStaleGalleryFixtures,
} = require("./harness/helpers.cjs");

const REFUSAL = "Could not remove location and device info — not sent.";

function ffmpeg(args) {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "pipe" });
}

function timestamps(buffer) {
  const out = [];
  const containers = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf"]);
  function walk(start, end) {
    let p = start;
    while (p + 8 <= end) {
      const short = buffer.readUInt32BE(p);
      const type = buffer.toString("latin1", p + 4, p + 8);
      const header = short === 1 ? 16 : 8;
      const size = short === 1 ? Number(buffer.readBigUInt64BE(p + 8)) : short;
      assert.ok(size >= header && p + size <= end, "Received video has an invalid MP4 box");
      if (["mvhd", "tkhd", "mdhd"].includes(type)) {
        const version = buffer[p + header];
        const at = p + header + 4;
        if (version === 1) out.push(Number(buffer.readBigUInt64BE(at)), Number(buffer.readBigUInt64BE(at + 8)));
        else out.push(buffer.readUInt32BE(at), buffer.readUInt32BE(at + 4));
      }
      if (containers.has(type)) walk(p + header, p + size);
      p += size;
    }
    assert.strictEqual(p, end);
  }
  walk(0, buffer.length);
  return out;
}

function describeRoom(room) {
  const prefix = room === "group" ? "group" : "chat";
  describe("12 — Video metadata removal: " + room, () => {
    const username = uniqueUser(room === "group" ? "vidgrp" : "viddm");
    let peer;
    let conversationId;
    let temp;
    const deviceFiles = [];
    const receivedIds = new Set();

    function makeFixture(
      kind = "mp4", faststart = false) {
      cleanupStaleGalleryFixtures();
      const token = randomUUID().replace(/-/g, "").slice(0, 16);
      const album = "gdot" + token;
      const name = "clip" + token + (kind === "webm" ? ".webm" : ".mp4");
      const local = path.join(temp, name);
      const markers = [
        "+35.6892+051.3890/" + token,
        "PrivateDevice-" + token,
        "2023-04-05T06:07:08.000000Z",
      ];
      const input = ["-f", "lavfi", "-i", "color=c=blue:s=64x64:r=5", "-frames:v", "3", "-an"];
      if (kind === "webm") {
        ffmpeg([...input, "-c:v", "libvpx-vp9", local]);
      } else {
        const args = [
          ...input, "-c:v", "libx264", "-pix_fmt", "yuv420p",
          "-metadata", "location=" + markers[0],
          "-metadata", "title=" + markers[1],
          "-metadata", "creation_time=" + markers[2],
          "-movflags", kind === "fragmented" ? "frag_keyframe+empty_moov" : faststart ? "+faststart" : "+use_metadata_tags",
          "-f", "mp4", local,
        ];
        ffmpeg(args);
        // Add explicit container metadata in addition to the encoder's own tags.
        const metadata = Buffer.from("<x:xmpmeta>" + markers.join(" ") + "</x:xmpmeta>", "utf8");
        const header = Buffer.alloc(24);
        header.writeUInt32BE(header.length + metadata.length, 0);
        header.write("uuid", 4, "latin1");
        header.fill(7, 8, 24);
        fs.appendFileSync(local, Buffer.concat([header, metadata]));

        if (kind === "truncated") {
          const b = fs.readFileSync(local);
          fs.writeFileSync(local, b.subarray(0, b.length - header.length - metadata.length - 40));
        }
      }
      if (kind === "mp4") {
        const b = fs.readFileSync(local);
        for (const marker of markers.slice(0, 2)) {
          assert.ok(b.includes(Buffer.from(marker)), "Source video must contain private metadata: " + marker);
        }
        assert.ok(timestamps(b).some((v) => v !== 0), "Source video must contain creation timestamps");
      }
      const remoteDir = "/sdcard/Movies/" + album;
      const remote = remoteDir + "/" + name;
      adb(["shell", "mkdir", "-p", remoteDir]);
      deviceFiles.push({ remoteDir, remote });
      adb(["push", local, remote]);
      adb(["shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", "file://" + remote]);
      return { local, name, album, markers, remote };
    }

    async function pickFromGallery(fixture, isDone) {
      await waitAndTap(prefix + "-composer-attach", 20000);
      await waitAndTap(prefix + "-attach-gallery", 20000);
      await pickGalleryFixture(fixture, {
        isDone: isDone ?? (async () => {
          try {
            await expect(element(by.id(prefix + "-composer-input"))).toBeVisible();
            return true;
          } catch {
            return false;
          }
        }),
      });
    }

    async function waitForReceived(count, timeout = 90000) {
      const deadline = Date.now() + timeout;
      let lastError;
      while (Date.now() < deadline) {
        try {
          const result = await peerApi.receivedMedia(peer.id);
          if (result.media.length >= count) return result.media;
        } catch (e) {
          lastError = e;
        }
        await sleep(1500);
      }
      throw new Error("Peer did not receive " + count + " video(s)" + (lastError ? ": " + lastError.message : ""));
    }

    async function assertNoAdditionalMedia() {
      for (let i = 0; i < 3; i++) {
        await sleep(1200);
        const { media } = await peerApi.receivedMedia(peer.id);
        assert.deepStrictEqual(Array.from(media.map((m) => m.attachmentId)).sort(), [...receivedIds].sort());
      }
    }

    async function sendAndVerify(faststart) {
      const fixture = makeFixture("mp4", faststart);
      await pickFromGallery(fixture);
      const media = await waitForReceived(receivedIds.size + 1);
      assert.strictEqual(media.length, receivedIds.size + 1);
      const received = media.find((m) => !receivedIds.has(m.attachmentId));
      assert.ok(received);
      assert.strictEqual(received.kind, "video");
      assert.strictEqual(received.mimeType, "video/mp4");
      if (room === "group") assert.strictEqual(received.conversationId, conversationId);
      assert.strictEqual(received.audit.length, 0, "Received video failed the metadata audit: " + JSON.stringify(received.audit));

      const bytes = Buffer.from(received.base64, "base64");
      assert.ok(bytes.length > 0);
      for (const marker of fixture.markers) {
        assert.strictEqual(bytes.includes(Buffer.from(marker)), false, "Received video still contains private metadata");
      }
      assert.ok(timestamps(bytes).every((v) => v === 0), "Received video still contains creation timestamps");

      const receivedPath = path.join(temp, "received-" + randomUUID() + ".mp4");
      fs.writeFileSync(receivedPath, bytes);
      const probe = JSON.parse(execFileSync("ffprobe", [
        "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height", "-of", "json", receivedPath,
      ], { encoding: "utf8" }));
      assert.strictEqual(probe.streams[0].codec_name, "h264");
      execFileSync("ffmpeg", ["-v", "error", "-i", receivedPath, "-f", "null", "-"], { stdio: "pipe" });

      receivedIds.add(received.attachmentId);
      await expect(element(by.text(REFUSAL))).not.toBeVisible();
    }

    async function refuse(kind) {
      const fixture = makeFixture(kind);
      // The refusal modal covers the composer and closes itself after about 4.5 s, so treat it as
      // the end of the picker step and check it straight away.
      await pickFromGallery(fixture, async () => {
        try {
          await expect(element(by.text(REFUSAL))).toBeVisible();
          return true;
        } catch {
          return false;
        }
      });
      await waitFor(element(by.text(REFUSAL))).toBeVisible().withTimeout(30000);
      await assertNoAdditionalMedia();
      await waitFor(element(by.id(prefix + "-composer-attach"))).toBeVisible().withTimeout(15000);
    }

    beforeAll(async () => {
      temp = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-video-e2e-"));
      await launchFreshApp({ deleteData: true });
      await registerWithPin({ username, pin: DEFAULT_PIN });
      peer = await peerApi.createPeer(room === "group" ? "vidgrouppeer" : "vidpeer", { media: true });
      const contact = await peerApi.addContact(peer.id, username);
      conversationId = contact.conversationId;

      if (room === "group") {
        const title = "VideoGroup-" + randomUUID().slice(0, 8);
        await waitAndTap("create-group-button", 20000);
        await waitAndType("create-group-name", title, 20000);
        await waitAndType("create-group-search", peer.username, 20000);
        await waitAndTap("pick-user-" + peer.username, 30000);
        await sleep(500);
        await waitAndTap("create-group-submit", 20000);
        await waitFor(element(by.id("group-composer-input"))).toBeVisible().withTimeout(45000);

        const deadline = Date.now() + 60000;
        let found;
        while (Date.now() < deadline && !found) {
          const { groups } = await peerApi.mediaGroups(peer.id);
          found = groups.find((g) => g.title === title);
          if (!found && groups.length === 1) found = groups[0];
          if (!found) await sleep(1500);
        }
        assert.ok(found, "Peer did not receive the new group");
        conversationId = found.id;
      } else {
        await waitAndTap("chats-add-contact-button", 20000);
        await waitAndType("add-contact-search-input", peer.username, 20000);
        await waitAndTap("add-contact-result-" + peer.username, 30000);
        await waitFor(element(by.id("chat-composer-input"))).toBeVisible().withTimeout(30000);
      }
      const initial = await peerApi.receivedMedia(peer.id);
      // Compare lengths: deepStrictEqual treats arrays from another JS realm (fetch results) as different.
      assert.ok(Array.isArray(initial.media), "received-media did not return a list");
      assert.strictEqual(initial.media.length, 0, "Peer already had received media before the test");
    }, 240000);

    afterAll(async () => {
      for (const file of deviceFiles) {
        try {
          adb(["shell", "rm", "-f", file.remote]);
          adb(["shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", "file://" + file.remote]);
          adb(["shell", "rmdir", file.remoteDir]);
        } catch {
          // Continue cleaning other files created by this suite.
        }
      }
      if (temp) fs.rmSync(temp, { recursive: true, force: true });
    });

    it("sends a video and the peer receives it without private metadata", async () => {
      await sendAndVerify(room === "group");
    }, 180000);

    it("sends another video with the opposite MP4 layout", async () => {
      await sendAndVerify(room !== "group");
    }, 180000);

    it("refuses an unsupported WebM video", async () => {
      await refuse("webm");
    }, 180000);

    it("refuses a fragmented MP4", async () => {
      await refuse("fragmented");
    }, 180000);

    it("refuses a truncated MP4", async () => {
      await refuse("truncated");
    }, 180000);

  });
}

describeRoom("1:1");
describeRoom("group");
