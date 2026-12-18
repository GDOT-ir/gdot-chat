/**
 * GDOT-chat Key Transparency standalone witness verifier & cosigner (gdot/kt-witness/v1).
 * Zero external dependencies — uses only Node.js built-ins.
 */
import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export const KT_STH_DOMAIN = "gdot/kt-sth/v1";
export const KT_WITNESS_DOMAIN = "gdot/kt-witness/v1";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function uuidToBytes(uuid) {
  const hex = String(uuid).trim().toLowerCase().replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/.test(hex)) {
    throw new Error(`Invalid UUID: ${uuid}`);
  }
  return Buffer.from(hex, "hex");
}

function u64BE(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`u64 out of range: ${n}`);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(n), 0);
  return buf;
}

function i64BE(n) {
  if (!Number.isSafeInteger(n)) throw new RangeError(`i64 out of range: ${n}`);
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(BigInt(n), 0);
  return buf;
}

export function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest();
}

export function merkleNodeHash(left, right) {
  return sha256(Buffer.concat([Buffer.from([0x01]), left, right]));
}

export function merkleEmptyRoot() {
  return sha256(Buffer.alloc(0));
}

/** RFC 9162 §2.1.4.2 Merkle consistency proof verifier. */
export function verifyMerkleConsistency(m, n, rootM, rootN, proof) {
  if (!Number.isSafeInteger(m) || !Number.isSafeInteger(n) || m < 0 || m > n) return false;
  if (m === n) return proof.length === 0 && Buffer.compare(rootM, rootN) === 0;
  if (m === 0) return proof.length === 0;
  if (proof.length === 0) return false;

  let odd = m;
  while (odd % 2 === 0) odd /= 2;
  const isPow2 = odd === 1;
  const pathList = isPow2 ? [rootM, ...proof] : [...proof];

  let fn = m - 1;
  let sn = n - 1;
  while (fn % 2 === 1) {
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  let fr = pathList[0];
  let sr = pathList[0];
  for (let i = 1; i < pathList.length; i++) {
    const c = pathList[i];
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
  return sn === 0 && Buffer.compare(fr, rootM) === 0 && Buffer.compare(sr, rootN) === 0;
}

/** "gdot/kt-sth/v1" || treeSize(u64 BE) || root(32) || issuedAt(i64 BE). */
export function ktSthMessage(treeSize, root, issuedAt) {
  if (root.length !== 32) throw new Error("root must be 32 bytes");
  return Buffer.concat([Buffer.from(KT_STH_DOMAIN, "ascii"), u64BE(treeSize), root, i64BE(issuedAt)]);
}

/** "gdot/kt-witness/v1" || serverId(16) || treeSize(u64 BE) || root(32) || sthIssuedAt(i64 BE) || cosignedAt(i64 BE). */
export function ktWitnessMessage(serverId, treeSize, root, sthIssuedAt, cosignedAt) {
  if (root.length !== 32) throw new Error("root must be 32 bytes");
  return Buffer.concat([
    Buffer.from(KT_WITNESS_DOMAIN, "ascii"),
    uuidToBytes(serverId),
    u64BE(treeSize),
    root,
    i64BE(sthIssuedAt),
    i64BE(cosignedAt),
  ]);
}

export function ed25519PublicKeyFromSeed(seed) {
  if (seed.length !== 32) throw new Error("Ed25519 seed must be 32 bytes");
  const priv = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const pubDer = crypto.createPublicKey(priv).export({ format: "der", type: "spki" });
  return pubDer.subarray(pubDer.length - 32);
}

export function ed25519Sign(seed, message) {
  if (seed.length !== 32) throw new Error("Ed25519 seed must be 32 bytes");
  const priv = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  return crypto.sign(null, message, priv);
}

export function ed25519Verify(publicKey, message, signature) {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  try {
    const pub = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]),
      format: "der",
      type: "spki",
    });
    return crypto.verify(null, message, pub, signature);
  } catch {
    return false;
  }
}

export function loadSeedFromFile(keyPath) {
  const raw = fs.readFileSync(keyPath, "utf8").trim();
  const seed = Buffer.from(raw, "base64");
  if (seed.length !== 32) throw new Error(`Invalid Ed25519 seed at ${keyPath}: expected 32 bytes`);
  return seed;
}

