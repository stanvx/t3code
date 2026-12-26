import {
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
  type OverviewSnapshot,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type ThreadPullRequestSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as OverviewSnapshotService from "./OverviewSnapshotService.ts";

const NOW = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
const projectId = ProjectId.make("project-1");

const shell = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId,
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
};

const pullRequest = (snapshot: Partial<ThreadPullRequestSnapshot>) => ({
  pullRequests: [
    {
      host: "github.com",
      repository: "acme/app",
      number: 7,
      url: "https://github.com/acme/app/pull/7",
      source: "agent" as const,
      linkedAt: "2026-11-01T00:00:00.000Z",
      stack: null,
      snapshot: {
        state: "open" as const,
        title: "Fix",
        headBranch: "fix",
        baseBranch: "main",
        isDraft: false,
        updatedAt: null,
        syncedAt: "2026-11-01T00:00:00.000Z",
        ...snapshot,
      },
    },
  ],
});
const request = (kind: "permission" | "user_input", extra: { userOnly?: boolean } = {}) => ({
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make(`request-${kind}`),
    kind,
    createdAt: NOW,
    ...extra,
  },
});
const LATER = DateTime.makeUnsafe("2026-11-01T01:00:00.000Z");
const running = { status: "running" as const, activityRunStatus: "running" as const };
const passing = pullRequest({ checksState: "passing" });
const failing = pullRequest({ checksState: "failing" });
const approved = pullRequest({ checksState: "passing", reviewDecision: "approved" });
const changesRequested = pullRequest({
  checksState: "passing",
  reviewDecision: "changes-requested",
});
const usageLimit = (autoResume: boolean) => ({
  status: "failed" as const,
  lastErrorClass: "usage_limit" as const,
  limitRecovery: {
    runId: RunId.make("run-1"),
    resetAt: "2026-11-01T05:00:00.000Z",
    autoResume,
  },
});
/** A run that ended at NOW, last opened at `visitedAt`. */
const ended = (status: "completed" | "failed" | "interrupted", visitedAt: DateTime.Utc | null) => ({
  status,
  latestRunCompletedAt: NOW,
  lastVisitedAt: visitedAt,
});
const BEFORE = DateTime.makeUnsafe("2026-10-31T23:00:00.000Z");
const prWatch = {
  kind: "monitor" as const,
  taskId: "pull-request-watch:github.com/acme/app#7",
  awaited: true as const,
};

