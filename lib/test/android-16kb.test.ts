import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const SCRIPT = path.join(REPO_ROOT, "scripts/check-android-16kb.mjs");
const ABIS = ["arm64-v8a", "armeabi-v7a", "x86", "x86_64"];

type Segment = { type: number; flags: number; vaddr: number; memsz: number; align: number };

function elf(bits: 32 | 64, segments: Segment[]): Buffer {
  const is64 = bits === 64;
  const ehsize = is64 ? 64 : 52;
  const phentsize = is64 ? 56 : 32;
  const buf = Buffer.alloc(ehsize + segments.length * phentsize);
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = is64 ? 2 : 1;
  buf[5] = 1;
  buf[6] = 1;
  if (is64) {
    buf.writeBigUInt64LE(BigInt(ehsize), 32);
    buf.writeUInt16LE(ehsize, 52);
    buf.writeUInt16LE(phentsize, 54);
    buf.writeUInt16LE(segments.length, 56);
  } else {
    buf.writeUInt32LE(ehsize, 28);
    buf.writeUInt16LE(ehsize, 40);
    buf.writeUInt16LE(phentsize, 42);
    buf.writeUInt16LE(segments.length, 44);
  }
  segments.forEach((seg, i) => {
    const p = ehsize + i * phentsize;
    if (is64) {
      buf.writeUInt32LE(seg.type, p);
      buf.writeUInt32LE(seg.flags, p + 4);
      buf.writeBigUInt64LE(BigInt(seg.vaddr), p + 16);
      buf.writeBigUInt64LE(BigInt(seg.memsz), p + 40);
      buf.writeBigUInt64LE(BigInt(seg.align), p + 48);
    } else {
      buf.writeUInt32LE(seg.type, p);
      buf.writeUInt32LE(seg.vaddr, p + 8);
      buf.writeUInt32LE(seg.memsz, p + 20);
      buf.writeUInt32LE(seg.flags, p + 24);
      buf.writeUInt32LE(seg.align, p + 28);
    }
  });
  return buf;
}

const load = (align: number, vaddr = 0, memsz = 0x1000, flags = 5): Segment => ({
  type: 1,
  flags,
  vaddr,
  memsz,
  align,
});

function storedZip(entries: { name: string; data: Buffer; padTo?: number }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    let extra = Buffer.alloc(0);
    if (entry.padTo) {
      const base = offset + 30 + name.length;
      const pad = (entry.padTo - (base % entry.padTo)) % entry.padTo;
      if (pad > 0) {
        extra = Buffer.alloc(Math.max(pad, 4));
        extra.writeUInt16LE(0xffff, 0);
        extra.writeUInt16LE(extra.length - 4, 2);
      }
    }
    const local = Buffer.alloc(30 + name.length + extra.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(extra.length, 28);
    name.copy(local, 30);
    extra.copy(local, 30 + name.length);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    locals.push(local, entry.data);
    centrals.push(central);
    offset += local.length + entry.data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-16kb-"));
  for (const abi of ABIS) {
    const dir = path.join(root, "modules/gdot-pir/android/src/main/jniLibs", abi);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "libgdot_pir_ffi.so"), elf(abi === "arm64-v8a" || abi === "x86_64" ? 64 : 32, [load(0x4000)]));
  }
  return root;
}

function run(args: string[]): { status: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
    return { status: 0, output };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, output: String(e.stdout ?? "") + String(e.stderr ?? "") };
  }
}

