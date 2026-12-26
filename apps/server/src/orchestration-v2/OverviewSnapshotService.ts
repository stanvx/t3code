import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  OVERVIEW_BUCKETS,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type OrchestratorMcpOverviewSnapshotInput,
  type OverviewBucket,
  type OverviewReason,
  type OverviewItem,
  type OverviewSnapshot,
  type ThreadId,
  type WorkflowQuestion,
} from "@t3tools/contracts";
import { turnItemCanChangeUserWait } from "@t3tools/shared/agentAwareness";
import {
  isPullRequestWatchTask,
  monitorHoldsWakeCompletion,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  threadPullRequestUpdatedAtMs,
  visibleThreadPullRequests,
} from "@t3tools/shared/threadPullRequests";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSettings from "../serverSettings.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";

export class OverviewSnapshotError extends Schema.TaggedError<OverviewSnapshotError>()(
  "OverviewSnapshotError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to read the thread overview.";
  }
}

export class OverviewSnapshotService extends Context.Service<
  OverviewSnapshotService,
  {
    /** The current overview; a filter narrows its items, never its counts. */
    readonly getSnapshot: (
      filter?: OrchestratorMcpOverviewSnapshotInput,
    ) => Effect.Effect<OverviewSnapshot, OverviewSnapshotError>;
    /** The idle threads the streamed overview leaves out. */
    readonly getIdleItems: Effect.Effect<ReadonlyArray<OverviewItem>, OverviewSnapshotError>;
    /** Counts and non-idle items now, then each time either changes. */
    readonly subscribe: Stream.Stream<OverviewSnapshot, OverviewSnapshotError>;
  }
>()("t3/orchestration-v2/OverviewSnapshotService") {}

type OverviewThread = Pick<
  OrchestrationV2ThreadShell,
  | "status"
  | "activityRunStatus"
  | "blockedOnThreadWait"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "pendingGuestMessageCount"
  | "interactionMode"
  | "hasActionableProposedPlan"
  | "lastErrorClass"
  | "limitRecovery"
  | "latestRunCompletedAt"
  | "latestRunBackgroundWake"
  | "lastVisitedAt"
  | "pullRequests"
>;

/** What a thread's bucket depends on besides its own shell. */
export interface OverviewThreadContext {
  readonly pendingWorkflowQuestionCount: number;
  /** A subagent or side chat under this thread waits on the user. */
  readonly childNeedsApproval: boolean;
}

const NO_CONTEXT: OverviewThreadContext = {
  pendingWorkflowQuestionCount: 0,
  childNeedsApproval: false,
};

const LIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

function primaryPullRequest(thread: Pick<OrchestrationV2ThreadShell, "pullRequests">) {
  const newestFirst = [...visibleThreadPullRequests(thread.pullRequests ?? [])].sort(
    (left, right) => threadPullRequestUpdatedAtMs(right) - threadPullRequestUpdatedAtMs(left),
  );
  return newestFirst.find((link) => link.snapshot?.state === "open") ?? newestFirst[0] ?? null;
}

const visitedSince = (thread: OverviewThread, at: DateTime.Utc | null | undefined) =>
  thread.lastVisitedAt != null && at != null && !DateTime.isLessThan(thread.lastVisitedAt, at);

