#!/usr/bin/env node
/**
 * Check that Android native libraries are linked for 16 KB memory pages.
 *
 * Always checks .so files under modules/** /jniLibs and android/** /jniLibs
 * (build/ directories are skipped). Requires the four committed
 * libgdot_pir_ffi.so files to exist.
 *
 * Rules:
 *   - Every 64-bit library (arm64-v8a, x86_64) must have every LOAD segment
 *     aligned to at least 16384 bytes.
 *   - libgdot_pir_ffi.so and libgdot_pir_jni.so must meet that on all 4 ABIs,
 *     including the 32-bit ABIs (armeabi-v7a, x86).
 *   - Other 32-bit libraries are not required to be 16 KB aligned.
 *   - For checked libraries, GNU_RELRO must be safe on 16 KB pages: either there
 *     is no RELRO, its end is 16 KB aligned, or it fills the rest of its LOAD
 *     segment so no writable data shares that page.
 *
 * Optional:
 *   --apk <file>   Also check libraries inside an APK, and require uncompressed
 *                  .so entries to start on a 16 KB boundary.
 *   --aab <file>   Also check libraries inside an Android App Bundle.
 *   --root <dir>   Repository root (default: parent of this script's directory).
 *
 * No npm dependencies. Reads ELF headers and ZIP directories directly.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PAGE = 16384;
const PT_LOAD = 1;
const PT_GNU_RELRO = 0x6474e552;
const PIR_NAMES = new Set(["libgdot_pir_ffi.so", "libgdot_pir_jni.so"]);
const ABIS = ["arm64-v8a", "armeabi-v7a", "x86", "x86_64"];
const SIXTY_FOUR = new Set(["arm64-v8a", "x86_64"]);

export function parseElf(buf) {
  if (buf.length < 64 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
    throw new Error("not an ELF file");
  }
  const cls = buf[4];
  const data = buf[5];
  if (cls !== 1 && cls !== 2) throw new Error("unknown ELF class " + cls);
  if (data !== 1 && data !== 2) throw new Error("unknown ELF endianness " + data);
  const le = data === 1;
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const u64 = (o) => {
    const v = le ? buf.readBigUInt64LE(o) : buf.readBigUInt64BE(o);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("ELF value too large");
    return Number(v);
  };
  const is64 = cls === 2;
  const phoff = is64 ? u64(32) : u32(28);
  const phentsize = u16(is64 ? 54 : 42);
  const phnum = u16(is64 ? 56 : 44);
  const minEnt = is64 ? 56 : 32;
  if (phnum === 0 || phentsize < minEnt) throw new Error("ELF has no program headers");
  if (phoff + phnum * phentsize > buf.length) throw new Error("ELF program headers are truncated");
  const headers = [];
  for (let i = 0; i < phnum; i++) {
    const p = phoff + i * phentsize;
    if (is64) {
      headers.push({
        type: u32(p),
        flags: u32(p + 4),
        offset: u64(p + 8),
        vaddr: u64(p + 16),
        filesz: u64(p + 32),
        memsz: u64(p + 40),
        align: u64(p + 48),
      });
    } else {
      headers.push({
        type: u32(p),
        offset: u32(p + 4),
        vaddr: u32(p + 8),
        filesz: u32(p + 16),
        memsz: u32(p + 20),
        flags: u32(p + 24),
        align: u32(p + 28),
      });
    }
  }
  return { bits: is64 ? 64 : 32, headers };
}

function relroProblems(headers) {
  const problems = [];
  const loads = headers.filter((h) => h.type === PT_LOAD);
  for (const relro of headers.filter((h) => h.type === PT_GNU_RELRO)) {
    const end = relro.vaddr + relro.memsz;
    if (end % PAGE === 0) continue;
    const owner = loads.find((l) => relro.vaddr >= l.vaddr && relro.vaddr < l.vaddr + l.memsz);
    if (!owner) continue;
    const pageEnd = Math.ceil(end / PAGE) * PAGE;
    const sharesPage = loads.some((load) => {
      if ((load.flags & 2) === 0) return false;
      const loadEnd = load.vaddr + load.memsz;
      const overlapStart = Math.max(end, load.vaddr);
      const overlapEnd = Math.min(pageEnd, loadEnd);
      return overlapStart < overlapEnd;
    });
    if (!sharesPage) continue;
    problems.push(
      "GNU_RELRO ends at 0x" + end.toString(16) + ", which is not 16 KB aligned, and writable data shares that 16 KB page",
    );
  }
  return problems;
}

export function checkElf(buf, { abi, name }) {
  const problems = [];
  let parsed;
  try {
    parsed = parseElf(buf);
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }
  const loads = parsed.headers.filter((h) => h.type === PT_LOAD);
  if (loads.length === 0) return ["no LOAD segments"];
  const isPir = PIR_NAMES.has(name);
  const is64 = abi ? SIXTY_FOUR.has(abi) : parsed.bits === 64;
  const mustAlign = is64 || isPir;
  if (!mustAlign) return [];
  for (const load of loads) {
    if (load.align < PAGE) {
      problems.push("LOAD segment alignment 0x" + load.align.toString(16) + " is below 16 KB (0x4000)");
    }
  }
  problems.push(...relroProblems(parsed.headers));
  return problems;
}

function abiFromPath(filePath) {
  const parts = filePath.split(/[\\/]/);
  for (let i = parts.length - 2; i >= 0; i--) {
    if (ABIS.includes(parts[i])) return parts[i];
  }
  return null;
}

function walkSo(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "build" || entry.name === ".cxx" || entry.name === "node_modules") continue;
      walkSo(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".so")) {
      out.push(full);
    }
  }
}

function findJniLibsDirs(root) {
  const found = [];
  const visit = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "build" || entry.name === ".cxx" || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.name === "jniLibs") found.push(full);
      else visit(full);
    }
  };
  visit(path.join(root, "modules"));
  visit(path.join(root, "android"));
  return found;
}

function readZip(buf, label) {
  if (buf.length < 22) throw new Error(label + " is too small to be a ZIP archive");
  let eocd = -1;
  const min = Math.max(0, buf.length - (65535 + 22));
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error(label + ": ZIP end record not found");
  let count = buf.readUInt16LE(eocd + 10);
  let cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) {
    const locator = eocd - 20;
    if (locator < 0 || buf.readUInt32LE(locator) !== 0x07064b50) {
      throw new Error(label + ": ZIP64 locator not found");
    }
    const zip64 = Number(buf.readBigUInt64LE(locator + 8));
    if (buf.readUInt32LE(zip64) !== 0x06064b50) throw new Error(label + ": ZIP64 end record not found");
    count = Number(buf.readBigUInt64LE(zip64 + 32));
    cdOffset = Number(buf.readBigUInt64LE(zip64 + 48));
  }
  const entries = [];
  let offset = cdOffset;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(label + ": invalid ZIP central directory");
    }
    const method = buf.readUInt16LE(offset + 10);
    let compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    let localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    if (localOffset === 0xffffffff || compSize === 0xffffffff) {
      let extra = offset + 46 + nameLen;
      const extraEnd = extra + extraLen;
      let found = false;
      while (extra + 4 <= extraEnd) {
        const id = buf.readUInt16LE(extra);
        const size = buf.readUInt16LE(extra + 2);
        if (id === 0x0001) {
          let cursor = extra + 4;
          const uncompressed = buf.readUInt32LE(offset + 24);
          if (uncompressed === 0xffffffff) cursor += 8;
          if (compSize === 0xffffffff) cursor += 8;
          if (localOffset === 0xffffffff) localOffset = Number(buf.readBigUInt64LE(cursor));
          found = true;
          break;
        }
        extra += 4 + size;
      }
      if (!found && localOffset === 0xffffffff) throw new Error(label + ": ZIP64 extra field missing for " + name);
    }
    entries.push({ name, method, localOffset, compSize });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function libraryAbi(entryName) {
  const m = entryName.match(/(?:^|\/)lib\/([^/]+)\/[^/]+\.so$/);
  if (!m) return null;
  return m[1];
}

export function checkArchive(archivePath, { zipAlign }) {
  const problems = [];
  const label = archivePath;
  let buf;
  try {
    buf = fs.readFileSync(archivePath);
  } catch (err) {
    return { checked: 0, problems: ["cannot read " + label + ": " + (err instanceof Error ? err.message : String(err))] };
  }
  let entries;
  try {
    entries = readZip(buf, label);
  } catch (err) {
    return { checked: 0, problems: [err instanceof Error ? err.message : String(err)] };
  }
  let checked = 0;
  for (const entry of entries) {
    const abi = libraryAbi(entry.name);
    if (!abi || !ABIS.includes(abi)) continue;
    checked++;
    const name = path.posix.basename(entry.name);
    let dataStart;
    let size;
    try {
      if (entry.method !== 0) {
        problems.push(entry.name + ": library is compressed inside the archive");
        continue;
      }
      const local = entry.localOffset;
      if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) {
        throw new Error("invalid local header");
      }
      const nameLen = buf.readUInt16LE(local + 26);
      const extraLen = buf.readUInt16LE(local + 28);
      dataStart = local + 30 + nameLen + extraLen;
      size = entry.compSize;
      if (!size) {
        problems.push(entry.name + ": stored size is 0");
        continue;
      }
    } catch (err) {
      problems.push(entry.name + ": " + (err instanceof Error ? err.message : String(err)));
      continue;
    }
    if (zipAlign && dataStart % PAGE !== 0) {
      problems.push(entry.name + ": uncompressed library starts at offset " + dataStart + ", which is not 16 KB aligned");
    }
    const slice = buf.subarray(dataStart, dataStart + size);
    for (const problem of checkElf(slice, { abi, name })) {
      problems.push(entry.name + ": " + problem);
    }
  }
  if (checked === 0) problems.push(label + ": no native libraries found");
  return { checked, problems };
}

export function checkSources(root) {
  const problems = [];
  const files = [];
  for (const dir of findJniLibsDirs(root)) walkSo(dir, files);
  const required = ABIS.map((abi) =>
    path.join(root, "modules/gdot-pir/android/src/main/jniLibs", abi, "libgdot_pir_ffi.so"),
  );
  for (const file of required) {
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
      problems.push(path.relative(root, file) + ": required PIR library is missing");
    }
  }
  if (files.length === 0) problems.push("no .so files found under modules/**/jniLibs or android/**/jniLibs");
  let checked = 0;
  for (const file of files) {
    checked++;
    const abi = abiFromPath(file);
    const name = path.basename(file);
    const rel = path.relative(root, file);
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch (err) {
      problems.push(rel + ": " + (err instanceof Error ? err.message : String(err)));
      continue;
    }
    for (const problem of checkElf(buf, { abi, name })) {
      problems.push(rel + (abi ? " [" + abi + "]" : "") + ": " + problem);
    }
  }
  return { checked, problems };
}

