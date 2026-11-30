import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type OverviewItem,
  type OverviewSnapshot,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GlobalOrchestratorService from "./GlobalOrchestratorService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as OverviewSnapshotService from "./OverviewSnapshotService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const scratchProjectId = ProjectId.make("project-scratch");
const homeProjectId = ProjectId.make("project-home");
const GONE_AT = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");
const model = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku-5-5" };

type Shell = Pick<
  OrchestrationV2ThreadShell,
  "id" | "archivedAt" | "settledOverride" | "autoSettleDisabledAt"
>;

/** The service over in-memory threads; a launch can be made to fail once, as a crash would. */
const harness = Effect.fnUntraced(function* (
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
) {
  const launches: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  // As the store keeps them: a deleted thread keeps its row but has no shell.
  const shells = new Map<ThreadId, Shell>();
  const rows = new Set<ThreadId>();
  const runStatus = new Map<string, string>();
  const frames = yield* Queue.unbounded<OverviewSnapshot>();
  let crashNextLaunch = false;
  // As the orchestrator keeps receipts: a refused command id stays refused.
  const refused = new Set<string>();
  const running = new Set<ThreadId>();
  const layer = GlobalOrchestratorService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          ensureScratchProject: Effect.succeed({ projectId: scratchProjectId }),
        }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          launch: (input) =>
            Effect.suspend(() => {
              if (crashNextLaunch) {
                crashNextLaunch = false;
                return Effect.die("server stopped mid-launch");
              }
              launches.push(input);
              const threadId = input.threadId!;
              rows.add(threadId);
              shells.set(threadId, {
                id: threadId,
                archivedAt: null,
                settledOverride: null,
                autoSettleDisabledAt: null,
              });
              return Effect.succeed({ threadId, projection: {} as never, resumed: false });
            }),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) =>
            Effect.sync(() => (shells.get(threadId) ?? null) as OrchestrationV2ThreadShell | null),
          getThreadProjection: () =>
            Effect.sync(
              () =>
                ({
                  runs: [...runStatus].map(([userMessageId, status]) => ({
                    userMessageId,
                    status,
                  })),
                }) as never,
            ),
          dispatch: (command) =>
            Effect.suspend(() => {
              if (
                refused.has(command.commandId) ||
                (command.type === "thread.settle" && running.has(command.threadId))
              ) {
                refused.add(command.commandId);
                return Effect.fail(
                  new Orchestrator.OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "The thread is still running. Stop it before settling.",
                  }),
                );
              }
              dispatched.push(command);
              if (command.type === "message.dispatch") runStatus.set(command.messageId, "queued");
              if (command.type === "thread.settle") {
                const shell = shells.get(command.threadId);
                if (shell !== undefined) {
                  shells.set(command.threadId, { ...shell, settledOverride: "settled" });
                }
              }
              return Effect.succeed({} as never);
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          findThread: (threadId) => Effect.sync(() => (rows.has(threadId) ? ({} as never) : null)),
        }),
        Layer.mock(OverviewSnapshotService.OverviewSnapshotService)({
          subscribe: Stream.fromQueue(frames),
        }),
      ),
    ),
    Layer.provideMerge(ServerSettings.layerTest(settings)),
  );
  return {
    layer,
    launches,
    dispatched,
    shells,
    running,
    runStatus,
    frames,
    crashNextLaunch: () => {
      crashNextLaunch = true;
    },
  };
});