describe("bucketOverviewThread", () => {
  it.each([
    {
      name: "an approval",
      thread: request("permission"),
      bucket: "waiting_on_you",
      reason: "needs_approval",
    },
    {
      name: "a question",
      thread: request("user_input"),
      bucket: "waiting_on_you",
      reason: "has_question",
    },
    {
      name: "a subagent waiting on an approval, while it runs",
      thread: running,
      context: { childNeedsApproval: true },
      bucket: "waiting_on_you",
      reason: "subagent_needs_approval",
    },
    {
      name: "a workflow question",
      thread: {},
      context: { pendingWorkflowQuestionCount: 1 },
      bucket: "waiting_on_you",
      reason: "workflow_question",
    },
    {
      name: "a guest request",
      thread: { pendingGuestMessageCount: 2 },
      bucket: "waiting_on_you",
      reason: "guest_request",
    },
    {
      name: "a plan to accept",
      thread: { interactionMode: "plan" as const, hasActionableProposedPlan: true },
      bucket: "waiting_on_you",
      reason: "plan_ready",
    },
    {
      name: "a plan still being written",
      thread: { interactionMode: "plan" as const, hasActionableProposedPlan: true, ...running },
      bucket: "working",
      reason: "agent_working",
    },
    {
      name: "a failed run not yet opened",
      thread: ended("failed", BEFORE),
      bucket: "waiting_on_you",
      reason: "run_failed",
    },
    {
      name: "a failed run in a thread never opened",
      thread: ended("failed", null),
      bucket: "waiting_on_you",
      reason: "run_failed",
    },
    {
      name: "a failed run opened since",
      thread: ended("failed", LATER),
      bucket: "idle",
      reason: "idle",
    },
    {
      name: "a usage limit that waits on the user",
      thread: usageLimit(false),
      bucket: "waiting_on_you",
      reason: "usage_limit",
    },
    {
      name: "failing checks once the agent stopped",
      thread: failing,
      bucket: "waiting_on_you",
      reason: "checks_failing",
    },
    {
      name: "changes requested once the agent stopped",
      thread: changesRequested,
      bucket: "waiting_on_you",
      reason: "changes_requested",
    },
    {
      name: "failing checks while the agent works on them",
      thread: { ...failing, ...running },
      bucket: "working",
      reason: "agent_working",
    },
    {
      name: "a question above passing checks and a live run",
      thread: { ...request("user_input"), ...passing, ...running },
      bucket: "waiting_on_you",
      reason: "has_question",
    },
    { name: "a live run", thread: running, bucket: "working", reason: "agent_working" },
    {
      name: "a live run above passing checks",
      thread: { ...passing, ...running },
      bucket: "working",
      reason: "agent_working",
    },
    {
      name: "a running subagent",
      thread: { pendingBackgroundTasks: [{ kind: "subagent" as const, taskId: "task-1" }] },
      bucket: "working",
      reason: "subagents_running",
    },
    {
      name: "a monitor",
      thread: { pendingBackgroundTasks: [{ kind: "monitor" as const, taskId: "task-1" }] },
      bucket: "working",
      reason: "monitor_running",
    },
    {
      name: "a reply not yet read, held open only by T3's PR watch",
      thread: {
        ...ended("completed", BEFORE),
        ...passing,
        status: "waiting" as const,
        pendingBackgroundTasks: [prWatch],
      },
      bucket: "ready_for_review",
      reason: "unread_result",
    },
    {
      name: "a read reply held open only by T3's PR watch",
      thread: {
        ...ended("completed", LATER),
        status: "waiting" as const,
        pendingBackgroundTasks: [prWatch],
      },
      bucket: "idle",
      reason: "idle",
    },
    {
      name: "a reply not yet read above an awaited monitor",
      thread: {
        ...ended("completed", BEFORE),
        status: "waiting" as const,
        pendingBackgroundTasks: [
          { kind: "monitor" as const, taskId: "task-1", awaited: true as const },
        ],
      },
      bucket: "ready_for_review",
      reason: "unread_result",
    },
    {
      name: "a monitor line's wake",
      thread: {
        ...ended("completed", BEFORE),
        status: "waiting" as const,
        latestRunBackgroundWake: true,
        pendingBackgroundTasks: [
          { kind: "monitor" as const, taskId: "task-1", awaited: true as const },
        ],
      },
      bucket: "working",
      reason: "monitor_running",
    },
    {
      name: "passing checks",
      thread: passing,
      bucket: "ready_for_review",
      reason: "checks_passing",
    },
    {
      name: "a result not yet read",
      thread: ended("completed", BEFORE),
      bucket: "ready_for_review",
      reason: "unread_result",
    },
    {
      name: "a result already read",
      thread: ended("completed", LATER),
      bucket: "idle",
      reason: "idle",
    },
    {
      name: "a run the user stopped",
      thread: ended("interrupted", BEFORE),
      bucket: "idle",
      reason: "idle",
    },
    {
      name: "a live run above an approved PR",
      thread: { ...approved, ...running },
      bucket: "working",
      reason: "agent_working",
    },
    { name: "an approved PR", thread: approved, bucket: "landing", reason: "pr_approved" },
    {
      name: "a draft with passing checks",
      thread: pullRequest({ checksState: "passing", isDraft: true }),
      bucket: "idle",
      reason: "idle",
    },
    {
      name: "a usage limit that resumes by itself",
      thread: usageLimit(true),
      bucket: "idle",
      reason: "resumes_after_limit",
    },
    {
      name: "a usage limit that resumes by itself, ended after the last visit",
      thread: { ...usageLimit(true), latestRunCompletedAt: NOW, lastVisitedAt: BEFORE },
      bucket: "idle",
      reason: "resumes_after_limit",
    },
    {
      name: "failing checks on an older open PR beside a newer passing one",
      thread: {
        pullRequests: [
          {
            ...pullRequest({ checksState: "failing", updatedAt: "2026-11-01T00:00:00.000Z" })
              .pullRequests[0]!,
          },
          {
            ...pullRequest({ checksState: "passing", updatedAt: "2026-11-02T00:00:00.000Z" })
              .pullRequests[0]!,
            number: 8,
            url: "https://github.com/acme/app/pull/8",
          },
        ],
      },
      bucket: "waiting_on_you",
      reason: "checks_failing",
    },
    { name: "nothing", thread: {}, bucket: "idle", reason: "idle" },
  ])("puts a thread with $name in $bucket", ({ thread, context, bucket, reason }) => {
    expect(
      OverviewSnapshotService.bucketOverviewThread(shell("t", thread), {
        pendingWorkflowQuestionCount: 0,
        childNeedsApproval: false,
        ...context,
      }),
    ).toEqual({ bucket, reason });
  });
});

