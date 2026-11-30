import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentId,
  OVERVIEW_BUCKETS,
  type OverviewBucket,
  type OverviewIdleItems,
  type OverviewItem,
  type OverviewReason,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ArrowRightIcon,
  BriefcaseBusinessIcon,
  ChevronDownIcon,
  MessageSquareReplyIcon,
} from "lucide-react";
import { useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironment } from "../../state/environments";
import {
  ensureCoordinatorThread,
  globalOrchestratorEnvironment,
} from "../../state/globalOrchestrator";
import { useEnvironmentQuery } from "../../state/query";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { Skeleton } from "../ui/skeleton";

const BUCKET_LABELS: Record<OverviewBucket, string> = {
  waiting_on_you: msg("Waiting on you"),
  ready_for_review: msg("Ready for review"),
  working: msg("Working", { $context: "threads whose agent is running" }),
  landing: msg("Landing", { $context: "pull requests about to merge" }),
  idle: msg("Idle", { $context: "threads with nothing running" }),
};

// Coloured text is kept for threads that want the user; running and idle ones stay muted.
const TONES = {
  attention: "text-warning-foreground",
  question: "text-info-foreground",
  failed: "text-destructive-foreground",
  ready: "text-success-foreground",
  quiet: "text-muted-foreground",
} as const;

const REASONS: Record<OverviewReason, { label: string; tone: keyof typeof TONES }> = {
  needs_approval: { label: msg("Needs approval"), tone: "attention" },
  has_question: { label: msg("Has a question for you"), tone: "question" },
  subagent_needs_approval: { label: msg("Subagent needs approval"), tone: "attention" },
  guest_request: { label: msg("Guest message to review"), tone: "question" },
  plan_ready: { label: msg("Plan ready to accept"), tone: "question" },
  needs_sign_in: { label: msg("Needs sign-in"), tone: "attention" },
  workflow_question: { label: msg("Workflow question waiting"), tone: "question" },
  run_failed: { label: msg("Run failed"), tone: "failed" },
  usage_limit: { label: msg("Usage limit reached"), tone: "attention" },
  checks_failing: { label: msg("PR checks failing"), tone: "failed" },
  changes_requested: { label: msg("Changes requested on PR"), tone: "attention" },
  checks_passing: { label: msg("PR checks passing"), tone: "ready" },
  unread_result: { label: msg("Finished, not yet read"), tone: "ready" },
  agent_working: { label: msg("Agent working"), tone: "quiet" },
  subagents_running: { label: msg("Subagents running"), tone: "quiet" },
  monitor_running: { label: msg("Monitor running"), tone: "quiet" },
  background_work: { label: msg("Background work running"), tone: "quiet" },
  pr_approved: { label: msg("PR approved"), tone: "ready" },
  resumes_after_limit: { label: msg("Resumes after usage limit"), tone: "quiet" },
  idle: { label: msg("Idle", { $context: "threads with nothing running" }), tone: "quiet" },
};

const DECISION_BUCKETS: ReadonlySet<OverviewBucket> = new Set([
  "waiting_on_you",
  "ready_for_review",
]);

/**
 * The coordinator's briefing as a thread details block, in every thread: what needs a decision,
 * every open thread on request, and the way back to the coordinator. Threads open beside the
 * one you are in, like subagents.
 */