describe("GlobalOrchestratorService", () => {
  it.effect("creates one coordinator and another only once it is gone", () =>
    Effect.gen(function* () {
      const { layer, launches, dispatched, shells } = yield* harness();
      yield* Effect.gen(function* () {
        const service = yield* GlobalOrchestratorService.GlobalOrchestratorService;
        const settings = yield* ServerSettings.ServerSettingsService;

        const configured = yield* service.setConfig({ enabled: true, modelSelection: model });
        expect(configured).toMatchObject({
          enabled: true,
          threadId: null,
          projectId: null,
          modelSelection: model,
          runtimeMode: "approval-required",
        });
        expect(launches).toEqual([]);

        const first = yield* service.ensureThread();
        const again = yield* service.ensureThread();
        expect(first.threadId).not.toBeNull();
        expect(again).toEqual(first);
        expect(launches).toHaveLength(1);
        expect(launches[0]).toMatchObject({
          threadId: first.threadId,
          commandId: `global-orchestrator:${first.threadId}`,
          projectId: scratchProjectId,
          modelSelection: model,
          // Never the project's default, which may be full access.
          runtimeMode: "approval-required",
          workspaceStrategy: { type: "root" },
        });
        // The built-in brief alone: no user instructions are set.
        expect(launches[0]?.initialMessage?.text).toContain("t3_overview_snapshot");
        expect(launches[0]?.initialMessage?.text).not.toContain("<user_instructions>");
        expect(dispatched).toContainEqual(
          expect.objectContaining({
            type: "thread.auto-settle.set",
            threadId: first.threadId,
            enabled: false,
          }),
        );
        expect((yield* settings.getSettings).globalOrchestrator).toEqual(first);

        // Archived, settled or deleted, the next open replaces it in the current project.
        yield* service.setConfig({ projectId: homeProjectId });
        expect((yield* settings.getSettings).globalOrchestrator.threadId).toBe(first.threadId);
        let previous = first.threadId!;
        for (const gone of [
          { archivedAt: GONE_AT },
          { settledOverride: "settled" as const },
          "deleted" as const,
        ]) {
          if (gone === "deleted") shells.delete(previous);
          else shells.set(previous, { ...shells.get(previous)!, ...gone });
          const replaced = yield* service.ensureThread();
          expect(replaced.threadId).not.toBe(previous);
          expect(launches.at(-1)?.projectId).toBe(homeProjectId);
          previous = replaced.threadId!;
        }
        expect(launches).toHaveLength(4);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("finishes a launch a crash interrupted instead of starting a second coordinator", () =>
    Effect.gen(function* () {
      const { layer, launches, crashNextLaunch } = yield* harness();
      yield* Effect.gen(function* () {
        const service = yield* GlobalOrchestratorService.GlobalOrchestratorService;
        const settings = yield* ServerSettings.ServerSettingsService;
        crashNextLaunch();
        yield* service.ensureThread().pipe(Effect.exit);
        const stored = (yield* settings.getSettings).globalOrchestrator.threadId;
        expect(stored).not.toBeNull();
        expect(launches).toEqual([]);

        const resumed = yield* service.ensureThread();
        expect(resumed.threadId).toBe(stored);
        expect(launches.map(({ threadId, commandId }) => [threadId, commandId])).toEqual([
          [stored, `global-orchestrator:${stored}`],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("recreates the coordinator from the current config and settles the old one", () =>
    Effect.gen(function* () {
      const { layer, launches, dispatched } = yield* harness();
      yield* Effect.gen(function* () {
        const service = yield* GlobalOrchestratorService.GlobalOrchestratorService;
        const first = yield* service.ensureThread();
        yield* service.setConfig({
          projectId: homeProjectId,
          runtimeMode: "full-access",
          instructions: "Reply on a phone screen.",
        });
        const recreated = yield* service.recreateThread();
        expect(recreated.threadId).not.toBe(first.threadId);
        expect(dispatched).toContainEqual(
          expect.objectContaining({ type: "thread.settle", threadId: first.threadId }),
        );
        expect(launches[1]).toMatchObject({
          threadId: recreated.threadId,
          projectId: homeProjectId,
          runtimeMode: "full-access",
          initialMessage: {
            text: expect.stringMatching(
              /t3_overview_snapshot[\s\S]*<user_instructions>\nReply on a phone screen\.\n<\/user_instructions>/,
            ),
          },
        });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("recreates while the old coordinator runs, leaving it to settle once done", () =>
    Effect.gen(function* () {
      const { layer, running, dispatched, shells } = yield* harness();
      yield* Effect.gen(function* () {
        const service = yield* GlobalOrchestratorService.GlobalOrchestratorService;
        const first = (yield* service.ensureThread()).threadId!;
        running.add(first);

        const recreated = yield* service.recreateThread();

        expect(recreated.threadId).not.toBe(first);
        expect(shells.get(first)?.settledOverride).not.toBe("settled");
        expect(dispatched).toContainEqual(
          expect.objectContaining({
            type: "thread.auto-settle.set",
            threadId: first,
            enabled: true,
          }),
        );

        // Once it stops, a later recreate settles the coordinator it replaces.
        const second = recreated.threadId!;
        const third = yield* service.recreateThread();
        expect(third.threadId).not.toBe(second);
        expect(shells.get(second)?.settledOverride).toBe("settled");
      }).pipe(Effect.provide(layer));
    }),
  );
});

const waitingItem = (id: string): OverviewItem => ({
  threadId: ThreadId.make(id),
  projectId: homeProjectId,
  title: `Thread ${id}`,
  bucket: "waiting_on_you",
  reason: "needs_approval",
  pullRequest: null,
  hasPendingApproval: true,
  pendingWorkflowQuestionCount: 0,
  updatedAt: "2026-11-30T00:00:00.000Z",
});

const frame = (...waiting: Array<string>): OverviewSnapshot => ({
  generatedAt: "2026-11-30T00:00:00.000Z",
  counts: {
    waiting_on_you: waiting.length,
    ready_for_review: 0,
    working: 0,
    landing: 0,
    idle: 0,
    workflowQuestions: 0,
  },
  items: waiting.map(waitingItem),
});

describe("coordinator nudges", () => {
  const nudgesOf = (dispatched: ReadonlyArray<OrchestrationV2ServerCommand>) =>
    dispatched.filter((command) => command.type === "message.dispatch");
  const settle = Effect.repeat(Effect.yieldNow, { times: 20 });

  it.effect("are off by default", () =>
    Effect.gen(function* () {
      const { layer, dispatched, frames } = yield* harness({
        globalOrchestrator: { enabled: true },
      });
      yield* Effect.gen(function* () {
        const service = yield* GlobalOrchestratorService.GlobalOrchestratorService;
        yield* service.ensureThread();
        yield* Queue.offer(frames, frame("a"));
        yield* Queue.offer(frames, frame("a", "b"));
        yield* settle;
        expect(nudgesOf(dispatched)).toEqual([]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("queue one wake for threads that start waiting, and none while it is undelivered", () =>
    Effect.gen(function* () {
      const { layer, dispatched, frames, runStatus } = yield* harness({
        globalOrchestrator: { enabled: true, nudges: true },
      });
      const nudges = () => nudgesOf(dispatched);
      yield* Effect.gen(function* () {
        const service = yield* GlobalOrchestratorService.GlobalOrchestratorService;
        const coordinator = (yield* service.ensureThread()).threadId!;

        // What already waited when nudges came on is the baseline, not news.
        yield* Queue.offer(frames, frame("a"));
        yield* Queue.offer(frames, frame("a", "b"));
        yield* Effect.repeat(Effect.yieldNow, { until: () => nudges().length === 1 });
        expect(nudges()[0]).toMatchObject({
          threadId: coordinator,
          dispatchMode: { type: "queue_after_active" },
          text: expect.stringContaining('"Thread b"'),
        });
        expect(nudges()[0]).not.toMatchObject({ text: expect.stringContaining('"Thread a"') });

        // Still queued: news joins it, because the coordinator reads the overview when it runs.
        yield* Queue.offer(frames, frame("a", "b", "c"));
        // The coordinator itself waiting on the user is not a nudge.
        yield* Queue.offer(frames, frame("a", "b", "c", coordinator));
        yield* settle;
        expect(nudges()).toHaveLength(1);

        // Delivered: the next thread that starts waiting queues a new wake.
        runStatus.set((nudges()[0] as { messageId: string }).messageId, "running");
        yield* Queue.offer(frames, frame("a", "b", "c", coordinator, "d"));
        yield* Effect.repeat(Effect.yieldNow, { until: () => nudges().length === 2 });
        expect(nudges()[1]).toMatchObject({ text: expect.stringContaining('"Thread d"') });
      }).pipe(Effect.provide(layer));
    }),
  );
});
