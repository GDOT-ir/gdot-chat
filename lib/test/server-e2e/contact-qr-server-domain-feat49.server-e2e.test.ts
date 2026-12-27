/**
 * FEAT-49 live server E2E test (isolated fixtures):
 *  - Verifies GET /v1/server/info returns a UUID serverId and a null or valid non-UUID serverDomain.
 *  - Verifies parseServerInfo accepts it and never substitutes serverId into serverDomain.
 *  - Verifies Contact QR created with serverInfo.serverDomain round-trips through
 *    parseContactInviteLink and acceptContactInvite, while a forged QR carrying
 *    serverInfo.serverId as serverDomain is rejected.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { generateDeliveryAccessKey } from "@/lib/crypto/sealed-sender";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import {
  acceptContactInvite,
  createSignedContactInvite,
  encodeContactInviteLink,
  parseContactInviteLink,
} from "@/lib/identity/contact-qr";
import type { IDeviceListStore, StoredDeviceList } from "@/lib/identity/device-list-store";
import { ApiClient } from "@/lib/api/api-client";
import { parseServerInfo } from "@/lib/servers/server-info";
import type { AuthStore } from "@/lib/session/auth-store";
import { newMikUser } from "./mik-phone";

const API_V1_BASE = (process.env.EXPO_PUBLIC_API_URL || "http://127.0.0.1:5066/v1").replace(/\/+$/, "");

describe("FEAT-49 Contact QR real ServerDomain (live server)", () => {
  it("fetches GET /server/info via real ApiClient and round-trips Contact QR without ever embedding UUID serverId", async () => {
    const noopAuth = { getAccessToken: async () => null, getAccessTokenExpiresAt: async () => null, getRefreshToken: async () => null, refresh: async () => null, clear: async () => undefined } as unknown as AuthStore;
    const apiClient = new ApiClient(noopAuth, API_V1_BASE);
    const rawInfo = await apiClient.get<unknown>("/server/info");
    const info = parseServerInfo(rawInfo);
    expect(info.serverId).toMatch(/^[0-9a-f-]{16,64}$/i);
    expect(normalizeServerDomain(info.serverId)).toBeNull();
    if (info.serverDomain !== null && info.serverDomain !== undefined) {
      expect(normalizeServerDomain(info.serverDomain)).toBe(info.serverDomain);
    }

    const suffix = Date.now().toString(36);
    const alice = await newMikUser("feat49a-" + suffix);
    const bob = await newMikUser("feat49b-" + suffix);
    const aliceUserId = alice.acct.accountId;
    const bobUserId = bob.acct.accountId;
    const bobDeviceId = bob.phone.deviceId;

    const bobDk = bytesToBase64(generateDeliveryAccessKey());
    const mikSeed = new Uint8Array(32).fill(49);
    const uskSeed = new Uint8Array(32).fill(66);
    const mikPublic = ed25519.getPublicKey(mikSeed);
    const uskPublic = ed25519.getPublicKey(uskSeed);
    const bobStored = {
      signed: {
        body: new Uint8Array(0),
        signer: { kind: "MIK" },
        sigs: [],
        list: {
          accountId: bobUserId,
          version: 1,
          prevHash: new Uint8Array(32),
          issuedAt: Date.now(),
          mikPublic,
          uskPublic,
          uskCertSig: ed25519.sign(uskPublic, mikSeed),
          policy: { pendingWindowHours: 48, addMode: "pending", removeByDevices: "off" },
          devices: [
            {
              deviceId: bobDeviceId,
              identityKey: new Uint8Array(33),
              dskPublic: new Uint8Array(65),
              dskCert: { kind: "MIK", sig: ed25519.sign(new Uint8Array(32), mikSeed) },
              hwLevel: "SOFTWARE",
              state: "ACTIVE",
              addedInVersion: 1,
              activatesAt: null,
              name: "bob-phone",
            },
          ],
          removed: [],
        },
      },
      listHash: new Uint8Array(32),
      verifiedAt: Date.now(),
    } as unknown as StoredDeviceList;

    const payload = createSignedContactInvite({
      userId: bobUserId,
      serverDomain: info.serverDomain ?? "",
      devices: [{ deviceId: bobDeviceId, dk: bobDk }],
      mikPublic,
      uskSeed,
    });
    expect(payload.serverDomain).toBe(info.serverDomain ?? "");
    expect(payload.serverDomain).not.toBe(info.serverId);

    const link = encodeContactInviteLink(payload);
    const parsed = parseContactInviteLink(link);
    expect(parsed.ok).toBe(true);

    const forgedLink = encodeContactInviteLink({ ...payload, serverDomain: info.serverId });
    expect(parseContactInviteLink(forgedLink)).toEqual({ ok: false, reason: "invalid_format" });

    let savedDomain: string | undefined = "sentinel";
    const remembered: { deviceId: string; key: string }[] = [];
    const accepted = await acceptContactInvite(link, {
      localUserId: aliceUserId,
      peerDirectory: {
        verifiedDevices: async (uid: string) =>
          uid === bobUserId
            ? {
                userId: bobUserId,
                devices: [{ deviceId: bobDeviceId, effectiveState: "ACTIVE", identityKey: new Uint8Array(33), addedInVersion: 1 }],
                withheld: [],
                blocked: null,
                version: 1,
              }
            : { userId: uid, devices: [], withheld: [], blocked: "no_verified_list", version: 0 },
      },
      deviceListStore: {
        latest: async (uid: string) => (uid === bobUserId ? bobStored : null),
      } as unknown as IDeviceListStore,
      rememberPeerDeliveryKey: async (deviceId, keyBase64) => {
        remembered.push({ deviceId, key: keyBase64 });
        return true;
      },
      ensureConversation: async ({ serverDomain }) => {
        savedDomain = serverDomain || undefined;
      },
    });

    expect(accepted.ok).toBe(true);
    expect(remembered).toEqual([{ deviceId: bobDeviceId, key: bobDk }]);
    expect(savedDomain).toBe(info.serverDomain ?? undefined);
    expect(savedDomain).not.toBe(info.serverId);
  });
});
