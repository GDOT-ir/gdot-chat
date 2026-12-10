/**
 * In-process stand-in for the server's identity endpoints, for unit / API-level tests of the
 * client flows: POST /accounts (genesis validation, username uniqueness), device-list submits
 * (full transition validation), GET device-lists, and the challenge login (checks BOTH the
 * identity-key XEdDSA signature and the hardware DSK P-256 signature against the latest list).
 * Errors are ApiErrors with the server's status codes. One instance per test (isolated).
 */
import { webcrypto } from "node:crypto";
import type {
  CreateAccountResult,
  DeviceBundlePayload,
  RecoveryLookupDto,
  StoredDeviceListDto,
  SubmitDeviceListResult,
  UsernameAvailability,
} from "@/lib/api/accounts-api";
import { ApiError } from "@/lib/api/api-client";
import type { AuthResult } from "@/lib/api/api-types";
import type { LoginChallenge, VerifyChallengeRequest } from "@/lib/api/auth-api";
import { loginChallengeMessage } from "@/lib/auth/challenge-login";
import { isValidUsername, normalizeUsername } from "@/lib/auth/username";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { getSignalCurve } from "@/lib/crypto/init-signal";
import { sha256 } from "@noble/hashes/sha256";

import type { CosignRequestDto, CreateLinkSessionBody, LinkSessionDto, LinkSessionResultDto } from "@/lib/api/link-sessions-api";
import { bytesEqual, bytesToHex, compareBytes, uuidToBytes } from "@/lib/identity/bytes";
import { decodeDeviceList, decodeSignedDeviceList, encodeSignedDeviceList } from "@/lib/identity/codec";
import { listHash, listSigMessage } from "@/lib/identity/hash";
import { verifyP256 } from "@/lib/identity/signatures";
import { validateGenesis, validateTransition } from "@/lib/identity/transition";
import type { SignedDeviceList } from "@/lib/identity/types";

// Server-side ids: keep a Node generator so tests can hide the global crypto.randomUUID (Hermes simulation).
const serverRandomUUID = webcrypto.randomUUID.bind(webcrypto);

function ab(b: Uint8Array): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

export class FakeIdentityServer {
  readonly origin: string;
  private readonly usernames = new Map<string, string>();
  private readonly chains = new Map<string, SignedDeviceList[]>();
  private readonly deviceOwner = new Map<string, string>();
  private readonly challenges = new Map<string, { deviceId: string; nonce: Uint8Array; issuedAtMs: number }>();
  readonly bundles = new Map<string, DeviceBundlePayload>();
  /** Every request, for assertions (no secrets are ever sent). */
  readonly log: { op: string; body?: unknown }[] = [];
  /** Refresh / access tokens that the "server" accepts. */
  readonly liveRefresh = new Set<string>();
  readonly liveAccess = new Set<string>();

  constructor(opts?: { origin?: string }) {
    this.origin = opts?.origin ?? "gdot-chat";
  }

  usernameTaken(name: string): boolean {
    return this.usernames.has(normalizeUsername(name));
  }

  chain(userId: string): SignedDeviceList[] {
    return [...(this.chains.get(userId) ?? [])];
  }

  /** Server-side revocation shortcut (as if a MIK list removed the device). */
  forgetDevice(deviceId: string): void {
    this.deviceOwner.delete(deviceId);
  }

