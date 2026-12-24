/** Stand-in for expo-sharing in Node (Vitest); tests override behaviour with vi.spyOn / mockImplementation. */
export async function isAvailableAsync(): Promise<boolean> {
  return true;
}
export async function shareAsync(_uri: string, _options?: unknown): Promise<void> {
  return undefined;
}
