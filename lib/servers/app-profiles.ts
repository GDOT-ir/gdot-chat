/**
 * Round 4: the ProfileService wired to the running app (registry in the keychain, requests through
 * httpFetch so the transport guard and native pins apply, native probe and restart).
 */
import { httpFetch } from "@/lib/api/http-fetch";
import { CLIENT_VERSION } from "@/lib/config";

import { activeProfile, profileRegistry, refreshActiveProfile } from "./active-profile";
import { reportTrustBlock } from "./pin-status";
import { ProfileService } from "./profile-service";
import { wipeProfileStorage } from "./profile-wipe";
import { profileWipeIo } from "./profile-wipe-io";
import { clearCandidate, registerCandidate, restartApp, syncPinTable } from "./runtime";
import { fetchServerInfo } from "./server-info";
import { probeServer } from "./tls-pinning";
import { defaultDevFlag } from "./transport-policy";

export function createAppProfiles(hw: { deleteAll(aliases: readonly string[]): Promise<void> }): ProfileService {
  return new ProfileService({
    registry: profileRegistry(),
    now: Date.now,
    dev: defaultDevFlag(),
    clientVersion: CLIENT_VERSION,
    fetchInfo: (baseUrl) => fetchServerInfo(baseUrl, (url) => httpFetch(url, { method: "GET", headers: { Accept: "application/json" }, timeoutMs: 15_000 })),
    probe: probeServer,
    registerCandidate,
    clearCandidate,
    syncPins: () => void syncPinTable(),
    active: activeProfile,
    setActiveInMemory: refreshActiveProfile,
    reportBlock: reportTrustBlock,
    wipeProfile: (id) => wipeProfileStorage(id, profileWipeIo(hw)),
    restart: restartApp,
  });
}
