/** Guards for the shared C Argon2id used by the native vaults. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { bytesToHex } from "@/lib/db/sql-utils";

import { deriveArgon2idNoble, PIN_ARGON2, PIN_ARGON2_FLOOR, PIN_ARGON2_MAX } from "./pin-argon2";

const MOD = path.resolve(process.cwd(), "modules/gdot-hardware-keys");
const KT = "android/src/main/java/expo/modules/gdothardwarekeys";
const src = (p: string) => fs.readFileSync(path.join(MOD, p), "utf8");
const hasCc = (() => { try { execFileSync("cc", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();

describe("native C Argon2id", () => {
  it("is the only Argon2id path in both vaults and is wired into both builds", () => {
    for (const vault of [src(`${KT}/GdotNativeKeyVault.kt`), src("ios/GdotNativeKeyVault.swift")]) {
      expect(vault).toMatch(/[^e]CArgon2id\.derive\(/);
      expect(vault).not.toContain("NativeArgon2id.derive");
    }
    expect(src("android/build.gradle")).toContain("reactNativeArchitectures");
    expect(src("android/src/main/cpp/CMakeLists.txt")).toContain("gdot_argon2id.c");
    expect(src("ios/GdotArgon2idC.c")).toContain("../common/gdot_argon2id.c");
    expect(src("ios/GdotHardwareKeys.podspec")).toContain("GdotArgon2idC.h");
    expect(src("common/gdot_argon2id.c")).toMatch(/gdot_secure_zero\(mem, mem_bytes\);\s*free\(mem\);/);
  });

  it("keeps the vault KDF bounds identical to TypeScript", () => {
    const kt = src(`${KT}/GdotNativeKeyVault.kt`);
    const swift = src("ios/GdotNativeKeyVault.swift");
    expect(kt).toContain(`ARGON2_DEFAULT_M = ${PIN_ARGON2.m / 1024} * 1024`);
    expect(kt).toContain(`ARGON2_FLOOR_M = ${PIN_ARGON2_FLOOR.m / 1024} * 1024`);
    expect(kt).toContain(`ARGON2_MAX_M = ${PIN_ARGON2_MAX.m / 1024} * 1024`);
    expect(kt).toContain(`ARGON2_DEFAULT_T = ${PIN_ARGON2.t}\n`);
    expect(kt).toContain(`ARGON2_MAX_T = ${PIN_ARGON2_MAX.t}\n`);
    expect(kt).toContain(`ARGON2_DEFAULT_P = ${PIN_ARGON2.p}\n`);
    expect(kt).toContain(`ARGON2_MAX_P = ${PIN_ARGON2_MAX.p}\n`);
    expect(swift).toContain(`argon2DefaultM = ${PIN_ARGON2.m / 1024} * 1024`);
    expect(swift).toContain(`argon2FloorM = ${PIN_ARGON2_FLOOR.m / 1024} * 1024`);
    expect(swift).toContain(`argon2MaxM = ${PIN_ARGON2_MAX.m / 1024} * 1024`);
    expect(swift).toContain(`argon2DefaultT = ${PIN_ARGON2.t}\n`);
    expect(swift).toContain(`argon2MaxT = ${PIN_ARGON2_MAX.t}\n`);
    expect(swift).toContain(`argon2DefaultP = ${PIN_ARGON2.p}\n`);
    expect(swift).toContain(`argon2MaxP = ${PIN_ARGON2_MAX.p}\n`);
  });

  it("the shared 32 MiB and 64 MiB vectors match @noble/hashes", () => {
    const pin = new TextEncoder().encode("12345678");
    const salt = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    for (const params of [PIN_ARGON2_FLOOR, PIN_ARGON2]) {
      const hex = bytesToHex(deriveArgon2idNoble(pin, salt, params));
      expect(src("common-test/gdot_argon2id_test.c")).toContain(hex);
      expect(src("android/src/test/java/expo/modules/gdothardwarekeys/CArgon2idTest.kt")).toContain(hex);
      expect(src("ios-smoke/main.swift")).toContain(hex);
    }
  }, 60_000);

  it.skipIf(!hasCc)("passes the C harness (RFC 9106, vectors, zeroization)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-argon2-"));
    try {
      const bin = path.join(dir, "harness");
      execFileSync("cc", ["-std=c99", "-O2", "-o", bin, path.join(MOD, "common-test/gdot_argon2id_test.c")]);
      expect(execFileSync(bin, { encoding: "utf8" })).toContain("ALL OK");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