/** Generate a witness Ed25519 keypair outside the git repo. */
export function initWitnessKey({ keyPath, repoRoot }) {
  const absKey = path.resolve(keyPath);
  const absRepo = repoRoot ? path.resolve(repoRoot) : null;
  if (absRepo && (absKey === absRepo || absKey.startsWith(absRepo + path.sep))) {
    throw new Error(`Refusing to write witness key inside git repository (${absRepo}).`);
  }
  // Also refuse if any parent directory up to root contains a .git entry (when repoRoot not supplied).
  if (!absRepo) {
    let cur = path.dirname(absKey);
    while (true) {
      if (fs.existsSync(path.join(cur, ".git"))) {
        throw new Error(`Refusing to write witness key inside git repository (${cur}).`);
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  if (fs.existsSync(absKey)) {
    throw new Error(`Key file already exists at ${absKey}. Refusing to overwrite.`);
  }
  fs.mkdirSync(path.dirname(absKey), { recursive: true, mode: 0o700 });
  const seed = crypto.randomBytes(32);
  const pub = ed25519PublicKeyFromSeed(seed);
  fs.writeFileSync(absKey, seed.toString("base64") + "\n", { mode: 0o600 });
  fs.chmodSync(absKey, 0o600);
  const pubPath = absKey + ".pub";
  fs.writeFileSync(pubPath, pub.toString("base64") + "\n", { mode: 0o644 });
  return { keyPath: absKey, pubPath, publicKeyBase64: pub.toString("base64") };
}

export function loadWitnessState(statePath) {
  if (!fs.existsSync(statePath)) {
    return { v: 1, lastHead: null, lastCosignature: null, conflicts: [] };
  }
  return JSON.parse(fs.readFileSync(statePath, "utf8"));
}

function saveWitnessState(statePath, state) {
  fs.mkdirSync(path.dirname(path.resolve(statePath)), { recursive: true });
  const tmp = statePath + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, statePath);
}

/**
 * Verify a candidate STH (+ optional consistency proof from lastHead) and emit a signed
 * gdot/kt-witness/v1 cosignature. Records conflict evidence on rollback, fork, or bad proof.
 */
/** @param {{ statePath: string; witnessId: string; witnessSeed: Buffer; serverId: string; ktPublicKey: Buffer; head: { treeSize: number; rootHashBase64: string; issuedAt: number; signatureBase64: string }; consistencyProof?: (string | Buffer)[]; nowMs?: number }} opts */
export function verifyAndCosignHead({
  statePath,
  witnessId,
  witnessSeed,
  serverId,
  ktPublicKey,
  head,
  consistencyProof = [],
  nowMs = Date.now(),
}) {
  const root = Buffer.from(head.rootHashBase64, "base64");
  const sig = Buffer.from(head.signatureBase64, "base64");
  const state = loadWitnessState(statePath);

  const recordConflict = (reason, detail) => {
    state.conflicts = state.conflicts || [];
    state.conflicts.push({
      detectedAt: nowMs,
      reason,
      detail,
      previousHead: state.lastHead,
      rejectedHead: head,
    });
    saveWitnessState(statePath, state);
    return { ok: false, reason, detail };
  };

  if (root.length !== 32 || sig.length !== 64) {
    return recordConflict("invalid_format", "STH root must be 32 bytes and signature 64 bytes");
  }
  if (!Number.isSafeInteger(head.treeSize) || head.treeSize < 0) {
    return recordConflict("invalid_format", "Invalid treeSize");
  }
  if (!Number.isSafeInteger(head.issuedAt) || head.issuedAt < 0) {
    return recordConflict("invalid_format", "Invalid issuedAt");
  }

  const sthMsg = ktSthMessage(head.treeSize, root, head.issuedAt);
  if (!ed25519Verify(ktPublicKey, sthMsg, sig)) {
    return recordConflict("bad_sth_signature", "STH signature did not verify under configured KT public key");
  }

  if (state.lastHead) {
    const prev = state.lastHead;
    const prevRoot = Buffer.from(prev.rootHashBase64, "base64");
    if (head.treeSize < prev.treeSize) {
      return recordConflict(
        "rollback",
        `Tree size rolled back from ${prev.treeSize} to ${head.treeSize}`,
      );
    }
    if (head.treeSize === prev.treeSize) {
      if (Buffer.compare(root, prevRoot) !== 0) {
        return recordConflict(
          "split_view",
          `Conflicting root for tree size ${head.treeSize}`,
        );
      }
    } else {
      const proofBufs = consistencyProof.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p, "base64")));
      if (!verifyMerkleConsistency(prev.treeSize, head.treeSize, prevRoot, root, proofBufs)) {
        return recordConflict(
          "bad_consistency_proof",
          `Consistency proof failed from ${prev.treeSize} to ${head.treeSize}`,
        );
      }
    }
  }

  const cosigMsg = ktWitnessMessage(serverId, head.treeSize, root, head.issuedAt, nowMs);
  const cosigSig = ed25519Sign(witnessSeed, cosigMsg);
  const cosignature = {
    witnessId,
    treeSize: head.treeSize,
    rootHashBase64: head.rootHashBase64,
    sthIssuedAt: head.issuedAt,
    cosignedAt: nowMs,
    signatureBase64: cosigSig.toString("base64"),
  };

  state.serverId = serverId;
  state.lastHead = head;
  state.lastCosignature = cosignature;
  saveWitnessState(statePath, state);
  return { ok: true, cosignature };
}

