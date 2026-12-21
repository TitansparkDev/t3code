import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, TurnItemId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { boundedCachedThreadSnapshot } from "@t3tools/shared/orchestrationV2BoundedSnapshot";

import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationShellSnapshot,
  StoredOrchestrationThreadSnapshot,
  decodeOrDiscardOrchestrationCache,
} from "./orchestrationCache.ts";
import {
  v2Now,
  v2Projection,
  v2ShellSnapshot,
  v2ThreadId,
} from "../state/orchestrationV2TestFixtures.ts";

const environmentId = EnvironmentId.make("environment-cache-test");
const StoredThreadSnapshotJson = Schema.fromJsonString(StoredOrchestrationThreadSnapshot);
const encodeStoredShellSnapshot = Schema.encodeSync(StoredOrchestrationShellSnapshot);
const decodeStoredShellSnapshotSync = Schema.decodeUnknownSync(StoredOrchestrationShellSnapshot);
const encodeStoredThreadSnapshotJson = Schema.encodeSync(StoredThreadSnapshotJson);
const decodeStoredThreadSnapshotJson = Schema.decodeUnknownSync(StoredThreadSnapshotJson);

class TestCacheDecodeError extends Schema.TaggedError<TestCacheDecodeError>()(
  "TestCacheDecodeError",
  {
    message: Schema.String,
  },
) {}

describe("orchestration cache envelopes", () => {
  it("marks a locally trimmed cache window for an authoritative snapshot refresh", () => {
    const rows = Array.from({ length: 76 }, (_, ordinal) => {
      const base = {
        id: TurnItemId.make(`cached-item-${ordinal}`),
        threadId: v2ThreadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: null,
        startedAt: v2Now,
        completedAt: v2Now,
        updatedAt: v2Now,
      };
      const item =
        ordinal === 75
          ? {
              ...base,
              type: "command_execution" as const,
              input: "tool",
              output: "x".repeat(20_000),
            }
          : { ...base, type: "system_notice" as const, message: `notice ${ordinal}` };
      return {
        item,
        position: ordinal,
        visibility: "local" as const,
        sourceThreadId: v2ThreadId,
        sourceItemId: item.id,
      };
    });
    const cached = boundedCachedThreadSnapshot({
      snapshotSequence: 42,
      historyCursor: "opaque-server-cursor",
      hasMoreHistory: true,
      projection: {
        ...v2Projection,
        turnItems: rows.map((row) => row.item),
        visibleTurnItems: rows,
      },
    });

    expect(cached).toMatchObject({ snapshotSequence: 42, requiresSnapshot: true });
    expect(cached).not.toHaveProperty("historyCursor");
    expect(cached).not.toHaveProperty("hasMoreHistory");
    expect(cached?.projection.visibleTurnItems).toHaveLength(75);
    expect(cached?.projection.visibleTurnItems[0]?.item.ordinal).toBe(1);
    expect(cached?.projection.visibleTurnItems.at(-1)?.item).toMatchObject({
      type: "command_execution",
      output: undefined,
      outputOmitted: true,
    });
    if (cached === null) throw new Error("Expected a bounded cache snapshot");
    const encoded = encodeStoredThreadSnapshotJson({
      schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
      environmentId,
      threadId: v2ThreadId,
      snapshot: cached,
    });
    expect(decodeStoredThreadSnapshotJson(encoded).snapshot.requiresSnapshot).toBe(true);
  });

  it.effect("discards V1-versioned cache envelopes after a decode failure", () =>
    Effect.gen(function* () {
      let discardCount = 0;
      const encodedShell = encodeStoredShellSnapshot({
        schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
        environmentId,
        snapshot: v2ShellSnapshot,
      });
      const decoded = Effect.try({
        try: () => decodeStoredShellSnapshotSync({ ...encodedShell, schemaVersion: 1 }),
        catch: (cause) => new TestCacheDecodeError({ message: String(cause) }),
      }).pipe(Effect.asSome);

      const result = yield* decodeOrDiscardOrchestrationCache(
        decoded,
        Effect.sync(() => {
          discardCount += 1;
        }),
      );

      expect(Option.isNone(result)).toBe(true);
      expect(discardCount).toBe(1);
    }),
  );

  // v0.1.15 wrote this same envelope (schema 3, with an origin) but its
  // decoder dropped `thread.group`, so resuming from it hides group membership.
  it("does not let a shell cache from a client without thread groups resume", () => {
    const grouped = {
      ...v2ShellSnapshot,
      snapshotSequence: 42,
      threads: v2ShellSnapshot.threads.map((thread) => ({
        ...thread,
        group: { id: "pinned-pair", name: "Pinned pair" },
      })),
    };
    const written = encodeStoredShellSnapshot({
      schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
      environmentId,
      snapshot: grouped,
      origin: {
        serverVersion: "0.1.16",
        databaseMigration: 154,
        omitIdleSubagents: true,
        omitOlderSettled: true,
        snapshotAt: 1_000,
      },
    });
    const writtenByOlderClient = {
      ...written,
      schemaVersion: 3,
      snapshot: {
        ...written.snapshot,
        threads: written.snapshot.threads.map(({ group: _group, ...thread }) => thread),
      },
    };

    let resumableOrigin: unknown;
    try {
      resumableOrigin = decodeStoredShellSnapshotSync(writtenByOlderClient).origin;
    } catch {
      resumableOrigin = undefined;
    }

    expect(resumableOrigin).toBeUndefined();
  });
});
