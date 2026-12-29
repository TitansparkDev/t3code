import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { expect, it } from "vite-plus/test";

import { limitsMayBeStale } from "./limitsMayBeStale";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const limits = (checkedAt: string, resetsAt?: string, failed = false) =>
  ({
    source: "test",
    checkedAt,
    windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 10, resetsAt }],
    ...(failed ? { unavailable: { reason: "probeFailed" } } : {}),
  }) as unknown as ServerProviderUsageLimits;

it.each([
  ["a recent reading", limits(at(-5), at(60)), false],
  ["a reading 16 minutes old", limits(at(-16), at(60)), true],
  ["a reading from the future", limits(at(5), at(60)), true],
  ["a window that already reset", limits(at(-5), at(-1)), true],
  ["values kept after a failed read", limits(at(-5), at(60), true), true],
  ["an unreadable time", limits("never"), true],
])("%s", (_name, value, expected) => {
  expect(limitsMayBeStale(value, NOW)).toBe(expected);
});
