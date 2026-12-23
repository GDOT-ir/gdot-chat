/** Round 5 typing fix: the drop-in TextInput reports activity (throttled) and keeps the caller's onChangeText and ref. */
import React, { createRef, type ComponentRef } from "react";
import { TextInput as RNTextInput } from "react-native";
import { fireEvent, render, screen } from "@testing-library/react-native";

import { TextInput } from "@/components/ui/activity-text-input";
import { USER_ACTIVITY_THROTTLE_MS, userActivity } from "@/lib/session/user-activity";

beforeEach(() => {
  jest.useFakeTimers();
  jest.advanceTimersByTime(USER_ACTIVITY_THROTTLE_MS + 1);
});
afterEach(() => jest.useRealTimers());

it("forwards text and ref, and reports activity once per throttle window", async () => {
  const hit = jest.fn();
  const off = userActivity.subscribe(hit);
  const onChange = jest.fn();
  const ref = createRef<ComponentRef<typeof RNTextInput>>();
  await render(<TextInput ref={ref} testID="t" onChangeText={onChange} />);
  for (const s of ["a", "ab", "abc"]) await fireEvent.changeText(screen.getByTestId("t"), s);
  expect(onChange.mock.calls.map((c) => c[0])).toEqual(["a", "ab", "abc"]);
  expect(hit).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(USER_ACTIVITY_THROTTLE_MS);
  await fireEvent.changeText(screen.getByTestId("t"), "abcd");
  expect(hit).toHaveBeenCalledTimes(2);
  expect(ref.current).toBeTruthy();
  off();
});

it("works without an onChangeText", async () => {
  await render(<TextInput testID="u" />);
  expect(async () => await fireEvent.changeText(screen.getByTestId("u"), "x")).not.toThrow();
});
