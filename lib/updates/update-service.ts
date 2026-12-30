import nativeApkUpdater, { type GdotApkUpdaterNative } from "gdot-apk-updater";

import {
  selectApkForAbis,
  verifySignedUpdateManifest,
  type VerifiedUpdateManifest,
} from "@/lib/updates/update-manifest";

export type UpdateStatus =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "ready_to_install"
  | "needs_permission"
  | "error";

export type UpdateState = {
  status: UpdateStatus;
  currentVersionName: string;
  currentVersionCode: number;
  available: VerifiedUpdateManifest | null;
  downloadedPath: string | null;
  lastCheckedAt: number | null;
  error: string | null;
  supported: boolean;
};

export type UpdateServiceDeps = {
  apiBaseUrl: string;
  currentVersionName: string;
  fallbackVersionCode: number;
  updateSigningPublicKeyBase64: string | null;
  channel?: string;
  nativeModule?: GdotApkUpdaterNative | null;
  fetchFn?: typeof fetch;
};

export class UpdateService {
  private readonly apiOrigin: string;
  private readonly channel: string;
  private readonly native: GdotApkUpdaterNative | null;
  private readonly fetchFn: typeof fetch;
  private readonly listeners = new Set<(state: UpdateState) => void>();
  private state: UpdateState;

  constructor(private readonly deps: UpdateServiceDeps) {
    this.apiOrigin = deps.apiBaseUrl.replace(/\/v1\/?$/, "");
    this.channel = deps.channel ?? "stable";
    this.native = deps.nativeModule !== undefined ? deps.nativeModule : nativeApkUpdater;
    this.fetchFn = deps.fetchFn ?? fetch;

    const nativeCode = this.native?.isSupported() ? this.native.getInstalledVersionCode() : 0;
    const currentVersionCode = nativeCode > 0 ? nativeCode : deps.fallbackVersionCode;

    this.state = {
      status: "idle",
      currentVersionName: deps.currentVersionName,
      currentVersionCode,
      available: null,
      downloadedPath: null,
      lastCheckedAt: null,
      error: null,
      supported: Boolean(this.native?.isSupported()),
    };
  }

  getState(): UpdateState {
    return this.state;
  }

  subscribe(listener: (state: UpdateState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  async checkForUpdate(): Promise<UpdateState> {
    this.emit({ status: "checking", error: null });
    try {
      const url = `${this.apiOrigin}/v1/updates/manifest?channel=${encodeURIComponent(this.channel)}`;
      const res = await this.fetchFn(url, {
        method: "GET",
        headers: { Accept: "application/json" },
      });

      if (res.status === 404) {
        this.emit({
          status: "up_to_date",
          available: null,
          lastCheckedAt: Date.now(),
          error: null,
        });
        return this.state;
      }

      if (!res.ok) {
        throw new Error(`Update server returned HTTP ${res.status}`);
      }

      const envelope = (await res.json()) as unknown;
      const verified = verifySignedUpdateManifest(
        envelope,
        this.deps.updateSigningPublicKeyBase64,
        this.state.currentVersionCode,
        this.channel,
      );

      if (!verified.ok) {
        this.emit({
          status: "error",
          available: null,
          lastCheckedAt: Date.now(),
          error: verified.message,
        });
        return this.state;
      }

      if (!verified.isNewer) {
        this.emit({
          status: "up_to_date",
          available: null,
          lastCheckedAt: Date.now(),
          error: null,
        });
        return this.state;
      }

      this.emit({
        status: "available",
        available: verified.manifest,
        downloadedPath: null,
        lastCheckedAt: Date.now(),
        error: null,
      });
      return this.state;
    } catch (err) {
      this.emit({
        status: "error",
        lastCheckedAt: Date.now(),
        error: err instanceof Error ? err.message : "Could not check for updates.",
      });
      return this.state;
    }
  }

  async downloadUpdate(): Promise<UpdateState> {
    const manifest = this.state.available;
    if (!manifest) {
      this.emit({ status: "error", error: "No verified update available to download." });
      return this.state;
    }
    if (!this.native || !this.native.isSupported()) {
      this.emit({
        status: "error",
        error: "Updates from your server are only available on Android.",
      });
      return this.state;
    }

    this.emit({ status: "downloading", error: null });
    try {
      const supportedAbis =
        typeof this.native.getSupportedAbis === "function" ? this.native.getSupportedAbis() : [];
      const selected = selectApkForAbis(manifest, supportedAbis);
      const apkUrl = `${this.apiOrigin}${selected.apkPath}`;
      const result = await this.native.downloadAndVerifyApk(
        apkUrl,
        manifest.versionCode,
        selected.apkSha256,
        selected.apkSizeBytes,
      );
      if (result.sha256Hex.toLowerCase() !== selected.apkSha256.toLowerCase()) {
        await this.native.clearCachedUpdates();
        throw new Error("The downloaded update failed its security check and was not installed.");
      }
      this.emit({
        status: "ready_to_install",
        downloadedPath: result.localPath,
        error: null,
      });
      return this.state;
    } catch (err) {
      this.emit({
        status: "error",
        downloadedPath: null,
        error: err instanceof Error ? err.message : "APK download failed.",
      });
      return this.state;
    }
  }

  async installDownloadedUpdate(): Promise<boolean> {
    if (!this.native || !this.native.isSupported() || !this.state.downloadedPath) {
      return false;
    }
    if (!this.native.canRequestPackageInstalls()) {
      this.emit({ status: "needs_permission", error: null });
      await this.native.openUnknownAppSourcesSettings();
      return false;
    }
    try {
      if (!this.state.available) {
        throw new Error("No verified update manifest available for installation.");
      }
      const supportedAbis =
        typeof this.native.getSupportedAbis === "function" ? this.native.getSupportedAbis() : [];
      const selected = selectApkForAbis(this.state.available, supportedAbis);
      return await this.native.installApk(this.state.downloadedPath, selected.apkSha256);
    } catch (err) {
      this.emit({
        status: "error",
        error: err instanceof Error ? err.message : "Failed to start Android installer.",
      });
      return false;
    }
  }

  async clearCachedUpdates(): Promise<void> {
    try {
      if (this.native?.isSupported()) {
        await this.native.clearCachedUpdates();
      }
    } catch {
      // Best effort cleanup (e.g. during duress wipe).
    }
    this.emit({ downloadedPath: null });
  }
}
