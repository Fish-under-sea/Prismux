import * as NodeSqliteClient from "@prismux/core-shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@prismux/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@prismux/provider-core/server/ProviderEventLoggers";
import { ClaudeAgentSdkQueryRunner } from "../orchestration-v2/Adapters/ClaudeQueryRunner.ts";
import { CodexAppServerClientFactory } from "../orchestration-v2/Adapters/CodexClientFactory.ts";
import type * as PortScanner from "../preview/PortScanner.ts";

export type ProviderOrchestrationAdapterInfrastructure =
  | ClaudeAgentSdkQueryRunner
  | CodexAppServerClientFactory
  | IdAllocator.IdAllocatorV2;

const layerLazyQueryRunner: Layer.Layer<
  ClaudeAgentSdkQueryRunner,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | Path.Path
  | PortScanner.PortDiscovery
  | ProviderEventLoggers.ProviderEventLoggers
> = Layer.effect(
  ClaudeAgentSdkQueryRunner,
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const capturedContext = yield* Effect.context<
      | ChildProcessSpawner.ChildProcessSpawner
      | SecureRandom.SecureRandom
      | Path.Path
      | PortScanner.PortDiscovery
      | ProviderEventLoggers.ProviderEventLoggers
    >();

    const loadRunner = yield* Effect.cached(
      Effect.promise(() => import("../orchestration-v2/Adapters/ClaudeAdapterV2.ts")).pipe(
        Effect.flatMap((mod) => mod.makeQueryRunner.pipe(Effect.provide(capturedContext))),
      ),
    );

    return ClaudeAgentSdkQueryRunner.of({
      allocateSessionId: random.uuidV4(),
      open: Effect.fn("ClaudeAgentSdkQueryRunner.open")(function* (input) {
        return yield* (yield* loadRunner).open(input);
      }),
      forkSession: Effect.fn("ClaudeAgentSdkQueryRunner.forkSession")(function* (input) {
        return yield* (yield* loadRunner).forkSession(input);
      }),
      subagentLaunchToolUseId: Effect.fn("ClaudeAgentSdkQueryRunner.subagentLaunchToolUseId")(
        function* (input) {
          return yield* (yield* loadRunner).subagentLaunchToolUseId(input);
        },
      ),
      subagentModel: Effect.fn("ClaudeAgentSdkQueryRunner.subagentModel")(function* (input) {
        return yield* (yield* loadRunner).subagentModel(input);
      }),
      assertComplete: loadRunner.pipe(Effect.flatMap((runner) => runner.assertComplete)),
    });
  }),
);

const layerLazyAppServerClientFactory: Layer.Layer<
  CodexAppServerClientFactory,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | PortScanner.PortDiscovery
  | ProviderEventLoggers.ProviderEventLoggers
> = Layer.effect(
  CodexAppServerClientFactory,
  Effect.gen(function* () {
    const capturedContext = yield* Effect.context<
      | ChildProcessSpawner.ChildProcessSpawner
      | PortScanner.PortDiscovery
      | ProviderEventLoggers.ProviderEventLoggers
    >();

    const loadFactory = yield* Effect.cached(
      Effect.promise(() => import("../orchestration-v2/Adapters/CodexAdapterV2.ts")).pipe(
        Effect.flatMap((mod) =>
          mod.makeAppServerClientFactory.pipe(Effect.provide(capturedContext)),
        ),
      ),
    );

    return CodexAppServerClientFactory.of({
      open: Effect.fn("CodexAppServerClientFactory.open")(function* (input) {
        return yield* (yield* loadFactory).open(input);
      }),
    });
  }),
);

// Subagent threads created before short ids keep their stored id when an adapter resumes them.
export const layerIdAllocator = Layer.unwrap(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly threadId: string }>`
      SELECT thread_id AS "threadId" FROM orchestration_v2_projection_threads
      WHERE thread_id LIKE 'thread:provider:%'
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catch((cause) =>
        Effect.logWarning("orchestration-v2.legacy-subagent-thread-ids-unavailable", {
          cause,
        }).pipe(Effect.as([])),
      ),
    );
    return IdAllocator.layerWithLegacySubagentThreads(new Set(rows.map((row) => row.threadId)));
  }),
);

/** Reuse the continuation worker's exact layer reference so memoization shares one queue. */
export const layer = Layer.mergeAll(
  layerLazyQueryRunner,
  layerLazyAppServerClientFactory,
  layerIdAllocator,
  ProviderContinuationRequests.layer,
);