export function CoordinatorDetails({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const config = useAtomValue(globalOrchestratorEnvironment.configAtom(threadRef.environmentId));
  if (config?.enabled !== true) return null;
  return <Briefing threadRef={threadRef} coordinatorThreadId={config.threadId} />;
}

function Briefing({
  threadRef,
  coordinatorThreadId,
}: {
  readonly threadRef: ScopedThreadRef;
  /** Null until the coordinator first starts. */
  readonly coordinatorThreadId: ThreadId | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const projects = useProjects();
  const { environmentId } = threadRef;
  const otherEnvironmentIds = useConnectedEnvironmentIds().filter((id) => id !== environmentId);
  const overview = useEnvironmentQuery(
    globalOrchestratorEnvironment.overviewAtom(environmentId),
    m,
  );
  const [expanded, setExpanded] = useState(true);
  const [allOpen, setAllOpen] = useState(false);
  const [idleOpen, setIdleOpen] = useState(false);
  const idle = useEnvironmentQuery(
    allOpen && idleOpen
      ? globalOrchestratorEnvironment.idleItems({ environmentId, input: {} })
      : null,
    m,
  );
  // Each streamed change rereads the list; keep the last one on screen meanwhile.
  const [lastIdle, setLastIdle] = useState<OverviewIdleItems | null>(null);
  if (idle.data !== null && idle.data !== lastIdle) setLastIdle(idle.data);

  const inCoordinator = coordinatorThreadId === threadRef.threadId;
  const snapshot = overview.data;
  const items = (snapshot?.items ?? []).filter((item) => item.threadId !== coordinatorThreadId);
  const decisions = items.filter((item) => DECISION_BUCKETS.has(item.bucket));
  // Questions asked before a workflow's first agent step have no thread to show; the Workflows page has them.
  const looseQuestions =
    snapshot === null
      ? 0
      : Math.max(
          0,
          snapshot.counts.workflowQuestions -
            snapshot.items.reduce((sum, item) => sum + item.pendingWorkflowQuestionCount, 0),
        );
  const waiting = decisions.length + looseQuestions;
  const total =
    snapshot === null
      ? 0
      : OVERVIEW_BUCKETS.reduce((sum, bucket) => sum + snapshot.counts[bucket], 0) -
        (snapshot.items.length - items.length);
  const projectNames = new Map(
    projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project.title]),
  );

  const goToCoordinator = async () => {
    const threadId = await ensureCoordinatorThread(environmentId);
    if (threadId === null) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };
  // A chip for the thread in the coordinator's composer, at its caret when it is open.
  const ask = async (item: OverviewItem) => {
    const threadId = inCoordinator
      ? coordinatorThreadId
      : await ensureCoordinatorThread(environmentId);
    if (threadId === null) return;
    const record = threadContextRecord(
      scopeThreadRef(environmentId, item.threadId),
      item.title || gt("Untitled thread"),
    );
    useComposerDraftStore
      .getState()
      .addThreadContexts(scopeThreadRef(environmentId, threadId), [record], {
        insertAtCaret: inCoordinator,
      });
    if (!inCoordinator) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
      });
    }
  };
  const row = (item: OverviewItem) => (
    <CoordinatorRow
      key={item.threadId}
      item={item}
      projectName={projectNames.get(item.projectId) ?? null}
      openProps={trigger((intent) =>
        openSideThread({
          threadRef: scopeThreadRef(environmentId, item.threadId),
          panelRef: threadRef,
          intent,
          navigate: (target) =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(target),
            }),
        }),
      )}
      onAsk={() => void ask(item)}
    />
  );

  return (
    <section aria-label={gt("Coordinator")} className="flex flex-col">
      <ThreadDetailsControl aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <BriefcaseBusinessIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}>
          <T>Coordinator</T>
        </span>
        {snapshot === null ? null : waiting > 0 ? (
          <span className="flex shrink-0 items-center gap-1.5 text-warning-foreground text-xs">
            <span aria-hidden className="size-1.5 rounded-full bg-warning" />
            {gt("{count} to decide", { count: waiting })}
          </span>
        ) : (
          <span className="shrink-0 text-muted-foreground text-xs">
            <T>All clear</T>
          </span>
        )}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            THREAD_DETAILS_PANEL_CHEVRON_CLASS,
            "transition-transform",
            !expanded && "-rotate-90",
          )}
        />
      </ThreadDetailsControl>
      {!expanded ? null : snapshot === null ? (
        overview.error === null ? (
          <div role="status" className="px-2.5 py-1.5">
            <span className="sr-only">
              <T>Loading threads…</T>
            </span>
            <Skeleton className="h-4 w-40" />
          </div>
        ) : (
          <p className="px-2.5 py-1.5 text-destructive-foreground text-xs" role="alert">
            {overview.error}
          </p>
        )
      ) : (
        <>
          {decisions.length === 0 ? null : (
            <ul className="m-0 max-h-[18rem] list-none overflow-y-auto p-0">
              {decisions.map(row)}
            </ul>
          )}
          {looseQuestions > 0 ? (
            <ThreadDetailsControl tone="muted" onClick={() => void navigate({ to: "/workflows" })}>
              <IconColumn />
              <span className="min-w-0 flex-1 truncate text-info-foreground text-xs">
                {gt(
                  "{count, plural, one {# workflow question waits} other {# workflow questions wait}} in Workflows",
                  { count: looseQuestions },
                )}
              </span>
            </ThreadDetailsControl>
          ) : null}
          {otherEnvironmentIds.map((otherId) => (
            <OtherMachineWaiting key={otherId} environmentId={otherId} />
          ))}
          {total - decisions.length > 0 ? (
            <ThreadDetailsControl
              tone="muted"
              aria-expanded={allOpen}
              onClick={() => setAllOpen(!allOpen)}
            >
              <IconColumn />
              <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}>
                <T>Other threads</T>
              </span>
              <span className="shrink-0 text-xs tabular-nums">{total - decisions.length}</span>
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                  "transition-transform",
                  !allOpen && "-rotate-90",
                )}
              />
            </ThreadDetailsControl>
          ) : null}
          {allOpen ? (
            <>
              {OVERVIEW_BUCKETS.filter(
                (bucket) => bucket !== "idle" && !DECISION_BUCKETS.has(bucket),
              ).map((bucket) => {
                const rows = items.filter((item) => item.bucket === bucket);
                return rows.length === 0 ? null : (
                  <ul
                    key={bucket}
                    aria-label={m(BUCKET_LABELS[bucket])}
                    className="m-0 list-none p-0"
                  >
                    {rows.map(row)}
                  </ul>
                );
              })}
              {snapshot.counts.idle > 0 ? (
                <>
                  <ThreadDetailsControl
                    tone="muted"
                    aria-expanded={idleOpen}
                    onClick={() => setIdleOpen(!idleOpen)}
                  >
                    <IconColumn />
                    <span
                      className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}
                    >
                      {m(BUCKET_LABELS.idle)}
                    </span>
                    <span className="shrink-0 text-xs tabular-nums">{snapshot.counts.idle}</span>
                    <ChevronDownIcon
                      aria-hidden
                      className={cn(
                        THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                        "transition-transform",
                        !idleOpen && "-rotate-90",
                      )}
                    />
                  </ThreadDetailsControl>
                  {!idleOpen ? null : (idle.data ?? lastIdle) === null ? (
                    <div role="status" className="px-2.5 py-1.5">
                      <span className="sr-only">
                        <T>Loading threads…</T>
                      </span>
                      <Skeleton className="h-4" />
                    </div>
                  ) : (
                    <ul
                      aria-label={m(BUCKET_LABELS.idle)}
                      className="m-0 max-h-[18rem] list-none overflow-y-auto p-0"
                    >
                      {(idle.data ?? lastIdle)!.items
                        .filter((item) => item.threadId !== coordinatorThreadId)
                        .map(row)}
                    </ul>
                  )}
                </>
              ) : null}
            </>
          ) : null}
          {inCoordinator ? null : (
            <ThreadDetailsControl tone="muted" onClick={() => void goToCoordinator()}>
              <ArrowRightIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
              <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}>
                <T>Go to coordinator</T>
              </span>
            </ThreadDetailsControl>
          )}
        </>
      )}
    </section>
  );
}

