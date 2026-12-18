import type { ApiClient } from "@/lib/api/api-client";
import type { PushApiClient, PushProbeResult } from "@/lib/push/push-transport";

export class PushApi implements PushApiClient {
  constructor(private readonly api: ApiClient) {}

  async setPushToken(token: string | null): Promise<void> {
    await this.api.put<void>("/devices/me/push-token", { token });
  }

  async probePush(): Promise<PushProbeResult> {
    return this.api.post<PushProbeResult>("/push/probe");
  }
}