describe("scripts/check-android-16kb.mjs", () => {
  it("passes when the four PIR libraries are 16 KB aligned, including 32-bit", () => {
    const root = makeRoot();
    try {
      const result = run(["--root", root]);
      expect(result.status).toBe(0);
      expect(result.output).toContain("passed");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails when a 32-bit PIR library is only 4 KB aligned", () => {
    const root = makeRoot();
    try {
      fs.writeFileSync(
        path.join(root, "modules/gdot-pir/android/src/main/jniLibs/armeabi-v7a/libgdot_pir_ffi.so"),
        elf(32, [load(0x1000)]),
      );
      const result = run(["--root", root]);
      expect(result.status).toBe(1);
      expect(result.output).toContain("armeabi-v7a");
      expect(result.output).toContain("0x1000");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails when a 64-bit library is only 4 KB aligned", () => {
    const root = makeRoot();
    try {
      const dir = path.join(root, "modules/other/android/src/main/jniLibs/arm64-v8a");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "libother.so"), elf(64, [load(0x1000)]));
      const result = run(["--root", root]);
      expect(result.status).toBe(1);
      expect(result.output).toContain("libother.so");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores an unrelated 32-bit library that is 4 KB aligned", () => {
    const root = makeRoot();
    try {
      const dir = path.join(root, "modules/other/android/src/main/jniLibs/x86");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "libvendor.so"), elf(32, [load(0x1000)]));
      const result = run(["--root", root]);
      expect(result.status).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails when a required PIR library is missing", () => {
    const root = makeRoot();
    try {
      fs.rmSync(path.join(root, "modules/gdot-pir/android/src/main/jniLibs/x86_64/libgdot_pir_ffi.so"));
      const result = run(["--root", root]);
      expect(result.status).toBe(1);
      expect(result.output).toContain("missing");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails when a library is not a valid ELF file", () => {
    const root = makeRoot();
    try {
      fs.writeFileSync(
        path.join(root, "modules/gdot-pir/android/src/main/jniLibs/arm64-v8a/libgdot_pir_ffi.so"),
        Buffer.from("not elf"),
      );
      const result = run(["--root", root]);
      expect(result.status).toBe(1);
      expect(result.output).toContain("not an ELF file");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails when RELRO ends unaligned and writable data follows it", () => {
    const root = makeRoot();
    try {
      const bad = elf(64, [
        load(0x4000, 0, 0x3000, 6),
        { type: 0x6474e552, flags: 4, vaddr: 0, memsz: 0x100, align: 1 },
      ]);
      fs.writeFileSync(path.join(root, "modules/gdot-pir/android/src/main/jniLibs/arm64-v8a/libgdot_pir_ffi.so"), bad);
      const result = run(["--root", root]);
      expect(result.status).toBe(1);
      expect(result.output).toContain("GNU_RELRO");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("checks libraries inside an APK and its zip alignment", () => {
    const root = makeRoot();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-16kb-apk-"));
    try {
      const good = path.join(dir, "good.apk");
      fs.writeFileSync(
        good,
        storedZip([
          { name: "lib/arm64-v8a/libgdot_pir_jni.so", data: elf(64, [load(0x4000)]), padTo: 16384 },
          { name: "lib/armeabi-v7a/libgdot_pir_jni.so", data: elf(32, [load(0x4000)]), padTo: 16384 },
        ]),
      );
      expect(run(["--root", root, "--apk", good]).status).toBe(0);

      const badAlign = path.join(dir, "bad-align.apk");
      fs.writeFileSync(
        badAlign,
        storedZip([{ name: "lib/x86/libgdot_pir_jni.so", data: elf(32, [load(0x1000)]), padTo: 16384 }]),
      );
      const bad = run(["--root", root, "--apk", badAlign]);
      expect(bad.status).toBe(1);
      expect(bad.output).toContain("libgdot_pir_jni.so");

      const badZip = path.join(dir, "bad-zip.apk");
      fs.writeFileSync(
        badZip,
        storedZip([{ name: "lib/arm64-v8a/libok.so", data: elf(64, [load(0x4000)]) }]),
      );
      const zip = run(["--root", root, "--apk", badZip]);
      expect(zip.status).toBe(1);
      expect(zip.output).toContain("not 16 KB aligned");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks libraries inside an AAB", () => {
    const root = makeRoot();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-16kb-aab-"));
    try {
      const aab = path.join(dir, "app.aab");
      fs.writeFileSync(
        aab,
        storedZip([{ name: "base/lib/arm64-v8a/libgdot_pir_ffi.so", data: elf(64, [load(0x4000)]) }]),
      );
      expect(run(["--root", root, "--aab", aab]).status).toBe(0);

      const bad = path.join(dir, "bad.aab");
      fs.writeFileSync(
        bad,
        storedZip([{ name: "base/lib/x86_64/libgdot_pir_jni.so", data: elf(64, [load(0x1000)]) }]),
      );
      const result = run(["--root", root, "--aab", bad]);
      expect(result.status).toBe(1);
      expect(result.output).toContain("0x1000");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PIR Android 16 KB build settings", () => {
  it("sets Android-only 16 KB linker flags in the root Cargo config", () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, ".cargo/config.toml"), "utf8");
    expect(text).toContain('cfg(target_os = "android")');
    expect(text).toContain("max-page-size=16384");
    expect(text).toContain("common-page-size=16384");
  });

  it("builds all four Android ABIs and checks them before replacing jniLibs", () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, "modules/gdot-pir/android/build-android.sh"), "utf8");
    for (const target of [
      "aarch64-linux-android",
      "armv7-linux-androideabi",
      "i686-linux-android",
      "x86_64-linux-android",
    ]) {
      expect(text).toContain(target);
    }
    expect(text).toContain("--locked");
    expect(text).toContain("27.1.12297006");
    expect(text).toContain("android26-clang");
    const checkAt = text.indexOf("check_alignment");
    const copyAt = text.indexOf("Replacing jniLibs binaries");
    expect(checkAt).toBeGreaterThan(-1);
    expect(copyAt).toBeGreaterThan(checkAt);
  });

  it("links the JNI library for 16 KB pages and still links the FFI library by name", () => {
    const cmake = fs.readFileSync(path.join(REPO_ROOT, "modules/gdot-pir/android/src/main/cpp/CMakeLists.txt"), "utf8");
    expect(cmake).toContain("target_link_libraries(gdot_pir_jni gdot_pir_ffi)");
    expect(cmake).toContain("max-page-size=16384");
    expect(cmake).toContain("common-page-size=16384");
    const gradle = fs.readFileSync(path.join(REPO_ROOT, "modules/gdot-pir/android/build.gradle"), "utf8");
    expect(gradle).toContain("ANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON");
  });

  it("fails E2E when the 16 KB compatibility dialog appears instead of dismissing it", () => {
    const helpers = fs.readFileSync(path.join(REPO_ROOT, "e2e/harness/helpers.cjs"), "utf8");
    expect(helpers).toContain("PageSizeMismatchDialog");
    expect(helpers).not.toContain("Dismissing Android compatibility dialog");
  });
});
