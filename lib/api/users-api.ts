import type { ApiClient } from "./api-client";
import type { UserSummaryDto } from "./api-types";

export class UsersApi {
  constructor(private readonly client: ApiClient) {}

  search(query: string, limit = 20): Promise<UserSummaryDto[]> {
    return this.client.get<UserSummaryDto[]>(
      `/users/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    );
  }

  getProfile(userId: string): Promise<UserSummaryDto> {
    return this.client.get<UserSummaryDto>(`/users/${userId}`);
  }

  // SEC-11 / step 9: no per-user device listing — use PeerDirectory (signed device-list chain).
}
