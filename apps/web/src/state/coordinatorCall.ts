import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { CoordinatorVoiceEvent, EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { chooseRecordingMicrophone } from "../speech/browserMicrophones";
import type { PcmCaptureOptions } from "../speech/pcmWorklet";
import workletUrl from "../speech/pcmWorklet.ts?worker&url";
import { requestMicrophone } from "../speech/requestMicrophone";
import { globalOrchestratorEnvironment } from "./globalOrchestrator";

export type CoordinatorCall =
  | { readonly status: "idle" }
  | {
      readonly status: "connecting" | "live";
      readonly environmentId: EnvironmentId;
      /** Epoch ms when the call went live; null while connecting. */
      readonly startedAt: number | null;
      readonly caption: { readonly speaker: "you" | "coordinator"; readonly text: string } | null;
      readonly thinking: boolean;
      readonly muted: boolean;
    };

const IDLE: CoordinatorCall = { status: "idle" };

/** One call per client. Module state, so the call outlives the route that started it. */
export const coordinatorCallAtom = Atom.make<CoordinatorCall>(IDLE).pipe(Atom.keepAlive);

const CAPTURE: PcmCaptureOptions = { targetRate: 24_000, chunkSamples: 2_400, maxSamples: 0 };

export function pcm16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function pcm16FromBase64(data: string): Float32Array<ArrayBuffer> {
  const binary = atob(data);
  const samples = new Float32Array(binary.length >> 1);
  for (let i = 0; i < samples.length; i++) {
    const value = binary.charCodeAt(i * 2) | (binary.charCodeAt(i * 2 + 1) << 8);
    samples[i] = (value >= 0x8000 ? value - 0x10000 : value) / 0x8000;
  }
  return samples;
}

let active: { readonly abort: AbortController; microphone?: MediaStream } | null = null;

/** About two seconds of audio; past that the uplink is stalled and chunks are dropped. */
const MAX_UNSENT_CHUNKS = 20;

const update = (
  change: (current: Exclude<CoordinatorCall, { status: "idle" }>) => CoordinatorCall,
) => {
  const current = appAtomRegistry.get(coordinatorCallAtom);
  if (current.status !== "idle") appAtomRegistry.set(coordinatorCallAtom, change(current));
};

export function setCoordinatorCallMuted(muted: boolean) {
  // Muted at the track, so a chunk spanning Unmute carries silence and Codex can end the turn.
  for (const track of active?.microphone?.getAudioTracks() ?? []) track.enabled = !muted;
  update((current) => ({ ...current, muted }));
}

export function endCoordinatorCall() {
  active?.abort.abort();
}

/** Starts a live call with the coordinator on `environmentId`; resolves when it ends. */
export async function startCoordinatorCall(environmentId: EnvironmentId): Promise<void> {
  if (active !== null) return;
  const abort = new AbortController();
  active = { abort };
  appAtomRegistry.set(coordinatorCallAtom, {
    status: "connecting",
    environmentId,
    startedAt: null,
    caption: null,
    thinking: false,
    muted: false,
  });
  let context: AudioContext | undefined;
  let microphone: MediaStream | undefined;
  const playing = new Set<AudioBufferSourceNode>();
  // Set when the microphone fails mid-call, which ends it like End does.
  let dropped: string | undefined;
  const drop = (message: string) => {
    dropped ??= message;
    abort.abort();
  };
  try {
    microphone = await requestMicrophone(await chooseRecordingMicrophone(), abort.signal);
    active.microphone = microphone;
    for (const track of microphone.getTracks()) {
      track.addEventListener("ended", () => drop(m(msg("The microphone disconnected."))), {
        once: true,
      });
    }
    context = new AudioContext();
    await context.audioWorklet.addModule(workletUrl);
    abort.signal.throwIfAborted();
    const audio = context;
    const capture = new AudioWorkletNode(audio, "t3-pcm-capture", {
      channelCount: 1,
      processorOptions: CAPTURE,
    });
    capture.onprocessorerror = () => drop(m(msg("Microphone processing failed.")));
    audio.createMediaStreamSource(microphone).connect(capture);
    // The processor emits silence, keeping the graph running without playing the microphone back.
    capture.connect(audio.destination);
    await audio.resume();

    let live = false;
    let unsent = 0;
    capture.port.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (!live || !(data instanceof Float32Array) || unsent >= MAX_UNSENT_CHUNKS) return;
      unsent++;
      void runAtomCommand(appAtomRegistry, globalOrchestratorEnvironment.voiceAudio, {
        environmentId,
        input: { data: pcm16Base64(data) },
      }).finally(() => unsent--);
    };

    let playAt = 0;
    const onEvent = (event: CoordinatorVoiceEvent) => {
      switch (event.type) {
        case "live":
          live = true;
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
          capture.port.postMessage("start");
          update((current) => ({ ...current, status: "live", startedAt: Date.now() }));
          return;
        case "audio": {
          const samples = pcm16FromBase64(event.data);
          if (samples.length === 0) return;
          const buffer = audio.createBuffer(1, samples.length, event.sampleRate);
          buffer.copyToChannel(samples, 0);
          const source = audio.createBufferSource();
          source.buffer = buffer;
          source.connect(audio.destination);
          playAt = Math.max(playAt, audio.currentTime);
          source.start(playAt);
          playAt += buffer.duration;
          playing.add(source);
          source.addEventListener("ended", () => playing.delete(source), { once: true });
          return;
        }
        case "interrupted":
          // Talking over the coordinator stops its speech at once.
          for (const source of playing) source.stop();
          playing.clear();
          playAt = 0;
          return;
        case "thinking":
          update((current) => ({ ...current, thinking: event.active }));
          return;
        case "caption":
          update((current) => ({
            ...current,
            caption: { speaker: event.speaker, text: event.text },
          }));
          return;
      }
    };
    const result = await runAtomCommand(
      appAtomRegistry,
      globalOrchestratorEnvironment.voiceCall,
      { environmentId, input: { payload: {}, onValue: onEvent } },
      { reportDefect: true, signal: abort.signal },
    );
    if (result._tag === "Failure" && !abort.signal.aborted) {
      throw squashAtomCommandFailure(result);
    }
  } catch (error) {
    if (!abort.signal.aborted) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not start the coordinator call")),
        description: error instanceof Error ? error.message : undefined,
      });
    }
  } finally {
    if (dropped !== undefined) toastManager.add({ type: "error", title: dropped });
    for (const source of playing) source.stop();
    microphone?.getTracks().forEach((track) => track.stop());
    void context?.close();
    active = null;
    appAtomRegistry.set(coordinatorCallAtom, IDLE);
  }
}
