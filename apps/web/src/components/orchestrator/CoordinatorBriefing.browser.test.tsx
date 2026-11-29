import {
  DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG,
  EnvironmentId,
  type GlobalOrchestratorConfig,
  type OverviewItem,
  type OverviewSnapshot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { CoordinatorBriefing } from "./CoordinatorBriefing";

import "~/index.css";

const state = vi.hoisted(() => ({
  config: null as unknown,
  snapshot: null as unknown,
}));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => () => undefined,
}));
vi.mock("../../state/entities", () => ({ useProjects: () => [] }));
vi.mock("../../state/environments", () => ({
  useConnectedEnvironmentIds: () => ["local"],
  useEnvironment: () => null,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data: atom === "overview" ? state.snapshot : null,
    error: null,
  }),
}));
vi.mock("../../state/globalOrchestrator", () => ({
  globalOrchestratorEnvironment: {
    configAtom: () => state.config,
    overviewAtom: () => "overview",
    countsAtom: () => Atom.make(null),
    idleItems: () => "idle",
  },
}));

const LOCAL = EnvironmentId.make("local");
const COORDINATOR = ThreadId.make("coordinator");

const item = (title: string, bucket: OverviewItem["bucket"], reason: OverviewItem["reason"]) =>
  ({
    threadId: ThreadId.make(title),
    projectId: ProjectId.make("project"),
    title,
    bucket,
    reason,
    pullRequest: null,
    hasPendingApproval: false,
    pendingWorkflowQuestionCount: 0,
    updatedAt: "2026-11-30T00:00:00.000Z",
  }) as OverviewItem;

const setup = (items: ReadonlyArray<OverviewItem>, idle = 3) => {
  state.config = Atom.make<GlobalOrchestratorConfig | null>({
    ...DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG,
    enabled: true,
    threadId: COORDINATOR,
  });
  const count = (bucket: OverviewItem["bucket"]) => items.filter((i) => i.bucket === bucket).length;
  state.snapshot = {
    generatedAt: "2026-11-30T00:00:00.000Z",
    counts: {
      waiting_on_you: count("waiting_on_you"),
      ready_for_review: count("ready_for_review"),
      working: count("working"),
      landing: 0,
      idle,
      workflowQuestions: 0,
    },
    items,
  } satisfies OverviewSnapshot;
};

describe("CoordinatorBriefing", () => {
  it("shows only in the coordinator's own thread", async () => {
    setup([]);
    await using screen = await render(
      <CoordinatorBriefing
        threadRef={{ environmentId: LOCAL, threadId: ThreadId.make("other") }}
      />,
    );
    expect(screen.getByRole("region", { name: "Briefing" }).query()).toBeNull();
  });

  it("is one line when nothing needs a decision, and lists every thread on request", async () => {
    setup([item("Fix login redirect", "working", "agent_working")]);
    await using screen = await render(
      <CoordinatorBriefing threadRef={{ environmentId: LOCAL, threadId: COORDINATOR }} />,
    );
    const briefing = screen.getByRole("region", { name: "Briefing" });
    await expect.element(briefing.getByText("Nothing needs your decision")).toBeVisible();
    expect(briefing.getByText("Fix login redirect").query()).toBeNull();

    await briefing.getByRole("button", { name: "All threads (4)" }).click();

    await expect.element(briefing.getByText("Fix login redirect")).toBeVisible();
  });

  it("leads with decision cards, leaving its own wait to the sessions bar", async () => {
    setup([
      item("Rotate signing keys", "waiting_on_you", "needs_approval"),
      item("Prepare the release", "ready_for_review", "unread_result"),
      { ...item("Coordinator", "waiting_on_you", "needs_approval"), threadId: COORDINATOR },
    ]);
    await using screen = await render(
      <CoordinatorBriefing threadRef={{ environmentId: LOCAL, threadId: COORDINATOR }} />,
    );
    const briefing = screen.getByRole("region", { name: "Briefing" });
    await expect.element(briefing.getByText("2 need your decision")).toBeVisible();
    await expect
      .element(briefing.getByRole("article", { name: "Rotate signing keys" }))
      .toBeVisible();
    await expect
      .element(briefing.getByRole("article", { name: "Prepare the release" }))
      .toBeVisible();
    expect(briefing.getByRole("article", { name: "Coordinator" }).query()).toBeNull();
  });
});
