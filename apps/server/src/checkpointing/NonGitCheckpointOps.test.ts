// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { vi } from "vite-plus/test";
import * as ServerConfig from "../config.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CheckpointRef } from "@prismux/core-contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeNonGitCheckpointOps } from "./NonGitCheckpointOps.ts";

vi.mock("node:os", async (original) => ({ ...(await original<typeof NodeOS>()) }));

function makeTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

describe("NonGitCheckpointOps", () => {
  it.effect("快照写入指定数据目录", () =>
    Effect.gen(function* () {
      using work = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "pmx-base-"));
      using store = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "pmx-store-"));
      const ops = makeNonGitCheckpointOps({ baseDir: store.path });
      yield* ops.captureCheckpoint({ cwd: work.path, checkpointRef: CheckpointRef.make("base") });
      expect(NodeFS.existsSync(NodePath.join(store.path, "checkpoints", "non-git"))).toBe(true);
    }),
  );
  it.effect("运行时使用服务配置并能跨新旧目录读取与删除快照", () =>
    Effect.gen(function* () {
      using home = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "pmx-legacy-"));
      using work = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "pmx-cwd-"));
      const config = yield* ServerConfig.ServerConfig;
      const cwd = work.path;
      const legacyRoot = NodePath.join(home.path, ".prismux", "checkpoints", "non-git");
      const spy = vi.spyOn(NodeOS, "homedir").mockReturnValue(home.path);
      try {
        const fromCheckpointRef = CheckpointRef.make("old");
        const toCheckpointRef = CheckpointRef.make("new");
        const file = NodePath.join(cwd, "a.txt");
        NodeFS.writeFileSync(file, "old");
        yield* makeNonGitCheckpointOps({ storageRoot: legacyRoot }).captureCheckpoint({
          cwd,
          checkpointRef: fromCheckpointRef,
        });
        const ops = makeNonGitCheckpointOps();
        NodeFS.writeFileSync(file, "new");
        yield* ops.captureCheckpoint({ cwd, checkpointRef: toCheckpointRef });
        expect(NodeFS.existsSync(NodePath.join(config.baseDir, "checkpoints", "non-git"))).toBe(
          true,
        );
        expect(
          yield* ops.diffCheckpoints({
            cwd,
            fromCheckpointRef,
            toCheckpointRef,
            ignoreWhitespace: false,
          }),
        ).toContain("old");
        yield* ops.deleteCheckpointRefs({ cwd, checkpointRefs: [fromCheckpointRef] });
        expect(yield* ops.hasCheckpointRef({ cwd, checkpointRef: fromCheckpointRef })).toBe(false);
        expect(yield* ops.hasCheckpointRef({ cwd, checkpointRef: toCheckpointRef })).toBe(true);
      } finally {
        spy.mockRestore();
      }
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(".", { prefix: "pmx-config-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
  it.effect("工作区已不存在时不发布空快照", () =>
    Effect.gen(function* () {
      using store = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "pmx-missing-"));
      const ops = makeNonGitCheckpointOps({ storageRoot: store.path });
      const input = {
        cwd: NodePath.join(store.path, "missing"),
        checkpointRef: CheckpointRef.make("missing"),
      };
      expect(yield* Effect.flip(ops.captureCheckpoint(input))).toMatchObject({
        _tag: "VcsCheckpointStorageError",
        operation: "captureCheckpoint",
      });
      expect(yield* ops.hasCheckpointRef(input)).toBe(false);
    }),
  );

  it.effect("同长文件即使保留修改时间，恢复时仍能找回原内容", () =>
    Effect.gen(function* () {
      using work = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "pmx-contents-"));
      using store = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "pmx-store-"));
      const ops = makeNonGitCheckpointOps({ storageRoot: store.path });
      const input = { cwd: work.path, checkpointRef: CheckpointRef.make("old") };
      const path = NodePath.join(work.path, "file.txt");
      NodeFS.writeFileSync(path, "abc");
      NodeFS.utimesSync(path, 1700000000, 1700000000);
      yield* ops.captureCheckpoint(input);
      NodeFS.writeFileSync(path, "def");
      NodeFS.utimesSync(path, 1700000000, 1700000000);
      expect(yield* ops.restoreCheckpoint(input)).toBe(true);
      expect(NodeFS.readFileSync(path, "utf8")).toBe("abc");
      const refs = NodeFS.globSync("*/manifests/*.json", { cwd: store.path });
      const safety = refs
        .map(
          (file) =>
            JSON.parse(NodeFS.readFileSync(NodePath.join(store.path, file), "utf8")) as {
              ref: string;
            },
        )
        .find((entry) => entry.ref.startsWith("pre-rewind:"));
      expect(safety).toBeDefined();
      expect(
        yield* ops.restoreCheckpoint({ ...input, checkpointRef: CheckpointRef.make(safety!.ref) }),
      ).toBe(true);
      expect(NodeFS.readFileSync(path, "utf8")).toBe("def");
    }),
  );

  it.effect("已落盘的清单若无法解析，明确报错并保留当前工作区", () =>
    Effect.gen(function* () {
      using work = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "pmx-json-"));
      using store = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "pmx-store-"));
      const ops = makeNonGitCheckpointOps({ storageRoot: store.path });
      const input = { cwd: work.path, checkpointRef: CheckpointRef.make("malformed") };
      yield* ops.captureCheckpoint(input);
      const [manifest] = NodeFS.globSync("*/manifests/*.json", { cwd: store.path });
      NodeFS.writeFileSync(NodePath.join(store.path, manifest!), "{");
      const path = NodePath.join(work.path, "live");
      NodeFS.writeFileSync(path, "live");
      expect(yield* Effect.flip(ops.restoreCheckpoint(input))).toMatchObject({
        _tag: "VcsCheckpointStorageError",
        operation: "restoreCheckpoint",
      });
      expect(NodeFS.readFileSync(path, "utf8")).toBe("live");
    }),
  );

  it.effect("存储目录不可写时返回可识别的检查点错误", () =>
    Effect.gen(function* () {
      using workspace = NodeFS.mkdtempDisposableSync(
        NodePath.join(NodeOS.tmpdir(), "pmx-nongit-failure-"),
      );
      const cwd = workspace.path;
      const storageRoot = NodePath.join(cwd, "regular.txt");
      NodeFS.writeFileSync(storageRoot, "原文件");
      const ops = makeNonGitCheckpointOps({ storageRoot });
      const error = yield* Effect.flip(
        ops.captureCheckpoint({ cwd, checkpointRef: CheckpointRef.make("ref-1") }),
      );
      expect(error).toMatchObject({
        _tag: "VcsCheckpointStorageError",
        operation: "captureCheckpoint",
        cwd,
        stage: "publish",
      });
      expect(NodeFS.readFileSync(storageRoot, "utf8")).toBe("原文件");
    }),
  );

  it.effect("任一检查点内容损坏时不覆盖或清理当前工作区的文件", () =>
    Effect.gen(function* () {
      using workspace = NodeFS.mkdtempDisposableSync(
        NodePath.join(NodeOS.tmpdir(), "pmx-nongit-work-"),
      );
      using store = NodeFS.mkdtempDisposableSync(
        NodePath.join(NodeOS.tmpdir(), "pmx-nongit-store-"),
      );
      const cwd = workspace.path;
      const ops = makeNonGitCheckpointOps({ storageRoot: store.path });
      const input = { cwd, checkpointRef: CheckpointRef.make("ref-2") };
      const first = NodePath.join(cwd, "a.txt");
      const second = NodePath.join(cwd, "b.txt");
      const fresh = NodePath.join(cwd, "c.txt");
      NodeFS.writeFileSync(first, "old-a");
      NodeFS.writeFileSync(second, "old-b");
      yield* ops.captureCheckpoint(input);
      NodeFS.writeFileSync(first, "current-a");
      NodeFS.writeFileSync(second, "current-b");
      NodeFS.writeFileSync(fresh, "new");
      const blobs = NodeFS.globSync("*/blobs/*/*", { cwd: store.path }).map((file) =>
        NodePath.join(store.path, file),
      );
      expect(blobs).toHaveLength(2);
      const damaged = blobs.find((file) => NodeFS.readFileSync(file, "utf8") === "old-b")!;
      NodeFS.writeFileSync(damaged, "bad-b");
      const error = yield* Effect.flip(ops.restoreCheckpoint(input));
      expect(error).toMatchObject({
        _tag: "VcsCheckpointStorageError",
        operation: "restoreCheckpoint",
        cwd,
      });
      expect([first, second, fresh].map((file) => NodeFS.readFileSync(file, "utf8"))).toEqual([
        "current-a",
        "current-b",
        "new",
      ]);
    }),
  );

  it.effect(
    "captures deduplicated snapshots, diffs, restores files atomically, and preserves ignored directories",
    () =>
      Effect.gen(function* () {
        const workspaceDir = makeTempDir("prismux-nongit-ws-");
        const storageDir = makeTempDir("prismux-nongit-store-");
        try {
          NodeFS.mkdirSync(NodePath.join(workspaceDir, "src"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(workspaceDir, "node_modules", "pkg"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(workspaceDir, "src", "app.ts"),
            "export const v = 1;\n",
          );
          NodeFS.writeFileSync(NodePath.join(workspaceDir, "README.md"), "hello\n");
          NodeFS.writeFileSync(
            NodePath.join(workspaceDir, "node_modules", "pkg", "index.js"),
            "module.exports = 1;\n",
          );

          const ops = makeNonGitCheckpointOps({ storageRoot: storageDir });
          const ref0 = CheckpointRef.make("refs/prismux/checkpoints/t1/0");
          const ref1 = CheckpointRef.make("refs/prismux/checkpoints/t1/1");

          expect(yield* ops.resolveCleanHead(workspaceDir)).toBeNull();
          expect(yield* ops.hasCheckpointRef({ cwd: workspaceDir, checkpointRef: ref0 })).toBe(
            false,
          );

          yield* ops.captureCheckpoint({ cwd: workspaceDir, checkpointRef: ref0 });
          expect(yield* ops.hasCheckpointRef({ cwd: workspaceDir, checkpointRef: ref0 })).toBe(
            true,
          );

          // Mutate workspace: modify app.ts, delete README.md, add new file, touch node_modules.
          NodeFS.writeFileSync(
            NodePath.join(workspaceDir, "src", "app.ts"),
            "export const v = 2;\nexport const extra = true;\n",
          );
          NodeFS.rmSync(NodePath.join(workspaceDir, "README.md"));
          NodeFS.mkdirSync(NodePath.join(workspaceDir, "extra"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(workspaceDir, "extra", "added.txt"), "new file\n");
          NodeFS.writeFileSync(
            NodePath.join(workspaceDir, "node_modules", "pkg", "index.js"),
            "module.exports = 999;\n",
          );

          yield* ops.captureCheckpoint({ cwd: workspaceDir, checkpointRef: ref1 });

          // Verify unified patch & numstat diff between ref0 and ref1.
          const patch = yield* ops.diffCheckpoints({
            cwd: workspaceDir,
            fromCheckpointRef: ref0,
            toCheckpointRef: ref1,
            ignoreWhitespace: false,
            format: "patch",
          });
          expect(patch).toContain("diff --git a/src/app.ts b/src/app.ts");
          expect(patch).toContain("-export const v = 1;");
          expect(patch).toContain("+export const v = 2;");
          expect(patch).toContain("deleted file mode 100644");
          expect(patch).toContain("new file mode 100644");
          expect(patch).not.toContain("node_modules");

          const numstat = yield* ops.diffCheckpoints({
            cwd: workspaceDir,
            fromCheckpointRef: ref0,
            toCheckpointRef: ref1,
            ignoreWhitespace: false,
            format: "numstat",
          });
          expect(numstat).toContain("src/app.ts");
          expect(numstat).toContain("extra/added.txt");

          const authored = yield* ops.listAuthoredPaths({
            cwd: workspaceDir,
            fromCheckpointRef: ref0,
            toCheckpointRef: ref1,
          });
          expect(authored).toEqual(new Set(["README.md", "extra/added.txt", "src/app.ts"]));

          // Restore back to ref0: modifies app.ts back, brings back README.md, removes extra/added.txt,
          // and leaves ignored node_modules untouched!
          const restored = yield* ops.restoreCheckpoint({ cwd: workspaceDir, checkpointRef: ref0 });
          expect(restored).toBe(true);
          expect(NodeFS.readFileSync(NodePath.join(workspaceDir, "src", "app.ts"), "utf8")).toBe(
            "export const v = 1;\n",
          );
          expect(NodeFS.readFileSync(NodePath.join(workspaceDir, "README.md"), "utf8")).toBe(
            "hello\n",
          );
          expect(NodeFS.existsSync(NodePath.join(workspaceDir, "extra", "added.txt"))).toBe(false);
          expect(
            NodeFS.readFileSync(
              NodePath.join(workspaceDir, "node_modules", "pkg", "index.js"),
              "utf8",
            ),
          ).toBe("module.exports = 999;\n");

          // Deleting refs triggers orphan blob GC cleanly.
          yield* ops.deleteCheckpointRefs({ cwd: workspaceDir, checkpointRefs: [ref0, ref1] });
          expect(yield* ops.hasCheckpointRef({ cwd: workspaceDir, checkpointRef: ref0 })).toBe(
            false,
          );
          expect(yield* ops.hasCheckpointRef({ cwd: workspaceDir, checkpointRef: ref1 })).toBe(
            false,
          );
        } finally {
          NodeFS.rmSync(workspaceDir, { recursive: true, force: true });
          NodeFS.rmSync(storageDir, { recursive: true, force: true });
        }
      }),
  );
});