/** The first bucket of `OVERVIEW_BUCKETS` the thread qualifies for, and why. */
export function bucketOverviewThread(
  thread: OverviewThread,
  context: OverviewThreadContext = NO_CONTEXT,
): { readonly bucket: OverviewBucket; readonly reason: OverviewReason } {
  const waiting = (reason: OverviewReason) => ({ bucket: "waiting_on_you" as const, reason });
  const request = thread.pendingRuntimeRequest;
  if (request !== null) {
    return waiting(
      request.kind === "user_input"
        ? "has_question"
        : request.kind === "auth_refresh"
          ? "needs_sign_in"
          : "needs_approval",
    );
  }
  if (context.childNeedsApproval) return waiting("subagent_needs_approval");
  if (context.pendingWorkflowQuestionCount > 0) return waiting("workflow_question");
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return waiting("guest_request");
  // A "waiting" shell with no live run has ended its turn and holds only for background work.
  const running =
    thread.activityRunStatus != null ||
    (LIVE_RUN_STATUSES.has(thread.status) && thread.status !== "waiting") ||
    thread.blockedOnThreadWait === true;
  if (!running && thread.interactionMode === "plan" && thread.hasActionableProposedPlan) {
    return waiting("plan_ready");
  }
  const resumesAfterLimit =
    thread.lastErrorClass === "usage_limit" && thread.limitRecovery?.autoResume === true;
  // A failure the user has opened since stops waiting on them.
  if (
    thread.status === "failed" &&
    !resumesAfterLimit &&
    !visitedSince(thread, thread.latestRunCompletedAt)
  ) {
    return waiting(thread.lastErrorClass === "usage_limit" ? "usage_limit" : "run_failed");
  }
  // T3 watches a PR for the thread; that is not the agent working.
  const tasks = (thread.pendingBackgroundTasks ?? []).filter(
    (task) => !isPullRequestWatchTask(task),
  );
  const snapshot = primaryPullRequest(thread)?.snapshot;
  const openPullRequest = snapshot?.state === "open" && !snapshot.isDraft ? snapshot : null;
  // Failing checks or requested changes on any open PR wait on the user once the agent has stopped.
  if (!running && tasks.length === 0) {
    const open = visibleThreadPullRequests(thread.pullRequests ?? []).flatMap((link) =>
      link.snapshot?.state === "open" && !link.snapshot.isDraft ? [link.snapshot] : [],
    );
    if (open.some((pr) => pr.checksState === "failing")) return waiting("checks_failing");
    if (open.some((pr) => pr.reviewDecision === "changes-requested")) {
      return waiting("changes_requested");
    }
  }
  if (running) return { bucket: "working", reason: "agent_working" };
  // As the sidebar's unseen completion: a run that ended on its own after the last visit. It
  // outranks background work, since the reply may ask something; a monitor line's wake does not.
  if (
    thread.lastVisitedAt != null &&
    thread.latestRunCompletedAt != null &&
    thread.status !== "interrupted" &&
    thread.status !== "cancelled" &&
    // Failures are judged above: unviewed ones wait on the user, a usage limit resumes itself.
    thread.status !== "failed" &&
    !monitorHoldsWakeCompletion(thread) &&
    DateTime.isGreaterThan(thread.latestRunCompletedAt, thread.lastVisitedAt)
  ) {
    return { bucket: "ready_for_review", reason: "unread_result" };
  }
  if (tasks.some((task) => task.kind === "subagent")) {
    return { bucket: "working", reason: "subagents_running" };
  }
  if (tasks.some((task) => task.kind === "monitor")) {
    return { bucket: "working", reason: "monitor_running" };
  }
  if (tasks.length > 0) return { bucket: "working", reason: "background_work" };
  if (
    openPullRequest?.checksState === "passing" &&
    (openPullRequest.reviewDecision ?? "review-required") === "review-required"
  ) {
    return { bucket: "ready_for_review", reason: "checks_passing" };
  }
  if (openPullRequest?.reviewDecision === "approved") {
    return { bucket: "landing", reason: "pr_approved" };
  }
  return {
    bucket: "idle",
    reason: resumesAfterLimit && thread.status === "failed" ? "resumes_after_limit" : "idle",
  };
}

const isChildThread = (thread: OrchestrationV2ThreadShell) =>
  thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat === true;

/** Unsettled and unarchived: a listed thread, a workflow step, or a child that may ask for one. */
function isOpenThread(thread: OrchestrationV2ThreadShell): boolean {
  return (
    thread.deletedAt === null &&
    thread.archivedAt === null &&
    thread.settledOverride !== "settled" &&
    (isListedThreadLineage(thread.lineage) ||
      thread.lineage.workflowStep === true ||
      isChildThread(thread))
  );
}

/**
 * A child whose request only the user can answer, as the sidebar rolls it up: a side chat's
 * request, or a live T3 subagent's approval or user-only card. Coordinators answer the rest.
 */
function childNeedsUser(thread: OrchestrationV2ThreadShell): boolean {
  const request = thread.pendingRuntimeRequest;
  if (request === null || request.kind === "auth_refresh") return false;
  if (thread.lineage.sideChat === true) return true;
  return (
    !isProviderNativeSubagentThread(thread) &&
    (thread.activityRunStatus != null || LIVE_RUN_STATUSES.has(thread.status)) &&
    (request.kind !== "user_input" || request.userOnly === true)
  );
}

/** The listed threads above each child that needs the user. */
function threadsWithChildRequests(
  threads: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
): ReadonlySet<ThreadId> {
  const flagged = new Set<ThreadId>();
  for (const child of threads.values()) {
    if (!isChildThread(child) || !childNeedsUser(child)) continue;
    const seen = new Set<ThreadId>([child.id]);
    let parentId = child.lineage.parentThreadId;
    while (parentId !== null && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = threads.get(parentId);
      if (parent === undefined || !isChildThread(parent)) {
        flagged.add(parentId);
        break;
      }
      parentId = parent.lineage.parentThreadId;
    }
  }
  return flagged;
}

