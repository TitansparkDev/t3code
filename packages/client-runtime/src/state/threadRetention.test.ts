import { describe, expect, it, vi } from "@effect/vitest";

import {
  createThreadSnapshotRetention,
  DEFAULT_THREAD_SNAPSHOT_RETENTION,
} from "./threadRetention.ts";

describe("thread snapshot retention", () => {
  it("keeps detached snapshots beyond mobile's count budget under the web and desktop default", () => {
    const retention = createThreadSnapshotRetention<{ readonly body: string }>(
      DEFAULT_THREAD_SNAPSHOT_RETENTION,
    );
    const caches = Array.from({ length: 10 }, (_, index) =>
      retention.cache(`environment\u0000thread-${index}`),
    );
    caches.forEach((cache, index) => {
      cache.snapshot = { body: `thread ${index}` };
    });
    expect(caches.map((cache) => cache.snapshot)).toEqual(
      caches.map((_, index) => ({ body: `thread ${index}` })),
    );
  });

  it("evicts the oldest detached snapshot when the count budget is exceeded", () => {
    const retention = createThreadSnapshotRetention<{ readonly body: string }>({
      idleTtlMs: 1000,
      maxEntries: 2,
      maxBytes: 100,
    });
    const first = retention.cache("environment\u0000first");
    const second = retention.cache("environment\u0000second");
    const third = retention.cache("environment\u0000third");
    first.snapshot = { body: "aa" };
    second.snapshot = { body: "bb" };
    third.snapshot = { body: "cc" };
    expect(first.snapshot).toBeUndefined();
    expect(second.snapshot).toEqual({ body: "bb" });
    expect(third.snapshot).toEqual({ body: "cc" });
  });

  it("evicts the oldest detached snapshot when the byte budget is exceeded", () => {
    const retention = createThreadSnapshotRetention<{ readonly body: string }>({
      idleTtlMs: 1000,
      maxEntries: 8,
      maxBytes: 24,
    });
    const first = retention.cache("environment\u0000first");
    const second = retention.cache("environment\u0000second");
    first.snapshot = { body: "aa" };
    second.snapshot = { body: "bb" };
    expect(first.snapshot).toBeUndefined();
    expect(second.snapshot).toEqual({ body: "bb" });
  });

  it("keeps the selected snapshot leased outside the detached budget", () => {
    const retention = createThreadSnapshotRetention<{ readonly body: string }>(
      {
        idleTtlMs: 1000,
        maxEntries: 1,
        maxBytes: 20,
      },
      () => 0,
    );
    const selected = retention.cache("environment\u0000selected");
    const detached = retention.cache("environment\u0000detached");
    selected.owner = {};
    selected.snapshot = { body: "selected" };
    detached.snapshot = { body: "cached" };
    expect(selected.snapshot).toEqual({ body: "selected" });
    expect(detached.snapshot).toEqual({ body: "cached" });
    selected.owner = undefined;
    expect(selected.snapshot).toBeUndefined();
    expect(detached.snapshot).toEqual({ body: "cached" });
  });

  it("starts the idle window when a selected thread detaches", () => {
    vi.useFakeTimers();
    try {
      const retention = createThreadSnapshotRetention<{ readonly body: string }>({
        idleTtlMs: 100,
        maxEntries: 1,
      });
      const selected = retention.cache("environment\u0000selected");
      selected.owner = {};
      selected.snapshot = { body: "recent" };
      vi.advanceTimersByTime(101);
      selected.owner = undefined;
      expect(selected.snapshot).toEqual({ body: "recent" });
      vi.advanceTimersByTime(101);
      expect(selected.snapshot).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retain an individually oversized detached snapshot", () => {
    const retention = createThreadSnapshotRetention<{ readonly body: string }>({
      idleTtlMs: 1000,
      maxEntries: 8,
      maxBytes: 8,
    });
    const oversized = retention.cache("environment\u0000oversized");
    oversized.snapshot = { body: "larger than the complete budget" };
    expect(oversized.snapshot).toBeUndefined();
  });

  it("expires snapshots by age and clears a saved environment", () => {
    vi.useFakeTimers();
    try {
      const retention = createThreadSnapshotRetention<{ readonly body: string }>({
        idleTtlMs: 100,
      });
      const old = retention.cache("environment\u0000old");
      old.snapshot = { body: "old" };
      vi.advanceTimersByTime(101);
      expect(old.snapshot).toBeUndefined();
      const retained = retention.cache("environment\u0000kept");
      retained.snapshot = { body: "private" };
      retention.clearEnvironment("environment");
      expect(retained.snapshot).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
