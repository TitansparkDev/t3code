import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EventId, ProjectId, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { Goal, GoalSettings } from "@t3tools/contracts/goals";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";
import { Tool } from "effect/ai";

import * as ServerConfig from "../config.ts";
import { EscalationToolkit } from "../mcp/toolkits/escalation/tools.ts";
import { GoalToolkit } from "../mcp/toolkits/goal/tools.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import { RepoToolkit } from "../mcp/toolkits/repo/tools.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import {
  layerFromLegacyHarness,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationThread,
} from "./GoalThreads.testkit.ts";
import { GoalBeads, GoalBeadsError, summarizeBeads } from "./GoalBeads.ts";
import * as GoalService from "./GoalService.ts";
import * as GoalStore from "./GoalStore.ts";
import { AgentQueueServiceLive } from "../queue/AgentQueueService.ts";

const PROJECT = ProjectId.make("project-1");
const CODEX = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" };
const CLAUDE = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" };

const settings = (overrides: Partial<GoalSettings> = {}): GoalSettings => ({
  name: "Finish PLAN.md",
  projectId: PROJECT,
  agents: [{ modelSelection: CODEX, count: 3 }],
  concurrency: 2,
  maxChats: 10,
  runtimeMode: "full-access",
  autoResume: true,
  standardRules: true,
  // Most tests are about the goal giving up; the overseer has its own tests.
  overseer: false,
  ...overrides,
});

/** A provider the way the registry reports it; `usedPercent` fills one usage window. */
const providerSnapshot = (
  instanceId: string,
  overrides: Record<string, unknown> = {},
): ServerProvider =>
  ({
    instanceId,
    driver: instanceId,
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-04T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  }) as unknown as ServerProvider;

const makeHarnessWith = (spacing: number) =>
  Effect.gen(function* () {
    const commands = yield* Queue.unbounded<OrchestrationCommand>();
    const log: OrchestrationCommand[] = [];
    const events = yield* PubSub.unbounded<OrchestrationEvent>();
    // Subscribed up front so an event published before the loop listens is kept.
    const subscription = yield* PubSub.subscribe(events);
    let eventCount = 0;
    const modelSelections = new Map<string, unknown>();
    const threadState = yield* Ref.make({ reply: "Done.", turnState: "completed" });
    const hasResume = yield* Ref.make(false);
    /** Threads whose background commands are still running, as the engine's shell reports them. */
    const liveBackground = new Set<string>();
    /** Settles the engine refuses next. */
    let refusedSettles = 0;
    const beadAccesses: string[] = [];
    /** What the provider registry reports; every test provider starts out healthy. */
    const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
      providerSnapshot("codex"),
      providerSnapshot("claudeAgent"),
    ]);

    const thread = (state: { reply: string; turnState: string }, threadId?: string) =>
      ({
        latestTurn: { state: state.turnState },
        modelSelection: (threadId && modelSelections.get(threadId)) ?? CODEX,
        messages: state.reply === "" ? [] : [{ role: "assistant", text: state.reply }],
        activities: [],
      }) as unknown as OrchestrationThread;

    const layer = GoalService.layer.pipe(
      Layer.provideMerge(GoalStore.layer),
      Layer.provideMerge(AgentQueueServiceLive),
      Layer.provideMerge(Layer.succeed(GoalService.StartSpacingMillis, spacing)),
      Layer.provideMerge(
        Layer.succeed(
          GoalBeads,
          GoalBeads.of({
            available: () =>
              Effect.sync(() => {
                beadAccesses.push("available");
                return false;
              }),
            snapshot: () =>
              Effect.suspend(() => {
                beadAccesses.push("snapshot");
                return Effect.fail(new GoalBeadsError({ message: "historical only" }));
              }),
            repoContext: () => Effect.succeed("### PLAN.md\nShip the widget."),
            describe: () =>
              Effect.sync(() => {
                beadAccesses.push("describe");
                return { blocked: [], claimed: [] };
              }),
            statusOf: () =>
              Effect.sync(() => {
                beadAccesses.push("status");
                return "closed";
              }),
            release: () => Effect.sync(() => void beadAccesses.push("release")),
          }),
        ),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          layerFromLegacyHarness({
            dispatch: (command) => {
              if (command.type === "thread.create")
                modelSelections.set(command.threadId, command.modelSelection);
              return Queue.offer(commands, command);
            },
            events: subscription,
            detail: (threadId) =>
              Ref.get(threadState).pipe(
                Effect.map((state) => Option.some(thread(state, threadId))),
              ),
            shell: (threadId) =>
              Effect.sync(() =>
                liveBackground.has(threadId)
                  ? Option.some({ backgroundLiveness: true })
                  : Option.none(),
              ),
            projectRoot: (projectId) => (projectId === PROJECT ? "/work" : undefined),
            failSettle: () => {
              if (refusedSettles <= 0) return false;
              refusedSettles -= 1;
              return true;
            },
          }),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- only getProviders is read; the real registry probes CLIs
          Layer.mock(ProviderRegistry)({ getProviders: Ref.get(providers) }),
          Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-goals-test-" })),
        ),
      ),
    );

    /** Wait until `count` commands of `type` have been dispatched, then return them all. */
    const waitFor = Effect.fn("waitFor")(function* (
      type: OrchestrationCommand["type"],
      count: number,
    ) {
      while (log.filter((command) => command.type === type).length < count) {
        log.push(yield* Queue.take(commands));
      }
      return log.filter((command) => command.type === type);
    });

    /** Collect every command dispatched so far, so a test can assert one never happened. */
    const drain = Effect.gen(function* () {
      log.push(...(yield* Queue.clear(commands)));
      return log;
    });

    const sessionEvent = (threadId: string, session: Record<string, unknown>) =>
      PubSub.publish(events, {
        sequence: 2,
        eventId: EventId.make(`e-${threadId}-${++eventCount}`),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: "2026-10-04T12:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.session-set",
        payload: {
          threadId,
          session: {
            threadId,
            providerName: "Codex",
            runtimeMode: "full-access",
            lastError: null,
            updatedAt: "2026-10-04T12:00:00.000Z",
            ...session,
          },
        },
      } as unknown as OrchestrationEvent);

    /** The chat starts working, then goes quiet. */
    const runAndFinish = Effect.fn("runAndFinish")(function* (threadId: string) {
      yield* sessionEvent(threadId, { status: "running", activeTurnId: "turn-1" });
      yield* sessionEvent(threadId, { status: "ready", activeTurnId: null });
    });

    /** A chat that says it is stuck is asked once to try again; it says so again and stays stuck. */
    const finishStuck = Effect.fn("finishStuck")(function* (threadId: string) {
      yield* runAndFinish(threadId);
      while (
        !log.some(
          (command) =>
            command.type === "thread.turn.start" &&
            command.threadId === threadId &&
            command.message.text.includes("You said you are stuck or blocked"),
        )
      ) {
        log.push(yield* Queue.take(commands));
      }
      yield* runAndFinish(threadId);
    });

    return {
      layer,
      finishStuck,
      waitFor,
      drain,
      log,
      beadAccesses,
      providers,
      threadState,
      hasResume,
      sessionEvent,
      runAndFinish,
      /** Marks a thread's background commands as still running (or done) for the engine's shell. */
      setBackgroundWork: (threadId: string, running: boolean) =>
        Effect.sync(() => {
          if (running) liveBackground.add(threadId);
          else liveBackground.delete(threadId);
        }),
      /** The engine refuses the next `count` settles. */
      refuseSettles: (count: number) =>
        Effect.sync(() => {
          refusedSettles = count;
        }),
    };
  });

