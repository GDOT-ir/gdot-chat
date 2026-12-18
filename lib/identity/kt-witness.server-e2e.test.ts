/**
 * Server E2E (Round 6 Part 6b): End-to-end Key Transparency witness cosigning using the real
 * standalone witness tool (tools/kt-witness/kt-witness.mjs) against a live GdotChat API,
 * plus simulated split-view rejection via KtForkHook.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, inject, it } from "vitest";

import { KtApi } from "@/lib/api/kt-api";
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from "@/lib/config";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { IdentityAlertStore } from "@/lib/identity/identity-alerts";
import { KtVerifier, MemoryKtStateStore } from "@/lib/identity/kt-verifier";
import { ed25519PublicFromSeed } from "@/lib/identity/signatures";
import { fetchServerInfo } from "@/lib/servers/server-info";
import { startApi, type ApiInstance } from "@/lib/test/server-e2e/api-process";
import { createClientStack } from "@/lib/test/server-e2e/client-stack";

import { cosignOnceFromServer, initWitnessKey } from "../../tools/kt-witness/kt-witness.mjs";

const T = 120_000;

describe("Round 6 Part 6b: KT Witnesses (server E2E)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-kt-witness-e2e-"));
  let api: ApiInstance | null = null;

  afterAll(async () => {
    await api?.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it(
    "cosigns checkpoint via standalone witness tool, verifies M-of-N quorum on client, and rejects split-view via KtForkHook",
    async () => {
      const repoRoot = path.resolve(__dirname, "../..");
      const w1KeyPath = path.join(tmpDir, "w1.key");
      const w2KeyPath = path.join(tmpDir, "w2.key");
      const w1StatePath = path.join(tmpDir, "w1-state.json");
      const w2StatePath = path.join(tmpDir, "w2-state.json");

      const w1 = initWitnessKey({ keyPath: w1KeyPath, repoRoot });
      const w2 = initWitnessKey({ keyPath: w2KeyPath, repoRoot });

      const ktSeed = crypto.randomBytes(32);
      const ktPub = ed25519PublicFromSeed(ktSeed);
      const ktPubB64 = bytesToBase64(ktPub);

      api = await startApi({
        environment: "Testing",
        connectionString: inject("pgConnectionString"),
        env: {
          Jwt__SigningKey: crypto.randomBytes(32).toString("hex"),
          Kt__SigningKey: ktSeed.toString("base64"),
          Kt__Witnesses__0__Id: "witness-1",
          Kt__Witnesses__0__PublicKey: w1.publicKeyBase64,
          Kt__Witnesses__1__Id: "witness-2",
          Kt__Witnesses__1__PublicKey: w2.publicKeyBase64,
          Kt__WitnessQuorum: "2",
          GDOT_TEST_HOOKS: "1",
        },
      });

      const info = await fetchServerInfo(api.origin, (url) =>
        fetch(url, { headers: { [CLIENT_VERSION_HEADER]: CLIENT_VERSION } }),
      );
      expect(info.ktPublicKey).toBe(ktPubB64);
      expect(info.ktWitnesses).toHaveLength(2);
      expect(info.ktWitnessQuorum).toBe(2);

      // Register an authenticated user on this witness-configured server
      const viewer = await createClientStack("ktw-viewer", { baseUrl: api.apiUrl, ktPublicKey: ktPub });
      const alerts = new IdentityAlertStore();
      const verifier = new KtVerifier({
        source: new KtApi(viewer.apiClient),
        publicKey: ktPub,
        state: new MemoryKtStateStore(),
        alerts,
        witnessPolicy: () => ({
          serverId: info.serverId,
          witnesses: info.ktWitnesses ?? [],
          quorum: info.ktWitnessQuorum ?? 0,
        }),
      });

      // 1. Before witnesses cosign, quorum fails closed (head not adopted)
      expect(await verifier.refreshHead()).toBe("unwitnessed");
      expect(verifier.witnessStatus().state).toBe("quorum_failed");
      expect(verifier.canMakeNewTrustDecision()).toBe(false);
      expect(verifier.cachedHead()).toBeNull();
      expect(alerts.list("kt_witness_quorum_failed").length).toBeGreaterThan(0);

      // 2. Run standalone witness tool for both witnesses (pushing cosignatures to server)
      const fetchWithClientHeader = (url: string, init?: RequestInit) =>
        fetch(url, {
          ...init,
          headers: { ...(init?.headers ?? {}), [CLIENT_VERSION_HEADER]: CLIENT_VERSION },
        });

      const r1 = await cosignOnceFromServer({
        serverUrl: api.origin,
        ktPublicKeyBase64: ktPubB64,
        witnessId: "witness-1",
        keyPath: w1KeyPath,
        statePath: w1StatePath,
        serverId: info.serverId,
        push: true,
        fetchFn: fetchWithClientHeader,
      });
      expect(r1.ok).toBe(true);

      // Still only 1 of 2 witnesses -> quorum still fails
      expect(await verifier.refreshHead()).toBe("unwitnessed");
      expect(verifier.witnessStatus().freshCount).toBe(1);

      const r2 = await cosignOnceFromServer({
        serverUrl: api.origin,
        ktPublicKeyBase64: ktPubB64,
        witnessId: "witness-2",
        keyPath: w2KeyPath,
        statePath: w2StatePath,
        serverId: info.serverId,
        push: true,
        fetchFn: fetchWithClientHeader,
      });
      expect(r2.ok).toBe(true);

      // 3. With 2-of-2 fresh cosignatures, client verifies & adopts the head
      expect(await verifier.refreshHead()).toBe("ok");
      expect(verifier.witnessStatus().state).toBe("verified");
      expect(verifier.witnessStatus().freshCount).toBe(2);
      expect(verifier.canMakeNewTrustDecision()).toBe(true);
      const adoptedSize = verifier.cachedHead()!.treeSize;
      expect(adoptedSize).toBeGreaterThanOrEqual(1);

      // 4. Simulate hostile server split-view via KtForkHook
      const forkRes = await fetch(`${api.apiUrl}/test-hooks/kt/fork`, {
        method: "POST",
        headers: { "Content-Type": "application/json", [CLIENT_VERSION_HEADER]: CLIENT_VERSION },
        body: JSON.stringify({ viewerUserIds: [viewer.userId] }),
      });
      expect(forkRes.ok).toBe(true);

      try {
        // Forked view has a different root & zero valid witness cosignatures -> rejected!
        const forkedResult = await verifier.refreshHead();
        expect(["unwitnessed", "fork"]).toContain(forkedResult);
        expect(verifier.witnessStatus().state).toBe("quorum_failed");
        expect(verifier.canMakeNewTrustDecision()).toBe(false);
        expect(verifier.cachedHead()!.treeSize).toBe(adoptedSize);
      } finally {
        await fetch(`${api.apiUrl}/test-hooks/kt/unfork`, {
          method: "POST",
          headers: { "Content-Type": "application/json", [CLIENT_VERSION_HEADER]: CLIENT_VERSION },
          body: JSON.stringify({ viewerUserIds: [viewer.userId] }),
        });
      }
    },
    T,
  );
});
