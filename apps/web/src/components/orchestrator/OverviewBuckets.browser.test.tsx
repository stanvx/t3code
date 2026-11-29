import {
  type OverviewBucket,
  type OverviewItem,
  type OverviewSnapshot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { DecisionCards, OverviewBuckets } from "./OverviewBuckets";

import "~/index.css";

const item = (title: string, bucket: OverviewBucket, reason: OverviewItem["reason"]) =>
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

/** What the server streams: counts for every thread, items for all but idle ones. */
const snapshot = (items: ReadonlyArray<OverviewItem>): OverviewSnapshot => {
  const count = (bucket: OverviewBucket) => items.filter((i) => i.bucket === bucket).length;
  return {
    generatedAt: "2026-11-30T00:00:00.000Z",
    counts: {
      waiting_on_you: count("waiting_on_you"),
      ready_for_review: count("ready_for_review"),
      working: count("working"),
      landing: count("landing"),
      idle: count("idle"),
      workflowQuestions: 0,
    },
    items: items.filter((i) => i.bucket !== "idle"),
  } as OverviewSnapshot;
};

/** The drawer's part: it reads the idle threads only once Idle is unfolded. */
function Harness(props: {
  readonly items: ReadonlyArray<OverviewItem>;
  readonly projectNames?: ReadonlyMap<ProjectId, string>;
  readonly onOpenThread?: (threadId: ThreadId) => void;
  readonly onReadIdle?: () => void;
}) {
  const [idleOpen, setIdleOpen] = useState(false);
  if (idleOpen) props.onReadIdle?.();
  return (
    <OverviewBuckets
      snapshot={snapshot(props.items)}
      projectNames={props.projectNames ?? new Map()}
      onOpenThread={props.onOpenThread ?? (() => undefined)}
      idleOpen={idleOpen}
      onIdleOpenChange={setIdleOpen}
      idleItems={idleOpen ? props.items.filter((i) => i.bucket === "idle") : null}
    />
  );
}

describe("OverviewBuckets", () => {
  it("shows only buckets with threads and folds idle ones until asked", async () => {
    const onReadIdle = vi.fn();
    await using screen = await render(
      <Harness
        items={[
          item("Rotate signing keys", "waiting_on_you", "needs_approval"),
          item("Fix CI on main", "waiting_on_you", "checks_failing"),
          item("Add CSV export", "idle", "idle"),
        ]}
        projectNames={new Map([[ProjectId.make("project"), "t3code"]])}
        onReadIdle={onReadIdle}
      />,
    );

    const waiting = screen.getByRole("region", { name: "Waiting on you" });
    await expect.element(waiting).toBeVisible();
    await expect.element(waiting.getByText("Needs approval")).toBeVisible();
    await expect.element(waiting.getByText("PR checks failing")).toBeVisible();
    await expect.element(waiting.getByText("t3code").first()).toBeVisible();
    expect(screen.getByRole("region", { name: "Working" }).query()).toBeNull();
    expect(screen.getByText("Add CSV export").query()).toBeNull();
    expect(onReadIdle).not.toHaveBeenCalled();

    await screen.getByRole("button", { name: /Idle/ }).click();

    await expect.element(screen.getByText("Add CSV export")).toBeVisible();
  });

  it("says nothing needs the user when every thread is idle", async () => {
    const onOpenThread = vi.fn();
    await using screen = await render(
      <Harness items={[item("Fix login redirect", "idle", "idle")]} onOpenThread={onOpenThread} />,
    );

    await expect.element(screen.getByText("Nothing needs you right now.")).toBeVisible();
    await screen.getByRole("button", { name: /Idle/ }).click();
    await screen.getByText("Fix login redirect").click();

    expect(onOpenThread).toHaveBeenCalledWith("Fix login redirect");
  });
});

describe("DecisionCards", () => {
  it("opens a thread or asks the coordinator about it, but never about itself", async () => {
    const onOpenThread = vi.fn();
    const onAsk = vi.fn();
    const question = item("Prepare the release", "ready_for_review", "unread_result");
    await using screen = await render(
      <DecisionCards
        items={[question, item("Coordinator", "waiting_on_you", "needs_approval")]}
        projectNames={new Map([[ProjectId.make("project"), "scribekey"]])}
        onOpenThread={onOpenThread}
        onAsk={onAsk}
        coordinatorThreadId={ThreadId.make("Coordinator")}
      />,
    );

    const card = screen.getByRole("article", { name: "Prepare the release" });
    await expect.element(card.getByText("Finished, not yet read")).toBeVisible();
    await expect.element(card.getByText("scribekey")).toBeVisible();
    await card
      .getByRole("button", { name: "Ask the coordinator about Prepare the release" })
      .click();
    await card.getByRole("button", { name: "Open Prepare the release" }).click();

    expect(onAsk).toHaveBeenCalledWith(question);
    expect(onOpenThread).toHaveBeenCalledWith("Prepare the release");
    const own = screen.getByRole("article", { name: "Coordinator" });
    // Its approval is answered in the thread, so the button says so.
    await expect.element(own.getByRole("button", { name: "Answer in Coordinator" })).toBeVisible();
    expect(own.getByRole("button", { name: /^Ask/ }).query()).toBeNull();
  });
});
