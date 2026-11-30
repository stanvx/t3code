import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, GlobalOrchestratorConfig, OverviewSnapshot } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { BriefcaseBusinessIcon } from "lucide-react";
import { useState } from "react";

import type { ContextMenuSource } from "@t3tools/contracts";
import { contextMenuSourceOf } from "../../contextMenuSource";
import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import {
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "../chat/threadDetailsItems";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../../state/environments";
import { globalOrchestratorEnvironment } from "../../state/globalOrchestrator";
import { useAtomCommand } from "../../state/use-atom-command";

const NO_CONFIG = Atom.make<GlobalOrchestratorConfig | null>(null);
const COORDINATOR_ITEM = THREAD_DETAILS_ITEMS.find((item) => item.id === "coordinator")!;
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
 * machine. Opens this machine's Coordinator; its context menu holds the rest.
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
  const recreate = useAtomCommand(globalOrchestratorEnvironment.recreateThread);
  const visibility = useClientSettings(resolveThreadDetailsVisibility);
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
  const briefingShown = visibility.coordinator;
  const showMenu = (position: { x: number; y: number }, source: ContextMenuSource) => {
    const api = readLocalApi();
    if (!api) return;
    void (async () => {
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            { id: "open", label: gt("Open coordinator") },
            {
              id: "briefing",
              label: gt("Show briefing in thread details"),
              checked: briefingShown,
            },
            { id: "recreate", label: gt("Recreate coordinator"), separatorBefore: true },
            { id: "settings", label: gt("Coordinator settings"), icon: "settings" },
          ],
          position,
          source,
        ),
      );
      if (clicked._tag === "Failure") return;
      switch (clicked.value) {
        case "open":
          void open(environmentId);
          return;
        case "briefing":
          updateClientSettings({
            threadDetailsItems: setThreadDetailsItem(
              getClientSettings(),
              COORDINATOR_ITEM,
              !briefingShown,
            ),
          });
          return;
        case "recreate": {
          setOpening(true);
          const result = await recreate({ environmentId, input: {} });
          setOpening(false);
          const threadId = AsyncResult.isSuccess(result) ? result.value.threadId : null;
          if (threadId === null) return;
          void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
          return;
        }
        case "settings":
          void navigate({ to: "/settings/labs" });
          return;
      }
    })();
  };
  return (
    <div className="py-0.5">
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
        onContextMenu={(event) => {
          event.preventDefault();
          showMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
        }}
        className={cn(
          "group/sidebar-row relative flex w-full min-w-0 cursor-pointer items-center gap-2.5 overflow-hidden rounded-md px-(--sidebar-row-content-inset) py-(--sidebar-content-inset) text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          active
            ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
            : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover",
        )}
      >
        <BriefcaseBusinessIcon
          aria-hidden
          className="size-4 shrink-0 text-(--sidebar-icon-color)"
        />
        <span aria-hidden className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex h-5 min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate font-medium text-sm">
              <T>Coordinator</T>
            </span>
            {counts === null ? null : (
              <span className={cn("ms-auto size-2 shrink-0 rounded-full", DOT[state])} />
            )}
          </span>
          <span className="truncate text-secondary-label text-xs">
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
    </div>
  );
}