export function buildOverviewSnapshot(input: {
  readonly threads: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly questions: ReadonlyArray<{ readonly thread: { readonly threadId: string } | null }>;
  readonly coordinatorThreadId: ThreadId | null;
  readonly generatedAt: string;
}): OverviewSnapshot {
  const questionsByThread = new Map<string, number>();
  for (const { thread } of input.questions) {
    if (thread !== null) {
      questionsByThread.set(thread.threadId, (questionsByThread.get(thread.threadId) ?? 0) + 1);
    }
  }
  const childRequests = threadsWithChildRequests(input.threads);
  const items: Array<OverviewItem> = [];
  for (const thread of input.threads.values()) {
    if (!isOpenThread(thread) || isChildThread(thread)) continue;
    const questionCount = questionsByThread.get(thread.id) ?? 0;
    // A workflow step thread is not listed in the sidebar; it shows only while its run asks.
    if (!isListedThreadLineage(thread.lineage) && questionCount === 0) continue;
    const placed = bucketOverviewThread(thread, {
      pendingWorkflowQuestionCount: questionCount,
      childNeedsApproval: childRequests.has(thread.id),
    });
    // The coordinator is the overview's reader, so it shows only when it needs the user itself.
    if (thread.id === input.coordinatorThreadId && placed.bucket !== "waiting_on_you") continue;
    const link = primaryPullRequest(thread);
    items.push({
      threadId: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      ...placed,
      pullRequest:
        link === null
          ? null
          : { number: link.number, url: link.url, checksState: link.snapshot?.checksState ?? null },
      // The shell carries only the newest pending request.
      hasPendingApproval: thread.pendingRuntimeRequest !== null,
      pendingWorkflowQuestionCount: questionCount,
      updatedAt: DateTime.formatIso(thread.updatedAt),
    });
  }
  items.sort(
    (left, right) =>
      OVERVIEW_BUCKETS.indexOf(left.bucket) - OVERVIEW_BUCKETS.indexOf(right.bucket) ||
      right.updatedAt.localeCompare(left.updatedAt) ||
      left.threadId.localeCompare(right.threadId),
  );
  const counts = {
    waiting_on_you: 0,
    ready_for_review: 0,
    working: 0,
    landing: 0,
    idle: 0,
    workflowQuestions: input.questions.length,
  };
  for (const item of items) counts[item.bucket] += 1;
  // A question asked before the workflow's first agent step has no thread, but still waits on you.
  counts.waiting_on_you += input.questions.filter(({ thread }) => thread === null).length;
  return { generatedAt: input.generatedAt, counts, items };
}

/** What clients stream: counts for every bucket, items for all but idle. */
export const activeOverview = (snapshot: OverviewSnapshot): OverviewSnapshot => ({
  ...snapshot,
  items: snapshot.items.filter((item) => item.bucket !== "idle"),
});

/** Buckets default to all but idle; counts always cover every thread. */
function filterOverviewSnapshot(
  snapshot: OverviewSnapshot,
  filter: OrchestratorMcpOverviewSnapshotInput,
): OverviewSnapshot {
  const buckets = new Set<OverviewBucket>(
    filter.buckets ?? OVERVIEW_BUCKETS.filter((bucket) => bucket !== "idle"),
  );
  if (filter.includeIdle === true) buckets.add("idle");
  return {
    ...snapshot,
    items: snapshot.items.filter(
      (item) =>
        buckets.has(item.bucket) &&
        (filter.projectId === undefined || item.projectId === filter.projectId),
    ),
  };
}

/** Transcript deltas cannot move a thread between buckets; skipping them keeps reads rare. */
function canChangeOverview(event: OrchestrationV2DomainEvent): boolean {
  if (event.type === "message.updated") return false;
  if (event.type === "turn-item.updated") {
    return (
      turnItemUpdateCanEndBackgroundWork(event.payload) || turnItemCanChangeUserWait(event.payload)
    );
  }
  return true;
}

const sameOverview = (left: OverviewSnapshot, right: OverviewSnapshot) =>
  JSON.stringify([left.counts, left.items]) === JSON.stringify([right.counts, right.items]);

// A follower that fails reloads everything and follows again, so a frozen overview heals.
const FOLLOW_RETRY = Schedule.exponential("250 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(10))),
  ),
  Schedule.jittered,
);

// Long enough for a cold start's first full read; the follower keeps retrying after it.
const FIRST_SNAPSHOT_WAIT = Duration.seconds(30);

