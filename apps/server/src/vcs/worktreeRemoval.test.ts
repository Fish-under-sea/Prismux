// @effect-diagnostics nodeBuiltinImport:off - Tests backdate mtimes and construct synthetic errno failures.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import { RemoveEmptyDirectoryError, removeEmptyDirectory } from "./removeEmptyDirectory.ts";
import {
  PRISMUX_TRASH_DIR_NAME,
  STALE_PRISMUX_TRASH_MAX_AGE_MS,
  extractErrnoCode,
  isTransientWindowsFsError,
  removeDirectoryWithRetry,
  removeLinkedWorktree,
  sweepStalePrismuxTrash,
} from "./worktreeRemoval.ts";

const FIXED_EPOCH_MS = 1_750_000_000_000;

const makeErrnoError = (code: string, message = code): NodeJS.ErrnoException => {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
};

const makePlatformErrnoError = (
  code: string,
  method: string,
  target: string,
): PlatformError.PlatformError =>
  PlatformError.systemError({
    _tag: code === "ENOENT" ? "NotFound" : code === "EBUSY" ? "Busy" : "PermissionDenied",
    module: "FileSystem",
    method,
    pathOrDescriptor: target,
    cause: makeErrnoError(code),
  });

describe("extractErrnoCode and transient Windows FS helpers", () => {
  it("extracts exact OS errno codes from raw errors and nested PlatformError causes", () => {
    assert.equal(extractErrnoCode(makeErrnoError("EXDEV")), "EXDEV");
    assert.equal(extractErrnoCode(makePlatformErrnoError("EPERM", "rename", "C:\\wt")), "EPERM");
    assert.equal(extractErrnoCode(makePlatformErrnoError("EBUSY", "remove", "C:\\wt")), "EBUSY");
    assert.equal(extractErrnoCode({ reason: { _tag: "NotFound" } }), "ENOENT");
    assert.isTrue(isTransientWindowsFsError(makeErrnoError("EPERM")));
    assert.isTrue(isTransientWindowsFsError(makeErrnoError("EBUSY")));
    assert.isTrue(isTransientWindowsFsError(makeErrnoError("EACCES")));
    assert.isTrue(isTransientWindowsFsError(makeErrnoError("ENOTEMPTY")));
    assert.isFalse(isTransientWindowsFsError(makeErrnoError("EXDEV")));
    assert.isFalse(isTransientWindowsFsError(makeErrnoError("ENOENT")));
  });
});

describe("removeEmptyDirectory", () => {
  it.effect("returns false on ENOTEMPTY and EEXIST without retrying", () =>
    Effect.gen(function* () {
      for (const code of ["ENOTEMPTY", "EEXIST"]) {
        let attempts = 0;
        const removed = yield* removeEmptyDirectory("/fake/dir", async () => {
          attempts += 1;
          throw makeErrnoError(code);
        });
        assert.isFalse(removed);
        assert.equal(attempts, 1);
      }
    }),
  );

  it.effect("returns true when the directory is already gone (ENOENT)", () =>
    Effect.gen(function* () {
      const removed = yield* removeEmptyDirectory("/fake/missing", async () => {
        throw makeErrnoError("ENOENT");
      });
      assert.isTrue(removed);
    }),
  );

  it.live("retries transient EBUSY/EPERM errors and succeeds once cleared", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const removed = yield* removeEmptyDirectory("/fake/locked", async () => {
        attempts += 1;
        if (attempts === 1) throw makeErrnoError("EBUSY");
        if (attempts === 2) throw makeErrnoError("EPERM");
      });
      assert.isTrue(removed);
      assert.equal(attempts, 3);
    }),
  );

  it.effect("fails immediately on non-transient EACCES without retrying", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const error = yield* removeEmptyDirectory("/fake/denied", async () => {
        attempts += 1;
        throw makeErrnoError("EACCES");
      }).pipe(Effect.flip);
      assert.instanceOf(error, RemoveEmptyDirectoryError);
      assert.equal(attempts, 1);
    }),
  );
});

