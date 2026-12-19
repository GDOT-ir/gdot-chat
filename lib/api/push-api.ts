import type { ApiClient } from "@/lib/api/api-client";
import type { PushApiClient, PushPlatform, PushProbeResult } from "@/lib/push/push-transport";

export function defaultPushPlatformForOs(os?: string): PushPlatform {
  return os === "ios" ? "apns" : "fcm";
}

export class PushApi implements PushApiClient {
  constructor(private readonly api: ApiClient) {}

  async setPushToken(token: string | null, platform?: PushPlatform): Promise<void> {
    const body = platform ? { token, platform } : { token };
    await this.api.put<void>("/devices/me/push-token", body);
  }

  async probePush(): Promise<PushProbeResult> {
    return this.api.post<PushProbeResult>("/push/probe");
  }
}
