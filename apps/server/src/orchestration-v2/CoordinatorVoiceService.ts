import {
  CommandId,
  type CoordinatorVoiceEvent,
  GlobalOrchestratorError,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type { RealtimeVoiceSession } from "@t3tools/provider-core/server/driver";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { scrubFeedbackText } from "../feedback/scrubFeedback.ts";
import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GlobalOrchestratorService from "./GlobalOrchestratorService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** Answers wait until the user has been quiet this long, so they never talk over them. */
const QUIET_BEFORE_SPEAKING = Duration.millis(1500);
const REPLY_TIMEOUT = Duration.minutes(5);
const SPOKEN_REPLY_MAX_CHARS = 1500;

export class CoordinatorVoiceService extends Context.Service<
  CoordinatorVoiceService,
  {
    /** A live call; it ends when the subscriber leaves. */
    readonly call: Stream.Stream<CoordinatorVoiceEvent, GlobalOrchestratorError>;
    readonly appendAudio: (data: string) => Effect.Effect<void, GlobalOrchestratorError>;
  }
>()("t3/orchestration-v2/CoordinatorVoiceService") {}

const failure = (message: string) => new GlobalOrchestratorError({ message });

/** How long to wait before speaking: never while the user talks, then until they've been quiet. */
export const floorWaitMillis = (
  floor: { readonly userSpeaking: boolean; readonly quietSince: number },
  now: number,
): number | null => {
  if (floor.userSpeaking) return Duration.toMillis(QUIET_BEFORE_SPEAKING);
  const remaining = Duration.toMillis(QUIET_BEFORE_SPEAKING) - (now - floor.quietSince);
  return remaining > 0 ? remaining : null;
};

/** Secrets, paths and links are never spoken, whatever the coordinator wrote. */
export const speakableReply = (text: string) =>
  scrubFeedbackText(
    text
      .replaceAll(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
      .replaceAll(/\b[a-z][a-z0-9+.-]*:\/\/\S+/giu, "a link"),
    [],
    SPOKEN_REPLY_MAX_CHARS,
  ).text;

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const coordinator = yield* GlobalOrchestratorService.GlobalOrchestratorService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;

  /** Claimed before the first await, so two Talk presses cannot open two sessions. */
  let busy = false;
  let live: RealtimeVoiceSession | null = null;

  const askCoordinator = Effect.fn("CoordinatorVoiceService.askCoordinator")(function* (
    target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
    text: string,
  ) {
    // Native commands such as /logout need scopes the message RPC checks and a call does not hold.
    if (isNativeMaintenanceCommand({ text, attachments: [] })) {
      return "That command isn't available by voice. Run it in the coordinator thread.";
    }
    const messageId = MessageId.make(`coordinator-voice:${yield* random.uuidV4()}`);
    // Queued, never steered: each spoken request gets a turn of its own, so its reply is its answer.
    const sent = yield* threads.sendToThread({
      ...target,
      commandId: CommandId.make(messageId),
      messageId,
      text,
      attachments: [],
      mode: "queue",
      createdBy: "user",
      creationSource: "web",
    });
    const waited = yield* threads.waitForThread({
      ...target,
      runId: sent.run.id as RunId,
      timeoutMs: Duration.toMillis(REPLY_TIMEOUT),
    });
    if (waited.timedOut || waited.run === null) {
      return "The coordinator is still working on that. Its answer will be in the coordinator thread.";
    }
    if (waited.run.status !== "completed") return "The coordinator could not finish that.";
    const runIds = [waited.run.id];
    const attemptId = waited.run.activeAttemptId;
    const records = yield* threads.getThreadRecords(
      target.threadId,
      ["messages", "turnItems", "providerTurns"],
      {
        messageRoles: ["assistant"],
        messageRunIds: runIds,
        turnItemRunIds: runIds,
        turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
        providerTurnAttemptIds: attemptId === null ? [] : [attemptId],
      },
    );
    return subagentResultForRun(records, waited.run).text;
  });

  const call = Stream.unwrap(
    Effect.gen(function* () {
      const { globalOrchestrator: config } = yield* settings.getSettings.pipe(
        Effect.mapError((cause) => failure(cause.message)),
      );
      if (!config.enabled || !config.voice) {
        return yield* failure("Turn on Coordinator voice in Settings → Labs first.");
      }
      if (busy) return yield* failure("A coordinator call is already live.");
      busy = true;
      // Added first, so it runs last: the next call waits until this session has stopped.
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          busy = false;
          live = null;
        }),
      );
      const open = (yield* instances.listInstances).find(
        (instance) => instance.enabled && instance.openRealtimeVoice !== undefined,
      )?.openRealtimeVoice;
      if (open === undefined) return yield* failure("Live voice needs an enabled Codex provider.");

      const { threadId } = yield* coordinator
        .ensureThread()
        .pipe(Effect.mapError((cause) => failure(cause.message)));
      const shell =
        threadId === null
          ? null
          : yield* threads
              .getThreadShell(threadId)
              .pipe(Effect.mapError((cause) => failure(cause.message)));
      if (threadId === null || shell === null) {
        return yield* failure("The coordinator thread is not ready.");
      }
      const target = { projectId: shell.projectId, threadId };

      const session = yield* open.pipe(Effect.mapError((cause) => failure(cause.detail)));
      live = session;

      const out = yield* Queue.unbounded<CoordinatorVoiceEvent, Cause.Done>();
      const handoffs = yield* Queue.unbounded<string>();
      const floor = { userSpeaking: false, quietSince: yield* Clock.currentTimeMillis };

      const waitForFloor: Effect.Effect<void> = Effect.gen(function* () {
        const wait = floorWaitMillis(floor, yield* Clock.currentTimeMillis);
        if (wait === null) return;
        yield* Effect.sleep(Duration.millis(wait));
        yield* waitForFloor;
      });

      // One request at a time, so answers are spoken in the order they were asked.
      yield* Effect.forever(
        Effect.gen(function* () {
          const text = yield* Queue.take(handoffs);
          yield* Queue.offer(out, { type: "thinking", active: true });
          const reply = yield* askCoordinator(target, text).pipe(
            Effect.tapCause((cause) => Effect.logWarning("Coordinator voice relay failed", cause)),
            Effect.orElseSucceed(() => "I couldn't reach the coordinator."),
          );
          yield* Queue.offer(out, { type: "thinking", active: false });
          yield* waitForFloor;
          yield* session.speak(speakableReply(reply)).pipe(Effect.ignoreCause({ log: true }));
        }),
      ).pipe(Effect.forkScoped);

      const userStopped = Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          floor.userSpeaking = false;
          floor.quietSince = now;
        }),
      );

      // Codex forwards speech_started but not always speech_stopped, so a finished user
      // transcript or a handoff also ends the user's turn.
      yield* session.events.pipe(
        Stream.runForEach((event) => {
          switch (event.type) {
            case "audio":
              return Queue.offer(out, event);
            case "transcript":
              return Queue.offer(out, {
                type: "caption",
                speaker: event.role === "user" ? "you" : "coordinator",
                text: event.text,
              }).pipe(Effect.andThen(event.role === "user" ? userStopped : Effect.void));
            case "speechStarted":
              floor.userSpeaking = true;
              return Queue.offer(out, { type: "interrupted" });
            case "speechStopped":
              return userStopped;
            case "handoff":
              return userStopped.pipe(Effect.andThen(Queue.offer(handoffs, event.text)));
          }
        }),
        Effect.ensuring(Queue.end(out)),
        Effect.forkScoped,
      );

      return Stream.concat(Stream.make({ type: "live" } as const), Stream.fromQueue(out));
    }),
  );

  return CoordinatorVoiceService.of({
    call,
    // Ten chunks a second, so neither this nor its RPC is traced.
    appendAudio: Effect.fnUntraced(function* (data: string) {
      if (live === null) return yield* failure("No coordinator call is live.");
      yield* live.appendAudio(data).pipe(Effect.mapError((cause) => failure(cause.detail)));
    }),
  });
});

export const layer = Layer.effect(CoordinatorVoiceService, make);
