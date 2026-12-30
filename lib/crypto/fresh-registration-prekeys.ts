/** Non-secret markers for devices that just published their initial prekeys during registration. */
const freshByDevice = new Map<string, { serverLow: boolean }>();

export function markFreshRegistrationPreKeys(deviceId: string): void {
  freshByDevice.set(deviceId, { serverLow: false });
  if (freshByDevice.size > 32) {
    const oldest = freshByDevice.keys().next().value;
    if (oldest !== undefined) freshByDevice.delete(oldest);
  }
}

export function getFreshRegistrationPreKeys(deviceId: string): { serverLow: boolean } | undefined {
  return freshByDevice.get(deviceId);
}

export function hasFreshRegistrationPreKeys(): boolean {
  return freshByDevice.size > 0;
}

export function markFreshRegistrationServerLow(): void {
  for (const entry of freshByDevice.values()) entry.serverLow = true;
}

export function clearFreshRegistrationPreKeys(deviceId: string): void {
  freshByDevice.delete(deviceId);
}
