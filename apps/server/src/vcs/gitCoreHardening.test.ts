// @effect-diagnostics nodeBuiltinImport:off - Tests write incremental trace2 chunks directly to disk.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import { SpawnExecutableResolution } from "@prismux/core-shared/shell";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as VcsProcess from "./VcsProcess.ts";
import {
  MAX_PENDING_LINE_BYTES,
  collectOutput,
  createTrace2Monitor,
  makeGitCommandExecutor,
} from "./gitCore/execution.ts";

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "prismux-git-hardening-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const makeOkHandle = (stdout = "") =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.encodeText(Stream.make(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

describe("collectOutput hardening", () => {
  const input = { operation: "test.collectOutput", cwd: "/repo", args: ["status"] } as const;

  it.effect(
    "does not double-decode EOF trailing incomplete UTF-8 bytes when lineDecoder is active and output is not truncated",
    () =>
      Effect.gen(function* () {
        const lines: string[] = [];
        // "ok" followed by an incomplete 2-byte UTF-8 lead byte (0xC3) at EOF.
        const chunk = Uint8Array.from([0x6f, 0x6b, 0xc3]);
        const result = yield* collectOutput(
          input,
          Stream.make(chunk),
          1024,
          true,
          (line) => Effect.sync(() => void lines.push(line)),
          true,
        );

        assert.isFalse(result.truncated);
        assert.equal(result.text, "ok\uFFFD");
        assert.deepStrictEqual(lines, ["ok\uFFFD"]);
      }),
  );

  it.effect(
    "enforces maxPendingLineBytes before truncation and recovers cleanly on the next newline",
    () =>
      Effect.gen(function* () {
        const lines: string[] = [];
        const oversizedChunk = new TextEncoder().encode("x".repeat(MAX_PENDING_LINE_BYTES + 128));
        const tailChunk = new TextEncoder().encode("tail-fragment\nvalid-line\n");
        const result = yield* collectOutput(
          input,
          Stream.fromIterable([oversizedChunk, tailChunk]),
          MAX_PENDING_LINE_BYTES * 4,
          false,
          (line) => Effect.sync(() => void lines.push(line)),
          false,
        );

        assert.isFalse(result.truncated);
        assert.equal(result.text.length, oversizedChunk.byteLength + tailChunk.byteLength);
        assert.deepStrictEqual(lines, ["valid-line"]);
      }),
  );
});

describe("ELECTRON_RUN_AS_NODE, LANGUAGE, longpaths, and .cmd wrapper hardening", () => {
  it.effect(
    "strips ELECTRON_RUN_AS_NODE in GitVcsDriverCore while allowing explicit override",
    () =>
      Effect.gen(function* () {
        const seenEnvs: Array<Record<string, string | undefined> | undefined> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            seenEnvs.push(command.options.env as Record<string, string | undefined> | undefined);
          }
          return Effect.succeed(makeOkHandle("ok"));
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HostProcess.Platform, "win32"),
        );

        const hostEnv = yield* HostProcess.Environment;
        yield* driver.execute({ operation: "test.env", cwd: "/repo", args: ["status"] }).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: hostEnv.PATH ?? "",
            ELECTRON_RUN_AS_NODE: "1",
            electron_run_as_node: "1",
            LANGUAGE: "zh_CN",
          }),
        );

        yield* driver
          .execute({
            operation: "test.env.override",
            cwd: "/repo",
            args: ["status"],
            env: { ELECTRON_RUN_AS_NODE: "1", LANGUAGE: "en" },
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, {
              PATH: hostEnv.PATH ?? "",
              ELECTRON_RUN_AS_NODE: "1",
            }),
          );

        assert.equal(seenEnvs.length, 2);
        assert.isUndefined(seenEnvs[0]?.ELECTRON_RUN_AS_NODE);
        assert.isUndefined(seenEnvs[0]?.electron_run_as_node);
        assert.equal(seenEnvs[0]?.LANGUAGE, "C");
        assert.equal(seenEnvs[1]?.ELECTRON_RUN_AS_NODE, "1");
        assert.equal(seenEnvs[1]?.LANGUAGE, "en");
      }).pipe(Effect.scoped, Effect.provide(layerServerConfig)),
  );

  it.effect("preserves shell and wrapper path when Windows resolves git to a .cmd wrapper", () =>
    Effect.gen(function* () {
      const seenCommands: Array<{ command: string; args: ReadonlyArray<string>; shell: unknown }> =
        [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          seenCommands.push({
            command: command.command,
            args: command.args.map(String),
            shell: command.options.shell,
          });
        }
        return Effect.succeed(makeOkHandle("ok"));
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(HostProcess.Platform, "win32"),
      );

      yield* driver
        .execute({ operation: "test.cmdWrapper", cwd: "C:\\repo", args: ["status", "--short"] })
        .pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(SpawnExecutableResolution, () => "C:\\Tools\\git.cmd"),
        );

      assert.equal(seenCommands.length, 1);
      assert.equal(seenCommands[0]?.shell, true);
      assert.include(seenCommands[0]?.command ?? "", "git.cmd");
      assert.include(seenCommands[0]?.command ?? "", "status");
      assert.deepStrictEqual(seenCommands[0]?.args, []);
    }).pipe(Effect.scoped, Effect.provide(layerServerConfig)),
  );

  it.effect("strips ELECTRON_RUN_AS_NODE and injects Windows core.longpaths in VcsProcess", () =>
    Effect.gen(function* () {
      const seenEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              Effect.sync(() => {
                seenEnvs.push(input.env);
                return {
                  stdout: "",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
          }),
        ),
      );

      yield* service.run({
        operation: "test.vcsProcess.gitWin32",
        command: "git",
        args: ["status"],
        cwd: "/repo",
      });
      yield* service.run({
        operation: "test.vcsProcess.override",
        command: "node",
        args: ["-v"],
        cwd: "/repo",
        env: { ELECTRON_RUN_AS_NODE: "1" },
      });

      assert.equal(seenEnvs.length, 2);
      assert.isUndefined(seenEnvs[0]?.ELECTRON_RUN_AS_NODE);
      assert.equal(seenEnvs[0]?.LANGUAGE, "C");
      const values = Object.entries(seenEnvs[0] ?? {})
        .filter(([key]) => key.startsWith("GIT_CONFIG_KEY_"))
        .map(([key, value]) => [value, seenEnvs[0]?.[key.replace("KEY", "VALUE")]]);
      assert.deepInclude(values, ["safe.bareRepository", "explicit"]);
      assert.deepInclude(values, ["core.longpaths", "true"]);
      assert.equal(seenEnvs[1]?.ELECTRON_RUN_AS_NODE, "1");
    }),
  );
});

