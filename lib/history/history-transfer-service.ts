/**
 * Phase 3 round 1b — the chat-history transfer between two ACTIVE devices of the same account
 * (decisions of Dec 16, 2026: relay through the server as encrypted segments; media all / last 30
 * days / previews only; unfinished segments live at most 24 h and are deleted as soon as the new
 * phone confirms them; a fresh QR scan + the app PIN on the sending phone; any time after the new
 * device is ACTIVE, started from the Devices screen).
 *
 *   receiving phone                         sending phone
 *   startReceive() → shows QR  ─────camera────▶ inspectQr(text), approveSend({ pin, mediaMode })
 *                              ◀──hist_key──── (eph key, salt, DSK signature, HMAC proof of the QR)
 *   checks DSK sig + proof, derives the root key, wipes the QR secret
 *                              ───hist_accept▶ (DSK signature) → checks it, starts uploading
 *                              ◀──hist_segment (blob id, digest) … download, decrypt, import,
 *   download-complete (server deletes it)  ──hist_ack────▶ (window of 2 segments in flight)
 *                              ◀──hist_done─── (signed list of segment digests)
 *   checks, refreshes chats    ───hist_result▶
 *
 * Every control message travels over the direct Signal session and is accepted only from another
 * device of this account that is ACTIVE in the verified, MIK-pinned device list.
 */
import { createStore, type StoreApi } from "zustand/vanilla";

import type { AccountsApi } from "@/lib/api/accounts-api";
import type { HistoryBlobsApiLike } from "@/lib/api/history-blobs-api";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import type { IHistoryTransferStore, HistoryTransferRow } from "@/lib/db/history-transfer-store";
import { concatBytes, zeroize } from "@/lib/identity/bytes";
import { verifiedOwnChain } from "@/lib/identity/device-linking";
import type { HardwareKeys } from "@/lib/identity/hardware-keys";
import type { IOwnIdentityStore, OwnIdentity } from "@/lib/identity/own-identity-store";
import { verifyP256 } from "@/lib/identity/signatures";
import type { ControlPlaintextContext } from "@/lib/session/group-sender-key-service";

import { ArchiveReader, ArchiveWriter } from "./history-archive";
import { estimateHistoryBytes, exportHistory, type ExportCursor, type HistoryExportDeps } from "./history-exporter";
import { currentServerIdForQr } from "@/lib/servers/qr-binding";

import { HistoryImporter, refreshChats, rollbackImport, type HistoryImportDeps } from "./history-importer";
import {
  createHistoryQr,
  doneMessage,
  HIST_ACCEPT_TYPE,
  HIST_ACK_TYPE,
  HIST_CANCEL_TYPE,
  HIST_CHUNK_BYTES,
  HIST_CHUNKS_PER_SEGMENT,
  HIST_DONE_TYPE,
  HIST_KEY_TYPE,
  HIST_QR_TTL_MS,
  HIST_RESULT_TYPE,
  HIST_SEGMENT_TYPE,
  historyTranscript,
  HistoryTransferError,
  openChunk,
  parseHistMsg,
  parseHistoryQr,
  sealChunk,
  segmentDigest,
  segmentKey,
  sigMessage,
  sourceKeyAgreement,
  targetKeyAgreement,
  type HistAckMsg,
  type HistCancelMsg,
  type HistDoneMsg,
  type HistKeyMsg,
  type HistMsg,
  type HistoryQr,
  type HistResultMsg,
  type HistSegmentMsg,
  type MediaMode,
} from "./history-protocol";

export type HistoryPhase = "idle" | "showing_qr" | "waiting" | "sending" | "receiving" | "finishing" | "paused" | "done" | "failed" | "cancelled";

export type HistoryUiState = {
  phase: HistoryPhase;
  role: "source" | "target" | null;
  transferId: string | null;
  peerDeviceId: string | null;
  qrText: string | null;
  qrExpiresAt: number | null;
  mediaMode: MediaMode | null;
  segments: number;
  messages: number;
  bytes: number;
  estimateBytes: number;
  error: string | null;
};

const IDLE: HistoryUiState = {
  phase: "idle",
  role: null,
  transferId: null,
  peerDeviceId: null,
  qrText: null,
  qrExpiresAt: null,
  mediaMode: null,
  segments: 0,
  messages: 0,
  bytes: 0,
  estimateBytes: 0,
  error: null,
};

/** Free space the receiving phone keeps on top of the estimate. */
const DISK_MARGIN_BYTES = 200 * 1024 * 1024;

