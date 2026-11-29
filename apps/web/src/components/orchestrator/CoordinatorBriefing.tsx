import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentId,
  type GlobalOrchestratorConfig,
  OVERVIEW_BUCKETS,
  type OverviewIdleItems,
  type OverviewItem,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, CircleCheckIcon } from "lucide-react";
import { useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironment } from "../../state/environments";
import { globalOrchestratorEnvironment } from "../../state/globalOrchestrator";
import { useEnvironmentQuery } from "../../state/query";
import { Skeleton } from "../ui/skeleton";
import { DecisionCards, OverviewBuckets } from "./OverviewBuckets";

const NO_CONFIG = Atom.make<GlobalOrchestratorConfig | null>(null);
// The strip leads with a few decisions; the rest wait under All threads.
const SHOWN_DECISIONS = 3;

/**
 * The coordinator's briefing, at the top of its own thread and sized to what it shows: one
 * line when nothing needs you, cards when something does, every thread only when asked.
 */
export function CoordinatorBriefing({ threadRef }: { readonly threadRef: ScopedThreadRef | null }) {
  const config = useAtomValue(
    threadRef === null
      ? NO_CONFIG
      : globalOrchestratorEnvironment.configAtom(threadRef.environmentId),
  );
  if (threadRef === null || config?.enabled !== true || config.threadId !== threadRef.threadId) {
    return null;
  }
  return <Briefing environmentId={threadRef.environmentId} coordinatorThreadId={config.threadId} />;
}

function Briefing({
  environmentId,
  coordinatorThreadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly coordinatorThreadId: ThreadId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const projects = useProjects();
  const otherEnvironmentIds = useConnectedEnvironmentIds().filter((id) => id !== environmentId);
  const overview = useEnvironmentQuery(
    globalOrchestratorEnvironment.overviewAtom(environmentId),
    messages,
  );
  const [allOpen, setAllOpen] = useState(false);
  const [idleOpen, setIdleOpen] = useState(false);
  const idle = useEnvironmentQuery(
    allOpen && idleOpen
      ? globalOrchestratorEnvironment.idleItems({ environmentId, input: {} })
      : null,
    messages,
  );
  // Each streamed change rereads the list; keep the last one on screen meanwhile.
  const [lastIdle, setLastIdle] = useState<OverviewIdleItems | null>(null);
  if (idle.data !== null && idle.data !== lastIdle) setLastIdle(idle.data);

  const frame = (children: React.ReactNode) => (
    <section aria-label={gt("Briefing")} className="shrink-0 border-border border-b bg-background">
      <div className="mx-auto flex max-h-[45vh] w-full max-w-(--chat-content-max-width) flex-col gap-2 overflow-y-auto px-4 py-2">
        {children}
      </div>
    </section>
  );
  if (overview.data === null) {
    return frame(
      overview.error === null ? (
        <div role="status" className="py-1">
          <span className="sr-only">
            <T>Loading threads…</T>
          </span>
          <Skeleton className="h-5 w-48" />
        </div>
      ) : (
        <p className="text-destructive-foreground text-sm" role="alert">
          {overview.error}
        </p>
      ),
    );
  }

  const projectNames = new Map(
    projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project.title]),
  );
  const openThread = (threadId: ThreadId) =>
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
  // Puts a link to the thread in this composer, after anything already drafted.
  const ask = (item: OverviewItem) => {
    const target = scopeThreadRef(environmentId, coordinatorThreadId);
    const store = useComposerDraftStore.getState();
    const draft = store.getComposerDraft(target)?.prompt.trimEnd() ?? "";
    const mention = `About ${formatThreadLink({ environmentId, threadId: item.threadId })}: `;
    store.setPrompt(target, draft === "" ? mention : `${draft}\n${mention}`);
  };
  const snapshot = overview.data;
  const decisions = snapshot.items.filter(
    (item) =>
      item.threadId !== coordinatorThreadId &&
      (item.bucket === "waiting_on_you" || item.bucket === "ready_for_review"),
  );
  const total = OVERVIEW_BUCKETS.reduce((sum, bucket) => sum + snapshot.counts[bucket], 0);
  // Questions asked before a workflow's first agent step have no thread to show; the Workflows page has them.
  const looseQuestions =
    snapshot.counts.workflowQuestions -
    snapshot.items.reduce((sum, item) => sum + item.pendingWorkflowQuestionCount, 0);
  const waiting = decisions.length + Math.max(0, looseQuestions);
  return frame(
    <>
      <div className="flex min-h-7 items-center gap-2 text-sm">
        {waiting === 0 ? (
          <span className="flex min-w-0 items-center gap-2 text-muted-foreground" role="status">
            <CircleCheckIcon aria-hidden className="size-4 shrink-0 text-success-foreground" />
            <span className="truncate">
              <T>Nothing needs your decision</T>
            </span>
          </span>
        ) : (
          <span className="flex min-w-0 items-center gap-2 font-medium text-foreground">
            <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
            <span className="truncate">
              {gt("{count, plural, one {# needs your decision} other {# need your decision}}", {
                count: waiting,
              })}
            </span>
          </span>
        )}
        {total === 0 ? null : (
          <button
            type="button"
            aria-expanded={allOpen}
            onClick={() => setAllOpen(!allOpen)}
            className="ms-auto flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-muted-foreground text-xs hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {gt("All threads ({total})", { total })}
            <ChevronRightIcon
              aria-hidden
              className={cn("size-3.5 transition-transform", allOpen && "rotate-90")}
            />
          </button>
        )}
      </div>
      {decisions.length === 0 ? null : (
        <DecisionCards
          items={decisions.slice(0, SHOWN_DECISIONS)}
          projectNames={projectNames}
          onOpenThread={openThread}
          onAsk={ask}
          coordinatorThreadId={coordinatorThreadId}
        />
      )}
      {allOpen ? (
        <OverviewBuckets
          snapshot={snapshot}
          projectNames={projectNames}
          onOpenThread={openThread}
          idleOpen={idleOpen}
          onIdleOpenChange={setIdleOpen}
          idleItems={(idle.data ?? lastIdle)?.items ?? null}
        />
      ) : null}
      {looseQuestions > 0 ? (
        <button
          type="button"
          onClick={() => void navigate({ to: "/workflows" })}
          className="self-start rounded-md px-1 text-start text-info-foreground text-xs hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {gt(
            "{count, plural, one {# workflow question waits} other {# workflow questions wait}} in Workflows",
            { count: looseQuestions },
          )}
        </button>
      ) : null}
      {otherEnvironmentIds.map((otherId) => (
        <OtherMachineWaiting key={otherId} environmentId={otherId} />
      ))}
    </>,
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
    <p className="text-warning-foreground text-xs">
      {gt(
        "{waiting, plural, one {{waiting} thread waits} other {{waiting} threads wait}} on you on {machine}",
        { waiting, machine },
      )}
    </p>
  );
}
