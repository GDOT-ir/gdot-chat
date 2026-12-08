/** One contact in the approver's sealed snapshot (step 8). */
export type ContactTrustEntry = {
  userId: string;
  username: string;
  /** The contact's device the chat was started with (needed to open the chat). */
  deviceId?: string;
  identityKeyBase64?: string | null;
  verified?: boolean;
};
