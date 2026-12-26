import {
  type EnvironmentId,
  type GlobalOrchestratorConfig,
  type OverviewCounts,
  type OverviewSnapshot,
  type ScopedThreadRef,
  type ServerSettings,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { scopeThreadRef } from "../environment/scoped.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcStreamCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const addCounts = (left: OverviewCounts, right: OverviewCounts): OverviewCounts => ({
  waiting_on_you: left.waiting_on_you + right.waiting_on_you,
  ready_for_review: left.ready_for_review + right.ready_for_review,
  working: left.working + right.working,
  landing: left.landing + right.landing,
  idle: left.idle + right.idle,
  workflowQuestions: left.workflowQuestions + right.workflowQuestions,
});

/**
 * The Global Orchestrator of one environment. Its config comes from server settings, so it
 * follows the server config stream; the overview streams only while the feature is on there.
 */
export function createGlobalOrchestratorEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  server: {
    readonly settingsValueAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<Pick<ServerSettings, "globalOrchestrator"> | null>;
  },
) {
  // Ends with its last reader, so turning the feature off closes the stream at once.
  const live = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:global-orchestrator:overview",
    tag: WS_METHODS.globalOrchestratorSubscribe,
    idleTtlMs: 0,
  });
  const configAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): GlobalOrchestratorConfig | null =>
        get(server.settingsValueAtom(environmentId))?.globalOrchestrator ?? null,
    ).pipe(Atom.withLabel(`environment-data:global-orchestrator:config:${environmentId}`)),
  );
  const overviewAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      get(configAtom(environmentId))?.enabled === true
        ? get(live({ environmentId, input: {} }))
        : AsyncResult.initial<OverviewSnapshot, never>(),
    ).pipe(Atom.withLabel(`environment-data:global-orchestrator:overview:${environmentId}`)),
  );
  const countsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        Option.getOrNull(AsyncResult.value(get(overviewAtom(environmentId))))?.counts ?? null,
    ).pipe(Atom.withLabel(`environment-data:global-orchestrator:counts:${environmentId}`)),
  );
  /**
   * Counts summed over the given environments, one coordinator each: `environmentIds` joined
   * with spaces, so one atom serves each set. Null while none of them has the feature on.
   */
  const summedCountsAtom = Atom.family((environmentIds: string) =>
    Atom.make((get) => {
      let total: OverviewCounts | null = null;
      for (const environmentId of environmentIds.split(" ")) {
        if (environmentId === "") continue;
        const counts = get(countsAtom(environmentId as EnvironmentId));
        if (counts !== null) total = total === null ? counts : addCounts(total, counts);
      }
      return total;
    }).pipe(Atom.withLabel(`environment-data:global-orchestrator:summed-counts:${environmentIds}`)),
  );
  // The stream leaves idle threads out; this reads them while the drawer shows Idle, again on
  // each streamed change, as one of them may have moved.
  const idleItems = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:global-orchestrator:idle-items",
    tag: WS_METHODS.globalOrchestratorGetIdleItems,
    staleTimeMs: 0,
    idleTtlMs: 0,
    refreshTrigger: ({ environmentId }) => overviewAtom(environmentId),
  });
  const threadRefAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ScopedThreadRef | null => {
      const threadId = get(configAtom(environmentId))?.threadId ?? null;
      return threadId === null ? null : scopeThreadRef(environmentId, threadId);
    }).pipe(
      Atom.withEquality(
        (a: ScopedThreadRef | null, b: ScopedThreadRef | null) => a?.threadId === b?.threadId,
      ),
      Atom.withLabel(`environment-data:global-orchestrator:thread-ref:${environmentId}`),
    ),
  );
  const byEnvironment = ({ environmentId }: { environmentId: EnvironmentId }) => environmentId;
  return {
    configAtom,
    overviewAtom,
    countsAtom,
    summedCountsAtom,
    idleItems,
    threadRefAtom,
    ensureThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:global-orchestrator:ensure-thread",
      tag: WS_METHODS.globalOrchestratorEnsureThread,
      concurrency: { mode: "singleFlight", key: byEnvironment },
    }),
    recreateThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:global-orchestrator:recreate-thread",
      tag: WS_METHODS.globalOrchestratorRecreateThread,
      concurrency: { mode: "singleFlight", key: byEnvironment },
    }),
    /** Runs a live call until the server ends it or the command is interrupted. */
    voiceCall: createEnvironmentRpcStreamCommand(runtime, {
      label: "environment-data:global-orchestrator:voice-call",
      tag: WS_METHODS.globalOrchestratorVoiceCall,
      concurrency: { mode: "singleFlight", key: byEnvironment },
    }),
    voiceAudio: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:global-orchestrator:voice-audio",
      tag: WS_METHODS.globalOrchestratorVoiceAudio,
    }),
    // In order, so the last of several quick changes is the one that stays.
    setConfig: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:global-orchestrator:set-config",
      tag: WS_METHODS.globalOrchestratorSetConfig,
      scheduler: createAtomCommandScheduler(),
      concurrency: { mode: "serial", key: byEnvironment },
    }),
  };
}
