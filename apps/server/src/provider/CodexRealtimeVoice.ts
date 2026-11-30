import type { RealtimeVoiceEvent } from "@t3tools/provider-core/server/driver";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { withCodexAppServerClient } from "./CodexProvider.ts";

// Model-facing: GPT-Live hears and speaks; the coordinator thread does the thinking.
const VOICE_PROMPT = `You are the voice of the user's T3 Code coordinator. You cannot see their threads, pull requests or machines yourself.
- For anything about their work (status, threads, builds, pull requests, what needs them, or asking a thread to do something), hand it to the background agent in the user's own words, say in a few words that you are checking, then wait.
- When an answer arrives, say it briefly in plain speech. Do not read out links, file paths, ids, tokens, codes or passwords.
- Keep small talk short.`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Maps a raw realtime item to what a voice client acts on; the rest is noise. */
export const realtimeVoiceEventFromItem = (item: unknown): RealtimeVoiceEvent | null => {
  if (!isRecord(item)) return null;
  switch (item.type) {
    case "input_audio_buffer.speech_started":
      return { type: "speechStarted" };
    case "input_audio_buffer.speech_stopped":
      return { type: "speechStopped" };
    case "handoff_request": {
      const text = item.input_transcript;
      return typeof text === "string" && text.trim() !== "" ? { type: "handoff", text } : null;
    }
    default:
      return null;
  }
};

export interface CodexRealtimeVoiceLaunch {
  readonly binaryPath: string;
  readonly homePath?: string | undefined;
  readonly launchArgs?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
}

/**
 * A Codex realtime session on its own app-server and throwaway thread. With client-managed
 * handoffs Codex still starts a turn for each one, so each is interrupted: the caller answers.
 */
export const openCodexRealtimeVoice = Effect.fn("CodexRealtimeVoice.open")(function* (
  launch: CodexRealtimeVoiceLaunch,
) {
  const { client } = yield* withCodexAppServerClient({ ...launch, cwd: process.cwd() });
  const events = yield* Effect.acquireRelease(
    Queue.unbounded<RealtimeVoiceEvent, Cause.Done>(),
    (queue) => Queue.end(queue),
  );
  const offer = (event: RealtimeVoiceEvent) => Queue.offer(events, event).pipe(Effect.asVoid);

  const { thread } = yield* client.request("thread/start", { ephemeral: true, cwd: process.cwd() });
  const threadId = thread.id;

  yield* client.handleServerNotification("thread/realtime/outputAudio/delta", ({ audio }) =>
    offer({ type: "audio", data: audio.data, sampleRate: audio.sampleRate }),
  );
  yield* client.handleServerNotification("thread/realtime/transcript/done", ({ role, text }) =>
    role === "user" || role === "assistant"
      ? offer({ type: "transcript", role, text })
      : Effect.void,
  );
  yield* client.handleServerNotification("thread/realtime/itemAdded", ({ item }) => {
    const event = realtimeVoiceEventFromItem(item);
    return event === null ? Effect.void : offer(event);
  });
  yield* client.handleServerNotification("thread/realtime/error", ({ message }) =>
    Effect.logWarning("Codex realtime error", { message }),
  );
  yield* client.handleServerNotification("thread/realtime/closed", ({ reason }) =>
    Effect.logInfo("Codex realtime closed", { reason }).pipe(Effect.andThen(Queue.end(events))),
  );
  // A crashed app-server sends no `closed`; without this the call would stay live in silence.
  yield* client.awaitTermination.pipe(
    Effect.ignore,
    Effect.andThen(Queue.end(events)),
    Effect.forkScoped,
  );
  // Forked: a handler that awaits a response blocks the reader that would deliver it.
  const scope = yield* Effect.scope;
  yield* client.handleServerNotification("turn/started", ({ turn }) =>
    client
      .request("turn/interrupt", { threadId, turnId: turn.id })
      .pipe(Effect.ignore, Effect.forkIn(scope), Effect.asVoid),
  );

  yield* client.request("thread/realtime/start", {
    threadId,
    outputModality: "audio",
    clientManagedHandoffs: true,
    includeStartupContext: false,
    prompt: VOICE_PROMPT,
    transport: { type: "websocket" },
  });
  yield* Effect.addFinalizer(() =>
    // The app-server exits with the scope anyway; a stop that never answers must not hold it.
    client
      .request("thread/realtime/stop", { threadId })
      .pipe(Effect.timeout("2 seconds"), Effect.ignore),
  );

  return {
    events: Stream.fromQueue(events),
    appendAudio: (data: string) =>
      client
        .request("thread/realtime/appendAudio", {
          threadId,
          audio: {
            data,
            sampleRate: 24_000,
            numChannels: 1,
            samplesPerChannel: null,
            itemId: null,
          },
        })
        .pipe(Effect.asVoid),
    speak: (text: string) =>
      client.request("thread/realtime/appendSpeech", { threadId, text }).pipe(Effect.asVoid),
  };
});
