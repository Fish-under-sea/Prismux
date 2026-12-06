// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  deleteClaudeLocalSession,
  deleteCodexLocalSession,
  deletePiLocalSession,
  isSafeSessionSegment,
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

  it("rejects Windows reserved device names, NTFS ADS colons, and trailing dots", () => {
    for (const unsafe of [
      "CON",
      "nul",
      "PRN",
      "AUX",
      "COM1",
      "com9",
      "LPT1",
      "lpt9",
      "CON.jsonl",
      "NUL.txt",
      "sess:ads",
      "sess-1234:stream",
      "sess-1234.",
      "..",
      "a/b",
      "a\\b",
    ]) {
      expect(isSafeSessionSegment(unsafe)).toBe(false);
    }

    const home = createTempDir("win-guard-del-");
    expect(deleteClaudeLocalSession(home, "CON").deleted).toBe(false);
    expect(deleteClaudeLocalSession(home, "sess:ads").deleted).toBe(false);
    expect(deleteCodexLocalSession(home, "NUL").deleted).toBe(false);
    expect(deleteCodexLocalSession(home, "COM1").deleted).toBe(false);
    expect(deleteCodexLocalSession(home, "thr:ads").deleted).toBe(false);
    expect(
      deletePiLocalSession(
        [NodePath.join(home, "sessions")],
        NodePath.join(home, "sessions", "CON.jsonl"),
      ).deleted,
    ).toBe(false);
    expect(
      deletePiLocalSession(
        [NodePath.join(home, "sessions")],
        NodePath.join(home, "sessions", "sess:ads.jsonl"),
      ).deleted,
    ).toBe(false);
  });

  it("does not delete a Claude companion directory when no matching <sessionId>.jsonl exists", () => {
    const home = createTempDir("claude-orphan-dir-");
    const projectDir = NodePath.join(home, "projects", "proj-a");
    const unrelatedDir = NodePath.join(projectDir, "sess-no-jsonl");
    NodeFS.mkdirSync(unrelatedDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(unrelatedDir, "keep.txt"), "important\n");

    const result = deleteClaudeLocalSession(home, "sess-no-jsonl");
    expect(result.deleted).toBe(false);
    expect(NodeFS.existsSync(unrelatedDir)).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(unrelatedDir, "keep.txt"))).toBe(true);
  });
});
