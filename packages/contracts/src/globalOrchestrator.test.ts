import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";

import { DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG, OverviewSnapshot } from "./globalOrchestrator.ts";
import { DEFAULT_SERVER_SETTINGS, ServerSettings } from "./settings.ts";

const decodeSnapshot = Schema.decodeUnknownSync(OverviewSnapshot);
const decodeSettings = Schema.decodeSync(ServerSettings);

const snapshot = (bucket: string) => ({
  generatedAt: "2026-11-29T10:00:00.000Z",
  counts: {
    waiting_on_you: 1,
    ready_for_review: 0,
    working: 0,
    landing: 0,
    idle: 0,
    workflowQuestions: 1,
  },
  items: [
    {
      threadId: "thread-1",
      projectId: "project-1",
      title: "Fix login",
      bucket,
      reason: "needs_approval",
      pullRequest: { number: 12, url: "https://github.com/o/r/pull/12", checksState: "failing" },
      hasPendingApproval: true,
      pendingWorkflowQuestionCount: 1,
      updatedAt: "2026-11-29T09:59:00.000Z",
    },
  ],
});

describe("OverviewSnapshot", () => {
  it("decodes a snapshot", () => {
    expect(decodeSnapshot(snapshot("waiting_on_you")).items[0]?.bucket).toBe("waiting_on_you");
  });

  it("rejects an unknown bucket", () => {
    expect(() => decodeSnapshot(snapshot("blocked"))).toThrow();
  });
});

describe("globalOrchestrator setting", () => {
  it("defaults to disabled when settings omit it or store part of it", () => {
    expect(DEFAULT_SERVER_SETTINGS.globalOrchestrator).toEqual({
      enabled: false,
      threadId: null,
      projectId: null,
      modelSelection: null,
      runtimeMode: "approval-required",
      instructions: "",
      nudges: false,
      voice: false,
    });
    const stored = decodeSettings({ globalOrchestrator: { enabled: true } });
    expect(stored.globalOrchestrator).toEqual({
      ...DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG,
      enabled: true,
    });
  });
});
