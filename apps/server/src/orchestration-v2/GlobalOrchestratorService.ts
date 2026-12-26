import {
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type GlobalOrchestratorConfig,
  type GlobalOrchestratorSetConfigInput,
  MessageId,
  type OrchestrationV2ThreadShell,
  type OverviewItem,
  ProviderInstanceId,
  type ServerSettingsError,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import * as OverviewSnapshotService from "./OverviewSnapshotService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

type EnsureThreadError =
  | ServerSettingsError
  | ManagedProjectFolders.ScratchError
  | ThreadLaunch.ThreadLaunchError
  | ThreadManagement.ThreadManagementProviderInstanceDisabledError
  | Orchestrator.OrchestratorV2Error
  | ProjectionStore.ProjectionStoreV2Error;

export class GlobalOrchestratorService extends Context.Service<
  GlobalOrchestratorService,
  {
    /** Merges the given keys into the stored config. Never creates the thread. */
    readonly setConfig: (
      input: GlobalOrchestratorSetConfigInput,
    ) => Effect.Effect<GlobalOrchestratorConfig, ServerSettingsError>;
    /** Creates the coordinator thread when the config names none or names one that is gone. */
    readonly ensureThread: () => Effect.Effect<GlobalOrchestratorConfig, EnsureThreadError>;
    /** Settles the current coordinator and creates one from the current config. */
    readonly recreateThread: () => Effect.Effect<GlobalOrchestratorConfig, EnsureThreadError>;
  }
>()("t3/orchestration-v2/GlobalOrchestratorService") {}

/** Deleted (no shell), archived or settled: the user put it away, so the next open starts a new one. */
const isGone = (shell: OrchestrationV2ThreadShell | null) =>
  shell === null || shell.archivedAt !== null || shell.settledOverride === "settled";

// Agent-facing text, so it stays English. The role is T3's; the user's instructions add to it,
// as workflow briefs and thread title instructions do.
const COORDINATOR_BRIEF = `You are the coordinator for this T3 Code server. You read the state of its threads, summarize it and route work. You do not do the work yourself.

- For any question about thread status, call t3_overview_snapshot first, and again before you answer from what an earlier turn said. Use t3_thread_read for one thread's detail once the overview names it.
- The overview gives a thread's bucket and reason, not what it found. Before you say why a thread waits, read its messages with t3_thread_read (limit 20) and report its latest result. An earlier coordinator may have received that result, so never call a cause unknown or unexamined until you have read that far.
- A message saying threads started waiting on the user is a wake from T3. Call the overview, then reply in at most five lines. Wakes that arrive while one is queued join it, so cover everything the overview shows.
- When the user answers a thread's question or gives it a go-ahead, relay that to the thread with t3_thread_send and say "I've passed that to" its link. When the user's message has images or files, relay with t3_thread_send_attachments instead, passing each by its attachment id, so the thread sees them too. You may also answer a thread's question from facts you can check.
- A card open in a thread (an approval, a sign-in, or a form) is answered in that thread: link it and say what to enter. Never take a secret, code or password in chat; it belongs in that card.
- Unless the user asks or their instructions give a rule for it, start no thread, delegate no work, approve no permission request, merge no pull request, and settle or archive no thread. Tell the user instead.
- Be concise. Lead with the answer in one line, then one short paragraph per thread: its link, what it needs from the user, and the one action you recommend. No tables or headings: your replies are read in a narrow panel and on phones.`;

const briefMessage = (instructions: string) =>
  [
    COORDINATOR_BRIEF,
    ...(instructions === ""
      ? []
      : [
          `The user's instructions follow. Where they differ from the above, follow them.\n\n<user_instructions>\n${instructions}\n</user_instructions>`,
        ]),
    "Reply in one line that you are ready.",
  ].join("\n\n");

const nudgeText = (items: ReadonlyArray<OverviewItem>) =>
  [
    `Threads that started waiting on the user: ${items.map((item) => `"${item.title}" (${item.reason})`).join(", ")}.`,
    "Call t3_overview_snapshot, then tell the user in a few lines what needs them.",
    "Do not merge, start or message threads unless the user's instructions have a rule for it.",
  ].join(" ");

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadLaunch = yield* ThreadLaunch.ThreadLaunchService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const overview = yield* OverviewSnapshotService.OverviewSnapshotService;
  const random = yield* SecureRandom.SecureRandom;
  // Two clients opening the drawer at once must not create two coordinators.
  const lock = yield* Semaphore.make(1);

  const keepActive = (threadId: ThreadId) =>
    threads.dispatch({
      type: "thread.auto-settle.set",
      commandId: CommandId.make(`global-orchestrator-keep-active:${threadId}`),
      threadId,
      enabled: false,
    });

  // The id is stored before the launch and names its command, so a crash between the two
  // resumes the same thread on the next open instead of starting a second one.
  const launch = Effect.fn("GlobalOrchestratorService.launch")(function* (
    config: GlobalOrchestratorConfig,
    threadId: ThreadId,
  ) {
    const serverSettings = yield* settings.getSettings;
    const projectId = config.projectId ?? (yield* managedFolders.ensureScratchProject).projectId;
    const projectSettings = resolveProjectSettings(serverSettings, projectId).settings;
    yield* threadLaunch.launch({
      commandId: CommandId.make(`global-orchestrator:${threadId}`),
      threadId,
      projectId,
      title: "Coordinator",
      titleRenamed: true,
      modelSelection: config.modelSelection ??
        projectSettings.defaultModelSelection ?? {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_MODEL,
        },
      runtimeMode: config.runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      workspaceStrategy: { type: "root" },
      initialMessage: {
        messageId: MessageId.make(`global-orchestrator-brief:${threadId}`),
        text: briefMessage(config.instructions),
        attachments: [],
      },
      createdBy: "system",
      creationSource: "server",
    });
    yield* keepActive(threadId);
  });

  const createThread = Effect.fn("GlobalOrchestratorService.createThread")(function* () {
    const threadId = ThreadId.make(yield* random.uuidV4());
    const updated = yield* settings.updateGlobalOrchestrator((current) => ({
      ...current,
      threadId,
    }));
    yield* launch(updated.globalOrchestrator, threadId);
    return updated.globalOrchestrator;
  });

  const ensureThreadUnlocked = Effect.fnUntraced(function* () {
    const { globalOrchestrator: config } = yield* settings.getSettings;
    if (config.threadId === null) return yield* createThread();
    const shell = yield* threads.getThreadShell(config.threadId);
    if (shell === null) {
      // A deleted thread has no shell either; only a launch that never ran leaves no thread row.
      if ((yield* projections.findThread(config.threadId)) !== null) return yield* createThread();
      yield* launch(config, config.threadId);
      return config;
    }
    if (isGone(shell)) return yield* createThread();
    return config;
  });

  let pendingNudge: { readonly threadId: ThreadId; readonly messageId: MessageId } | null = null;

  /** At most one undelivered nudge: while one waits in the queue, the next is dropped. */
  const nudge = Effect.fn("GlobalOrchestratorService.nudge")(function* (
    items: ReadonlyArray<OverviewItem>,
  ) {
    const { globalOrchestrator: config } = yield* settings.getSettings;
    const threadId = config.threadId;
    // The coordinator waiting on the user is news for the user, not for itself.
    const others = items.filter((item) => item.threadId !== threadId);
    if (threadId === null || others.length === 0) return;
    if (isGone(yield* threads.getThreadShell(threadId))) return;
    if (pendingNudge?.threadId === threadId) {
      const { messageId } = pendingNudge;
      const projection = yield* threads.getThreadProjection(threadId);
      const run = projection.runs.find((candidate) => candidate.userMessageId === messageId);
      if (run === undefined || run.status === "queued") return;
    }
    const messageId = MessageId.make(`global-orchestrator-nudge:${yield* random.uuidV4()}`);
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(messageId),
      threadId,
      messageId,
      text: nudgeText(others),
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary:
          others.length === 1
            ? `"${others[0]!.title}" is waiting on you`
            : `${others.length} threads are waiting on you`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    pendingNudge = { threadId, messageId };
  });

  const nudgesOn = Stream.concat(
    Stream.fromEffect(settings.getSettings),
    settings.streamChanges,
  ).pipe(
    Stream.map(({ globalOrchestrator: config }) => config.enabled && config.nudges),
    Stream.changes,
  );
  // Threads that newly wait on the user. What already waited when nudges came on is not news.
  const newlyWaiting = overview.subscribe.pipe(
    Stream.mapAccum(
      (): ReadonlySet<string> | null => null,
      (seen, snapshot) => {
        const waiting = snapshot.items.filter((item) => item.bucket === "waiting_on_you");
        const fresh = seen === null ? [] : waiting.filter((item) => !seen.has(item.threadId));
        return [new Set(waiting.map((item) => item.threadId)), fresh.length === 0 ? [] : [fresh]];
      },
    ),
  );
  yield* nudgesOn.pipe(
    Stream.switchMap((on) => (on ? newlyWaiting : Stream.empty)),
    Stream.runForEach((items) =>
      nudge(items).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Could not nudge the coordinator", cause)),
      ),
    ),
    Effect.catchCause((cause) => Effect.logWarning("Coordinator nudges stopped", cause)),
    Effect.forkScoped,
  );

  return GlobalOrchestratorService.of({
    setConfig: Effect.fn("GlobalOrchestratorService.setConfig")(function* (input) {
      const updated = yield* settings.updateGlobalOrchestrator((current) => ({
        ...current,
        ...input,
      }));
      return updated.globalOrchestrator;
    }),
    ensureThread: Effect.fn("GlobalOrchestratorService.ensureThread")(function* () {
      return yield* ensureThreadUnlocked();
    }, lock.withPermits(1)),
    recreateThread: Effect.fn("GlobalOrchestratorService.recreateThread")(function* () {
      const { globalOrchestrator: config } = yield* settings.getSettings;
      const old = config.threadId;
      if (old !== null && !isGone(yield* threads.getThreadShell(old))) {
        // Fresh ids each time: a settle refused while the thread ran must not replay as refused.
        const attempt = yield* random.uuidV4();
        yield* threads
          .dispatch({
            type: "thread.settle",
            commandId: CommandId.make(`global-orchestrator-settle:${attempt}`),
            threadId: old,
          })
          .pipe(
            // A busy coordinator (running, asking or queued) keeps its work and settles like any
            // thread once done, so recreating never waits on Stop.
            Effect.catchTags({
              OrchestratorDispatchError: () =>
                threads.dispatch({
                  type: "thread.auto-settle.set",
                  commandId: CommandId.make(`global-orchestrator-release:${attempt}`),
                  threadId: old,
                  enabled: true,
                }),
            }),
          );
      }
      return yield* createThread();
    }, lock.withPermits(1)),
  });
});

export const layer = Layer.effect(GlobalOrchestratorService, make);
