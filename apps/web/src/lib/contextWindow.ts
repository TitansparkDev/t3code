import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/contextWindow";

import { formatContextWindowCompactionMessage } from "../components/chat/compaction.logic";

export type { ContextWindowSnapshot };

const formats = new Map<string, Intl.NumberFormat>();

function formatNumber(value: number, locale: string | undefined): string {
  const key = locale ?? "";
  let format = formats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, useGrouping: false });
    formats.set(key, format);
  }
  return format.format(value);
}

// Callers pass `useFormattingLocale()` so the React Compiler re-formats on a language switch.
export function formatContextWindowTokens(
  value: number | null,
  locale: string | undefined,
): string {
  if (value === null || !Number.isFinite(value)) {
    return formatNumber(0, locale);
  }
  if (value < 1_000) {
    return formatNumber(Math.round(value), locale);
  }
  if (value < 10_000) {
    return `${formatNumber(Math.round(value / 100) / 10, locale)}k`;
  }
  if (value < 999_500) {
    return `${formatNumber(Math.round(value / 1_000), locale)}k`;
  }
  return `${formatNumber(Math.round(value / 100_000) / 10, locale)}m`;
}

export function formatContextWindowPercentage(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) {
    return null;
  }
  if (value < 10) {
    return `${value.toFixed(1).replace(/\.0$/, "")}%`;
  }
  return `${Math.round(value)}%`;
}

export function formatContextWindowCost(cost: {
  readonly amount: number;
  readonly currency: string;
}): string {
  const fractionDigits = Math.abs(cost.amount) > 0 && Math.abs(cost.amount) < 0.01 ? 4 : 2;
  return `${cost.currency} ${cost.amount.toFixed(fractionDigits)}`;
}

export function formatContextWindowUpdatedAt(updatedAt: string): string | null {
  const time = Date.parse(updatedAt);
  if (!Number.isFinite(time)) return null;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
    time,
  );
}

/** What the provider said about its own compaction; null when it did not say. */
export function formatContextWindowCompactionNote(
  usage: Pick<ContextWindowSnapshot, "compactsAutomatically" | "autoCompactThreshold">,
): string | null {
  if (usage.compactsAutomatically === true) {
    return formatContextWindowCompactionMessage(usage.autoCompactThreshold);
  }
  // oxlint-disable-next-line t3code/no-untranslated-copy -- fork-only copy is English only
  if (usage.compactsAutomatically === false) return "Compacts only when you ask.";
  return null;
}
