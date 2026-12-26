import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG,
  EnvironmentId,
  type GlobalOrchestratorConfig,
  type OverviewSnapshot,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createGlobalOrchestratorEnvironmentAtoms } from "./globalOrchestrator.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("orchestrator-environment"),
  label: "Orchestrator environment",
  httpBaseUrl: "https://orchestrator.example.test",
  wsBaseUrl: "wss://orchestrator.example.test",
});
const environmentId = TARGET.environmentId;

const snapshot = (waiting: number): OverviewSnapshot => ({
  generatedAt: "2026-11-29T10:00:00.000Z",
  counts: {
    waiting_on_you: waiting,
    ready_for_review: 1,
    working: 0,
    landing: 0,
    idle: 0,
    workflowQuestions: 0,
  },
  items: [],
});

/** One server session whose overview stream the test feeds, and that reports when it closes. */
const makeSession = Effect.fn("TestGlobalOrchestrator.makeSession")(function* () {
  const frames = yield* Queue.unbounded<OverviewSnapshot>();
  const subscribed = yield* Deferred.make<void>();
  const closed = yield* Deferred.make<void>();
  const session = {
    client: {
      [WS_METHODS.globalOrchestratorSubscribe]: () => {
        Deferred.doneUnsafe(subscribed, Exit.void);
        return Stream.fromQueue(frames).pipe(Stream.ensuring(Deferred.succeed(closed, undefined)));
      },
    } as unknown as WsRpcProtocolClient,
    initialConfig: Effect.never,
    subscribeServerConfig: () => Stream.never,
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  } as unknown as RpcSession.RpcSession;
  return { session, frames, subscribed, closed };
});

const makeHarness = Effect.fn("TestGlobalOrchestrator.makeHarness")(function* (
  initialSession: RpcSession.RpcSession,
  config: Partial<GlobalOrchestratorConfig>,
) {
  const session = yield* SubscriptionRef.make(Option.some(initialSession));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    }),
    session,
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    followStream: (_environmentId: EnvironmentId, stream: Stream.Stream<unknown>) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
  );
  const settings = Atom.make<{ globalOrchestrator: GlobalOrchestratorConfig } | null>({
    globalOrchestrator: { ...DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG, ...config },
  });
  const atoms = createGlobalOrchestratorEnvironmentAtoms(runtime, {
    settingsValueAtom: () => settings,
  });
  const registry = AtomRegistry.make();
  // A header pill reading the counts is what keeps the overview mounted.
  const unmount = registry.subscribe(atoms.countsAtom(environmentId), () => {});
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unmount();
      registry.dispose();
    }),
  );
  const setConfig = (next: Partial<GlobalOrchestratorConfig>) =>
    registry.set(settings, {
      globalOrchestrator: { ...DEFAULT_GLOBAL_ORCHESTRATOR_CONFIG, ...config, ...next },
    });
  /** Resolves once the counts satisfy `predicate`, checking the current value first. */
  const countsWhere = (predicate: (counts: OverviewSnapshot["counts"] | null) => boolean) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const stop = registry.subscribe(
        atoms.countsAtom(environmentId),
        (counts) => {
          if (predicate(counts)) Deferred.doneUnsafe(reached, Exit.void);
        },
        { immediate: true },
      );
      yield* Deferred.await(reached).pipe(Effect.ensuring(Effect.sync(stop)));
    });
  return { atoms, registry, session, setConfig, countsWhere };
});

describe("global orchestrator overview", () => {
  it.effect("streams the overview only while the feature is on", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* makeSession();
        const harness = yield* makeHarness(server.session, { enabled: false });
        expect(harness.registry.get(harness.atoms.countsAtom(environmentId))).toBeNull();

        harness.setConfig({ enabled: true });
        yield* Deferred.await(server.subscribed);
        yield* Queue.offer(server.frames, snapshot(2));
        yield* harness.countsWhere((counts) => counts?.waiting_on_you === 2);
        // The header sums every machine it can see; a set with nothing on stays null.
        expect(
          harness.registry.get(harness.atoms.summedCountsAtom(`${environmentId} `))?.waiting_on_you,
        ).toBe(2);
        expect(harness.registry.get(harness.atoms.summedCountsAtom(""))).toBeNull();
        yield* Queue.offer(server.frames, snapshot(0));
        yield* harness.countsWhere((counts) => counts?.waiting_on_you === 0);

        expect(harness.registry.get(harness.atoms.threadRefAtom(environmentId))).toBeNull();
        harness.setConfig({ enabled: true, threadId: ThreadId.make("coordinator") });
        expect(harness.registry.get(harness.atoms.threadRefAtom(environmentId))).toEqual({
          environmentId,
          threadId: "coordinator",
        });

        harness.setConfig({ enabled: false });
        yield* Deferred.await(server.closed);
        expect(harness.registry.get(harness.atoms.countsAtom(environmentId))).toBeNull();
      }),
    ),
  );

  it.effect("subscribes again on the replacement session after a reconnect", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const first = yield* makeSession();
        const harness = yield* makeHarness(first.session, { enabled: true });
        yield* Deferred.await(first.subscribed);
        yield* Queue.offer(first.frames, snapshot(3));
        yield* harness.countsWhere((counts) => counts?.waiting_on_you === 3);

        const second = yield* makeSession();
        yield* SubscriptionRef.set(harness.session, Option.none());
        yield* Deferred.await(first.closed);
        // Until the new session's first frame, the last snapshot stays readable.
        expect(harness.registry.get(harness.atoms.countsAtom(environmentId))?.waiting_on_you).toBe(
          3,
        );
        yield* SubscriptionRef.set(harness.session, Option.some(second.session));
        yield* Deferred.await(second.subscribed);
        yield* Queue.offer(second.frames, snapshot(5));
        yield* harness.countsWhere((counts) => counts?.waiting_on_you === 5);
      }),
    ),
  );
});
