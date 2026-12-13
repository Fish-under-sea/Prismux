import { CommandId, primaryWorkspaceId } from "@prismux/core-contracts";
import { randomUuidV4 } from "@prismux/provider-core/server/randomUuid";
import * as KeyedLock from "@prismux/core-shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { forkParked } from "../serverActivation.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceService from "../workspace/WorkspaceService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const makeReconcile = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const git = yield* GitWorkflowService.GitWorkflowService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const fs = yield* FileSystem.FileSystem;
  const workspaceServiceOpt = yield* Effect.serviceOption(WorkspaceService.WorkspaceService);
  return Effect.fn("WorktreeBranchSync.reconcile")(function* (input: {
    readonly cwd: string;
    readonly refName: string | null;
  }) {
    if (input.refName === null) return;
    if (Option.isSome(workspaceServiceOpt)) {
      const current = yield* git.currentBranch(input.cwd).pipe(Effect.orElseSucceed(() => null));
      if (current === input.refName) {
        yield* workspaceServiceOpt.value
          .syncBranchByWorktreePath({
            worktreePath: input.cwd,
            branch: input.refName,
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }
    }
    const paths = yield* projections.getThreadWorktreePaths({ includeArchived: true });
    const matchingPaths = new Set<string>();
    for (const worktreePath of new Set(paths.map((thread) => thread.worktreePath))) {
      const realPath =
        worktreePath === input.cwd
          ? worktreePath
          : yield* fs.realPath(worktreePath).pipe(Effect.orElseSucceed(() => null));
      if (realPath === input.cwd) matchingPaths.add(worktreePath);
    }
    const matchingThreads = new Map(
      paths
        .filter((thread) => matchingPaths.has(thread.worktreePath))
        .map((thread) => [thread.threadId, thread.worktreePath]),
    );
    if (matchingThreads.size === 0) return;
    const snapshot = yield* threads.getShellSnapshot({ threadIds: [...matchingThreads.keys()] });
    const sharing = [...snapshot.threads, ...snapshot.archivedThreads].filter(
      (thread) =>
        thread.worktreePath === matchingThreads.get(thread.id) && thread.branch !== input.refName,
    );
    if (sharing.length === 0) return;
    // Status events may queue behind a generated rename or another checkout.
    if ((yield* git.currentBranch(input.cwd)) !== input.refName) return;
    for (const thread of sharing) {
      yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(yield* randomUuidV4),
          threadId: thread.id,
          branch: input.refName,
          expectedBranch: thread.branch,
          expectedWorktreePath: thread.worktreePath,
        })
        .pipe(
          Effect.catchTags({
            OrchestratorDispatchError: (cause) =>
              Effect.logWarning("Worktree branch update was rejected", {
                threadId: thread.id,
                cause,
              }),
          }),
        );
    }
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const reconcile = yield* makeReconcile;
    const workspaceServiceOpt = yield* Effect.serviceOption(WorkspaceService.WorkspaceService);
    const orchestratorOpt = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
    // Each update waits on its thread's lock, so a busy thread delays only its own worktree.
    const worktrees = yield* KeyedLock.makeRunner<string>();
    yield* forkParked(
      Stream.runForEach(broadcaster.streamBranchChanges, (input) =>
        worktrees.run(
          input.cwd,
          reconcile(input).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to reconcile worktree branch", { cwd: input.cwd, cause }),
            ),
          ),
        ),
      ),
    );

    // 主工作区项目收尾自动归位：当普通项目主工作区下最后一个活跃会话被归档或删除时，
    // 若仓库处于非默认分支且工作树完全干净，后台静默安全切回默认分支（脏工作树绝不强切）。
    if (Option.isSome(orchestratorOpt) && Option.isSome(workspaceServiceOpt)) {
      const orchestrator = orchestratorOpt.value;
      const workspaceService = workspaceServiceOpt.value;
      const primaryResetLock = yield* KeyedLock.makeRunner<string>();
      yield* forkParked(
        Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
          if (event.type !== "thread.archived" && event.type !== "thread.deleted") {
            return Effect.void;
          }
          const thread = event.payload;
          const expectedPrimaryId = primaryWorkspaceId(thread.projectId);
          const belongsToPrimary =
            thread.worktreePath === null &&
            (thread.workspaceId === null ||
              thread.workspaceId === undefined ||
              thread.workspaceId === expectedPrimaryId);
          if (!belongsToPrimary) {
            return Effect.void;
          }
          return primaryResetLock
            .run(
              String(expectedPrimaryId),
              workspaceService
                .resetPrimaryBranchToDefault({
                  workspaceId: expectedPrimaryId,
                  requireNoActiveThreads: true,
                })
                .pipe(
                  Effect.tap((result) =>
                    result.status === "switched"
                      ? Effect.logInfo("Auto-switched primary workspace back to default branch", {
                          projectId: thread.projectId,
                          workspaceId: expectedPrimaryId,
                          previousBranch: result.previousBranch,
                          branch: result.branch,
                        })
                      : Effect.void,
                  ),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to auto-reset primary workspace branch", {
                      projectId: thread.projectId,
                      workspaceId: expectedPrimaryId,
                      cause,
                    }),
                  ),
                ),
            )
            .pipe(Effect.ignoreCause({ log: true }));
        }),
      );
    }
  }),
);