function parseArgs(argv) {
  const opts = { root: null, apks: [], aabs: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apk" || arg === "--aab" || arg === "--root") {
      const value = argv[++i];
      if (!value) throw new Error(arg + " needs a path");
      if (arg === "--apk") opts.apks.push(value);
      else if (arg === "--aab") opts.aabs.push(value);
      else opts.root = value;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error("unknown argument: " + arg);
    }
  }
  return opts;
}

export function runCheck({ root, apks = [], aabs = [] }) {
  const source = checkSources(root);
  const problems = [...source.problems];
  let checked = source.checked;
  for (const apk of apks) {
    const result = checkArchive(apk, { zipAlign: true });
    checked += result.checked;
    problems.push(...result.problems);
  }
  for (const aab of aabs) {
    const result = checkArchive(aab, { zipAlign: false });
    checked += result.checked;
    problems.push(...result.problems);
  }
  return { checked, problems };
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error("ERROR: " + (err instanceof Error ? err.message : String(err)));
    process.exit(2);
  }
  if (opts.help) {
    console.log("Usage: node scripts/check-android-16kb.mjs [--root <dir>] [--apk <file>] [--aab <file>]");
    return;
  }
  const root = path.resolve(opts.root || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const result = runCheck({ root, apks: opts.apks, aabs: opts.aabs });
  if (result.problems.length > 0) {
    console.error("16 KB alignment check failed (" + result.problems.length + "):");
    for (const problem of result.problems) console.error("  - " + problem);
    process.exit(1);
  }
  console.log("16 KB alignment check passed (" + result.checked + " libraries).");
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) main();
