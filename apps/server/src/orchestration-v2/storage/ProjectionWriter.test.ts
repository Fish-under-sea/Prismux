import { it, expect, vi } from "@effect/vitest";
import {
  EventId,
  ThreadId,
  ProjectId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderInstanceId,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectionStore from "../ProjectionStore.ts";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  SqlitePersistence.layerMemory,
);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};
const providerInstanceId = modelSelection.instanceId;
const driver = ProviderDriverKind.make("codex");
it.effect("线程创建不追加触碰，提供方关联只写一次并使用事件时间", () =>
  Effect.gen(function* () {
    const suffix = "touch";
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make(suffix);
    const now = yield* DateTime.now;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TEMP TABLE updates (stamp TEXT)`;
    yield* sql`CREATE TEMP TRIGGER count_updates AFTER UPDATE ON orchestration_v2_projection_threads BEGIN INSERT INTO updates VALUES (new.updated_at); END`;
    const parse = vi.spyOn(JSON, "parse");
    try {
      yield* projectionStore.apply({
        id: EventId.make(`event:${suffix}:thread-created`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make(`project:${suffix}`),
          title: "Rolled-back recovery candidate",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      expect
        .soft(parse.mock.calls.filter(([s]) => s.includes("Rolled-back recovery candidate")))
        .toHaveLength(0);
    } finally {
      parse.mockRestore();
    }
    expect(yield* sql`SELECT * FROM updates`).toHaveLength(0);
    const id = ProviderThreadId.make(suffix);
    const occurredAt = DateTime.add(now, { seconds: 10 });
    const event = {
      id: EventId.make(`event:delivery-identities:${suffix}`),
      type: "provider-thread.updated",
      threadId,
      occurredAt,
      payload: {
        id,
        appThreadId: threadId,
        driver,
        providerInstanceId,
        providerSessionId: null,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        status: "active",
        firstRunOrdinal: 1,
        createdAt: now,
        updatedAt: now,
      },
    } as const;
    yield* projectionStore.apply(event);
    expect(yield* sql`SELECT * FROM updates`).toEqual([{ stamp: DateTime.formatIso(occurredAt) }]);
    expect((yield* projectionStore.getThread(threadId)).activeProviderThreadId).toBe(id);
    const batch: ProjectionStore.ProviderBatchProjection = {
      nodeReads: new Map(),
      threadTouches: new Map(),
    };
    const applyInBatch = (change: Parameters<typeof projectionStore.apply>[0]) =>
      projectionStore
        .apply(change)
        .pipe(Effect.provideService(ProjectionStore.ProviderBatchProjectionState, batch));
    const later = DateTime.add(occurredAt, { seconds: 5 });
    yield* applyInBatch({
      ...event,
      occurredAt: later,
      payload: {
        ...event.payload,
        id: ProviderThreadId.make("queued"),
        status: "not_loaded",
        firstRunOrdinal: null,
      },
    });
    expect(batch.threadTouches.get(threadId)).toBe(DateTime.formatIso(later));
    expect((yield* projectionStore.getThread(threadId)).activeProviderThreadId).toBe(id);
    yield* applyInBatch({ ...event, occurredAt: later });
    expect(batch.threadTouches.size).toBe(0);
    expect(yield* sql`SELECT * FROM updates`).toEqual([
      { stamp: DateTime.formatIso(occurredAt) },
      { stamp: DateTime.formatIso(later) },
    ]);
    const other = ThreadId.make("other");
    yield* applyInBatch({ ...event, threadId: other });
    expect(batch.threadTouches.get(other)).toBe(DateTime.formatIso(occurredAt));
    expect(DateTime.formatIso((yield* projectionStore.getThread(threadId)).updatedAt)).toBe(
      DateTime.formatIso(now),
    );
  }).pipe(Effect.provide(layerTest)),
);