const byId = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
  new Map(threads.map((thread) => [thread.id, thread] as const));

const child = (
  id: string,
  parent: string,
  relationship: { subagent: true } | { sideChat: true },
  overrides: Partial<OrchestrationV2ThreadShell> = {},
) =>
  shell(id, {
    creationSource: "server",
    lineage: {
      rootThreadId: ThreadId.make(parent),
      parentThreadId: ThreadId.make(parent),
      relationshipToParent: "subagent" in relationship ? "subagent" : null,
      ...("sideChat" in relationship ? { sideChat: true } : {}),
    },
    ...overrides,
  });

const build = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  coordinatorThreadId: string | null = null,
) =>
  OverviewSnapshotService.buildOverviewSnapshot({
    threads: byId(threads),
    questions: [],
    coordinatorThreadId: coordinatorThreadId === null ? null : ThreadId.make(coordinatorThreadId),
    generatedAt: "2026-11-03T00:00:00.000Z",
  });

describe("buildOverviewSnapshot", () => {
  it("lists open threads by bucket, leaving out settled, archived and child threads", () => {
    const later = DateTime.makeUnsafe("2026-11-02T00:00:00.000Z");
    const workflowStep = (id: string) =>
      shell(id, {
        lineage: {
          rootThreadId: ThreadId.make(id),
          parentThreadId: null,
          relationshipToParent: null,
          workflowStep: true,
        },
      });
    const snapshot = OverviewSnapshotService.buildOverviewSnapshot({
      threads: byId([
        shell("idle"),
        shell("working-old", running),
        shell("working-new", { ...running, updatedAt: later }),
        shell("asking", request("permission")),
        shell("reviewable", passing),
        shell("settled", { settledOverride: "settled", settledAt: NOW }),
        shell("archived", { archivedAt: NOW }),
        child("subagent", "idle", { subagent: true }, running),
        workflowStep("step-asking"),
        workflowStep("step-quiet"),
      ]),
      questions: [
        { thread: { threadId: "step-asking" } },
        { thread: { threadId: "step-asking" } },
        { thread: null },
      ],
      coordinatorThreadId: null,
      generatedAt: "2026-11-03T00:00:00.000Z",
    });
    expect(snapshot.items.map(({ threadId, bucket }) => [threadId, bucket])).toEqual([
      ["asking", "waiting_on_you"],
      ["step-asking", "waiting_on_you"],
      ["working-new", "working"],
      ["working-old", "working"],
      ["reviewable", "ready_for_review"],
      ["idle", "idle"],
    ]);
    expect(snapshot.items[0]).toMatchObject({ hasPendingApproval: true });
    expect(snapshot.items[1]).toMatchObject({
      pendingWorkflowQuestionCount: 2,
      hasPendingApproval: false,
    });
    // The question asked before its workflow's first agent step has no thread, but still waits.
    expect(snapshot.counts).toEqual({
      waiting_on_you: 3,
      ready_for_review: 1,
      working: 2,
      landing: 0,
      idle: 1,
      workflowQuestions: 3,
    });
  });

  it("puts a parent in waiting_on_you while its subagent waits on an approval", () => {
    const snapshot = build([
      shell("parent", running),
      child("subagent", "parent", { subagent: true }, { ...running, ...request("permission") }),
    ]);
    expect(snapshot.items).toEqual([
      expect.objectContaining({
        threadId: ThreadId.make("parent"),
        bucket: "waiting_on_you",
        reason: "subagent_needs_approval",
      }),
    ]);
  });

  it("rolls a request up a chain of subagents and through a side chat", () => {
    const snapshot = build([
      shell("root"),
      child("outer", "root", { subagent: true }, running),
      child("inner", "outer", { subagent: true }, { ...running, ...request("permission") }),
      shell("chatty"),
      child("side", "chatty", { sideChat: true }, request("user_input")),
    ]);
    expect(snapshot.items.map(({ threadId, reason }) => [threadId, reason])).toEqual([
      ["chatty", "subagent_needs_approval"],
      ["root", "subagent_needs_approval"],
    ]);
  });

  it("leaves a parent alone when a coordinator can answer its subagent", () => {
    const snapshot = build([
      shell("parent", running),
      // A plain question goes to the coordinating agent, and an ended run asks nobody.
      child("asks", "parent", { subagent: true }, { ...running, ...request("user_input") }),
      child("ended", "parent", { subagent: true }, request("permission")),
      // Provider-native subagents ask on their parent's own run.
      child(
        "native",
        "parent",
        { subagent: true },
        { ...running, ...request("permission"), creationSource: "provider" },
      ),
    ]);
    expect(snapshot.items.map(({ reason }) => reason)).toEqual(["agent_working"]);
  });

  it("rolls up a subagent's user-only card", () => {
    const snapshot = build([
      shell("parent", running),
      child(
        "secret",
        "parent",
        { subagent: true },
        { ...running, ...request("user_input", { userOnly: true }) },
      ),
    ]);
    expect(snapshot.items.map(({ reason }) => reason)).toEqual(["subagent_needs_approval"]);
  });

  it("shows the coordinator only while it waits on the user", () => {
    expect(build([shell("coordinator", running)], "coordinator").items).toEqual([]);
    expect(build([shell("coordinator", ended("failed", null))], "coordinator").items).toEqual([
      expect.objectContaining({ threadId: ThreadId.make("coordinator"), reason: "run_failed" }),
    ]);
    expect(
      build([shell("coordinator", request("permission"))], "coordinator").counts.waiting_on_you,
    ).toBe(1);
  });

  it("streams a busy machine's overview in a small frame", () => {
    const threads = [
      ...Array.from({ length: 180 }, (_, index) =>
        shell(`idle-${index}`, { title: `An idle thread with an ordinary title ${index}` }),
      ),
      ...Array.from({ length: 20 }, (_, index) =>
        shell(`active-${index}`, {
          title: `A thread whose agent is working on something ${index}`,
          ...running,
          ...passing,
        }),
      ),
    ];
    const full = build(threads);
    const streamed = OverviewSnapshotService.activeOverview(full);
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
    expect(streamed.items).toHaveLength(20);
    expect(streamed.counts).toEqual(full.counts);
    // 200 open threads, 180 of them idle: the frame carries the 20 that are not.
    expect(bytes(streamed)).toBeLessThan(15_000);
    expect(bytes(streamed) * 5).toBeLessThan(bytes(full));
  });
});

