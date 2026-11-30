import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { PullRequestChecksState } from "./pullRequest.ts";

/**
 * Listed in precedence order: a thread sits in the first bucket it qualifies for. A running
 * agent is working even on a PR whose checks pass; review starts when it stops.
 */
export const OVERVIEW_BUCKETS = [
  "waiting_on_you",
  "working",
  "ready_for_review",
  "landing",
  "idle",
] as const;
export const OverviewBucket = Schema.Literals(OVERVIEW_BUCKETS);
export type OverviewBucket = typeof OverviewBucket.Type;

/** Why a thread sits in its bucket. A code, so each client words it in its own language. */
export const OverviewReason = Schema.Literals([
  "needs_approval",
  "has_question",
  "subagent_needs_approval",
  "guest_request",
  "plan_ready",
  "needs_sign_in",
  "workflow_question",
  "run_failed",
  "usage_limit",
  "checks_failing",
  "changes_requested",
  "checks_passing",
  "unread_result",
  "agent_working",
  "subagents_running",
  "monitor_running",
  "background_work",
  "pr_approved",
  "resumes_after_limit",
  "idle",
]);
export type OverviewReason = typeof OverviewReason.Type;

export const OverviewPullRequest = Schema.Struct({
  number: PositiveInt,
  url: TrimmedNonEmptyString,
  checksState: Schema.NullOr(PullRequestChecksState),
});
export type OverviewPullRequest = typeof OverviewPullRequest.Type;

// Active items are pushed to every client on each change: add a field only when no client can derive it.
export const OverviewItem = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  bucket: OverviewBucket,
  reason: OverviewReason,
  pullRequest: Schema.NullOr(OverviewPullRequest),
  hasPendingApproval: Schema.Boolean,
  pendingWorkflowQuestionCount: NonNegativeInt,
  updatedAt: IsoDateTime,
});
export type OverviewItem = typeof OverviewItem.Type;

export const OverviewCounts = Schema.Struct({
  waiting_on_you: NonNegativeInt,
  ready_for_review: NonNegativeInt,
  working: NonNegativeInt,
  landing: NonNegativeInt,
  idle: NonNegativeInt,
  workflowQuestions: NonNegativeInt,
});
export type OverviewCounts = typeof OverviewCounts.Type;

/** Counts cover every bucket; `items` leave out idle threads, which `getIdleItems` lists. */
export const OverviewSnapshot = Schema.Struct({
  generatedAt: IsoDateTime,
  counts: OverviewCounts,
  items: Schema.Array(OverviewItem),
});
export type OverviewSnapshot = typeof OverviewSnapshot.Type;

export const OverviewIdleItems = Schema.Struct({ items: Schema.Array(OverviewItem) });
export type OverviewIdleItems = typeof OverviewIdleItems.Type;

/** Stored under `globalOrchestrator` in server settings; missing keys decode to their defaults. */
export const GlobalOrchestratorConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** Set by the server when it creates the coordinator thread. */
  threadId: Schema.NullOr(ThreadId).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** Null anchors the coordinator thread to the scratch project. */
  projectId: Schema.NullOr(ProjectId).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** Null follows defaultModelSelection. */
  modelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** Set here, never inherited from the project: the coordinator can message every thread. */
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefaultKey(Effect.succeed("approval-required"))),
  /** Appended to T3's built-in coordinator brief when the coordinator starts. */
  instructions: TrimmedString.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  /** Wake the coordinator when a thread starts waiting on you or fails. Each wake is a paid turn. */
  nudges: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** Live voice calls with the coordinator, through a Codex provider's realtime voice. */
  voice: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});
export type GlobalOrchestratorConfig = typeof GlobalOrchestratorConfig.Type;

export const DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG: GlobalOrchestratorConfig = Schema.decodeSync(
  GlobalOrchestratorConfig,
)({});

/** Absent keys keep their value. The server owns threadId. */
export const GlobalOrchestratorSetConfigInput = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  projectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
  modelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  instructions: Schema.optionalKey(TrimmedString),
  nudges: Schema.optionalKey(Schema.Boolean),
  voice: Schema.optionalKey(Schema.Boolean),
});
export type GlobalOrchestratorSetConfigInput = typeof GlobalOrchestratorSetConfigInput.Type;

/** One live call with the coordinator. The stream ends when the call does. */
export const CoordinatorVoiceEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("live") }),
  /** PCM16 mono, base64. */
  Schema.Struct({ type: Schema.Literal("audio"), data: Schema.String, sampleRate: PositiveInt }),
  Schema.Struct({
    type: Schema.Literal("caption"),
    speaker: Schema.Literals(["you", "coordinator"]),
    text: Schema.String,
  }),
  /** The user started talking: drop coordinator speech already queued for playback. */
  Schema.Struct({ type: Schema.Literal("interrupted") }),
  /** A spoken request went to the coordinator thread (active), or its answer came back. */
  Schema.Struct({ type: Schema.Literal("thinking"), active: Schema.Boolean }),
]);
export type CoordinatorVoiceEvent = typeof CoordinatorVoiceEvent.Type;

/** PCM16 mono at 24 kHz, base64. */
export const CoordinatorVoiceAudioInput = Schema.Struct({ data: Schema.String });
export type CoordinatorVoiceAudioInput = typeof CoordinatorVoiceAudioInput.Type;

export class GlobalOrchestratorError extends Schema.TaggedError<GlobalOrchestratorError>()(
  "GlobalOrchestratorError",
  { message: Schema.String },
) {}
