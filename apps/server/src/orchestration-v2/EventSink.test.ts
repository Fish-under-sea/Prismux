import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2StoredEvent,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provide(Sqlite.layerMemory),
);

it.effect("交错批次只进入匹配线程和类型的订阅，并保留全局顺序", () =>
  Effect.gen(function* () {
    const hub = EventSink.makeLiveEventHub();
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("selected");
    const other = ThreadId.make("other");
    const eventType = "thread.visit-recorded";
    const visit = (sequence: number, id: ThreadId): OrchestrationV2StoredEvent => ({
      sequence,
      commandId: null,
      event: {
        id: EventId.make(`visit-${sequence}`),
        type: eventType,
        threadId: id,
        occurredAt: now,
        payload: { lastVisitedAt: now },
      },
    });
    const events = [
      visit(1, threadId),
      visit(2, other),
      {
        sequence: 3,
        commandId: null,
        event: {
          id: EventId.make("cancelled"),
          type: "run.background-work-cancelled",
          threadId,
          occurredAt: now,
          payload: { runId: RunId.make("run"), restartCancelledBackgroundWork: [] },
        },
      },
      visit(4, threadId),
    ] satisfies OrchestrationV2StoredEvent[];

    const global = yield* hub.subscribe();
    const byThread = yield* hub.subscribe({ threadId });
    const byType = yield* hub.subscribe({ eventType });
    const exact = yield* hub.subscribe({ threadId, eventType });
    const idle = yield* hub.subscribe({ threadId: ThreadId.make("idle") });
    yield* hub.publish(events);
    const sequences = (sub: PubSub.Subscription<OrchestrationV2StoredEvent>) =>
      PubSub.takeUpTo(sub, Infinity).pipe(
        Effect.map((batch) => batch.map((event) => event.sequence)),
      );
    assert.deepEqual(yield* sequences(global), [1, 2, 3, 4]);
    assert.deepEqual(yield* sequences(byThread), [1, 3, 4]);
    assert.deepEqual(yield* sequences(byType), [1, 2, 4]);
    assert.deepEqual(yield* sequences(exact), [1, 4]);
    assert.deepEqual(yield* sequences(idle), []);
  }),
);

it.effect("同一线程的并发订阅共享通道，最后一个订阅关闭后释放通道", () =>
  Effect.gen(function* () {
    const hub = EventSink.makeLiveEventHub();
    const threadId = ThreadId.make("shared");
    const subscribe = hub.subscribe({ threadId });
    const closed = yield* Effect.scoped(
      Effect.gen(function* () {
        const [first, second] = yield* Effect.all([subscribe, subscribe], {
          concurrency: "unbounded",
        });
        assert.equal(first.pubsub, second.pubsub);
        yield* Effect.scoped(subscribe);
        assert.equal((yield* subscribe).pubsub, first.pubsub);
        return first;
      }),
    );
    assert.notEqual((yield* subscribe).pubsub, closed.pubsub);
  }),
);

it.effect.each([true, false])("回放尚未确认时提交的实时事件只接收一次（bounded=%s）", (bounded) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("selected");
    const other = ThreadId.make("other");
    const eventType = "provider-session.detached";
    const detach = (id: string, thread: ThreadId) =>
      ({
        id: EventId.make(id),
        type: eventType,
        threadId: thread,
        occurredAt: now,
        payload: { providerSessionId: ProviderSessionId.make(id), detachedAt: now },
      }) as const;
    yield* sink.write({ events: [detach("history", threadId)] });
    const pull = yield* Stream.toPull(
      sink.stream({ threadId, eventType, bounded }).pipe(Stream.rechunk(1)),
    );
    assert.equal((yield* pull)[0].event.id, "history");
    yield* sink.write({
      events: [detach("first", threadId), detach("unrelated", other), detach("last", threadId)],
    });
    assert.equal((yield* pull)[0].event.id, "first");
    assert.equal((yield* pull)[0].event.id, "last");
  }).pipe(Effect.provide(layer)),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);