  readonly accountsApi = {
    createAccount: async (body: { username: string; signedDeviceListBase64: string; device: DeviceBundlePayload }): Promise<CreateAccountResult> => {
      this.log.push({ op: "createAccount", body });
      const username = normalizeUsername(body.username);
      if (!isValidUsername(username)) throw new ApiError("BAD_USERNAME", 400);
      const signed = decodeSignedDeviceList(base64ToBytes(body.signedDeviceListBase64));
      const g = validateGenesis(signed);
      if (!g.ok) throw new ApiError(g.code, 400);
      if (signed.list.devices.length !== 1 || signed.list.devices[0]!.deviceId !== body.device.deviceId)
        throw new ApiError("BAD_FIRST_DEVICE", 400);
      if (this.usernames.has(username)) throw new ApiError("Username already taken", 409);
      const userId = signed.list.accountId;
      this.usernames.set(username, userId);
      this.chains.set(userId, [signed]);
      this.deviceOwner.set(body.device.deviceId, userId);
      this.bundles.set(body.device.deviceId, body.device);
      return { userId, deviceId: body.device.deviceId, deviceListVersion: 1, listHashBase64: bytesToBase64(listHash(signed.body)) };
    },
    submitDeviceList: async (
      userId: string,
      body: { signedDeviceListBase64: string; addedDevices?: DeviceBundlePayload[] },
    ): Promise<SubmitDeviceListResult> => {
      this.log.push({ op: "submitDeviceList", body });
      const chain = this.chains.get(userId);
      if (!chain) throw new ApiError("unknown account", 404);
      const next = decodeSignedDeviceList(base64ToBytes(body.signedDeviceListBase64));
      const prev = chain[chain.length - 1]!;
      const r = validateTransition(prev, next);
      if (!r.ok) throw new ApiError(r.code, 400);
      // Same as DeviceListService: exactly one bundle per added or re-keyed (new identity key) device.
      const prevById = new Map(prev.list.devices.map((d) => [d.deviceId, d]));
      const needBundle = new Set(
        next.list.devices
          .filter((d) => {
            const o = prevById.get(d.deviceId);
            return !o || !bytesEqual(o.identityKey, d.identityKey);
          })
          .map((d) => d.deviceId),
      );
      const bundleIds = (body.addedDevices ?? []).map((b) => b.deviceId);
      if (new Set(bundleIds).size !== bundleIds.length || bundleIds.length !== needBundle.size || bundleIds.some((id) => !needBundle.has(id)))
        throw new ApiError("BUNDLES_MISMATCH", 400);
      chain.push(next);
      for (const d of next.list.devices) this.deviceOwner.set(d.deviceId, userId);
      for (const rm of next.list.removed) this.deviceOwner.delete(rm.deviceId);
      for (const b of body.addedDevices ?? []) this.bundles.set(b.deviceId, b);
      return { userId, version: next.list.version, listHashBase64: bytesToBase64(listHash(next.body)) };
    },
    usernameAvailable: async (raw: string): Promise<UsernameAvailability> => {
      this.log.push({ op: "usernameAvailable" });
      const username = normalizeUsername(raw);
      if (!isValidUsername(username)) return { username, available: false, reason: "invalid" };
      return this.usernames.has(username) ? { username, available: false, reason: "taken" } : { username, available: true, reason: null };
    },
    /** Step 10 recovery: account + current list for a MIK public key; 404 when none. */
    recoveryLookup: async (mikPublicBase64: string): Promise<RecoveryLookupDto> => {
      this.log.push({ op: "recoveryLookup" });
      let mik: Uint8Array;
      try {
        mik = base64ToBytes(mikPublicBase64);
      } catch {
        throw new ApiError("BAD_BASE64", 400);
      }
      if (mik.length !== 32) throw new ApiError("BAD_MIK", 400);
      for (const [userId, chain] of this.chains) {
        const cur = chain[chain.length - 1]!;
        if (!bytesEqual(cur.list.mikPublic, mik)) continue;
        const username = [...this.usernames].find(([, id]) => id === userId)?.[0] ?? "";
        return { userId, username, version: cur.list.version, signedDeviceListBase64: bytesToBase64(encodeSignedDeviceList(cur.body, cur.signer, cur.sigs)) };
      }
      throw new ApiError("No account for this recovery code", 404);
    },
    getDeviceLists: async (userId: string, fromVersion = 1): Promise<StoredDeviceListDto[]> =>
      (this.chains.get(userId) ?? [])
        .filter((s) => s.list.version >= fromVersion)
        .map((s) => ({
          version: s.list.version,
          listHashBase64: bytesToBase64(listHash(s.body)),
          signedDeviceListBase64: bytesToBase64(encodeSignedDeviceList(s.body, s.signer, s.sigs)),
          issuedAt: s.list.issuedAt,
        })),
  };

