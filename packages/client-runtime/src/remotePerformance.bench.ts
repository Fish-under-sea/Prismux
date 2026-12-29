import {
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
} from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, test } from "vite-plus/test";

import { issueRemoteWebSocketTicket } from "./authorization/remote.ts";
import { PrimaryConnectionTarget } from "./connection/model.ts";
import { fetchRemoteEnvironmentDescriptor } from "./environment/descriptor.ts";
import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "./platform/orchestrationCache.js";
import { decodeStoredThreadSnapshot } from "./platform/threadCacheEncoding.js";
import type { RemoteEnvironmentRequestError } from "./rpc/http.ts";
import { fetchEnvironmentBoundedThreadSnapshot } from "./state/boundedThreadSnapshotHttp.ts";
import { applyOrchestrationV2ProjectionEvent } from "./state/orchestrationV2Projection.ts";
import { v2MessageRow, v2Projection, v2Now } from "./state/orchestrationV2TestFixtures.js";

const timestamp = "2026-09-01T00:00:00.000Z";
const runOptions = { warmupTime: 1_000, time: 1_500 };
const thread: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  messages: Array.from({ length: 100 }, (_, index) => ({
    id: MessageId.make(`message-${index}`),
    threadId: v2Projection.thread.id,
    runId: null,
    nodeId: null,
    role: "assistant",
    text: "Message text. ".repeat(40),
    attachments: [],
    streaming: false,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: v2Now,
    updatedAt: v2Now,
  })),
};
const target = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("remote-1"),
  label: "Remote",
  httpBaseUrl: "https://remote.example.test",
  wsBaseUrl: "wss://remote.example.test/ws",
});
const responses = {
  "/.well-known/prismux/environment": {
    environmentId: target.environmentId,
    label: target.label,
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true },
  },
  "/api/auth/websocket-ticket": { ticket: "test-ticket", expiresAt: timestamp },
  "/api/orchestration/threads/thread-v2/bounded": {
    snapshotSequence: 1,
    projection: thread,
    historyCursor: null,
    hasMoreHistory: false,
    latestLocalTurnOrdinal: null,
  },
};
const httpClient = HttpClient.make((request) =>
  Effect.sync(() => {
    const path = new URL(request.url).pathname as keyof typeof responses;
    return HttpClientResponse.fromWeb(request, Response.json(responses[path]));
  }),
);
const requests: Record<
  string,
  Effect.Effect<unknown, RemoteEnvironmentRequestError, HttpClient.HttpClient>
> = {
  "read remote connection descriptor": fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: target.httpBaseUrl,
  }),
  "issue remote WebSocket ticket": issueRemoteWebSocketTicket({
    httpBaseUrl: target.httpBaseUrl,
    bearerToken: "test-token",
  }),
  "load remote snapshot with 100 messages": fetchEnvironmentBoundedThreadSnapshot({
    prepared: {
      environmentId: target.environmentId,
      label: target.label,
      httpBaseUrl: target.httpBaseUrl,
      socketUrl: target.wsBaseUrl,
      httpAuthorization: null,
      target,
    },
    threadId: thread.thread.id,
    signer: Option.none(),
  }),
};

describe("remote HTTP processing with an in-memory transport", () => {
  for (const [name, request] of Object.entries(requests)) {
    test(name, async ({ bench }) => {
      await bench(name, async () => {
        await Effect.runPromise(
          request.pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
        );
      }).run(runOptions);
    });
  }
});

// 总耗时包括让出主线程后的等待，最长连续片段才反映本次解码对输入的阻塞。
describe("会话缓存解码", () => {
  const rows = Array.from({ length: 2_900 }, (_, position) => ({
    ...v2MessageRow(`i-${position}`, position),
    position,
  }));
  const schema = Schema.fromJsonString(StoredOrchestrationThreadSnapshot);
  const raw = Schema.encodeSync(schema)({
    schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
    environmentId: target.environmentId,
    threadId: thread.thread.id,
    snapshot: {
      snapshotSequence: 7,
      projection: {
        ...v2Projection,
        visibleTurnItems: rows,
        turnItems: rows.map((row) => row.item),
      },
    },
  });
  const decodeWhole = Schema.decodeUnknownEffect(schema);
  for (const mode of ["整份", "分批"]) {
    test(mode, async ({ bench }) => {
      const peaks: number[] = [];
      const result = await bench(mode, async () => {
        let start = performance.now();
        let longest = 0;
        const pause = Effect.callback<void>((resume) => {
          longest = Math.max(longest, performance.now() - start);
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = () => {
            port1.close();
            port2.close();
            start = performance.now();
            resume(Effect.void);
          };
          port2.postMessage(null);
        });
        await Effect.runPromise(
          mode === "整份" ? decodeWhole(raw) : decodeStoredThreadSnapshot(raw, pause),
        );
        peaks.push(Math.max(longest, performance.now() - start));
      }).run({ warmupIterations: 2, warmupTime: 0, iterations: 11, time: 0 });
      const samples = peaks.slice(-result.latency.samplesCount).sort((a, b) => a - b);
      await Effect.runPromise(
        Effect.logInfo(mode, {
          字符数: raw.length,
          样本数: samples.length,
          最长连续片段中位数毫秒: samples[Math.floor(samples.length / 2)],
          总耗时中位数毫秒: result.latency.p50,
        }),
      );
    });
  }
});

const delta: Extract<OrchestrationV2DomainEvent, { type: "message.updated" }> = {
  id: EventId.make("delta"),
  type: "message.updated",
  threadId: thread.thread.id,
  occurredAt: v2Now,
  payload: { ...thread.messages[99]!, text: " next", streaming: true },
};

describe("remote message replay", () => {
  for (const count of [100, 1_000]) {
    const loaded = {
      ...thread,
      messages: Array.from({ length: count }, (_, index) => ({
        ...thread.messages[0]!,
        id: MessageId.make(`message-${index}`),
      })),
    };
    const event = {
      ...delta,
      payload: { ...delta.payload, id: loaded.messages.at(-1)!.id },
    };
    const name = `apply 200 message updates to ${count} loaded messages`;
    test(name, async ({ bench }) => {
      await bench(name, () => {
        let current: OrchestrationV2ThreadProjection = loaded;
        for (let index = 0; index < 200; index += 1) {
          current =
            applyOrchestrationV2ProjectionEvent(current, {
              ...event,
              payload: { ...event.payload, text: ` next ${index}` },
            }) ?? current;
        }
      }).run(runOptions);
    });
  }
});
