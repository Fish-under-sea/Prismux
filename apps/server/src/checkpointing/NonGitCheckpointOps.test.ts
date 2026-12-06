// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { CheckpointRef } from "@prismux/core-contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeNonGitCheckpointOps } from "./NonGitCheckpointOps.ts";

function makeTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

describe("NonGitCheckpointOps", () => {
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
