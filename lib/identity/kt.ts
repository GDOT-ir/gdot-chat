/**
 * Key-transparency byte formats (Phase 1 step 5). Identical in C#:
 * server/GdotChat.Application/Transparency/KtMessages.cs, locked by test-vectors/identity/kt-v1.json.
 */
import { verifyEd25519 } from "./signatures";
import { ByteWriter, utf8, uuidToBytes } from "./bytes";
import { merkleLeafHash } from "./merkle";

export const KT_LEAF_DOMAIN = "gdot/kt-leaf/v1";
export const KT_STH_DOMAIN = "gdot/kt-sth/v1";

/** A signed tree head as the client handles it. */
export type KtHead = {
  treeSize: number;
  root: Uint8Array;
  issuedAt: number;
  signature: Uint8Array;
};

/** "gdot/kt-leaf/v1" || accountId(16) || version u64 BE || listHash(32) || issuedAt i64 BE. */
export function ktLeafData(accountId: string, version: number, listHash: Uint8Array, issuedAt: number): Uint8Array {
  if (listHash.length !== 32) throw new Error("listHash must be 32 bytes");
  return new ByteWriter()
    .bytes(utf8(KT_LEAF_DOMAIN))
    .bytes(uuidToBytes(accountId))
    .u64(version)
    .bytes(listHash)
    .i64(issuedAt)
    .finish();
}

export function ktLeafHash(accountId: string, version: number, listHash: Uint8Array, issuedAt: number): Uint8Array {
  return merkleLeafHash(ktLeafData(accountId, version, listHash, issuedAt));
}

/** "gdot/kt-sth/v1" || treeSize u64 BE || root(32) || issuedAt i64 BE. */
export function ktSthMessage(treeSize: number, root: Uint8Array, issuedAt: number): Uint8Array {
  if (root.length !== 32) throw new Error("root must be 32 bytes");
  return new ByteWriter().bytes(utf8(KT_STH_DOMAIN)).u64(treeSize).bytes(root).i64(issuedAt).finish();
}

export function verifyKtHead(publicKey: Uint8Array, head: KtHead): boolean {
  if (!Number.isSafeInteger(head.treeSize) || head.treeSize < 0) return false;
  if (!Number.isSafeInteger(head.issuedAt) || head.issuedAt < 0) return false;
  if (head.root.length !== 32) return false;
  return verifyEd25519(publicKey, ktSthMessage(head.treeSize, head.root, head.issuedAt), head.signature);
}