const metadataChanged = (threadId: string, sequence: number) =>
  ({
    sequence,
    commandId: null,
    event: { type: "thread.metadata-updated", threadId: ThreadId.make(threadId) },
  }) as unknown as OrchestrationV2StoredEvent;

/** The service over shells in `shells`, with events from `streams`: one stream per follow. */
const serviceLayer = (input: {
  readonly shells: Map<string, OrchestrationV2ThreadShell>;
  readonly reads: Queue.Queue<"full" | "changed">;
  readonly streams: () => Stream.Stream<OrchestrationV2StoredEvent, EventSink.EventSinkV2Error>;
}) =>
  OverviewSnapshotService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getShellSnapshot: (options) =>
            Effect.sync(() => ({
              schemaVersion: 2,
              snapshotSequence: 0,
              threads: [...input.shells.values()].filter(
                (thread) => options?.threadIds?.includes(thread.id) ?? true,
              ),
              archivedThreads: [],
            })).pipe(
              Effect.tap(() =>
                Queue.offer(input.reads, options?.threadIds === undefined ? "full" : "changed"),
              ),
            ),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          latestSequence: () => Effect.succeed(0),
          stream: () => input.streams(),
        }),
        Workflows.layerDisabled,
        ServerSettings.layerTest(),
      ),
    ),
  );

