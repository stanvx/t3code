import {
  DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG,
  type GlobalOrchestratorConfig,
  type OverviewCounts,
  type OverviewSnapshot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { RegistryProvider } from "@effect/atom-react";

import { render } from "../../../test/render";
import { coordinatorCallAtom } from "../../state/coordinatorCall";
import { GlobalOrchestratorSidebarRow } from "./GlobalOrchestratorSidebarRow";

import "~/index.css";

const state = vi.hoisted(() => ({
  config: null as unknown,
  counts: null as unknown,
  overview: null as unknown,
  navigate: (() => undefined) as (options: unknown) => void,
  ensureThread: (async () => undefined) as (input: unknown) => Promise<unknown>,
  menuChoice: null as string | null,
  showMenu: vi.fn(),
  startCall: vi.fn(),
  endCall: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => state.navigate,
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => "local",
  useConnectedEnvironmentIds: () => ["local"],
}));
vi.mock("../../state/globalOrchestrator", () => ({
  globalOrchestratorEnvironment: {
    configAtom: () => state.config,
    summedCountsAtom: () => state.counts,
    overviewAtom: () => state.overview,
    voiceCall: { permissionAtom: () => Atom.make(true) },
    ensureThread: {},
  },
}));
vi.mock("../../state/coordinatorCall", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    coordinatorCallAtom: Atom.make<unknown>({ status: "idle" }),
    startCoordinatorCall: (environmentId: string) => state.startCall(environmentId),
    endCoordinatorCall: () => state.endCall(),
    setCoordinatorCallMuted: () => undefined,
  };
});
vi.mock("../../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: {
      show: async (items: unknown) => {
        state.showMenu(items);
        return state.menuChoice;
      },
    },
  }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => (input: unknown) => state.ensureThread(input),
}));

const counts = (waiting: number, review: number): OverviewCounts => ({
  waiting_on_you: waiting,
  ready_for_review: review,
  working: 0,
  landing: 0,
  idle: 0,
  workflowQuestions: 0,
});

const setup = (
  config: Partial<GlobalOrchestratorConfig>,
  summed: OverviewCounts | null,
  items: OverviewSnapshot["items"] = [],
) => {
  state.config = Atom.make<GlobalOrchestratorConfig | null>({
    ...DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG,
    ...config,
  });
  state.counts = Atom.make(summed);
  state.overview = Atom.make(
    summed === null
      ? AsyncResult.initial()
      : AsyncResult.success({ generatedAt: "2026-11-30T00:00:00.000Z", counts: summed, items }),
  );
  state.navigate = vi.fn();
  state.startCall = vi.fn();
  state.endCall = vi.fn();
  // The server answers with the live coordinator.
  state.ensureThread = vi.fn(async () =>
    AsyncResult.success({ ...DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG, ...config }),
  );
};

