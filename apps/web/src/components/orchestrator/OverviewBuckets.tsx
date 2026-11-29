import {
  OVERVIEW_BUCKETS,
  type OverviewBucket,
  type OverviewItem,
  type OverviewReason,
  type OverviewSnapshot,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { CircleCheckIcon, MessageSquareReplyIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { formatRelativeTime } from "../../timestampFormat";
import { pullRequestChecksStatePresentation } from "../pullRequest/pullRequestPresentation";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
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
  attention: { text: "text-warning-foreground", dot: "bg-warning" },
  question: { text: "text-info-foreground", dot: "bg-info" },
  failed: { text: "text-destructive-foreground", dot: "bg-destructive" },
  ready: { text: "text-success-foreground", dot: "bg-success" },
  running: { text: "text-muted-foreground", dot: "bg-info motion-safe:animate-status-pulse" },
  quiet: { text: "text-muted-foreground", dot: "bg-muted-foreground/40" },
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
  agent_working: { label: msg("Agent working"), tone: "running" },
  subagents_running: { label: msg("Subagents running"), tone: "running" },
  monitor_running: { label: msg("Monitor running"), tone: "running" },
  background_work: { label: msg("Background work running"), tone: "running" },
  pr_approved: { label: msg("PR approved"), tone: "ready" },
  resumes_after_limit: { label: msg("Resumes after usage limit"), tone: "quiet" },
  idle: { label: msg("Idle", { $context: "threads with nothing running" }), tone: "quiet" },
};

// Reasons whose card is answered in the thread itself, so its button says so.
const ANSWERED_IN_THREAD: ReadonlySet<OverviewReason> = new Set([
  "has_question",
  "workflow_question",
  "needs_sign_in",
  "needs_approval",
  "subagent_needs_approval",
  "plan_ready",
]);

/**
 * Open threads by bucket in the server's order: empty buckets hidden, idle folded. The stream
 * leaves idle threads out, so the caller reads `idleItems` only while Idle is unfolded.
 */
export function OverviewBuckets({
  snapshot,
  projectNames,
  onOpenThread,
  idleOpen,
  onIdleOpenChange,
  idleItems,
}: {
  readonly snapshot: OverviewSnapshot;
  readonly projectNames: ReadonlyMap<ProjectId, string>;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly idleOpen: boolean;
  readonly onIdleOpenChange: (open: boolean) => void;
  /** Null while they load. */
  readonly idleItems: ReadonlyArray<OverviewItem> | null;
}) {
  const m = useMessages();
  if (snapshot.items.length === 0 && snapshot.counts.idle === 0) {
    return (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyTitle>
            <T>No open threads</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Threads that need you, are working or wait for review show up here.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  const active = OVERVIEW_BUCKETS.filter(
    (bucket) => bucket !== "idle" && snapshot.counts[bucket] > 0,
  );
  return (
    <div className="flex flex-col gap-3">
      {active.length === 0 ? (
        <p
          className="flex items-center gap-2 px-2 pt-2 text-muted-foreground text-sm"
          role="status"
        >
          <CircleCheckIcon aria-hidden className="size-4 shrink-0 text-success-foreground" />
          <T>Nothing needs you right now.</T>
        </p>
      ) : (
        active.map((bucket) => (
          <section key={bucket} aria-label={m(BUCKET_LABELS[bucket])}>
            <h3
              className={cn(
                "flex h-8 items-center justify-between px-2 font-medium text-xs",
                bucket === "waiting_on_you" ? "text-foreground" : "text-muted-foreground",
              )}
            >
              <span>{m(BUCKET_LABELS[bucket])}</span>
              <span className="text-muted-foreground tabular-nums">{snapshot.counts[bucket]}</span>
            </h3>
            <OverviewRows
              items={snapshot.items.filter((item) => item.bucket === bucket)}
              projectNames={projectNames}
              onOpenThread={onOpenThread}
            />
          </section>
        ))
      )}
      {snapshot.counts.idle > 0 ? (
        <section aria-label={m(BUCKET_LABELS.idle)}>
          <CollapsibleSectionHeader
            expanded={idleOpen}
            variant="panel"
            onClick={() => onIdleOpenChange(!idleOpen)}
            accessory={<span className="shrink-0 tabular-nums">{snapshot.counts.idle}</span>}
          >
            {m(BUCKET_LABELS.idle)}
          </CollapsibleSectionHeader>
          {!idleOpen ? null : idleItems === null ? (
            <div className="flex flex-col gap-2 px-2 py-1.5" role="status">
              <span className="sr-only">
                <T>Loading threads…</T>
              </span>
              <Skeleton className="h-5" />
              <Skeleton className="h-5" />
            </div>
          ) : (
            <OverviewRows
              items={idleItems}
              projectNames={projectNames}
              onOpenThread={onOpenThread}
            />
          )}
        </section>
      ) : null}
    </div>
  );
}

function OverviewRows({
  items,
  projectNames,
  onOpenThread,
}: {
  readonly items: ReadonlyArray<OverviewItem>;
  readonly projectNames: ReadonlyMap<ProjectId, string>;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  return (
    <ul className="flex flex-col">
      {items.map((item) => (
        <li key={item.threadId}>
          <OverviewRow
            item={item}
            projectName={projectNames.get(item.projectId) ?? null}
            onOpenThread={onOpenThread}
          />
        </li>
      ))}
    </ul>
  );
}

function OverviewRow({
  item,
  projectName,
  onOpenThread,
}: {
  readonly item: OverviewItem;
  readonly projectName: string | null;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const reason = REASONS[item.reason];
  const tone = TONES[reason.tone];
  const updated = formatRelativeTime(item.updatedAt, Date.parse(`${nowMinute}:00.000Z`), m);
  const pullRequest = item.pullRequest;
  const checks =
    pullRequest === null || pullRequest.checksState === null
      ? null
      : pullRequestChecksStatePresentation(pullRequest.checksState, m);
  const showReason = item.reason !== "idle";
  const project =
    projectName === null ? null : (
      <span dir="auto" className="min-w-8 shrink-[2] truncate text-muted-foreground text-xs">
        {projectName}
      </span>
    );
  const pr =
    pullRequest === null ? null : (
      <span className="inline-flex shrink-0 items-center gap-1">
        {checks === null ? null : (
          <checks.Icon aria-label={checks.label} className={cn("size-3", checks.toneClassName)} />
        )}
        #{pullRequest.number}
      </span>
    );
  return (
    <button
      type="button"
      onClick={() => onOpenThread(item.threadId)}
      className="flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {/* As tall as the title's line, so the dot sits on it whether or not a second line follows. */}
      <span aria-hidden className="flex h-5 w-2 shrink-0 items-center justify-center">
        <span className={cn("size-1.5 rounded-full", tone.dot)} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline gap-2">
          <span dir="auto" className="min-w-0 truncate text-sm text-foreground">
            {item.title || gt("Untitled thread")}
          </span>
          {/* An idle thread has no reason to show, so its details fit on the title's line. */}
          {showReason ? null : project}
          <span className="ms-auto flex shrink-0 items-baseline gap-2 text-muted-foreground text-xs tabular-nums">
            {showReason ? null : pr}
            {updated === null ? null : <time dateTime={item.updatedAt}>{updated.value}</time>}
          </span>
        </span>
        {showReason ? (
          <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
            <span className={cn("shrink-0", tone.text)}>{m(reason.label)}</span>
            {project === null ? null : <span aria-hidden>·</span>}
            {project}
            {pr === null ? null : <span className="ms-auto flex shrink-0 tabular-nums">{pr}</span>}
          </span>
        ) : null}
      </span>
    </button>
  );
}

/** Threads that need a decision, in the server's order, as cards with the two things to do next. */
export function DecisionCards({
  items,
  projectNames,
  onOpenThread,
  onAsk,
  coordinatorThreadId,
}: {
  readonly items: ReadonlyArray<OverviewItem>;
  readonly projectNames: ReadonlyMap<ProjectId, string>;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onAsk: (item: OverviewItem) => void;
  /** Its own card, when it waits on you, has nothing to ask it about. */
  readonly coordinatorThreadId: ThreadId | null;
}) {
  return (
    <ul className="flex flex-col gap-2">
      {items.map((item) => (
        <li key={item.threadId}>
          <DecisionCard
            item={item}
            projectName={projectNames.get(item.projectId) ?? null}
            onOpenThread={onOpenThread}
            onAsk={item.threadId === coordinatorThreadId ? null : onAsk}
          />
        </li>
      ))}
    </ul>
  );
}

function DecisionCard({
  item,
  projectName,
  onOpenThread,
  onAsk,
}: {
  readonly item: OverviewItem;
  readonly projectName: string | null;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onAsk: ((item: OverviewItem) => void) | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const reason = REASONS[item.reason];
  const tone = TONES[reason.tone];
  const updated = formatRelativeTime(item.updatedAt, Date.parse(`${nowMinute}:00.000Z`), m);
  const pullRequest = item.pullRequest;
  const checks =
    pullRequest === null || pullRequest.checksState === null
      ? null
      : pullRequestChecksStatePresentation(pullRequest.checksState, m);
  const title = item.title || gt("Untitled thread");
  return (
    <article
      aria-label={title}
      className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-2.5 shadow-xs/5"
    >
      <span className="flex min-w-0 items-baseline gap-2 text-muted-foreground text-xs">
        {projectName === null ? null : (
          <span dir="auto" className="min-w-0 truncate">
            {projectName}
          </span>
        )}
        <span className="ms-auto flex shrink-0 items-baseline gap-2 tabular-nums">
          {pullRequest === null ? null : (
            <span className="inline-flex items-center gap-1">
              {checks === null ? null : (
                <checks.Icon
                  aria-label={checks.label}
                  className={cn("size-3", checks.toneClassName)}
                />
              )}
              #{pullRequest.number}
            </span>
          )}
          {updated === null ? null : <time dateTime={item.updatedAt}>{updated.value}</time>}
        </span>
      </span>
      <span dir="auto" className="line-clamp-2 font-medium text-foreground text-sm">
        {title}
      </span>
      <span className="flex min-w-0 items-center gap-2">
        <span className={cn("flex min-w-0 items-center gap-1.5 text-xs", tone.text)}>
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", tone.dot)} />
          <span className="truncate">{m(reason.label)}</span>
        </span>
        <span className="ms-auto flex shrink-0 gap-1">
          {onAsk === null ? null : (
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt("Ask the coordinator about {title}", { title })}
              onClick={() => onAsk(item)}
            >
              <MessageSquareReplyIcon aria-hidden />
              <T>Ask</T>
            </Button>
          )}
          <Button
            size="xs"
            variant={ANSWERED_IN_THREAD.has(item.reason) ? "default" : "outline"}
            aria-label={
              ANSWERED_IN_THREAD.has(item.reason)
                ? gt("Answer in {title}", { title })
                : gt("Open {title}", { title })
            }
            onClick={() => onOpenThread(item.threadId)}
          >
            {ANSWERED_IN_THREAD.has(item.reason) ? <T>Answer</T> : <T>Open</T>}
          </Button>
        </span>
      </span>
    </article>
  );
}