// Lines rows up with the block's label, past its icon.
function IconColumn() {
  return <span aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />;
}

function CoordinatorRow({
  item,
  projectName,
  openProps,
  onAsk,
}: {
  readonly item: OverviewItem;
  readonly projectName: string | null;
  readonly openProps: ReturnType<ReturnType<typeof useSideThreadTrigger>>;
  readonly onAsk: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const reason = REASONS[item.reason];
  const title = item.title || gt("Untitled thread");
  const pullRequest = item.pullRequest;
  return (
    <li className="group relative flex items-center rounded-lg">
      <ThreadDetailsControl
        size="sm"
        variant="ghost"
        part="row"
        multiline
        aria-label={gt("Open {title}: {reason}", { title, reason: m(reason.label) })}
        {...openProps}
      >
        <IconColumn />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            dir="auto"
            className="block truncate text-sm font-medium leading-4 text-foreground/85"
          >
            {title}
          </span>
          <span className="flex min-w-0 items-center gap-1 font-normal text-2xs">
            <span className={cn("min-w-0 shrink truncate", TONES[reason.tone])}>
              {m(reason.label)}
            </span>
            {projectName === null ? null : (
              <span dir="auto" className="min-w-0 shrink-[2] truncate text-muted-foreground">
                · {projectName}
              </span>
            )}
            {pullRequest === null ? null : (
              <span className="ms-auto shrink-0 text-muted-foreground tabular-nums">
                #{pullRequest.number}
              </span>
            )}
          </span>
        </span>
      </ThreadDetailsControl>
      <div className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
        <ThreadDetailsControl
          size="icon-xs"
          variant="ghost"
          part="icon"
          tone="primary"
          aria-label={gt("Ask the coordinator about {title}", { title })}
          title={gt("Ask the coordinator")}
          onClick={onAsk}
        >
          <MessageSquareReplyIcon aria-hidden className="size-3.5" />
        </ThreadDetailsControl>
      </div>
    </li>
  );
}

/** The sessions bar counts every machine, so the briefing says where the rest wait. */
function OtherMachineWaiting({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const machine = useEnvironment(environmentId)?.label ?? environmentId;
  const waiting =
    useAtomValue(globalOrchestratorEnvironment.countsAtom(environmentId))?.waiting_on_you ?? 0;
  if (waiting === 0) return null;
  return (
    <p className="py-1 ps-9 pe-2.5 text-warning-foreground text-xs">
      {gt(
        "{waiting, plural, one {{waiting} thread waits} other {{waiting} threads wait}} on you on {machine}",
        { waiting, machine },
      )}
    </p>
  );
}
