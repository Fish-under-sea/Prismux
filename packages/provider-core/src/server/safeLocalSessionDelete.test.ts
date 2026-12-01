// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  deleteClaudeLocalSession,
  deleteCodexLocalSession,
  deletePiLocalSession,
} from "./safeLocalSessionDelete.ts";

const tempDirs: Array<string> = [];

function createTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("safeLocalSessionDelete", () => {
  it("deletes Claude session jsonl and companion folder while preserving siblings and rejecting traversal", () => {
    const home = createTempDir("claude-del-");
    const projectDir = NodePath.join(home, "projects", "proj-a");
    const targetJsonl = NodePath.join(projectDir, "sess-1234.jsonl");
    const companionDir = NodePath.join(projectDir, "sess-1234");
    const siblingJsonl = NodePath.join(projectDir, "sess-keep.jsonl");
    NodeFS.mkdirSync(companionDir, { recursive: true });
    NodeFS.writeFileSync(targetJsonl, '{"type":"user"}\n');
    NodeFS.writeFileSync(NodePath.join(companionDir, "sub.jsonl"), "{}\n");
    NodeFS.writeFileSync(siblingJsonl, '{"type":"user"}\n');

    expect(deleteClaudeLocalSession(home, "../escape").deleted).toBe(false);
    const result = deleteClaudeLocalSession(home, "sess-1234");
    expect(result.deleted).toBe(true);
    expect(NodeFS.existsSync(targetJsonl)).toBe(false);
    expect(NodeFS.existsSync(companionDir)).toBe(false);
    expect(NodeFS.existsSync(siblingJsonl)).toBe(true);
  });

  it("deletes Codex rollout file inside sessions/YYYY/MM/DD and preserves sibling rollouts", () => {
    const home = createTempDir("codex-del-");
    const dayDir = NodePath.join(home, "sessions", "2026", "12", "01");
    const target = NodePath.join(dayDir, "rollout-2026-12-01T12-00-00-thr_9988.jsonl");
    const sibling = NodePath.join(dayDir, "rollout-2026-12-01T12-05-00-thr_keep.jsonl");
    NodeFS.mkdirSync(dayDir, { recursive: true });
    NodeFS.writeFileSync(target, "{}\n");
    NodeFS.writeFileSync(sibling, "{}\n");

    expect(deleteCodexLocalSession(home, "../bad").deleted).toBe(false);
    const result = deleteCodexLocalSession(home, "thr_9988");
    expect(result.deleted).toBe(true);
    expect(NodeFS.existsSync(target)).toBe(false);
    expect(NodeFS.existsSync(sibling)).toBe(true);
  });

  it("deletes Pi session file strictly inside allowed roots and rejects outside paths", () => {
    const root = createTempDir("pi-del-");
    const sessionsDir = NodePath.join(root, "sessions");
    const insideFile = NodePath.join(sessionsDir, "proj", "session-1.jsonl");
    const outsideFile = NodePath.join(root, "outside.jsonl");
    NodeFS.mkdirSync(NodePath.dirname(insideFile), { recursive: true });
    NodeFS.writeFileSync(insideFile, "{}\n");
    NodeFS.writeFileSync(outsideFile, "{}\n");

    expect(deletePiLocalSession([sessionsDir], outsideFile).deleted).toBe(false);
    expect(NodeFS.existsSync(outsideFile)).toBe(true);

    const result = deletePiLocalSession([sessionsDir], insideFile);
    expect(result.deleted).toBe(true);
    expect(NodeFS.existsSync(insideFile)).toBe(false);
    // Empty immediate subdir inside sessionsDir is tidied, root sessionsDir stays intact
    expect(NodeFS.existsSync(NodePath.dirname(insideFile))).toBe(false);
    expect(NodeFS.existsSync(sessionsDir)).toBe(true);
  });
});