  /**
   * Link sessions (step 8), in memory: same rules as the server for what the client relies on —
   * secret hash check, read-once approved result (then 410), expiry (`expireLink`), approve =
   * device-list transition that must add exactly the session's device, cosign = DSK2 list.
   */
  readonly links = new Map<
    string,
    {
      body: CreateLinkSessionBody;
      deviceId: string;
      expiresAt: number;
      status: "waiting" | "cosign_pending" | "approved";
      userId: string | null;
      sealed: string | null;
      consumed: boolean;
      draft?: { body: string; firstSig: string; firstDeviceId: string; userId: string };
    }
  >();

  expireLink(linkId: string): void {
    const l = this.links.get(linkId);
    if (l) l.expiresAt = 0;
  }

  private link(linkId: string, secretBase64: string) {
    const l = this.links.get(linkId);
    if (!l || l.expiresAt <= Date.now()) throw new ApiError("link session not found", 404);
    if (!bytesEqual(sha256(base64ToBytes(secretBase64)), base64ToBytes(l.body.secretHashBase64))) throw new ApiError("link session not found", 404);
    return l;
  }

  private linkDto(linkId: string): LinkSessionDto {
    const l = this.links.get(linkId)!;
    return {
      linkId,
      deviceId: l.deviceId,
      registrationId: l.body.device.registrationId,
      identityKeyBase64: l.body.identityKeyBase64,
      dskPublicBase64: l.body.dskPublicBase64,
      hwLevel: l.body.hwLevel,
      ephemeralPublicBase64: l.body.ephemeralPublicBase64,
      expiresAt: new Date(l.expiresAt).toISOString(),
      status: l.status,
    };
  }

  private checkAddsLinkDevice(userId: string, nextBody: Uint8Array, deviceId: string) {
    const chain = this.chains.get(userId);
    if (!chain) throw new ApiError("NOT_YOUR_ACCOUNT", 403);
    const list = decodeDeviceList(nextBody);
    const prev = chain[chain.length - 1]!.list;
    const added = list.devices.filter((d) => !prev.devices.some((p) => p.deviceId === d.deviceId));
    if (added.length !== 1) throw new ApiError("LINK_DEVICE_MISSING", 400);
    if (added[0]!.deviceId !== deviceId) throw new ApiError("LINK_DEVICE_MISMATCH", 400);
  }