export type HistoryTransferDeps = {
  ownIdentityStore: Pick<IOwnIdentityStore, "get">;
  accountsApi: Pick<AccountsApi, "getDeviceLists">;
  hardwareKeys: Pick<HardwareKeys, "sign">;
  /** Encrypt over the direct Signal session to one own device and send it. */
  distribute: (args: { recipientUserId: string; recipientDeviceId: string; plaintext: string }) => Promise<void>;
  blobs: HistoryBlobsApiLike;
  store: IHistoryTransferStore;
  /** The app PIN check (lockout, attempt limit and duress rules as an unlock). */
  confirmPin: (pin: string) => Promise<void>;
  exportDeps: HistoryExportDeps;
  importDeps: Omit<HistoryImportDeps, "record" | "now">;
  now?: () => number;
  freeDiskBytes?: () => Promise<number | null>;
  /** Chats changed by an import (refresh lists, schedule the disappearing sweep). */
  onHistoryImported?: (conversationIds: string[]) => void;
  chunkBytes?: number;
  chunksPerSegment?: number;
  /** How long the sender waits for the receiver before pausing. */
  ackTimeoutMs?: number;
  /** Round 3: a backup / restore is running (one chat-history job at a time). */
  otherJobBusy?: () => boolean;
  /** Segments uploaded but not yet confirmed (upload-ahead window). */
  window?: number;
};

type QrSession = { qr: HistoryQr; ephPriv: Uint8Array; expiresAt: number };
type Scan = { qr: HistoryQr; scannedAt: number };

export class HistoryTransferService {
  readonly ui: StoreApi<HistoryUiState> = createStore<HistoryUiState>(() => ({ ...IDLE }));
  private qrSession: QrSession | null = null;
  private scan: Scan | null = null;
  private readonly running = new Set<string>();
  private readonly cancelled = new Set<string>();
  private readonly waiters = new Map<string, (() => void)[]>();
  private readonly importers = new Map<string, HistoryImporter>();
  private queue: Promise<void> = Promise.resolve();
  private readonly sends = new Set<Promise<void>>();

  constructor(private readonly d: HistoryTransferDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }
  private get chunkBytes() {
    return this.d.chunkBytes ?? HIST_CHUNK_BYTES;
  }
  private get chunksPerSegment() {
    return this.d.chunksPerSegment ?? HIST_CHUNKS_PER_SEGMENT;
  }
  private set(p: Partial<HistoryUiState>) {
    this.ui.setState(p);
  }

  /** Background work settled (tests; also used before sign-out). */
  async whenIdle(): Promise<void> {
    for (let i = 0; i < 50; i++) {
      const q = this.queue;
      await q;
      await Promise.all([...this.sends]);
      if (q === this.queue && this.sends.size === 0) return;
    }
  }

  private enqueue(fn: () => Promise<void>): void {
    this.queue = this.queue.then(fn).catch(() => undefined);
  }

  private async ownChain(): Promise<{ own: OwnIdentity; state: Awaited<ReturnType<typeof verifiedOwnChain>>["state"] }> {
    const own = await this.d.ownIdentityStore.get();
    if (!own) throw new HistoryTransferError("NOT_ACTIVE", "This phone has no account identity.");
    try {
      const { state } = await verifiedOwnChain({ accountsApi: this.d.accountsApi, own, now: this.d.now }, { requireActive: true });
      return { own, state };
    } catch (e) {
      if (e instanceof Error && /active/i.test(e.message)) throw new HistoryTransferError("NOT_ACTIVE", "Only an active device can move chat history.");
      throw e;
    }
  }

  private async send(own: OwnIdentity, deviceId: string, msg: HistMsg): Promise<void> {
    await this.d.distribute({ recipientUserId: own.userId, recipientDeviceId: deviceId, plaintext: JSON.stringify(msg) });
  }

  private async busy(): Promise<boolean> {
    if (this.d.otherJobBusy?.()) return true;
    return this.transferBusy();
  }

  /** A transfer is set up or running on this phone (Round 3 backup checks this before it starts). */
  async transferBusy(): Promise<boolean> {
    return this.qrSession !== null || (await this.d.store.list()).length > 0;
  }

  // ---------------- receiving phone ----------------

  /** Show a fresh QR on this (receiving) phone. Returns the QR text. */
  async startReceive(): Promise<string> {
    if (await this.busy()) throw new HistoryTransferError("BUSY", "A chat-history transfer is already running.");
    const { own, state } = await this.ownChain();
    if (!state.active.some((x) => x.deviceId !== own.deviceId)) {
      throw new HistoryTransferError("NOT_ACTIVE", "You have no other active device to copy chats from.");
    }
    const { qr, text, ephPriv } = createHistoryQr(own.deviceId, undefined, currentServerIdForQr());
    const expiresAt = this.now() + HIST_QR_TTL_MS;
    this.qrSession = { qr, ephPriv, expiresAt };
    this.set({ ...IDLE, phase: "showing_qr", role: "target", transferId: qr.transferId, qrText: text, qrExpiresAt: expiresAt });
    return text;
  }

