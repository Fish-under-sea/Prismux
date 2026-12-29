import { GitCommandError } from "@prismux/core-contracts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Random from "effect/Random";

import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { removeEmptyDirectory } from "./removeEmptyDirectory.ts";

const INDEX_LIST_MAX_BYTES = 64 * 1024 * 1024;
export const PRISMUX_TRASH_DIR_NAME = "prismux-trash";
export const STALE_PRISMUX_TRASH_MAX_AGE_MS = 10 * 60 * 1000;

const WINDOWS_RENAME_RETRY_DELAYS_MS = [0, 60, 150, 300, 600] as const;
const WINDOWS_REMOVE_RETRY_DELAYS_MS = [0, 80, 200, 500, 1_000] as const;
const WINDOWS_TRASH_REMOVE_DELAYS_MS = [0, 150, 450, 1_000] as const;
const TRANSIENT_WINDOWS_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);
const NON_RETRYABLE_RENAME_CODES = new Set(["EXDEV", "ENOENT"]);

/**
 * Extracts a POSIX/Windows errno code from a Node error or Effect `PlatformError` cause chain.
 * Prefers the underlying OS `code` over Effect's coarse reason tag so `EPERM`/`EBUSY`/`EXDEV`
 * stay distinguishable without brittle string matching.
 */
