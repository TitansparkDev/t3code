import { describe, expect, it } from "@effect/vitest";

import { mobileApplicationActiveWakeup, mobileNativeWakeup } from "./app-state-wakeups";

describe("mobileApplicationActiveWakeup", () => {
  it.each([
    ["inactive without background", null, 5_000, null],
    ["background just under 10 s", 0, 9_999, "application-active-probe"],
    ["background of 10 s or more", 0, 10_000, "application-active-long"],
  ] as const)("%s", (_case, backgroundedAtMs, activeAtMs, expected) => {
    expect(mobileApplicationActiveWakeup(backgroundedAtMs, activeAtMs)).toBe(expected);
  });
});

describe("mobileNativeWakeup", () => {
  it.each([
    ["background", null, 60_000, null],
    ["inactive", 0, 60_000, null],
    ["unknown", 0, 60_000, null],
    ["active", 51_000, 60_999, null],
    ["active", 50_000, 60_000, "native-wake"],
  ] as const)("for app state %s, returns %s", (appState, foregroundedAtMs, nowMs, expected) => {
    expect(mobileNativeWakeup(appState, foregroundedAtMs, nowMs)).toBe(expected);
  });
});