/** Poll one GDOT-chat server once, verify consistency, cosign, and optionally push back to server. */
/** @param {{ serverUrl: string; ktPublicKeyBase64: string; witnessId: string; keyPath: string; statePath: string; serverId?: string | null; push?: boolean; fetchFn?: (url: string, init?: RequestInit) => Promise<Response>; nowMs?: number }} opts */
export async function cosignOnceFromServer({
  serverUrl,
  ktPublicKeyBase64,
  witnessId,
  keyPath,
  statePath,
  serverId = null,
  push = false,
  fetchFn = globalThis.fetch,
  nowMs = Date.now(),
}) {
  const base = serverUrl.replace(/\/+$/, "");
  let resolvedServerId = serverId;
  if (!resolvedServerId) {
    const infoRes = await fetchFn(`${base}/v1/server/info`);
    if (!infoRes.ok) throw new Error(`GET /v1/server/info failed: HTTP ${infoRes.status}`);
    const info = await infoRes.json();
    resolvedServerId = info.serverId;
  }

  const headRes = await fetchFn(`${base}/v1/kt/public-head`);
  if (!headRes.ok) throw new Error(`GET /v1/kt/public-head failed: HTTP ${headRes.status}`);
  const head = await headRes.json();

  const state = loadWitnessState(statePath);
  let consistencyProof = [];
  if (state.lastHead && head.treeSize > state.lastHead.treeSize) {
    const cRes = await fetchFn(
      `${base}/v1/kt/public-consistency?from=${state.lastHead.treeSize}&to=${head.treeSize}`,
    );
    if (!cRes.ok) throw new Error(`GET /v1/kt/public-consistency failed: HTTP ${cRes.status}`);
    const cJson = await cRes.json();
    consistencyProof = cJson.proofBase64 ?? [];
  }

  const witnessSeed = loadSeedFromFile(keyPath);
  const ktPublicKey = Buffer.from(ktPublicKeyBase64, "base64");
  const result = verifyAndCosignHead({
    statePath,
    witnessId,
    witnessSeed,
    serverId: resolvedServerId,
    ktPublicKey,
    head,
    consistencyProof,
    nowMs,
  });

  if (result.ok && push) {
    const postRes = await fetchFn(`${base}/v1/witnesses/cosignatures`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(result.cosignature),
    });
    if (!postRes.ok) {
      throw new Error(`POST /v1/witnesses/cosignatures failed: HTTP ${postRes.status} ${await postRes.text()}`);
    }
  }

  return result;
}

/** Optional tiny HTTP server exposing the latest cosignature for pull-mode server collectors. */
export function startCosignatureHttpServer({ statePath, port, host = "127.0.0.1" }) {
  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/cosignature" || req.url === "/v1/cosignature")) {
      const state = loadWitnessState(statePath);
      if (!state.lastCosignature) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "No cosignature yet" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(state.lastCosignature));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  srv.listen(port, host);
  return srv;
}