describe("removeDirectoryWithRetry", () => {
  it.live("retries transient Windows locks and succeeds on ENOENT", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      let attempts = 0;
      const mockFs = {
        ...realFs,
        remove: (target: string) =>
          Effect.suspend(() => {
            attempts += 1;
            if (attempts === 1) {
              return Effect.fail(makePlatformErrnoError("EBUSY", "remove", target));
            }
            if (attempts === 2) {
              return Effect.fail(makePlatformErrnoError("EPERM", "remove", target));
            }
            return Effect.fail(makePlatformErrnoError("ENOENT", "remove", target));
          }),
      } satisfies FileSystem.FileSystem;

      const exit = yield* removeDirectoryWithRetry(mockFs, "/fake/wt", {
        delaysMs: [0, 5, 10],
      }).pipe(Effect.exit);
      assert.isTrue(Exit.isSuccess(exit));
      assert.equal(attempts, 3);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("removeLinkedWorktree Windows resilience", () => {
  it.live(
    "breaks immediately on EXDEV rename and retries transient EPERM on direct remove fallback",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* realFs.makeTempDirectoryScoped({ prefix: "prismux-wt-retry-" });
        const commonDir = path.join(root, "repo", ".git");
        const adminDir = path.join(commonDir, "worktrees", "wt1");
        const worktreePath = path.join(root, "wt1");
        const gitFile = path.join(worktreePath, ".git");
        yield* realFs.makeDirectory(adminDir, { recursive: true });
        yield* realFs.makeDirectory(worktreePath, { recursive: true });
        yield* realFs.writeFileString(gitFile, `gitdir: ${adminDir}\n`);
        yield* realFs.writeFileString(path.join(adminDir, "gitdir"), `${gitFile}\n`);

        let renameCalls = 0;
        let removeCalls = 0;
        const wrappedFs: FileSystem.FileSystem = {
          ...realFs,
          rename: (from, to) => {
            if (from === worktreePath) {
              renameCalls += 1;
              return Effect.fail(makePlatformErrnoError("EXDEV", "rename", from));
            }
            return realFs.rename(from, to);
          },
          remove: (target, options) => {
            if (target === worktreePath) {
              removeCalls += 1;
              if (removeCalls < 3) {
                return Effect.fail(makePlatformErrnoError("EPERM", "remove", target));
              }
            }
            return realFs.remove(target, options);
          },
        };

        const execute = (input: { readonly args: ReadonlyArray<string> }) => {
          if (input.args.includes("--absolute-git-dir")) {
            return Effect.succeed({
              exitCode: 0 as never,
              stdout: `${adminDir}\n`,
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          if (input.args.includes("--git-common-dir")) {
            return Effect.succeed({
              exitCode: 0 as never,
              stdout: `${commonDir}\n`,
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          return Effect.succeed({
            exitCode: 0 as never,
            stdout: "",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        };

        const runArgs: Array<ReadonlyArray<string>> = [];
        const result = yield* removeLinkedWorktree({
          operation: "test.removeLinkedWorktree",
          cwd: path.join(root, "repo"),
          worktreePath,
          force: true,
          execute,
          run: (args) =>
            Effect.sync(() => {
              runArgs.push(args);
              return "ok";
            }),
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
        );

        assert.equal(result, "ok");
        // EXDEV broke out immediately without wasting 5 rename attempts.
        assert.equal(renameCalls, 1);
        // Fallback remove retried transient EPERM twice and succeeded on attempt 3.
        assert.equal(removeCalls, 3);
        assert.isFalse(yield* realFs.exists(worktreePath));
        assert.equal(runArgs.length, 1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("sweepStalePrismuxTrash", () => {
  it.effect(
    "removes stale trash entries, preserves recently staged ones even with old dir mtime, and removes empty root",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const commonDir = yield* fs.makeTempDirectoryScoped({ prefix: "prismux-trash-sweep-" });
        const trashRoot = path.join(commonDir, PRISMUX_TRASH_DIR_NAME);
        yield* fs.makeDirectory(trashRoot, { recursive: true });

        const nowMs = FIXED_EPOCH_MS;
        yield* TestClock.setTime(nowMs);

        const stalePrefixed = path.join(
          trashRoot,
          `${(nowMs - STALE_PRISMUX_TRASH_MAX_AGE_MS - 60_000).toString(36)}-abc-oldwt`,
        );
        const freshPrefixed = path.join(trashRoot, `${(nowMs - 5_000).toString(36)}-def-freshwt`);
        const staleUnprefixed = path.join(trashRoot, "legacy-leftover");

        yield* fs.makeDirectory(stalePrefixed, { recursive: true });
        yield* fs.makeDirectory(freshPrefixed, { recursive: true });
        yield* fs.makeDirectory(staleUnprefixed, { recursive: true });
        yield* fs.writeFileString(path.join(stalePrefixed, "a.txt"), "stale");
        yield* fs.writeFileString(path.join(freshPrefixed, "b.txt"), "fresh");
        yield* fs.writeFileString(path.join(staleUnprefixed, "c.txt"), "legacy");

        // Backdate mtimes of both freshPrefixed (simulating directory rename keeping old mtime)
        // and staleUnprefixed (simulating old manual/legacy directory).
        const twoDaysAgoSec = Math.floor((nowMs - 2 * 24 * 60 * 60 * 1000) / 1000);
        yield* Effect.promise(() => NodeFSP.utimes(freshPrefixed, twoDaysAgoSec, twoDaysAgoSec));
        yield* Effect.promise(() => NodeFSP.utimes(staleUnprefixed, twoDaysAgoSec, twoDaysAgoSec));

        yield* sweepStalePrismuxTrash(commonDir);

        assert.isFalse(yield* fs.exists(stalePrefixed));
        assert.isFalse(yield* fs.exists(staleUnprefixed));
        assert.isTrue(yield* fs.exists(freshPrefixed));
        assert.isTrue(yield* fs.exists(trashRoot));

        // Advance time past 10 minutes and sweep again; now freshPrefixed and trashRoot are cleaned.
        yield* TestClock.setTime(nowMs + STALE_PRISMUX_TRASH_MAX_AGE_MS + 10_000);
        yield* sweepStalePrismuxTrash(commonDir);

        assert.isFalse(yield* fs.exists(freshPrefixed));
        assert.isFalse(yield* fs.exists(trashRoot));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("pruneWorktrees opportunistically sweeps stale prismux-trash entries", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* TestClock.setTime(FIXED_EPOCH_MS);
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "prismux-prune-trash-" });
      const driver = yield* makeGitVcsDriverCore();
      yield* driver.initRepo({ cwd });

      const trashRoot = path.join(cwd, ".git", PRISMUX_TRASH_DIR_NAME);
      const staleEntry = NodePath.join(
        trashRoot,
        `${((yield* Clock.currentTimeMillis) - STALE_PRISMUX_TRASH_MAX_AGE_MS - 30_000).toString(36)}-123-abandoned`,
      );
      yield* fs.makeDirectory(staleEntry, { recursive: true });
      yield* fs.writeFileString(path.join(staleEntry, "file.txt"), "old");

      yield* driver.pruneWorktrees({ cwd });

      assert.isFalse(yield* fs.exists(staleEntry));
      assert.isFalse(yield* fs.exists(trashRoot));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "prismux-prune-trash-cfg-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});
