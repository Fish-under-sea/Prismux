import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2AppThread,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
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
} satisfies ModelSelection;
const providerInstanceId = modelSelection.instanceId;
const driver = ProviderDriverKind.make("codex");
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const makeThreadPayload = (input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly now: DateTime.Utc;
  readonly historyOrigin?: OrchestrationV2AppThread["historyOrigin"];
  readonly forkedFrom?: OrchestrationV2AppThread["forkedFrom"];
  readonly parentThreadId?: ThreadId | null;
  readonly rootThreadId?: ThreadId;
}): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id: input.id,
  projectId: input.projectId,
  title: input.title,
  providerInstanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: {
    parentThreadId: input.parentThreadId ?? null,
    relationshipToParent: input.parentThreadId ? "fork" : null,
    rootThreadId: input.rootThreadId ?? input.id,
  },
  forkedFrom: input.forkedFrom ?? null,
  ...(input.historyOrigin === undefined ? {} : { historyOrigin: input.historyOrigin }),
  createdAt: input.now,
  updatedAt: input.now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

it.effect(
  "纯 V1 导入线程（仅线程表标记 historyOrigin、条目无 run_id）的 Fork 窗口应完整保留继承历史",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
      const nowIso = DateTime.formatIso(now);
      const projectId = ProjectId.make("project:v1-fork-window");
      const sourceThreadId = ThreadId.make("thread:v1-fork-window:source");
      const forkThreadId = ThreadId.make("thread:v1-fork-window:fork");
      const emptyForkRunId = RunId.make("run:v1-fork-window:empty-boundary");
      const forkLocalRunId = RunId.make("run:v1-fork-window:fork-local");
      const sourceRootNodeId = NodeId.make("node:v1-fork-window:source-root");
      const forkRootNodeId = NodeId.make("node:v1-fork-window:fork-root");

      // 源线程在 threads 表中标记 historyOrigin = "v1_import"
      yield* store.apply({
        id: EventId.make("event:v1-fork-window:source-created"),
        type: "thread.created",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: makeThreadPayload({
          id: sourceThreadId,
          projectId,
          title: "V1 导入源线程",
          now,
          historyOrigin: "v1_import",
        }),
      });

      // 构造真实的 V1 导入历史条目：run_id IS NULL，且 turn_item 的 payload_json 本身不含 historyOrigin 字段
      const importedUserItemId = TurnItemId.make("item:v1-fork-window:v1-user");
      const importedAssistantItemId = TurnItemId.make("item:v1-fork-window:v1-assistant");
      for (const entry of [
        {
          id: importedUserItemId,
          ordinal: 1,
          type: "user_message" as const,
          payload: {
            id: importedUserItemId,
            threadId: sourceThreadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "user_message",
            messageId: MessageId.make("msg:v1-fork-window:v1-user"),
            text: "V1 历史提问",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
          },
        },
        {
          id: importedAssistantItemId,
          ordinal: 2,
          type: "assistant_message" as const,
          payload: {
            id: importedAssistantItemId,
            threadId: sourceThreadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: null,
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "assistant_message",
            messageId: MessageId.make("msg:v1-fork-window:v1-assistant"),
            text: "V1 历史回复",
            streaming: false,
          },
        },
      ]) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${entry.id}, ${sourceThreadId}, NULL, NULL, NULL, NULL, NULL,
            ${entry.ordinal}, ${entry.type}, 'completed', ${nowIso}, ${encodeJson(entry.payload)}
          )
        `;
      }

      // 源线程上存在一个无关联条目的空边界运行（模拟在纯 V1 历史之上触发的 Fork 边界）
      yield* store.apply({
        id: EventId.make("event:v1-fork-window:empty-run"),
        type: "run.created",
        threadId: sourceThreadId,
        runId: emptyForkRunId,
        occurredAt: now,
        payload: {
          id: emptyForkRunId,
          threadId: sourceThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          rootNodeId: sourceRootNodeId,
          userMessageId: MessageId.make("msg:v1-fork-window:empty-run"),
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      const forkCreatedAt = DateTime.add(now, { seconds: 5 });
      yield* store.apply({
        id: EventId.make("event:v1-fork-window:fork-created"),
        type: "thread.created",
        threadId: forkThreadId,
        occurredAt: forkCreatedAt,
        payload: makeThreadPayload({
          id: forkThreadId,
          projectId,
          title: "V1 Fork 子线程",
          now: forkCreatedAt,
          forkedFrom: { type: "run", threadId: sourceThreadId, runId: emptyForkRunId },
          parentThreadId: sourceThreadId,
          rootThreadId: sourceThreadId,
        }),
      });
      yield* store.apply({
        id: EventId.make("event:v1-fork-window:fork-run"),
        type: "run.created",
        threadId: forkThreadId,
        runId: forkLocalRunId,
        occurredAt: forkCreatedAt,
        payload: {
          id: forkLocalRunId,
          threadId: forkThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          rootNodeId: forkRootNodeId,
          userMessageId: MessageId.make("msg:v1-fork-window:fork-local-msg"),
          activeAttemptId: null,
          status: "completed",
          requestedAt: forkCreatedAt,
          startedAt: forkCreatedAt,
          completedAt: forkCreatedAt,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* store.apply({
        id: EventId.make("event:v1-fork-window:fork-local-item"),
        type: "turn-item.updated",
        threadId: forkThreadId,
        runId: forkLocalRunId,
        nodeId: forkRootNodeId,
        driver,
        occurredAt: forkCreatedAt,
        payload: {
          id: TurnItemId.make("item:v1-fork-window:fork-local-reply"),
          threadId: forkThreadId,
          runId: forkLocalRunId,
          nodeId: forkRootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: forkCreatedAt,
          completedAt: forkCreatedAt,
          updatedAt: forkCreatedAt,
          type: "assistant_message",
          messageId: MessageId.make("msg:v1-fork-window:fork-local-reply"),
          text: "Fork 后的新回复",
          streaming: false,
        },
      });

      const fullProjection = yield* store.getThreadProjection(forkThreadId);
      const windowedSnapshot = yield* store.getThreadSnapshotWindow(forkThreadId, { rowLimit: 5 });

      const summarize = (rows: ReadonlyArray<(typeof fullProjection.visibleTurnItems)[number]>) =>
        rows.map((row) => [
          row.visibility,
          row.sourceThreadId,
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.type,
        ]);

      const expected = [
        ["inherited", sourceThreadId, "V1 历史提问"],
        ["inherited", sourceThreadId, "V1 历史回复"],
        ["synthetic", sourceThreadId, "fork"],
        ["local", forkThreadId, "Fork 后的新回复"],
      ];
      expect(summarize(fullProjection.visibleTurnItems)).toEqual(expected);
      expect(summarize(windowedSnapshot.projection.visibleTurnItems)).toEqual(expected);

      // 非 v1_import 线程的无 run_id 条目不应被空边界错误继承
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_remove(payload_json, '$.historyOrigin')
        WHERE thread_id = ${sourceThreadId}
      `;
      const nonV1Window = yield* store.getThreadSnapshotWindow(forkThreadId, { rowLimit: 5 });
      expect(summarize(nonV1Window.projection.visibleTurnItems)).toEqual([
        ["synthetic", sourceThreadId, "fork"],
        ["local", forkThreadId, "Fork 后的新回复"],
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("orchestration-v2/storage 模块图不存在任何循环依赖（含 import type）", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const storageRoot = path.dirname(NodeURL.fileURLToPath(import.meta.url));

    const walkTsFiles = (dir: string): Effect.Effect<Array<string>, PlatformError.PlatformError> =>
      Effect.gen(function* () {
        const entries = yield* fs.readDirectory(dir);
        const results: Array<string> = [];
        for (const name of entries) {
          const fullPath = path.join(dir, name);
          const info = yield* fs.stat(fullPath);
          if (info.type === "Directory") {
            results.push(...(yield* walkTsFiles(fullPath)));
            continue;
          }
          if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")) {
            results.push(path.resolve(fullPath));
          }
        }
        return results;
      });

    const files = yield* walkTsFiles(storageRoot);
    const fileSet = new Set(files);
    const adjacency = new Map<string, Array<string>>();
    const fromClauseRe = /(?:^|[;\n])\s*(?:import|export)\s+[^;'"`]*?\s+from\s*["'](\.[^"']+)["']/g;

    for (const file of files) {
      const source = yield* fs.readFileString(file);
      const edges = new Set<string>();
      let match: RegExpExecArray | null;
      while ((match = fromClauseRe.exec(source)) !== null) {
        const resolved = path.resolve(path.dirname(file), match[1]!);
        if (fileSet.has(resolved)) edges.add(resolved);
      }
      adjacency.set(file, [...edges]);
    }

    // Tarjan 强连通分量检测，含全部静态 import/export（包括 import type）
    let index = 0;
    const stack: Array<string> = [];
    const onStack = new Set<string>();
    const indices = new Map<string, number>();
    const lowLink = new Map<string, number>();
    const cycles: Array<Array<string>> = [];

    const strongConnect = (node: string): void => {
      indices.set(node, index);
      lowLink.set(node, index);
      index += 1;
      stack.push(node);
      onStack.add(node);

      for (const neighbor of adjacency.get(node) ?? []) {
        if (!indices.has(neighbor)) {
          strongConnect(neighbor);
          lowLink.set(node, Math.min(lowLink.get(node)!, lowLink.get(neighbor)!));
        } else if (onStack.has(neighbor)) {
          lowLink.set(node, Math.min(lowLink.get(node)!, indices.get(neighbor)!));
        }
      }

      if (lowLink.get(node) === indices.get(node)) {
        const component: Array<string> = [];
        let member: string;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          component.push(member);
        } while (member !== node);

        if (component.length > 1 || (adjacency.get(node) ?? []).includes(node)) {
          cycles.push(
            component
              .map((file) => path.relative(storageRoot, file).replace(/\\/g, "/"))
              .toSorted(),
          );
        }
      }
    };

    for (const node of adjacency.keys()) {
      if (!indices.has(node)) strongConnect(node);
    }

    expect(cycles).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