class OverviewFollowEnded extends Schema.TaggedError<OverviewFollowEnded>()(
  "OverviewFollowEnded",
  {},
) {}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const workflows = yield* Workflows.Workflows;
  const settings = yield* ServerSettings.ServerSettingsService;
  const layerScope = yield* Effect.scope;
  // Only the follower fiber writes these; readers see `current`, so no read waits on a refresh.
  const current = yield* SubscriptionRef.make<OverviewSnapshot | null>(null);
  const threads = new Map<ThreadId, OrchestrationV2ThreadShell>();
  let questions: ReadonlyArray<WorkflowQuestion> = [];
  let started = false;

  const keep = (shells: ReadonlyArray<OrchestrationV2ThreadShell>) => {
    for (const shell of shells) if (isOpenThread(shell)) threads.set(shell.id, shell);
  };

  // `watch` lists the open questions on every change; `questions` refuses while workflows are off.
  const questionLists = Workflows.wholeLists(workflows.watch).pipe(
    Stream.map((list) => list.questions),
  );

  // Runs once per coalesced batch, so it shares the batch's span.
  const rebuild = Effect.fnUntraced(function* () {
    const [serverSettings, now] = yield* Effect.all([settings.getSettings, DateTime.now]);
    const next = buildOverviewSnapshot({
      threads,
      questions,
      coordinatorThreadId: serverSettings.globalOrchestrator.threadId,
      generatedAt: DateTime.formatIso(now),
    });
    const previous = yield* SubscriptionRef.get(current);
    if (previous === null || !sameOverview(previous, next)) {
      yield* SubscriptionRef.set(current, next);
    }
  });

  /** A changed thread, the open questions, or `null` for a settings change. */
  type Change = ThreadId | ReadonlyArray<WorkflowQuestion> | null;

  const refresh = Effect.fn("OverviewSnapshotService.refresh")(function* (
    changes: ReadonlyArray<Change>,
  ) {
    const threadIds = new Set<ThreadId>();
    for (const change of changes) {
      if (typeof change === "string") threadIds.add(change);
      else if (change !== null) questions = change;
    }
    if (threadIds.size > 0) {
      const read = yield* orchestrator.getShellSnapshot({ threadIds: [...threadIds] });
      for (const threadId of threadIds) threads.delete(threadId);
      keep(read.threads);
    }
    yield* rebuild();
  });

  // A full read, then every change after it. Never ends without failing, so the retry restarts it.
  const follow = Effect.gen(function* () {
    const afterSequence = yield* eventSink.latestSequence();
    const [initial, firstQuestions] = yield* Effect.all([
      orchestrator.getShellSnapshot({ location: "active", unsettledOnly: true }),
      Stream.runHead(questionLists),
    ]);
    threads.clear();
    keep(initial.threads);
    questions = Option.getOrElse(firstQuestions, () => []);
    yield* rebuild();
    const changedThreads = eventSink.stream({ afterSequence }).pipe(
      Stream.filter((stored) => canChangeOverview(stored.event)),
      Stream.map((stored): Change => stored.event.threadId),
    );
    // Questions and the coordinator's id live outside the event log.
    const rebuilds = Stream.merge(
      questionLists,
      settings.streamChanges.pipe(Stream.map((): Change => null)),
    );
    // One refresh at a time; whatever arrives meanwhile is folded into the next one.
    yield* Stream.merge(changedThreads, rebuilds).pipe(Stream.runForEachArray(refresh));
    return yield* new OverviewFollowEnded();
  });

  const ensureStarted = Effect.suspend(() => {
    if (started) return Effect.void;
    started = true;
    return follow.pipe(
      Effect.tapCause((cause) => Effect.logWarning("Thread overview stopped following", cause)),
      Effect.retry(FOLLOW_RETRY),
      Effect.forkIn(layerScope),
      Effect.asVoid,
    );
  });

  const latest = SubscriptionRef.changes(current).pipe(Stream.filter(Predicate.isNotNull));

  const snapshotNow = ensureStarted.pipe(
    Effect.andThen(Stream.runHead(latest)),
    Effect.flatMap(Effect.fromOption),
    Effect.timeout(FIRST_SNAPSHOT_WAIT),
    Effect.mapError((cause) => new OverviewSnapshotError({ cause })),
  );

  return OverviewSnapshotService.of({
    getSnapshot: Effect.fn("OverviewSnapshotService.getSnapshot")(function* (filter) {
      const snapshot = yield* snapshotNow;
      const stamped = { ...snapshot, generatedAt: DateTime.formatIso(yield* DateTime.now) };
      return filter === undefined
        ? activeOverview(stamped)
        : filterOverviewSnapshot(stamped, filter);
    }),
    getIdleItems: snapshotNow.pipe(
      Effect.map((snapshot) => snapshot.items.filter((item) => item.bucket === "idle")),
      Effect.withSpan("OverviewSnapshotService.getIdleItems"),
    ),
    subscribe: Stream.unwrap(
      ensureStarted.pipe(
        Effect.as(
          latest.pipe(
            Stream.map(activeOverview),
            // An idle thread's change moves no count and no streamed item, so it sends nothing.
            Stream.changesWith(sameOverview),
            // Each frame is a whole active overview, so a slow client needs only the newest.
            Stream.buffer({ capacity: 1, strategy: "sliding" }),
          ),
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(OverviewSnapshotService, make);
