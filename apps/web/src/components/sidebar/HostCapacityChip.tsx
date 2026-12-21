// oxlint-disable t3code/no-untranslated-copy -- fork-only chip, English only like the Goals pages
import { useEffect } from "react";

import { agentFootprints, estimateAgentCapacity } from "../../lib/agentCapacity";
import { cn } from "../../lib/utils";
import { useResourceTelemetry } from "../../lib/resourceTelemetryState";
import { useQuietThreadShells } from "../../state/entities";
import { isElectron } from "../../env";
import { useEnvironments, usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const REFRESH_MS = 30_000;
const GIB = 1024 ** 3;
const gb = (bytes: number) => (bytes / GIB).toFixed(bytes >= 10 * GIB ? 0 : 1);

/**
 * The desktop app's own server is often a machine nobody codes on (a Windows PC that only
 * connects to a Linux box), so there the chip reports the first saved remote environment.
 */
function useCapacityEnvironment() {
  const primary = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  if (!isElectron) return primary;
  return (
    environments.find((environment) => environment.environmentId !== primary?.environmentId) ??
    primary
  );
}

/**
 * Memory in use on the machine running the server, how many agents it runs,
 * and how many more fit. Refreshes every 30 seconds while the window is visible,
 * and right away when an agent starts or finishes.
 */
export function HostCapacityChip() {
  const environment = useCapacityEnvironment();
  const environmentId = environment?.environmentId ?? null;
  const host = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.hostResources({ environmentId, input: {} }),
  );
  const telemetry = useResourceTelemetry(environmentId);
  const refreshHost = host.refresh;
  const refreshTelemetry = telemetry.refresh;
  const workingAgents = useQuietThreadShells().filter(
    (thread) =>
      thread.environmentId === environmentId &&
      (thread.source.activeRunId !== null ||
        thread.source.status === "starting" ||
        thread.source.status === "running"),
  ).length;

  // A start or finish changes memory soon after; the second read catches the process settling.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rereads the host's memory when an agent starts or stops
  useEffect(() => {
    if (environmentId === null || document.visibilityState !== "visible") return;
    refreshHost();
    refreshTelemetry();
    const settle = setTimeout(() => {
      refreshHost();
      refreshTelemetry();
    }, 6_000);
    return () => clearTimeout(settle);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- workingAgents is the trigger, not an input
  }, [environmentId, workingAgents, refreshHost, refreshTelemetry]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the host's memory while the window is visible
  useEffect(() => {
    if (environmentId === null) return;
    const id = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      refreshHost();
      refreshTelemetry();
    }, REFRESH_MS);
    return () => clearInterval(id);
  }, [environmentId, refreshHost, refreshTelemetry]);

  const capacity = host.data
    ? estimateAgentCapacity(host.data, agentFootprints(telemetry.data?.processes ?? []))
    : null;
  if (!capacity) return null;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              "relative z-10 ml-2 hidden min-w-0 flex-col rounded-md px-1.5 py-0.5 text-2xs leading-tight tabular-nums md:flex",
              capacity.slots <= 1 ? "text-warning-foreground" : "text-muted-foreground",
            )}
          >
            <span className="truncate">
              {gb(capacity.usedBytes)}/{gb(capacity.totalBytes)} GB
            </span>
            <span className="truncate">
              {capacity.agentCount} agent{capacity.agentCount === 1 ? "" : "s"} · {capacity.slots}{" "}
              free
            </span>
          </span>
        }
      />
      <TooltipPopup side="bottom">
        {environment?.label}: {gb(capacity.usedBytes)} of {gb(capacity.totalBytes)} GB used, not
        counting file cache
        {host.dataUpdatedAt
          ? ` (read at ${new Date(host.dataUpdatedAt).toLocaleTimeString()})`
          : ""}
        . {capacity.perAgentMeasured ? "Each agent averages" : "Assuming"}{" "}
        {gb(capacity.perAgentBytes)} GB, so about {capacity.slots} more fit with 10% kept free.
      </TooltipPopup>
    </Tooltip>
  );
}
