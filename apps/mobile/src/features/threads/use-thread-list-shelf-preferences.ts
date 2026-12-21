import { useAtomValue } from "@effect/atom-react";
import { toggleThreadGroupCollapse } from "@t3tools/client-runtime/state/thread-groups";
import type { ThreadListGroupHeading } from "@t3tools/client-runtime/state/thread-list";
import { AsyncResult } from "effect/reactivity";
import { startTransition, useMemo } from "react";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * Field selectors keep a shelf toggle from rebuilding the list again when the disk write
 * confirms the same expanded flags the optimistic patch already applied.
 */
export function useThreadListShelfPreferences() {
  const loaded = useAtomValue(mobilePreferencesAtom, AsyncResult.isSuccess);
  const snoozedShelfExpanded = useAtomValue(
    mobilePreferencesAtom,
    (result) =>
      AsyncResult.isSuccess(result) && result.value.threadListSnoozedShelfExpanded === true,
  );
  const settledShelfExpanded = useAtomValue(
    mobilePreferencesAtom,
    (result) =>
      AsyncResult.isSuccess(result) && result.value.threadListSettledShelfExpanded === true,
  );
  const workingShelfEnabled = useAtomValue(
    mobilePreferencesAtom,
    (result) => AsyncResult.isSuccess(result) && result.value.workingShelfEnabled !== false,
  );
  const workingShelfExpanded = useAtomValue(
    mobilePreferencesAtom,
    (result) =>
      AsyncResult.isSuccess(result) && result.value.threadListWorkingShelfExpanded === true,
  );
  const boringSidebarEnabled = useAtomValue(
    mobilePreferencesAtom,
    (result) => AsyncResult.isSuccess(result) && result.value.boringSidebarEnabled === true,
  );
  const collapsedFolders = useAtomValue(mobilePreferencesAtom, (result) =>
    AsyncResult.isSuccess(result) ? result.value.threadListCollapsedProjectFolders : undefined,
  );
  const collapsedProjectFolderKeys = useMemo(
    () => new Set(collapsedFolders ?? []),
    [collapsedFolders],
  );
  const toggledGroups = useAtomValue(mobilePreferencesAtom, (result) =>
    AsyncResult.isSuccess(result) ? result.value.threadListToggledGroups : undefined,
  );
  const toggledGroupKeys = useMemo(() => new Set(toggledGroups ?? []), [toggledGroups]);
  const savePreferences = useAtomCommand(saveMobilePreferences);

  // Transforms read optimistic state so same-frame presses toggle twice.
  // startTransition keeps the chevron press responsive while the large list insert commits.
  const toggleSnoozedShelf = () => {
    if (!loaded) return;
    startTransition(() => {
      void savePreferences({
        transform: (current) => ({
          threadListSnoozedShelfExpanded: current.threadListSnoozedShelfExpanded !== true,
        }),
      });
    });
  };
  const toggleSettledShelf = () => {
    if (!loaded) return;
    startTransition(() => {
      void savePreferences({
        transform: (current) => ({
          threadListSettledShelfExpanded: current.threadListSettledShelfExpanded !== true,
        }),
      });
    });
  };
  const toggleWorkingShelf = () => {
    if (!loaded) return;
    startTransition(() => {
      void savePreferences({
        transform: (current) => ({
          threadListWorkingShelfExpanded: current.threadListWorkingShelfExpanded !== true,
        }),
      });
    });
  };
  const toggleProjectFolder = (folderKey: string) => {
    if (!loaded) return;
    startTransition(() => {
      void savePreferences({
        transform: (current) => {
          const next = new Set(current.threadListCollapsedProjectFolders ?? []);
          if (!next.delete(folderKey)) next.add(folderKey);
          return { threadListCollapsedProjectFolders: [...next] };
        },
      });
    });
  };

  const toggleThreadGroup = ({ section, group }: ThreadListGroupHeading) => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListToggledGroups: toggleThreadGroupCollapse(
          current.threadListToggledGroups ?? [],
          section,
          group.id,
        ),
      }),
    });
  };

  return {
    loaded,
    settledShelfExpanded,
    snoozedShelfExpanded,
    workingShelfEnabled,
    workingShelfExpanded,
    boringSidebarEnabled,
    collapsedProjectFolderKeys,
    toggledGroupKeys,
    toggleThreadGroup,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
    toggleProjectFolder,
  } as const;
}