describe("createTrace2Monitor incremental reading and handle cleanup", () => {
  it.effect("tails incremental writes and deletes temp trace file cleanly on scope close", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const events: string[] = [];
      let tracePath = "";

      const scope = yield* Scope.make();
      const monitor = yield* createTrace2Monitor(
        { operation: "test.trace2", cwd: "/repo", args: ["commit"] },
        {
          onHookStarted: (hookName) => Effect.sync(() => void events.push(`start:${hookName}`)),
          onHookFinished: ({ hookName, exitCode }) =>
            Effect.sync(() => void events.push(`finish:${hookName}:${exitCode}`)),
        },
      ).pipe(Scope.provide(scope));

      tracePath = monitor.env.GIT_TRACE2_EVENT ?? "";
      assert.isNotEmpty(tracePath);
      assert.isTrue(yield* fs.exists(tracePath));

      const line1 =
        JSON.stringify({
          event: "child_start",
          sid: "s1",
          child_id: 0,
          child_class: "hook",
          hook_name: "pre-commit",
        }) + "\n";
      const line2Full = JSON.stringify({
        event: "child_exit",
        sid: "s1",
        child_id: 0,
        code: 0,
      });
      const splitIndex = Math.floor(line2Full.length / 2);

      // Write first full line plus a partial second line, then flush, then finish second line without newline.
      yield* Effect.promise(() =>
        NodeFSP.appendFile(tracePath, line1 + line2Full.slice(0, splitIndex)),
      );
      yield* monitor.flush;
      assert.deepStrictEqual(events, ["start:pre-commit"]);

      yield* Effect.promise(() => NodeFSP.appendFile(tracePath, line2Full.slice(splitIndex)));
      yield* Scope.close(scope, Exit.void);

      assert.deepStrictEqual(events, ["start:pre-commit", "finish:pre-commit:0"]);
      // Clean FileHandle closure ensures Windows temp-file deletion succeeds with no EBUSY leak.
      assert.isFalse(yield* fs.exists(tracePath));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("adoptPrivateObjects Windows concurrent rename resilience", () => {
  it.effect(
    "succeeds when concurrent Windows rename fails with EPERM but target object already exists",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* realFs.makeTempDirectoryScoped({ prefix: "prismux-adopt-obj-" });
        const privateObjects = path.join(root, "private");
        const repoObjects = path.join(root, "repo");
        const fanout = "ab";
        const oidRest = "c".repeat(38);
        yield* realFs.makeDirectory(path.join(privateObjects, fanout), { recursive: true });
        yield* realFs.writeFileString(path.join(privateObjects, fanout, oidRest), "blob");

        const targetPath = path.join(repoObjects, fanout, oidRest);
        let existsChecks = 0;
        const racingFs: FileSystem.FileSystem = {
          ...realFs,
          exists: (candidate) => {
            if (candidate === targetPath) {
              existsChecks += 1;
              // First check (before rename) reports absent; second check (after concurrent EPERM) reports present.
              return Effect.succeed(existsChecks > 1);
            }
            return realFs.exists(candidate);
          },
          rename: (from, to) => {
            if (to === targetPath) {
              const err = new Error("EPERM") as NodeJS.ErrnoException;
              err.code = "EPERM";
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: to,
                  cause: err,
                }),
              );
            }
            return realFs.rename(from, to);
          },
        };

        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const exec = makeGitCommandExecutor({
          fileSystem: racingFs,
          path,
          commandSpawner: spawner,
          hostPlatform: "win32",
          resolveLockKey: () => Effect.succeed(null),
        });

        yield* exec.adoptPrivateObjects(privateObjects, repoObjects);
        assert.equal(existsChecks, 2);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
