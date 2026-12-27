/**
 * Round 4: GET /v1/server/info — the server's stable id, name, minimum app version, key-
 * transparency key and login origin (hints for a new profile), its signed pin-rotation statements
 * and the CA pins it advertises (informational: never trusted without the user's confirmation or a
 * signed rotation).
 */
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import { sanitizeOperatorContact, validateHttpsUrl } from "@/lib/legal";
import { parsePin, type KtWitnessConfig } from "./profile-types";
import type { SignedRotation } from "./pin-rotation";

export type ServerInfo = {
  serverId: string;
  name: string;
  minClientVersion: string | null;
  ktPublicKey: string | null;
  sealedSender?: boolean;
  senderCertPublicKey?: string | null;
  libSignalTrustRootPublicKey?: string | null;
  serverDomain?: string | null;
  ktWitnesses?: KtWitnessConfig[];
  ktWitnessQuorum?: number;
  loginOrigin: string;
  pinRotations: SignedRotation[];
  caPins: string[];
  privacyPolicyUrl?: string | null;
  termsUrl?: string | null;
  operatorContact?: string | null;
};

const UUIDISH = /^[0-9a-fA-F-]{16,64}$/;

export function parseServerInfo(raw: unknown): ServerInfo {
  const o = raw as Record<string, unknown> | null;
  const bad = (why: string) => new Error("Server info is not valid (" + why + ").");
  if (!o || typeof o !== "object") throw bad("shape");
  if (typeof o.serverId !== "string" || !UUIDISH.test(o.serverId)) throw bad("serverId");
  if (typeof o.name !== "string" || o.name.length > 80) throw bad("name");
  if (!(o.minClientVersion == null || (typeof o.minClientVersion === "string" && o.minClientVersion.length <= 32))) throw bad("minClientVersion");
  if (!(o.ktPublicKey == null || (typeof o.ktPublicKey === "string" && o.ktPublicKey.length <= 100))) throw bad("ktPublicKey");
  if (typeof o.loginOrigin !== "string" || o.loginOrigin.length > 100) throw bad("loginOrigin");
  const rot = Array.isArray(o.pinRotations) ? o.pinRotations : [];
  if (rot.length > 32) throw bad("pinRotations");
  const pinRotations: SignedRotation[] = rot.map((r) => {
    const x = r as Record<string, unknown>;
    if (typeof x?.statement !== "string" || typeof x.signerSpki !== "string" || typeof x.signature !== "string") throw bad("rotation");
    if (x.statement.length > 8192 || x.signerSpki.length > 400 || x.signature.length > 200) throw bad("rotation size");
    return { statement: x.statement, signerSpki: x.signerSpki, signature: x.signature };
  });
  const caPins: string[] = [];
  for (const p of Array.isArray(o.caPins) ? o.caPins.slice(0, 8) : []) {
    try {
      caPins.push(parsePin(String(p)));
    } catch {
      /* ignore malformed advertised pins */
    }
  }
  const ktWitnesses: KtWitnessConfig[] = [];
  if (Array.isArray(o.ktWitnesses)) {
    for (const w of o.ktWitnesses.slice(0, 16)) {
      const wr = w as Record<string, unknown> | null;
      if (wr && typeof wr.id === "string" && wr.id.trim().length > 0 && wr.id.length <= 128 && typeof wr.publicKey === "string" && wr.publicKey.trim().length > 0 && wr.publicKey.length <= 100) {
        ktWitnesses.push({ id: wr.id.trim(), publicKey: wr.publicKey.trim() });
      }
    }
  }
  const rawQuorum = typeof o.ktWitnessQuorum === "number" && Number.isSafeInteger(o.ktWitnessQuorum) ? o.ktWitnessQuorum : 0;
  const ktWitnessQuorum = Math.max(0, Math.min(rawQuorum, ktWitnesses.length));

  return {
    serverId: o.serverId.toLowerCase(),
    name: o.name,
    minClientVersion: (o.minClientVersion as string | null | undefined) ?? null,
    ktPublicKey: (o.ktPublicKey as string | null | undefined) ?? null,
    sealedSender: Boolean(o.sealedSender),
    senderCertPublicKey: (o.senderCertPublicKey as string | null | undefined) ?? null,
    libSignalTrustRootPublicKey: (o.libSignalTrustRootPublicKey as string | null | undefined) ?? null,
    serverDomain:
      typeof o.serverDomain === "string"
        ? normalizeServerDomain(o.serverDomain)
        : null,
    ktWitnesses,
    ktWitnessQuorum,
    loginOrigin: o.loginOrigin,
    pinRotations,
    caPins,
    privacyPolicyUrl: validateHttpsUrl(o.privacyPolicyUrl),
    termsUrl: validateHttpsUrl(o.termsUrl),
    operatorContact: sanitizeOperatorContact(o.operatorContact),
  };
}

export type InfoFetch = (url: string) => Promise<{ status: number; text(): Promise<string> }>;

/**
 * GET /v1/server/info URL for a server origin (`https://host`) or an API base that already ends in
 * `/v1` (`https://host/v1`): never produces `/v1/v1`.
 */
export function serverInfoUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
  return base + "/v1/server/info";
}

export async function fetchServerInfo(baseUrl: string, fetchFn: InfoFetch): Promise<ServerInfo> {
  const res = await fetchFn(serverInfoUrl(baseUrl));
  if (res.status === 426) throw Object.assign(new Error("This server needs a newer version of the app."), { code: "UPGRADE_REQUIRED" });
  if (res.status !== 200) throw new Error("The server did not answer as a Gdot server (HTTP " + res.status + ").");
  let json: unknown;
  try {
    json = JSON.parse(await res.text());
  } catch {
    throw new Error("The server did not answer as a Gdot server.");
  }
  return parseServerInfo(json);
}

/** "0.4.0" vs "0.3.0" → 1 (pre-release and build suffixes ignored). */
export function compareVersions(a: string, b: string): number {
  const p = (v: string) => v.trim().split(/[-+]/)[0]!.split(".").map((x) => Number.parseInt(x, 10) || 0);
  const x = p(a);
  const y = p(b);
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}