export function extractErrnoCode(error: unknown): string | undefined {
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    if ("code" in current) {
      const code = (current as { readonly code?: unknown }).code;
      if (typeof code === "string" && code.length > 0) {
        return code;
      }
    }
    if ("reason" in current) {
      const reason = (current as { readonly reason?: unknown }).reason;
      if (reason !== null && typeof reason === "object") {
        if ("cause" in reason) {
          const reasonCode = extractErrnoCode((reason as { readonly cause?: unknown }).cause);
          if (reasonCode !== undefined) {
            return reasonCode;
          }
        }
        if ("_tag" in reason) {
          const tag = (reason as { readonly _tag?: unknown })._tag;
          if (tag === "NotFound") return "ENOENT";
          if (tag === "PermissionDenied") return "EACCES";
          if (tag === "AlreadyExists") return "EEXIST";
          if (tag === "Busy") return "EBUSY";
        }
      }
    }
    if ("cause" in current) {
      current = (current as { readonly cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return undefined;
}

export function isTransientWindowsFsError(error: unknown): boolean {
  const code = extractErrnoCode(error);
  return code !== undefined && TRANSIENT_WINDOWS_FS_CODES.has(code);
}

/**
 * Recursively removes a directory with exponential backoff on transient Windows `EPERM`/`EBUSY`/
 * `EACCES`/`ENOTEMPTY` locks. Treats `ENOENT` as already removed.
 */
export const removeDirectoryWithRetry = Effect.fn("WorktreeRemoval.removeDirectoryWithRetry")(
  function* (
    fileSystem: FileSystem.FileSystem,
    target: string,
    options?: {
      readonly force?: boolean;
      readonly delaysMs?: ReadonlyArray<number>;
    },
  ): Effect.fn.Return<void, PlatformError.PlatformError> {
    const delaysMs = options?.delaysMs ?? WINDOWS_REMOVE_RETRY_DELAYS_MS;
    const force = options?.force ?? true;
    let lastError: PlatformError.PlatformError | undefined;
    for (let attempt = 0; attempt < delaysMs.length; attempt++) {
      const delayMs = delaysMs[attempt]!;
      if (delayMs > 0) {
        yield* Effect.sleep(`${delayMs} millis`);
      }
      const removed = yield* Effect.result(
        fileSystem.remove(target, { recursive: true, ...(force ? { force: true } : {}) }),
      );
      if (removed._tag === "Success") {
        return;
      }
      const code = extractErrnoCode(removed.failure);
      if (code === "ENOENT") {
        return;
      }
      lastError = removed.failure;
      if (code === undefined || !TRANSIENT_WINDOWS_FS_CODES.has(code)) {
        break;
      }
    }
    if (lastError !== undefined) {
      return yield* lastError;
    }
  },
);

// Entries staged by `removeLinkedWorktree` are prefixed with `<base36EpochMs>-<base36Nonce>-`.
// Directory `rename()` preserves the old worktree mtime, so prefer the staging timestamp prefix.
const STAGED_TRASH_PREFIX = /^([0-9a-z]{7,10})-[0-9a-z]{1,8}-/i;
const MIN_EPOCH_MS = 1_000_000_000_000;
const MAX_FUTURE_CLOCK_SKEW_MS = 60_000;

/**
 * Opportunistically removes stale directories left inside `<commonDir>/prismux-trash/`
 * (default older than 10 minutes), then deletes the trash root if it becomes empty.
 */
export const sweepStalePrismuxTrash = Effect.fn("WorktreeRemoval.sweepStalePrismuxTrash")(
  function* (commonDir: string, options?: { readonly maxAgeMs?: number }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const maxAgeMs = options?.maxAgeMs ?? STALE_PRISMUX_TRASH_MAX_AGE_MS;
    const trashRoot = path.join(commonDir, PRISMUX_TRASH_DIR_NAME);
    const entries = yield* fileSystem
      .readDirectory(trashRoot)
      .pipe(Effect.orElseSucceed(() => null));
    if (entries === null) {
      return;
    }

    const nowMs = yield* Clock.currentTimeMillis;
    for (const entry of entries) {
      const entryPath = path.join(trashRoot, entry);
      const prefix = STAGED_TRASH_PREFIX.exec(entry)?.[1];
      const stagedAtMs = prefix !== undefined ? Number.parseInt(prefix, 36) : Number.NaN;
      let referenceMs: number;
      if (
        Number.isFinite(stagedAtMs) &&
        stagedAtMs >= MIN_EPOCH_MS &&
        stagedAtMs <= nowMs + MAX_FUTURE_CLOCK_SKEW_MS
      ) {
        referenceMs = stagedAtMs;
      } else {
        const info = yield* fileSystem.stat(entryPath).pipe(Effect.option);
        referenceMs = Option.flatMap(info, (stat) => stat.mtime).pipe(
          Option.map((date) => date.getTime()),
          Option.getOrElse(() => 0),
        );
      }
      if (nowMs - referenceMs >= maxAgeMs) {
        yield* removeDirectoryWithRetry(fileSystem, entryPath, {
          force: true,
          delaysMs: [0, 80, 200],
        }).pipe(Effect.ignore);
      }
    }

    yield* removeEmptyDirectory(trashRoot).pipe(Effect.ignore);
  },
);

/**
 * git-annex replaces a linked worktree's `.git` file with a symlink to its admin
 * directory, so its symlinks into `.git/annex` resolve. Git then refuses to remove it.
 */
const annexedAdminDir = Effect.fn("WorktreeRemoval.annexedAdminDir")(
  function* (worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const adminDir = path.resolve(
      worktreePath,
      yield* fileSystem.readLink(path.join(worktreePath, ".git")),
    );
    const pointsBackTo = path.dirname(
      path.resolve(
        adminDir,
        (yield* fileSystem.readFileString(path.join(adminDir, "gitdir"))).trim(),
      ),
    );
    return (yield* fileSystem.realPath(pointsBackTo)) === (yield* fileSystem.realPath(worktreePath))
      ? Option.some(adminDir)
      : Option.none();
  },
  Effect.orElseSucceed(() => Option.none<string>()),
);

export const isLinkedWorktree = Effect.fn("WorktreeRemoval.isLinkedWorktree")(function* (
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (
    (yield* fileSystem.stat(path.join(worktreePath, ".git"))).type === "File" ||
    Option.isSome(yield* annexedAdminDir(worktreePath))
  );
});

/**
 * Git for Windows before 2.54 follows NTFS junctions; newer Git leaves them behind.
 * On Windows, mirror Git's removal checks, then delete with Node's `rm`, which
 * unlinks junctions without following them. Git then removes the worktree metadata.
 */
export const removeLinkedWorktree = Effect.fn("WorktreeRemoval.removeLinkedWorktree")(function* <
  A,
  E,
  R,
>(input: {
  readonly operation: string;
  readonly cwd: string;
  readonly worktreePath: string;
  readonly force: boolean;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly run: (args: ReadonlyArray<string>) => Effect.Effect<A, E, R>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const worktreePath = input.worktreePath;
  const gitFile = path.join(worktreePath, ".git");
  // Git refuses to remove a worktree with untracked files unless forced, but
  // its check honors `status.showUntrackedFiles=no` and would delete them.
  const statusConfig = ["-c", "status.showUntrackedFiles=normal"];
  // Git's own refusals, worded the way it prints them.
  const refuse = (message: string, cause?: unknown) =>
    new GitCommandError({
      operation: input.operation,
      command: "git worktree remove",
      cwd: input.cwd,
      detail: `fatal: ${message}`,
      ...(cause === undefined ? {} : { cause }),
    });
  const annexed = yield* annexedAdminDir(worktreePath);
  if (Option.isSome(annexed)) {
    const adminDir = annexed.value;
    const writeGitFile = fileSystem.writeFileString(gitFile, `gitdir: ${adminDir}\n`);
    // A kept worktree's annexed files resolve only through the symlink; a gitdir
    // file is the fallback when it cannot be recreated.
    yield* Effect.addFinalizer(() =>
      fileSystem.exists(worktreePath).pipe(
        Effect.flatMap((kept) =>
          kept
            ? fileSystem.remove(gitFile, { force: true }).pipe(
                Effect.andThen(fileSystem.symlink(adminDir, gitFile)),
                Effect.catch(() => writeGitFile),
              )
            : Effect.void,
        ),
        Effect.ignore,
      ),
    );
    yield* fileSystem.remove(gitFile).pipe(
      Effect.andThen(writeGitFile),
      Effect.mapError((cause) => refuse(`failed to replace '${gitFile}'`, cause)),
    );
  }
  const linked =
    (yield* HostProcess.isWindows) &&
    (yield* fileSystem.stat(gitFile).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    ));
  if (!linked) {
    return yield* input.run([
      ...statusConfig,
      "worktree",
      "remove",
      ...(input.force ? ["--force"] : []),
      "--",
      worktreePath,
    ]);
  }

  const gitOutput = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
    input
      .execute({
        operation: input.operation,
        cwd,
        args,
        maxOutputBytes: INDEX_LIST_MAX_BYTES,
        ...(env === undefined ? {} : { env }),
      })
      .pipe(Effect.map((result) => result.stdout));
  const samePath = (left: string, right: string) =>
    Effect.all([fileSystem.realPath(left), fileSystem.realPath(right)]).pipe(
      Effect.map(([a, b]) => a.toLowerCase() === b.toLowerCase()),
      Effect.orElseSucceed(() => false),
    );

  // A registered worktree of this repository: its `.git` file names an admin
  // directory under the common `worktrees/`, whose `gitdir` points back.
  const notAWorktree = refuse(`'${worktreePath}' is not a working tree`);
  const adminDir = path.resolve(
    worktreePath,
    (yield* gitOutput(worktreePath, ["rev-parse", "--absolute-git-dir"]).pipe(
      Effect.mapError(() => notAWorktree),
    )).trim(),
  );
  const commonDir = path.resolve(
    input.cwd,
    (yield* gitOutput(input.cwd, ["rev-parse", "--git-common-dir"])).trim(),
  );
  const pointsBack = yield* fileSystem.readFileString(path.join(adminDir, "gitdir")).pipe(
    Effect.flatMap((gitdir) => samePath(path.resolve(adminDir, gitdir.trim()), gitFile)),
    Effect.orElseSucceed(() => false),
  );
  if (!pointsBack || !(yield* samePath(path.dirname(adminDir), path.join(commonDir, "worktrees"))))
    return yield* notAWorktree;
  // Git counts the file's existence as a lock. T3 passes at most one
  // `--force`, which never removes a locked worktree. Anything but a
  // confirmed absence refuses.
  const lockFile = path.join(adminDir, "locked");
  const locked = yield* fileSystem.stat(lockFile).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(false)
        : Effect.fail(refuse(`cannot inspect the lock of '${worktreePath}'`, error)),
    ),
  );
  if (locked) {
    const reason = (yield* fileSystem.readFileString(lockFile).pipe(Effect.option)).pipe(
      Option.map((text) => text.trim()),
      Option.getOrElse(() => ""),
    );
    return yield* refuse(
      reason === ""
        ? "cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"
        : `cannot remove a locked working tree, lock reason: ${reason}\nuse 'remove -f -f' to override or unlock first`,
    );
  }
  if (!input.force) {
    // Bound like Git's own check, so `core.worktree` can't point it elsewhere.
    const boundEnv = { GIT_DIR: gitFile, GIT_WORK_TREE: worktreePath };
    const submodules = refuse("working trees containing submodules cannot be moved or removed");
    // An unreadable path counts as present, so a doubt refuses.
    const present = (target: string) =>
      fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
    if (yield* present(path.join(adminDir, "modules"))) return yield* submodules;
    const index = yield* gitOutput(worktreePath, ["ls-files", "--stage", "-z"], boundEnv);
    for (const entry of index.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const submodule = entry.slice(entry.indexOf("\t") + 1);
      if (yield* present(path.join(worktreePath, submodule, ".git"))) return yield* submodules;
    }
    const status = yield* gitOutput(
      worktreePath,
      [...statusConfig, "status", "--porcelain", "--ignore-submodules=none"],
      boundEnv,
    );
    if (status !== "")
      return yield* refuse(
        `'${worktreePath}' contains modified or untracked files, use --force to delete it`,
      );
  }

  // A file held open can stop the delete partway. Putting `.git` back, when
  // that works, leaves a worktree that a retry can remove.
  const gitFileContents = yield* fileSystem
    .readFileString(gitFile)
    .pipe(Effect.mapError(() => notAWorktree));

  // Windows 快速通道：先同卷原子重命名到主仓库 `.git/prismux-trash/`（O(1) < 2ms），
  // 让原目录与父目录立即干净，再由后台异步递归清理磁盘，避免大 worktree 卡死删除接口。
  const trashRoot = path.join(commonDir, PRISMUX_TRASH_DIR_NAME);
  const nowMs = yield* Clock.currentTimeMillis;
  const nonce = yield* Random.nextIntBetween(0, 0x7fffffff);
  const trashEntry = path.join(
    trashRoot,
    `${nowMs.toString(36)}-${nonce.toString(36)}-${path.basename(worktreePath)}`,
  );
  const tryAtomicStageToTrash = Effect.gen(function* () {
    yield* fileSystem.makeDirectory(trashRoot, { recursive: true });
    for (const delayMs of WINDOWS_RENAME_RETRY_DELAYS_MS) {
      if (delayMs > 0) {
        yield* Effect.sleep(`${delayMs} millis`);
      }
      const moved = yield* Effect.result(fileSystem.rename(worktreePath, trashEntry));
      if (moved._tag === "Success") {
        return true;
      }
      const code = extractErrnoCode(moved.failure);
      // 跨卷（EXDEV）、路径不存在（ENOENT）或非瞬态错误直接回退，不做无意义等待
      if (
        code !== undefined &&
        (NON_RETRYABLE_RENAME_CODES.has(code) || !TRANSIENT_WINDOWS_FS_CODES.has(code))
      ) {
        break;
      }
    }
    return false;
  }).pipe(Effect.orElseSucceed(() => false));

  const stagedToTrash = yield* tryAtomicStageToTrash;
  if (stagedToTrash) {
    yield* Effect.forkDetach(
      Effect.gen(function* () {
        yield* removeDirectoryWithRetry(fileSystem, trashEntry, {
          force: true,
          delaysMs: WINDOWS_TRASH_REMOVE_DELAYS_MS,
        }).pipe(Effect.ignore);
        // 顺手清理超过 10 分钟的遗留回收目录，若回收根已空也会自动删除
        yield* sweepStalePrismuxTrash(commonDir).pipe(Effect.ignore);
      }).pipe(Effect.ignore),
    );
  } else {
    yield* removeDirectoryWithRetry(fileSystem, worktreePath, {
      force: false,
      delaysMs: WINDOWS_REMOVE_RETRY_DELAYS_MS,
    }).pipe(
      Effect.tapError(() =>
        fileSystem.writeFileString(gitFile, gitFileContents).pipe(Effect.ignore),
      ),
      Effect.mapError((cause) => refuse(`failed to delete '${worktreePath}'`, cause)),
    );
    yield* Effect.forkDetach(sweepStalePrismuxTrash(commonDir).pipe(Effect.ignore));
  }
  // The folder is gone, so Git only drops the worktree's metadata.
  return yield* input.run(["worktree", "remove", "--force", "--force", "--", worktreePath]);
}, Effect.scoped);
