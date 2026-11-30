import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  type CoordinatorVoiceEvent,
  DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance, RealtimeVoiceEvent } from "@t3tools/provider-core/server/driver";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  CoordinatorVoiceService,
  floorWaitMillis,
  layer,
  speakableReply,
} from "./CoordinatorVoiceService.ts";
import * as GlobalOrchestratorService from "./GlobalOrchestratorService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread-coordinator");
const projectId = ProjectId.make("project-scratch");

const harness = Effect.fnUntraced(function* (voice: boolean) {
  const voiceEvents = yield* Queue.unbounded<RealtimeVoiceEvent, Cause.Done>();
  const sent = yield* Deferred.make<ThreadManagement.ThreadManagementSendInput>();
  const spoken = yield* Deferred.make<string>();
  // The session opens once `opened` is released; `opening` says a call has got that far.
  const opening = yield* Deferred.make<void>();
  const opened = yield* Deferred.make<void>();
  const instance = {
    enabled: true,
    openRealtimeVoice: Deferred.succeed(opening, undefined).pipe(
      Effect.andThen(Deferred.await(opened)),
      Effect.as({
        events: Stream.fromQueue(voiceEvents),
        appendAudio: () => Effect.void,
        speak: (text: string) => Deferred.succeed(spoken, text).pipe(Effect.asVoid),
      }),
    ),
  } as unknown as ProviderInstance;
  const run = { id: "run-1", status: "completed" };
  const deps = Layer.mergeAll(
    NodeCrypto.layer,
    ServerSettings.layerTest({
      globalOrchestrator: { ...DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG, enabled: true, voice, threadId },
    }),
    Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      listInstances: Effect.succeed([instance]),
    }),
    Layer.mock(GlobalOrchestratorService.GlobalOrchestratorService)({
      ensureThread: () =>
        Effect.succeed({ ...DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG, enabled: true, threadId }),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed({ id: threadId, projectId } as never),
      sendToThread: (input) => Deferred.succeed(sent, input).pipe(Effect.as({ run } as never)),
      waitForThread: () => Effect.succeed({ threadId, run, timedOut: false } as never),
      getThreadRecords: () =>
        Effect.succeed({
          messages: [],
          providerTurns: [],
          turnItems: [
            {
              runId: run.id,
              type: "assistant_message",
              ordinal: 1,
              messageId: null,
              text: "PR 131 fails lint. Its token is ghp_abcdefghijklmnop1234, see [the thread](t3://thread/x).",
            },
          ],
        } as never),
    }),
  );
  return { layer: layer.pipe(Layer.provide(deps)), voiceEvents, sent, spoken, opening, opened };
});

describe("CoordinatorVoiceService", () => {
  it.effect("relays a spoken request to the coordinator and speaks its scrubbed answer", () =>
    Effect.gen(function* () {
      const { layer, voiceEvents, sent, spoken, opened } = yield* harness(true);
      yield* Deferred.succeed(opened, undefined);
      yield* Effect.gen(function* () {
        const voice = yield* CoordinatorVoiceService;
        const seen = yield* Queue.unbounded<CoordinatorVoiceEvent>();
        const call = yield* voice.call.pipe(
          Stream.runForEach((event) => Queue.offer(seen, event)),
          Effect.forkScoped,
        );
        expect(yield* Queue.take(seen)).toEqual({ type: "live" });

        // As Codex sends it: speech_started, then the handoff, never speech_stopped.
        yield* Queue.offer(voiceEvents, { type: "speechStarted" });
        expect(yield* Queue.take(seen)).toEqual({ type: "interrupted" });
        yield* Queue.offer(voiceEvents, {
          type: "handoff",
          text: "what's the release blocked on?",
        });
        const input = yield* Deferred.await(sent);
        expect(input).toMatchObject({
          threadId,
          projectId,
          text: "what's the release blocked on?",
          mode: "queue",
          createdBy: "user",
        });
        expect(yield* Queue.take(seen)).toEqual({ type: "thinking", active: true });
        // Answered: the client stops showing "checking", even if GPT-Live already said so.
        expect(yield* Queue.take(seen)).toEqual({ type: "thinking", active: false });

        yield* TestClock.adjust("1500 millis");
        const text = yield* Deferred.await(spoken);
        expect(text).toBe("PR 131 fails lint. Its token is [redacted], see the thread.");

        yield* Queue.offer(voiceEvents, { type: "speechStarted" });
        expect(yield* Queue.take(seen)).toEqual({ type: "interrupted" });
        yield* Queue.end(voiceEvents);
        yield* Fiber.join(call);
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );

  it.effect("refuses a second call while the first is still opening its session", () =>
    Effect.gen(function* () {
      const { layer, opening, opened } = yield* harness(true);
      yield* Effect.gen(function* () {
        const voice = yield* CoordinatorVoiceService;
        const first = yield* voice.call.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped);
        yield* Deferred.await(opening);
        const error = yield* voice.call.pipe(Stream.runDrain, Effect.flip);
        expect(error.message).toBe("A coordinator call is already live.");
        yield* Deferred.succeed(opened, undefined);
        expect(yield* Fiber.join(first)).toEqual([{ type: "live" }]);
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );

  it.effect("refuses a call while Labs voice is off", () =>
    Effect.gen(function* () {
      const { layer } = yield* harness(false);
      const error = yield* Effect.gen(function* () {
        const voice = yield* CoordinatorVoiceService;
        return yield* voice.call.pipe(Stream.runDrain, Effect.flip);
      }).pipe(Effect.provide(layer));
      expect(error.message).toContain("Coordinator voice");
    }),
  );
});

describe("floorWaitMillis", () => {
  it("waits while the user talks, then until they've been quiet for 1.5 s", () => {
    expect(floorWaitMillis({ userSpeaking: true, quietSince: 0 }, 10_000)).toBe(1500);
    expect(floorWaitMillis({ userSpeaking: false, quietSince: 1000 }, 2000)).toBe(500);
    expect(floorWaitMillis({ userSpeaking: false, quietSince: 1000 }, 2500)).toBeNull();
  });
});

describe("speakableReply", () => {
  it("drops secrets, paths and link targets", () => {
    expect(
      speakableReply(
        "Done. Key sk-abcdefghijklmnopqrst in /Users/me/repo/.env, [PR 131](https://x/131)",
      ),
    ).toBe("Done. Key [redacted] in [redacted]");
    expect(speakableReply("Pair at https://t3.example/pair#token=abc123 now.")).toBe(
      "Pair at a link now.",
    );
  });
});
