import { createGlobalOrchestratorEnvironmentAtoms } from "@t3tools/client-runtime/state/globalOrchestrator";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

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
