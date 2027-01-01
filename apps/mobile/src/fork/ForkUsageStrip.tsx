/* oxlint-disable t3code/no-untranslated-copy -- fork-only strip, English only */
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  NavigationContext,
  NavigationRouteContext,
  StackActions,
  type NavigationProp,
  type ParamListBase,
} from "@react-navigation/native";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Haptics from "expo-haptics";
import { use, useEffect, useEffectEvent, useMemo, useState } from "react";
import { AppState, Pressable, ScrollView, useWindowDimensions, View } from "react-native";

import { ProviderIcon } from "../components/ProviderIcon";
import { AppText } from "../components/ui/AppText";
import { refreshEnvironmentLimits } from "../features/usage/usageLimitsRefresh";
import { useNowMinuteMs } from "../lib/clock";
import { environmentPresentations } from "../state/presentation";
import { environmentSession } from "../state/session";
import {
  USAGE_STRIP_CELL_GAP,
  USAGE_STRIP_COLLAPSE_CONTROL_WIDTH,
  USAGE_STRIP_EDGE_PADDING,
  usageStripCellWidth,
  usageStripCollapsedContentWidth,
  usageStripCollapsedNeedsScroll,
  usageStripExpandedCellWidth,
  usageStripHeight,
} from "./usageStripLayout";
import {
  buildUsageStripModel,
  type UsageStripAccountCell,
  type UsageStripCell,
  type UsageStripEntry,
  type UsageStripPresentations,
  type UsageStripRow,
} from "./usageStripModel";

const UNKNOWN = "--";
const HIDDEN_ROUTES =
  /^(Settings|Onboarding|ConnectOnboarding|Pairing|Authentication|McpApp|FullscreenMedia|ThreadSettings)/;

/** The environments whose limits this device may read, as on the Usage screen. */
const presentationsAtom = Atom.make((get): UsageStripPresentations => {
  const readable = new Map<EnvironmentId, UsageStripEntry>();
  for (const [environmentId, presentation] of get(
    environmentPresentations.presentationsWithProvidersAtom,
  )) {
    const session = get(environmentSession.sessionStateAtom(environmentId));
    const { canReadDiagnostics } = resolveUsageAccess({
      connectionPhase: presentation.connection.phase,
      session: AsyncResult.getOrElse(session, () => null),
      hasSessionError: session._tag === "Failure",
    });
    if (canReadDiagnostics) readable.set(environmentId, presentation);
  }
  return readable;
}).pipe(Atom.withLabel("fork:usage-strip-presentations"));

function rowTone(row: UsageStripRow): string {
  if (row.percent === null || row.staleReasons.length > 0) return "text-foreground";
  if (row.percent === 0) return "text-destructive";
  return row.percent <= 20 ? "text-warning-foreground" : "text-foreground";
}

function Row({ row, large, dense }: { row: UsageStripRow; large: boolean; dense: boolean }) {
  const roomy = large || !dense;
  return (
    <View
      className={
        large
          ? "flex-1 items-center justify-center"
          : "flex-1 flex-row items-center justify-center gap-0.5"
      }
    >
      <AppText
        numberOfLines={1}
        className={`${roomy ? "text-xs" : "text-[11px]"} font-t3-medium tabular-nums ${rowTone(row)}`}
      >
        {row.percent === null ? UNKNOWN : `${row.percent}%`}
      </AppText>
      <AppText
        numberOfLines={1}
        className={`${roomy ? "text-[10px]" : "text-[9px]"} tabular-nums text-foreground-muted`}
      >
        {row.reset.countdown}
      </AppText>
    </View>
  );
}

function Cell(props: {
  readonly cell: UsageStripCell;
  readonly label: string | null;
  readonly width: number;
  readonly fontScale: number;
  readonly dense: boolean;
  readonly onPress: () => void;
}) {
  const { cell, fontScale } = props;
  const large = fontScale >= 1.15;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={cell.accessibleLabel}
      className="h-full items-center justify-center px-px active:opacity-60"
      onPress={props.onPress}
      style={{ width: props.width, minHeight: 48 }}
    >
      <View
        className="w-full flex-row items-center justify-center gap-1"
        style={{ height: large ? 16 * fontScale : 14 }}
      >
        <ProviderIcon
          provider={cell.kind === "antigravity" ? "antigravity" : cell.provider}
          size={12}
        />
        {props.label === null ? null : (
          <AppText numberOfLines={1} className="text-[9px] font-t3-medium text-foreground-muted">
            {props.label}
          </AppText>
        )}
      </View>
      <View className="mt-0.5 w-full" style={{ height: large ? 52 * fontScale : 32 }}>
        {cell.rows.map((row) => (
          <Row key={row.slot} row={row} large={large} dense={props.dense} />
        ))}
      </View>
      {cell.staleReasons.length > 0 ? (
        <View className="absolute right-1 top-1 h-1 w-1 rounded-full bg-foreground-muted" />
      ) : null}
    </Pressable>
  );
}

