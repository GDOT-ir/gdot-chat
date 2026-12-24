/**
 * Live server E2E tests for SEC-08, SEC-11, SEC-12, and SEC-13 against the real .NET API + Postgres.
 * Spawns an isolated API instance with tight SignalR & rate-limit settings so it never interferes
 * with the shared global-setup API instance.
 */
import * as signalR from "@microsoft/signalr";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, inject } from "vitest";

import { withClientVersionQuery } from "@/lib/api/signalr-client";
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from "@/lib/config";

import { startApi, type ApiInstance } from "./api-process";
import { loginPhone, newMikAccount, newMikPhone } from "./mik-phone";

const CLIENT_HEADERS = { [CLIENT_VERSION_HEADER]: CLIENT_VERSION };

function buildHub(origin: string, accessToken: string): signalR.HubConnection {
  return new signalR.HubConnectionBuilder()
    .withUrl(withClientVersionQuery(origin + "/hubs/messages", CLIENT_VERSION), {
      accessTokenFactory: () => accessToken,
      headers: CLIENT_HEADERS,
      transport: signalR.HttpTransportType.WebSockets | signalR.HttpTransportType.LongPolling,
    })
    .configureLogging(signalR.LogLevel.None)
    .build();
}

describe("SEC-08, SEC-11, SEC-12, SEC-13 hardening (live server E2E)", () => {
  let api: ApiInstance | null = null;

  beforeAll(async () => {
    const pg = inject("pgConnectionString");
    expect(pg).toBeTruthy();
    api = await startApi({
      environment: "Testing",
      connectionString: pg,
      env: {
        Jwt__SigningKey: randomBytes(32).toString("base64"),
        Kt__SigningKey: randomBytes(32).toString("base64"),
        SignalR__MaxConnectionsPerDevice: "2",
        SignalR__MaximumReceiveMessageSizeBytes: "16384",
        RateLimits__KtPublicPermitLimit: "3",
        RateLimits__KtPublicWindowSeconds: "3600",
        RateLimits__UpdatesManifestPermitLimit: "2",
        RateLimits__UpdatesManifestWindowSeconds: "3600",
        RateLimits__PushTokenPermitLimit: "2",
        RateLimits__PushTokenWindowSeconds: "3600",
        RateLimits__PushProbePermitLimit: "2",
        RateLimits__PushProbeWindowSeconds: "3600",
      },
    });
  });

  afterAll(async () => {
    await api?.stop();
  });

  it("SEC-11 & SEC-13: aborts pending-device SignalR, blocks pending device on groups/attachments, and enforces per-device SignalR cap", async () => {
    const srv = api!;
    const account = newMikAccount(srv.apiUrl);
    const activePhone = await newMikPhone();
    await account.create(activePhone);
    const activeAuth = await loginPhone(activePhone, srv.apiUrl);

    const pendingPhone = await newMikPhone();
    await account.addPending(pendingPhone, activePhone);
    const pendingAuth = await loginPhone(pendingPhone, srv.apiUrl);

    const pendingHeaders = {
      Authorization: "Bearer " + pendingAuth.accessToken,
      "Content-Type": "application/json",
      ...CLIENT_HEADERS,
    };

    // SEC-13: pending device gets 403 DEVICE_PENDING on group remove/leave & attachment routes
    const grpId = randomUUID();
    const attId = randomUUID();
    const checks: Array<[string, Promise<Response>]> = [
      [
        "groups.remove",
        fetch(srv.apiUrl + "/groups/" + grpId + "/members/remove", {
          method: "POST",
          headers: pendingHeaders,
          body: JSON.stringify({ userId: randomUUID() }),
        }),
      ],
      [
        "groups.leave",
        fetch(srv.apiUrl + "/groups/" + grpId + "/leave", {
          method: "POST",
          headers: pendingHeaders,
          body: JSON.stringify({}),
        }),
      ],
      [
        "attachments.putChunk",
        fetch(srv.apiUrl + "/attachments/" + attId + "/chunks/0", {
          method: "PUT",
          headers: { Authorization: "Bearer " + pendingAuth.accessToken, ...CLIENT_HEADERS },
          body: new Uint8Array([1, 2, 3, 4]),
        }),
      ],
      [
        "attachments.complete",
        fetch(srv.apiUrl + "/attachments/" + attId + "/complete", {
          method: "POST",
          headers: pendingHeaders,
        }),
      ],
      [
        "attachments.getChunk",
        fetch(srv.apiUrl + "/attachments/" + attId + "/chunks/0", {
          method: "GET",
          headers: pendingHeaders,
        }),
      ],
      [
        "attachments.downloadComplete",
        fetch(srv.apiUrl + "/attachments/" + attId + "/download-complete", {
          method: "POST",
          headers: pendingHeaders,
        }),
      ],
      [
        "attachments.delete",
        fetch(srv.apiUrl + "/attachments/" + attId, {
          method: "DELETE",
          headers: pendingHeaders,
        }),
      ],
    ];

    for (const [label, req] of checks) {
      const res = await req;
      const body = await res.text();
      expect(res.status, label + " status").toBe(403);
      expect(body, label + " body").toContain("DEVICE_PENDING");
    }

    // SEC-11a: pending device SignalR connection is rejected/closed by the server
    const pendingHub = buildHub(srv.origin, pendingAuth.accessToken);
    let pendingClosedResolve!: () => void;
    const pendingClosed = new Promise<void>((r) => {
      pendingClosedResolve = r;
    });
    pendingHub.onclose(() => pendingClosedResolve());

    let startFailed = false;
    try {
      await pendingHub.start();
    } catch {
      startFailed = true;
    }
    if (!startFailed) {
      await Promise.race([
        pendingClosed,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("pending hub did not close")), 10_000)),
      ]);
    }
    expect(pendingHub.state).toBe(signalR.HubConnectionState.Disconnected);
    await pendingHub.stop().catch(() => undefined);

    // SEC-11b: active device per-device cap (= 2) evicts oldest connection when 3rd connects
    const h1 = buildHub(srv.origin, activeAuth.accessToken);
    const h2 = buildHub(srv.origin, activeAuth.accessToken);
    const h3 = buildHub(srv.origin, activeAuth.accessToken);
    try {
      let h1ClosedResolve!: () => void;
      const h1Closed = new Promise<void>((r) => {
        h1ClosedResolve = r;
      });
      h1.onclose(() => h1ClosedResolve());

      await h1.start();
      await h2.start();
      expect(h1.state).toBe(signalR.HubConnectionState.Connected);
      expect(h2.state).toBe(signalR.HubConnectionState.Connected);

      await h3.start();
      await Promise.race([
        h1Closed,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("oldest hub h1 was not evicted")), 10_000)),
      ]);
      expect(h1.state).toBe(signalR.HubConnectionState.Disconnected);
      expect(h2.state).toBe(signalR.HubConnectionState.Connected);
      expect(h3.state).toBe(signalR.HubConnectionState.Connected);
    } finally {
      await Promise.allSettled([h1.stop(), h2.stop(), h3.stop()]);
    }
  });

  it("SEC-12: enforces per-IP 429 rate limits on anonymous KT & Updates endpoints", async () => {
    const srv = api!;

    // kt-public limit = 3
    expect((await fetch(srv.apiUrl + "/kt/public-key", { headers: CLIENT_HEADERS })).status).toBe(200);
    expect((await fetch(srv.apiUrl + "/kt/public-head", { headers: CLIENT_HEADERS })).status).toBe(200);
    expect((await fetch(srv.apiUrl + "/kt/public-key", { headers: CLIENT_HEADERS })).status).toBe(200);
    expect((await fetch(srv.apiUrl + "/kt/public-head", { headers: CLIENT_HEADERS })).status).toBe(429);

    // updates-manifest limit = 2 (returns 404 when Updates:Directory is unconfigured, then 429 on 3rd)
    expect((await fetch(srv.apiUrl + "/updates/manifest", { headers: CLIENT_HEADERS })).status).toBe(404);
    expect((await fetch(srv.apiUrl + "/updates/manifest", { headers: CLIENT_HEADERS })).status).toBe(404);
    expect((await fetch(srv.apiUrl + "/updates/manifest", { headers: CLIENT_HEADERS })).status).toBe(429);
  });

  it("SEC-08: pending device gets 403 on push endpoints; active devices are rate-limited per device", async () => {
    const srv = api!;
    const account = newMikAccount(srv.apiUrl);
    const phoneA = await newMikPhone();
    await account.create(phoneA);
    const authA = await loginPhone(phoneA, srv.apiUrl);

    const pendingPhone = await newMikPhone();
    await account.addPending(pendingPhone, phoneA);
    const pendingAuth = await loginPhone(pendingPhone, srv.apiUrl);

    const otherAccount = newMikAccount(srv.apiUrl);
    const phoneB = await newMikPhone();
    await otherAccount.create(phoneB);
    const authB = await loginPhone(phoneB, srv.apiUrl);

    const headers = (token: string) => ({
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      ...CLIENT_HEADERS,
    });
    const putToken = (token: string) =>
      fetch(srv.apiUrl + "/devices/me/push-token", {
        method: "PUT",
        headers: headers(token),
        body: JSON.stringify({ token: null }),
      });
    const probe = (token: string) =>
      fetch(srv.apiUrl + "/push/probe", { method: "POST", headers: headers(token) });

    // Pending device: 403 DEVICE_PENDING on both endpoints
    for (const [label, req] of [
      ["push-token", putToken(pendingAuth.accessToken)],
      ["push-probe", probe(pendingAuth.accessToken)],
    ] as const) {
      const res = await req;
      expect(res.status, label + " status").toBe(403);
      expect(await res.text(), label + " body").toContain("DEVICE_PENDING");
    }

    // push-token limit = 2 per device
    expect((await putToken(authA.accessToken)).status).toBe(204);
    expect((await putToken(authA.accessToken)).status).toBe(204);
    expect((await putToken(authA.accessToken)).status).toBe(429);
    expect((await putToken(authB.accessToken)).status).toBe(204);

    // push-probe limit = 2 per device
    expect((await probe(authA.accessToken)).status).toBe(200);
    expect((await probe(authA.accessToken)).status).toBe(200);
    expect((await probe(authA.accessToken)).status).toBe(429);
    expect((await probe(authB.accessToken)).status).toBe(200);
  });
});
