/**
 * RFC 9162 §2.1 Merkle tree (leaf = SHA-256(0x00 || data), node = SHA-256(0x01 || l || r),
 * empty = SHA-256("")). Mirror of server/GdotChat.Application/Transparency/MerkleTree.cs; the
 * server generates proofs, clients only verify (generation is here for tests and vectors).
 */
import { sha256 } from "@noble/hashes/sha2.js";

import { bytesEqual, concatBytes } from "./bytes";

export function merkleLeafHash(data: Uint8Array): Uint8Array {
  return sha256(concatBytes(Uint8Array.of(0x00), data));
}

export function merkleNodeHash(left: Uint8Array, right: Uint8Array): Uint8Array {
  return sha256(concatBytes(Uint8Array.of(0x01), left, right));
}

export function merkleEmptyRoot(): Uint8Array {
  return sha256(new Uint8Array(0));
}

/** Largest power of two strictly smaller than n (n ≥ 2). */
function split(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

function mth(leaves: readonly Uint8Array[], start: number, end: number): Uint8Array {
  const n = end - start;
  if (n === 0) return merkleEmptyRoot();
  if (n === 1) return leaves[start];
  const k = split(n);
  return merkleNodeHash(mth(leaves, start, start + k), mth(leaves, start + k, end));
}

export function merkleRoot(leaves: readonly Uint8Array[]): Uint8Array {
  return mth(leaves, 0, leaves.length);
}

export function merkleInclusionProof(leaves: readonly Uint8Array[], index: number, treeSize: number): Uint8Array[] {
  if (treeSize > leaves.length || index < 0 || index >= treeSize) throw new RangeError("bad index");
  const proof: Uint8Array[] = [];
  const path = (m: number, start: number, end: number): void => {
    const n = end - start;
    if (n <= 1) return;
    const k = split(n);
    if (m < k) {
      path(m, start, start + k);
      proof.push(mth(leaves, start + k, end));
    } else {
      path(m - k, start + k, end);
      proof.push(mth(leaves, start, start + k));
    }
  };
  path(index, 0, treeSize);
  return proof;
}

export function merkleConsistencyProof(leaves: readonly Uint8Array[], m: number, n: number): Uint8Array[] {
  if (n > leaves.length || m < 0 || m > n) throw new RangeError("bad sizes");
  const proof: Uint8Array[] = [];
  if (m === 0 || m === n) return proof;
  const sub = (mm: number, start: number, end: number, b: boolean): void => {
    const size = end - start;
    if (mm === size) {
      if (!b) proof.push(mth(leaves, start, end));
      return;
    }
    const k = split(size);
    if (mm <= k) {
      sub(mm, start, start + k, b);
      proof.push(mth(leaves, start + k, end));
    } else {
      sub(mm - k, start + k, end, false);
      proof.push(mth(leaves, start, start + k));
    }
  };
  sub(m, 0, n, true);
  return proof;
}

/** RFC 9162 §2.1.3.2. Sizes are JS safe integers (bit ops use Math to avoid 32-bit truncation). */
export function verifyMerkleInclusion(
  index: number,
  treeSize: number,
  leafHash: Uint8Array,
  proof: readonly Uint8Array[],
  root: Uint8Array,
): boolean {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(treeSize) || index < 0 || index >= treeSize) return false;
  let fn = index;
  let sn = treeSize - 1;
  let r = leafHash;
  for (const p of proof) {
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      r = merkleNodeHash(p, r);
      if (fn % 2 === 0) {
        while (fn % 2 === 0 && fn !== 0) {
          fn = Math.floor(fn / 2);
          sn = Math.floor(sn / 2);
        }
      }
    } else {
      r = merkleNodeHash(r, p);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && bytesEqual(r, root);
}

/** RFC 9162 §2.1.4.2 (m == n needs an empty proof and equal roots; m == 0 is always consistent). */
export function verifyMerkleConsistency(
  m: number,
  n: number,
  rootM: Uint8Array,
  rootN: Uint8Array,
  proof: readonly Uint8Array[],
): boolean {
  if (!Number.isSafeInteger(m) || !Number.isSafeInteger(n) || m < 0 || m > n) return false;
  if (m === n) return proof.length === 0 && bytesEqual(rootM, rootN);
  if (m === 0) return proof.length === 0;
  if (proof.length === 0) return false;
  let odd = m;
  while (odd % 2 === 0) odd /= 2;
  const isPow2 = odd === 1;
  const path = isPow2 ? [rootM, ...proof] : [...proof];
  let fn = m - 1;
  let sn = n - 1;
  while (fn % 2 === 1) {
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  let fr = path[0];
  let sr = path[0];
  for (let i = 1; i < path.length; i++) {
    const c = path[i];
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      fr = merkleNodeHash(c, fr);
      sr = merkleNodeHash(c, sr);
      if (fn % 2 === 0) {
        while (fn % 2 === 0 && fn !== 0) {
          fn = Math.floor(fn / 2);
          sn = Math.floor(sn / 2);
        }
      }
    } else {
      sr = merkleNodeHash(sr, c);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && bytesEqual(fr, rootM) && bytesEqual(sr, rootN);
}
