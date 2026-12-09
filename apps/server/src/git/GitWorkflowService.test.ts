import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
            }),
          ),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-ref-named-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("reads no HEAD path from a removed worktree without spawning Git", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-removed-wt-" });
      const removed = `${parent}/removed`;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      assert.strictEqual(yield* workflow.headPath(removed), null);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({})),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: (input) => Effect.die(`spawned Git in ${input.cwd}`),
            }),
          ),
        ),
      ),
    ),
  );

  it.effect(
    "mergeWorktreeBranch snapshots winning worktree changes and merges cleanly, while guarding dirty targets and aborting conflicts",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "pmx-arena-merge-" });
        const repoDir = `${parent}/repo`;
        const wtA = `${parent}/wt-a`;
        const wtB = `${parent}/wt-b`;
        yield* fileSystem.makeDirectory(repoDir, { recursive: true });

        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const runGit = (cwd: string, args: ReadonlyArray<string>) =>
          driver.execute({ operation: "test.arenaSetup", cwd, args });

        yield* runGit(repoDir, ["init", "-b", "main"]);
        yield* runGit(repoDir, ["config", "user.email", "arena@prismux.local"]);
        yield* runGit(repoDir, ["config", "user.name", "Arena Test"]);
        yield* fileSystem.writeFileString(`${repoDir}/hello.txt`, "base\n");
        yield* runGit(repoDir, ["add", "hello.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "initial"]);

        // Create two arena worktrees on distinct branches.
        yield* runGit(repoDir, ["worktree", "add", "-b", "prismux/arena-a", wtA, "main"]);
        yield* runGit(repoDir, ["worktree", "add", "-b", "prismux/arena-b", wtB, "main"]);

        // Competitor A writes an uncommitted file in wtA.
        yield* fileSystem.writeFileString(`${wtA}/winner.txt`, "from A\n");
        yield* fileSystem.writeFileString(`${wtA}/hello.txt`, "version A\n");

        // Guard 1: dirty primary checkout refuses merge.
        yield* fileSystem.writeFileString(`${repoDir}/dirty.txt`, "wip\n");
        const dirtyFailure = yield* workflow
          .mergeWorktreeBranch({
            cwd: repoDir,
            sourceWorktreePath: wtA,
            sourceBranch: "prismux/arena-a",
            targetBranch: "main",
          })
          .pipe(Effect.flip);
        assert.include(dirtyFailure.detail, "uncommitted changes");
        yield* fileSystem.remove(`${repoDir}/dirty.txt`);

        // Adopt Competitor A cleanly (auto-commits uncommitted changes in wtA).
        const merged = yield* workflow.mergeWorktreeBranch({
          cwd: repoDir,
          sourceWorktreePath: wtA,
          sourceBranch: "prismux/arena-a",
          targetBranch: "main",
        });
        assert.strictEqual(merged.targetBranch, "main");
        assert.strictEqual(merged.sourceBranch, "prismux/arena-a");
        assert.strictEqual(merged.autoCommittedSource, true);
        assert.strictEqual(merged.alreadyUpToDate, false);
        assert.strictEqual(yield* fileSystem.readFileString(`${repoDir}/winner.txt`), "from A\n");

        // Guard 2: conflicting merge from wtB fails and safely aborts leaving repoDir clean.
        yield* fileSystem.writeFileString(`${wtB}/hello.txt`, "conflicting B\n");
        const conflictFailure = yield* workflow
          .mergeWorktreeBranch({
            cwd: repoDir,
            sourceWorktreePath: wtB,
            sourceBranch: "prismux/arena-b",
            targetBranch: "main",
          })
          .pipe(Effect.flip);
        assert.include(conflictFailure.detail, "safely aborted");
        const statusAfterAbort = yield* runGit(repoDir, ["status", "--porcelain"]);
        assert.strictEqual(statusAfterAbort.stdout.trim(), "");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          GitWorkflowService.layer.pipe(
            Layer.provide(
              Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
                resolve: (input) =>
                  Effect.succeed({
                    kind: "git",
                    repository: { rootPath: input.cwd },
                  } as unknown as VcsDriverRegistry.VcsDriverHandle),
              }),
            ),
            Layer.provide(Layer.mock(GitManager.GitManager)({})),
            Layer.provideMerge(GitVcsDriver.layer),
            Layer.provideMerge(VcsProcess.layer),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "pmx-arena-merge-" }).pipe(
                Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              ),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
  );
});