const makeHarness = makeHarnessWith(0);

const textOf = (command: OrchestrationCommand | undefined) =>
  command?.type === "thread.turn.start" ? command.message.text : "";

const threadIdOf = (command: OrchestrationCommand | undefined) =>
  command?.type === "thread.create" ? command.threadId : "";

const waitForGoal = (predicate: (goal: Goal | undefined) => boolean) =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* GoalStore.GoalStore;
      const changes = yield* store.subscribeChanges;
      while (true) {
        const [goal] = yield* store.list;
        if (predicate(goal)) return goal;
        yield* PubSub.take(changes);
      }
    }),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GoalService", (it) => {
  it.effect("starts one chat per lane, spread across the models by their counts", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        const [goal] = yield* service.create(
          settings({
            agents: [
              { modelSelection: CODEX, count: 2 },
              { modelSelection: CLAUDE, count: 1 },
            ],
            concurrency: 3,
          }),
        );
        const turns = yield* harness.waitFor("thread.turn.start", 3);
        expect(
          turns.map((turn) => (turn.type === "thread.turn.start" ? turn.modelSelection : null)),
        ).toEqual([CODEX, CLAUDE, CODEX]);
        expect(goal?.chats.map((chat) => chat.agentIndex)).toEqual([0, 1, 0]);
        const text = turns[0]?.type === "thread.turn.start" ? turns[0].message.text : "";
        expect(text).toContain("Finish PLAN.md");
        expect(text).toContain("plan-work select --plan PLAN.md");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("refuses a setup the server would not accept", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        const tooFew = yield* service
          .create(settings({ concurrency: 5, maxChats: 3 }))
          .pipe(Effect.flip);
        expect(tooFew.message).toContain("at least as many");
        const noProject = yield* service
          .create(settings({ projectId: ProjectId.make("gone") }))
          .pipe(Effect.flip);
        expect(noProject.message).toContain("no longer exists");
        expect(yield* service.list).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("starts the next chat as one finishes, then ends on GOAL COMPLETE", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings());
        const [first, second] = yield* harness.waitFor("thread.create", 2);

        yield* harness.runAndFinish(threadIdOf(first));
        const creates = yield* harness.waitFor("thread.create", 3);
        expect(creates).toHaveLength(3);

        // The next chat says nothing is left: the goal completes and nothing new starts.
        yield* Ref.set(harness.threadState, {
          reply: "Merged.\nGOAL COMPLETE",
          turnState: "completed",
        });
        yield* harness.runAndFinish(threadIdOf(second));
        yield* waitForGoal((goal) => goal?.status !== "running");
        const [goal] = yield* service.list;
        expect(goal?.status).toBe("complete");
        // Chats are settled, never archived, and carry plain titles.
        expect((yield* harness.drain).some((command) => command.type === "thread.archive")).toBe(
          false,
        );
        expect(
          harness.log.flatMap((command) =>
            command.type === "thread.create" ? [command.title] : [],
          ),
        ).toEqual(["Goal worker #1", "Goal worker #2", "Goal worker #3"]);
        expect(harness.log.filter((command) => command.type === "thread.create")).toHaveLength(3);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("runs until complete when there is no cap, and stops at a cap otherwise", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 1, maxChats: 2 }));
        const [first] = yield* harness.waitFor("thread.create", 1);
        yield* harness.runAndFinish(threadIdOf(first));
        const [, second] = yield* harness.waitFor("thread.create", 2);
        yield* harness.runAndFinish(threadIdOf(second));
        yield* waitForGoal((goal) => goal?.status !== "running");
        const [capped] = yield* service.list;
        expect(capped?.status).toBe("failed");
        expect(capped?.detail).toContain("limit of 2 chats");
        expect(harness.log.filter((command) => command.type === "thread.create")).toHaveLength(2);

        // With no cap, a chat that finished without GOAL COMPLETE is always followed by another.
        yield* service.create(settings({ concurrency: 1, maxChats: null }));
        const [, , third] = yield* harness.waitFor("thread.create", 3);
        yield* harness.runAndFinish(threadIdOf(third));
        yield* harness.waitFor("thread.create", 4);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("does not refill a failed lane and ends the goal when every lane has failed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* Ref.set(harness.threadState, { reply: "", turnState: "failed" });
        yield* service.create(settings({ concurrency: 1 }));
        const [only] = yield* harness.waitFor("thread.create", 1);
        yield* harness.runAndFinish(threadIdOf(only));
        yield* waitForGoal((goal) => goal?.status !== "running");
        const [goal] = yield* service.list;
        expect(goal?.status).toBe("failed");
        expect(goal?.chats.map((chat) => chat.status)).toEqual(["failed"]);
        expect(harness.log.filter((command) => command.type === "thread.create")).toHaveLength(1);
        // A chat with a problem stays in the thread list for the person to read.
        expect(
          (yield* harness.drain).filter((command) => command.type === "thread.archive"),
        ).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("keeps a chat that asks for the person open and holds its lane", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* Ref.set(harness.threadState, {
          reply: "I need a login.\nNEEDS ATTENTION",
          turnState: "completed",
        });
        yield* service.create(settings({ concurrency: 2, maxChats: null }));
        const [first] = yield* harness.waitFor("thread.create", 2);
        yield* harness.finishStuck(threadIdOf(first));
        yield* waitForGoal((goal) => goal?.chats[0]?.status !== "running");
        const [goal] = yield* service.list;
        expect(goal?.status).toBe("running");
        expect(goal?.chats[0]?.status).toBe("attention");
        // The blocked lane is not refilled: the other chat is still the only one working.
        expect(harness.log.filter((command) => command.type === "thread.create")).toHaveLength(2);
        expect(
          (yield* harness.drain).filter((command) => command.type === "thread.archive"),
        ).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("settles a usage-limited chat after it resumes and finishes, without archiving", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 1, maxChats: 1 }));
        const [only] = yield* harness.waitFor("thread.create", 1);
        const threadId = threadIdOf(only);
        yield* harness.sessionEvent(threadId, { status: "running", activeTurnId: "turn-1" });
        yield* harness.sessionEvent(threadId, {
          status: "rate-limited",
          activeTurnId: null,
          lastErrorClass: "usage_limit",
          retryAt: "1970-01-01T01:00:00.000Z",
        });
        yield* waitForGoal((goal) => goal?.chats[0]?.waitingForLimit === true);
        expect(
          (yield* harness.drain).filter((command) => command.type === "thread.archive"),
        ).toEqual([]);
        // After the limit resets the goal continues the chat, which works again and finishes.
        for (let step = 0; step < 30; step++) yield* TestClock.adjust("5 minutes");
        const resumed = yield* harness.waitFor("thread.turn.start", 2);
        expect(textOf(resumed[1])).toContain("Continue where you left off");
        yield* harness.runAndFinish(threadId);
        yield* waitForGoal((goal) => goal?.chats[0]?.status !== "running");
        expect((yield* service.list)[0]?.chats[0]?.status).toBe("completed");
        expect(
          (yield* harness.drain).filter((command) => command.type === "thread.archive"),
        ).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("resumes a chat cut off by a usage limit and keeps its lane while it waits", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 1 }));
        const [only] = yield* harness.waitFor("thread.create", 1);
        const threadId = threadIdOf(only);
        // Earlier tests in this layer have already moved the shared clock.
        const retryAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        yield* harness.sessionEvent(threadId, { status: "running", activeTurnId: "turn-1" });
        yield* harness.sessionEvent(threadId, {
          status: "rate-limited",
          activeTurnId: null,
          lastErrorClass: "usage_limit",
          retryAt,
        });
        yield* waitForGoal((goal) => goal?.chats[0]?.waitingForLimit === true);
        const [goal] = yield* service.list;
        expect(goal?.status).toBe("running");
        expect(goal?.chats[0]).toMatchObject({ status: "running", waitingForLimit: true });
        // Nothing continues the chat before the provider is back.
        yield* TestClock.adjust("30 minutes");
        expect(
          (yield* harness.drain).filter((command) => command.type === "thread.turn.start"),
        ).toHaveLength(1);
        yield* TestClock.adjust("2 hours");
        yield* harness.waitFor("thread.turn.start", 2);

        // When the chat picks the work back up it is no longer waiting.
        yield* harness.sessionEvent(threadId, { status: "running", activeTurnId: "turn-2" });
        yield* waitForGoal((goal) => !goal?.chats[0]?.waitingForLimit);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "frees the lane of a usage-limited chat when auto resume is off, without a problem",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          const service = yield* GoalService.GoalService;
          yield* Effect.forkScoped(service.loop);
          yield* Effect.yieldNow;
          yield* service.create(settings({ concurrency: 1, autoResume: false }));
          const [only] = yield* harness.waitFor("thread.create", 1);
          const threadId = threadIdOf(only);
          yield* harness.sessionEvent(threadId, { status: "running", activeTurnId: "turn-1" });
          yield* harness.sessionEvent(threadId, {
            status: "rate-limited",
            activeTurnId: null,
            lastErrorClass: "usage_limit",
          });
          yield* waitForGoal((goal) => goal?.chats[0]?.status === "stopped");
          expect(
            harness.log.filter((command) => command.type === "thread.usage-limit-resume.schedule"),
          ).toHaveLength(0);
          // Not a failure: the goal keeps running. Its only provider is set aside until the limit resets.
          const [goal] = yield* service.list;
          expect(goal?.status).toBe("running");
          expect(goal?.pauses?.[0]).toMatchObject({ instanceId: "codex", reason: "usage-limit" });
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("skips a provider whose usage is used up and uses the others", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Ref.set(harness.providers, [
        providerSnapshot("codex", {
          usageLimits: {
            checkedAt: "2026-10-04T12:00:00.000Z",
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 100,
                resetsAt: "2099-01-01T00:00:00.000Z",
              },
            ],
          },
        }),
        providerSnapshot("claudeAgent"),
      ]);
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* service.create(
          settings({
            concurrency: 2,
            agents: [
              { modelSelection: CODEX, count: 2 },
              { modelSelection: CLAUDE, count: 2 },
            ],
          }),
        );
        const turns = yield* harness.waitFor("thread.turn.start", 2);
        expect(
          turns.map((turn) =>
            turn.type === "thread.turn.start" ? turn.modelSelection?.instanceId : null,
          ),
        ).toEqual(["claudeAgent", "claudeAgent"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("waits instead of ending when every provider is out of usage, then carries on", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const used = providerSnapshot("codex", {
        displayName: "Codex",
        usageLimits: {
          checkedAt: "2026-10-04T12:00:00.000Z",
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 100,
              resetsAt: "2099-01-01T00:00:00.000Z",
            },
          ],
        },
      });
      yield* Ref.set(harness.providers, [used]);
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        const [goal] = yield* service.create(settings({ concurrency: 1 }));
        expect(goal?.status).toBe("running");
        expect(goal?.chats).toEqual([]);
        expect(goal?.waitingUntil).toBe("2099-01-01T00:00:00.000Z");
        expect(goal?.detail).toContain("Codex is out of usage");
        // The limit resets; the next look starts a chat and clears the note.
        yield* Ref.set(harness.providers, [providerSnapshot("codex")]);
        yield* TestClock.adjust("6 seconds");
        yield* harness.waitFor("thread.create", 1);
        const [after] = yield* service.list;
        expect(after?.status).toBe("running");
        expect(after?.waitingUntil).toBeUndefined();
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "a chat that hits a usage limit before doing anything is dropped and not a problem",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Ref.set(harness.threadState, { reply: "", turnState: "error" });
        yield* Effect.gen(function* () {
          const service = yield* GoalService.GoalService;
          yield* Effect.forkScoped(service.loop);
          yield* Effect.yieldNow;
          yield* service.create(
            settings({
              concurrency: 1,
              stopAfterProblems: 1,
              agents: [
                { modelSelection: CODEX, count: 1 },
                { modelSelection: CLAUDE, count: 1 },
              ],
            }),
          );
          const [first] = yield* harness.waitFor("thread.create", 1);
          const threadId = threadIdOf(first);
          yield* harness.sessionEvent(threadId, {
            status: "rate-limited",
            activeTurnId: null,
            lastErrorClass: "usage_limit",
            retryAt: "2099-01-01T00:00:00.000Z",
          });
          yield* harness.waitFor("thread.delete", 1);
          // The goal goes on with the other provider, and the first one is set aside.
          const turns = yield* harness.waitFor("thread.turn.start", 2);
          expect(
            turns[1]?.type === "thread.turn.start" ? turns[1].modelSelection?.instanceId : "",
          ).toBe("claudeAgent");
          const [goal] = yield* service.list;
          expect(goal?.status).toBe("running");
          expect(goal?.chats[0]?.status).toBe("stopped");
          expect(goal?.pauses?.[0]).toMatchObject({
            instanceId: "codex",
            reason: "usage-limit",
            until: "2099-01-01T00:00:02.000Z",
          });
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("sets a provider aside for a while after its chat fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Ref.set(harness.threadState, { reply: "boom", turnState: "error" });
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 2, stopAfterProblems: 5 }));
        const [first] = yield* harness.waitFor("thread.create", 1);
        yield* harness.runAndFinish(threadIdOf(first));
        yield* waitForGoal((goal) => goal?.chats[0]?.status === "failed");
        const [goal] = yield* service.list;
        expect(goal?.pauses?.[0]).toMatchObject({ instanceId: "codex", reason: "errors" });
        expect(goal?.status).toBe("running");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("keeps a draft without starting it, and starts it on request", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        const [draft] = yield* service.create(settings({ name: "  ", maxChats: 1 }), {
          draft: true,
        });
        expect(draft).toMatchObject({ status: "draft", name: "Untitled goal" });
        yield* service.update(draft!.id, settings({ name: "Finish it" }), { draft: true });
        expect((yield* harness.drain).filter((c) => c.type === "thread.create")).toHaveLength(0);
        expect((yield* service.list)[0]).toMatchObject({ status: "draft", name: "Finish it" });
        // A full update is checked like any other and still does not start it.
        const refused = yield* Effect.exit(
          service.update(draft!.id, settings({ name: "", concurrency: 2 })),
        );
        expect(refused._tag).toBe("Failure");
        yield* service.restart(draft!.id);
        yield* harness.waitFor("thread.create", 1);
        expect((yield* service.list)[0]?.status).toBe("running");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("starting a goal again forgets old pauses and starts at once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Ref.set(harness.threadState, { reply: "boom", turnState: "error" });
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        const [goal] = yield* service.create(settings({ concurrency: 1, stopAfterProblems: 1 }));
        const [first] = yield* harness.waitFor("thread.create", 1);
        yield* harness.runAndFinish(threadIdOf(first));
        yield* waitForGoal((goal) => goal?.status === "failed");
        expect((yield* service.list)[0]?.pauses).toHaveLength(1);
        yield* TestClock.adjust("1 second");
        yield* service.restart(goal!.id);
        const [again] = yield* service.list;
        expect(again?.pauses).toBeUndefined();
        expect(again?.status).toBe("running");
        yield* harness.waitFor("thread.create", 2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("asks a worker once to try again on its own before it counts as stuck", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Ref.set(harness.threadState, {
        reply: "Cannot merge.\nNEEDS ATTENTION",
        turnState: "completed",
      });
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 1, stopAfterProblems: 5 }));
        const [worker] = yield* harness.waitFor("thread.create", 1);
        yield* harness.runAndFinish(threadIdOf(worker));
        const nudge = (yield* harness.waitFor("thread.turn.start", 2))[1];
        expect(nudge?.type === "thread.turn.start" ? nudge.threadId : "").toBe(threadIdOf(worker));
        expect(textOf(nudge)).toContain("Preserve partial work");
        expect((yield* service.list)[0]?.chats[0]?.status).toBe("running");
        // Stuck again: now it is a real problem and keeps its lane closed.
        yield* harness.runAndFinish(threadIdOf(worker));
        yield* waitForGoal((goal) => goal?.chats[0]?.status !== "running");
        expect((yield* service.list)[0]?.chats[0]?.status).toBe("attention");
        expect(harness.log.filter((command) => command.type === "thread.turn.start")).toHaveLength(
          2,
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("settles a finished chat's thread as soon as its turn ends", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 1, maxChats: 10 }));
        const [only] = yield* harness.waitFor("thread.create", 1);
        const threadId = threadIdOf(only);
        yield* harness.waitFor("thread.turn.start", 1);
        yield* harness.runAndFinish(threadId);
        const [settle] = yield* harness.waitFor("thread.settle", 1);
        expect(settle).toEqual({ type: "thread.settle", threadId });
        expect((yield* service.list)[0]?.chats[0]?.status).toBe("completed");
        yield* waitForGoal((goal) => goal?.chats[0]?.settled === true);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("settles the thread of a chat that finishes after its goal stopped", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        const [goal] = yield* service.create(settings({ concurrency: 1, maxChats: 10 }));
        const [only] = yield* harness.waitFor("thread.create", 1);
        const threadId = threadIdOf(only);
        yield* harness.waitFor("thread.turn.start", 1);
        yield* service.stop(goal!.id);
        yield* harness.runAndFinish(threadId);
        const [settle] = yield* harness.waitFor("thread.settle", 1);
        expect(settle).toEqual({ type: "thread.settle", threadId });
        const [after] = yield* service.list;
        expect(after).toMatchObject({ status: "stopped", chats: [{ status: "completed" }] });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "leaves a chat unsettled while its background work runs, and settles it once that ends",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          const service = yield* GoalService.GoalService;
          yield* Effect.forkScoped(service.loop);
          yield* Effect.yieldNow;
          yield* service.create(settings({ concurrency: 1, maxChats: 10 }));
          const [only] = yield* harness.waitFor("thread.create", 1);
          const threadId = threadIdOf(only);
          yield* harness.waitFor("thread.turn.start", 1);
          yield* harness.setBackgroundWork(threadId, true);
          yield* harness.runAndFinish(threadId);
          // The turn is over, but its background command still runs: the session is not settled.
          yield* TestClock.adjust("5 seconds");
          expect((yield* harness.drain).filter((c) => c.type === "thread.settle")).toEqual([]);
          expect((yield* service.list)[0]?.chats[0]?.status).toBe("running");
          yield* harness.setBackgroundWork(threadId, false);
          yield* TestClock.adjust("5 seconds");
          const [settle] = yield* harness.waitFor("thread.settle", 1);
          expect(settle).toEqual({ type: "thread.settle", threadId });
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("retries a settle the engine refused on the next pass", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 1, maxChats: 10 }));
        const [only] = yield* harness.waitFor("thread.create", 1);
        const threadId = threadIdOf(only);
        yield* harness.waitFor("thread.turn.start", 1);
        yield* harness.refuseSettles(1);
        yield* harness.runAndFinish(threadId);
        // The refused settle left nothing on record, so the next pass sends it again. Goal state
        // lives in a file, so give the first pass scheduler turns to finish before the clock moves.
        for (let turn = 0; turn < 100; turn += 1) yield* Effect.yieldNow;
        yield* TestClock.adjust("5 seconds");
        const [settle] = yield* harness.waitFor("thread.settle", 1);
        expect(settle).toEqual({ type: "thread.settle", threadId });
        yield* waitForGoal((goal) => goal?.chats[0]?.settled === true);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("adds agents to a goal and starts it when it was not running", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        const [goal] = yield* service.create(
          settings({ concurrency: 1, maxChats: 4, agents: [{ modelSelection: CODEX, count: 1 }] }),
        );
        yield* harness.waitFor("thread.create", 1);
        yield* service.stop(goal!.id);
        const [after] = yield* service.addAgents(goal!.id, 3);
        expect(after?.status).toBe("running");
        expect(after?.concurrency).toBe(4);
        expect(after?.agents[0]?.count).toBe(4);
        expect(after?.maxChats).toBe(7);
        yield* harness.waitFor("thread.create", 4);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("ignores historical Beads settings and gives workers the plan-work flow", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        const [goal] = yield* service.create(
          settings({ useBeads: true, concurrency: 1, maxChats: null }),
        );
        expect(goal?.useBeads).toBe(false);
        const [turn] = yield* harness.waitFor("thread.turn.start", 1);
        expect(textOf(turn)).toContain("plan-work select --plan PLAN.md");
        expect(textOf(turn)).toContain("plan-work land --owner-token TOKEN");
        expect(textOf(turn)).not.toContain("bd ");
        expect(textOf(turn)).not.toContain("agent-work");
        expect(harness.beadAccesses).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "stops starting agents after several in a row cannot finish, without touching the rest",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          const service = yield* GoalService.GoalService;
          yield* Effect.forkScoped(service.loop);
          yield* Effect.yieldNow;
          yield* Ref.set(harness.threadState, {
            reply: "Cannot merge.\nNEEDS ATTENTION",
            turnState: "completed",
          });
          yield* service.create(
            settings({
              concurrency: 5,
              agents: [{ modelSelection: CODEX, count: 5 }],
              maxChats: null,
              stopAfterProblems: 2,
            }),
          );
          const creates = yield* harness.waitFor("thread.create", 5);
          yield* harness.finishStuck(threadIdOf(creates[0]));
          yield* harness.finishStuck(threadIdOf(creates[1]));
          yield* waitForGoal((goal) => goal?.status !== "running");
          const [goal] = yield* service.list;
          expect(goal?.detail).toContain("The last 2 workers found no task to run");
          expect(goal?.chats.filter((chat) => chat.status === "running")).toHaveLength(3);
          expect(
            (yield* harness.drain).filter((command) => command.type === "thread.turn.interrupt"),
          ).toEqual([]);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("holds new agents while a chat reports only blocked work, until another finishes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* Ref.set(harness.threadState, {
          reply:
            "All waiting.\nBLOCKED TASKS — unfinished work remains, but every piece waits on work that is not done yet.",
          turnState: "completed",
        });
        yield* service.create(settings({ concurrency: 2, maxChats: null }));
        const [first, second] = yield* harness.waitFor("thread.create", 2);
        yield* harness.finishStuck(threadIdOf(first));
        yield* waitForGoal((goal) => goal?.holdStarts === true);
        for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
        const [held] = yield* service.list;
        expect(held?.holdStarts).toBe(true);
        expect(held?.chats.find((chat) => chat.threadId === threadIdOf(first))?.blockedWork).toBe(
          true,
        );
        expect(harness.log.filter((command) => command.type === "thread.create")).toHaveLength(2);

        // Another agent finishing real work frees the blocked tasks: starting resumes.
        yield* Ref.set(harness.threadState, { reply: "Merged.", turnState: "completed" });
        yield* harness.runAndFinish(threadIdOf(second));
        yield* harness.waitFor("thread.create", 3);
        expect((yield* service.list)[0]?.holdStarts).toBeUndefined();
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("asks the Overseer to diagnose a real no-ready-work stall", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Ref.set(harness.threadState, {
        reply:
          "BLOCKED TASKS — unfinished work remains, but every piece waits on a prerequisite that is not done yet.",
        turnState: "completed",
      });
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 1, maxChats: null, overseer: true }));
        const [worker] = yield* harness.waitFor("thread.create", 1);
        yield* harness.finishStuck(threadIdOf(worker));
        const creates = yield* harness.waitFor("thread.create", 2);
        expect(creates).toHaveLength(2);
        expect(creates[1]?.type === "thread.create" ? creates[1].title : "").toBe("Goal overseer");
        const turns = yield* harness.waitFor("thread.turn.start", 3);
        expect(textOf(turns[2])).toContain("T3-OVERSEER/1");
        const goal = yield* waitForGoal(
          (current) => current?.escalations?.[0]?.status === "reviewing",
        );
        expect(goal?.escalations?.[0]).toMatchObject({ kind: "blocked", status: "reviewing" });
        expect(goal?.escalations?.[0]?.reason).toContain("BLOCKED TASKS");
        expect(harness.log.filter((command) => command.type === "thread.create")).toHaveLength(2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "a stuck goal opens a stuck escalation for an overseer, and a resolution carries on",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Ref.set(harness.threadState, { reply: "boom", turnState: "error" });
        yield* Effect.gen(function* () {
          const service = yield* GoalService.GoalService;
          yield* Effect.forkScoped(service.loop);
          yield* Effect.yieldNow;
          yield* service.create(settings({ concurrency: 1, stopAfterProblems: 1, overseer: true }));
          const [worker] = yield* harness.waitFor("thread.create", 1);
          yield* harness.runAndFinish(threadIdOf(worker));
          const [, overseer] = yield* harness.waitFor("thread.create", 2);
          expect(overseer?.type === "thread.create" ? overseer.title : "").toBe("Goal overseer");
          const briefing = textOf((yield* harness.waitFor("thread.turn.start", 2))[1]);
          expect(briefing).toContain("T3-OVERSEER/1");
          expect(briefing).toContain("t3_escalation_list");
          const goal = yield* waitForGoal(
            (current) => current?.escalations?.[0]?.status === "reviewing",
          );
          expect(goal?.status).toBe("running");
          expect(goal?.escalations?.[0]).toMatchObject({
            kind: "stuck",
            status: "reviewing",
            overseerThreadId: threadIdOf(overseer),
          });

          const escalationId = goal!.escalations![0]!.id;
          yield* service.resolveEscalation(
            escalationId,
            { action: "retry", note: "Run the install step first.", guidance: "Install first." },
            "overseer",
          );
          const [after] = yield* service.list;
          expect(after?.escalations?.[0]).toMatchObject({
            status: "resolved",
            resolution: { action: "retry", by: "overseer" },
          });
          expect(after?.guidance).toBe("Install first.");
          // The overseer's turn ends; the goal carries on and a new worker starts.
          // The failed worker's provider is set aside for its errors, so the goal waits for it.
          yield* harness.runAndFinish(threadIdOf(overseer));
          yield* waitForGoal((goal) => goal?.waitingUntil !== undefined);
          expect((yield* service.list)[0]?.status).toBe("running");
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect(
    "an overseer that needs a sign-in is not relaunched on every tick, and a restart runs it once",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Ref.set(harness.threadState, { reply: "boom", turnState: "error" });
        yield* Effect.gen(function* () {
          const service = yield* GoalService.GoalService;
          yield* Effect.forkScoped(service.loop);
          yield* Effect.yieldNow;
          yield* service.create(settings({ concurrency: 1, stopAfterProblems: 1, overseer: true }));
          const [worker] = yield* harness.waitFor("thread.create", 1);
          yield* harness.runAndFinish(threadIdOf(worker));
          const [, overseer] = yield* harness.waitFor("thread.create", 2);
          // An overseer that said nothing: its failure is the provider's, not a finished attempt.
          yield* Ref.set(harness.threadState, { reply: "", turnState: "error" });
          yield* harness.sessionEvent(threadIdOf(overseer), {
            status: "running",
            activeTurnId: "turn-2",
          });
          yield* harness.sessionEvent(threadIdOf(overseer), {
            status: "error",
            activeTurnId: null,
            lastError: "APP_SHELL_NOT_LOADED: the desktop login keyring is locked",
          });

          // The scheduler reaches its decision with the login hold in place: no launch, one note.
          const goal = (yield* waitForGoal((current) => current?.detail !== undefined))!;
          yield* harness.drain;
          expect(goal.pauses).toEqual([
            expect.objectContaining({ instanceId: "codex", reason: "login" }),
          ]);
          expect(goal.detail).toContain("sign in");
          expect(goal.escalations?.[0]).toMatchObject({ status: "open" });
          const creates = () => harness.log.filter((command) => command.type === "thread.create");
          expect(creates()).toHaveLength(2);

          // Stopping and starting the goal is the operator's retry: one overseer turn on the same provider.
          yield* service.stop(goal.id);
          yield* service.restart(goal.id);
          yield* harness.waitFor("thread.create", 3);
          yield* harness.drain;
          expect(creates()).toHaveLength(3);
          expect(creates()[2]).toMatchObject({ modelSelection: { instanceId: "codex" } });
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect(
    "a worker that still needs attention after its nudge is held, and a reply continues it",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Ref.set(harness.threadState, {
          reply: "Cannot merge.\nNEEDS ATTENTION",
          turnState: "completed",
        });
        yield* Effect.gen(function* () {
          const service = yield* GoalService.GoalService;
          yield* Effect.forkScoped(service.loop);
          yield* Effect.yieldNow;
          yield* service.create(settings({ concurrency: 1, stopAfterProblems: 5, overseer: true }));
          const [worker] = yield* harness.waitFor("thread.create", 1);
          yield* harness.finishStuck(threadIdOf(worker));
          const [, overseer] = yield* harness.waitFor("thread.create", 2);
          expect(overseer?.type === "thread.create" ? overseer.title : "").toBe("Goal overseer");
          const [held] = yield* service.list;
          expect(held?.chats[0]).toMatchObject({ status: "running" });
          expect(held?.escalations?.[0]).toMatchObject({
            kind: "attention",
            threadId: threadIdOf(worker),
          });
          const escalationId = held!.escalations![0]!.id;
          expect(held?.chats[0]?.escalationId).toBe(escalationId);

          yield* service.replyEscalation(escalationId, "Rebase onto main, then retry.", "overseer");
          const turns = yield* harness.waitFor("thread.turn.start", 4);
          const reply = turns.at(-1);
          expect(reply?.type === "thread.turn.start" ? reply.threadId : "").toBe(
            threadIdOf(worker),
          );
          expect(textOf(reply)).toContain("Rebase onto main, then retry.");
          const [after] = yield* service.list;
          expect(after?.escalations?.[0]).toMatchObject({
            status: "resolved",
            resolution: { action: "replied", by: "overseer" },
          });
          expect(after?.chats[0]?.escalationId).toBeUndefined();
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("a held worker gets at most three escalation rounds, then goes to the person", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Ref.set(harness.threadState, {
        reply: "Cannot merge.\nNEEDS ATTENTION",
        turnState: "completed",
      });
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 1, stopAfterProblems: 9, overseer: true }));
        const [worker] = yield* harness.waitFor("thread.create", 1);
        yield* harness.finishStuck(threadIdOf(worker));
        yield* harness.waitFor("thread.create", 2);
        for (let round = 1; round <= 3; round++) {
          const [goal] = yield* service.list;
          const open = goal!.escalations!.findLast(
            (escalation) => escalation.status === "open" || escalation.status === "reviewing",
          );
          yield* service.replyEscalation(open!.id, `Attempt ${round}.`, "overseer");
          yield* harness.runAndFinish(threadIdOf(worker));
          // Held means the worker's chat points at the escalation (set just after it is added).
          yield* waitForGoal(
            (goal) =>
              (goal?.escalations ?? []).length >= round + 1 &&
              (round >= 3 || goal?.chats[0]?.escalationId !== undefined),
          );
        }
        yield* waitForGoal((goal) => goal?.chats[0]?.status !== "running");
        const [goal] = yield* service.list;
        expect(goal?.escalations).toHaveLength(4);
        expect(goal?.escalations?.at(-1)).toMatchObject({
          status: "needs-person",
          resolution: { by: "server" },
        });
        expect(goal?.chats[0]).toMatchObject({ status: "attention" });
        expect(goal?.chats[0]?.escalationId).toBeUndefined();
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("an overseer that leaves an escalation unhandled twice hands it to the person", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Ref.set(harness.threadState, { reply: "boom", turnState: "error" });
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 1, stopAfterProblems: 1, overseer: true }));
        const [worker] = yield* harness.waitFor("thread.create", 1);
        yield* harness.runAndFinish(threadIdOf(worker));
        const [, firstOverseer] = yield* harness.waitFor("thread.create", 2);
        // The first overseer ends without touching the escalation: it goes back to open.
        yield* harness.runAndFinish(threadIdOf(firstOverseer));
        const [, , secondOverseer] = yield* harness.waitFor("thread.create", 3);
        expect(secondOverseer?.type === "thread.create" ? secondOverseer.title : "").toBe(
          "Goal overseer",
        );
        yield* harness.runAndFinish(threadIdOf(secondOverseer));
        yield* waitForGoal((goal) => goal?.status !== "running");
        const [goal] = yield* service.list;
        expect(goal?.escalations?.[0]).toMatchObject({
          rounds: 2,
          status: "needs-person",
          resolution: { by: "server" },
        });
        expect(goal?.status).toBe("failed");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("overseer models take turns and one that is out of usage is skipped", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const gemini = (instanceId: string) => ({
        instanceId: ProviderInstanceId.make(instanceId),
        model: "gemini-3.8-flash",
      });
      yield* Ref.set(harness.providers, [
        providerSnapshot("codex"),
        providerSnapshot("agy2"),
        providerSnapshot("agy3", {
          usageLimits: {
            checkedAt: "2026-10-04T12:00:00.000Z",
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 100,
                resetsAt: "2099-01-01T00:00:00.000Z",
              },
            ],
          },
        }),
        providerSnapshot("agy4"),
      ]);
      yield* Ref.set(harness.threadState, { reply: "boom", turnState: "error" });
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(
          settings({
            concurrency: 1,
            stopAfterProblems: 1,
            overseer: true,
            overseerAgents: [gemini("agy2"), gemini("agy3"), gemini("agy4")],
          }),
        );
        const [worker] = yield* harness.waitFor("thread.create", 1);
        yield* harness.runAndFinish(threadIdOf(worker));
        const [, firstOverseer] = yield* harness.waitFor("thread.create", 2);
        expect(firstOverseer).toMatchObject({ modelSelection: gemini("agy2") });
        // The first overseer leaves the escalation open; the next turn goes to the next account,
        // and agy3 is out of usage.
        yield* harness.runAndFinish(threadIdOf(firstOverseer));
        const [, , secondOverseer] = yield* harness.waitFor("thread.create", 3);
        expect(secondOverseer).toMatchObject({ modelSelection: gemini("agy4") });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("overseer model fallback skips an unavailable Gemini model for the hour", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const models = [
        "gemini-3.8-flash-high",
        "gemini-3.8-flash",
        "gemini-3.8-flash-medium",
        "gemini-3.8-flash-low",
      ].map((slug) => ({ slug }));
      const agy = providerSnapshot("antigravity", { driver: "antigravity", models });
      const selection = (model: string) => ({ instanceId: "antigravity", model });
      yield* Ref.set(harness.providers, [providerSnapshot("codex"), agy]);
      yield* Ref.set(harness.threadState, { reply: "boom", turnState: "error" });
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 1, stopAfterProblems: 1, overseer: true }));
        const [worker] = yield* harness.waitFor("thread.create", 1);
        yield* harness.runAndFinish(threadIdOf(worker));
        const [, first] = yield* harness.waitFor("thread.create", 2);
        expect(first).toMatchObject({ modelSelection: selection("gemini-3.8-flash-high") });

        yield* Ref.set(harness.threadState, { reply: "", turnState: "error" });
        yield* harness.sessionEvent(threadIdOf(first), {
          status: "running",
          activeTurnId: "turn-2",
        });
        yield* harness.sessionEvent(threadIdOf(first), {
          status: "error",
          activeTurnId: null,
          lastError: 'The agent did not accept the model "gemini-3.8-flash-high"',
        });
        const [, , second] = yield* harness.waitFor("thread.create", 3);
        expect(second).toMatchObject({ modelSelection: selection("gemini-3.8-flash") });

        yield* Ref.set(harness.threadState, { reply: "Reviewed.", turnState: "completed" });
        yield* harness.runAndFinish(threadIdOf(second));
        const [, , , third] = yield* harness.waitFor("thread.create", 4);
        expect(third).toMatchObject({ modelSelection: selection("gemini-3.8-flash") });
        expect(third).not.toMatchObject({ modelSelection: selection("gemini-3.8-flash-high") });
        const [goal] = yield* service.list;
        expect(goal?.pauses).toContainEqual(
          expect.objectContaining({ instanceId: "antigravity", model: "gemini-3.8-flash-high" }),
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("overseer model failure leaves another Antigravity account available", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const unavailable = "gemini-3.8-flash-high";
      const agy = (instanceId: string) =>
        providerSnapshot(instanceId, {
          driver: "antigravity",
          models: [{ slug: unavailable }, { slug: "gemini-3.8-flash" }],
        });
      yield* Ref.set(harness.providers, [providerSnapshot("codex"), agy("agy2"), agy("agy3")]);
      yield* Ref.set(harness.threadState, { reply: "boom", turnState: "error" });
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 1, stopAfterProblems: 1, overseer: true }));
        const [worker] = yield* harness.waitFor("thread.create", 1);
        yield* harness.runAndFinish(threadIdOf(worker));
        const [, first] = yield* harness.waitFor("thread.create", 2);
        if (!first || first.type !== "thread.create") {
          throw new Error("Expected an overseer thread.create command");
        }
        expect(first.modelSelection).toMatchObject({ instanceId: "agy2", model: unavailable });

        yield* Ref.set(harness.threadState, { reply: "", turnState: "error" });
        yield* harness.sessionEvent(threadIdOf(first), {
          status: "running",
          activeTurnId: "turn-2",
        });
        yield* harness.sessionEvent(threadIdOf(first), {
          status: "error",
          activeTurnId: null,
          lastError: `The agent did not accept the model "${unavailable}"`,
        });
        const [, , second] = yield* harness.waitFor("thread.create", 3);
        if (!second || second.type !== "thread.create") {
          throw new Error("Expected the fallback overseer thread.create command");
        }
        expect(second.modelSelection).toMatchObject({ instanceId: "agy3", model: unavailable });
        const [goal] = yield* service.list;
        expect(goal?.pauses).toContainEqual(
          expect.objectContaining({ instanceId: "agy2", model: unavailable }),
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("overseer model guidance names the exact tool arguments and plan recovery step", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Ref.set(harness.threadState, { reply: "boom", turnState: "error" });
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 1, stopAfterProblems: 1, overseer: true }));
        const [worker] = yield* harness.waitFor("thread.create", 1);
        yield* harness.runAndFinish(threadIdOf(worker));
        const turns = yield* harness.waitFor("thread.turn.start", 2);
        const prompt = textOf(turns[1]);
        const calls = [
          ["t3_escalation_list", EscalationToolkit.tools.t3_escalation_list, ["goalId"]],
          ["t3_escalation_read", EscalationToolkit.tools.t3_escalation_read, ["id"]],
          ["t3_thread_read", OrchestratorToolkit.tools.t3_thread_read, ["threadId"]],
          ["t3_goal_read", GoalToolkit.tools.t3_goal_read, ["goalId"]],
          ["t3_repo_git", RepoToolkit.tools.t3_repo_git, ["projectId", "view"]],
        ] as const;
        for (const [name, tool, keys] of calls) {
          const schema = Tool.getJsonSchema(tool) as {
            readonly properties: Readonly<Record<string, unknown>>;
          };
          for (const key of keys) expect(schema.properties).toHaveProperty(key);
          expect(prompt).toContain(`${name} {${keys.join(", ")}}`);
        }
        expect(prompt).toContain("t3_goal_preview_plan");
        expect(prompt).toContain("exact plan path");
        expect(prompt.length).toBeLessThan(2000);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "with no overseer models chosen, overseers rotate over the Antigravity accounts after the first",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const gemini = (instanceId: string) => ({
          instanceId: ProviderInstanceId.make(instanceId),
          model: "gemini-3.8-flash-high",
        });
        const agy = (instanceId: string, overrides: Record<string, unknown> = {}) =>
          providerSnapshot(instanceId, { driver: "antigravity", ...overrides });
        yield* Ref.set(harness.providers, [
          providerSnapshot("codex"),
          agy("antigravity"),
          agy("antigravity_agy_2"),
          agy("antigravity_agy_3", {
            usageLimits: {
              checkedAt: "2026-10-04T12:00:00.000Z",
              windows: [
                {
                  id: "weekly",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: 100,
                  resetsAt: "2099-01-01T00:00:00.000Z",
                },
              ],
            },
          }),
          agy("antigravity_agy_4"),
        ]);
        yield* Ref.set(harness.threadState, { reply: "boom", turnState: "error" });
        yield* Effect.gen(function* () {
          const service = yield* GoalService.GoalService;
          yield* Effect.forkScoped(service.loop);
          yield* Effect.yieldNow;
          yield* service.create(settings({ concurrency: 1, stopAfterProblems: 1, overseer: true }));
          const [worker] = yield* harness.waitFor("thread.create", 1);
          yield* harness.runAndFinish(threadIdOf(worker));
          const [, firstOverseer] = yield* harness.waitFor("thread.create", 2);
          expect(firstOverseer).toMatchObject({ modelSelection: gemini("antigravity_agy_2") });
          yield* harness.runAndFinish(threadIdOf(firstOverseer));
          const [, , secondOverseer] = yield* harness.waitFor("thread.create", 3);
          expect(secondOverseer).toMatchObject({ modelSelection: gemini("antigravity_agy_4") });
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("stopping a goal leaves working chats alone and still records them", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(settings({ concurrency: 2 }));
        const [first] = yield* harness.waitFor("thread.create", 2);
        yield* service.stop((yield* service.list)[0]!.id);
        expect(
          (yield* harness.drain).filter((command) => command.type === "thread.turn.interrupt"),
        ).toEqual([]);
        yield* harness.runAndFinish(threadIdOf(first));
        yield* waitForGoal((goal) => goal?.chats[0]?.status !== "running");
        const [goal] = yield* service.list;
        expect(goal?.status).toBe("stopped");
        expect(goal?.chats[0]?.status).toBe("completed");
        expect(harness.log.filter((command) => command.type === "thread.create")).toHaveLength(2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("applies edited settings to a running goal", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* service.create(settings({ concurrency: 1, maxChats: null }));
        yield* harness.waitFor("thread.create", 1);
        const [goal] = yield* service.list;
        const [edited] = yield* service.update(
          goal!.id,
          settings({
            name: "Renamed goal",
            prompt: "Do the new thing.",
            concurrency: 3,
            agents: [{ modelSelection: CODEX, count: 3 }],
            maxChats: null,
          }),
        );
        expect(edited).toMatchObject({
          name: "Renamed goal",
          prompt: "Do the new thing.",
          concurrency: 3,
        });
        const creates = yield* harness.waitFor("thread.create", 3);
        expect(creates).toHaveLength(3);
        const turns = yield* harness.waitFor("thread.turn.start", 3);
        expect(textOf(turns[2])).toContain("Do the new thing.");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("starts chats one spacing apart", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarnessWith(15_000);
      yield* Effect.gen(function* () {
        const service = yield* GoalService.GoalService;
        yield* Effect.forkScoped(service.loop);
        yield* Effect.yieldNow;
        yield* service.create(
          settings({ concurrency: 3, agents: [{ modelSelection: CODEX, count: 3 }] }),
        );
        yield* harness.waitFor("thread.create", 1);
        expect(
          (yield* harness.drain).filter((command) => command.type === "thread.create"),
        ).toHaveLength(1);
        yield* TestClock.adjust("16 seconds");
        yield* harness.waitFor("thread.create", 2);
        yield* TestClock.adjust("16 seconds");
        yield* harness.waitFor("thread.create", 3);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

it("a finished overseer is not progress, so repeated stalls reach the stuck cap", () => {
  const chat = (overseer: boolean, minute: number) => ({
    status: "completed",
    overseer,
    startedAt: `2026-10-27T01:0${minute}:00.000Z`,
    completedAt: `2026-10-27T01:0${minute}:30.000Z`,
  });
  const stuck = (minute: number) => ({
    kind: "stuck",
    createdAt: `2026-10-27T01:0${minute}:00.000Z`,
  });
  const goal = (chats: Array<ReturnType<typeof chat>>) =>
    ({
      createdAt: "2026-10-27T01:00:00.000Z",
      chats,
      escalations: [stuck(1), stuck(3), stuck(5)],
    }) as never;
  expect(GoalService.stuckSinceProgress(goal([chat(true, 2), chat(true, 4), chat(true, 6)]))).toBe(
    3,
  );
  expect(GoalService.stuckSinceProgress(goal([chat(false, 4)]))).toBe(1);
});

it("picks the model furthest below its own count, and nothing once lanes or the cap are used", () => {
  const chat = (status: string, agentIndex: number) => ({
    status,
    agentIndex,
    startedAt: "2026-10-04T12:00:01.000Z",
  });
  const goal = (chats: Array<ReturnType<typeof chat>>, extra = {}) =>
    ({
      status: "running",
      concurrency: 3,
      maxChats: null,
      createdAt: "2026-10-04T12:00:00.000Z",
      agents: [{ count: 2 }, { count: 1 }],
      chats,
      ...extra,
    }) as never;

  expect(GoalService.nextAgentIndex(goal([]))).toBe(0);
  expect(GoalService.nextAgentIndex(goal([chat("running", 0)]))).toBe(1);
  // Every model is at its own count.
  expect(
    GoalService.nextAgentIndex(goal([chat("running", 0), chat("running", 0), chat("running", 1)])),
  ).toBeUndefined();
  // A failed chat closes its lane: 2 running + 1 failed fills 3 lanes.
  expect(
    GoalService.nextAgentIndex(goal([chat("running", 0), chat("running", 1), chat("failed", 0)])),
  ).toBeUndefined();
  expect(
    GoalService.nextAgentIndex(goal([chat("completed", 0), chat("completed", 0)], { maxChats: 2 })),
  ).toBeUndefined();
  expect(GoalService.nextAgentIndex(goal([], { status: "stopped" }))).toBeUndefined();
});

it("counts chunks from Beads, leaving epics out and treating the rest as blocked", () => {
  const all = JSON.stringify([
    { id: "e", status: "open", issue_type: "epic" },
    { id: "a", status: "closed", issue_type: "task" },
    { id: "b", status: "in_progress", issue_type: "task" },
    { id: "c", status: "open", issue_type: "task", title: "C" },
    { id: "d", status: "open", issue_type: "task" },
  ]);
  const ready = JSON.stringify([{ id: "c", title: "C", status: "open", issue_type: "task" }]);
  expect(summarizeBeads(all, ready)).toEqual({
    ready: [{ id: "c", title: "C" }],
    working: 1,
    blocked: 1,
    done: 1,
  });
  expect(summarizeBeads("not json", "")).toEqual({ ready: [], working: 0, blocked: 0, done: 0 });
});
