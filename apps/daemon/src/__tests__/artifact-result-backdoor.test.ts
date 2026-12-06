import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ArtifactResultBackdoor } from "../dispatch/ArtifactResultBackdoor.js";

function runGit(cwd: string, args: string[]): void {
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function createTempGitRepo(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "prismux-artifact-backdoor-"));
  runGit(dir, ["init"]);
  runGit(dir, ["config", "user.email", "test@prismux.local"]);
  runGit(dir, ["config", "user.name", "Prismux Test"]);
  NodeFS.writeFileSync(NodePath.join(dir, "alpha.txt"), "line1\nline2\n", "utf8");
  runGit(dir, ["add", "alpha.txt"]);
  runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

NodeTest.describe(
  "ArtifactResultBackdoor (async non-blocking Git inspection & short-circuit)",
  () => {
    NodeTest.it(
      "extractArtifactAsync matches extractArtifact identically for dirty working tree and untracked files",
      async () => {
        const repoDir = createTempGitRepo();
        try {
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "alpha.txt"),
            "line1\nline2-edited\nline3\n",
            "utf8",
          );
          NodeFS.writeFileSync(NodePath.join(repoDir, "untracked.md"), "new file\n", "utf8");

          const fixedNow = () => Date.UTC(2026, 11, 1, 9, 0, 0);
          const backdoor = new ArtifactResultBackdoor({ now: fixedNow });

          const syncArtifact = backdoor.extractArtifact({
            taskId: "task-dirty",
            threadId: "thread-1",
            workspacePath: repoDir,
            finalAssistantText: "已更新 alpha.txt 并新增 untracked.md",
            branchName: "feat/demo",
            testPassed: true,
          });
          const asyncArtifact = await backdoor.extractArtifactAsync({
            taskId: "task-dirty",
            threadId: "thread-1",
            workspacePath: repoDir,
            finalAssistantText: "已更新 alpha.txt 并新增 untracked.md",
            branchName: "feat/demo",
            testPassed: true,
          });

          NodeAssert.deepEqual(asyncArtifact, syncArtifact);
          NodeAssert.deepEqual([...asyncArtifact.modifiedFiles].sort(), [
            "alpha.txt",
            "untracked.md",
          ]);
          NodeAssert.equal(asyncArtifact.diffStats.filesChanged, 2);
          NodeAssert.equal(asyncArtifact.diffStats.insertions, 2);
          NodeAssert.equal(asyncArtifact.diffStats.deletions, 1);
        } finally {
          NodeFS.rmSync(repoDir, { recursive: true, force: true });
        }
      },
    );

    NodeTest.it(
      "extractArtifactAsync falls back to HEAD~1 committed diff when working tree is clean",
      async () => {
        const repoDir = createTempGitRepo();
        try {
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "beta.ts"),
            "export const ok = true;\n",
            "utf8",
          );
          runGit(repoDir, ["add", "beta.ts"]);
          runGit(repoDir, ["commit", "-m", "add beta"]);

          const fixedNow = () => Date.UTC(2026, 11, 1, 9, 5, 0);
          const backdoor = new ArtifactResultBackdoor({ now: fixedNow });

          const syncArtifact = backdoor.extractArtifact({
            taskId: "task-clean",
            threadId: "thread-2",
            workspacePath: repoDir,
          });
          const asyncArtifact = await backdoor.extractArtifactAsync({
            taskId: "task-clean",
            threadId: "thread-2",
            workspacePath: repoDir,
          });

          NodeAssert.deepEqual(asyncArtifact, syncArtifact);
          NodeAssert.deepEqual(asyncArtifact.modifiedFiles, ["beta.ts"]);
          NodeAssert.equal(asyncArtifact.diffStats.insertions, 1);
          NodeAssert.equal(asyncArtifact.diffStats.deletions, 0);
        } finally {
          NodeFS.rmSync(repoDir, { recursive: true, force: true });
        }
      },
    );

    NodeTest.it(
      "short-circuits git inspection when caller already supplies non-empty modifiedFiles and diffStats",
      async () => {
        const repoDir = createTempGitRepo();
        try {
          // Dirty the repo with unrelated files — short-circuit must keep caller's explicit payload cleanly
          NodeFS.writeFileSync(NodePath.join(repoDir, "ignored-dirty.txt"), "x\n", "utf8");

          const backdoor = new ArtifactResultBackdoor({
            now: () => Date.UTC(2026, 11, 1, 9, 10, 0),
          });
          const syncArtifact = backdoor.extractArtifact({
            taskId: "task-shortcircuit",
            threadId: "thread-3",
            workspacePath: repoDir,
            modifiedFiles: ["src/a.ts", "src/a.ts", " src/b.ts "],
            diffStats: { filesChanged: 2, insertions: 42, deletions: 7 },
          });

          const asyncArtifact = await backdoor.extractArtifactAsync({
            taskId: "task-shortcircuit",
            threadId: "thread-3",
            workspacePath: repoDir,
            modifiedFiles: ["src/a.ts", "src/a.ts", " src/b.ts "],
            diffStats: { filesChanged: 2, insertions: 42, deletions: 7 },
          });

          NodeAssert.deepEqual(asyncArtifact, syncArtifact);
          NodeAssert.deepEqual(syncArtifact.modifiedFiles, ["src/a.ts", "src/b.ts"]);
          NodeAssert.deepEqual(syncArtifact.diffStats, {
            filesChanged: 2,
            insertions: 42,
            deletions: 7,
          });
        } finally {
          NodeFS.rmSync(repoDir, { recursive: true, force: true });
        }
      },
    );

    NodeTest.it(
      "keeps the Node event loop responsive during extractArtifactAsync and gracefully handles missing directories",
      async () => {
        const repoDir = createTempGitRepo();
        try {
          let timerTicks = 0;
          const timer = setInterval(() => {
            timerTicks += 1;
          }, 2);
          try {
            const backdoor = new ArtifactResultBackdoor();
            const [artifact, missingDirArtifact] = await Promise.all([
              backdoor.extractArtifactAsync({
                taskId: "task-nonblocking",
                threadId: "thread-4",
                workspacePath: repoDir,
              }),
              backdoor.extractArtifactAsync({
                taskId: "task-missing",
                threadId: "thread-5",
                workspacePath: NodePath.join(repoDir, "does-not-exist"),
              }),
            ]);
            NodeAssert.equal(artifact.taskId, "task-nonblocking");
            NodeAssert.deepEqual(missingDirArtifact.modifiedFiles, []);
            NodeAssert.deepEqual(missingDirArtifact.diffStats, {
              filesChanged: 0,
              insertions: 0,
              deletions: 0,
            });
            NodeAssert.ok(
              timerTicks >= 1,
              `expected event-loop timer to fire during async git inspection, got ${timerTicks} ticks`,
            );
          } finally {
            clearInterval(timer);
          }
        } finally {
          NodeFS.rmSync(repoDir, { recursive: true, force: true });
        }
      },
    );
  },
);
