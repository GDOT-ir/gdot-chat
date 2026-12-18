import { ed25519 } from "@noble/curves/ed25519";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { describe, expect, it, vi } from "vitest";

import type { GdotApkUpdaterNative } from "../../modules/gdot-apk-updater/src/types";
import { UpdateService } from "@/lib/updates/update-service";

function makeNative(overrides: Partial<GdotApkUpdaterNative> = {}): GdotApkUpdaterNative {
  return {
    isSupported: () => true,
    getInstalledVersionCode: () => 2,
    canRequestPackageInstalls: () => true,
    openUnknownAppSourcesSettings: vi.fn(async () => true),
    downloadAndVerifyApk: vi.fn(async (_url, vc, sha, size) => ({
      localPath: `/cache/updates/gdot-update-${vc}.apk`,
      sha256Hex: sha,
      sizeBytes: size,
    })),
    installApk: vi.fn(async () => true),
    clearCachedUpdates: vi.fn(async () => 1),
    ...overrides,
  };
}

function makeSignedManifest(versionCode: number) {
  const seed = ed25519.utils.randomPrivateKey();
  const pub = bytesToBase64(ed25519.getPublicKey(seed));
  const sha = "b".repeat(64);
  const statement = JSON.stringify({
    type: "gdot/apk-update/v1",
    channel: "stable",
    versionName: `0.${versionCode}.0`,
    versionCode,
    minSupportedVersionCode: 1,
    apkSha256: sha,
    apkSizeBytes: 1024,
    apkPath: `/v1/updates/apk/${versionCode}`,
    publishedAt: "2026-12-20T12:00:00Z",
    releaseNotes: "Security fix",
  });
  const signature = bytesToBase64(ed25519.sign(new TextEncoder().encode(statement), seed));
  return { pub, envelope: { statement, signature }, sha };
}

describe("UpdateService", () => {
  it("runs check -> download -> install end-to-end", async () => {
    const { pub, envelope } = makeSignedManifest(5);
    const native = makeNative();
    const fetchFn = vi.fn(async () => new Response(JSON.stringify(envelope), { status: 200 })) as unknown as typeof fetch;

    const svc = new UpdateService({
      apiBaseUrl: "https://chat.example.org/v1",
      currentVersionName: "0.3.0",
      fallbackVersionCode: 1,
      updateSigningPublicKeyBase64: pub,
      nativeModule: native,
      fetchFn,
    });

    const s1 = await svc.checkForUpdate();
    expect(s1.status).toBe("available");
    expect(s1.available?.versionCode).toBe(5);

    const s2 = await svc.downloadUpdate();
    expect(s2.status).toBe("ready_to_install");
    expect(s2.downloadedPath).toBe("/cache/updates/gdot-update-5.apk");

    const installed = await svc.installDownloadedUpdate();
    expect(installed).toBe(true);
    expect(native.installApk).toHaveBeenCalledWith("/cache/updates/gdot-update-5.apk");
  });

  it("treats 404 from /v1/updates/manifest as up_to_date", async () => {
    const { pub } = makeSignedManifest(5);
    const svc = new UpdateService({
      apiBaseUrl: "https://chat.example.org/v1",
      currentVersionName: "0.3.0",
      fallbackVersionCode: 1,
      updateSigningPublicKeyBase64: pub,
      nativeModule: makeNative(),
      fetchFn: vi.fn(async () => new Response(null, { status: 404 })) as unknown as typeof fetch,
    });

    const s = await svc.checkForUpdate();
    expect(s.status).toBe("up_to_date");
    expect(s.error).toBeNull();
  });

  it("opens Android unknown-sources settings when install permission is missing", async () => {
    const { pub, envelope } = makeSignedManifest(5);
    const native = makeNative({ canRequestPackageInstalls: () => false });
    const svc = new UpdateService({
      apiBaseUrl: "https://chat.example.org/v1",
      currentVersionName: "0.3.0",
      fallbackVersionCode: 1,
      updateSigningPublicKeyBase64: pub,
      nativeModule: native,
      fetchFn: vi.fn(async () => new Response(JSON.stringify(envelope), { status: 200 })) as unknown as typeof fetch,
    });

    await svc.checkForUpdate();
    await svc.downloadUpdate();
    const installed = await svc.installDownloadedUpdate();
    expect(installed).toBe(false);
    expect(svc.getState().status).toBe("needs_permission");
    expect(native.openUnknownAppSourcesSettings).toHaveBeenCalledTimes(1);
  });

  it("clears cached updates on SHA-256 mismatch from native layer", async () => {
    const { pub, envelope } = makeSignedManifest(5);
    const native = makeNative({
      downloadAndVerifyApk: vi.fn(async () => ({
        localPath: "/cache/updates/gdot-update-5.apk",
        sha256Hex: "0".repeat(64),
        sizeBytes: 1024,
      })),
    });
    const svc = new UpdateService({
      apiBaseUrl: "https://chat.example.org/v1",
      currentVersionName: "0.3.0",
      fallbackVersionCode: 1,
      updateSigningPublicKeyBase64: pub,
      nativeModule: native,
      fetchFn: vi.fn(async () => new Response(JSON.stringify(envelope), { status: 200 })) as unknown as typeof fetch,
    });

    await svc.checkForUpdate();
    const s = await svc.downloadUpdate();
    expect(s.status).toBe("error");
    expect(native.clearCachedUpdates).toHaveBeenCalled();
  });
});
