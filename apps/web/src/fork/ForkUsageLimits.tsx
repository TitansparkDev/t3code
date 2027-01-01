/* oxlint-disable t3code/no-untranslated-copy -- fork-only panel, English only */
import { useAtomValue } from "@effect/atom-react";
import {
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  type LimitPool,
} from "@t3tools/shared/usageLimits";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { useNavigate } from "@tanstack/react-router";
import { memo, useEffect, useEffectEvent } from "react";

import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import { providerClients } from "../components/settings/providerDriverMeta";
import { useSidebarMobile } from "../components/ui/sidebar";
import { barColor } from "../components/usage/UsageLimits";
import { useNowMinute } from "../hooks/useNowMinute";
import { cn } from "../lib/utils";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { limitsMayBeStale } from "./limitsMayBeStale";

// People pace work against session and weekly windows; spend and model extras stay on the Usage page.
function pacedWindows(pool: LimitPool) {
  const windows = displayLimitWindows(pool);
  const paced = windows.filter((window) => window.kind === "session" || window.kind === "weekly");
  return paced.length > 0 ? paced : windows;
}

/** "Limits left" at the bottom of the sidebar: each provider's remaining session and weekly share. */
export const ForkUsageLimits = memo(function ForkUsageLimits() {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  const accounts = collectLimitAccounts(presentations);
  const pools = collectLimitPools(accounts, now);
  const stale = accounts.some((account) => limitsMayBeStale(account.limits, now));
  // Moves every minute while the limits are old, so a failed refresh is tried again.
  const staleAt = stale ? now : null;
  const refreshStale = useEffectEvent(() => {
    if (document.visibilityState !== "visible") return;
    for (const [environmentId, { connection, serverConfig }] of presentations) {
      if (connection.phase !== "connected" || serverConfig === null) continue;
      void refreshUsageLimits(
        environmentId,
        () => refreshProviders({ environmentId, input: { limitsOnly: true, fresh: false } }),
        true,
      );
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server to read limits again while old ones are on screen; refreshUsageLimits allows one every five minutes
  useEffect(() => {
    if (staleAt !== null) refreshStale();
  }, [staleAt]);
  if (pools.length === 0) return null;

  return (
    <button
      aria-label="Open usage limits"
      className="flex w-full min-w-0 flex-col gap-1.5 rounded-lg border border-border/65 px-2 py-1.5 text-left outline-hidden hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      data-testid="sidebar-usage-limits"
      onClick={() => {
        if (isMobile) setOpenMobile(false);
        void navigate({ to: "/usage" });
      }}
      type="button"
    >
      <span className="flex items-center justify-between text-2xs font-medium tracking-wide text-muted-foreground uppercase">
        <span>Limits left</span>
        {stale ? <span className="normal-case tracking-normal">may be out of date</span> : null}
      </span>
      {pools.map((pool) => {
        const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
        const color = barColor(pool.driver);
        return (
          <span className="flex min-w-0 flex-col gap-0.5" key={pool.driver}>
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-foreground">
              <ProviderInstanceIcon
                driverKind={pool.driver}
                displayName={label}
                indicatorBackground="var(--sidebar)"
                className="size-3.5"
                iconClassName="size-3 text-foreground/80"
              />
              <span className="truncate">{label}</span>
              {pool.accounts.length > 1 ? (
                <span className="text-2xs text-muted-foreground">
                  {pool.accounts.length} accounts
                </span>
              ) : null}
            </span>
            {pacedWindows(pool).map((window) => (
              <span
                className="grid min-w-0 grid-cols-[minmax(0,1fr)_3.5rem_2.25rem] items-center gap-1.5 pl-5 text-2xs"
                key={`${window.kind}:${window.id}`}
              >
                <span className="truncate text-muted-foreground">{window.label}</span>
                <span className="h-1 overflow-hidden rounded-full bg-muted">
                  <span
                    className="block h-full rounded-full"
                    style={{ width: `${window.remainingPercent}%`, backgroundColor: color }}
                  />
                </span>
                <span
                  className={cn(
                    "text-right tabular-nums",
                    window.remainingPercent <= 10
                      ? "text-destructive-foreground"
                      : "text-foreground",
                  )}
                >
                  {window.remainingPercent}%
                </span>
              </span>
            ))}
          </span>
        );
      })}
    </button>
  );
});
