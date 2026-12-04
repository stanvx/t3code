import { describe, expect, it } from "@effect/vitest";

import { realtimeVoiceEventFromItem } from "./CodexRealtimeVoice.ts";

// Item shapes recorded from Codex 0.172 `thread/realtime/itemAdded` with clientManagedHandoffs.
describe("realtimeVoiceEventFromItem", () => {
  it("reads speech boundaries and handoff requests, and ignores the rest", () => {
    expect(
      realtimeVoiceEventFromItem({
        type: "input_audio_buffer.speech_started",
        item_id: "item_1",
      }),
    ).toEqual({ type: "speechStarted" });
    expect(realtimeVoiceEventFromItem({ type: "input_audio_buffer.speech_stopped" })).toEqual({
      type: "speechStopped",
    });
    expect(
      realtimeVoiceEventFromItem({
        type: "handoff_request",
        handoff_id: "call_kVwWQDI2qid26U5V",
        item_id: "item_2",
        input_transcript: "check the status of my build",
        active_transcript: [{ role: "user", text: "Hey, can you check the status of my build?" }],
      }),
    ).toEqual({ type: "handoff", text: "check the status of my build" });
    expect(
      realtimeVoiceEventFromItem({ type: "handoff_request", input_transcript: " " }),
    ).toBeNull();
    expect(
      realtimeVoiceEventFromItem({ type: "function_call", name: "background_agent" }),
    ).toBeNull();
    expect(realtimeVoiceEventFromItem("noise")).toBeNull();
  });
});
