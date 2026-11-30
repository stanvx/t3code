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
import { CoordinatorDetails } from "./CoordinatorDetails";

import "~/index.css";

const state = vi.hoisted(() => ({
  config: null as unknown,
  snapshot: null as unknown,
  navigate: vi.fn(),
  openSideThread: vi.fn(),
  addThreadContexts: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => state.navigate,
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
  ensureCoordinatorThread: async () => COORDINATOR,
}));
vi.mock("../../lib/sideChatPane", () => ({ openSideThread: state.openSideThread }));
vi.mock("../../composerDraftStore", () => ({
  useComposerDraftStore: { getState: () => ({ addThreadContexts: state.addThreadContexts }) },
}));

const LOCAL = EnvironmentId.make("local");
const COORDINATOR = ThreadId.make("coordinator");
const OTHER = { environmentId: LOCAL, threadId: ThreadId.make("other") };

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

const setup = (items: ReadonlyArray<OverviewItem>, enabled = true) => {
  vi.clearAllMocks();
  state.config = Atom.make<GlobalOrchestratorConfig | null>({
    ...DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG,
    enabled,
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
      idle: 3,
      workflowQuestions: 0,
    },
    items,
  } satisfies OverviewSnapshot;
};

const DECISIONS = [
  item("Rotate signing keys", "waiting_on_you", "needs_approval"),
  item("Prepare the release", "ready_for_review", "unread_result"),
  item("Fix login redirect", "working", "agent_working"),
  { ...item("Coordinator", "waiting_on_you", "needs_approval"), threadId: COORDINATOR },
];

describe("CoordinatorDetails", () => {
  it("is absent while the feature is off", async () => {
    setup(DECISIONS, false);
    await using screen = await render(<CoordinatorDetails threadRef={OTHER} />);
    expect(screen.getByRole("region", { name: "Coordinator" }).query()).toBeNull();
  });

  it("lists decisions first and the other threads on request, never itself", async () => {
    setup(DECISIONS);
    await using screen = await render(
      <div className="w-72 rounded-xl border bg-card p-1">
        <CoordinatorDetails threadRef={OTHER} />
      </div>,
    );
    const block = screen.getByRole("region", { name: "Coordinator" });
    await expect.element(block.getByText("2 to decide")).toBeVisible();
    await expect
      .element(block.getByRole("button", { name: "Open Rotate signing keys: Needs approval" }))
      .toBeVisible();
    expect(block.getByText("Fix login redirect").query()).toBeNull();
    expect(block.getByRole("button", { name: /^Open Coordinator/ }).query()).toBeNull();

    await block.getByRole("button", { name: /^Other threads/ }).click();

    await expect.element(block.getByText("Fix login redirect")).toBeVisible();
  });

  it("opens a thread beside the one you are in", async () => {
    setup(DECISIONS);
    await using screen = await render(<CoordinatorDetails threadRef={OTHER} />);
    await screen.getByRole("button", { name: "Open Rotate signing keys: Needs approval" }).click();
    expect(state.openSideThread).toHaveBeenCalledWith(
      expect.objectContaining({
        threadRef: { environmentId: LOCAL, threadId: ThreadId.make("Rotate signing keys") },
        panelRef: OTHER,
        intent: "primary",
      }),
    );
  });

  it("asks the coordinator with a thread chip, going there from another thread", async () => {
    setup(DECISIONS);
    await using screen = await render(<CoordinatorDetails threadRef={OTHER} />);
    // Ask shows on hover, like the lineage rows' actions.
    await screen.getByRole("button", { name: /^Open Prepare the release/ }).hover();
    await screen
      .getByRole("button", { name: "Ask the coordinator about Prepare the release" })
      .click();
    await vi.waitFor(() => expect(state.navigate).toHaveBeenCalled());
    expect(state.addThreadContexts).toHaveBeenCalledWith(
      { environmentId: LOCAL, threadId: COORDINATOR },
      [
        expect.objectContaining({
          kind: "thread",
          threadId: ThreadId.make("Prepare the release"),
          title: "Prepare the release",
        }),
      ],
      { insertAtCaret: false },
    );
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: COORDINATOR }) }),
    );
  });

  it("offers the way back only outside the coordinator", async () => {
    setup(DECISIONS);
    await using screen = await render(
      <CoordinatorDetails threadRef={{ environmentId: LOCAL, threadId: COORDINATOR }} />,
    );
    await expect.element(screen.getByText("2 to decide")).toBeVisible();
    expect(screen.getByRole("button", { name: "Go to coordinator" }).query()).toBeNull();
  });
});
