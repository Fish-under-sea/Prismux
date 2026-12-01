import type { ProviderInstanceId, ThreadId } from "@prismux/core-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export interface DeleteNativeSessionInput {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly nativeSessionId: string;
  readonly cwd?: string;
}

export class NativeSessionCleanupService extends Context.Reference<{
  readonly deleteNativeSession: (input: DeleteNativeSessionInput) => Effect.Effect<void>;
}>("prismux/orchestration-v2/NativeSessionCleanupService", {
  defaultValue: () => ({
    deleteNativeSession: () => Effect.void,
  }),
}) {}

export const layer = Layer.effect(
  NativeSessionCleanupService,
  Effect.gen(function* () {
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectService = yield* ProjectService.ProjectService;

    const resolveCwd = Effect.fn("NativeSessionCleanupService.resolveCwd")(function* (
      input: DeleteNativeSessionInput,
    ) {
      const explicitCwd = input.cwd?.trim();
      if (explicitCwd && explicitCwd.length > 0) return explicitCwd;
      const projection = yield* projectionStore
        .getThreadRecords(input.threadId, [])
        .pipe(Effect.option);
      if (Option.isSome(projection)) {
        const worktree = projection.value.thread.worktreePath?.trim();
        if (worktree && worktree.length > 0) return worktree;
        const project = yield* projectService
          .getById(projection.value.thread.projectId, { includeDeleted: true })
          .pipe(Effect.option);
        if (Option.isSome(project) && Option.isSome(project.value)) {
          const root = project.value.value.workspaceRoot.trim();
          if (root.length > 0) return root;
        }
      }
      return process.cwd();
    });

    return {
      deleteNativeSession: Effect.fn("NativeSessionCleanupService.deleteNativeSession")(function* (
        input: DeleteNativeSessionInput,
      ) {
        const nativeSessionId = input.nativeSessionId.trim();
        if (nativeSessionId.length === 0) return;

        const instance = yield* providerInstances
          .getInstance(input.providerInstanceId)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (instance === undefined) return;
        const cwd = yield* resolveCwd(input);

        const onCleanupFailure = (cause: unknown) =>
          Effect.logWarning("orchestration-v2.native-session-delete-failed", {
            threadId: input.threadId,
            providerInstanceId: input.providerInstanceId,
            driver: instance.driverKind,
            nativeSessionId,
            cause,
          });

        // Best-effort: never block or fail Prismux thread deletion if an upstream session is
        // already missing, offline, or does not support deletion.
        if (instance.deleteNativeSession !== undefined) {
          yield* instance
            .deleteNativeSession({ cwd, sessionId: nativeSessionId })
            .pipe(Effect.timeout("15 seconds"), Effect.catchCause(onCleanupFailure));
        } else if (instance.acpSessionManagement !== undefined) {
          yield* instance.acpSessionManagement
            .deleteSession({ cwd, sessionId: nativeSessionId })
            .pipe(Effect.timeout("15 seconds"), Effect.catchCause(onCleanupFailure));
        }
      }),
    };
  }),
);