function cellLabel(cell: UsageStripCell): string | null {
  if (cell.kind === "antigravity") {
    return cell.accountCount > 1 ? `AGY ×${cell.accountCount} ›` : "AGY ›";
  }
  return cell.badge === null ? null : String(cell.badge);
}

function Strip({ navigation }: { readonly navigation: NavigationProp<ParamListBase> }) {
  const presentations = useAtomValue(presentationsAtom);
  const now = useNowMinuteMs();
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const model = useMemo(() => buildUsageStripModel(presentations, now), [presentations, now]);
  const summary = model.cells.find((cell) => cell.kind === "antigravity");
  const count = model.cells.length;
  const registry = use(RegistryContext);
  const stale = model.cells.some((cell) =>
    cell.staleReasons.some((reason) => reason !== "disconnected"),
  );
  // Moves every minute while the limits are old, so a failed refresh is tried again.
  const staleAt = stale ? now : null;
  const refreshStale = useEffectEvent(() => {
    if (AppState.currentState !== "active") return;
    for (const [environmentId, { connection }] of presentations) {
      if (connection.phase !== "connected") continue;
      void refreshEnvironmentLimits(registry, environmentId, { automatic: true });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server to read limits again while old ones are on screen; the helper allows one every five minutes
  useEffect(() => {
    if (staleAt !== null) refreshStale();
  }, [staleAt]);
  if (count === 0) return null;

  const width = measuredWidth || windowWidth;
  const height = usageStripHeight(fontScale);
  const press = (action: () => void) => () => {
    void Haptics.selectionAsync().catch(() => undefined);
    action();
  };
  const openAccount = (cell: UsageStripAccountCell) =>
    press(() => {
      const window = cell.navigation.window;
      navigation.dispatch(
        window === null
          ? StackActions.push("SettingsUsage")
          : StackActions.push("SettingsUsageAccount", {
              accountKey: cell.navigation.accountKey,
              windowId: window.id,
              windowKind: window.kind,
              environmentIds: cell.navigation.environmentIds,
            }),
      );
    });

  if (expanded && summary) {
    const cellWidth = usageStripExpandedCellWidth(width, summary.accounts.length);
    return (
      <View
        className="w-full flex-row items-center border-t border-separator bg-screen"
        onLayout={(event) => setMeasuredWidth(event.nativeEvent.layout.width)}
        style={{ height }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Collapse Antigravity accounts"
          className="h-full items-center justify-center active:opacity-60"
          onPress={press(() => setExpanded(false))}
          style={{ width: USAGE_STRIP_COLLAPSE_CONTROL_WIDTH }}
        >
          <AppText className="text-lg text-foreground">×</AppText>
        </Pressable>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flex: 1 }}>
          {summary.accounts.map((account) => (
            <Cell
              key={account.id}
              cell={account}
              label={account.name ?? `A${account.badge ?? ""}`}
              width={cellWidth}
              fontScale={fontScale}
              dense={false}
              onPress={openAccount(account)}
            />
          ))}
        </ScrollView>
      </View>
    );
  }

  const cellWidth = usageStripCellWidth(width, count);
  return (
    <View
      className="w-full items-center border-t border-separator bg-screen"
      onLayout={(event) => setMeasuredWidth(event.nativeEvent.layout.width)}
      style={{ height }}
    >
      <ScrollView
        horizontal
        scrollEnabled={usageStripCollapsedNeedsScroll(count)}
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{
          width: usageStripCollapsedContentWidth(width, count),
          paddingHorizontal: USAGE_STRIP_EDGE_PADDING,
          gap: USAGE_STRIP_CELL_GAP,
        }}
        style={{ flexGrow: 0 }}
      >
        {model.cells.map((cell) => (
          <Cell
            key={cell.id}
            cell={cell}
            label={cellLabel(cell)}
            width={cellWidth}
            fontScale={fontScale}
            dense={count > 3}
            onPress={
              cell.kind === "antigravity" ? press(() => setExpanded(true)) : openAccount(cell)
            }
          />
        ))}
      </ScrollView>
    </View>
  );
}

/** Remaining quota and reset time per account, under a screen's header. Hidden on settings pages. */
export function ForkUsageStrip() {
  const navigation = use(NavigationContext);
  const route = use(NavigationRouteContext);
  if (!navigation || !route || HIDDEN_ROUTES.test(route.name)) return null;
  return <Strip navigation={navigation} />;
}
