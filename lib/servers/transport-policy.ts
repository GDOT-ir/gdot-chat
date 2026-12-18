/**
 * Round 4: may this request go out? Checked by httpFetch and the SignalR client before every
 * connection, so a profile whose trust is not settled never talks to the network.
 *
 *  pinned      → only through the native pinning layer (refused when this build lacks it)
 *  unconfirmed → refused (the user must confirm the server's fingerprint first)
 *  system      → dev builds only
 *  dev-http    → dev builds only (plain http to the dev API, port 5066)
 *  no profile  → dev/test only; release builds talk to their profiles' servers and nothing else
 */
import { isDevBuild } from "./build-defaults";
import { reportTrustBlock, type TrustBlock } from "./pin-status";
import { originOf, type ServerProfile } from "./profile-types";

export type TransportBlockCode = "HTTPS_REQUIRED" | "PINNING_UNAVAILABLE" | "PIN_UNCONFIRMED" | "SYSTEM_TRUST_DEV_ONLY" | "UNKNOWN_SERVER";

const MESSAGES: Record<TransportBlockCode, string> = {
  HTTPS_REQUIRED: "This app only connects to servers over https.",
  PINNING_UNAVAILABLE: "This build of the app cannot check this server's certificate. Update the app.",
  PIN_UNCONFIRMED: "Confirm this server's security fingerprint first.",
  SYSTEM_TRUST_DEV_ONLY: "This server is not pinned. Only development builds may connect without a pin.",
  UNKNOWN_SERVER: "This address is not one of your servers.",
};

export class TransportBlockedError extends Error {
  constructor(readonly code: TransportBlockCode) {
    super(MESSAGES[code]);
    this.name = "TransportBlockedError";
  }
}

export class PinMismatchError extends Error {
  readonly code = "PIN_MISMATCH";
  constructor(
    readonly host: string,
    readonly seenPins: string[],
  ) {
    super("The server's security certificate does not match what this phone trusts.");
    this.name = "PinMismatchError";
  }
}

export type TransportContext = {
  profiles: () => ServerProfile[];
  dev: boolean;
  nativeAvailable: () => boolean;
  platform: string;
};

export function isTestEnv(): boolean {
  return typeof process !== "undefined" && process.env?.NODE_ENV === "test";
}

/** Throws TransportBlockedError when `url` may not be fetched under the current profiles. */
export function checkTransport(url: string, ctx: TransportContext): void {
  let origin: string;
  try {
    origin = originOf(url);
  } catch {
    throw new TransportBlockedError("UNKNOWN_SERVER");
  }
  const p = ctx.profiles().find((x) => {
    try {
      return x.baseUrl && originOf(x.baseUrl) === origin;
    } catch {
      return false;
    }
  });
  const isHttp = url.toLowerCase().startsWith("http://");
  if (!p) {
    if (ctx.dev) return;
    throw new TransportBlockedError(isHttp ? "HTTPS_REQUIRED" : "UNKNOWN_SERVER");
  }
  switch (p.trustMode) {
    case "dev-http":
      if (!ctx.dev) throw new TransportBlockedError("HTTPS_REQUIRED");
      return;
    case "system":
      if (!ctx.dev) throw new TransportBlockedError("SYSTEM_TRUST_DEV_ONLY");
      return;
    case "unconfirmed":
      throw new TransportBlockedError("PIN_UNCONFIRMED");
    case "pinned":
      if (isHttp) throw new TransportBlockedError("HTTPS_REQUIRED");
      // The web build relies on the browser's TLS (documented limit).
      if (ctx.platform === "web") return;
      if (!ctx.nativeAvailable()) throw new TransportBlockedError("PINNING_UNAVAILABLE");
      return;
  }
}

/** checkTransport plus: the active profile's own blocks are reported to the trust gate. */
export function guardTransport(url: string, ctx: TransportContext, activeBaseUrl: string | null): void {
  try {
    checkTransport(url, ctx);
  } catch (e) {
    if (e instanceof TransportBlockedError && activeBaseUrl && e.code !== "UNKNOWN_SERVER") {
      try {
        if (originOf(activeBaseUrl) === originOf(url)) reportTrustBlock({ code: e.code } as TrustBlock);
      } catch {
        /* ignore */
      }
    }
    throw e;
  }
}

export const defaultDevFlag = (): boolean => isDevBuild() || isTestEnv();
