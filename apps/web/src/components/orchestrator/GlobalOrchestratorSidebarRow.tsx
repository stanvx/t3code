import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, GlobalOrchestratorConfig, OverviewSnapshot } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { BriefcaseBusinessIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../../state/environments";
import { globalOrchestratorEnvironment } from "../../state/globalOrchestrator";
import { useAtomCommand } from "../../state/use-atom-command";

const NO_CONFIG = Atom.make<GlobalOrchestratorConfig | null>(null);
const NO_OVERVIEW = Atom.make(AsyncResult.initial<OverviewSnapshot, never>());

// The ambient states, quietest last: the coordinator itself, decisions, reviews, all clear.
const DOT = {
  alert: "bg-destructive",
  decisions: "bg-warning",
  review: "bg-success",
  clear: "bg-muted-foreground/40",
} as const;

/**
 * The coordinator's place in the sessions bar: what needs a decision on every connected
 * machine. Opens this machine's Coordinator, whose thread leads with its briefing.
 */
export function GlobalOrchestratorSidebarRow({
  routeThreadKey,
}: {
  readonly routeThreadKey: string | null;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  const config = useAtomValue(
    environmentId === null ? NO_CONFIG : globalOrchestratorEnvironment.configAtom(environmentId),
  );
  const connected = useConnectedEnvironmentIds();
  // This machine first, so its counts load even before it reports connected.
  const machines =
    environmentId === null
      ? connected
      : [environmentId, ...connected.filter((id) => id !== environmentId)];
  const counts = useAtomValue(globalOrchestratorEnvironment.summedCountsAtom(machines.join(" ")));
  // The coordinator shows in the overview only when it waits on the user itself.
  const overview = Option.getOrNull(
    AsyncResult.value(
      useAtomValue(
        environmentId === null
          ? NO_OVERVIEW
          : globalOrchestratorEnvironment.overviewAtom(environmentId),
      ),
    ),
  );
  const ensureThread = useAtomCommand(globalOrchestratorEnvironment.ensureThread);
  const [opening, setOpening] = useState(false);
  if (environmentId === null || config?.enabled !== true) return null;

  // Always through the server, which replaces a coordinator the user archived, settled or deleted.
  const open = async (target: EnvironmentId) => {
    setOpening(true);
    const result = await ensureThread({ environmentId: target, input: {} });
    setOpening(false);
    if (!AsyncResult.isSuccess(result)) return;
    const threadId = result.value.threadId;
    if (threadId === null) return;
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId: target, threadId } });
  };

  const active =
    config.threadId !== null &&
    routeThreadKey === scopedThreadKey(scopeThreadRef(environmentId, config.threadId));
  const alert =
    config.threadId !== null &&
    (overview?.items.some(
      (item) => item.threadId === config.threadId && item.bucket === "waiting_on_you",
    ) ??
      false);
  // Decisions are the other threads waiting on you; the coordinator's own wait is the alert.
  const waiting = Math.max(0, (counts?.waiting_on_you ?? 0) - (alert ? 1 : 0));
  const review = counts?.ready_for_review ?? 0;
  const state = alert ? "alert" : waiting > 0 ? "decisions" : review > 0 ? "review" : "clear";
  return (
    <button
      type="button"
      disabled={opening}
      aria-current={active ? "page" : undefined}
      aria-label={
        alert
          ? gt("Coordinator needs your answer")
          : gt(
              "Coordinator: {waiting, plural, one {# decision} other {# decisions}}, {review} to review",
              { waiting, review },
            )
      }
      onClick={() => void open(environmentId)}
      className={cn(
        "flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        active
          ? "bg-sidebar-row-active text-sidebar-foreground"
          : "text-sidebar-foreground hover:bg-sidebar-row-hover",
      )}
    >
      <span aria-hidden className="relative mt-0.5 shrink-0">
        <BriefcaseBusinessIcon className="size-4 text-(--sidebar-icon-color)" />
        {counts === null ? null : (
          <span
            className={cn(
              "-end-0.5 -top-0.5 absolute size-2 rounded-full ring-2 ring-sidebar",
              DOT[state],
            )}
          />
        )}
      </span>
      <span aria-hidden className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium text-sm">
          <T>Coordinator</T>
        </span>
        <span className="truncate text-sidebar-muted-foreground text-xs">
          {counts === null ? (
            <T>Checking your threads…</T>
          ) : alert ? (
            <span className="text-destructive-foreground">
              <T>Needs your answer</T>
            </span>
          ) : state === "clear" ? (
            <T>All clear</T>
          ) : (
            <>
              {waiting > 0 ? (
                <span className="text-warning-foreground">
                  {gt("{waiting, plural, one {# decision} other {# decisions}}", { waiting })}
                </span>
              ) : null}
              {waiting > 0 && review > 0 ? " · " : null}
              {review > 0 ? gt("{review} to review", { review }) : null}
            </>
          )}
        </span>
      </span>
    </button>
  );
}
