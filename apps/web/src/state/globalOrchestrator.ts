import { useAtomValue } from "@effect/atom-react";
import { createGlobalOrchestratorEnvironmentAtoms } from "@t3tools/client-runtime/state/globalOrchestrator";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  GlobalOrchestratorConfig,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";

export const globalOrchestratorEnvironment = createGlobalOrchestratorEnvironmentAtoms(
  connectionAtomRuntime,
  serverEnvironment,
);

export function globalOrchestratorEnabled(environmentId: EnvironmentId | null): boolean {
  return (
    environmentId !== null &&
    appAtomRegistry.get(globalOrchestratorEnvironment.configAtom(environmentId))?.enabled === true
  );
}

/**
 * The machine's coordinator thread, from the server, which starts one on first use and replaces
 * one the user archived, settled or deleted. Null when that fails; the failure is reported.
 */
export async function ensureCoordinatorThread(
  environmentId: EnvironmentId,
): Promise<ThreadId | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    globalOrchestratorEnvironment.ensureThread,
    { environmentId, input: {} },
    { reportFailure: true, reportDefect: true },
  );
  return AsyncResult.isSuccess(result) ? result.value.threadId : null;
}

const NO_CONFIG = Atom.make<GlobalOrchestratorConfig | null>(null);

/** Whether `ref` is its machine's coordinator, while Labs → Coordinator is on. */
export function useIsCoordinatorThread(ref: ScopedThreadRef | null): boolean {
  const config = useAtomValue(
    ref === null ? NO_CONFIG : globalOrchestratorEnvironment.configAtom(ref.environmentId),
  );
  return ref !== null && config?.enabled === true && config.threadId === ref.threadId;
}