  /** Close the QR without a transfer (wipes its one-time secret and key). */
  stopReceive(): void {
    this.wipeQr();
    if (this.ui.getState().phase === "showing_qr") this.set({ ...IDLE });
  }

  private wipeQr() {
    if (this.qrSession) zeroize(this.qrSession.ephPriv, this.qrSession.qr.secret);
    this.qrSession = null;
  }

  private async onKey(own: OwnIdentity, sender: string, m: HistKeyMsg): Promise<void> {
    const s = this.qrSession;
    if (!s || s.qr.transferId !== m.tid || m.dst !== own.deviceId) return; // not the QR on screen
    if (this.now() > s.expiresAt) {
      this.wipeQr();
      this.set({ ...IDLE, phase: "failed", error: "The QR code expired. Show a new one." });
      return;
    }
    let root: Uint8Array | null = null;
    let transcript: Uint8Array;
    try {
      const { state } = await this.ownChain();
      const src = state.active.find((x) => x.deviceId === sender);
      if (!src || sender === own.deviceId) throw new HistoryTransferError("NOT_ACTIVE", "The sending device is not active.");
      if (m.lv > state.version) throw new HistoryTransferError("BAD_MESSAGE", "The sending phone has a newer device list; try again.");
      const sourceEphPub = base64ToBytes(m.eph);
      const salt = base64ToBytes(m.salt);
      transcript = historyTranscript({
        transferId: m.tid,
        sourceDeviceId: sender,
        targetDeviceId: own.deviceId,
        sourceEphPub,
        targetEphPub: s.qr.ephPub,
        salt,
        listVersion: m.lv,
        mediaMode: m.mode,
      });
      if (!verifyP256(src.dskPublic, sigMessage("source", transcript), base64ToBytes(m.sig))) {
        throw new HistoryTransferError("BAD_SIGNATURE", "The sending device's signature does not verify.");
      }
      root = targetKeyAgreement(s.ephPriv, s.qr.secret, transcript, sourceEphPub, salt, base64ToBytes(m.proof));
    } catch (e) {
      // A bad or foreign attempt does not burn the QR for the real phone unless it expired.
      this.set({ error: e instanceof HistoryTransferError ? e.message : "Could not check the sending phone. Check the connection and try again." });
      return;
    } finally {
      // One use only: the secret and the ephemeral key are wiped whatever happened above.
      if (root) this.wipeQr();
    }
    const free = this.d.freeDiskBytes ? await this.d.freeDiskBytes().catch(() => null) : null;
    if (free !== null && free < m.est + DISK_MARGIN_BYTES) {
      zeroize(root);
      await this.send(own, sender, { t: HIST_CANCEL_TYPE, tid: m.tid, reason: "NO_SPACE" });
      this.set({ ...IDLE, phase: "failed", role: "target", error: "Not enough free space on this phone for the chat history." });
      return;
    }
    const now = this.now();
    const row: HistoryTransferRow = {
      transferId: m.tid,
      role: "target",
      peerDeviceId: sender,
      state: "receiving",
      mediaMode: m.mode,
      rootKey: root,
      transcript,
      listVersion: m.lv,
      nextSeg: 0,
      cursor: null,
      acked: [],
      pending: [],
      stats: { messages: 0, bytes: 0, segments: 0 },
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    await this.d.store.save(row);
    const sig = await this.d.hardwareKeys.sign(own.dskAlias, sigMessage("target", transcript));
    await this.send(own, sender, { t: HIST_ACCEPT_TYPE, tid: m.tid, sig: bytesToBase64(sig) });
    this.set({ ...IDLE, phase: "receiving", role: "target", transferId: m.tid, peerDeviceId: sender, mediaMode: m.mode, estimateBytes: m.est });
  }

  private importerFor(tid: string): HistoryImporter {
    let imp = this.importers.get(tid);
    if (!imp) {
      imp = new HistoryImporter({ ...this.d.importDeps, now: () => this.now(), record: (items) => this.d.store.addItems(tid, items) });
      this.importers.set(tid, imp);
    }
    return imp;
  }

  private async onSegment(own: OwnIdentity, sender: string, m: HistSegmentMsg): Promise<void> {
    const row = await this.d.store.get(m.tid);
    if (!row || row.role !== "target" || row.peerDeviceId !== sender || !row.rootKey) return;
    const known = row.acked.find((a) => a.seg === m.seg);
    if (known) {
      await this.send(own, sender, { t: HIST_ACK_TYPE, tid: m.tid, seg: m.seg, digest: known.digest });
      return;
    }
    const ctLen = m.size / m.chunks;
    if (!Number.isInteger(ctLen) || ctLen <= 16 || !Number.isInteger(m.psz) || m.psz <= 0) {
      await this.failTarget(own, row, "A history segment was malformed.");
      return;
    }
    let blob: Uint8Array;
    try {
      const pieces: Uint8Array[] = [];
      const count = Math.ceil(m.size / m.psz);
      for (let i = 0; i < count; i++) pieces.push(await this.d.blobs.getChunk(m.blob, i));
      blob = concatBytes(...pieces);
    } catch {
      return; // gone (the sender restarted) or offline: the sender re-sends after a resume
    }
    if (blob.length !== m.size) return;
    const key = segmentKey(row.rootKey, m.seg);
    const reader = new ArchiveReader();
    const importer = this.importerFor(m.tid);
    const before = importer.stats.messages;
    const plains: Uint8Array[] = [];
    try {
      for (let i = 0; i < m.chunks; i++) {
        const plain = openChunk(key, m.tid, m.seg, i, m.chunks, blob.subarray(i * ctLen, (i + 1) * ctLen));
        plains.push(plain);
        for (const r of reader.feed(plain)) await importer.apply(r);
      }
      reader.endSegment();
      const digest = bytesToBase64(segmentDigest(plains));
      if (digest !== m.digest) throw new HistoryTransferError("DIGEST_MISMATCH", "A history segment did not match its digest.");
      await this.d.blobs.downloadComplete(m.blob).catch(() => undefined);
      const fresh = (await this.d.store.get(m.tid)) ?? row;
      fresh.acked.push({ seg: m.seg, digest });
      fresh.stats = { messages: fresh.stats.messages + (importer.stats.messages - before), bytes: fresh.stats.bytes + m.size, segments: fresh.stats.segments + 1 };
      fresh.state = "receiving";
      fresh.updatedAt = this.now();
      await this.d.store.save(fresh);
      await this.send(own, sender, { t: HIST_ACK_TYPE, tid: m.tid, seg: m.seg, digest });
      this.set({ phase: "receiving", segments: fresh.stats.segments, messages: fresh.stats.messages, bytes: fresh.stats.bytes });
    } catch (e) {
      await this.failTarget(own, row, e instanceof Error ? e.message : "The chat history could not be read.");
    } finally {
      zeroize(key);
      for (const p of plains) zeroize(p);
    }
  }

  private async touchedByImport(tid: string): Promise<Map<string, boolean>> {
    const touched = new Map<string, boolean>();
    for (const it of await this.d.store.listItems(tid)) {
      if (it.kind !== "msg") continue;
      const msg = await this.d.importDeps.messageStore.getById(it.id);
      if (!msg) continue;
      let g = false;
      try {
        g = !!(JSON.parse(it.extra ?? "{}") as { g?: string | null }).g;
      } catch {
        /* 1:1 */
      }
      touched.set(msg.conversationId, g);
    }
    return touched;
  }

  private async onDone(own: OwnIdentity, sender: string, m: HistDoneMsg): Promise<void> {
    const row = await this.d.store.get(m.tid);
    if (!row || row.role !== "target" || row.peerDeviceId !== sender) return;
    try {
      const { state } = await this.ownChain();
      const src = state.active.find((x) => x.deviceId === sender);
      if (!src) throw new HistoryTransferError("NOT_ACTIVE", "The sending device is no longer active.");
      const segs = m.segs.map((s) => ({ seg: s.seg, digest: base64ToBytes(s.digest) }));
      if (!verifyP256(src.dskPublic, doneMessage(m.tid, segs), base64ToBytes(m.sig))) {
        throw new HistoryTransferError("BAD_SIGNATURE", "The end-of-history signature does not verify.");
      }
      for (const s of m.segs) {
        if (!row.acked.some((a) => a.seg === s.seg && a.digest === s.digest)) {
          throw new HistoryTransferError("DIGEST_MISMATCH", "Part of the chat history is missing.");
        }
      }
    } catch (e) {
      await this.failTarget(own, row, e instanceof Error ? e.message : "The chat history could not be verified.");
      return;
    }
    this.set({ phase: "finishing" });
    const importer = this.importers.get(m.tid);
    await importer?.finish();
    const touched = await this.touchedByImport(m.tid);
    await refreshChats(this.d.importDeps, touched);
    this.importers.delete(m.tid);
    await this.d.store.delete(m.tid);
    await this.send(own, sender, { t: HIST_RESULT_TYPE, tid: m.tid, ok: true, messages: row.stats.messages }).catch(() => undefined);
    this.set({ phase: "done", messages: row.stats.messages, segments: row.stats.segments, bytes: row.stats.bytes, error: null });
    this.d.onHistoryImported?.([...touched.keys()]);
  }

  /** Receiver gives up: everything this import created is removed again. */
  private async failTarget(own: OwnIdentity, row: HistoryTransferRow, error: string, notify = true): Promise<void> {
    await this.rollbackTarget(row.transferId);
    if (notify) await this.send(own, row.peerDeviceId, { t: HIST_RESULT_TYPE, tid: row.transferId, ok: false, error: error.slice(0, 200) }).catch(() => undefined);
    this.set({ phase: "failed", error });
  }

  private async rollbackTarget(tid: string): Promise<void> {
    const importer = this.importers.get(tid);
    this.importers.delete(tid);
    await importer?.finish().catch(() => undefined);
    const items = await this.d.store.listItems(tid);
    await rollbackImport({ ...this.d.importDeps, now: () => this.now() }, items);
    await this.d.store.delete(tid);
    this.d.onHistoryImported?.([]);
  }

  // ---------------- sending phone ----------------

  /** Check a scanned QR: our own other ACTIVE device. Keeps it in memory for approveSend. */
  async inspectQr(text: string): Promise<{ transferId: string; deviceId: string }> {
    const qr = parseHistoryQr(text, currentServerIdForQr());
    const { own, state } = await this.ownChain();
    if (qr.deviceId === own.deviceId) throw new HistoryTransferError("SAME_DEVICE", "Scan the QR code on your OTHER phone.");
    if (!state.active.some((x) => x.deviceId === qr.deviceId)) {
      throw new HistoryTransferError("NOT_ACTIVE", "That device is not an active device of your account.");
    }
    if (this.scan) zeroize(this.scan.qr.secret);
    this.scan = { qr, scannedAt: this.now() };
    return { transferId: qr.transferId, deviceId: qr.deviceId };
  }

  /** Forget a scanned QR without sending (wipes its secret). */
  discardScan(): void {
    if (this.scan) zeroize(this.scan.qr.secret);
    this.scan = null;
  }

  /** After the PIN and the media choice: agree on keys and offer the history to the other phone. */
  async approveSend(opts: { pin: string; mediaMode: MediaMode }): Promise<void> {
    const scan = this.scan;
    if (!scan) throw new HistoryTransferError("BAD_QR", "Scan the QR code on your other phone first.");
    if (this.now() - scan.scannedAt > HIST_QR_TTL_MS) {
      this.discardScan();
      throw new HistoryTransferError("QR_EXPIRED", "The QR code expired. Show a new one on the other phone.");
    }
    await this.d.confirmPin(opts.pin); // wrong PIN → throws (counted like an unlock)
    if (await this.busy()) throw new HistoryTransferError("BUSY", "A chat-history transfer is already running.");
    const { own, state } = await this.ownChain();
    if (!state.active.some((x) => x.deviceId === scan.qr.deviceId)) {
      throw new HistoryTransferError("NOT_ACTIVE", "That device is not an active device of your account.");
    }
    const est = await estimateHistoryBytes(this.d.exportDeps, opts.mediaMode, this.now());
    const ag = sourceKeyAgreement(scan.qr, { sourceDeviceId: own.deviceId, listVersion: state.version, mediaMode: opts.mediaMode });
    this.discardScan();
    const sig = await this.d.hardwareKeys.sign(own.dskAlias, sigMessage("source", ag.transcript));
    const now = this.now();
    await this.d.store.save({
      transferId: scan.qr.transferId,
      role: "source",
      peerDeviceId: scan.qr.deviceId,
      state: "awaiting_accept",
      mediaMode: opts.mediaMode,
      rootKey: ag.root,
      transcript: ag.transcript,
      listVersion: state.version,
      nextSeg: 0,
      cursor: null,
      acked: [],
      pending: [],
      stats: { messages: 0, bytes: 0, segments: 0 },
      error: null,
      createdAt: now,
      updatedAt: now,
    });
    await this.send(own, scan.qr.deviceId, {
      t: HIST_KEY_TYPE,
      tid: scan.qr.transferId,
      dst: scan.qr.deviceId,
      eph: bytesToBase64(ag.sourceEphPub),
      salt: bytesToBase64(ag.salt),
      lv: state.version,
      mode: opts.mediaMode,
      sig: bytesToBase64(sig),
      proof: bytesToBase64(ag.proof),
      est: est.bytes,
    });
    zeroize(ag.proof);
    this.set({ ...IDLE, phase: "waiting", role: "source", transferId: scan.qr.transferId, peerDeviceId: scan.qr.deviceId, mediaMode: opts.mediaMode, estimateBytes: est.bytes });
  }

  private async onAccept(own: OwnIdentity, sender: string, tid: string, sigB64: string): Promise<void> {
    const row = await this.d.store.get(tid);
    if (!row || row.role !== "source" || row.peerDeviceId !== sender || row.state !== "awaiting_accept" || !row.transcript) return;
    const { state } = await this.ownChain();
    const target = state.active.find((x) => x.deviceId === sender);
    if (!target || !verifyP256(target.dskPublic, sigMessage("target", row.transcript), base64ToBytes(sigB64))) {
      await this.d.store.delete(tid);
      await this.send(own, sender, { t: HIST_CANCEL_TYPE, tid, reason: "BAD_SIGNATURE" }).catch(() => undefined);
      this.set({ phase: "failed", error: "The other phone's signature does not verify. Nothing was sent." });
      return;
    }
    row.state = "sending";
    row.updatedAt = this.now();
    await this.d.store.save(row);
    this.startSending(tid);
  }

  private startSending(tid: string) {
    if (this.running.has(tid)) return;
    const p = this.runSend(tid).finally(() => this.sends.delete(p));
    this.sends.add(p);
  }

  private wake(tid: string) {
    const list = this.waiters.get(tid) ?? [];
    this.waiters.delete(tid);
    for (const w of list) w();
  }

  private waitForAck(tid: string): Promise<void> {
    const ms = this.d.ackTimeoutMs ?? 15 * 60_000;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new HistoryTransferError("TIMEOUT", "The other phone stopped answering.")), ms);
      const list = this.waiters.get(tid) ?? [];
      list.push(() => {
        clearTimeout(t);
        resolve();
      });
      this.waiters.set(tid, list);
    });
  }

  private checkCancelled(tid: string) {
    if (this.cancelled.has(tid)) throw new HistoryTransferError("CANCELLED", "Cancelled.");
  }

  private async runSend(tid: string): Promise<void> {
    if (this.running.has(tid)) return;
    this.running.add(tid);
    try {
      const own = await this.d.ownIdentityStore.get();
      let row = await this.d.store.get(tid);
      if (!own || !row || row.role !== "source" || !row.rootKey) return;
      // A restart: segments that were never confirmed are abandoned (numbers keep growing, so a
      // key / nonce is never reused) and the export starts after the last confirmed cursor.
      for (const p of row.pending) await this.d.blobs.delete(p.blobId).catch(() => undefined);
      row.pending = [];
      row.state = "sending";
      await this.d.store.save(row);
      this.set({ phase: "sending", role: "source", transferId: tid, peerDeviceId: row.peerDeviceId, mediaMode: row.mediaMode, segments: row.stats.segments, messages: row.stats.messages, bytes: row.stats.bytes, error: null });

      const writer = new ArchiveWriter(this.chunkBytes);
      let chunks: Uint8Array[] = [];
      let lastCursor: ExportCursor | null = row.cursor;
      let messages = 0;
      for await (const it of exportHistory(this.d.exportDeps, { mediaMode: row.mediaMode, now: this.now(), cursor: row.cursor })) {
        this.checkCancelled(tid);
        if ("cursor" in it) {
          lastCursor = it.cursor;
          continue;
        }
        if (!("record" in it)) continue;
        if (it.record.k === "msg") messages++;
        chunks.push(...writer.push(it.record));
        if (chunks.length >= this.chunksPerSegment) {
          chunks.push(...writer.flush());
          await this.sendSegment(own, tid, chunks, lastCursor, messages);
          chunks = [];
          messages = 0;
        }
      }
      chunks.push(...writer.flush());
      if (chunks.length > 0) await this.sendSegment(own, tid, chunks, lastCursor, messages);
      for (;;) {
        this.checkCancelled(tid);
        row = await this.d.store.get(tid);
        if (!row) return;
        if (row.pending.length === 0) break;
        await this.waitForAck(tid);
      }
      const segs = [...row.acked].sort((a, b) => a.seg - b.seg);
      const sig = await this.d.hardwareKeys.sign(own.dskAlias, doneMessage(tid, segs.map((s) => ({ seg: s.seg, digest: base64ToBytes(s.digest) }))));
      await this.send(own, row.peerDeviceId, { t: HIST_DONE_TYPE, tid, segs, sig: bytesToBase64(sig) });
      this.set({ phase: "finishing" });
    } catch (e) {
      if (this.cancelled.has(tid)) return;
      const row = await this.d.store.get(tid);
      if (row) {
        row.state = "paused";
        row.error = e instanceof Error ? e.message : "Paused";
        row.updatedAt = this.now();
        await this.d.store.save(row);
      }
      this.set({ phase: "paused", error: e instanceof Error ? e.message : "The transfer paused." });
    } finally {
      this.running.delete(tid);
    }
  }

  private async sendSegment(own: OwnIdentity, tid: string, chunks: Uint8Array[], cursor: ExportCursor | null, messages: number): Promise<void> {
    for (;;) {
      this.checkCancelled(tid);
      const r = await this.d.store.get(tid);
      if (!r) throw new HistoryTransferError("CANCELLED", "Cancelled.");
      if (r.pending.length < (this.d.window ?? 2)) break;
      await this.waitForAck(tid);
    }
    const row = (await this.d.store.get(tid))!;
    // The receiver must still be an ACTIVE device of this account before anything more goes out.
    const { state } = await this.ownChain();
    if (!state.active.some((x) => x.deviceId === row.peerDeviceId)) throw new HistoryTransferError("NOT_ACTIVE", "The other device is no longer active.");
    const seg = row.nextSeg;
    const key = segmentKey(row.rootKey!, seg);
    let blob: Uint8Array;
    let digest: string;
    try {
      blob = concatBytes(...chunks.map((c, i) => sealChunk(key, tid, seg, i, chunks.length, c)));
      digest = bytesToBase64(segmentDigest(chunks));
    } finally {
      zeroize(key);
      for (const c of chunks) zeroize(c);
    }
    const created = await this.d.blobs.create({ recipientDeviceId: row.peerDeviceId, sizeBytes: blob.length });
    for (let i = 0; i < created.chunkCount; i++) {
      this.checkCancelled(tid);
      await this.d.blobs.putChunk(created.blobId, i, blob.subarray(i * created.chunkSizeBytes, Math.min(blob.length, (i + 1) * created.chunkSizeBytes)));
    }
    await this.d.blobs.complete(created.blobId);
    const fresh = (await this.d.store.get(tid))!;
    fresh.nextSeg = seg + 1;
    fresh.pending.push({ seg, digest, blobId: created.blobId, cursor });
    fresh.stats = { messages: fresh.stats.messages + messages, bytes: fresh.stats.bytes + blob.length, segments: fresh.stats.segments };
    fresh.updatedAt = this.now();
    await this.d.store.save(fresh);
    await this.send(own, row.peerDeviceId, { t: HIST_SEGMENT_TYPE, tid, seg, blob: created.blobId, size: blob.length, chunks: chunks.length, psz: created.chunkSizeBytes, digest });
    this.set({ messages: fresh.stats.messages, bytes: fresh.stats.bytes });
  }

  private async onAck(sender: string, m: HistAckMsg): Promise<void> {
    const row = await this.d.store.get(m.tid);
    if (!row || row.role !== "source" || row.peerDeviceId !== sender) return;
    const p = row.pending.find((x) => x.seg === m.seg);
    if (p) {
      if (m.digest !== p.digest) {
        await this.cancel("DIGEST_MISMATCH");
        this.set({ phase: "failed", error: "The other phone received different data. The transfer was stopped." });
        return;
      }
      row.pending = row.pending.filter((x) => x.seg !== m.seg);
      if (!row.acked.some((a) => a.seg === m.seg)) row.acked.push({ seg: m.seg, digest: p.digest });
      if (p.cursor) row.cursor = p.cursor;
      row.stats = { ...row.stats, segments: row.acked.length };
      row.updatedAt = this.now();
      await this.d.store.save(row);
      this.set({ segments: row.acked.length });
    }
    this.wake(m.tid);
    // The receiver restarted: (re)start from the last confirmed point if we are not running.
    if (m.resume && (row.state === "paused" || row.state === "sending") && !this.running.has(m.tid)) this.startSending(m.tid);
  }

  private async onResult(sender: string, m: HistResultMsg): Promise<void> {
    const row = await this.d.store.get(m.tid);
    if (!row || row.role !== "source" || row.peerDeviceId !== sender) return;
    for (const p of row.pending) await this.d.blobs.delete(p.blobId).catch(() => undefined);
    await this.d.store.delete(m.tid);
    if (m.ok) this.set({ phase: "done", messages: m.messages ?? row.stats.messages, error: null });
    else this.set({ phase: "failed", error: m.error ?? "The other phone could not import the chat history." });
  }

  private async onCancel(sender: string, m: HistCancelMsg): Promise<void> {
    const row = await this.d.store.get(m.tid);
    if (!row || row.peerDeviceId !== sender) return;
    this.cancelled.add(m.tid);
    this.wake(m.tid);
    if (row.role === "source") {
      for (const p of row.pending) await this.d.blobs.delete(p.blobId).catch(() => undefined);
      await this.d.store.delete(m.tid);
    } else {
      await this.rollbackTarget(m.tid);
    }
    this.set({ phase: m.reason === "NO_SPACE" ? "failed" : "cancelled", error: m.reason === "NO_SPACE" ? "The other phone does not have enough free space." : "The other phone cancelled the transfer." });
  }

  // ---------------- both ----------------

  /** Cancel the running transfer on this phone and tell the other one. A receiver removes what it imported. */
  async cancel(reason = "USER"): Promise<void> {
    this.discardScan();
    if (this.qrSession) {
      this.stopReceive();
      return;
    }
    const own = await this.d.ownIdentityStore.get();
    for (const row of await this.d.store.list()) {
      this.cancelled.add(row.transferId);
      this.wake(row.transferId);
      if (row.role === "source") {
        for (const p of row.pending) await this.d.blobs.delete(p.blobId).catch(() => undefined);
        await this.d.store.delete(row.transferId);
      } else {
        await this.rollbackTarget(row.transferId);
      }
      if (own) await this.send(own, row.peerDeviceId, { t: HIST_CANCEL_TYPE, tid: row.transferId, reason }).catch(() => undefined);
    }
    this.set({ ...IDLE, phase: "cancelled" });
  }

  /** After a restart / network loss: continue every unfinished transfer from its last confirmed point. */
  async resume(): Promise<void> {
    const own = await this.d.ownIdentityStore.get();
    if (!own) return;
    for (const row of await this.d.store.list()) {
      if (row.role === "source") {
        if (row.state === "awaiting_accept") {
          if (this.now() - row.createdAt > HIST_QR_TTL_MS * 2) await this.d.store.delete(row.transferId);
          else this.set({ ...IDLE, phase: "waiting", role: "source", transferId: row.transferId, peerDeviceId: row.peerDeviceId, mediaMode: row.mediaMode });
          continue;
        }
        this.cancelled.delete(row.transferId);
        this.startSending(row.transferId);
      } else {
        this.set({ ...IDLE, phase: "receiving", role: "target", transferId: row.transferId, peerDeviceId: row.peerDeviceId, mediaMode: row.mediaMode, segments: row.stats.segments, messages: row.stats.messages, bytes: row.stats.bytes });
        const last = [...row.acked].sort((a, b) => b.seg - a.seg)[0];
        await this.send(own, row.peerDeviceId, { t: HIST_ACK_TYPE, tid: row.transferId, seg: last?.seg ?? -1, ...(last ? { digest: last.digest } : {}), resume: true }).catch(() => undefined);
      }
    }
  }

  /** Reset a finished / failed / cancelled screen state back to idle. */
  dismiss(): void {
    const p = this.ui.getState().phase;
    if (p === "done" || p === "failed" || p === "cancelled") this.set({ ...IDLE });
  }

  /** Signal-channel entry point (own-device control). True when the plaintext was ours (consumed). */
  async handleControl(plaintext: string, ctx: ControlPlaintextContext): Promise<boolean> {
    const m = parseHistMsg(plaintext);
    if (!m) return false;
    const own = await this.d.ownIdentityStore.get();
    // Only another device of this account, over a direct Signal session; anything else is dropped.
    if (!own || ctx.channel !== "direct" || ctx.senderUserId !== own.userId || ctx.senderDeviceId === own.deviceId) return true;
    const sender = ctx.senderDeviceId;
    this.enqueue(async () => {
      switch (m.t) {
        case HIST_KEY_TYPE:
          return this.onKey(own, sender, m);
        case HIST_ACCEPT_TYPE:
          return this.onAccept(own, sender, m.tid, m.sig);
        case HIST_SEGMENT_TYPE:
          return this.onSegment(own, sender, m);
        case HIST_ACK_TYPE:
          return this.onAck(sender, m);
        case HIST_DONE_TYPE:
          return this.onDone(own, sender, m);
        case HIST_RESULT_TYPE:
          return this.onResult(sender, m);
        case HIST_CANCEL_TYPE:
          return this.onCancel(sender, m);
      }
    });
    return true;
  }
}
