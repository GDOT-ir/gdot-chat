import { describe, expect, it, vi } from "vitest";

import { IdentityRotationError } from "./identity-key-rotation";
import { rotateIdentityKeyWithServices, type RotationServices } from "./identity-rotation-flow";

describe("rotateIdentityKeyWithServices", () => {
  it("refuses when this phone has no account, before any network call", async () => {
    const getDeviceLists = vi.fn();
    const services = { ownIdentityStore: { get: async () => null }, accountsApi: { getDeviceLists } } as unknown as RotationServices;
    await expect(rotateIdentityKeyWithServices(services, { entropy: new Uint8Array(32) })).rejects.toBeInstanceOf(IdentityRotationError);
    expect(getDeviceLists).not.toHaveBeenCalled();
  });
});
