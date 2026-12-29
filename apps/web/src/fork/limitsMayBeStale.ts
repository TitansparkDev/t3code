import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";

const MINUTE = 60_000;
const FRESH_MS = 15 * MINUTE;
// A sample stamped later than this device's clock is a clock problem, not a fresh reading.
const CLOCK_SKEW_MS = MINUTE;

/** Old, stamped in the future, kept after a failed read, or past one of its own reset times. */
export function limitsMayBeStale(limits: ServerProviderUsageLimits, now: number): boolean {
  const checkedAt = Date.parse(limits.checkedAt);
  return (
    !Number.isFinite(checkedAt) ||
    now - checkedAt > FRESH_MS ||
    checkedAt - now > CLOCK_SKEW_MS ||
    limits.unavailable?.reason === "probeFailed" ||
    limits.windows.some(
      (window) => window.resetsAt !== undefined && Date.parse(window.resetsAt) <= now,
    )
  );
}
