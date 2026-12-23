/**
 * useProfilePrefs: the decrypted profile fields (bio, phone, birthday) leave memory the moment the
 * DB closes (lock / sign-out / duress). Every test builds its own fixture values.
 */
import React from "react";
import { renderHook, waitFor } from "@testing-library/react-native";

import { useProfilePrefs } from "@/hooks/use-profile-prefs";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import type { AppServices } from "@/lib/services/app-services";
import { randomId } from "../ui/helpers";

const mockLock = { dbReady: true };
jest.mock("@/lib/providers/app-lock-provider", () => ({
  useAppLock: () => ({ isUnlocked: mockLock.dbReady, dbReady: mockLock.dbReady }),
}));

it("loads the stored profile while the DB is open and clears it from memory when it closes", async () => {
  mockLock.dbReady = true;
  const bio = randomId("bio");
  const services = {
    profileStore: {
      get: jest.fn(async () => ({ displayName: randomId("dn"), bio, phoneE164: "+989120000000", birthday: "2000-01-01" })),
    },
  } as unknown as AppServices;
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <AppServicesProvider value={services}>{children}</AppServicesProvider>
  );
  const { result, rerender } = await renderHook(() => useProfilePrefs(), { wrapper });
  await waitFor(() => expect(result.current.bio).toBe(bio));

  mockLock.dbReady = false;
  await rerender({});
  expect(result.current.bio).toBe("");
  expect(result.current.phoneE164).toBe("");
  expect(result.current.birthday).toBe("");
  expect(result.current.displayName).toBe("");
});