describe("GlobalOrchestratorSidebarRow", () => {
  it("offers Talk only while Labs voice is on, and starts the call on this machine", async () => {
    setup({ enabled: true, voice: false }, counts(1, 0));
    {
      await using screen = await render(<GlobalOrchestratorSidebarRow routeThreadKey={null} />);
      await expect.element(screen.getByRole("button", { name: /Coordinator:/ })).toBeVisible();
      expect(screen.getByRole("button", { name: "Talk" }).query()).toBeNull();
    }
    setup({ enabled: true, voice: true }, counts(1, 0));
    await using screen = await render(<GlobalOrchestratorSidebarRow routeThreadKey={null} />);
    await screen.getByRole("button", { name: "Talk" }).click();
    expect(state.startCall).toHaveBeenCalledWith("local");
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it("turns into the call while one is live, with the last caption, Mute and End", async () => {
    setup({ enabled: true, voice: true }, counts(1, 0));
    const live = {
      status: "live",
      environmentId: "local",
      startedAt: Date.parse("2026-11-30T00:00:00.000Z"),
      caption: { speaker: "coordinator", text: "PR 131's checks are failing on lint." },
      thinking: false,
      muted: false,
    } as const;
    await using screen = await render(
      <RegistryProvider initialValues={[[coordinatorCallAtom, live]]}>
        <GlobalOrchestratorSidebarRow routeThreadKey={null} />
      </RegistryProvider>,
    );
    const card = screen.getByRole("group", { name: "Call with the coordinator" });
    await expect.element(card.getByText("PR 131's checks are failing on lint.")).toBeVisible();
    await expect.element(card.getByRole("button", { name: "Mute" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Talk" }).query()).toBeNull();
    await card.getByRole("button", { name: "End" }).click();
    expect(state.endCall).toHaveBeenCalled();
  });

  it("is absent while the feature is off", async () => {
    setup({ enabled: false }, counts(2, 1));
    await using screen = await render(<GlobalOrchestratorSidebarRow routeThreadKey={null} />);
    expect(screen.getByRole("button", { name: /Coordinator/ }).query()).toBeNull();
  });

  it("shows the decisions and opens the coordinator", async () => {
    const coordinator = ThreadId.make("coordinator");
    setup({ enabled: true, threadId: coordinator }, counts(2, 1));
    await using screen = await render(<GlobalOrchestratorSidebarRow routeThreadKey={null} />);

    const row = screen.getByRole("button", {
      name: "Coordinator: 2 decisions, 1 to review",
    });
    await expect.element(row.getByText("2 decisions")).toBeVisible();
    await expect.element(row.getByText("1 to review", { exact: false })).toBeVisible();
    await row.click();

    await vi.waitFor(() =>
      expect(state.navigate).toHaveBeenCalledWith({
        to: "/$environmentId/$threadId",
        params: { environmentId: "local", threadId: coordinator },
      }),
    );
  });

  it("asks the server on every open, so a coordinator the user put away is replaced", async () => {
    setup({ enabled: true, threadId: ThreadId.make("archived") }, counts(0, 0));
    const replacement = ThreadId.make("replacement");
    state.ensureThread = vi.fn(async () =>
      AsyncResult.success({ ...DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG, threadId: replacement }),
    );
    await using screen = await render(<GlobalOrchestratorSidebarRow routeThreadKey={null} />);

    await screen.getByRole("button", { name: /Coordinator/ }).click();

    await vi.waitFor(() =>
      expect(state.navigate).toHaveBeenCalledWith({
        to: "/$environmentId/$threadId",
        params: { environmentId: "local", threadId: replacement },
      }),
    );
    expect(state.navigate).not.toHaveBeenCalledWith(
      expect.objectContaining({ params: { environmentId: "local", threadId: "archived" } }),
    );
  });

  it("starts the coordinator on first use", async () => {
    setup({ enabled: true, threadId: null }, counts(0, 0));
    const created = ThreadId.make("created");
    state.ensureThread = vi.fn(async () =>
      AsyncResult.success({ ...DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG, threadId: created }),
    );
    await using screen = await render(<GlobalOrchestratorSidebarRow routeThreadKey={null} />);

    const row = screen.getByRole("button", { name: /Coordinator/ });
    await expect.element(row.getByText("All clear")).toBeVisible();
    await row.click();

    await vi.waitFor(() =>
      expect(state.navigate).toHaveBeenCalledWith({
        to: "/$environmentId/$threadId",
        params: { environmentId: "local", threadId: created },
      }),
    );
  });

  it("turns to an alert when the coordinator itself waits on you", async () => {
    const coordinator = ThreadId.make("coordinator");
    setup({ enabled: true, threadId: coordinator }, counts(1, 0), [
      {
        threadId: coordinator,
        projectId: ProjectId.make("project"),
        title: "Coordinator",
        bucket: "waiting_on_you",
        reason: "needs_approval",
        pullRequest: null,
        hasPendingApproval: true,
        pendingWorkflowQuestionCount: 0,
        updatedAt: "2026-11-30T00:00:00.000Z",
      },
    ]);
    await using screen = await render(<GlobalOrchestratorSidebarRow routeThreadKey={null} />);

    const row = screen.getByRole("button", { name: "Coordinator needs your answer" });
    await expect.element(row.getByText("Needs your answer")).toBeVisible();
  });

  it("right-click offers open, the briefing toggle, recreate and settings", async () => {
    setup({ enabled: true, threadId: ThreadId.make("old") }, counts(0, 0));
    const fresh = ThreadId.make("fresh");
    state.ensureThread = vi.fn(async () =>
      AsyncResult.success({ ...DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG, threadId: fresh }),
    );
    state.menuChoice = "recreate";
    await using screen = await render(<GlobalOrchestratorSidebarRow routeThreadKey={null} />);

    await screen.getByRole("button", { name: /Coordinator/ }).click({ button: "right" });

    await vi.waitFor(() =>
      expect(state.navigate).toHaveBeenCalledWith({
        to: "/$environmentId/$threadId",
        params: { environmentId: "local", threadId: fresh },
      }),
    );
    expect(state.showMenu).toHaveBeenCalledWith([
      expect.objectContaining({ id: "open", label: "Open coordinator" }),
      expect.objectContaining({ id: "briefing", checked: true }),
      expect.objectContaining({ id: "recreate", label: "Recreate coordinator" }),
      expect.objectContaining({ id: "settings", label: "Coordinator settings" }),
    ]);
  });
});