describe("OverviewSnapshotService", () => {
  it.effect("sends a frame only when counts or active items change", () =>
    Effect.gen(function* () {
      const shells = new Map([
        ["thread-a", shell("thread-a")],
        ["thread-b", shell("thread-b")],
      ]);
      const reads = yield* Queue.unbounded<"full" | "changed">();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const frames = yield* Queue.unbounded<OverviewSnapshot>();
      const layer = serviceLayer({ shells, reads, streams: () => Stream.fromQueue(events) });

      yield* Effect.gen(function* () {
        const overview = yield* OverviewSnapshotService.OverviewSnapshotService;
        yield* overview.subscribe.pipe(
          Stream.runForEach((frame) => Queue.offer(frames, frame)),
          Effect.forkScoped,
        );
        const first = yield* Queue.take(frames);
        // Idle threads count but are not streamed.
        expect(first.items).toEqual([]);
        expect(first.counts.idle).toBe(2);
        yield* Queue.take(reads);

        // The thread changed in a way no bucket shows, a minute later.
        yield* TestClock.adjust(Duration.minutes(1));
        yield* Queue.offer(events, metadataChanged("thread-a", 1));
        yield* Queue.take(reads);
        // An idle thread's new title changes the idle list but nothing streamed.
        shells.set("thread-b", shell("thread-b", { title: "renamed" }));
        yield* Queue.offer(events, metadataChanged("thread-b", 2));
        yield* Queue.take(reads);
        expect((yield* overview.getIdleItems).map(({ title }) => title)).toEqual([
          "thread-a",
          "renamed",
        ]);

        shells.set("thread-a", shell("thread-a", running));
        yield* Queue.offer(events, metadataChanged("thread-a", 3));
        const next = yield* Queue.take(frames);
        expect(next.items.map(({ bucket }) => bucket)).toEqual(["working"]);
        expect(next.generatedAt).not.toBe(first.generatedAt);
        expect((yield* overview.getIdleItems).map(({ threadId }) => threadId)).toEqual([
          ThreadId.make("thread-b"),
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("reloads and follows again after the event stream fails", () =>
    Effect.gen(function* () {
      const shells = new Map([["thread-a", shell("thread-a")]]);
      const reads = yield* Queue.unbounded<"full" | "changed">();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const frames = yield* Queue.unbounded<OverviewSnapshot>();
      let follows = 0;
      const layer = serviceLayer({
        shells,
        reads,
        streams: () =>
          follows++ === 0
            ? Stream.fail(new EventSink.EventSinkStreamError({ cause: new Error("store closed") }))
            : Stream.fromQueue(events),
      });

      yield* Effect.gen(function* () {
        const overview = yield* OverviewSnapshotService.OverviewSnapshotService;
        yield* overview.subscribe.pipe(
          Stream.runForEach((frame) => Queue.offer(frames, frame)),
          Effect.forkScoped,
        );
        expect((yield* Queue.take(frames)).counts.idle).toBe(1);
        expect(yield* Queue.take(reads)).toBe("full");

        // What changed while nobody followed shows up in the reload.
        shells.set("thread-a", shell("thread-a", running));
        yield* TestClock.adjust(Duration.seconds(1));
        expect(yield* Queue.take(reads)).toBe("full");
        expect((yield* Queue.take(frames)).items.map(({ bucket }) => bucket)).toEqual(["working"]);

        // The second follow keeps going.
        shells.set("thread-a", shell("thread-a", request("permission")));
        yield* Queue.offer(events, metadataChanged("thread-a", 1));
        expect((yield* Queue.take(frames)).items.map(({ bucket }) => bucket)).toEqual([
          "waiting_on_you",
        ]);
        expect(follows).toBe(2);
      }).pipe(Effect.provide(layer));
    }),
  );
});