  readonly linkSessionsApi = {
    create: async (body: CreateLinkSessionBody) => {
      this.log.push({ op: "linkCreate", body });
      const linkId = serverRandomUUID();
      this.links.set(linkId, {
        body,
        deviceId: body.device.deviceId.toLowerCase(),
        expiresAt: Date.now() + 5 * 60_000,
        status: "waiting",
        userId: null,
        sealed: null,
        consumed: false,
      });
      return { linkId, expiresAt: new Date(Date.now() + 5 * 60_000).toISOString() };
    },
    result: async (linkId: string, secretBase64: string): Promise<LinkSessionResultDto> => {
      const l = this.links.get(linkId);
      if (l?.consumed) throw new ApiError("gone", 410);
      const s = this.link(linkId, secretBase64);
      if (s.status !== "approved") return { status: s.status, userId: null, approvalCiphertextBase64: null };
      s.consumed = true;
      return { status: "approved", userId: s.userId, approvalCiphertextBase64: s.sealed };
    },
    get: async (linkId: string, secretBase64: string): Promise<LinkSessionDto> => {
      const l = this.link(linkId, secretBase64);
      if (l.status === "approved") throw new ApiError("gone", 410);
      return this.linkDto(linkId);
    },
    approve: async (linkId: string, body: { secretBase64: string; signedDeviceListBase64: string; approvalCiphertextBase64: string }) => {
      this.log.push({ op: "linkApprove", body });
      const l = this.link(linkId, body.secretBase64);
      if (l.status === "approved") throw new ApiError("gone", 410);
      const next = decodeSignedDeviceList(base64ToBytes(body.signedDeviceListBase64));
      const userId = next.list.accountId;
      this.checkAddsLinkDevice(userId, next.body, l.deviceId);
      const res = await this.accountsApi.submitDeviceList(userId, { signedDeviceListBase64: body.signedDeviceListBase64, addedDevices: [l.body.device] });
      Object.assign(l, { status: "approved", userId, sealed: body.approvalCiphertextBase64 });
      return res;
    },
    cosignDraft: async (
      linkId: string,
      body: { secretBase64: string; draftBodyBase64: string; firstSignatureBase64: string; approvalCiphertextBase64: string },
    ) => {
      this.log.push({ op: "linkCosignDraft", body });
      const l = this.link(linkId, body.secretBase64);
      const draft = base64ToBytes(body.draftBodyBase64);
      const userId = decodeDeviceList(draft).accountId;
      this.checkAddsLinkDevice(userId, draft, l.deviceId);
      const prev = this.chains.get(userId)!.at(-1)!.list;
      const first = prev.devices.find((d) => verifyP256(d.dskPublic, listSigMessage(draft), base64ToBytes(body.firstSignatureBase64)));
      if (!first) throw new ApiError("BAD_SIGNATURE", 400);
      l.status = "cosign_pending";
      l.sealed = body.approvalCiphertextBase64;
      l.draft = { body: body.draftBodyBase64, firstSig: body.firstSignatureBase64, firstDeviceId: first.deviceId, userId };
    },
    cosignRequests: async (): Promise<CosignRequestDto[]> =>
      [...this.links.entries()]
        .filter(([, l]) => l.status === "cosign_pending" && l.draft && l.expiresAt > Date.now())
        .map(([linkId, l]) => ({
          linkId,
          firstDeviceId: l.draft!.firstDeviceId,
          draftBodyBase64: l.draft!.body,
          firstSignatureBase64: l.draft!.firstSig,
          newDevice: this.linkDto(linkId),
        })),
    cosign: async (linkId: string, signatureBase64: string) => {
      this.log.push({ op: "linkCosign", body: { linkId } });
      const l = this.links.get(linkId);
      if (!l?.draft || l.status !== "cosign_pending") throw new ApiError("not found", 404);
      const draft = base64ToBytes(l.draft.body);
      const prev = this.chains.get(l.draft.userId)!.at(-1)!.list;
      const second = prev.devices.find(
        (d) => d.deviceId !== l.draft!.firstDeviceId && verifyP256(d.dskPublic, listSigMessage(draft), base64ToBytes(signatureBase64)),
      );
      if (!second) throw new ApiError("BAD_SIGNATURE", 400);
      const pairs = [
        { id: l.draft.firstDeviceId, sig: base64ToBytes(l.draft.firstSig) },
        { id: second.deviceId, sig: base64ToBytes(signatureBase64) },
      ].sort((a, b) => compareBytes(uuidToBytes(a.id), uuidToBytes(b.id)));
      const wire = encodeSignedDeviceList(draft, { kind: "DSK2", deviceIdA: pairs[0]!.id, deviceIdB: pairs[1]!.id }, pairs.map((p) => p.sig));
      const res = await this.accountsApi.submitDeviceList(l.draft.userId, { signedDeviceListBase64: bytesToBase64(wire), addedDevices: [l.body.device] });
      Object.assign(l, { status: "approved", userId: l.draft.userId });
      return res;
    },
  };

