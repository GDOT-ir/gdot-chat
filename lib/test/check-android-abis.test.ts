import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts/check-android-abis.mjs");

/**
 * Build a minimal valid uncompressed ZIP buffer containing the given entry filenames.
 * Used to synthesize isolated .aar fixtures without external zip tools.
 */
function buildMinimalZip(entryNames: string[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const name of entryNames) {
    const nameBuf = Buffer.from(name, "utf8");
    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header sig
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(localHeader, 30);
    localParts.push(localHeader);

    const cdHeader = Buffer.alloc(46 + nameBuf.length);
    cdHeader.writeUInt32LE(0x02014b50, 0); // central dir sig
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(cdHeader, 46);
    cdParts.push(cdHeader);

    offset += localHeader.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entryNames.length, 8);
  eocd.writeUInt16LE(entryNames.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeTempFixture(opts: {
  pluginAbis: string[];
  gradlePropsAbis: string[];
  aarAbis: string[];
}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-abi-check-"));
  fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
  fs.mkdirSync(path.join(dir, "android"), { recursive: true });
  fs.mkdirSync(path.join(dir, "modules/gdot-libsignal/android/vendor-m2"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "plugins/with-gdot-release-hardening.js"),
    `export const TARGET_RELEASE_ABIS = ${JSON.stringify(opts.pluginAbis)};
export const ABI_BLOCK = "splits { abi { include(${opts.pluginAbis.join(",")}); universalApk true } }";
`,
    "utf8",
  );

  fs.writeFileSync(
    path.join(dir, "android/gradle.properties"),
    `reactNativeArchitectures=${opts.gradlePropsAbis.join(",")}
`,
    "utf8",
  );

  const zipBuf = buildMinimalZip([
    "AndroidManifest.xml",
    ...opts.aarAbis.map((abi) => `jni/${abi}/libsignal_jni.so`),
  ]);
  fs.writeFileSync(
    path.join(dir, "modules/gdot-libsignal/android/vendor-m2/libsignal-android-test.aar"),
    zipBuf,
  );

  return dir;
}

describe("scripts/check-android-abis.mjs (PERF-08)", () => {
  it("passes when plugin, gradle.properties, and AAR all support all 4 target ABIs", () => {
    const all4 = ["arm64-v8a", "armeabi-v7a", "x86_64", "x86"];
    const dir = makeTempFixture({
      pluginAbis: all4,
      gradlePropsAbis: all4,
      aarAbis: all4,
    });
    try {
      const out = execFileSync(
        process.execPath,
        [SCRIPT_PATH, `--root=${dir}`, `--gradle-cache=${path.join(dir, "no-cache")}`],
        { encoding: "utf8" },
      );
      expect(out).toContain("PASS");
      expect(out).toContain("OK: All 3 checked dependencies support [arm64-v8a, armeabi-v7a, x86_64, x86].");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails with non-zero exit code and names the missing ABI when an AAR drops an ABI", () => {
    const all4 = ["arm64-v8a", "armeabi-v7a", "x86_64", "x86"];
    const dir = makeTempFixture({
      pluginAbis: all4,
      gradlePropsAbis: all4,
      aarAbis: ["arm64-v8a", "armeabi-v7a", "x86_64"], // missing x86
    });
    try {
      let exitCode = 0;
      let combined = "";
      try {
        execFileSync(
          process.execPath,
          [SCRIPT_PATH, `--root=${dir}`, `--gradle-cache=${path.join(dir, "no-cache")}`],
          { encoding: "utf8", stdio: "pipe" },
        );
      } catch (err: unknown) {
        const e = err as { status?: number; stdout?: string; stderr?: string };
        exitCode = e.status ?? 1;
        combined = `${e.stdout ?? ""}
${e.stderr ?? ""}`;
      }
      expect(exitCode).toBe(1);
      expect(combined).toContain("FAIL");
      expect(combined).toContain("[missing: x86]");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