  readonly authApi = {
    createChallenge: async (deviceId: string): Promise<LoginChallenge> => {
      this.log.push({ op: "createChallenge", body: { deviceId } });
      const challengeId = serverRandomUUID();
      const nonce = crypto.getRandomValues(new Uint8Array(32));
      const issuedAtMs = Date.now();
      this.challenges.set(challengeId, { deviceId, nonce, issuedAtMs });
      return { challengeId, nonceBase64: bytesToBase64(nonce), issuedAtMs, expiresAtMs: issuedAtMs + 120_000, origin: this.origin };
    },
    verifyChallenge: async (req: VerifyChallengeRequest): Promise<AuthResult> => {
      this.log.push({ op: "verifyChallenge", body: req });
      const ch = this.challenges.get(req.challengeId);
      this.challenges.delete(req.challengeId); // single use
      if (!ch || ch.deviceId !== req.deviceId || bytesToHex(base64ToBytes(req.nonceBase64)) !== bytesToHex(ch.nonce))
        throw new ApiError("Unauthorized", 401);
      const userId = this.deviceOwner.get(req.deviceId);
      const chain = userId ? this.chains.get(userId) : undefined;
      const entry = chain?.[chain.length - 1]!.list.devices.find((d) => d.deviceId === req.deviceId);
      // Pending devices may log in (round-3 decision 2); removed ones may not.
      if (!userId || !entry) throw new ApiError("Unauthorized", 401);
      const msg = loginChallengeMessage(ch.nonce, req.deviceId, this.origin, ch.issuedAtMs);
      const curve = await getSignalCurve();
      const idInvalid = curve.verifySignature(ab(entry.identityKey), ab(msg), ab(base64ToBytes(req.identitySignatureBase64)));
      const dskOk = verifyP256(entry.dskPublic, msg, base64ToBytes(req.dskSignatureBase64));
      if (idInvalid !== false || !dskOk) throw new ApiError("Unauthorized", 401);
      return this.issue(userId, req.deviceId);
    },
  };

  private readonly tokenOwner = new Map<string, { userId: string; deviceId: string }>();

  private issue(userId: string, deviceId: string): AuthResult {
    const refreshToken = `r.${serverRandomUUID()}`;
    const accessToken = `a.${serverRandomUUID()}`;
    this.liveRefresh.add(refreshToken);
    this.liveAccess.add(accessToken);
    this.tokenOwner.set(refreshToken, { userId, deviceId });
    return { accessToken, refreshToken, accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(), userId, deviceId };
  }

  /**
   * HTTP router for `httpFetch` mocks: the real ApiClient / AuthApi / AccountsApi talk to this
   * fake over "HTTP" (paths, methods, JSON bodies, status codes, bearer tokens).
   */
  async handle(url: string, init: { method: string; headers: Record<string, string>; body?: unknown }) {
    const path = new URL(url).pathname.replace(/^\/v1/, "");
    const body = typeof init.body === "string" && init.body.length ? JSON.parse(init.body) : undefined;
    const reply = (status: number, value?: unknown) => ({
      status,
      statusText: String(status),
      text: async () => (value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value)),
      bytes: async () => new Uint8Array(),
    });
    try {
      let m: RegExpMatchArray | null;
      if (init.method === "POST" && path === "/accounts") return reply(201, await this.accountsApi.createAccount(body));
      if ((m = path.match(/^\/accounts\/([^/]+)\/device-lists$/))) {
        if (init.method === "POST") return reply(200, await this.accountsApi.submitDeviceList(m[1]!, body));
        return reply(200, await this.accountsApi.getDeviceLists(m[1]!, 1));
      }
      const q = new URL(url).searchParams;
      if (init.method === "GET" && path === "/accounts/username-available")
        return reply(200, await this.accountsApi.usernameAvailable(q.get("username") ?? ""));
      if (init.method === "GET" && path === "/accounts/recovery") return reply(200, await this.accountsApi.recoveryLookup(q.get("mik") ?? ""));
      if (init.method === "POST" && path === "/auth/challenge") return reply(200, await this.authApi.createChallenge(body.deviceId));
      if (init.method === "POST" && path === "/auth/verify") return reply(200, await this.authApi.verifyChallenge(body));
      if (init.method === "POST" && path === "/auth/refresh") {
        this.log.push({ op: "refresh" });
        const owner = this.tokenOwner.get(body?.refreshToken);
        if (!owner || !this.liveRefresh.delete(body.refreshToken)) return reply(401, "invalid refresh token");
        return reply(200, this.issue(owner.userId, owner.deviceId));
      }
      if (init.method === "GET" && path === "/devices/me") {
        const token = (init.headers.Authorization ?? "").replace(/^Bearer /, "");
        if (!this.liveAccess.has(token)) return reply(401, "unauthorized");
        return reply(200, []);
      }
      return reply(404, "not found");
    } catch (e) {
      if (e instanceof ApiError) return reply(e.status, e.message);
      throw e;
    }
  }
}
